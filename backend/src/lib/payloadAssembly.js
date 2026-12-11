'use strict';

// #70 (L2) -- assembles a per-instance "payload" directory for the modules whose files are large
// and go into the read-only image partitions under /system (arm-translation into
// /system/{lib64,bin,etc}; gapps into /system/product and /system/system_ext -- /product and
// /system_ext resolve into /system). An unprivileged instance overlays this payload onto /system
// at boot (assets/instance-sandbox/setup.sh) instead of `docker cp`-ing hundreds of MB into a
// container layer that `docker rm` discards -- which is what lets the forge cheaply re-create the
// container on every start to set fresh per-instance loop device rules (see
// docs/design/70-unprivileged-instances.md).
//
// Deliberately NARROW: only the big /system payloads live here. The small /vendor injectors
// (codec2 HAL, redroid-gralloc-fix, the meminfo .rc) stay on `docker cp` -- they are a handful of
// files, cheap to re-run on every re-create, and some of them PATCH files that already exist in
// the image (read-modify-write), which the overlay model does not express. aurora-store is a
// runtime `pm install` into /data, not a /system payload, so it is not here either.
//
// The module injectors already accept an injectable `copy(srcDir, destAbs)` (their test seam);
// this reuses exactly that seam, passing a `copy` that stages into the payload dir instead of the
// container, so the modules themselves need no change and their verification (sha256 against the
// known-combinations database) still runs.

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

// Module id -> a function returning its stage-4 `integrate`. Lazy `require` so a syntax error in
// one module cannot break the others' loading, and so tests can override via `opts.modules`.
const PAYLOAD_MODULES = {
  'arm-translation': () => require('../modules/arm-translation/integrate').integrate,
  gapps: () => require('../modules/gapps/integrate').integrate,
};

function log(msg) { console.log(`[payloadAssembly] ${msg}`); }

// A `copy(srcDir, destAbs)` that mirrors the CONTENTS of srcDir into <payloadDir><destAbs>, the
// same result each module's default `docker cp src/. container:dest/` would have produced inside
// the container -- except into the staging dir. destAbs is an absolute in-container path such as
// "/system/lib64" or "/system/product/priv-app"; path.join keeps its leading slash as a segment.
function stageCopy(payloadDir) {
  return async (src, destAbs) => {
    const target = path.join(payloadDir, destAbs);
    await fs.promises.mkdir(target, { recursive: true });
    // `${src}/.` copies the directory's contents (not the dir itself) into target, like docker cp.
    await execFileAsync('cp', ['-a', `${src}/.`, `${target}/`]);
  };
}

// Assemble the payload for `requiredModuleIds` into `payloadDir` (created if missing). Only the
// ids that are payload modules are run; the rest are ignored here (they inject by other means).
// `ctx` is passed through to each module (same object stage 4 gets). Returns the list of
// top-level partitions produced (e.g. ["system"]) so the caller knows what to overlay.
// `opts.modules` overrides PAYLOAD_MODULES (tests); `opts` is also forwarded to each integrate
// (so a test can pass `dir`/`packages`, exactly as the modules' own tests do).
async function assemble(requiredModuleIds, payloadDir, ctx = {}, opts = {}) {
  const modules = opts.modules || PAYLOAD_MODULES;
  await fs.promises.mkdir(payloadDir, { recursive: true });
  const copy = stageCopy(payloadDir);
  const produced = [];
  for (const id of requiredModuleIds || []) {
    if (!modules[id]) continue;
    const integrate = modules[id]();
    // containerId is unused by the modules once a custom `copy` is given (they only reference it
    // inside their default copy). Pass null so a stray use fails loudly rather than silently
    // touching a container.
    // eslint-disable-next-line no-await-in-loop
    await integrate(null, ctx, { ...opts, copy });
    produced.push(id);
  }
  const parts = (await fs.promises.readdir(payloadDir, { withFileTypes: true }))
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
  if (produced.length) log(`assembled payload for [${produced.join(', ')}] -> partitions [${parts.join(', ')}] in ${payloadDir}`);
  return { modules: produced, partitions: parts };
}

// True if any of the given module ids contributes a /system payload (i.e. the instance needs the
// overlay at all). Lets the create path skip the whole mechanism for a plain instance.
function hasPayload(requiredModuleIds, opts = {}) {
  const modules = opts.modules || PAYLOAD_MODULES;
  return (requiredModuleIds || []).some((id) => Boolean(modules[id]));
}

module.exports = {
  assemble, hasPayload, stageCopy, PAYLOAD_MODULES,
};
