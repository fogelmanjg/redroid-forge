// Coverage of doctor.js checkModuleArtifacts() -- surfaces optional-module artifacts that are not
// present, so a module silently failing to boot for a missing overlay/binary set is not a mystery
// (seen 27/12: wifi-interno missing its hwsim overlay on a fresh walled host -> instance did not
// boot, with no hint).
const test = require('node:test');
const assert = require('node:assert/strict');
const doctor = require('../src/lib/doctor');

test('all managed artifacts present: ok', () => {
  const r = doctor.checkModuleArtifacts({ env: {}, existsSync: () => true });
  assert.equal(r.status, 'ok');
});

test('nothing present locally: warn, lists the modules as auto-download-pending', () => {
  const r = doctor.checkModuleArtifacts({ env: {}, existsSync: () => false });
  assert.equal(r.status, 'warn');
  assert.match(r.detail, /auto-download/i);
  assert.match(r.detail, /wifi-interno/); // the module whose missing overlay bit us
  assert.match(r.fix, /hwsim-wifi-overlay|REDROID_.*_DIR/);
});

test('bring-your-own dir set but empty: warn names the module and its dir', () => {
  const r = doctor.checkModuleArtifacts({
    env: { REDROID_HWENC_ARTIFACTS_DIR: '/nope/hwenc' },
    existsSync: (p) => p !== '/nope/hwenc', // the BYO dir does NOT exist; everything else does
  });
  assert.equal(r.status, 'warn');
  assert.match(r.detail, /Bring-your-own dir set but has no artifacts/);
  assert.match(r.detail, /\/nope\/hwenc/);
});
