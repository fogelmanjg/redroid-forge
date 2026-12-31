// Coverage of src/lib/fwknop.js: config rendering, key persistence, and the iptables rule
// management (with an injected `exec`, never a real `iptables`/`fwknopd` binary -- see
// hwAccelSocket.test.js's execAndroidWithRetry for the same injectable-exec pattern).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const fwknop = require('../src/lib/fwknop');

function tmpFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwknop-'));
  return path.join(dir, name);
}

test('getOrGenerateKeys: generated once and persisted (same file -> same keys across calls)', () => {
  const file = tmpFile('keys.json');
  const a = fwknop.getOrGenerateKeys(file);
  const b = fwknop.getOrGenerateKeys(file);
  assert.deepEqual(a, b);
  assert.equal(typeof a.rijndael, 'string');
  assert.equal(typeof a.hmac, 'string');
  assert.ok(Buffer.from(a.rijndael, 'base64').length >= 32);
});

test('getOrGenerateKeys: a different file gets different keys', () => {
  const a = fwknop.getOrGenerateKeys(tmpFile('keys.json'));
  const b = fwknop.getOrGenerateKeys(tmpFile('keys.json'));
  assert.notEqual(a.rijndael, b.rijndael);
});

test('buildOpenPortsList: enumerates every port individually -- fwknop has no range syntax', () => {
  assert.equal(fwknop.buildOpenPortsList(5555, 5557), 'tcp/5555,tcp/5556,tcp/5557');
  assert.equal(fwknop.buildOpenPortsList(5555, 5555), 'tcp/5555');
});

test('renderAccessConf: pins SOURCE to localhost and raises fwknopd\'s own MAX_FW_TIMEOUT cap', () => {
  const conf = fwknop.renderAccessConf({ rijndael: 'R==', hmac: 'H==' }, { start: 5555, end: 5556 });
  assert.match(conf, /SOURCE\s+127\.0\.0\.1/);
  assert.match(conf, /OPEN_PORTS\s+tcp\/5555,tcp\/5556/);
  assert.match(conf, /KEY_BASE64\s+R==/);
  assert.match(conf, /HMAC_KEY_BASE64\s+H==/);
  assert.match(conf, new RegExp(`MAX_FW_TIMEOUT\\s+${fwknop.MAX_FW_TIMEOUT_SECONDS}`));
});

test('renderFwknopdConf: only ever sniffs loopback, uses its own chain name, and never flushes it', () => {
  const conf = fwknop.renderFwknopdConf();
  assert.match(conf, /PCAP_INTF\s+lo;/);
  assert.match(conf, new RegExp(`IPT_INPUT_ACCESS\\s+ACCEPT, filter, INPUT, 1, ${fwknop.CHAIN_NAME}, 1;`));
  assert.match(conf, /FLUSH_IPT_AT_INIT\s+N;/);
  assert.match(conf, /FLUSH_IPT_AT_EXIT\s+N;/);
});

test('CHAIN_NAME is not fwknop\'s own library default -- this host already runs an unrelated fwknopd that uses it', () => {
  assert.notEqual(fwknop.CHAIN_NAME, 'FWKNOP_INPUT');
});

test('ensureConfigFiles: writes both files to the given dir, reusing a key already on disk', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fwknop-dir-'));
  const keyFile = path.join(dir, 'keys.json');
  const fwknopdConf = path.join(dir, 'fwknopd.conf');
  const accessConf = path.join(dir, 'access.conf');
  const { keys } = fwknop.ensureConfigFiles({ dir, keyFile, fwknopdConf, accessConf });
  assert.ok(fs.existsSync(fwknopdConf));
  assert.ok(fs.existsSync(accessConf));
  const again = fwknop.ensureConfigFiles({ dir, keyFile, fwknopdConf, accessConf });
  assert.deepEqual(again.keys, keys);
});

// A small iptables: one list of rules per table and chain, printed the way `iptables -S` does.
function fakeFirewall({ mangle = {}, filter = {} } = {}) {
  const tables = { mangle: { PREROUTING: [], ...mangle }, filter: { 'DOCKER-USER': [], ...filter } };
  const knocks = [];
  const norm = (args) => args.join(' ').replace(/(-[ds] \d+\.\d+\.\d+\.\d+)(?= |$)/g, '$1/32').replace('-p tcp --dport', '-p tcp -m tcp --dport').replace('ESTABLISHED,RELATED', 'RELATED,ESTABLISHED');
  const exec = async (cmd, argv) => {
    if (cmd !== 'iptables') { knocks.push([cmd, ...argv]); return { stdout: '' }; }
    const a = argv.slice(2); // -w 5
    let t = tables.filter;
    if (a[0] === '-t') { t = tables[a[1]]; a.splice(0, 2); }
    const [op, chain, ...rest] = a;
    const fail = (m) => { const e = new Error(m); e.code = 1; throw e; };
    if (op === '-S') {
      if (chain && !t[chain]) fail('No chain');
      return { stdout: Object.keys(t).filter((c) => !chain || c === chain).flatMap((c) => t[c].map((r) => `-A ${c} ${r}`)).join('\n') };
    }
    if (op === '-N') { if (t[chain]) fail('Chain already exists'); t[chain] = []; return { stdout: '' }; }
    if (!t[chain]) fail('No chain');
    if (op === '-I') t[chain].splice(Number(rest[0]) - 1, 0, norm(rest.slice(1)));
    else if (op === '-A') t[chain].push(norm(rest));
    else {
      const i = /^\d+$/.test(rest[0]) ? Number(rest[0]) - 1 : t[chain].indexOf(norm(rest));
      if (i < 0 || i >= t[chain].length) fail('Bad rule');
      if (op === '-D') t[chain].splice(i, 1);
    }
    return { stdout: '' };
  };
  return { exec, tables, knocks };
}
const HOST = '100.64.0.10';
const K = fwknop.KNOCK_CHAIN;

test('ensureGuardRules: own chain in mangle, first in PREROUTING, established before DROP, idempotent', async () => {
  const fw = fakeFirewall({ mangle: { PREROUTING: ['-i tailscale0 -j ACCEPT'] } });
  await Promise.all([fwknop.ensureGuardRules(HOST, 5580, fw), fwknop.ensureGuardRules(HOST, 5581, fw)]);
  await fwknop.ensureGuardRules(HOST, 5580, fw);
  assert.deepEqual(fw.tables.mangle.PREROUTING, [`-j ${K}`, '-i tailscale0 -j ACCEPT']);
  const rules = fw.tables.mangle[K];
  assert.equal(rules.length, 4);
  assert.match(rules[0], /^-d 100\.64\.0\.10\/32 .*--dport 5580 .*RELATED,ESTABLISHED -j RETURN$/);
  assert.match(rules[1], /^-d 100\.64\.0\.10\/32 .*--dport 5580 -j DROP$/);
  assert.equal(await fwknop.guardProblem(HOST, 5580, fw), null);
});

test('something else took the first place in PREROUTING: noticed, and put back without a second jump', async () => {
  const fw = fakeFirewall();
  await fwknop.ensureGuardRules(HOST, 5580, fw);
  fw.tables.mangle.PREROUTING.unshift('-i tailscale0 -j ACCEPT');
  assert.match(await fwknop.guardProblem(HOST, 5580, fw), /tailscale0/);
  await fwknop.ensureGuardRules(HOST, 5580, fw);
  assert.deepEqual(fw.tables.mangle.PREROUTING, [`-j ${K}`, '-i tailscale0 -j ACCEPT']);
  assert.equal(await fwknop.guardProblem(HOST, 5580, fw), null);
});

test('guardProblem: missing rules are a problem; rules that cannot let a new connection in are not', async () => {
  const fw = fakeFirewall();
  assert.match(await fwknop.guardProblem(HOST, 5580, fw), /missing/);
  await fwknop.ensureGuardRules(HOST, 5580, fw);
  assert.match(await fwknop.guardProblem(HOST, 5581, fw), /missing/, 'another port is not covered');
  fw.tables.mangle.PREROUTING.unshift('-m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT', '-d 10.0.0.9/32 -j ACCEPT', '-j CONNMARK --restore-mark');
  assert.equal(await fwknop.guardProblem(HOST, 5580, fw), null);
});

test('a firewall that cannot be changed is an error, so the instance does not start open', async () => {
  const exec = async () => { throw new Error('Permission denied'); };
  await assert.rejects(() => fwknop.ensureGuardRules(HOST, 5580, { exec }), /Permission denied/);
  await assert.doesNotReject(() => fwknop.removeGuardRules(HOST, 5580, { exec }));
});

test('requestAccess: knocks, lets one address in ahead of the DROP; removing the gate closes the window too', async () => {
  const fw = fakeFirewall();
  const keys = { rijndael: 'R==', hmac: 'H==' };
  const state = await fwknop.requestAccess({ hostIp: HOST, port: 5580, sourceIp: '203.0.113.9', seconds: 30, exec: fw.exec, keys });
  assert.equal(state.open, true);
  assert.equal(state.sourceIp, '203.0.113.9');
  const knock = fw.knocks.find((c) => c[0] === 'fwknop');
  for (const v of ['tcp/5580', '203.0.113.9', '30', 'R==', 'H==']) assert.ok(knock.includes(v), v);
  assert.match(fw.tables.mangle[K][0], /-s 203\.0\.113\.9\/32 .*redroid-forge-knock-open:100\.64\.0\.10:5580:\d+ -j RETURN$/);
  assert.equal(fwknop.getState(HOST, 5581).open, false, 'a different port was never knocked for');
  await fwknop.removeGuardRules(HOST, 5580, fw);
  assert.deepEqual(fw.tables.mangle[K], []);
  assert.equal(fwknop.getState(HOST, 5580).open, false);
});

test('sweepStaleTempRules: after a restart, expired windows go and live ones keep their remaining time', async () => {
  const until = Date.now() + 300;
  const rule = (port, t) => `-d ${HOST}/32 -s 203.0.113.9/32 -p tcp -m tcp --dport ${port} -m comment --comment redroid-forge-knock-open:${HOST}:${port}:${t} -j RETURN`;
  const fw = fakeFirewall({ mangle: { [K]: [rule(5591, Date.now() - 5000), rule(5592, until)] } });
  await fwknop.sweepStaleTempRules(fw);
  assert.deepEqual(fw.tables.mangle[K], [rule(5592, until)]);
  assert.equal(fwknop.getState(HOST, 5591).open, false);
  assert.equal(fwknop.getState(HOST, 5592).openUntil, until);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(fw.tables.mangle[K], [], 'closed when its time was up');
});

test('removeLegacyRules: clears what earlier versions left in DOCKER-USER, only for this forge\'s instances', async () => {
  const old = (port, end) => `-d 172.17.0.4/32 -p tcp -m tcp --dport 5555 -m conntrack --ctorigdst ${HOST} --ctorigdstport ${port} -j ${end}`;
  const fw = fakeFirewall({ filter: { 'DOCKER-USER': [old(5580, 'ACCEPT'), old(5580, 'DROP'), old(5700, 'DROP'), '-i tailscale0 -j ACCEPT'] } });
  assert.equal(await fwknop.removeLegacyRules([{ hostIp: HOST, port: 5580 }], fw), 2);
  assert.deepEqual(fw.tables.filter['DOCKER-USER'], [old(5700, 'DROP'), '-i tailscale0 -j ACCEPT']);
});

test('detectForeignFwknopd: filters out this project\'s own process by its config path, keeps the rest', async () => {
  const fwknopdConf = '/app/backend/data/fwknop/fwknopd.conf';
  const exec = async () => ({
    stdout: [
      `9027 /usr/sbin/fwknopd`,
      `9883 fwknopd -f -c ${fwknopdConf} -a /app/backend/data/fwknop/access.conf`,
    ].join('\n'),
  });
  const foreign = await fwknop.detectForeignFwknopd({ exec, fwknopdConf });
  assert.deepEqual(foreign, ['9027 /usr/sbin/fwknopd']);
});

test('detectForeignFwknopd: no fwknopd at all (pgrep exit code 1) -> empty, not an error', async () => {
  const exec = async () => { const e = new Error('no process found'); e.code = 1; throw e; };
  assert.deepEqual(await fwknop.detectForeignFwknopd({ exec }), []);
});

test('detectForeignFwknopd: only this project\'s own process running -> empty', async () => {
  const fwknopdConf = '/app/backend/data/fwknop/fwknopd.conf';
  const exec = async () => ({ stdout: `9883 fwknopd -f -c ${fwknopdConf} -a /app/backend/data/fwknop/access.conf\n` });
  assert.deepEqual(await fwknop.detectForeignFwknopd({ exec, fwknopdConf }), []);
});
