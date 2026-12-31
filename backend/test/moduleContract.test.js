// Coverage of Phase 4 (the module contract system). It does not start Docker
// or real redroid containers -- everything this layer touches is design and
// pure code (schema, acceptance record, gating), see docs/ROADMAP.md.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const manifests = require('../src/lib/moduleManifests');
const acceptance = require('../src/lib/moduleAcceptance');
const moduleGate = require('../src/lib/moduleGate');
const hwAccel = require('../src/lib/hwAccel');

// Isolates the acceptance record in a temporary file per test, so as not to
// overwrite the real backend/data/module-acceptances.json nor depend on state
// left by a previous run.
//
// Async (it was not before): moduleGate.check can now call
// hwAccel.detectGpuVendor() inside (hwenc's hostGpuVendor), so `fn` may return a
// promise -- if the finally ran before that promise resolved, the temporary store
// would be restored to the real one halfway through the test.
async function withTempAcceptanceStore(fn) {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rf-acceptance-')), 'module-acceptances.json');
  acceptance._setStoreFileForTests(tmpFile);
  try {
    return await fn();
  } finally {
    acceptance._setStoreFileForTests(null);
  }
}

// Image fixtures -- they do not depend on backend/images.json so as not to couple
// the tests to the real catalog, which may change.
const imgOfficialWithGappsAndMagisk = { id: 'fixture-15-full', androidVersion: 15, gpuMode: 'host', hasGapps: true, hasMagisk: true, needsHwsimWifi: false };
const imgWithoutModules = { id: 'fixture-15-plain', androidVersion: 15, gpuMode: 'host', hasGapps: false, hasMagisk: false, needsHwsimWifi: false };
// GApps is validated only on Android 15 (the trio of the Android 15 SDK image), see its manifest.
const imgGappsAndroid15 = { id: 'fixture-15-gapps', androidVersion: 15, gpuMode: 'host', hasGapps: true, hasMagisk: false, needsHwsimWifi: false };
const imgGappsGuestUnsupported = { id: 'fixture-99-gapps-guest', androidVersion: 99, gpuMode: 'guest', hasGapps: true, hasMagisk: false, needsHwsimWifi: false };
const imgHwEncCapable = {
  id: 'fixture-15-hwenc', androidVersion: 15, gpuMode: 'host', hasGapps: false, hasMagisk: false, needsHwsimWifi: false, hwEncCapable: true,
};

test('moduleManifests: the catalog has the 6 modules of section 5 of REQUIREMENTS.md + hwenc + hwdec + nvenc + venus3d + gl-nvidia + arm-translation + cifi + wifi-interno-virtwifi + aurora-store', () => {
  // hwenc/hwdec/nvenc/venus3d/gl-nvidia/arm-translation/cifi/wifi-interno-virtwifi/aurora-store
  // (Phase 5+) each live in their own folder (backend/src/modules/<id>/manifest.json), not in
  // backend/src/modules/manifests/ like the other six -- this test also
  // covers that moduleManifests.loadAll() discovers both sources (see the
  // comment there).
  const ids = manifests.list().map((m) => m.id).sort();
  assert.deepEqual(ids, ['arm-translation', 'aurora-store', 'cifi', 'device-profile', 'gapps', 'gl-nvidia', 'gpu-mode', 'hwdec', 'hwenc', 'magisk', 'nvenc', 'redroid-gralloc-fix', 'venus3d', 'wifi-interno', 'wifi-interno-virtwifi']);
});

test('moduleManifests: hwenc is discovered from its own folder, with etapa/entry', () => {
  const hwenc = manifests.get('hwenc');
  assert.ok(hwenc, 'the hwenc manifest should exist');
  assert.deepEqual(hwenc.etapa, [3, 4, 5, 6]);
  assert.equal(hwenc.entry, './integrate.js');
});

test('moduleManifests.moduleDir: resolves the folder of a flat module and of one with its own folder', () => {
  assert.match(manifests.moduleDir('magisk'), /modules[/\\]manifests$/);
  assert.match(manifests.moduleDir('gapps'), /modules[/\\]gapps$/);
  assert.match(manifests.moduleDir('hwenc'), /modules[/\\]hwenc$/);
  assert.equal(manifests.moduleDir('does-not-exist'), null);
});

test('moduleManifests: rejects a manifest without the required fields', () => {
  assert.throws(() => manifests.validateManifest({ id: 'x' }, 'fixture'), /Invalid module manifest/);
});

test('moduleManifests: a non-free third-party module requires license and source', () => {
  assert.throws(
    () => manifests.validateManifest({
      id: 'x', nombre: 'X', descripcion: 'd', esTerceroNoLibre: true,
      queToca: ['a'], compatibleCon: { androidVersion: [15], gpuMode: ['host'] }, version: 1,
    }, 'fixture'),
    /require "licencia"/,
  );
});

test('moduleManifests: accepts an own manifest (non-free=false) without license/source', () => {
  assert.doesNotThrow(() => manifests.validateManifest({
    id: 'x', nombre: 'X', descripcion: 'd', esTerceroNoLibre: false,
    queToca: ['a'], compatibleCon: { androidVersion: [15], gpuMode: ['host'] }, version: 1,
  }, 'fixture'));
});

test('moduleManifests: esModuloDeUsuario must be a boolean when present', () => {
  assert.throws(
    () => manifests.validateManifest({
      id: 'x', nombre: 'X', descripcion: 'd', esTerceroNoLibre: false, esModuloDeUsuario: 'yes',
      queToca: ['a'], compatibleCon: { androidVersion: [15], gpuMode: ['host'] }, version: 1,
    }, 'fixture'),
    /"esModuloDeUsuario" must be a boolean/,
  );
});

test('moduleManifests: esModuloDeUsuario is optional -- a manifest without it is still valid', () => {
  assert.doesNotThrow(() => manifests.validateManifest({
    id: 'x', nombre: 'X', descripcion: 'd', esTerceroNoLibre: false,
    queToca: ['a'], compatibleCon: { androidVersion: [15], gpuMode: ['host'] }, version: 1,
  }, 'fixture'));
});

test('moduleManifests: cifi (the user-module pilot case, see MODULE-AUTHORING.md §1) is flagged esModuloDeUsuario', () => {
  assert.equal(manifests.get('cifi').esModuloDeUsuario, true);
});

test('moduleManifests.isCompatible: compares androidVersion and gpuMode against compatibleCon', () => {
  const manifest = manifests.get('gapps');
  assert.equal(manifests.isCompatible(manifest, imgOfficialWithGappsAndMagisk), true);
  assert.equal(manifests.isCompatible(manifest, imgGappsGuestUnsupported), false);
});

test('moduleManifests.incompatibilityReason: explains why, it does not break silently', () => {
  const manifest = manifests.get('gapps');
  const reason = manifests.incompatibilityReason(manifest, imgGappsGuestUnsupported);
  assert.match(reason, /Android 99/);
});

test('moduleAcceptance: with no previous record, a module is not accepted', () => withTempAcceptanceStore(() => {
  assert.equal(acceptance.isAccepted('gapps', 1), false);
  assert.equal(acceptance.latestFor('gapps'), null);
}));

test('moduleAcceptance: accepting the current version makes it current', () => withTempAcceptanceStore(() => {
  acceptance.record({ moduleId: 'gapps', version: 1, instanceName: 'my-instance' });
  assert.equal(acceptance.isAccepted('gapps', 1), true);
  const latest = acceptance.latestFor('gapps');
  assert.equal(latest.instanceName, 'my-instance');
  assert.equal(latest.userId, 'local');
}));

test('moduleAcceptance: if the manifest goes up a version, the old acceptance stops counting', () => withTempAcceptanceStore(() => {
  acceptance.record({ moduleId: 'gapps', version: 1 });
  assert.equal(acceptance.isAccepted('gapps', 1), true);
  assert.equal(acceptance.isAccepted('gapps', 2), false); // the manifest went up to v2 at some point
}));

test('moduleGate.check: blocks (428) if the image requires a module that is not accepted', () => withTempAcceptanceStore(async () => {
  const result = await moduleGate.check(imgOfficialWithGappsAndMagisk);
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 428);
  const ids = result.modules.map((m) => m.id).sort();
  assert.deepEqual(ids, ['gapps', 'magisk']);
}));

test('moduleGate.check: allows creating/starting once all the required modules are accepted', () => withTempAcceptanceStore(async () => {
  acceptance.record({ moduleId: 'gapps', version: manifests.get('gapps').version });
  acceptance.record({ moduleId: 'magisk', version: manifests.get('magisk').version });
  const result = await moduleGate.check(imgOfficialWithGappsAndMagisk);
  assert.equal(result.ok, true);
}));

test('moduleGate.check: an image without required modules is never blocked', () => withTempAcceptanceStore(async () => {
  const result = await moduleGate.check(imgWithoutModules);
  assert.equal(result.ok, true);
}));

test('moduleGate.check: it does not offer/allow the module if the image does not meet compatibleCon', () => withTempAcceptanceStore(async () => {
  // Accepting the contract is not enough if the image is incompatible -- the gate
  // has to reject for compatibility (409) before looking at acceptance.
  acceptance.record({ moduleId: 'gapps', version: manifests.get('gapps').version });
  const result = await moduleGate.check(imgGappsGuestUnsupported);
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 409);
  assert.match(result.error, /cannot be used/i);
}));

// Phase 4 gate (docs/ROADMAP.md): activating GApps has to require reading and
// accepting a contract generated from its manifest before the backend runs
// anything. This test reproduces that flow end to end at the level of the pure
// logic (without real Docker, see the note above).
test('Phase 4 gate: GApps stays blocked until its manifest is accepted, then it is enabled', () => withTempAcceptanceStore(async () => {
  const beforeAccepting = await moduleGate.check(imgGappsAndroid15);
  assert.equal(beforeAccepting.ok, false);
  assert.equal(beforeAccepting.httpStatus, 428);
  assert.equal(beforeAccepting.modules[0].id, 'gapps');

  acceptance.record({ moduleId: 'gapps', version: beforeAccepting.modules[0].version, instanceName: 'my-gapps-instance' });

  const afterAccepting = await moduleGate.check(imgGappsAndroid15);
  assert.equal(afterAccepting.ok, true);
}));

// Phase 5: hwenc becomes required just like gapps/magisk/wifi-interno when the
// image declares hwEncCapable=true (see moduleGate.requiredModuleIdsForImage)
// -- the same generic consent flow, even though hwenc is an own module
// (esTerceroNoLibre=false) and not a third-party one.
test('moduleGate: hwenc is not bound to the image any more, it is an optional module that is on by default when the image supports it', () => {
  assert.deepEqual(moduleGate.requiredModuleIdsForImage(imgHwEncCapable), []);
  assert.deepEqual(moduleGate.defaultModuleIdsForImage(imgHwEncCapable), ['hwenc']);
  assert.deepEqual(moduleGate.defaultModuleIdsForImage(imgWithoutModules), []);
  // no choice made = the same as before the options existed
  assert.deepEqual(moduleGate.requiredModuleIds(imgHwEncCapable), ['hwenc']);
  assert.deepEqual(moduleGate.requiredModuleIds(imgWithoutModules), []);
});

test('moduleGate.check: hwenc stays blocked until its manifest is accepted, just like gapps/magisk', (t) => withTempAcceptanceStore(async () => {
  // hwenc declares compatibleCon.hostGpuVendor: ["amd","intel"] -- without
  // mocking this, check() would trigger a real lspci against the machine running
  // the tests.
  t.mock.method(hwAccel, 'detectGpuVendor', async () => 'amd');

  const beforeAccepting = await moduleGate.check(imgHwEncCapable);
  assert.equal(beforeAccepting.ok, false);
  assert.equal(beforeAccepting.httpStatus, 428);
  assert.equal(beforeAccepting.modules[0].id, 'hwenc');

  acceptance.record({ moduleId: 'hwenc', version: beforeAccepting.modules[0].version });

  const afterAccepting = await moduleGate.check(imgHwEncCapable);
  assert.equal(afterAccepting.ok, true);
}));

// Regression of the real code-review finding: before this fix, hwenc did not
// validate compatibleCon.hostGpuVendor at all (isCompatible/
// incompatibilityReason only look at androidVersion/gpuMode, which are
// attributes of the IMAGE, not of the host) -- hwenc could be "accepted" and the
// runner would still start the VA-API daemon (AMD/Intel-only) on an NVIDIA host.
test('moduleGate.check: rejects (409) a module with hostGpuVendor if the host does not match, even if already accepted', (t) => withTempAcceptanceStore(async () => {
  t.mock.method(hwAccel, 'detectGpuVendor', async () => 'nvidia');
  acceptance.record({ moduleId: 'hwenc', version: manifests.get('hwenc').version });

  const result = await moduleGate.check(imgHwEncCapable);
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 409);
  assert.match(result.error, /"nvidia" GPU/);
}));

// Regression of the real fix (31/10/2026): nvenc's own manifest used to declare
// compatibleCon.gpuMode: ["guest"] only, so this combination was rejected (409) by
// incompatibilityReason on a gpuMode=host image even though moduleGate.requiredModuleIds itself
// never forbade requesting both (see instanceOptions.test.js) -- nvenc now also accepts "host"
// (vtest_gpu_encode_dmabuf() branches on the real dma-buf venus3d leaves behind instead of a
// memfd, see nvenc's own README), so the two modules are no longer mutually exclusive.
test('moduleGate.check: nvenc and venus3d both pass together on a gpuMode=host NVIDIA image', (t) => withTempAcceptanceStore(async () => {
  t.mock.method(hwAccel, 'detectGpuVendor', async () => 'nvidia');
  acceptance.record({ moduleId: 'nvenc', version: manifests.get('nvenc').version });
  acceptance.record({ moduleId: 'venus3d', version: manifests.get('venus3d').version });

  const result = await moduleGate.check(imgHwEncCapable, ['nvenc', 'venus3d']);
  assert.equal(result.ok, true);
}));

// #10: gl-nvidia and venus3d are mutually exclusive (both drive gpuMode=host onto the same guest
// socket). gl-nvidia declares conflictaCon: ["venus3d"]; moduleGate.check must reject the pair.
test('moduleGate.check: gl-nvidia and venus3d cannot be requested on the same instance', (t) => withTempAcceptanceStore(async () => {
  t.mock.method(hwAccel, 'detectGpuVendor', async () => 'nvidia');
  acceptance.record({ moduleId: 'gl-nvidia', version: manifests.get('gl-nvidia').version });
  acceptance.record({ moduleId: 'venus3d', version: manifests.get('venus3d').version });

  const result = await moduleGate.check(imgHwEncCapable, ['gl-nvidia', 'venus3d']);
  assert.equal(result.ok, false);
  assert.equal(result.httpStatus, 409);
  assert.match(result.error, /cannot be used together/);
}));

// #10: each alone on a gpuMode=host NVIDIA image is fine (the conflict is only the pair).
test('moduleGate.check: gl-nvidia alone passes on a gpuMode=host NVIDIA image', (t) => withTempAcceptanceStore(async () => {
  t.mock.method(hwAccel, 'detectGpuVendor', async () => 'nvidia');
  acceptance.record({ moduleId: 'gl-nvidia', version: manifests.get('gl-nvidia').version });

  const result = await moduleGate.check(imgHwEncCapable, ['gl-nvidia']);
  assert.equal(result.ok, true);
}));

test('moduleGate.check: an image without modules with hostGpuVendor never calls detectGpuVendor', (t) => withTempAcceptanceStore(async () => {
  const spy = t.mock.method(hwAccel, 'detectGpuVendor', async () => 'nvidia');
  await moduleGate.check(imgWithoutModules);
  assert.equal(spy.mock.calls.length, 0);
}));

test('moduleManifests.validateManifest: stage 7 requires a valid "schedule.intervalMs"', () => {
  const base = {
    id: 'fx', nombre: 'Fixture', descripcion: 'd', esTerceroNoLibre: false,
    queToca: ['x'], compatibleCon: { androidVersion: [15], gpuMode: ['host'] }, version: 1,
  };
  assert.throws(
    () => manifests.validateManifest({ ...base, etapa: [7] }, 'fixture'),
    /schedule/,
  );
  assert.throws(
    () => manifests.validateManifest({ ...base, etapa: [7], schedule: { intervalMs: 0 } }, 'fixture'),
    /intervalMs/,
  );
  assert.doesNotThrow(
    () => manifests.validateManifest({ ...base, etapa: [7], schedule: { intervalMs: 900_000 } }, 'fixture'),
  );
  // Stage 3-6 modules are unaffected -- no schedule required when 7 isn't declared.
  assert.doesNotThrow(() => manifests.validateManifest({ ...base, etapa: [4] }, 'fixture'));
});
