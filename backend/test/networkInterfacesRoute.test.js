'use strict';

// #71 piece 2: GET /network/interfaces serves the DECLARED list when set (authoritative), else
// falls back to discovery (os.networkInterfaces) filtered by the heuristic + admin overrides.
// Exercises the pure interfacesFor() the route delegates to. See routes/network.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const { interfacesFor } = require('../src/routes/network');

const explode = () => { throw new Error('rawAddresses (discovery) must not be called when declared'); };

test('declared list is authoritative: mapped to UI shape, discovery NOT consulted', () => {
  const s = { declaredInterfaces: [{ address: '192.168.1.50', label: 'LAN' }, { address: '100.73.0.50', label: 'Tailscale' }] };
  const out = interfacesFor(s, { rawAddresses: explode });
  assert.deepEqual(out, [
    { iface: 'LAN', address: '192.168.1.50', family: 'IPv4', internal: false, declared: true },
    { iface: 'Tailscale', address: '100.73.0.50', family: 'IPv4', internal: false, declared: true },
  ]);
});

test('declared entry with no label: iface falls back to the address', () => {
  const out = interfacesFor({ declaredInterfaces: [{ address: '10.0.0.9', label: '' }] }, { rawAddresses: explode });
  assert.equal(out[0].iface, '10.0.0.9');
});

test('declared IPv6: family inferred as IPv6', () => {
  const out = interfacesFor({ declaredInterfaces: [{ address: '2001:db8::1', label: 'v6' }] }, { rawAddresses: explode });
  assert.equal(out[0].family, 'IPv6');
});

test('declared EMPTY [] is still authoritative (empty menu), not discovery', () => {
  assert.deepEqual(interfacesFor({ declaredInterfaces: [] }, { rawAddresses: explode }), []);
});

test('nothing declared -> discovery, filtered by overrides', () => {
  const raw = () => [
    { iface: 'eth0', address: '192.168.1.5', family: 'IPv4', internal: false },
    { iface: 'veth9', address: '10.1.2.3', family: 'IPv4', internal: false },
  ];
  const out = interfacesFor(
    { declaredInterfaces: null, networkInterfaceOverrides: { eth0: true, veth9: false } },
    { rawAddresses: raw },
  );
  assert.deepEqual(out.map((a) => a.iface), ['eth0']);
});

test('nothing in setting but env declares -> declared path wins over discovery', () => {
  const prev = process.env.REDROID_FORGE_DECLARED_INTERFACES;
  process.env.REDROID_FORGE_DECLARED_INTERFACES = 'LAN=192.168.1.50';
  try {
    const out = interfacesFor({ declaredInterfaces: null }, { rawAddresses: explode });
    assert.deepEqual(out, [{ iface: 'LAN', address: '192.168.1.50', family: 'IPv4', internal: false, declared: true }]);
  } finally {
    if (prev === undefined) delete process.env.REDROID_FORGE_DECLARED_INTERFACES;
    else process.env.REDROID_FORGE_DECLARED_INTERFACES = prev;
  }
});
