'use strict';

// #71 piece 3 -- the pure fake-WiFi kernel half: allowlist, validators, `iw dev` parser.
const test = require('node:test');
const assert = require('node:assert/strict');
const hk = require('../src/lib/hwsimKernel');

test('assertKmodName allows only the two known modules', () => {
  assert.equal(hk.assertKmodName('mac80211_hwsim'), 'mac80211_hwsim');
  assert.equal(hk.assertKmodName('virt_wifi'), 'virt_wifi');
  assert.throws(() => hk.assertKmodName('evil'), (e) => e.code === 'KMOD_BAD_REQUEST');
  assert.throws(() => hk.assertKmodName('../etc/modules'), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('assertRadios enforces an integer within bounds', () => {
  assert.equal(hk.assertRadios(20), 20);
  assert.equal(hk.assertRadios('6'), 6);
  assert.throws(() => hk.assertRadios(0), (e) => e.code === 'KMOD_BAD_REQUEST');
  assert.throws(() => hk.assertRadios(1000), (e) => e.code === 'KMOD_BAD_REQUEST');
  assert.throws(() => hk.assertRadios('x'), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('assertPhy accepts only phy<N>, assertPid only a positive integer', () => {
  assert.equal(hk.assertPhy('phy3'), 'phy3');
  assert.throws(() => hk.assertPhy('phy3; rmmod x'), (e) => e.code === 'KMOD_BAD_REQUEST');
  assert.throws(() => hk.assertPhy('wlan0'), (e) => e.code === 'KMOD_BAD_REQUEST');
  assert.equal(hk.assertPid(1234), 1234);
  assert.throws(() => hk.assertPid(0), (e) => e.code === 'KMOD_BAD_REQUEST');
  assert.throws(() => hk.assertPid('1;2'), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('parsePhyIfacePairs pairs each phy with its interface', () => {
  const out = [
    'phy#3', '\tInterface wlan3', '\t\ttype managed',
    'phy#4', '\tInterface wlan4',
  ].join('\n');
  assert.deepEqual(hk.parsePhyIfacePairs(out), [
    { phy: 'phy3', iface: 'wlan3' },
    { phy: 'phy4', iface: 'wlan4' },
  ]);
  assert.deepEqual(hk.parsePhyIfacePairs(''), []);
});
