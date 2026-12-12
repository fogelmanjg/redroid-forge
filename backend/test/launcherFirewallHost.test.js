'use strict';

// #71 piece 4 (mover 1) -- the helper-side launcher-firewall runtime, injected exec.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLauncherFirewall } = require('../../helper/launcherFirewallHost');

function fakeExec({ checkThrows = true, dump = '' } = {}) {
  const calls = [];
  const exec = (file, args, cb) => {
    calls.push({ file, args });
    if (file === 'iptables' && args[0] === '-C' && checkThrows) return cb(new Error('no such rule'));
    if (file === 'iptables' && args[0] === '-S') return cb(null, dump, '');
    return cb(null, '', '');
  };
  return { exec, calls };
}

test('open checks then appends an ACCEPT for each source, pinned to the allowed port', async () => {
  const { exec, calls } = fakeExec();
  const rt = createLauncherFirewall({ exec, allowedPort: 15599 });
  await rt.open({ port: 15599, sources: ['10.0.0.0/8', '192.168.0.0/16'] });
  const ops = calls.filter((c) => c.file === 'iptables').map((c) => c.args[0]);
  assert.deepEqual(ops, ['-C', '-A', '-C', '-A']);
});

test('open refuses a port that is not the helper\'s own', async () => {
  const rt = createLauncherFirewall({ exec: fakeExec().exec, allowedPort: 15599 });
  await assert.rejects(rt.open({ port: 22, sources: ['10.0.0.0/8'] }), (e) => e.code === 'LFW_BAD_REQUEST');
});

test('open refuses a bad source CIDR', async () => {
  const rt = createLauncherFirewall({ exec: fakeExec().exec, allowedPort: 15599 });
  await assert.rejects(rt.open({ port: 15599, sources: ['; rm'] }), (e) => e.code === 'LFW_BAD_REQUEST');
});

test('close deletes the rule for each source', async () => {
  const { exec, calls } = fakeExec();
  const rt = createLauncherFirewall({ exec, allowedPort: 15599 });
  await rt.close({ port: 15599, sources: ['10.0.0.0/8'] });
  assert.deepEqual(calls.filter((c) => c.file === 'iptables').map((c) => c.args[0]), ['-D']);
});

test('sweep removes every leftover rule carrying our comment', async () => {
  const dump = [
    '-A INPUT -s 10.0.0.0/8 -p tcp --dport 15599 -m comment --comment redroid-forge-launcher-test -j ACCEPT',
    '-A INPUT -s 172.16.0.0/12 -p tcp --dport 15599 -m comment --comment redroid-forge-launcher-test -j ACCEPT',
    '-A INPUT -p tcp --dport 22 -j ACCEPT',
  ].join('\n');
  const { exec, calls } = fakeExec({ dump });
  const rt = createLauncherFirewall({ exec, allowedPort: 15599 });
  const r = await rt.sweep();
  assert.equal(r.removed, 2);
  assert.equal(calls.filter((c) => c.args[0] === '-D').length, 2);
});
