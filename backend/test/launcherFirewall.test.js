'use strict';

// #71 piece 4 (mover 1) -- the pure launcher-firewall half: rule shape, validators, leftover parse.
const test = require('node:test');
const assert = require('node:assert/strict');
const lf = require('../src/lib/launcherFirewall');

test('ruleArgs builds a fixed INPUT ACCEPT tagged with our comment', () => {
  assert.deepEqual(lf.ruleArgs(15599, '10.0.0.0/8'), [
    'INPUT', '-s', '10.0.0.0/8', '-p', 'tcp', '--dport', '15599', '-m', 'comment', '--comment', 'redroid-forge-launcher-test', '-j', 'ACCEPT',
  ]);
});

test('assertPort validates a TCP port and, when given, pins it to the helper\'s own port', () => {
  assert.equal(lf.assertPort(15599), 15599);
  assert.equal(lf.assertPort('15599', 15599), 15599);
  assert.throws(() => lf.assertPort(0), (e) => e.code === 'LFW_BAD_REQUEST');
  assert.throws(() => lf.assertPort(70000), (e) => e.code === 'LFW_BAD_REQUEST');
  assert.throws(() => lf.assertPort(22, 15599), (e) => e.code === 'LFW_BAD_REQUEST'); // cannot open an arbitrary port
});

test('assertCidr accepts a CIDR/IP, rejects junk', () => {
  assert.equal(lf.assertCidr('192.168.0.0/16'), '192.168.0.0/16');
  assert.equal(lf.assertCidr('100.64.0.1'), '100.64.0.1');
  assert.throws(() => lf.assertCidr('; rm -rf /'), (e) => e.code === 'LFW_BAD_REQUEST');
  assert.throws(() => lf.assertCidr('not-an-ip'), (e) => e.code === 'LFW_BAD_REQUEST');
});

test('parseLeftoverRuleArgs finds our tagged INPUT rules in iptables -S output', () => {
  const dump = [
    '-P INPUT DROP',
    '-A INPUT -s 10.0.0.0/8 -p tcp -m tcp --dport 15599 -m comment --comment redroid-forge-launcher-test -j ACCEPT',
    '-A INPUT -p tcp --dport 22 -j ACCEPT', // not ours
  ].join('\n');
  const rules = lf.parseLeftoverRuleArgs(dump);
  assert.equal(rules.length, 1);
  assert.equal(rules[0][0], 'INPUT');
  assert.ok(rules[0].includes('redroid-forge-launcher-test'));
});
