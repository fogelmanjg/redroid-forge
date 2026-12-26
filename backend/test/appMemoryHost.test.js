'use strict';

// #50 helper-side gatherer: resolves the instance cgroup host-side, walks pids (into the psiFix rf
// child), reuses appMemory.readProcess, reads packages.list, and summarizes memory (usage from the
// scope, the LIMIT from the slice). I/O is injected -- no real daemon/root/instance.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppMemoryHost } = require('../../helper/appMemoryHost');

const CG = '/sys/fs/cgroup';
const SCOPE = '/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope';
const SLICE = '/redroid.slice/redroid-forge.slice/redroid-forge-x.slice';
const dirent = (name, isDir) => ({ name, isDirectory: () => isDir });

function host(overrides = {}) {
  const files = {
    '/proc/555/cgroup': `0::${SCOPE}/rf\n`, // init runs under the rf child
    [`${CG}${SCOPE}/cgroup.procs`]: '\n', // Android nests, nothing directly in the scope
    [`${CG}${SCOPE}/rf/cgroup.procs`]: '1000\n2000\n',
    [`${CG}${SCOPE}/memory.current`]: '1000000000\n',
    [`${CG}${SCOPE}/memory.stat`]: 'anon 1\nfile 9\ninactive_file 200000000\n',
    [`${CG}${SLICE}/memory.max`]: '2000000000\n', // the cap lives on the slice
    '/proc/1000/root/data/system/packages.list': 'com.x 10050 1 /data/user/0/com.x default 3003\n',
    ...overrides.files,
  };
  const dirs = {
    [`${CG}${SCOPE}`]: [dirent('rf', true), dirent('cgroup.procs', false), dirent('memory.current', false)],
    [`${CG}${SCOPE}/rf`]: [dirent('cgroup.procs', false)],
    ...overrides.dirs,
  };
  return createAppMemoryHost({
    run: async (file, args) => { assert.equal(file, 'docker'); assert.equal(args[0], 'inspect'); return overrides.pid || '555\n'; },
    readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    readdir: async (p) => { if (p in dirs) return dirs[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    readProcess: (pid) => (pid === 1000
      ? { pid, uid: 10050, name: 'com.x', adj: 0, pssKb: 51200 }
      : null), // 2000 is a non-app pid, filtered out (uid < 10000)
    ...overrides.deps,
  });
}

test('collect: walks into the rf child, reuses readProcess, reads packages.list, sums memory (usage=scope, limit=slice)', async () => {
  const r = await host().collect('abc');
  assert.equal(r.running, true);
  assert.deepEqual(r.processes, [{ pid: 1000, uid: 10050, name: 'com.x', adj: 0, pssKb: 51200 }]);
  assert.match(r.packagesList, /^com\.x 10050 /);
  assert.equal(r.memory.usedMb, Math.round((1000000000 - 200000000) / (1024 * 1024))); // 763
  assert.equal(r.memory.limitMb, Math.round(2000000000 / (1024 * 1024))); // 1907, from the slice
});

test('collect: limit is null when the slice is uncapped (memory.max = "max")', async () => {
  const r = await host({ files: { [`${CG}${SLICE}/memory.max`]: 'max\n' } }).collect('abc');
  assert.equal(r.memory.limitMb, null);
  assert.ok(Number.isFinite(r.memory.usedMb));
});

test('collect: not running -> {running:false} (pid 0, or no pids in the cgroup)', async () => {
  assert.deepEqual(await host({ pid: '0\n' }).collect('abc'), { running: false });
  const empty = host({ files: { [`${CG}${SCOPE}/rf/cgroup.procs`]: '\n' } });
  assert.deepEqual(await empty.collect('abc'), { running: false });
});

test('collect: R-02b -- the resolved scope must end in docker-<id>.scope (pid reuse) -> {running:false}', async () => {
  // The init pid's cgroup is docker-abc.scope, but we ask for a different id: the scope does not match
  // (a recycled pid now belongs to another container), so nothing is read.
  assert.deepEqual(await host().collect('deadbeef'), { running: false });
});
