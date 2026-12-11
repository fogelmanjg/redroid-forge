// #71 helper daemon: the CLOSED, self-validating op surface (apply-limits / load-apparmor / ping).
const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('../../helper/redroid-forge-helper');
const videoMemory = require('../src/lib/videoMemory');

test('handle rejects an unknown op without throwing', async () => {
  const resp = await helper.handle(JSON.stringify({ op: 'rm-rf' }));
  assert.equal(resp.ok, false);
  assert.match(resp.error, /unknown op/);
});

test('handle rejects malformed JSON', async () => {
  const resp = await helper.handle('{not json');
  assert.equal(resp.ok, false);
  assert.match(resp.error, /malformed/);
});

test('apply-limits refuses a non-hex / dashed sandboxId (no write happens)', async () => {
  const writes = [];
  await assert.rejects(
    helper.applyLimits({ sandboxId: 'abc-123' }, { writeFile: (p, v) => { writes.push([p, v]); } }),
    /sandboxId/,
  );
  assert.equal(writes.length, 0);
});

test('apply-limits refuses an out-of-range memoryMb', async () => {
  await assert.rejects(helper.applyLimits({ sandboxId: 'deadbeef', memoryMb: 5 }, { writeFile: async () => {} }), /memoryMb/);
  await assert.rejects(helper.applyLimits({ sandboxId: 'deadbeef', memoryMb: 999999 }, { writeFile: async () => {} }), /memoryMb/);
});

test('apply-limits refuses a bad cpuset string', async () => {
  await assert.rejects(helper.applyLimits({ sandboxId: 'deadbeef', cpusetCpus: '0; rm' }, { writeFile: async () => {} }), /cpusetCpus/);
});

test('apply-limits writes the right cgroup-v2 files on the right slice', async () => {
  const writes = {};
  const res = await helper.applyLimits(
    { sandboxId: 'cab6963b', memoryMb: 4096, swapMb: 0, cpusetCpus: '4,5' },
    { writeFile: async (p, v) => { writes[p] = v; } },
  );
  const base = '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-cab6963b.slice';
  assert.equal(res.ok === undefined ? res.slicePath : res.slicePath, base);
  assert.equal(writes[`${base}/memory.max`], String(videoMemory.containerLimitMb(4096) * 1024 * 1024));
  assert.equal(writes[`${base}/memory.swap.max`], '0');
  assert.equal(writes[`${base}/cpuset.cpus`], '4,5');
});

test('load-apparmor runs apparmor_parser -r on the profile file and reports both profiles', async () => {
  const calls = [];
  const res = await helper.loadApparmor({}, { run: async (file, args) => { calls.push([file, args]); } });
  assert.deepEqual(res.loaded, helper.APPARMOR_PROFILES);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'apparmor_parser');
  assert.ok(calls[0][1].includes('-r'));
  assert.ok(calls[0][1].some((a) => a.endsWith('redroid-forge-instance.apparmor')));
});

test('ping returns the version', async () => {
  const resp = await helper.handle(JSON.stringify({ op: 'ping' }));
  assert.equal(resp.ok, true);
  assert.equal(resp.version, helper.VERSION);
});
