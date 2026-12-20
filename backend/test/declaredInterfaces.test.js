'use strict';

// #71 "declare, don't discover" -- the DECLARED host interfaces a forge may use. Piece 1: parsing,
// validation and the env->setting precedence. See lib/declaredInterfaces.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const di = require('../src/lib/declaredInterfaces');

test('normalizeEntry: bare IPv4/IPv6 string -> {address, label:""}', () => {
  assert.deepEqual(di.normalizeEntry('192.168.1.50'), { address: '192.168.1.50', label: '' });
  assert.deepEqual(di.normalizeEntry('2001:db8::1'), { address: '2001:db8::1', label: '' });
});

test('normalizeEntry: object with label, trims + caps + strips control chars', () => {
  assert.deepEqual(di.normalizeEntry({ address: ' 10.0.0.1 ', label: '  LAN  ' }), { address: '10.0.0.1', label: 'LAN' });
  const long = 'x'.repeat(100);
  assert.equal(di.normalizeEntry({ address: '10.0.0.1', label: long }).label.length, di.MAX_LABEL);
  assert.equal(di.normalizeEntry({ address: '10.0.0.1', label: 'a\u0000b\u001fc' }).label, 'abc');
});

test('normalizeEntry: non-IP / bad shapes -> null', () => {
  assert.equal(di.normalizeEntry('not-an-ip'), null);
  assert.equal(di.normalizeEntry('g'), null); // too short for IP_SHAPE_RE
  assert.equal(di.normalizeEntry(42), null);
  assert.equal(di.normalizeEntry(null), null);
  assert.equal(di.normalizeEntry([]), null);
  assert.equal(di.normalizeEntry({ label: 'no address' }), null);
});

test('parseEnv: comma-separated, label=address, first "=" splits so IPv6 survives', () => {
  assert.deepEqual(
    di.parseEnv('LAN=192.168.1.50, Tailscale=100.73.0.50 , 10.0.0.9'),
    [
      { address: '192.168.1.50', label: 'LAN' },
      { address: '100.73.0.50', label: 'Tailscale' },
      { address: '10.0.0.9', label: '' },
    ],
  );
  assert.deepEqual(di.parseEnv('v6=2001:db8::1'), [{ address: '2001:db8::1', label: 'v6' }]);
});

test('parseEnv: drops invalid entries, dedupes by address (first label wins), empty -> null', () => {
  assert.deepEqual(di.parseEnv('LAN=192.168.1.50, nope, dup=192.168.1.50'),
    [{ address: '192.168.1.50', label: 'LAN' }]);
  assert.equal(di.parseEnv(''), null);
  assert.equal(di.parseEnv('   '), null);
  assert.equal(di.parseEnv('garbage, also-garbage'), null);
  assert.equal(di.parseEnv(undefined), null);
});

test('validate: null is allowed (clears the override)', () => {
  assert.deepEqual(di.validate(null), { ok: true, value: null });
});

test('validate: non-array -> error', () => {
  assert.equal(di.validate('192.168.1.50').ok, false);
  assert.equal(di.validate({ address: '192.168.1.50' }).ok, false);
});

test('validate: array of strings/objects -> normalized + deduped', () => {
  const r = di.validate(['192.168.1.50', { address: '100.73.0.50', label: 'Tailscale' }, '192.168.1.50']);
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, [
    { address: '192.168.1.50', label: '' },
    { address: '100.73.0.50', label: 'Tailscale' },
  ]);
});

test('validate: a bad entry rejects the whole array with a 400-style message', () => {
  const r = di.validate(['192.168.1.50', 'not-an-ip']);
  assert.equal(r.ok, false);
  assert.match(r.error, /invalid entry/);
});

test('resolve: setting (non-null) wins over env, even when []', () => {
  const env = { REDROID_FORGE_DECLARED_INTERFACES: 'LAN=192.168.1.50' };
  assert.deepEqual(di.resolve({ declaredInterfaces: [{ address: '10.0.0.1', label: 'x' }] }, env),
    [{ address: '10.0.0.1', label: 'x' }]);
  assert.deepEqual(di.resolve({ declaredInterfaces: [] }, env), []); // explicit empty menu
});

test('resolve: null setting falls back to env; neither set -> null', () => {
  assert.deepEqual(di.resolve({ declaredInterfaces: null }, { REDROID_FORGE_DECLARED_INTERFACES: '10.0.0.1' }),
    [{ address: '10.0.0.1', label: '' }]);
  assert.equal(di.resolve({ declaredInterfaces: null }, {}), null);
  assert.equal(di.resolve({}, {}), null);
});

test('resolve: corrupt non-array setting is treated as "not declared"', () => {
  assert.equal(di.resolve({ declaredInterfaces: 'oops' }, {}), null);
});

test('resolveAddresses: just the addresses, or null', () => {
  assert.deepEqual(di.resolveAddresses({ declaredInterfaces: [{ address: '10.0.0.1', label: 'x' }] }, {}), ['10.0.0.1']);
  assert.equal(di.resolveAddresses({}, {}), null);
});
