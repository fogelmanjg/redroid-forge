// Coverage of doctor.js checkGpu() -- specifically telling "this host has no GPU" (bare metal, a
// missing /dev/dri really means no GPU) apart from "the forge just can't SEE the GPU from inside
// its own container" (bridge/unprivileged publish, #71), where the fix is REDROID_FORGE_DRM_NODE
// (#91/#109), not installing drivers. Found on n02 (23/12/2026): a containerised forge on a host
// WITH a usable GPU reported "no GPU" and silently ran without hw encode.
const test = require('node:test');
const assert = require('node:assert/strict');
const doctor = require('../src/lib/doctor');

// existsSync stub: only the given paths "exist".
function exists(...present) {
  const set = new Set(present);
  return (p) => set.has(p);
}

test('bare-metal forge with no /dev/dri: genuinely no GPU, suggests installing drivers', () => {
  const r = doctor.checkGpu({ env: {}, existsSync: exists() });
  assert.equal(r.status, 'warn');
  assert.match(r.detail, /does not exist on this host/);
  assert.match(r.fix, /Install the corresponding GPU drivers/);
  assert.doesNotMatch(r.fix, /REDROID_FORGE_DRM_NODE/);
});

test('containerised forge (publish=docker) with no visible /dev/dri and no forced node: warns it is NOT "no GPU", points at REDROID_FORGE_DRM_NODE', () => {
  const r = doctor.checkGpu({ env: { REDROID_FORGE_PUBLISH: 'docker' }, existsSync: exists() });
  assert.equal(r.status, 'warn');
  assert.match(r.detail, /not visible from inside this forge's container/);
  assert.match(r.detail, /does NOT mean the host has no GPU/);
  assert.match(r.fix, /REDROID_FORGE_DRM_NODE=\/dev\/dri\/renderD128/);
});

test('containerised forge detected via /.dockerenv (not publish=docker): same actionable warning', () => {
  const r = doctor.checkGpu({ env: {}, existsSync: exists('/.dockerenv') });
  assert.equal(r.status, 'warn');
  assert.match(r.fix, /REDROID_FORGE_DRM_NODE/);
});

test('REDROID_FORGE_DRM_NODE set while /dev/dri is invisible: ok, sidecar uses the host node directly', () => {
  const r = doctor.checkGpu({
    env: { REDROID_FORGE_PUBLISH: 'docker', REDROID_FORGE_DRM_NODE: '/dev/dri/renderD128' },
    existsSync: exists(),
  });
  assert.equal(r.status, 'ok');
  assert.match(r.detail, /REDROID_FORGE_DRM_NODE=\/dev\/dri\/renderD128/);
  assert.match(r.detail, /created on the host/);
});

test('/dev/dri present: ok and lists the render nodes', () => {
  const r = doctor.checkGpu({
    env: {},
    existsSync: exists('/dev/dri'),
    readdirSync: () => ['card0', 'renderD128'],
  });
  assert.equal(r.status, 'ok');
  assert.match(r.detail, /renderD128/);
});
