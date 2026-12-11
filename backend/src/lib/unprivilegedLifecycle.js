'use strict';

// #70 -- orchestrates the RUNTIME lifecycle bits that are specific to an unprivileged instance,
// so routes/instances.js only has to branch, not reimplement: the stable per-instance identity
// used for the cgroup slice, the /system overlay payload, and the exclusive boot window
// (bootQueue + loopReservation) around create/start with the real limits written afterwards on
// the parent slice (instanceCgroup). Privileged instances never go through here.
//
// Why a stable id separate from the container id: an unprivileged instance is RE-CREATED on every
// (re)start to get a fresh set of reserved host loop minors (DeviceCgroupRules are frozen at
// create -- see the design doc), so its containerId changes each start. The parent cgroup slice
// must stay the same across those recreates, so it is named from `sandboxId`, generated once at
// creation and persisted on the instance, never from the container id.

const crypto = require('crypto');
const path = require('path');
const os = require('os');
const bootQueue = require('./bootQueue');
const loopReservation = require('./loopReservation');
const instanceCgroup = require('./instanceCgroup');
const payloadAssembly = require('./payloadAssembly');

// Where per-instance /system payloads are assembled. Must be durable (re-read on every recreate)
// and writable by the forge user -- overridable so the live host can point it at a roomy path.
const PAYLOAD_ROOT = process.env.REDROID_FORGE_PAYLOAD_ROOT
  || path.join(os.homedir(), '.redroid-forge', 'payloads');

function isUnprivileged(instance) { return !!(instance && instance.unprivileged); }

// Hex, no dashes: instanceCgroup.slicePath nests the systemd slice on every '-', so a dashless id
// keeps the slice path a single clean level (redroid-forge-<id>.slice).
function newSandboxId() { return crypto.randomBytes(6).toString('hex'); }

function payloadDirFor(sandboxId) { return path.join(PAYLOAD_ROOT, sandboxId); }

// The host render node the sandbox exposes as an explicit device (an unprivileged container gets
// no blanket /dev/dri). Single-GPU host for now; a node-aware choice (Intel n02) is a later step.
function renderNodeFor() {
  return process.env.REDROID_FORGE_RENDER_NODE || '/dev/dri/renderD128';
}

// Split the instance's required modules into the ones injected through the /system overlay payload
// (big: arm-translation, gapps) and the ones that still docker-cp into /vendor (small HAL/.rc
// injectors). See payloadAssembly.js for why the split exists.
function splitModules(requiredModuleIds = []) {
  const payloadIds = (requiredModuleIds || []).filter((id) => payloadAssembly.hasPayload([id]));
  const injectIds = (requiredModuleIds || []).filter((id) => !payloadAssembly.hasPayload([id]));
  return { payloadIds, injectIds };
}

// Assemble (or refresh) this instance's /system payload. Idempotent -- safe to re-run on every
// recreate. Returns the payload dir to bind into the container, or null when the instance has no
// payload modules (then setup.sh runs no overlay at all).
async function ensurePayload(sandboxId, requiredModuleIds, ctx = {}, deps = {}) {
  const assembly = deps.payloadAssembly || payloadAssembly;
  if (!assembly.hasPayload(requiredModuleIds)) return null;
  const dir = (deps.payloadDirFor || payloadDirFor)(sandboxId);
  const { payloadIds } = splitModules(requiredModuleIds);
  await assembly.assemble(payloadIds, dir, ctx);
  return dir;
}

// Run the recreate+start sequence `fn(loopRules)` as the sole holder of the boot token, having
// reserved a fresh set of host loop minors for it (apexd always grabs the lowest-free, so two
// overlapping starts would race -- bootQueue serializes exactly this window). After `fn` has
// started the container (so Docker/systemd has created the slice), the real resource ceiling is
// written on the parent slice, which the instance cannot reach from inside its own cgroupns.
// `fn` receives the DeviceCgroupRules for the reserved minors to pass to runtime.create().
async function withBootWindow({ sandboxId, label, limits }, fn, deps = {}) {
  const queue = deps.bootQueue || bootQueue;
  const loops = deps.loopReservation || loopReservation;
  const cgroup = deps.instanceCgroup || instanceCgroup;
  return queue.runExclusive(async () => {
    const { rules } = await loops.reserve();
    const result = await fn(rules);
    // Best-effort: the enforced ceiling lives on the parent slice, which today only the #71 helper
    // can write (a forge running in a container sees /sys/fs/cgroup read-only; a forge on the host
    // uses the sudo stopgap). If it cannot be set yet, the instance still boots -- the slice limit
    // is a capacity/isolation guarantee, not a boot requirement -- but we log loudly, because an
    // unprivileged instance WITHOUT its slice cap is not yet the full security story.
    try {
      await cgroup.applyLimits(sandboxId, limits);
    } catch (e) {
      console.warn(`[unprivilegedLifecycle] slice limits NOT applied for ${sandboxId} (${e.code || e.message}) -- needs the #71 helper; instance boots without an enforced ceiling`);
    }
    return result;
  }, { label });
}

module.exports = {
  PAYLOAD_ROOT,
  isUnprivileged,
  newSandboxId,
  payloadDirFor,
  renderNodeFor,
  splitModules,
  ensurePayload,
  withBootWindow,
};
