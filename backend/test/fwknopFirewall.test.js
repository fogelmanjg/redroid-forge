'use strict';

// #71 piece 1 -- the pure firewall module: rule builders, config render, tag parser, and the
// re-validation surface the helper runs on every request.
const test = require('node:test');
const assert = require('node:assert/strict');
const fw = require('../src/lib/fwknopFirewall');

test('buildOpenPortsList enumerates the range (fwknop has no range syntax)', () => {
  assert.equal(fw.buildOpenPortsList(5555, 5557), 'tcp/5555,tcp/5556,tcp/5557');
  assert.equal(fw.buildOpenPortsList(5555, 5555), 'tcp/5555');
});

test('renderAccessConf pins SOURCE to loopback and carries the keys + range', () => {
  const conf = fw.renderAccessConf({ rijndael: 'RJ', hmac: 'HM' }, { start: 5555, end: 5556 });
  assert.match(conf, /SOURCE\s+127\.0\.0\.1/);
  assert.match(conf, /OPEN_PORTS\s+tcp\/5555,tcp\/5556/);
  assert.match(conf, /KEY_BASE64\s+RJ/);
  assert.match(conf, /HMAC_KEY_BASE64\s+HM/);
  assert.match(conf, new RegExp(`MAX_FW_TIMEOUT\\s+${fw.MAX_FW_TIMEOUT_SECONDS}`));
});

test('renderFwknopdConf uses the project chain and never flushes shared chains', () => {
  const conf = fw.renderFwknopdConf();
  assert.match(conf, /PCAP_INTF\s+lo;/);
  assert.ok(conf.includes(fw.CHAIN_NAME));
  assert.match(conf, /FLUSH_IPT_AT_INIT\s+N;/);
  assert.match(conf, /FLUSH_IPT_AT_EXIT\s+N;/);
});

test('renderFwknopdConf honours a per-helper chain name (multi-forge coexistence)', () => {
  const conf = fw.renderFwknopdConf({ chainName: 'RF_FWKNOP_PROD' });
  assert.ok(conf.includes('RF_FWKNOP_PROD'));
  assert.ok(!conf.includes(fw.CHAIN_NAME)); // the default is NOT used when overridden
});

test('assertChainName accepts a valid iptables chain name, rejects bad / too-long ones', () => {
  assert.equal(fw.assertChainName('RF_FWKNOP_PROD'), 'RF_FWKNOP_PROD');
  assert.equal(fw.assertChainName(fw.CHAIN_NAME), fw.CHAIN_NAME);
  assert.throws(() => fw.assertChainName('has space'), /FW_BAD_REQUEST|chain name/);
  assert.throws(() => fw.assertChainName('a'.repeat(29)), /chain name/); // 28-char cap
  assert.throws(() => fw.assertChainName(''), /chain name/);
  assert.throws(() => fw.assertChainName(123), /chain name/);
});

test('rule builders: guard pair and temp rule match the container + original pre-NAT dest', () => {
  const est = fw.establishedArgs('172.18.0.5', '100.73.0.50', 5600);
  assert.deepEqual(est, [
    '-d', '172.18.0.5', '-p', 'tcp', '--dport', '5555',
    '-m', 'conntrack', '--ctorigdst', '100.73.0.50', '--ctorigdstport', '5600',
    '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT',
  ]);
  const drop = fw.dropArgs('172.18.0.5', '100.73.0.50', 5600);
  assert.equal(drop[drop.length - 1], 'DROP');
  const temp = fw.tempArgs('172.18.0.5', '100.73.0.50', 5600, '10.0.0.9', 1700000000000);
  assert.ok(temp.includes('-s') && temp[temp.indexOf('-s') + 1] === '10.0.0.9');
  const comment = temp[temp.indexOf('--comment') + 1];
  assert.equal(comment, `${fw.TEMP_TAG}:100.73.0.50:5600:1700000000000`);
});

test('parseTempRuleLine round-trips a tagged rule and ignores untagged lines', () => {
  const line = `-A DOCKER-USER ${fw.tempArgs('172.18.0.5', '100.73.0.50', 5600, '10.0.0.9', 1700000000000).join(' ')}`;
  const parsed = fw.parseTempRuleLine(line);
  assert.equal(parsed.hostIp, '100.73.0.50');
  assert.equal(parsed.port, 5600);
  assert.equal(parsed.openUntil, 1700000000000);
  assert.equal(parsed.ruleArgs[0], '-d'); // '-A' and the chain stripped, replayable against -D
  assert.equal(fw.parseTempRuleLine('-A DOCKER-USER -j ACCEPT'), null); // no tag
  assert.equal(fw.parseTempRuleLine('-A DOCKER-USER -m comment --comment other:1:2:3 -j ACCEPT'), null); // foreign comment
});

test('assertIpv4 accepts dotted quads, rejects everything else', () => {
  assert.equal(fw.assertIpv4('10.0.0.1', 'x'), '10.0.0.1');
  for (const bad of ['', '10.0.0', '256.0.0.1', 'host', '10.0.0.1/32', '::1', '1.2.3.4.5', '10.0.0.1 -j DROP']) {
    assert.throws(() => fw.assertIpv4(bad, 'x'), (e) => e.code === 'FW_BAD_REQUEST', `should reject ${JSON.stringify(bad)}`);
  }
});

test('assertAdbPort: only an integer strictly within the forge ADB range', () => {
  const range = { start: 5555, end: 5595 };
  assert.equal(fw.assertAdbPort(5560, range), 5560);
  assert.equal(fw.assertAdbPort(5555, range), 5555);
  assert.equal(fw.assertAdbPort(5595, range), 5595);
  for (const bad of [5554, 5596, 22, 0, -1, 5560.5, '5560', NaN]) {
    assert.throws(() => fw.assertAdbPort(bad, range), (e) => e.code === 'FW_BAD_REQUEST', `should reject ${JSON.stringify(bad)}`);
  }
});

test('assertHostIp: must be one of the host\'s real interface addresses', () => {
  const hostIps = ['127.0.0.1', '100.73.0.50', '192.168.1.50'];
  assert.equal(fw.assertHostIp('100.73.0.50', hostIps), '100.73.0.50');
  assert.throws(() => fw.assertHostIp('10.9.9.9', hostIps), (e) => e.code === 'FW_BAD_REQUEST'); // not on the host
  assert.throws(() => fw.assertHostIp('nope', hostIps), (e) => e.code === 'FW_BAD_REQUEST'); // not even an IP
});

test('assertSeconds: a positive integer within the cap', () => {
  assert.equal(fw.assertSeconds(60), 60);
  assert.equal(fw.assertSeconds(fw.MAX_FW_TIMEOUT_SECONDS), fw.MAX_FW_TIMEOUT_SECONDS);
  for (const bad of [0, -1, 1.5, '60', fw.MAX_FW_TIMEOUT_SECONDS + 1]) {
    assert.throws(() => fw.assertSeconds(bad), (e) => e.code === 'FW_BAD_REQUEST', `should reject ${JSON.stringify(bad)}`);
  }
  assert.throws(() => fw.assertSeconds(120, 60), (e) => e.code === 'FW_BAD_REQUEST'); // over an explicit cap
});
