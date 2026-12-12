'use strict';

// #71 piece 3 -- the helper-side hwsim host runtime: module load/reload, allowlisted, with an
// injected execFile/fs (no real kernel).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHwsimHost } = require('../../helper/hwsimHost');

function fakeExec() {
  const calls = [];
  const execFile = (file, args, cb) => { calls.push({ file, args }); cb(null, '', ''); };
  return { execFile, calls };
}

test('ensureModule(mac80211_hwsim) modprobes with the radios param', async () => {
  const { execFile, calls } = fakeExec();
  const rt = createHwsimHost({ execFile, fs: { existsSync: () => false } });
  const r = await rt.ensureModule('mac80211_hwsim', { radios: 20 });
  assert.equal(r.radios, 20);
  assert.deepEqual(calls[0], { file: 'modprobe', args: ['mac80211_hwsim', 'radios=20'] });
});

test('ensureModule(virt_wifi) insmods the helper-configured .ko, and is a no-op if already loaded', async () => {
  const loaded = fakeExec();
  const rtLoaded = createHwsimHost({ execFile: loaded.execFile, fs: { existsSync: () => true }, virtWifiKoPath: '/opt/virt_wifi.ko' });
  const r1 = await rtLoaded.ensureModule('virt_wifi');
  assert.equal(r1.already, true);
  assert.equal(loaded.calls.length, 0, 'no insmod when already loaded');

  const fresh = fakeExec();
  const rtFresh = createHwsimHost({ execFile: fresh.execFile, fs: { existsSync: () => false }, virtWifiKoPath: '/opt/virt_wifi.ko' });
  await rtFresh.ensureModule('virt_wifi');
  assert.deepEqual(fresh.calls[0], { file: 'insmod', args: ['/opt/virt_wifi.ko'] });
});

test('ensureModule(virt_wifi) without a configured .ko path is a bad request', async () => {
  const rt = createHwsimHost({ execFile: fakeExec().execFile, fs: { existsSync: () => false }, virtWifiKoPath: '' });
  await assert.rejects(rt.ensureModule('virt_wifi'), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('ensureModule refuses a module off the allowlist', async () => {
  const rt = createHwsimHost({ execFile: fakeExec().execFile, fs: { existsSync: () => false } });
  await assert.rejects(rt.ensureModule('e1000'), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('reloadModule rmmods then modprobes mac80211_hwsim; refuses anything else', async () => {
  const { execFile, calls } = fakeExec();
  const rt = createHwsimHost({ execFile, fs: { existsSync: () => true } });
  await rt.reloadModule('mac80211_hwsim', { radios: 6 });
  assert.deepEqual(calls.map((c) => c.file), ['rmmod', 'modprobe']);
  assert.deepEqual(calls[1].args, ['mac80211_hwsim', 'radios=6']);
  await assert.rejects(rt.reloadModule('virt_wifi'), (e) => e.code === 'KMOD_BAD_REQUEST');
});

// --- 3b: phy <-> netns moves -------------------------------------------------------------------

function fakeExecIw(iwDevOut) {
  const calls = [];
  const execFile = (file, args, cb) => {
    calls.push({ file, args });
    // `iw dev` either directly or via `nsenter -t <pid> -n iw dev`.
    const isIwDev = (file === 'iw' && args[0] === 'dev')
      || (file === 'nsenter' && args.includes('iw') && args.includes('dev') && !args.includes('phy'));
    cb(null, isIwDev ? iwDevOut : '', '');
  };
  return { execFile, calls };
}
// fs that says a phy is hwsim (realpath under mac80211_hwsim) and the pid is alive.
const hwsimFs = {
  realpathSync: (p) => p.replace('/sys/class/ieee80211/', '/sys/devices/virtual/mac80211_hwsim/hwsim0/ieee80211/'),
  existsSync: () => true,
};

test('listPhys returns the parsed host phy/iface pairs', async () => {
  const { execFile } = fakeExecIw('phy#5\n\tInterface wlan5\n');
  const rt = createHwsimHost({ execFile, fs: hwsimFs });
  assert.deepEqual((await rt.listPhys()).phys, [{ phy: 'phy5', iface: 'wlan5' }]);
});

test('claimPhy moves a verified hwsim phy into the pid netns', async () => {
  const { execFile, calls } = fakeExecIw('');
  const rt = createHwsimHost({ execFile, fs: hwsimFs });
  const r = await rt.claimPhy({ phy: 'phy5', pid: 4242 });
  assert.equal(r.moved, 'phy5');
  assert.deepEqual(calls[0], { file: 'iw', args: ['phy', 'phy5', 'set', 'netns', '4242'] });
});

test('claimPhy refuses a non-hwsim phy (never touches a real NIC)', async () => {
  const realNicFs = { realpathSync: (p) => p.replace('/sys/class/ieee80211/', '/sys/devices/pci0000:00/0000:00:14.3/'), existsSync: () => true };
  const rt = createHwsimHost({ execFile: fakeExecIw('').execFile, fs: realNicFs });
  await assert.rejects(rt.claimPhy({ phy: 'phy0', pid: 4242 }), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('claimPhy refuses a dead pid and a bad phy name', async () => {
  const deadPidFs = { ...hwsimFs, existsSync: () => false };
  await assert.rejects(createHwsimHost({ execFile: fakeExecIw('').execFile, fs: deadPidFs }).claimPhy({ phy: 'phy5', pid: 4242 }), (e) => e.code === 'KMOD_BAD_REQUEST');
  await assert.rejects(createHwsimHost({ execFile: fakeExecIw('').execFile, fs: hwsimFs }).claimPhy({ phy: 'phy5; rm', pid: 4242 }), (e) => e.code === 'KMOD_BAD_REQUEST');
});

test('releasePhys nsenters and moves each phy back to netns 1', async () => {
  const { execFile, calls } = fakeExecIw('phy#5\n\tInterface wlan5\nphy#6\n\tInterface wlan6\n');
  const rt = createHwsimHost({ execFile, fs: hwsimFs });
  const r = await rt.releasePhys({ pid: 4242 });
  assert.deepEqual(r.released, ['phy5', 'phy6']);
  const sets = calls.filter((c) => c.args.includes('set') && c.args.includes('netns'));
  assert.equal(sets.length, 2);
  assert.equal(calls[1].file, 'nsenter');
  assert.deepEqual(calls[1].args, ['-t', '4242', '-n', 'iw', 'phy', 'phy5', 'set', 'netns', '1']);
});

test('releasePhys on a dead pid is a no-op', async () => {
  const rt = createHwsimHost({ execFile: fakeExecIw('').execFile, fs: { ...hwsimFs, existsSync: () => false } });
  assert.deepEqual((await rt.releasePhys({ pid: 999 })).released, []);
});
