'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { instanceNetwork, pickInstanceIp } = require('../src/lib/dockerRuntime');

// #1.6.9 (instance isolation): instances move from the shared docker0 bridge onto a dedicated,
// inter-container-isolated network when the host opts in via REDROID_FORGE_INSTANCE_NETWORK. These
// cover the two pure helpers behind that: which network name is in effect, and which IP the forge
// dials to reach an instance's ADB once it may be on that network instead of `bridge`.

function withEnv(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'REDROID_FORGE_INSTANCE_NETWORK');
  const prev = process.env.REDROID_FORGE_INSTANCE_NETWORK;
  if (value === undefined) delete process.env.REDROID_FORGE_INSTANCE_NETWORK;
  else process.env.REDROID_FORGE_INSTANCE_NETWORK = value;
  try { fn(); } finally {
    if (had) process.env.REDROID_FORGE_INSTANCE_NETWORK = prev;
    else delete process.env.REDROID_FORGE_INSTANCE_NETWORK;
  }
}

test('instanceNetwork: unset / empty / whitespace -> null (legacy bridge)', () => {
  withEnv(undefined, () => assert.strictEqual(instanceNetwork(), null));
  withEnv('', () => assert.strictEqual(instanceNetwork(), null));
  withEnv('   ', () => assert.strictEqual(instanceNetwork(), null));
});

test('instanceNetwork: set -> trimmed name', () => {
  withEnv('  redroid-forge-net  ', () => assert.strictEqual(instanceNetwork(), 'redroid-forge-net'));
});

test('pickInstanceIp: prefers the configured isolated network over bridge', () => {
  const nets = {
    bridge: { IPAddress: '172.17.0.9' },
    'redroid-forge-net': { IPAddress: '10.201.0.7' },
  };
  assert.strictEqual(pickInstanceIp(nets, 'redroid-forge-net'), '10.201.0.7');
});

test('pickInstanceIp: falls back to bridge when no isolated network configured (legacy)', () => {
  const nets = { bridge: { IPAddress: '172.17.0.9' } };
  assert.strictEqual(pickInstanceIp(nets, null), '172.17.0.9');
});

test('pickInstanceIp: isolated configured but instance still only on bridge -> bridge', () => {
  // A not-yet-recreated instance during migration: configured name exists, but this container
  // has not been moved onto it yet. We must still reach it (on bridge) rather than return nothing.
  const nets = { bridge: { IPAddress: '172.17.0.9' } };
  assert.strictEqual(pickInstanceIp(nets, 'redroid-forge-net'), '172.17.0.9');
});

test('pickInstanceIp: no bridge, single other network -> that one', () => {
  const nets = { 'some-other-net': { IPAddress: '10.5.0.3' } };
  assert.strictEqual(pickInstanceIp(nets, 'redroid-forge-net'), '10.5.0.3');
});

test('pickInstanceIp: empty / no IPs -> undefined', () => {
  assert.strictEqual(pickInstanceIp({}, 'redroid-forge-net'), undefined);
  assert.strictEqual(pickInstanceIp({ bridge: {} }, null), undefined);
});
