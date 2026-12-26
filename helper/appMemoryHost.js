'use strict';

// #50 piece: the HOST-side app-memory gatherer, on the privileged helper. A walled forge (#71) has no
// pid:host and cannot read another container's /proc, nor find its cgroup (its CgroupParent is a
// custom slice, not the standard docker one); the helper (root, host namespaces) reads the raw
// per-process numbers and the cgroup usage and hands them back. The forge groups them into apps
// (groupApps stays pure there) and acts via docker exec. Mirrors instanceHealthHost: injectable I/O,
// read-only, never acts. Reuses appMemory.readProcess so the per-process /proc parsing is byte-for-
// byte the same as the privileged (forge-local) path.

const { execFile } = require('child_process');
const fs = require('fs');
const appMemory = require('../backend/src/lib/appMemory');

function createAppMemoryHost({
  run = (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  }),
  readFile = (p) => fs.promises.readFile(p, 'utf8'),
  readdir = (p) => fs.promises.readdir(p, { withFileTypes: true }),
  readProcess = appMemory.readProcess,
  procRoot = '/proc',
  cgroupRoot = '/sys/fs/cgroup',
} = {}) {
  // The instance's SCOPE cgroup, resolved from its init pid's v2 `0::<path>` line and truncated at
  // `docker-<id>.scope` (drops a `/rf` or any child). Same resolution as instanceHealthHost.
  async function scopeOf(containerId) {
    const pid = String(await run('docker', ['inspect', '-f', '{{.State.Pid}}', containerId])).trim();
    if (!/^\d+$/.test(pid) || pid === '0') return { pid: null };
    const cg = await readFile(`${procRoot}/${pid}/cgroup`);
    let rel = (String(cg).split('\n').find((l) => l.startsWith('0::')) || '').slice(3).trim();
    if (!rel.startsWith('/')) return { pid: null };
    rel = rel.replace(/\.scope\/.*/, '.scope');
    if (!rel.endsWith(`docker-${containerId}.scope`)) return { pid: null }; // R-02b: tie the scope to the id (pid-reuse)
    return { pid, scope: rel };
  }

  // Every pid under the scope, nested groups included (Android's uid_N/pid_N, and the psiFix `rf`
  // child) -- the walk descends into every subdir, so it is rf-safe.
  async function walkPids(rel) {
    const pids = [];
    const walk = async (dir) => {
      let procs = '';
      try { procs = String(await readFile(`${cgroupRoot}${dir}/cgroup.procs`)); } catch { /* group went away */ }
      for (const line of procs.split('\n')) if (/^\d+$/.test(line)) pids.push(Number(line));
      let entries = [];
      try { entries = await readdir(`${cgroupRoot}${dir}`); } catch { /* gone */ }
      for (const e of entries) if (e.isDirectory()) await walk(`${dir}/${e.name}`);
    };
    await walk(rel);
    return pids;
  }

  async function num(rel, file, re) {
    try { const m = re.exec(String(await readFile(`${cgroupRoot}${rel}/${file}`))); return m ? Number(m[1]) : null; }
    catch { return null; }
  }

  // Same numbers as appMemory.readCgroupMemory, but usage from the SCOPE (aggregates the instance)
  // and the LIMIT from the SLICE -- in the walled layout the cap lives on redroid-forge-<id>.slice
  // (the scope's parent), not the scope (which is uncapped). inactive page cache counts as free.
  async function memorySummary(scope, slice) {
    const current = await num(scope, 'memory.current', /^(\d+)/);
    const inactive = (await num(scope, 'memory.stat', /^inactive_file\s+(\d+)/m)) || 0;
    const max = await num(slice, 'memory.max', /^(\d+)/); // `max` (uncapped) does not match \d+ -> null
    const mb = (b) => Math.round(b / (1024 * 1024));
    return {
      usedMb: Number.isFinite(current) ? mb(Math.max(0, current - inactive)) : null,
      limitMb: Number.isFinite(max) ? mb(max) : null,
    };
  }

  async function collect(containerId) {
    const { pid, scope } = await scopeOf(containerId);
    if (!pid || !scope) return { running: false };
    const slice = scope.replace(/\/[^/]+\.scope$/, '');
    const pids = await walkPids(scope);
    if (pids.length === 0) return { running: false };
    const processes = pids.map((p) => readProcess(p, procRoot)).filter(Boolean);
    // Any process of the container sees its /data: read packages.list through /proc/<pid>/root.
    let packagesList = null;
    try { packagesList = String(await readFile(`${procRoot}/${pids[0]}/root/data/system/packages.list`)); } catch { /* not readable yet */ }
    const memory = await memorySummary(scope, slice);
    return { running: true, processes, packagesList, memory };
  }

  return { collect, walkPids, scopeOf };
}

module.exports = { createAppMemoryHost };
