'use strict';

// scripts/setup-modules.sh, run on a copy of the repo's layout with local "downloads".
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const WIFI_SHA = '789d64bd67f57681f82f2f620f3d02bd0581a057a132224aeacd0d0081997102';

function setup(t, { goodChecksum = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-modules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rel = path.join(dir, 'gh/redroid-wifi-patches/releases/download/v0.1.0');
  fs.mkdirSync(rel, { recursive: true });
  fs.mkdirSync(path.join(dir, 'files/system'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'files/system/x'), 'x');
  const tgz = path.join(rel, 'redroid-wifi-hwsim-overlay-v0.1.0.tar.gz');
  execFileSync('tar', ['-czf', tgz, '-C', path.join(dir, 'files'), '.']);
  const sum = crypto.createHash('sha256').update(fs.readFileSync(tgz)).digest('hex');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  let script = fs.readFileSync(path.join(ROOT, 'scripts/setup-modules.sh'), 'utf-8');
  assert.ok(script.includes(WIFI_SHA));
  if (goodChecksum) script = script.replace(WIFI_SHA, sum);
  fs.writeFileSync(path.join(repo, 'scripts/setup-modules.sh'), script);
  fs.copyFileSync(path.join(ROOT, '.env.example'), path.join(repo, '.env.example'));
  const run = (...args) => spawnSync('bash', [path.join(repo, 'scripts/setup-modules.sh'), ...args],
    { encoding: 'utf-8', env: { PATH: process.env.PATH, SETUP_GH: `file://${dir}/gh` } });
  return { env: path.join(repo, '.env'), overlay: path.join(repo, 'artifacts/wifi/v0.1.0'), run };
}

test('it installs, fills in .env without touching the rest, and a second run changes nothing', (t) => {
  const s = setup(t);
  fs.writeFileSync(s.env, 'SECRET=a$b\nREDROID_FORGE_HWSIM_OVERLAY_DIR=/old\nPORT=1', { mode: 0o600 });
  const r = s.run('wifi');
  assert.equal(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(s.overlay, 'system/x')));
  const env = `SECRET=a$b\nPORT=1\nREDROID_FORGE_HWSIM_OVERLAY_DIR=${s.overlay}\n`;
  assert.equal(fs.readFileSync(s.env, 'utf-8'), env);
  assert.equal(fs.statSync(s.env).mode & 0o777, 0o600);
  assert.match(s.run('wifi').stdout, /already here[\s\S]*nothing to change/);
  assert.equal(fs.readFileSync(s.env, 'utf-8'), env);
  assert.match(s.run('check').stdout, /ok wifi v0\.1\.0/);
});

test('without a .env it starts from the example', (t) => {
  const s = setup(t);
  assert.equal(s.run('wifi').status, 0);
  assert.match(fs.readFileSync(s.env, 'utf-8'), /^PORT=8080$/m);
});

test('a download that does not match its checksum installs nothing', (t) => {
  const s = setup(t, { goodChecksum: false });
  const r = s.run('wifi');
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /does not match its checksum/);
  assert.equal(fs.existsSync(s.overlay), false);
  assert.equal(fs.existsSync(s.env), false);
});

test('an unknown option does nothing; check reports a missing folder', (t) => {
  const s = setup(t);
  assert.notEqual(s.run('wifi', 'nope').status, 0);
  assert.equal(fs.existsSync(s.env), false);
  fs.writeFileSync(s.env, 'REDROID_NVENC_ARTIFACTS_DIR=/does/not/exist\n');
  const r = s.run('check');
  assert.equal(r.status, 1);
  assert.match(r.stdout, /!! nvenc: \/does\/not\/exist does not exist/);
});
