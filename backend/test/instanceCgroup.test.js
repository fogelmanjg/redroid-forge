// #70 instanceCgroup: the real limits live on the parent slice (unreachable from inside).
const test = require('node:test');
const assert = require('node:assert/strict');
const cg = require('../src/lib/instanceCgroup');
const videoMemory = require('../src/lib/videoMemory');

test('slicePath nests the systemd slice the way Docker/systemd creates it', () => {
  assert.equal(
    cg.slicePath('cab6963b'),
    '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-cab6963b.slice',
  );
});

test('limitValues maps memory (with video headroom) and cpuset; swap is swap-only', () => {
  const v = cg.limitValues({ memoryMb: 4096, swapMb: 0, cpusetCpus: '4,5,12,13' });
  assert.equal(v['memory.max'], String(videoMemory.containerLimitMb(4096) * 1024 * 1024));
  assert.equal(v['memory.swap.max'], '0');
  assert.equal(v['cpuset.cpus'], '4,5,12,13');
});

test('#81 limitValues maps cpus to cpu.max ("<quota> <period>")', () => {
  assert.equal(cg.limitValues({ cpus: 2 })['cpu.max'], '200000 100000');
  assert.equal(cg.limitValues({ cpus: 0.5 })['cpu.max'], '50000 100000');
  assert.equal(cg.limitValues({ cpus: 1.25 })['cpu.max'], '125000 100000');
  assert.ok(!('cpu.max' in cg.limitValues({ cpusetCpus: '0' }))); // no cpus -> no cpu.max
});

test('limitValues with no memory omits memory files; no cpuset omits cpuset (but pids.max is always set)', () => {
  assert.deepEqual(cg.limitValues({ cpusetCpus: '0' }), { 'cpuset.cpus': '0', 'pids.max': String(cg.DEFAULT_PIDS_LIMIT) });
  assert.deepEqual(cg.limitValues({}), { 'pids.max': String(cg.DEFAULT_PIDS_LIMIT) });
});

test('limitValues: pids.max is the fork-storm net -- default when unset, overridable, 0 opts out', () => {
  // The one limit that is not opt-in: every instance's slice gets a ceiling by default.
  assert.equal(cg.limitValues({})['pids.max'], String(cg.DEFAULT_PIDS_LIMIT));
  assert.equal(cg.limitValues({ memoryMb: 4096 })['pids.max'], String(cg.DEFAULT_PIDS_LIMIT));
  // An explicit override wins.
  assert.equal(cg.limitValues({ pidsLimit: 2048 })['pids.max'], '2048');
  // 0 means "no ceiling" -> the literal cgroup-v2 sentinel "max".
  assert.equal(cg.limitValues({ pidsLimit: 0 })['pids.max'], 'max');
});

test('applyLimits writes each value to <slice>/<file> via the injected writer', async () => {
  const writes = [];
  const res = await cg.applyLimits('deadbeef', { memoryMb: 2048, cpusetCpus: '0,8' }, {
    write: (p, v) => { writes.push([p, v]); },
  });
  const base = '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-deadbeef.slice';
  assert.equal(res.slicePath, base);
  assert.deepEqual(writes.map(([p]) => p).sort(), [
    `${base}/cpuset.cpus`, `${base}/memory.max`, `${base}/memory.swap.max`, `${base}/pids.max`,
  ].sort());
  const cpuWrite = writes.find(([p]) => p.endsWith('cpuset.cpus'));
  assert.equal(cpuWrite[1], '0,8');
  // the fork-storm net rides along even when the caller only asked for memory/cpuset.
  const pidsWrite = writes.find(([p]) => p.endsWith('pids.max'));
  assert.equal(pidsWrite[1], String(cg.DEFAULT_PIDS_LIMIT));
});
