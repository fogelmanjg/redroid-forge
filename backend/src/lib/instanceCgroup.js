'use strict';

// #70 -- sets an unprivileged instance's REAL resource ceiling on its parent cgroup slice, which
// lives above the instance's own cgroup namespace and so cannot be seen or raised from inside
// (verified in the experiment: the instance can set its own scope to `max`, but the slice caps
// it). The instance runs with CgroupParent = redroid-forge-<id>.slice and NO Docker
// Memory/CpusetCpus on the scope (those would be raisable from within). The slice is created by
// Docker/systemd at START, so this is called right after runtime.start(), inside the boot-queue
// window, before Android advances.
//
// Writing under /sys/fs/cgroup is a root operation the forge's own (containerized) process cannot
// do. This module is therefore PURE: `slicePath` and `limitValues` compute the path and the
// cgroup-v2 values, and `applyLimits` writes them only through an injected writer. The #71 helper
// (helper/redroid-forge-helper.js), which runs as root on the host, is the one that imports these
// and writes with a real fs writer; the forge reaches it via lib/forgeHelper.js. Keeping the logic
// here (not in the helper) means the path and values can never drift between the two sides, and are
// unit-tested without root.

const videoMemory = require('./videoMemory');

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
function limitValues({ memoryMb, swapMb = 0, cpusetCpus, cpus } = {}) {
  const out = {};
  if (memoryMb) {
    out['memory.max'] = String(videoMemory.containerLimitMb(memoryMb) * 1024 * 1024);
    out['memory.swap.max'] = String((swapMb || 0) * 1024 * 1024);
  }
  if (cpusetCpus) out['cpuset.cpus'] = cpusetCpus;
  // #81: a real CPU quota on the slice -- cgroup v2 cpu.max is "<quota_us> <period_us>"; N cores =
  // N*period per period. The Docker-side equivalent (NanoCpus) is used for privileged instances.
  if (cpus) out['cpu.max'] = `${Math.round(cpus * 100000)} 100000`;
  return out;
}

// Apply the limits to the instance's slice through the injected `opts.write(absPath, value)` (the
// #71 helper passes a real fs writer; tests pass a spy). There is no default writer on purpose --
// the forge process must not write the host cgroup directly. Idempotent: writing the same values
// again is a no-op for the kernel.
async function applyLimits(instanceId, limits, opts = {}) {
  const write = opts.write;
  if (typeof write !== 'function') throw new Error('instanceCgroup.applyLimits requires opts.write (the #71 helper provides it)');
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
