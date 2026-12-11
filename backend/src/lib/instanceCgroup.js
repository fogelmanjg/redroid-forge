'use strict';

// #70 -- sets an unprivileged instance's REAL resource ceiling on its parent cgroup slice, which
// lives above the instance's own cgroup namespace and so cannot be seen or raised from inside
// (verified in the experiment: the instance can set its own scope to `max`, but the slice caps
// it). The instance runs with CgroupParent = redroid-forge-<id>.slice and NO Docker
// Memory/CpusetCpus on the scope (those would be raisable from within). The slice is created by
// Docker/systemd at START, so this is called right after runtime.start(), inside the boot-queue
// window, before Android advances.
//
// Writing under /sys/fs/cgroup is a root operation; the default writer uses the project's sudo
// pattern as a dev stopgap, but the design target is the #71 helper (the forge itself gets no
// blanket root). The writer is injectable so the path/value logic is unit-tested without root.

const { execFile } = require('child_process');
const { promisify } = require('util');
const videoMemory = require('./videoMemory');

const execFileAsync = promisify(execFile);
const CGROUP_ROOT = '/sys/fs/cgroup';

function log(msg) { console.log(`[instanceCgroup] ${msg}`); }

// systemd nests a slice `a-b-c.slice` at a.slice/a-b.slice/a-b-c.slice. Our slices are
// `redroid-forge-<id>.slice` (id is hex, no dashes), so the path is deterministic from the id.
function slicePath(instanceId) {
  const unit = `redroid-forge-${instanceId}.slice`;
  const segments = unit.replace(/\.slice$/, '').split('-');
  const nested = segments.map((_, i) => `${segments.slice(0, i + 1).join('-')}.slice`);
  return `${CGROUP_ROOT}/${nested.join('/')}`;
}

// Pure: cgroup-v2 control file -> value. memory.max uses the same headroom as the old scope limit
// (videoMemory). memory.swap.max in cgroup v2 is SWAP ONLY (0 = none), unlike Docker's MemorySwap
// which was memory+swap. cpuset.cpus mirrors the instance's pinned cores. A null skips that file.
function limitValues({ memoryMb, swapMb = 0, cpusetCpus } = {}) {
  const out = {};
  if (memoryMb) {
    out['memory.max'] = String(videoMemory.containerLimitMb(memoryMb) * 1024 * 1024);
    out['memory.swap.max'] = String((swapMb || 0) * 1024 * 1024);
  }
  if (cpusetCpus) out['cpuset.cpus'] = cpusetCpus;
  return out;
}

// Default writer: `echo <value> > <slicePath>/<file>` as root (dev stopgap -- see file header).
function defaultWriter(absPath, value) {
  return execFileAsync('sudo', ['-n', '-u', 'claude', 'sudo', '-n', 'sh', '-c', `printf %s ${JSON.stringify(value)} > ${JSON.stringify(absPath)}`]);
}

// Apply the limits to the instance's slice. `opts.write(absPath, value)` overrides the writer
// (tests / the #71 helper). Idempotent: writing the same values again is a no-op for the kernel.
async function applyLimits(instanceId, limits, opts = {}) {
  const write = opts.write || defaultWriter;
  const base = opts.slicePath || slicePath(instanceId);
  const values = limitValues(limits);
  const files = Object.keys(values);
  for (const file of files) {
    // eslint-disable-next-line no-await-in-loop
    await write(`${base}/${file}`, values[file]);
  }
  if (files.length) log(`set ${files.join(', ')} on ${base}`);
  return { slicePath: base, applied: values };
}

module.exports = {
  slicePath, limitValues, applyLimits, CGROUP_ROOT,
};
