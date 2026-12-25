'use strict';

// #71 piece 1 -- the helper-side I/O runtime: iptables rule I/O + knock + expiry, all with an
// injected exec so no real iptables/fwknopd is touched.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFwknopRuntime, ensureConfigFiles } = require('../../helper/fwknopDaemon');
const fw = require('../src/lib/fwknopFirewall');

// A fake fs that records every writeFileSync (path -> content) and no-ops the rest.
function recordingFs() {
  const written = {};
  return {
    written,
    mkdirSync() {},
    chmodSync() {},
    readFileSync() { return '{"rijndael":"R","hmac":"H"}'; },
    writeFileSync(p, c) { written[p] = String(c); },
  };
}

test('ensureConfigFiles writes the DEFAULT chain into fwknopd.conf when none is configured', () => {
  const fs = recordingFs();
  const { fwknopdConf } = ensureConfigFiles('/tmp/x', { start: 5555, end: 5556 }, { fs });
  assert.ok(fs.written[fwknopdConf].includes(fw.CHAIN_NAME));
});

test('ensureConfigFiles threads a per-helper chain name into fwknopd.conf', () => {
  const fs = recordingFs();
  const { fwknopdConf } = ensureConfigFiles('/tmp/x', { start: 5800, end: 5810 }, { fs, chainName: 'RF_FWKNOP_PROD' });
  assert.ok(fs.written[fwknopdConf].includes('RF_FWKNOP_PROD'));
  assert.ok(!fs.written[fwknopdConf].includes(fw.CHAIN_NAME));
});

test('createFwknopRuntime exposes its configured chain name (fw-status reports the real one)', () => {
  assert.equal(createFwknopRuntime({ chainName: 'RF_FWKNOP_PROD' }).chainName(), 'RF_FWKNOP_PROD');
  assert.equal(createFwknopRuntime({}).chainName(), fw.CHAIN_NAME);
});

// A fake exec: records every call; `-C` (rule-exists check) throws by default (rule absent), `-S`
// returns whatever canned chain dump the test set.
function fakeExec({ chainDump = '' } = {}) {
  const calls = [];
  const exec = async (file, args) => {
    calls.push({ file, args });
    if (file === 'iptables' && args[0] === '-C') throw new Error('No such rule'); // absent
    if (file === 'iptables' && args[0] === '-S') return { stdout: chainDump };
    return { stdout: '' };
  };
  return { exec, calls };
}

test('requireKnock appends ESTABLISHED then DROP when neither exists (idempotent order)', async () => {
  const { exec, calls } = fakeExec();
  const rt = createFwknopRuntime({ exec });
  await rt.requireKnock('172.18.0.9', '100.73.0.50', 5560);
  const appends = calls.filter((c) => c.file === 'iptables' && c.args[0] === '-A');
  assert.equal(appends.length, 2);
  assert.ok(appends[0].args.includes('ESTABLISHED,RELATED')); // established appended first
  assert.equal(appends[1].args[appends[1].args.length - 1], 'DROP');
});

test('requireKnock skips an append when the rule already exists', async () => {
  const calls = [];
  const exec = async (file, args) => {
    calls.push({ file, args });
    if (args[0] === '-C') return { stdout: '' }; // every rule "already exists"
    return { stdout: '' };
  };
  const rt = createFwknopRuntime({ exec });
  await rt.requireKnock('172.18.0.9', '100.73.0.50', 5560);
  assert.equal(calls.filter((c) => c.args[0] === '-A').length, 0);
});

test('unrequireKnock deletes both and tolerates already-gone', async () => {
  const calls = [];
  const exec = async (file, args) => { calls.push(args[0]); if (args[0] === '-D') throw new Error('Bad rule'); return { stdout: '' }; };
  const rt = createFwknopRuntime({ exec });
  await assert.doesNotReject(rt.unrequireKnock('172.18.0.9', '100.73.0.50', 5560));
  assert.equal(calls.filter((a) => a === '-D').length, 2);
});

test('openAdb: guards + SPA knock + a tagged temp ACCEPT inserted at the top, state open', async () => {
  const { exec, calls } = fakeExec();
  const rt = createFwknopRuntime({ exec });
  const state = await rt.openAdb('172.18.0.9', '100.73.0.50', 5560, '10.0.0.5', 60, { rijndael: 'RJ', hmac: 'HM' });
  assert.equal(state.open, true);
  assert.equal(state.sourceIp, '10.0.0.5');
  const knock = calls.find((c) => c.file === 'fwknop');
  assert.ok(knock && knock.args.includes('-A') && knock.args.includes('tcp/5560'));
  const insert = calls.find((c) => c.file === 'iptables' && c.args[0] === '-I');
  assert.ok(insert, 'temp rule inserted');
  assert.equal(insert.args[2], '1'); // ahead of everything in the chain
  const comment = insert.args[insert.args.indexOf('--comment') + 1];
  assert.ok(comment.startsWith(`${fw.TEMP_TAG}:100.73.0.50:5560:`));
  assert.deepEqual(rt.getState('100.73.0.50', 5560).open, true);
});

test('F-03: concurrent opens on one interface each self-expire; the first is not orphaned', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { exec, calls } = fakeExec();
  const rt = createFwknopRuntime({ exec });
  await rt.openAdb('172.18.0.9', '100.73.0.50', 5560, '10.0.0.5', 60, { rijndael: 'RJ', hmac: 'HM' });
  await rt.openAdb('172.18.0.9', '100.73.0.50', 5560, '10.0.0.6', 120, { rijndael: 'RJ', hmac: 'HM' });
  const inserts = calls.filter((c) => c.file === 'iptables' && c.args[0] === '-I');
  assert.equal(inserts.length, 2, 'two distinct temp rules, one per sourceIp');
  assert.ok(inserts.some((c) => c.args.includes('10.0.0.5')) && inserts.some((c) => c.args.includes('10.0.0.6')));
  // Advance past the FIRST window (60s) but not the second (120s): only the first rule is removed,
  // the second stays live. Under the old per-interface keying the second open cancelled the first's
  // timer, so the first ACCEPT was orphaned (never deleted) -- this is the regression guard.
  t.mock.timers.tick(61_000);
  const dels = calls.filter((c) => c.file === 'iptables' && c.args[0] === '-D');
  assert.ok(dels.some((c) => c.args.includes('10.0.0.5')), 'first rule deleted on its own deadline');
  assert.ok(!dels.some((c) => c.args.includes('10.0.0.6')), 'second rule not touched yet');
  assert.equal(rt.getState('100.73.0.50', 5560).open, true, 'interface still open via the second rule');
  t.mock.timers.tick(60_000); // now past the second window too
  assert.ok(calls.filter((c) => c.file === 'iptables' && c.args[0] === '-D').some((c) => c.args.includes('10.0.0.6')));
  assert.equal(rt.getState('100.73.0.50', 5560).open, false);
});

test('sweepStaleTempRules deletes expired rules and keeps future ones', async () => {
  const future = Date.now() + 60_000;
  const past = Date.now() - 60_000;
  const dump = [
    `-A DOCKER-USER ${fw.tempArgs('172.18.0.9', '100.73.0.50', 5560, '10.0.0.5', future).join(' ')}`,
    `-A DOCKER-USER ${fw.tempArgs('172.18.0.9', '100.73.0.51', 5561, '10.0.0.6', past).join(' ')}`,
    '-A DOCKER-USER -j ACCEPT', // untagged, ignored
  ].join('\n');
  const { exec, calls } = fakeExec({ chainDump: dump });
  const rt = createFwknopRuntime({ exec });
  await rt.sweepStaleTempRules();
  const deletes = calls.filter((c) => c.args[0] === '-D');
  assert.equal(deletes.length, 1); // only the expired one
  assert.ok(deletes[0].args.join(' ').includes('5561'));
  assert.equal(rt.getState('100.73.0.50', 5560).open, true); // future one re-tracked
  assert.equal(rt.getState('100.73.0.51', 5561).open, false); // expired one gone
});

test('sweep with an adbRange never touches another forge\'s rule on the shared chain', async () => {
  const past = Date.now() - 60_000;
  const dump = [
    `-A DOCKER-USER ${fw.tempArgs('172.18.0.9', '192.168.1.50', 5705, '10.0.0.5', past).join(' ')}`, // ours (dev range), expired
    `-A DOCKER-USER ${fw.tempArgs('172.17.0.2', '192.168.1.50', 5805, '10.0.0.6', past).join(' ')}`, // prod's, expired -- must NOT be touched
  ].join('\n');
  const { exec, calls } = fakeExec({ chainDump: dump });
  const rt = createFwknopRuntime({ exec, adbRange: { start: 5700, end: 5705 } });
  await rt.sweepStaleTempRules();
  const deletes = calls.filter((c) => c.args[0] === '-D');
  assert.equal(deletes.length, 1); // only our expired rule
  assert.ok(deletes[0].args.join(' ').includes('5705'));
  assert.ok(!deletes.some((d) => d.args.join(' ').includes('5805'))); // prod's rule left alone
});

test('detectBypassing flags an earlier blanket ACCEPT, stops at our own DROP', async () => {
  const containerIp = '172.18.0.9';
  const dump = [
    `-A DOCKER-USER -d ${containerIp} -p tcp --dport 5555 -j ACCEPT`, // a bypass (fresh conn accepted)
    `-A DOCKER-USER ${fw.dropArgs(containerIp, '100.73.0.50', 5560).join(' ')}`, // our gate -- stop here
    `-A DOCKER-USER -d ${containerIp} -p tcp --dport 5555 -j ACCEPT`, // after our gate -- must NOT count
  ].join('\n');
  const { exec } = fakeExec({ chainDump: dump });
  const rt = createFwknopRuntime({ exec });
  const bypassing = await rt.detectBypassing(containerIp);
  assert.equal(bypassing.length, 1);
});

test('provider "none": ensureDaemon does not spawn, openAdb skips the SPA knock but still gates', async () => {
  let spawned = 0;
  const { exec, calls } = fakeExec();
  const rt = createFwknopRuntime({ exec, spawn: () => { spawned++; return { on() {}, stderr: { on() {} }, kill() {} }; } });
  const r = await rt.ensureDaemon({ start: 5700, end: 5705 }, 'none');
  assert.equal(r.running, false);
  assert.equal(r.provider, 'none');
  assert.equal(spawned, 0, 'no fwknopd under "none"');
  await rt.openAdb('172.18.0.9', '127.0.0.1', 5700, '10.0.0.5', 60, { rijndael: 'R', hmac: 'H' });
  assert.equal(calls.filter((c) => c.file === 'fwknop').length, 0, 'no SPA knock under "none"');
  assert.ok(calls.find((c) => c.file === 'iptables' && c.args[0] === '-I'), 'temp rule still inserted (the real gate)');
});

test('provider "builtin": a failing SPA knock is best-effort -- the open still gates', async () => {
  const calls = [];
  const exec = async (file, args) => {
    calls.push({ file, args });
    if (file === 'fwknop') throw new Error('knock failed: daemon down');
    if (file === 'iptables' && args[0] === '-C') throw new Error('absent');
    if (file === 'iptables' && args[0] === '-S') return { stdout: '' };
    return { stdout: '' };
  };
  const rt = createFwknopRuntime({ exec, spawn: () => ({ on() {}, stderr: { on() {} }, kill() {} }), fs: { mkdirSync() {}, writeFileSync() {}, chmodSync() {}, readFileSync() { return '{"rijndael":"R","hmac":"H"}'; } } });
  await rt.ensureDaemon({ start: 5700, end: 5705 }, 'builtin');
  const state = await rt.openAdb('172.18.0.9', '127.0.0.1', 5700, '10.0.0.5', 60, { rijndael: 'R', hmac: 'H' });
  assert.equal(state.open, true, 'open succeeds despite the knock failing');
  assert.ok(calls.find((c) => c.file === 'fwknop'), 'knock was attempted');
  assert.ok(calls.find((c) => c.file === 'iptables' && c.args[0] === '-I'), 'temp rule inserted anyway');
});

test('provider "builtin": a missing fwknopd binary emits error but does not crash the helper', async () => {
  const { EventEmitter } = require('events');
  const exec = async () => ({ stdout: '' });
  let proc;
  const spawn = () => {
    proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    return proc;
  };
  const fs = { mkdirSync() {}, writeFileSync() {}, chmodSync() {}, readFileSync() { return '{"rijndael":"R","hmac":"H"}'; } };
  const rt = createFwknopRuntime({ exec, spawn, fs });
  await rt.ensureDaemon({ start: 5700, end: 5705 }, 'builtin');
  // Real Node emits 'error' asynchronously when spawn fails with ENOENT. EventEmitter.emit('error')
  // THROWS if there is no listener -- which is exactly the crash this guards against. With the fix a
  // listener is attached, so emitting it must NOT throw, and the daemon handle must be dropped.
  assert.doesNotThrow(() => proc.emit('error', Object.assign(new Error('spawn fwknopd ENOENT'), { code: 'ENOENT' })));
  assert.equal(rt.isRunning(), false, 'the daemon handle is dropped after a spawn error');
});

test('detectForeign returns only fwknopd lines that are not ours', async () => {
  const calls = [];
  const exec = async (file, args) => {
    calls.push(file);
    if (file === 'pgrep') return { stdout: '111 fwknopd -f -c /etc/fwknop/fwknopd.conf\n222 fwknopd -f -c /opt/helper/state/fwknop/fwknopd.conf\n' };
    return { stdout: '' };
  };
  const rt = createFwknopRuntime({ exec, dir: '/opt/helper/state/fwknop' });
  const foreign = await rt.detectForeign();
  assert.equal(foreign.length, 1);
  assert.ok(foreign[0].includes('/etc/fwknop/')); // the host's own SSH fwknopd, not ours
});
