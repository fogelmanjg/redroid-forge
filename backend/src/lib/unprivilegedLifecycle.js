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
const fs = require('fs');
const bootQueue = require('./bootQueue');
const loopReservation = require('./loopReservation');
const forgeHelper = require('./forgeHelper');
const payloadAssembly = require('./payloadAssembly');
const settings = require('./settings');
const forgeMode = require('./forgeMode');

// Where per-instance /system payloads are assembled. This path is used BOTH as an fs write target
// (the forge assembles here) AND, via instanceSandbox.assetBinds, as a Docker bind SOURCE for the
// overlay -- and Docker resolves bind sources on the HOST, not in the forge's own container. So it
// must be a host==container path (the same trick meminfoFix.js relies on): docker-compose.yml sets
// REDROID_FORGE_PAYLOAD_ROOT to a host absolute path and bind-mounts it at that identical path.
// The fallback (forge run directly on the host, where the two coincide) is under backend/data,
// beside meminfo-fix/backups, not the home dir.
const PAYLOAD_ROOT = process.env.REDROID_FORGE_PAYLOAD_ROOT
  || path.join(__dirname, '..', '..', 'data', 'payloads');

// #70 rollout -- an instance's sandbox choice is a THREE-value, self-documenting string, never a
// bare boolean: 'privileged' and 'unprivileged' PIN the instance (immune to the global moving),
// 'default' DEFERS to the forge-wide default resolved fresh at each (re)start. The three literal
// words (not on/off/true/false) are deliberate: a typo or a stray boolean does not silently resolve
// to "privileged" -- parseMode below rejects it loudly. See docs/design/70-unprivileged-instances.md.
const UNPRIVILEGED_MODES = ['privileged', 'unprivileged', 'default'];
const DEFAULT_MODE = 'default';

// The forge-wide default, applied to every 'default' instance. Resolution, same precedence as the
// other settings (authMode, encodeBackend, ...): the UI-chosen value in settings.json wins once an
// admin has set it (even to false); until then (null) it falls back to the env
// REDROID_FORGE_DEFAULT_UNPRIVILEGED (off/privileged if unset), so a host that never touches either
// keeps today's behaviour exactly. Read fresh on every call so a 'default' instance follows the
// current value on its next boot, never a value frozen at create. settings.get() swallows read
// errors (returns {}), so this never throws.
function globalDefaultUnprivileged() {
  // A walled forge (behind the proxy) is unprivileged-only, full stop -- the setting/env cannot
  // relax that, because the proxy would refuse a privileged create anyway. See forgeMode.js.
  if (forgeMode.isWalled()) return true;
  const ui = settings.get().defaultUnprivileged;
  if (typeof ui === 'boolean') return ui;
  return /^(1|true|yes|on)$/i.test(String(process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED || ''));
}

// Validate and normalize the tri-state coming from the API. undefined/null -> 'default' (the caller
// said nothing). A bare boolean or any other value throws: the whole point of the three words is
// that a mistake surfaces instead of defaulting to the less-isolated path. Returns the mode string.
function parseMode(raw) {
  if (raw === undefined || raw === null) return DEFAULT_MODE;
  if (!UNPRIVILEGED_MODES.includes(raw)) {
    const e = new Error(`"unprivileged" must be one of ${UNPRIVILEGED_MODES.map((m) => `"${m}"`).join(', ')} (got ${JSON.stringify(raw)}) -- a bare true/false is rejected on purpose, say which mode you mean`);
    e.httpStatus = 400; // routes/instances.js sendError reads this
    throw e;
  }
  // A walled forge cannot run privileged instances -- refuse the pin here with a clear message
  // instead of letting it reach the proxy and come back as a bare 403. Switching the whole forge to
  // privileged mode is an operator action (a different, no-proxy deployment), not a per-instance pin.
  if (raw === 'privileged' && forgeMode.isWalled()) {
    const e = new Error('This forge runs in unprivileged mode (behind the hardened proxy); it cannot create privileged instances. To run privileged instances, switch the whole forge to privileged mode (a separate, no-proxy deployment).');
    e.httpStatus = 409;
    throw e;
  }
  return raw;
}

// The stored mode of an instance. Legacy records (created before this field existed) carried a bare
// `unprivileged: true`; honour it as a pinned 'unprivileged' so nothing created earlier changes
// meaning. Everything else with no mode is 'default'.
function modeOf(instance) {
  if (instance && UNPRIVILEGED_MODES.includes(instance.unprivilegedMode)) return instance.unprivilegedMode;
  if (instance && instance.unprivileged === true) return 'unprivileged';
  return DEFAULT_MODE;
}

// The RESOLVED target: should this instance be unprivileged right now? Pinned modes answer
// themselves; 'default' defers to the global. This is what the (re)start path branches on, so a
// 'default' instance migrates the day the global flips, on its next boot.
function isUnprivileged(instance) {
  // A walled forge forces every instance unprivileged -- even one pinned 'privileged' on a legacy
  // record: it recreates unprivileged on its next (re)start (the active-vs-target cross-over below),
  // which is how switching the forge into walled mode migrates all its instances at once.
  if (forgeMode.isWalled()) return true;
  const mode = modeOf(instance);
  if (mode === 'unprivileged') return true;
  if (mode === 'privileged') return false;
  return globalDefaultUnprivileged();
}

// What the instance's CURRENT container actually IS (baked at create), vs. what it should be
// (isUnprivileged). They differ exactly when a mode/global change has not been applied yet -- the
// (re)start path uses the gap to decide whether a cross-over re-create is needed. Legacy records
// with `unprivileged:true` and no cached flag are treated as an unprivileged container.
function isActiveUnprivileged(instance) {
  if (instance && typeof instance.unprivilegedActive === 'boolean') return instance.unprivilegedActive;
  return !!(instance && instance.unprivileged === true);
}

// Hex, no dashes: instanceCgroup.slicePath nests the systemd slice on every '-', so a dashless id
// keeps the slice path a single clean level (redroid-forge-<id>.slice).
function newSandboxId() { return crypto.randomBytes(6).toString('hex'); }

function payloadDirFor(sandboxId) { return path.join(PAYLOAD_ROOT, sandboxId); }

// Remove an instance's assembled /system payload (hundreds of MB for gapps) when it is deleted.
// Best-effort: a leftover dir only wastes disk, never breaks anything. No-op for an instance with
// no payload (the dir never existed).
function cleanupPayload(sandboxId) {
  if (!sandboxId) return;
  try { fs.rmSync(payloadDirFor(sandboxId), { recursive: true, force: true }); } catch { /* best effort */ }
}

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
  const applyLimits = deps.applyLimits || forgeHelper.applyLimits;
  return queue.runExclusive(async () => {
    const { rules } = await loops.reserve();
    const result = await fn(rules);
    // The enforced ceiling lives on the parent slice, which the forge's own (containerized) process
    // cannot write -- /sys/fs/cgroup is read-only inside it. The #71 helper, on the host, writes it.
    // If the helper is not reachable the instance still boots (the slice limit is a capacity/
    // isolation guarantee, not a boot requirement), but we log loudly: an unprivileged instance
    // WITHOUT its slice cap is not yet the full security story.
    try {
      await applyLimits(sandboxId, limits);
    } catch (e) {
      console.warn(`[unprivilegedLifecycle] slice limits NOT applied for ${sandboxId} (${e.code || e.message}) -- is the #71 helper running? instance boots without an enforced ceiling`);
    }
    return result;
  }, { label });
}

module.exports = {
  PAYLOAD_ROOT,
  UNPRIVILEGED_MODES,
  DEFAULT_MODE,
  globalDefaultUnprivileged,
  parseMode,
  modeOf,
  isUnprivileged,
  isActiveUnprivileged,
  newSandboxId,
  payloadDirFor,
  cleanupPayload,
  renderNodeFor,
  splitModules,
  ensurePayload,
  withBootWindow,
};
