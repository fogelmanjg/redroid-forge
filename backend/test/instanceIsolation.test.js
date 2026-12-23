'use strict';

const test = require('node:test');
const assert = require('node:assert');
const iso = require('../src/lib/instanceIsolation');
const { createInstanceIsolation } = require('../../helper/instanceIsolationHost');

// #1.6.9 instance isolation -- the pure rule builders/validators and the host module's I/O orchestration
// (with an injected exec, no real iptables/docker). Enforces: within the isolated bridge, the forge's
// traffic + established replies ACCEPT, everything else DROP.

// ---- pure lib ----

test('assertNetworkName / assertBridgeIface / assertIpv4 reject junk', () => {
  for (const bad of ['', 'a b', 'has/slash', ';rm', 'x'.repeat(65), 123, null]) {
    assert.throws(() => iso.assertNetworkName(bad), /invalid instance network name/);
  }
  for (const bad of ['', 'this-iface-name-is-way-too-long', 'a b', null]) {
    assert.throws(() => iso.assertBridgeIface(bad), /invalid bridge interface/);
  }
  for (const bad of ['', '10.0.0', '10.0.0.256', '10.0.0.1/24', 'a.b.c.d', 999, null]) {
    assert.throws(() => iso.assertIpv4(bad), /invalid forge IP/);
  }
  assert.strictEqual(iso.assertNetworkName('redroid-forge-net'), 'redroid-forge-net');
  assert.strictEqual(iso.assertBridgeIface('rdfnet0'), 'rdfnet0');
  assert.strictEqual(iso.assertIpv4('10.88.0.2'), '10.88.0.2');
});

test('chainRuleArgs: ESTABLISHED accept, forge-IP accept, then DROP, all in our chain + comment', () => {
  const rules = iso.chainRuleArgs('10.88.0.2');
  assert.strictEqual(rules.length, 3);
  assert.ok(rules[0].includes('ESTABLISHED,RELATED') && rules[0].includes('ACCEPT'));
  assert.ok(rules[1].includes('-s') && rules[1].includes('10.88.0.2') && rules[1].includes('ACCEPT'));
  assert.strictEqual(rules[2][rules[2].length - 1], 'DROP');
  for (const r of rules) {
    assert.strictEqual(r[0], iso.CHAIN);
    assert.ok(r.includes('--comment') && r.includes(iso.FW_COMMENT));
  }
});

test('chainRuleArgs rejects a bad forge IP (never reaches iptables)', () => {
  assert.throws(() => iso.chainRuleArgs('10.0.0.1; reboot'), /invalid forge IP/);
});

test('forwardHookArgs: jump for intra-bridge traffic only, tagged', () => {
  const h = iso.forwardHookArgs('rdfnet0');
  assert.deepStrictEqual(h.slice(0, 5), ['FORWARD', '-i', 'rdfnet0', '-o', 'rdfnet0']);
  assert.ok(h.includes(iso.FW_COMMENT) && h[h.length - 1] === iso.CHAIN);
});

test('parseNetworkInspect: pulls bridge name + the forge endpoint IP', () => {
  const json = JSON.stringify([{
    Options: { 'com.docker.network.bridge.name': 'rdfnet0' },
    Containers: {
      abc: { Name: 'redroid-cifi', IPv4Address: '10.88.0.5/24' },
      def: { Name: 'redroid-forge-prod', IPv4Address: '10.88.0.2/24' },
    },
  }]);
  assert.deepStrictEqual(iso.parseNetworkInspect(json, 'redroid-forge-prod'), { bridge: 'rdfnet0', forgeIp: '10.88.0.2' });
});

test('parseNetworkInspect: throws when forge not attached yet / no bridge name / bad json', () => {
  const noForge = JSON.stringify([{ Options: { 'com.docker.network.bridge.name': 'rdfnet0' }, Containers: {} }]);
  assert.throws(() => iso.parseNetworkInspect(noForge, 'redroid-forge'), /not attached to the instance network/);
  const noBridge = JSON.stringify([{ Options: {}, Containers: { a: { Name: 'redroid-forge', IPv4Address: '10.88.0.2/24' } } }]);
  assert.throws(() => iso.parseNetworkInspect(noBridge, 'redroid-forge'), /no fixed bridge name/);
  assert.throws(() => iso.parseNetworkInspect('not json', 'redroid-forge'), /could not parse/);
});

// ---- host module (injected exec) ----

function fakeExec(inspectJson) {
  const calls = [];
  const exec = (file, args, cb) => {
    calls.push([file, ...args]);
    if (file === 'docker' && args[0] === 'network' && args[1] === 'inspect') return cb(null, inspectJson, '');
    if (file === 'iptables' && args[0] === '-S') return cb(null, '', ''); // no leftover hooks
    return cb(null, '', '');
  };
  return { exec, calls };
}

test('host ensure: inspects the net, (re)builds the chain, hooks FORWARD at top', async () => {
  const inspectJson = JSON.stringify([{
    Options: { 'com.docker.network.bridge.name': 'rdfnet0' },
    Containers: { f: { Name: 'redroid-forge', IPv4Address: '10.88.0.2/24' } },
  }]);
  const { exec, calls } = fakeExec(inspectJson);
  const rt = createInstanceIsolation({ exec });
  const r = await rt.ensure({ networkName: 'redroid-forge-net', selfContainer: 'redroid-forge' });
  assert.deepStrictEqual(r, { ensured: true, bridge: 'rdfnet0', forgeIp: '10.88.0.2' });

  const flat = calls.map((c) => c.join(' '));
  assert.ok(flat.some((c) => c === 'docker network inspect redroid-forge-net'), 'inspects the network');
  assert.ok(flat.some((c) => c.startsWith('iptables -F REDROID_FORGE_ISO')), 'flushes the chain');
  assert.ok(flat.some((c) => c.includes('-A REDROID_FORGE_ISO') && c.includes('10.88.0.2') && c.includes('ACCEPT')), 'forge ACCEPT appended');
  assert.ok(flat.some((c) => c.includes('-A REDROID_FORGE_ISO') && c.endsWith('DROP')), 'DROP appended');
  const insert = flat.find((c) => c.startsWith('iptables -I FORWARD 1'));
  assert.ok(insert && insert.includes('rdfnet0') && insert.endsWith('REDROID_FORGE_ISO'), 'FORWARD hook inserted at top');
});

test('host ensure: refuses a bad network name before any docker/iptables call', async () => {
  const { exec, calls } = fakeExec('[]');
  const rt = createInstanceIsolation({ exec });
  await assert.rejects(() => rt.ensure({ networkName: 'bad name', selfContainer: 'x' }), /invalid instance network name/);
  assert.strictEqual(calls.length, 0);
});
