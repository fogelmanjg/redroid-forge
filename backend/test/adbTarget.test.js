'use strict';

// #71 piece 4 (mover 4) -- how the forge resolves an instance's ADB endpoint (loopback today,
// bridge IP once network: host is dropped).
const test = require('node:test');
const assert = require('node:assert/strict');
const { instanceAdbTarget, adbViaBridge, CONTAINER_ADB_PORT } = require('../src/lib/adbTarget');

const inst = { id: 'i1', name: 'one', adbPort: 5571, containerId: 'c1' };

test('adbViaBridge reads the env flag', () => {
  assert.equal(adbViaBridge({}), false);
  assert.equal(adbViaBridge({ REDROID_FORGE_ADB_VIA_BRIDGE: '0' }), false);
  assert.equal(adbViaBridge({ REDROID_FORGE_ADB_VIA_BRIDGE: '1' }), true);
});

test('loopback mode (default): 127.0.0.1 + the published adbPort', async () => {
  const t = await instanceAdbTarget(inst, { viaBridge: false });
  assert.deepEqual(t, { host: '127.0.0.1', port: 5571 });
});

test('bridge mode: the container bridge IP + 5555', async () => {
  const runtime = { getBridgeIp: async (id) => { assert.equal(id, 'c1'); return '172.18.0.9'; } };
  const t = await instanceAdbTarget(inst, { viaBridge: true, runtime });
  assert.deepEqual(t, { host: '172.18.0.9', port: CONTAINER_ADB_PORT });
  assert.equal(CONTAINER_ADB_PORT, 5555);
});

test('bridge mode with no resolvable IP throws 503 (do not fall back to a wrong endpoint)', async () => {
  const runtime = { getBridgeIp: async () => null };
  await assert.rejects(instanceAdbTarget(inst, { viaBridge: true, runtime }), (e) => e.httpStatus === 503);
});
