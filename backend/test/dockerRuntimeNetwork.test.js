'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { restoreNetwork } = require('../src/lib/dockerRuntime');

// A start that fails because its address was not up yet leaves the container without a network, and
// the next start works but with no network at all.
const run = async (mode, networks, connect = async () => {}) => {
  const calls = [];
  const container = {
    inspect: async () => ({ Id: 'abc', Name: '/a', HostConfig: { NetworkMode: mode }, NetworkSettings: { Networks: networks } }),
  };
  const api = { getNetwork: (name) => ({ connect: async (o) => { calls.push([name, o.Container]); await connect(); } }) };
  return { restored: await restoreNetwork(container, api), calls };
};

test('a container that lost its network is connected to it again', async () => {
  assert.deepEqual(await run('bridge', {}), { restored: true, calls: [['bridge', 'abc']] });
  assert.deepEqual(await run('default', {}), { restored: true, calls: [['bridge', 'abc']] });
  assert.deepEqual(await run('forge-net', {}), { restored: true, calls: [['forge-net', 'abc']] });
});

test('one that has its network, or never had one, is left alone', async () => {
  assert.deepEqual(await run('bridge', { bridge: { IPAddress: '' } }), { restored: false, calls: [] });
  for (const mode of ['host', 'none', 'container:other']) {
    assert.deepEqual(await run(mode, {}), { restored: false, calls: [] });
  }
});

test('a failure does not stop the start', async () => {
  assert.equal((await run('bridge', {}, async () => { throw new Error('no'); })).restored, false);
});
