'use strict';

// #102+ / consent-gated artifact download. Some optional modules inject guest-side files that are
// NOT in the repo and cannot be produced by `docker build` (Android/bionic binaries from an AOSP
// tree). They are published as versioned release assets of their own project (see
// docs/MODULE-ARTIFACTS.md). This module downloads them -- but ONLY after the user has accepted the
// module's contract: the caller (routes/instances.js) runs ensureForModules() right after the
// acceptance gate (moduleGate.check) has passed and before the module's integrate step copies the
// files. Nothing is ever downloaded for a module the user did not opt into. Baking these into the
// image at build time was rejected for exactly this reason (it would bypass the per-module contract)
// -- the daemon, which is host infra and not a module with a contract, is the only thing still built
// into the image.
//
// Only the shareable, AOSP-derived modules (manifest esTerceroNoLibre:false) are here. The
// proprietary ones (gapps, arm-translation) are NOT auto-downloaded -- their license forbids us
// redistributing them, so they stay bring-your-own.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');

// moduleId -> where to get it and where it lives. `envVar` is the per-host override (when set, the
// user manages that dir -- compose bind-mounts it read-only -- so we never auto-download into it).
// `defaultDir` is the auto-download cache under backend/data (already bind-mounted, writable).
// `marker` is a path inside the dir that proves the artifact is present. `sha256` pins the asset.
const REGISTRY = {
  hwenc: {
    repo: 'fogelmanjg/redroid-hwenc',
    tag: 'v0.4.0',
    asset: 'redroid-hwenc-vaapi-artifacts-v0.4.0.tar.gz',
    sha256: '02aa0fb032e3593db2142931164cd43f5b96254075f37d0cbc277918121aef74',
    envVar: 'REDROID_HWENC_ARTIFACTS_DIR',
    defaultDir: path.join(DATA_DIR, 'hwenc-artifacts'),
    marker: 'lib64',
  },
  // hwdec shares hwenc's artifacts (same daemon + container-side files, same dir).
  hwdec: {
    repo: 'fogelmanjg/redroid-hwenc',
    tag: 'v0.4.0',
    asset: 'redroid-hwenc-vaapi-artifacts-v0.4.0.tar.gz',
    sha256: '02aa0fb032e3593db2142931164cd43f5b96254075f37d0cbc277918121aef74',
    envVar: 'REDROID_HWENC_ARTIFACTS_DIR',
    defaultDir: path.join(DATA_DIR, 'hwenc-artifacts'),
    marker: 'lib64',
  },
  nvenc: {
    repo: 'fogelmanjg/redroid-nvidia',
    tag: 'v1.1.0',
    asset: 'redroid-nvenc-artifacts-v1.1.0.tar.gz',
    sha256: 'e2a04822b6c216a1a46cee179e0752da1307c3286b529003bb91813e87e711e2',
    envVar: 'REDROID_NVENC_ARTIFACTS_DIR',
    defaultDir: path.join(DATA_DIR, 'nvenc-artifacts'),
    marker: 'bin/hw/android.hardware.media.c2-nvenc-service',
  },
  // Published artifact is the Android-15 (redroid15) build; Android-11 venus3d is a different,
  // unpublished tree -> not auto-downloaded, falls back to the env/BYO path.
  venus3d: {
    repo: 'fogelmanjg/redroid-nvidia',
    tag: 'v1.0.0',
    asset: 'venus3d-artifacts-redroid15-nvidia-20261109.tar.gz',
    sha256: '17578c8dd64b82747f6788f7323d3294214751cc9f08690e822d46144f56541e',
    envVar: 'REDROID_VENUS3D_ARTIFACTS_DIR',
    defaultDir: path.join(DATA_DIR, 'venus3d-artifacts'),
    marker: 'lib64/vulkan.virtio.so',
  },
  'wifi-interno': {
    repo: 'fogelmanjg/redroid-wifi-patches',
    tag: 'v0.1.0',
    asset: 'redroid-wifi-hwsim-overlay-v0.1.0.tar.gz',
    sha256: '789d64bd67f57681f82f2f620f3d02bd0581a057a132224aeacd0d0081997102',
    envVar: 'REDROID_FORGE_HWSIM_OVERLAY_DIR',
    defaultDir: path.join(DATA_DIR, 'hwsim-wifi-overlay'),
    marker: 'system',
  },
  'wifi-interno-virtwifi': {
    repo: 'fogelmanjg/redroid-wifi-patches',
    tag: 'v0.1.0',
    asset: 'redroid-wifi-virtwifi-overlay-v0.1.0-experimental.tar.gz',
    sha256: '642a41755ef59528a366294ff4370d7d0873b53fa0f9c3f8d4154a20af66bf48',
    envVar: 'REDROID_FORGE_VIRTWIFI_OVERLAY_DIR',
    defaultDir: path.join(DATA_DIR, 'virtwifi-overlay'),
    marker: 'system',
    experimental: true,
  },
};

function entry(id, registry = REGISTRY) { return registry[id] || null; }

// The dir a service should read for this module: the per-host env override if set, else the
// auto-download cache. Services use this instead of "env || null".
function resolvedDir(id, { env = process.env, registry = REGISTRY } = {}) {
  const e = entry(id, registry);
  if (!e) return null;
  return env[e.envVar] || e.defaultDir;
}

function assetUrl(e) { return `https://github.com/${e.repo}/releases/download/${e.tag}/${e.asset}`; }

// Pure decision: what ensure() would do, without doing it. Easy to test.
function plan(id, { env = process.env, registry = REGISTRY, exists = fs.existsSync } = {}) {
  const e = entry(id, registry);
  if (!e) return { id, action: 'not-managed' };
  if (env[e.envVar]) return { id, action: 'env-provided', dir: env[e.envVar] };
  if (exists(path.join(e.defaultDir, e.marker))) return { id, action: 'present', dir: e.defaultDir };
  return { id, action: 'download', dir: e.defaultDir, url: assetUrl(e), sha256: e.sha256, asset: e.asset };
}

async function realFetch(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

const realIo = {
  exists: fs.existsSync,
  writeFile: (p, buf) => fs.writeFileSync(p, buf),
  rm: (p) => fs.rmSync(p, { recursive: true, force: true }),
  rename: (a, b) => fs.renameSync(a, b),
  extract: (tgz, dest) => { fs.mkdirSync(dest, { recursive: true }); execFileSync('tar', ['xzf', tgz, '-C', dest]); },
};

function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// Ensure a single module's artifacts are present (download + checksum-verify + extract if missing).
// Idempotent and safe: downloads only into the default cache (never into a user-set env dir, which
// compose mounts read-only), and only when the marker is absent. Extracts to a sibling ".incoming"
// dir then renames, so a failed download never leaves a half-populated artifact dir.
async function ensure(id, {
  env = process.env, registry = REGISTRY, fetchAsset = realFetch, io = realIo, tmpdir = os.tmpdir,
} = {}) {
  const p = plan(id, { env, registry, exists: io.exists });
  if (p.action !== 'download') return p;

  const e = entry(id, registry);
  let buf;
  try {
    buf = await fetchAsset(p.url);
  } catch (err) {
    throw new Error(`module "${id}": could not download ${e.asset} from ${p.url}: ${err.message}. `
      + `Build it yourself or set ${e.envVar} to your own build. See docs/MODULE-ARTIFACTS.md`);
  }
  const got = sha256(buf);
  if (got !== e.sha256) {
    throw new Error(`module "${id}": checksum mismatch for ${e.asset} (expected ${e.sha256}, got ${got}) -- refusing to use it`);
  }

  const tmpFile = path.join(tmpdir(), `rf-artifact-${id}-${process.pid}-${Date.now()}.tar.gz`);
  const incoming = `${e.defaultDir}.incoming-${process.pid}`;
  try {
    io.writeFile(tmpFile, buf);
    io.rm(incoming);
    io.extract(tmpFile, incoming);
    io.rm(e.defaultDir);
    io.rename(incoming, e.defaultDir);
  } finally {
    io.rm(tmpFile);
    io.rm(incoming);
  }
  return { id, action: 'downloaded', dir: e.defaultDir, bytes: buf.length };
}

// For every requested module that is auto-downloadable, ensure its artifacts. Called right after the
// acceptance gate passes (consent given) and before integrate. Modules not in the registry (gapps,
// arm-translation, non-artifact modules) are skipped silently.
async function ensureForModules(ids, opts = {}) {
  const results = [];
  for (const id of ids || []) {
    if (entry(id, opts.registry || REGISTRY)) {
      // eslint-disable-next-line no-await-in-loop
      results.push(await ensure(id, opts));
    }
  }
  return results;
}

module.exports = {
  REGISTRY, resolvedDir, assetUrl, plan, ensure, ensureForModules, sha256, realIo,
};
