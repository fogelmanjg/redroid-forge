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
