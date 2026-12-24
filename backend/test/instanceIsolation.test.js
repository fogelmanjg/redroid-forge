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
  assert.deepStrictEqual(iso.parseNetworkInspect(json, 'redroid-forge-prod'), { bridge: 'rdfnet0', forgeIp: '10.88.0.2', forgeMac: null });
});

test('parseNetworkInspect: also pulls the forge endpoint MAC when present', () => {
  const json = JSON.stringify([{
    Options: { 'com.docker.network.bridge.name': 'rdfnet0' },
    Containers: { def: { Name: 'redroid-forge', IPv4Address: '10.88.0.2/24', MacAddress: '02:42:0A:58:00:02' } },
  }]);
  assert.deepStrictEqual(iso.parseNetworkInspect(json, 'redroid-forge'), { bridge: 'rdfnet0', forgeIp: '10.88.0.2', forgeMac: '02:42:0a:58:00:02' });
});

test('chainRuleArgs(forgeIp, veth): rule 2 also matches the bridge port (physdev-in)', () => {
  const rules = iso.chainRuleArgs('10.88.0.2', 'veth1a2b3c');
  assert.ok(rules[1].includes('-s') && rules[1].includes('10.88.0.2'));
  assert.ok(rules[1].includes('physdev') && rules[1].includes('--physdev-in') && rules[1].includes('veth1a2b3c'));
  assert.ok(rules[1].includes('ACCEPT'));
  // a junk veth never reaches iptables
  assert.throws(() => iso.chainRuleArgs('10.88.0.2', 'bad veth'), /invalid bridge interface/);
});

test('parseLinks: parses ifindex, name, peer ifindex, mac, master from `ip -o link`', () => {
  const host = '7: veth1a2b3c@if2: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 master rdfnet0 state UP link/ether 3a:1b:2c:3d:4e:5f brd ff:ff:ff:ff:ff:ff';
  const [l] = iso.parseLinks(host);
  assert.strictEqual(l.ifindex, 7);
  assert.strictEqual(l.name, 'veth1a2b3c');
  assert.strictEqual(l.peerIfindex, 2);
  assert.strictEqual(l.master, 'rdfnet0');
  assert.strictEqual(l.mac, '3a:1b:2c:3d:4e:5f');
});

test('forgeVethFromLinks: MAC -> container peer ifindex -> host veth, verifying the bridge', () => {
  const containerLinks = [
    '1: lo: <LOOPBACK,UP> mtu 65536 link/loopback 00:00:00:00:00:00 brd 00:00:00:00:00:00',
    '2: eth0@if7: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 link/ether 02:42:0a:58:00:02 brd ff:ff:ff:ff:ff:ff',
    '3: eth1@if9: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500 link/ether 02:42:ac:11:00:02 brd ff:ff:ff:ff:ff:ff',
  ].join('\n');
  const hostLinks = [
    '7: veth1a2b3c@if2: <...> master rdfnet0 state UP link/ether 3a:1b:2c:3d:4e:5f brd ff:ff:ff:ff:ff:ff',
    '9: vethZZZ@if3: <...> master docker0 state UP link/ether aa:bb:cc:dd:ee:ff brd ff:ff:ff:ff:ff:ff',
  ].join('\n');
  // picks the interface by the forge MAC (eth0, not eth1) -> its peer if7 -> host veth1a2b3c on rdfnet0
  assert.strictEqual(iso.forgeVethFromLinks(containerLinks, hostLinks, '02:42:0A:58:00:02', 'rdfnet0'), 'veth1a2b3c');
  // wrong MAC not found
  assert.throws(() => iso.forgeVethFromLinks(containerLinks, hostLinks, '00:11:22:33:44:55', 'rdfnet0'), /could not find the forge interface/);
  // resolved veth enslaved to a different bridge is rejected (never match the wrong port)
  assert.throws(() => iso.forgeVethFromLinks(containerLinks, hostLinks, '02:42:ac:11:00:02', 'rdfnet0'), /not the instance bridge/);
  // malformed MAC
  assert.throws(() => iso.forgeVethFromLinks(containerLinks, hostLinks, 'nope', 'rdfnet0'), /invalid forge MAC/);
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
  // no MacAddress in this inspect -> veth cannot be resolved -> falls back to the source-IP rule
  assert.deepStrictEqual(r, { ensured: true, bridge: 'rdfnet0', forgeIp: '10.88.0.2', forgeVeth: null, degraded: true });

  const flat = calls.map((c) => c.join(' '));
  assert.ok(flat.some((c) => c === 'docker network inspect redroid-forge-net'), 'inspects the network');
  assert.ok(flat.some((c) => c.startsWith('iptables -F REDROID_FORGE_ISO')), 'flushes the chain');
  assert.ok(flat.some((c) => c.includes('-A REDROID_FORGE_ISO') && c.includes('10.88.0.2') && c.includes('ACCEPT')), 'forge ACCEPT appended');
  assert.ok(flat.some((c) => c.includes('-A REDROID_FORGE_ISO') && c.endsWith('DROP')), 'DROP appended');
  const insert = flat.find((c) => c.startsWith('iptables -I FORWARD 1'));
  assert.ok(insert && insert.includes('rdfnet0') && insert.endsWith('REDROID_FORGE_ISO'), 'FORWARD hook inserted at top');
});

test('host ensure: resolves the forge veth and installs the physdev rule', async () => {
  const inspectJson = JSON.stringify([{
    Options: { 'com.docker.network.bridge.name': 'rdfnet0' },
    Containers: { f: { Name: 'redroid-forge', IPv4Address: '10.88.0.2/24', MacAddress: '02:42:0a:58:00:02' } },
  }]);
  const containerLinks = '2: eth0@if7: <UP> mtu 1500 link/ether 02:42:0a:58:00:02 brd ff:ff:ff:ff:ff:ff';
  const hostLinks = '7: veth1a2b3c@if2: <UP> mtu 1500 master rdfnet0 state UP link/ether 3a:1b:2c:3d:4e:5f brd ff:ff:ff:ff:ff:ff';
  const calls = [];
  const exec = (file, args, cb) => {
    calls.push([file, ...args].join(' '));
    if (file === 'docker' && args[0] === 'network' && args[1] === 'inspect') return cb(null, inspectJson, '');
    if (file === 'docker' && args[0] === 'inspect') return cb(null, '12345\n', '');
    if (file === 'nsenter') return cb(null, containerLinks, '');
    if (file === 'ip' && args[0] === '-o') return cb(null, hostLinks, '');
    if (file === 'iptables' && args[0] === '-S') return cb(null, '', '');
    return cb(null, '', '');
  };
  const logs = [];
  const rt = createInstanceIsolation({ exec, log: (m) => logs.push(m) });
  const r = await rt.ensure({ networkName: 'redroid-forge-net', selfContainer: 'redroid-forge' });
  assert.deepStrictEqual(r, { ensured: true, bridge: 'rdfnet0', forgeIp: '10.88.0.2', forgeVeth: 'veth1a2b3c', degraded: false });
  assert.ok(calls.some((c) => c === 'nsenter -t 12345 -n ip -o link'), 'entered the forge netns');
  const accept = calls.find((c) => c.includes('-A REDROID_FORGE_ISO') && c.includes('ACCEPT') && c.includes('10.88.0.2'));
  assert.ok(accept.includes('--physdev-in veth1a2b3c'), 'forge ACCEPT matches the bridge port');
  assert.strictEqual(logs.length, 0, 'no fallback warning when resolution succeeds');
});

test('host ensure: falls back to the source-IP rule and warns when veth resolution fails', async () => {
  const inspectJson = JSON.stringify([{
    Options: { 'com.docker.network.bridge.name': 'rdfnet0' },
    Containers: { f: { Name: 'redroid-forge', IPv4Address: '10.88.0.2/24', MacAddress: '02:42:0a:58:00:02' } },
  }]);
  const exec = (file, args, cb) => {
    if (file === 'docker' && args[0] === 'network') return cb(null, inspectJson, '');
    if (file === 'docker' && args[0] === 'inspect') return cb(null, '12345\n', '');
    if (file === 'nsenter') return cb(null, '2: eth0@if7: link/ether 02:42:0a:58:00:02 brd ff:ff:ff:ff:ff:ff', '');
    if (file === 'ip' && args[0] === '-o') return cb(null, '', ''); // host veth with ifindex 7 missing
    if (file === 'iptables' && args[0] === '-S') return cb(null, '', '');
    return cb(null, '', '');
  };
  const logs = [];
  const rt = createInstanceIsolation({ exec, log: (m) => logs.push(m) });
  const r = await rt.ensure({ networkName: 'redroid-forge-net', selfContainer: 'redroid-forge' });
  assert.strictEqual(r.forgeVeth, null);
  assert.ok(logs.some((m) => /could not resolve the forge veth/.test(m)), 'warned about the fallback');
});

test('host ensure: if iptables rejects the physdev rule, retries without the veth', async () => {
  const inspectJson = JSON.stringify([{
    Options: { 'com.docker.network.bridge.name': 'rdfnet0' },
    Containers: { f: { Name: 'redroid-forge', IPv4Address: '10.88.0.2/24', MacAddress: '02:42:0a:58:00:02' } },
  }]);
  const containerLinks = '2: eth0@if7: <UP> link/ether 02:42:0a:58:00:02 brd ff:ff:ff:ff:ff:ff';
  const hostLinks = '7: veth1a2b3c@if2: <UP> master rdfnet0 link/ether 3a:1b:2c:3d:4e:5f brd ff:ff:ff:ff:ff:ff';
  const appended = [];
  const exec = (file, args, cb) => {
    if (file === 'docker' && args[0] === 'network') return cb(null, inspectJson, '');
    if (file === 'docker' && args[0] === 'inspect') return cb(null, '12345\n', '');
    if (file === 'nsenter') return cb(null, containerLinks, '');
    if (file === 'ip' && args[0] === '-o') return cb(null, hostLinks, '');
    if (file === 'iptables' && args[0] === '-S') return cb(null, '', '');
    if (file === 'iptables' && args[0] === '-A') {
      appended.push(args.join(' '));
      if (args.includes('physdev')) return cb(new Error('iptables: No chain/target/match by that name'));
      return cb(null, '', '');
    }
    return cb(null, '', '');
  };
  const logs = [];
  const rt = createInstanceIsolation({ exec, log: (m) => logs.push(m) });
  const r = await rt.ensure({ networkName: 'redroid-forge-net', selfContainer: 'redroid-forge' });
  assert.strictEqual(r.forgeVeth, null, 'reported as fallen back');
  assert.ok(logs.some((m) => /physdev rule failed/.test(m)), 'warned about the physdev fallback');
  // the final chain has a plain source-IP ACCEPT, no physdev
  assert.ok(appended.some((a) => a.includes('10.88.0.2') && !a.includes('physdev')), 'installed the source-IP rule');
});

test('host ensure: refuses a bad network name before any docker/iptables call', async () => {
  const { exec, calls } = fakeExec('[]');
  const rt = createInstanceIsolation({ exec });
  await assert.rejects(() => rt.ensure({ networkName: 'bad name', selfContainer: 'x' }), /invalid instance network name/);
  assert.strictEqual(calls.length, 0);
});
