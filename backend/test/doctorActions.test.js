// #47: the Doctor offers the action next to what it finds.
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');

process.env.REDROID_FORGE_SETTINGS_FILE = path.join(os.tmpdir(), `redroid-forge-test-doctoractions-${process.pid}.json`);
const doctor = require('../src/lib/doctor');

test('module contracts: ok when all accepted; warn with an "open Modules" action when one waits', () => {
  const base = {
    instances: () => [{ name: 'game', id: 'a' }, { name: 'other', id: 'b' }],
    requiredFor: (i) => (i.id === 'a' ? ['m1', 'm2'] : ['m2']),
    manifest: (id) => ({ id, version: 3 }),
  };
  assert.equal(doctor.checkModuleContracts({ ...base, accepted: () => true }).status, 'ok');
  const r = doctor.checkModuleContracts({ ...base, accepted: (id) => id === 'm1' });
  assert.equal(r.status, 'warn');
  assert.match(r.detail, /1 module contract\(s\).*m2 \(game, other\)/);
  assert.deepEqual(r.actions, [{ kind: 'open', tab: 'modules', label: 'doctor.action.openModules' }]);
});

test('module contracts: modules without a manifest are ignored', () => {
  const r = doctor.checkModuleContracts({
    instances: () => [{ name: 'g', id: 'a' }], requiredFor: () => ['gone'], manifest: () => null, accepted: () => false,
  });
  assert.equal(r.status, 'ok');
});

test('Android ID not registered: offers Google\'s page and "mark as registered"', () => {
  const [c] = doctor.checkAndroidIdRegistration({
    list: () => [{ id: 'x y', name: 'g', hasGapps: true, androidId: '123', createdAt: new Date().toISOString() }],
  });
  assert.equal(c.actions[0].kind, 'url');
  assert.equal(c.actions[1].kind, 'call');
  assert.equal(c.actions[1].path, '/instances/x%20y/android-id/registered');
  assert.ok(c.actions[1].confirm);
});

test('left-behind video session: offers restarting that instance', async () => {
  const inst = { id: 'i1', name: 'g', containerId: 'c' };
  const r = await doctor.checkActiveVideoSessions({
    list: () => [inst], isRunning: async () => true, ownScids: () => new Set(),
    psScrcpy: async () => 'app_process / com.genymobile.scrcpy.Server 3.1 scid=1 cleanup=false\n',
  });
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0].path, '/instances/i1/restart');
  assert.deepEqual(r.actions[0].params, { name: 'g' });
});

test('host memory over the RAM: offers Instances and Settings', async () => {
  const r = await doctor.checkHostMemory({
    instances: () => [{ containerId: 'x', memoryMb: 9000 }], isRunning: () => true, headroomMb: () => 384, hostMb: () => 4000,
  });
  assert.deepEqual(r.actions.map((a) => a.tab), ['instances', 'settings']);
});
