// #54: room for video sessions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SETTINGS_FILE = path.join(os.tmpdir(), `redroid-forge-test-videomem-${process.pid}.json`);
process.env.REDROID_FORGE_SETTINGS_FILE = SETTINGS_FILE;
const settings = require('../src/lib/settings');
const vm = require('../src/lib/videoMemory');
const vs = require('../src/lib/videoSessions');
const { checkHostMemory } = require('../src/lib/doctor');

test.after(() => { try { fs.unlinkSync(SETTINGS_FILE); } catch { /* none */ } });

const MB = 1024;

test('headroom: 384 MB by default, the setting when valid, 0 turns it off', () => {
  assert.equal(vm.headroomMb(), 384);
  settings.update({ videoSessionMemoryMb: 512 });
  assert.equal(vm.headroomMb(), 512);
  settings.update({ videoSessionMemoryMb: 0 });
  assert.equal(vm.headroomMb(), 0);
  settings.update({ videoSessionMemoryMb: 'x' });
  assert.equal(vm.headroomMb(), 384);
  settings.update({ videoSessionMemoryMb: 384 });
});

test('containerLimitMb: chosen memory + headroom; no limit stays no limit', () => {
  assert.equal(vm.containerLimitMb(3072, 384), 3456);
  assert.equal(vm.containerLimitMb(null, 384), null);
  assert.equal(vm.containerLimitMb(0, 384), null);
});

test('freeKb without a session: same as before when usage is under the chosen memory', () => {
  // 3 GB chosen, 2 GB used of which 500 MB inactive cache -> 1 GB + 500 MB free (the old formula)
  const f = vm.freeKb({ totalKb: 3072 * MB, currentKb: 2048 * MB, inactiveFileKb: 500 * MB, activeFileKb: 300 * MB });
  assert.equal(f, (3072 - 2048 + 500) * MB);
});

test('freeKb without a session: active cache above the chosen memory counts as free (the old limit would have dropped it)', () => {
  // usage 3200 MB on 3072 chosen (container allows 3456); 400 MB active cache -> the 128 MB over counts as free
  const f = vm.freeKb({ totalKb: 3072 * MB, currentKb: 3200 * MB, inactiveFileKb: 0, activeFileKb: 400 * MB });
  assert.equal(f, 0);
  // apps (anon) over the chosen memory are NOT hidden: no active cache to excuse it
  const g = vm.freeKb({ totalKb: 3072 * MB, currentKb: 3200 * MB, inactiveFileKb: 0, activeFileKb: 0 });
  assert.equal(g, -128 * MB); // rendered as 0: lmkd acts, as it should
});

test('freeKb with a session open: the session does not come out of the apps', () => {
  // 3 GB chosen, apps at 2900 MB; a session adds 330 MB -> 3230 MB. Without the headroom: free < 0.
  const without = vm.freeKb({ totalKb: 3072 * MB, currentKb: 3230 * MB, inactiveFileKb: 0, activeFileKb: 0 });
  assert.ok(without < 0);
  const withRoom = vm.freeKb({ totalKb: 3072 * MB, currentKb: 3230 * MB, inactiveFileKb: 0, activeFileKb: 0, extraKb: 384 * MB });
  assert.equal(withRoom, (3072 + 384 - 3230) * MB); // 226 MB, ~ what the apps had before connecting (172) + the unused rest
});

test('open-session state', () => {
  assert.equal(vm.hasOpen('i1'), false);
  vm.setOpen('i1', true);
  assert.equal(vm.hasOpen('i1'), true);
  vm.setOpen('i1', false);
  assert.equal(vm.hasOpen('i1'), false);
});

test('tracker reports when an instance gets / loses its open sessions, once per change', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-vm-'));
  const CID = 'c'.repeat(64);
  let t = 1_000_000;
  let servers = [];
  const calls = [];
  const tracker = vs.createTracker({
    listRunning: async () => [{ id: 'i1', name: 'g', containerId: CID, memoryMb: 3072 }],
    scan: () => servers, memory: () => null, dir, now: () => t, log: () => {},
    onOpenChange: (id, has) => calls.push([id, has]),
  });
  await tracker.tick();
  servers = [{ key: '1:1', pid: 1, containerId: CID, startedMs: t, scid: null }];
  t += 2000; await tracker.tick();
  servers.push({ key: '2:1', pid: 2, containerId: CID, startedMs: t, scid: null });
  t += 2000; await tracker.tick();
  servers = [servers[1]];
  t += 2000; await tracker.tick();
  servers = [];
  t += 2000; await tracker.tick();
  assert.deepEqual(calls, [['i1', true], ['i1', false]]);
});

test('Doctor: host memory -- ok under the host RAM, warn over it, instances without a limit noted', async () => {
  const inst = (memoryMb) => ({ containerId: 'x', memoryMb });
  const base = { isRunning: () => true, headroomMb: () => 384, hostMb: () => 16000 };
  const ok = await checkHostMemory({ ...base, instances: () => [inst(3072), inst(4096), inst(null)] });
  assert.equal(ok.status, 'ok');
  assert.match(ok.detail, /7168 MB chosen \+ 768 MB for video sessions = 7936 MB, on a host with 16000 MB/);
  assert.match(ok.detail, /1 running instance\(s\) have no memory limit/);
  const warn = await checkHostMemory({ ...base, instances: () => [inst(8192), inst(8000)] });
  assert.equal(warn.status, 'warn');
  assert.ok(warn.fix);
});
