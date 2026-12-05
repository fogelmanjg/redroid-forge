// #66: pieces updated separately say which version of the other they need, instead of failing silently.
const test = require('node:test');
const assert = require('node:assert/strict');
const manifests = require('../src/lib/moduleManifests');

const img = { id: 'img', androidVersion: 15, gpuMode: 'host' };
const manifest = (extra = {}) => ({
  id: 'x', nombre: 'Module X', descripcion: 'x', version: 1, esTerceroNoLibre: false, queToca: ['x'],
  compatibleCon: { androidVersion: [15], gpuMode: ['host'], ...extra },
});

test('module: minForgeVersion must look like a version', () => {
  assert.doesNotThrow(() => manifests.validateManifest(manifest({ minForgeVersion: '1.2.0' }), 't'));
  for (const bad of ['1.2', 'v1.2.0', 120, '']) {
    assert.throws(() => manifests.validateManifest(manifest({ minForgeVersion: bad }), 't'), /minForgeVersion/, String(bad));
  }
});

test('module: a manifest for a newer forge loads but is refused with the version it needs', (t) => {
  t.after(() => manifests._setForgeVersionForTests(require('../package.json').version));
  manifests._setForgeVersionForTests('1.1.0');
  const newer = manifest({ minForgeVersion: '1.3.0' });
  assert.equal(manifests.isCompatible(newer, img), false);
  assert.match(manifests.incompatibilityReason(newer, img), /needs redroid-forge 1\.3\.0 or later \(this one is 1\.1\.0\)/);
  for (const ok of [manifest({ minForgeVersion: '1.1.0' }), manifest({ minForgeVersion: '0.9.9' }), manifest()]) {
    assert.equal(manifests.isCompatible(ok, img), true);
    assert.equal(manifests.incompatibilityReason(ok, img), null);
  }
});

const fs = require('fs');
const os = require('os');
const path = require('path');
const dataVersion = require('../src/lib/dataVersion');
const { checkDataVersion } = require('../src/lib/doctor');
const selfUpdate = require('../src/lib/selfUpdate');

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dv-'));
  return { file: path.join(dir, 'forge-version.json'), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('data version: remembers the newest version, an older one never lowers it', () => {
  const { file, done } = tmpFile();
  try {
    assert.equal(dataVersion.record({ file, current: '1.1.0' }).newest, '1.1.0');
    assert.equal(dataVersion.record({ file, current: '1.2.0' }).newest, '1.2.0');
    assert.equal(dataVersion.record({ file, current: '1.1.0' }).newest, '1.2.0');
    assert.equal(dataVersion.newerThanCurrent({ file, current: '1.1.0' }), '1.2.0');
    assert.equal(dataVersion.newerThanCurrent({ file, current: '1.2.0' }), null);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally { done(); }
});

test('Doctor: warns when a newer version already used the data', () => {
  const dv = (newer) => ({ CURRENT: '1.1.0', newerThanCurrent: () => newer });
  assert.equal(checkDataVersion({ dv: dv(null) }).status, 'ok');
  const w = checkDataVersion({ dv: dv('1.2.0') });
  assert.equal(w.status, 'warn');
  assert.match(w.detail, /already used by redroid-forge 1\.2\.0, newer than this 1\.1\.0/);
  assert.match(w.fix, /1\.2\.0 or later/);
});

test('self-update: going back to a release older than the data needs a confirmation', () => {
  const dv = (newest) => ({ CURRENT: '1.2.0', read: () => (newest ? { newest } : null) });
  assert.equal(selfUpdate.olderThanData('v1.3.0', { dv: dv('1.2.0') }), null);
  assert.equal(selfUpdate.olderThanData('v1.2.0', { dv: dv('1.2.0') }), null);
  assert.match(selfUpdate.olderThanData('v1.1.0', { dv: dv('1.2.0') }), /v1\.1\.0 is older than redroid-forge 1\.2\.0/);
  // data already used by 1.3.0 while 1.2.0 runs: 1.2.0 itself is older too
  assert.match(selfUpdate.olderThanData('v1.2.0', { dv: dv('1.3.0') }), /older than redroid-forge 1\.3\.0/);
  // no record yet: compared with this version
  assert.match(selfUpdate.olderThanData('v1.1.0', { dv: dv(null) }), /older than redroid-forge 1\.2\.0/);
});

const backup = require('../src/lib/backup');

test('backups: a backup records its format and the forge that made it; a newer format is refused', () => {
  assert.equal(backup.formatProblem(null), null); // no sidecar: the old warning path, not a format problem
  assert.equal(backup.formatProblem({}), null); // made before the field existed = format 1
  assert.equal(backup.formatProblem({ formatVersion: backup.BACKUP_FORMAT }), null);
  const p = backup.formatProblem({ formatVersion: backup.BACKUP_FORMAT + 1, forgeVersion: '9.0.0' });
  assert.match(p, /format 2, made by redroid-forge 9\.0\.0/);
  assert.match(p, /Restore it with that version or later/);
});

const { checkHwencAndroidSide } = require('../src/lib/doctor');

test('Doctor: an instance whose hwenc Android side came from other artifacts is named', () => {
  const catalog = [{ id: 'a15', androidVersion: 15 }];
  const inst = (name, digest, mods = ['hwenc']) => ({ name, imageId: 'a15', requiredModuleIds: mods, hwencAndroid: digest ? { digest } : null });
  const run = (list) => checkHwencAndroidSide({ list: () => list, catalog, digestOf: () => 'now' });
  assert.equal(run([inst('plain', null, ['gapps'])]).status, 'ok');
  assert.equal(run([inst('fresh', 'now')]).status, 'ok');
  const old = run([inst('fresh', 'now'), inst('viejo', 'before'), inst('sin-registro', null)]);
  assert.equal(old.status, 'warn');
  assert.match(old.detail, /^viejo has an Android side/);
  assert.match(old.detail, /Not recorded for sin-registro/);
  assert.match(old.fix, /Configure panel/);
  const onlyUnknown = run([inst('sin-registro', null)]);
  assert.equal(onlyUnknown.status, 'ok');
  assert.match(onlyUnknown.detail, /recorded at the next recreate/);
});

test('codec2Service: the artifacts digest changes when a file changes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'art-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { FILES_AIDL } = require('../src/lib/codec2Service');
  for (const rel of FILES_AIDL) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), `contents of ${rel}`);
  }
  // ARTIFACTS_DIR is read from the environment when the module loads: a separate process.
  const digest = () => require('child_process').execFileSync(process.execPath, ['-e',
    "const c = require('./src/lib/codec2Service'); const r = c.androidSideRecord(15); console.log(JSON.stringify(r));"],
  { cwd: path.join(__dirname, '..'), env: { ...process.env, REDROID_HWENC_ARTIFACTS_DIR: dir, REDROID_FORGE_HWENC_DAEMON_VERSION: 'v9' } }).toString();
  const a = JSON.parse(digest());
  assert.match(a.digest, /^[0-9a-f]{16}$/);
  assert.equal(a.daemonVersion, 'v9');
  assert.equal(JSON.parse(digest()).digest, a.digest);
  fs.writeFileSync(path.join(dir, FILES_AIDL[0]), 'a newer build');
  assert.notEqual(JSON.parse(digest()).digest, a.digest);
  fs.rmSync(path.join(dir, FILES_AIDL[0]));
  assert.equal(JSON.parse(digest()), null); // a missing file: nothing to compare with
});
