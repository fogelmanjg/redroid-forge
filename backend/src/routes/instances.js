const express = require('express');
const runtime = require('../lib/dockerRuntime');
const binder = require('../lib/binder');
const hwsimWifi = require('../lib/hwsimWifi');
const meminfoFix = require('../lib/meminfoFix');
const cpuFix = require('../lib/cpuFix');
const logdFix = require('../lib/logdFix');
const psiFix = require('../lib/psiFix');
const memoryGuard = require('../lib/memoryGuard');
const androidRestartWatch = require('../lib/androidRestartWatch');
const instanceHealthWatch = require('../lib/instanceHealthWatch');
const crashLogs = require('../lib/crashLogs');
const videoSessions = require('../lib/videoSessions');
const appMemory = require('../lib/appMemory');
const videoMemory = require('../lib/videoMemory');
const scrcpyProfile = require('../lib/scrcpyProfile');
const grallocFix = require('../modules/redroid-gralloc-fix/integrate');
const androidIdentity = require('../lib/androidIdentity');
const deviceProfile = require('../lib/deviceProfile');
const store = require('../lib/store');
const portAllocator = require('../lib/portAllocator');
const moduleGate = require('../lib/moduleGate');
const moduleArtifacts = require('../lib/moduleArtifacts');
const moduleManifests = require('../lib/moduleManifests');
const moduleAcceptance = require('../lib/moduleAcceptance');
const moduleRunner = require('../lib/moduleRunner');
const moduleScheduler = require('../lib/moduleScheduler');
const instanceSupport = require('../lib/instanceSupport');
const instanceParams = require('../lib/instanceParams');
const backup = require('../lib/backup');
const backupJobs = require('../lib/backupJobs');
const fwknop = require('../lib/fwknop');
const settings = require('../lib/settings');
const permissions = require('../lib/permissions');
const auth = require('../lib/auth');
const userStore = require('../lib/userStore');
const quotas = require('../lib/quotas');
const unprivilegedLifecycle = require('../lib/unprivilegedLifecycle');
const ownershipMigration = require('../lib/ownershipMigration');
const forgeHelper = require('../lib/forgeHelper');
const catalog = require('../../images.json');

const router = express.Router();

// httpStatus (not "status": Node overwrites that field with the exit code when the
// error comes from execFileSync, see hwsimWifi.js/binder.js) so as not to end up
// calling res.status(1) with an internal error and bringing the process down.
function httpError(message, httpStatus) {
  return Object.assign(new Error(message), { httpStatus });
}

// Locked instances (21/11/2026, 1.0.0-beta.4, asked by the user): `instance.locked =
// { at, by, reason }` marks an instance that must not run -- e.g. the original of a migration,
// kept for safety, whose clone already runs elsewhere with the same Android/Google identity.
// Locking stops it; while locked, every path that would run Android (start, restart, the
// restart at the end of a recreate) and delete are refused with the reason. Unlocking is an
// explicit action. Same `configure` permission as the rest of an instance's configuration.
function assertNotLocked(instance, action) {
  if (!instance.locked) return;
  const l = instance.locked;
  throw httpError(`Instance "${instance.name}" is locked (${l.reason || 'no reason given'}; by ${l.by || '?'} on ${l.at || '?'}) -- unlock it before you ${action} it.`, 409);
}

function findImage(imageId) {
  const img = catalog.find((i) => i.id === imageId);
  if (!img) throw httpError(`Unknown image: ${imageId}`, 400);
  return img;
}

// Blocks creating/starting/restarting if some module the image requires (GApps,
// Magisk, fake WiFi -- see lib/moduleGate.js) has no current acceptance of its
// manifest, or is not compatible with the chosen image (compatibleCon). It is
// called before touching Docker at all: "the backend runs the script/integrates
// the component" only after this.
async function assertModulesReady(img, requested) {
  const result = await moduleGate.check(img, requested);
  if (!result.ok) {
    throw Object.assign(new Error(result.error), { httpStatus: result.httpStatus, modules: result.modules });
  }
}

// Strict use (create): the image has to exist in the catalog. `gpuModeOverride`, if given,
// replaces `img.gpuMode` BEFORE gating -- so every compatibility check that follows (hwenc's
// compatibleCon.gpuMode among them) is evaluated against what the instance will actually boot
// with, not the catalog's own default it may be overriding.
//
// gpu-mode's contract is gated on the EFFECTIVE mode being "host", never on "guest" and never
// on "does it differ from the image's default" -- guest is pure software rendering inside the
// container, nothing to disclose; host shares the host's real GPU hardware with the container
// and redroid itself has known, not-all-fixed bugs specific to that mode on some images/GPUs
// (see redroid-gralloc-fix). That holds even when host is the image's OWN declared default:
// catalog images default to guest exactly so a fresh install works out of the box on any
// machine -- an image whose own default happens to be host still has to surface the same
// disclosure, not skip it for being "just the default".
async function resolveImageAndGate(imageId, requested, gpuModeOverride) {
  const rawImg = findImage(imageId);
  const effectiveGpuMode = gpuModeOverride || rawImg.gpuMode;
  if (effectiveGpuMode === 'host') assertStandaloneModuleReady('gpu-mode', rawImg);
  const img = effectiveGpuMode === rawImg.gpuMode ? rawImg : { ...rawImg, gpuMode: effectiveGpuMode };
  await assertModulesReady(img, requested);
  return img;
}

// Use for start/restart: it revalidates the contract on every start, but if the
// image is no longer in the catalog (images.json may have been edited after
// creating the instance), it does not block the start -- before this gate,
// start/restart never depended on the catalog.
async function revalidateModulesIfImageKnown(instance) {
  const catalogImg = catalog.find((i) => i.id === instance.imageId);
  if (!catalogImg) {
    console.warn(`[instances] "${instance.imageId}" is no longer in the catalog -- module revalidation is skipped for ${instance.id}`);
    return;
  }
  // instance.gpuMode (set at creation, see resolveImageAndGate) may differ from the catalog's
  // own default if it was overridden there -- revalidation has to check every module's
  // compatibleCon.gpuMode against what this instance actually boots with, not the catalog's
  // default it chose to override.
  const img = instance.gpuMode && instance.gpuMode !== catalogImg.gpuMode
    ? { ...catalogImg, gpuMode: instance.gpuMode }
    : catalogImg;
  // The optional modules chosen when it was created are revalidated too -- exactly those (an
  // instance that opted out of hwenc stays out). An instance created before the per-instance
  // options has no persisted list: it gets the image's defaults, as it did.
  const extras = instance.requiredModuleIds
    ? instance.requiredModuleIds.filter((id) => moduleGate.OPTIONAL_PER_INSTANCE.includes(id))
    : undefined;
  await assertModulesReady(img, extras);
}

// requiredModuleIds is computed once at creation (from the image that WAS in the
// catalog at that moment) and persisted on the instance -- so start/restart can
// run stages 5/6 of the generic runner (moduleRunner.js) without depending on the
// image still being in the catalog later, the same criterion the per-instance
// `hwEncCapable` field already used before this phase.
//
// Fallback for instances created BEFORE this phase (they have no persisted
// requiredModuleIds): instead of assuming "no required module" (which would
// silently skip ensureHostInfraReady/scheduleRuntimeFixups for an instance that
// does need them, e.g. hwEncCapable=true), it is recomputed from the catalog with
// the same criterion as revalidateModulesIfImageKnown -- only if the image is no
// longer in the catalog does it settle for [].
function requiredModuleIdsFor(instance) {
  if (instance.requiredModuleIds) return instance.requiredModuleIds;
  const img = catalog.find((i) => i.id === instance.imageId);
  // `requiredModuleIds(img)` with no choice = the image's defaults: what these instances got.
  return img ? moduleGate.requiredModuleIds(img) : [];
}

// e.modules (the list of manifests pending acceptance, see moduleGate.js) is added
// to the error body so that the frontend can render the contract modal(s) without
// having to request them again.
function sendError(res, e, fallbackStatus = 500) {
  const status = e.httpStatus >= 400 && e.httpStatus < 600 ? e.httpStatus : fallbackStatus;
  res.status(status).json({ error: e.message, ...(e.modules ? { modules: e.modules } : {}) });
}

// Shared by device-profile, cpu-ram and gpu-mode: each is opt-in per request, never hard-
// required by an image (none of them is in moduleGate.requiredModuleIdsForImage because no
// image requires them) -- that is why none goes through moduleGate.check (that method only
// looks at the modules the CHOSEN image requires), they are gated by querying their own
// acceptance directly, just as strict: without a current acceptance of the manifest, nothing
// runs.
function assertStandaloneModuleReady(moduleId, img) {
  const manifest = moduleManifests.get(moduleId);
  if (!manifest) throw httpError(`The manifest of module "${moduleId}" does not exist.`, 500);

  if (img) {
    const reason = moduleManifests.incompatibilityReason(manifest, img);
    if (reason) throw httpError(`"${manifest.nombre}" cannot be applied: ${reason}`, 409);
  }

  if (!moduleAcceptance.isAccepted(moduleId, manifest.version)) {
    throw Object.assign(
      new Error(`The contract of module "${moduleId}" has to be read and accepted before continuing.`),
      { httpStatus: 428, modules: [manifest] },
    );
  }
}

// Shared by the on-demand route below (instance already running -- a deliberate, visible
// action the user chose right now) and reconcileDeviceProfile (a change that was only
// stored while stopped, now due): exec the spoof into the container's filesystem, then
// restart so Android's cached build.prop values actually pick it up (see deviceProfile.js).
// `deviceProfileApplied` tracks what is really baked into the container right now, separate
// from `deviceProfile` (what the user wants) -- they can disagree while stopped, never once
// this returns.
async function applyAndRestartDeviceProfile(instance, img, profileKey) {
  assertStandaloneModuleReady('device-profile', img);
  const appliedKey = await deviceProfile.applyDeviceProfile(instance.containerId, img.androidVersion, profileKey);
  const normalized = appliedKey === deviceProfile.DEFAULT_PROFILE ? null : appliedKey;
  const updated = store.upsert({ ...instance, deviceProfile: normalized, deviceProfileApplied: normalized });
  await moduleRunner.ensureHostInfraReady(requiredModuleIdsFor(updated));
  await runtime.restart(instance.containerId);
  // The restart recreates the container's netns -- without running this again, an instance
  // with fake wifi is left without radios until the next manual start/restart.
  scheduleWifiFixes(updated);
  return updated;
}

// Changing the device profile while the instance was STOPPED only updates what is stored
// (see the route below) -- nothing to exec against yet, and nothing running to disrupt
// either. Called right after start()/restart() bring the container up, BEFORE the rest of
// their own post-boot steps, so that by the time those run the container is already in its
// final state: one settle restart here if a change was pending, not a second visible boot
// the caller would have to account for separately. A silent no-op when nothing is pending
// (the common case, checked every start/restart) and left pending again (not thrown) if the
// image is no longer in the catalog or the spoof itself fails -- same as if the user had
// never opened the on-demand route, the next start retries.
async function reconcileDeviceProfile(instance) {
  const desired = instance.deviceProfile || null;
  const applied = instance.deviceProfileApplied || null;
  if (desired === applied) return instance;
  const img = catalog.find((i) => i.id === instance.imageId);
  if (!img) return instance;
  // Right after runtime.start()/restart() returns, /system is not populated yet -- confirmed
  // for real: the very first attempt here failed with "su: no such file or directory",
  // Android's own init had not gotten far enough along. A few retries with a short wait
  // covers it, same convention as hwsimWifi.js's own boot-timing retries (ensureEth0Routing).
  // Bounded and awaited HERE, not fire-and-forget: a pending profile change makes start()/
  // restart() take a little longer (the rare case -- only right after the profile was
  // changed while stopped), but the user never sees the OLD profile come up and then gets
  // yanked by a surprise restart moments later -- same reasoning as jg-dashboard's own
  // applyDeviceProfileEarly, awaited inside doStart() before the instance is reachable.
  const MAX_ATTEMPTS = 10;
  const RETRY_DELAY_MS = 3000;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await applyAndRestartDeviceProfile(instance, img, desired);
    } catch (e) {
      console.warn(`[instances] device profile reconciliation attempt ${attempt}/${MAX_ATTEMPTS} failed for ${instance.id}: ${e.message}`);
      if (attempt < MAX_ATTEMPTS) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }
  console.warn(`[instances] device profile reconciliation gave up for ${instance.id} -- still pending, next start/restart retries`);
  return instance;
}

// Reads requiredModuleIds directly (not a separately-cached boolean) so this stays correct across
// an edit too: wifi-interno can now be toggled per instance (see moduleGate.OPTIONAL_PER_INSTANCE),
// not only bound by the image, and requiredModuleIds is the one place that is always kept current
// on every write (create AND the /:id/display recreate).
function scheduleWifiFixes(instance) {
  const ids = instance.requiredModuleIds || [];
  if (!ids.includes('wifi-interno')) return;
  hwsimWifi.scheduleHwsimWifiFix(instance.id, instance.containerId);
  hwsimWifi.scheduleWifiConnectedFix(instance.id, instance.containerId);
  hwsimWifi.scheduleEth0RoutingFix(instance.id, instance.containerId);
}

// Phys claimed into this instance's netns have to be moved back to the host's BEFORE Docker tears
// that netns down -- see hwsimWifi.releaseHwsimPhys's own comment for why. No-op for an instance
// that never had wifi-interno, and best-effort (never throws) for one that did but whose container
// is already gone.
async function releaseWifiFixes(instance) {
  const ids = instance.requiredModuleIds || [];
  if (!ids.includes('wifi-interno') || !instance.containerId) return;
  await hwsimWifi.releaseHwsimPhys(instance.id, instance.containerId);
}

// Guard rules (docs/ROADMAP.md Phase 9) live in DOCKER-USER, keyed by the instance's own
// container bridge IP (fwknop.js's own header comment explains why) -- unlike the old INPUT-based
// design, that address is only assigned while the container is actually running, and Docker does
// not promise the SAME one back on the next start. So, same pattern as scheduleWifiFixes/
// releaseWifiFixes just above (also netns-lifecycle-bound state): apply after every start/restart,
// release before every stop/restart/delete, keyed off whatever containerIp is current at that
// exact moment -- never cached across a start/stop cycle.
async function applyKnockGuards(instance) {
  const hosts = instance.knockRequiredHosts || [];
  if (hosts.length === 0) return;
  const containerIp = await runtime.getBridgeIp(instance.containerId).catch(() => undefined);
  if (!containerIp) return; // not actually up yet -- nothing to guard until it is
  for (const host of hosts) await fwknop.ensureGuardRules(containerIp, host, instance.adbPort);
}

async function releaseKnockGuards(instance) {
  const hosts = instance.knockRequiredHosts || [];
  if (hosts.length === 0 || !instance.containerId) return;
  const containerIp = await runtime.getBridgeIp(instance.containerId).catch(() => undefined);
  if (!containerIp) return; // already gone -- nothing left to remove
  for (const host of hosts) await fwknop.removeGuardRules(containerIp, host, instance.adbPort);
}

// #70 rollout -- the admin-only "this runs root-equivalent" cartel. Deliberately NOT shown to
// operator/viewer: the soft policy the user chose is that a non-admin who was handed a privileged
// instance can run it, but is never ALARMED that it is privileged (no signal that they are standing
// on the powerful path). Only the forge admin, who sees the whole picture, gets the warning -- so
// even the admin does not spin one up casually. Shown unless the instance is fully in the sandbox
// (resolved AND live), so a privileged instance, or one mid-flip, warns.
function privilegedNoticeFor(instance, user) {
  if (!user || user.role !== 'admin') return null;
  const fullySandboxed = unprivilegedLifecycle.isUnprivileged(instance)
    && unprivilegedLifecycle.isActiveUnprivileged(instance);
  if (fullySandboxed) return null;
  return {
    level: 'danger',
    code: 'privileged-root-equivalent',
    message: 'This instance runs in the privileged container (root-equivalent on the host): a container escape would own the host. Prefer the unprivileged sandbox unless a specific need requires privileged.',
  };
}

// `user` (optional): when it is an admin, a privileged instance carries a securityNotice; for every
// other role, and when omitted (internal callers/tests), no notice is attached.
async function withRuntimeStatus(instance, user) {
  const securityNotice = privilegedNoticeFor(instance, user);
  const extra = securityNotice ? { securityNotice } : {};
  try {
    const info = await runtime.inspect(instance.containerId);
    // 1.0.0-rc.5: a live CPU change that took cores away suggests a restart until the container's
    // next start (non-blocking, shown as a note on the instance).
    const restartSuggested = Boolean(instance.restartSuggestedAt && info.State.Status === 'running'
      && new Date(info.State.StartedAt) < new Date(instance.restartSuggestedAt));
    return { ...instance, status: info.State.Status, restartSuggested, ...extra };
  } catch {
    return { ...instance, status: 'missing', ...extra };
  }
}

router.get('/', async (req, res) => {
  // Ownership-filtered BEFORE withRuntimeStatus/attachSupport -- a non-admin never sees another
  // user's instance in this list at all (docs/ROADMAP.md Phase 7's own framing: "a user who can
  // only see their own instances"), not just blocked from acting on it.
  const all = permissions.visibleInstances(req.user, store.readAll());
  const withStatus = await Promise.all(all.map((i) => withRuntimeStatus(i, req.user)));
  // Watchdog state per instance (21/11/2026) -- in-memory and cheap, so the UI's module chips can
  // show "cifi ● on / ○ off" and the last pass without one extra request per row.
  for (const inst of withStatus) {
    const watchdogs = moduleScheduler.status(inst.id, requiredModuleIdsFor(inst));
    if (watchdogs.length) inst.watchdogs = watchdogs;
    // #54: memory added on top of the chosen limit for video sessions (shown apart from it).
    if (inst.memoryMb) inst.videoMemoryMb = videoMemory.headroomMb();
    inst.scrcpyProfile = scrcpyProfile.of(inst); // #34: always complete, defaults filled in
  }
  res.json(await instanceSupport.attachSupport(withStatus));
});

// Live check for the create dialog's optional "ADB port" field and the Configure panel's port
// field (routes shared by both, see portAllocator.js) -- before either actually submits, so a
// taken port is caught here instead of as a raw 409 (create) or a Docker 500 (if it slipped
// through, same incident doctor.js's "ADB port range availability" check exists for).
// Declared before any other instance-scoped GET below for the same reason modules.js's
// gapps/arm-translation status routes are declared before '/:id' there -- this path segment is
// never a real instance id. `excludeInstanceId`: the instance being edited, so its own current
// port is never reported as a conflict with itself.
router.get('/adb-port-check', async (req, res) => {
  const port = Number(req.query.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return res.status(400).json({ error: '"port" must be an integer between 1 and 65535' });
  }
  try {
    const status = await portAllocator.portStatus(port, { excludeInstanceId: req.query.excludeInstanceId });
    res.json(status);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// #66: what the instance's Android side of hwenc/hwdec was made from (codec2Service.androidSideRecord).
function hwencAndroidRecord(requiredModuleIds, androidVersion) {
  if (!requiredModuleIds.some((id) => id === 'hwenc' || id === 'hwdec')) return null;
  // eslint-disable-next-line global-require
  return require('../lib/codec2Service').androidSideRecord(androidVersion);
}

router.post('/', async (req, res) => {
  try {
    permissions.assertCan(req.user, 'create');
    const { name, imageId, modules } = req.body;
    const display = instanceParams.parseDisplay(req.body);
    // GHSA-89hw L-07: an instance the operator did not cap gets a safe-by-default RAM/CPU ceiling so
    // it cannot exhaust the host. Host totals from os.* (the forge sees the real host, see doctor.js);
    // resolved HERE so the same effective memoryMb/cpus flows to the cgroup slice, the fake meminfo
    // and the UI. An explicit choice is left untouched.
    // eslint-disable-next-line global-require
    const os = require('os');
    const resources = instanceParams.resolveResourceDefaults(
      instanceParams.parseResources(req.body),
      { hostMb: Math.round(os.totalmem() / (1024 * 1024)), hostCpus: os.cpus().length },
    );
    instanceParams.assertSwapHasLimit(resources.memoryMb, resources.swapMb);
    const gpuModeChoice = instanceParams.parseGpuMode(req.body);
    const bindHosts = instanceParams.parseBindHosts(req.body);
    // GHSA-89hw L-06: a non-loopback bind (exposing the instance's root, no-auth ADB on a routable
    // address) is only allowed when authentication is actually on and a real account exists.
    instanceParams.assertNetworkExposureAllowed(bindHosts, { authMode: auth.AUTH_MODE, userCount: userStore.listUsers().length });
    // GHSA-89hw F-04: honour knockRequiredHosts IN the create request (validated against bindHosts).
    // Previously create silently dropped it, so an instance meant as "exposed + knock-gated" booted
    // EXPOSED WITHOUT a guard until a later PUT /:id/knock-hosts -- a window of ungated exposure. We
    // persist it below and applyKnockGuards right after upsert, like /:id/start does.
    const knockRequiredHosts = instanceParams.parseKnockRequiredHosts(req.body, bindHosts, []);
    // #85: lmkd post-kill cooldown, baked into the boot cmdline below. Defaults to 2000ms.
    const killTimeoutMs = instanceParams.parseKillTimeoutMs(req.body);
    // #70: per-instance sandbox choice, a self-documenting tri-state (parseMode throws 400 on a
    // bare boolean or any other value). 'privileged'/'unprivileged' PIN it; 'default' defers to the
    // forge-wide default (env, dev != prod). Resolved HERE to pick the create path, and re-resolved
    // on every (re)start so a 'default' instance follows the global the day it flips. Off/privileged
    // = today's container, byte for byte; on/unprivileged = the sandbox (CapDrop ALL + seccomp/
    // apparmor + explicit devices; real limits on a parent cgroup slice).
    const unprivilegedMode = unprivilegedLifecycle.parseMode(req.body.unprivileged);
    const unprivileged = unprivilegedLifecycle.isUnprivileged({ unprivilegedMode });
    // Every instance gets a stable sandboxId at birth, privileged ones included: it costs nothing
    // and it is what lets a 'default' instance cross over INTO the sandbox later (global flip) with
    // no special first-boot case -- the parent cgroup slice is keyed off it.
    const sandboxId = unprivilegedLifecycle.newSandboxId();
    if (!name || !imageId) throw httpError('name and imageId are required', 400);
    // The same pattern the UI enforces: the name ends up in container and volume names.
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
      throw httpError('"name" must be lowercase letters, digits and hyphens (1-40 characters, not starting with a hyphen)', 400);
    }
    const allInstances = store.readAll();
    if (allInstances.some((i) => i.name === name)) {
      throw httpError(`An instance named "${name}" already exists`, 409);
    }
    // docs/ROADMAP.md Phase 7's operator quotas -- checked BEFORE touching Docker at all, same
    // reasoning as the name-collision check just above it.
    quotas.assertWithinQuota({
      actorRole: req.user.role,
      createdId: req.user.id,
      instances: allInstances,
      thisVcpus: instanceParams.countCpus(resources.cpusetCpus),
      thisMemoryMb: resources.memoryMb || 0,
      operatorIdSet: quotas.operatorIds(),
      pool: settings.get(),
    });
    // GHSA-89hw L-07 (overcommit): the per-instance ceiling bounds one instance; this bounds the SUM.
    // Refuse if the RAM limits of the instances that would be running exceed host RAM minus a headroom.
    instanceParams.assertWithinHostMemory({
      runningMemoryMb: await committedRunningMemoryMb(allInstances),
      newMemoryMb: resources.memoryMb || 0,
      hostMb: Math.round(os.totalmem() / (1024 * 1024)),
    });
    const img = await resolveImageAndGate(imageId, modules, gpuModeChoice.gpuMode);
    // Which modules this image requires (moduleGate.js) -- it is persisted on the
    // instance (see requiredModuleIdsFor()) so that start/restart do not depend on
    // the image still being in the catalog afterwards.
    const requiredModuleIds = moduleGate.requiredModuleIds(img, modules);
    // Consent-gated artifact download (#102+): resolveImageAndGate above has passed, so every
    // required module's contract is accepted. For modules whose guest-side artifacts ship as a
    // versioned release instead of living in the repo, download + checksum-verify them now, before
    // integrate copies them into the instance. Nothing is fetched for a module the user did not opt
    // into (and gapps/arm-translation are never auto-downloaded). See moduleArtifacts.js.
    await moduleArtifacts.ensureForModules(requiredModuleIds);
    // Explicit "adbPort" in the request overrides the auto-allocated one -- checked against the
    // live host (not just this project's own instances) BEFORE touching Docker at all, same
    // "fail with a clear message, not a raw Docker 500" reasoning as doctor.js's range check.
    // Omitted (the common case): unchanged, still just the next free port in the configured range.
    const requestedPort = instanceParams.parseAdbPort(req.body);
    let adbPort;
    if (requestedPort !== undefined) {
      const portStatus = await portAllocator.portStatus(requestedPort);
      if (!portStatus.free) {
        throw httpError(
          `ADB port ${requestedPort} is already in use (${portStatus.usedBy === 'host' ? 'by something else on the host' : `by instance "${portStatus.usedBy.slice('instance:'.length)}"`})`,
          409,
        );
      }
      adbPort = requestedPort;
    } else {
      adbPort = portAllocator.nextPort();
    }
    await binder.loadHostNodes(); // #71 piece 4: refresh the host legacy-binder snapshot (helper; no-op on binderfs)
    const slot = binder.nextFreeSlot({ inUse: await binder.slotsInUseOnHost(runtime.docker).catch(() => []) });
    const volumeName = `redroid-forge-${name}`;
    const binds = [...(await binder.binderBinds(slot)), `${volumeName}:/data`, ...(await meminfoFix.prepareBinds(volumeName, resources.memoryMb))];

    const cmd = [
      `androidboot.redroid_width=${display.width}`,
      `androidboot.redroid_height=${display.height}`,
      `androidboot.redroid_dpi=${display.dpi}`,
      `androidboot.redroid_fps=${display.fps}`,
      `androidboot.redroid_gpu_mode=${img.gpuMode}`,
      // Triggers the official image's own /vendor/bin/redroid.c2.sh (Android 15; harmless no-op
      // otherwise), which just does `setprop debug.stagefright.ccodec 4` +
      // `setprop debug.stagefright.c2inputsurface -1`. Used to be added only by hwenc/hwdec/nvenc
      // (see codec2Service.js's old REQUIRED_BOOT_FLAGS) on the mistaken assumption that it was
      // VA-API-specific -- confirmed 09/11/2026, by diffing a working vs. a failing instance's
      // full `getprop` output and then isolating it in a throwaway container with no modules at
      // all, that it is a plain software-codec switch: with it OFF (today's default for anyone
      // not using hwenc/hwdec/nvenc), `scrcpy --list-encoders` only shows the OMX-named "hybrid"
      // aliases (h264/vp8/vp9/aac/flac); with it ON, the same names are still there (nothing
      // removed or renamed) plus the native c2.android.* entries AND codecs with no OMX alias at
      // all -- HEVC, AV1, and Opus encode (no software Opus encoder ever shipped as OMX). Opus
      // specifically needs this: it is the only reason `scripts/connect.sh`/`.ps1` used to force
      // `--audio-codec=aac` (see CHANGELOG v0.7.1). Made a default here instead of staying
      // module-gated.
      'androidboot.use_redroid_c2=1',
      // #85: lmkd post-kill cooldown (ro.lmk.kill_timeout_ms). Default 2000ms stops lmkd from
      // cascading kills before the kernel has reclaimed a prior victim's RAM. See instanceParams.
      `ro.lmk.kill_timeout_ms=${killTimeoutMs}`,
    ];

    // Stage 3 (moduleRunner.js): every required module that declares "etapa"/
    // "entry" in its manifest can add its own binds/cmd before creating the
    // container -- purely additive over what this handler already builds. It is
    // what replaces the `if (img.hwEncCapable) binds.push(...)` that used to be
    // hardcoded here.
    const createReq = await moduleRunner.prepareCreate(requiredModuleIds);
    binds.push(...createReq.binds);
    cmd.push(...createReq.cmd);

    if (unprivileged) {
      // #70 unprivileged create. The privileged path below is untouched. The big /system modules
      // (arm-translation, gapps) go in through the overlay payload; only the small /vendor
      // injectors still docker-cp between create() and start(). The meminfo /proc bind is NOT
      // installed via Android init here (installRcTrigger) -- setup.sh does it under the setup
      // AppArmor profile; the host meminfo file is still bound into /vendor by meminfoFix.prepareBinds
      // (already in `binds`). Loop reservation + create + start + slice limits run as one exclusive
      // boot-window section so two instances cannot race for the same lowest-free host loop minors.
      const { containerId, injectIds } = await bootUnprivileged({
        name, sandboxId, volumeName, img, display,
        resources: { memoryMb: resources.memoryMb, swapMb: resources.swapMb, cpusetCpus: resources.cpusetCpus, cpus: resources.cpus },
        cmd, binds, adbPort, bindHosts, requiredModuleIds,
        removeVolumeOnFail: true, // brand-new volume: safe to drop if integrate fails before first boot
      });

      const instance = {
        id: containerId,
        name,
        imageId,
        dockerImage: img.dockerImage,
        containerId,
        unprivilegedMode,          // the user's tri-state choice (persisted authoritative)
        unprivilegedActive: true,  // what THIS container actually is -- a sandbox
        sandboxId,
        adbPort,
        binderSlot: slot,
        volumeName,
        needsHwsimWifi: !!img.needsHwsimWifi || requiredModuleIds.includes('wifi-interno'),
        hasGapps: !!img.hasGapps || requiredModuleIds.includes('gapps'),
        hwEncCapable: !!img.hwEncCapable,
        requiredModuleIds,
        display,
        gpuMode: img.gpuMode,
        memoryMb: resources.memoryMb || null,
        swapMb: resources.swapMb || 0,
        cpusetCpus: resources.cpusetCpus || null,
        cpus: resources.cpus || null,
        bindHosts,
        knockRequiredHosts,
        killTimeoutMs,
        ownerId: req.user && req.user.id ? [req.user.id] : [],
        createdId: (req.user && req.user.id) || null,
        // #111: which forge owns this. store.upsert() self-heals a missing value from the same env,
        // but set it here too so the create RESPONSE carries it, like every GET does.
        ownerForgeId: process.env.REDROID_FORGE_ID || null,
        androidId: null,
        androidIdRegisteredAt: null,
        createdAt: new Date().toISOString(),
        watchdogPaused: moduleScheduler.defaultPauseForNewModules(null, requiredModuleIds),
        hwencAndroid: hwencAndroidRecord(requiredModuleIds, img.androidVersion),
        maxCachedApps: require('../lib/dedicatedApp').DEFAULT_CACHED_LIMIT,
      };
      store.upsert(instance);
      if (knockRequiredHosts.length) await applyKnockGuards(instance); // F-04: gate before returning
      scheduleWifiFixes(instance);
      meminfoFix.scheduleRefresh(instance);
      moduleRunner.scheduleRuntimeFixups(injectIds, containerId, { androidVersion: img.androidVersion });
      moduleScheduler.start(instance.id, containerId, requiredModuleIds);
      if (instance.hasGapps) androidIdentity.scheduleFetch(instance.id);
      return res.status(201).json(await withRuntimeStatus(instance, req.user));
    }

    const containerId = await runtime.create({
      name: `redroid-${name}`,
      image: img.dockerImage,
      cmd,
      binds,
      adbPort,
      bindHosts,
      ...resources,
    });
    // #1.6.9: the container is now attached to the isolated network -- (re)assert the forge->instance
    // firewall so it governs this new instance at once (fire-and-forget; also done at startup/periodically).
    require('../lib/instanceIsolationClient').ensure().catch(() => {});

    // Stage 4: between create() and start() -- the only window in which /vendor is
    // writable (see docs/ARCHITECTURE.md). If a module fails here, start() is not
    // reached: better to clean up the freshly created container than to leave it
    // orphaned -- store.upsert() has not been reached yet, so without this cleanup it
    // would stay invisible to the API's DELETE (it would have to be removed by hand
    // with `docker rm`).
    try {
      // `display`: the instance's screen size, for the modules that adjust something to it (hwenc limits the
      // resolution the hardware decoders advertise). `androidVersion`: hwenc/hwdec's AIDL (15) vs
      // HIDL (11-13) branching (codec2Service.js).
      await moduleRunner.integrate(requiredModuleIds, containerId, {
        display: { width: display.width, height: display.height },
        androidVersion: img.androidVersion,
      });
      // Not a module (see meminfoFix.js's own comment on why), but the same stage-4 window --
      // Android's own init does the actual /proc/meminfo bind on boot from this, no docker-exec
      // retry loop needed afterwards.
      await meminfoFix.installRcTrigger(containerId, resources.memoryMb);
    } catch (e) {
      await runtime.remove(containerId, { force: true }).catch(() => {});
      await runtime.removeVolume(volumeName).catch(() => {});
      throw e;
    }

    const instance = {
      id: containerId,
      name,
      imageId,
      dockerImage: img.dockerImage,
      containerId,
      unprivilegedMode,           // tri-state choice; 'default' re-resolves against the global each (re)start
      unprivilegedActive: false,  // this container is the plain privileged one
      sandboxId,                  // reserved for a later cross-over into the sandbox (global flip)
      adbPort,
      binderSlot: slot,
      volumeName,
      needsHwsimWifi: !!img.needsHwsimWifi || requiredModuleIds.includes('wifi-interno'),
      hasGapps: !!img.hasGapps || requiredModuleIds.includes('gapps'),
      hwEncCapable: !!img.hwEncCapable,
      requiredModuleIds,
      display,
      gpuMode: img.gpuMode,
      memoryMb: resources.memoryMb || null,
      swapMb: resources.swapMb || 0,
      cpusetCpus: resources.cpusetCpus || null,
      cpus: resources.cpus || null,
      bindHosts,
      knockRequiredHosts, // GHSA-89hw F-04: honoured at create (guard applied after start, below)
      killTimeoutMs,
      // A request with no account behind it (the loopback admin, auth "none") has no id: it used to
      // be stored as [null], and adding an owner later from the UI then failed with '"ownerIds"
      // must be a non-empty array of ids' (1.0.0-rc.3). No owner at all instead -- admins see it.
      ownerId: req.user && req.user.id ? [req.user.id] : [],
      createdId: (req.user && req.user.id) || null,
      // #111: see the other create path -- carry the forge owner in the response too.
      ownerForgeId: process.env.REDROID_FORGE_ID || null,
      androidId: null,
      androidIdRegisteredAt: null,
      createdAt: new Date().toISOString(),
      // Any watchdog module this instance has (e.g. cifi) starts paused -- see
      // moduleScheduler.defaultPauseForNewModules for why.
      watchdogPaused: moduleScheduler.defaultPauseForNewModules(null, requiredModuleIds),
      hwencAndroid: hwencAndroidRecord(requiredModuleIds, img.androidVersion),
      // #50: redroid ships 1024 cached apps; a phone keeps about 32. Put back at every start (appMemory.reapply).
      maxCachedApps: require('../lib/dedicatedApp').DEFAULT_CACHED_LIMIT,
    };
    store.upsert(instance);

    // Stage 5: host infrastructure (e.g. hwAccel.js's VA-API daemon, via hwenc's
    // hook) -- it has to be ready before the start.
    await moduleRunner.ensureHostInfraReady(requiredModuleIds);
    await cpuFix.ensure(instance);
    await psiFix.ensure(instance);
    await runtime.start(containerId);
    if (knockRequiredHosts.length) await applyKnockGuards(instance); // F-04: gate before returning
    scheduleWifiFixes(instance);
    meminfoFix.scheduleRefresh(instance);
    // Stage 6: fire-and-forget post-boot fixups (the same pattern as
    // scheduleWifiFixes), they do not block the response.
    moduleRunner.scheduleRuntimeFixups(requiredModuleIds, containerId, { androidVersion: img.androidVersion });
    // Stage 7: periodic watchdogs (CIFI and the like) -- started here, not just
    // on /start, since a freshly created instance is also freshly running.
    moduleScheduler.start(instance.id, containerId, requiredModuleIds);
    if (instance.hasGapps) androidIdentity.scheduleFetch(instance.id);

    res.status(201).json(await withRuntimeStatus(instance, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// #71 piece 2 -- stamp the ownership label on every instance whose container predates it, by
// recreating it (labels are immutable; see ownershipMigration.js). Admin only. Also reachable from
// the CLI (scripts/migrate-ownership-labels.sh) via a token. Defined before the "/:id" routes so
// "migrate-ownership" is not swallowed as an id.
router.post('/migrate-ownership', async (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  try {
    const report = await ownershipMigration.migrate({
      instances: store.readAll(),
      inspect: (id) => runtime.inspect(id),
      recreate: (inst) => (unprivilegedLifecycle.isUnprivileged(inst)
        ? recreateUnprivilegedRuntime(inst)
        : recreatePrivilegedRuntime(inst)),
      stop: (inst) => stopInstanceRuntime(inst),
      ownerId: process.env.REDROID_FORGE_ID || '',
      log: (m) => console.log(`[migrate-ownership] ${m}`),
    });
    res.json(report);
  } catch (e) {
    sendError(res, e);
  }
});

// Forge-mode: recreate every RUNNING instance now so it picks up the forge's current mode (walled ->
// unprivileged), instead of waiting for each one's next (re)start. restartInstanceRuntime already
// does the active-vs-target cross-over recreate, so this just drives it across the fleet. Stopped
// instances need nothing -- their next start resolves the mode on its own. Admin only.
router.post('/apply-forge-mode', async (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  const report = {
    mode: require('../lib/forgeMode').isWalled() ? 'unprivileged' : 'privileged',
    recreated: [], skipped: [], failed: [],
  };
  for (const inst of store.readAll()) {
    const label = { id: inst.id, name: inst.name };
    try {
      if (inst.locked) { report.skipped.push({ ...label, reason: 'locked' }); continue; }
      const info = await runtime.inspect(inst.containerId).catch(() => null);
      if (!(info && info.State && info.State.Running)) { report.skipped.push({ ...label, reason: 'stopped' }); continue; }
      await restartInstanceRuntime(inst);
      report.recreated.push(label);
    } catch (e) {
      report.failed.push({ ...label, error: e.message });
    }
  }
  console.log(`[apply-forge-mode] mode=${report.mode} recreated=${report.recreated.length} skipped=${report.skipped.length} failed=${report.failed.length}`);
  res.json(report);
});

// GHSA-89hw L-07 (overcommit): sum the memory limits of the instances currently RUNNING (a stopped
// instance holds no RAM, so a missing/exited container contributes nothing). excludeId omits one --
// the caller adds that one's own limit separately (so a restart is not counted twice).
async function committedRunningMemoryMb(instances, excludeId = null) {
  let sum = 0;
  for (const i of instances) {
    if (!i.memoryMb || i.id === excludeId) continue;
    try {
      const info = await runtime.inspect(i.containerId);
      if (info && info.State && info.State.Status === 'running') sum += i.memoryMb;
    } catch { /* no container -> not running -> contributes nothing */ }
  }
  return sum;
}

// The app's own start / stop, shared by their routes and by the "stop, back up, start again" backup
// (1.0.0-beta.8). Callers check permissions and the lock first.
async function startInstanceRuntime(instance) {
  // GHSA-89hw L-07 (overcommit): refuse to resume a stopped instance when its RAM limit on top of the
  // instances already running would overcommit the host (host RAM minus headroom). excludeId=self so a
  // re-resolve of an already-running instance is not double-counted.
  // eslint-disable-next-line global-require
  const osMod = require('os');
  instanceParams.assertWithinHostMemory({
    runningMemoryMb: await committedRunningMemoryMb(store.readAll(), instance.id),
    newMemoryMb: instance.memoryMb || 0,
    hostMb: Math.round(osMod.totalmem() / (1024 * 1024)),
  });
  // #70: the sandbox decision is RE-RESOLVED here (mode + current global), not read from a value
  // frozen at create, so a 'default' instance follows the global the day it flips. Target
  // unprivileged -> the sandbox path, which re-creates on every start anyway (fresh loop
  // reservation). Target privileged but the live container is a sandbox (global rolled back, or the
  // pin changed) -> re-create as a plain privileged container; a plain docker start would just
  // re-run the sandbox. Only when target AND live container are both privileged do we take the
  // untouched plain-start path below.
  if (unprivilegedLifecycle.isUnprivileged(instance)) return recreateUnprivilegedRuntime(instance);
  if (unprivilegedLifecycle.isActiveUnprivileged(instance)) return recreatePrivilegedRuntime(instance);
  // It revalidates the contract on every start, not only at creation: if the
  // manifest of a module this instance uses went up a version since it was
  // created, the next start stays blocked until it is accepted again.
  await revalidateModulesIfImageKnown(instance);
  const requiredModuleIds = requiredModuleIdsFor(instance);
  await moduleRunner.ensureHostInfraReady(requiredModuleIds);
  // Another Android already on this instance's binder nodes (another forge on the same host): refuse,
  // instead of letting both break (see binder.js slotHolders).
  if (instance.binderSlot != null) await binder.assertSlotFreeToStart(runtime.docker, instance.binderSlot, instance.containerId);
  await meminfoFix.ensureRcTrigger(instance); // a 644 .rc before Android's init reads it (see meminfoFix.js)
  await cpuFix.ensure(instance); // Android sees the instance's own CPUs, not the host's (see cpuFix.js)
  await psiFix.ensure(instance); // lmkd sees the instance's own memory pressure, not the host's (see psiFix.js)
  await grallocFix.ensure(instance, requiredModuleIds); // instances created before a gralloc fix get it now
  await runtime.start(instance.containerId);
  const reconciled = await reconcileDeviceProfile(instance);
  scheduleWifiFixes(reconciled);
  meminfoFix.scheduleRefresh(reconciled);
  // Same catalog lookup as reconcileDeviceProfile/requiredModuleIdsFor -- androidVersion for
  // hwenc/hwdec's AIDL/HIDL branching (codec2Service.js). undefined if the image is no
  // longer in the catalog, which codec2Service treats as "assume AIDL" (today's only
  // behaviour, unchanged).
  const startedImg = catalog.find((i) => i.id === reconciled.imageId);
  moduleRunner.scheduleRuntimeFixups(requiredModuleIds, reconciled.containerId, { androidVersion: startedImg?.androidVersion });
  moduleScheduler.start(reconciled.id, reconciled.containerId, requiredModuleIds);
  await applyKnockGuards(reconciled);
  return reconciled;
}

async function stopInstanceRuntime(instance) {
  moduleScheduler.stop(instance.id);
  meminfoFix.release(instance.id);
  await releaseWifiFixes(instance);
  await releaseKnockGuards(instance);
  await runtime.stop(instance.containerId);
}

// A restore, or a backup that stopped the instance, owns it until it finishes (1.0.0-beta.8).
function assertNoBlockingJob(instance, action) {
  const job = backupJobs.current(instance.id);
  if (job && job.state === 'running' && job.blocksStart) {
    throw httpError(`A ${job.kind} of "${instance.name}" is in progress -- wait for it to finish before you ${action} it.`, 409);
  }
}

router.post('/:id/start', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instance not found' });
  try {
    permissions.assertCan(req.user, 'start-stop', instance);
    assertNotLocked(instance, 'start');
    assertNoBlockingJob(instance, 'start');
    res.json(await withRuntimeStatus(await startInstanceRuntime(instance), req.user));
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/:id/stop', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'start-stop', instance);
    await stopInstanceRuntime(instance);
    res.json(await withRuntimeStatus(instance, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/:id/restart', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'start-stop', instance);
    res.json(await withRuntimeStatus(await restartInstanceRuntime(instance), req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// The full restart, shared by the route above and by the watcher that restarts an instance whose
// Android restarted on its own (lib/androidRestartWatch.js). Returns the reconciled instance.
async function restartInstanceRuntime(instance) {
  assertNotLocked(instance, 'restart');
  assertNoBlockingJob(instance, 'restart');
  // #70: same re-resolution as start (see startInstanceRuntime). A restart of a sandbox instance is
  // the same full re-create as its start (fresh loop reservation; a plain docker restart would keep
  // the frozen, possibly-stale loop range). A target-privileged instance whose live container is a
  // sandbox re-creates privileged; otherwise the untouched plain-restart path below.
  if (unprivilegedLifecycle.isUnprivileged(instance)) return recreateUnprivilegedRuntime(instance);
  if (unprivilegedLifecycle.isActiveUnprivileged(instance)) return recreatePrivilegedRuntime(instance);
  await revalidateModulesIfImageKnown(instance);
  const requiredModuleIds = requiredModuleIdsFor(instance);
  await moduleRunner.ensureHostInfraReady(requiredModuleIds);
  moduleScheduler.stop(instance.id); // cleared and rescheduled below -- never double-ticking across a restart
  meminfoFix.release(instance.id);
  // Docker's own restart = stop + start under the hood -- the same netns teardown a plain
  // stop() does, so the phys have to be released here too (before, not after).
  await releaseWifiFixes(instance);
  await releaseKnockGuards(instance);
  await meminfoFix.ensureRcTrigger(instance);
  await cpuFix.ensure(instance);
  await psiFix.ensure(instance);
  await grallocFix.ensure(instance, requiredModuleIds);
  await runtime.restart(instance.containerId);
  const reconciled = await reconcileDeviceProfile(instance);
  scheduleWifiFixes(reconciled);
  meminfoFix.scheduleRefresh(reconciled);
  // Same catalog lookup as reconcileDeviceProfile/requiredModuleIdsFor -- see /start's own
  // comment on this same pattern.
  const restartedImg = catalog.find((i) => i.id === reconciled.imageId);
  moduleRunner.scheduleRuntimeFixups(requiredModuleIds, reconciled.containerId, { androidVersion: restartedImg?.androidVersion });
  moduleScheduler.start(reconciled.id, reconciled.containerId, requiredModuleIds);
  await applyKnockGuards(reconciled);
  return reconciled;
}

// #70 -- the create/start/restart core for an UNPRIVILEGED instance: reserve a fresh host loop
// range, create the sandbox container + inject the small /vendor modules, start it, and write the
// slice limits, all as one exclusive boot-window section (unprivilegedLifecycle.withBootWindow).
// Big /system modules ride the overlay payload; only `injectIds` docker-cp. Shared by POST / (fresh
// create) and recreateUnprivilegedRuntime (every (re)start). `removeVolumeOnFail` drops the /data
// volume if the inject step fails -- true only for a brand-new create (never a recreate, which
// keeps the instance's data). Returns the new containerId and the injectIds (for scheduling).
async function bootUnprivileged({
  name, sandboxId, volumeName, img, display, resources, cmd, binds, adbPort, bindHosts,
  requiredModuleIds, removeVolumeOnFail,
}) {
  const { injectIds } = unprivilegedLifecycle.splitModules(requiredModuleIds);
  const payloadCtx = { display: { width: display.width, height: display.height }, androidVersion: img.androidVersion };
  const payloadDir = await unprivilegedLifecycle.ensurePayload(sandboxId, requiredModuleIds, payloadCtx);
  try {
  const renderNode = unprivilegedLifecycle.renderNodeFor();
  await moduleRunner.ensureHostInfraReady(requiredModuleIds);
  // The container is created referencing the two instance AppArmor profiles by name, so they must
  // already be in the host kernel. Loading them is a root operation the forge itself cannot do;
  // the #71 helper does it (idempotent). Graceful: if the helper is not reachable the profiles may
  // already be loaded by hand -- warn and go on, the create below fails clearly if they are not.
  try {
    await forgeHelper.loadApparmor();
  } catch (e) {
    console.warn(`[instances] could not load AppArmor profiles via the #71 helper (${e.code || e.message}) -- assuming they are already loaded`);
  }

  const containerId = await unprivilegedLifecycle.withBootWindow(
    { sandboxId, label: `boot ${name}`, limits: { memoryMb: resources.memoryMb, swapMb: resources.swapMb, cpusetCpus: resources.cpusetCpus, cpus: resources.cpus } },
    async (loopRules) => {
      const cid = await runtime.create({
        name: `redroid-${name}`,
        image: img.dockerImage,
        cmd,
        binds,
        adbPort,
        bindHosts,
        unprivileged: true,
        instanceId: sandboxId,
        loopRules,
        renderNode,
        payloadDir,
      });
      // #1.6.9: container attached to the isolated network -- (re)assert the forge->instance firewall.
      require('../lib/instanceIsolationClient').ensure().catch(() => {});
      try {
        await moduleRunner.integrate(injectIds, cid, payloadCtx);
        // cpuFix: copy the CPU-list file into /vendor (NO .rc -- setup.sh does the bind under the
        // setup profile; the strict profile forbids Android's init from binding over /sys/devices).
        // psiFix needs no file: setup.sh binds the instance's own cgroup memory.pressure directly.
        await cpuFix.ensure({ containerId: cid, name, cpusetCpus: resources.cpusetCpus }, { skipRc: true });
        // Walled logd fix: the sandbox cap allow-list has no CAP_SYSLOG, which logd.rc requests, so
        // init cannot start logd -> no logcat. Drop SYSLOG from logd.rc (no new cap granted, kmsg
        // info-leak protection intact). Unprivileged-only -- the privileged path keeps all caps.
        await logdFix.patch(cid);
      } catch (e) {
        await runtime.remove(cid, { force: true }).catch(() => {});
        if (removeVolumeOnFail) await runtime.removeVolume(volumeName).catch(() => {});
        throw e;
      }
      await runtime.start(cid);
      return cid;
    },
  );
  return { containerId, injectIds };
  } catch (e) {
    // GHSA-89hw housekeeping: the payload dir was assembled before the container; if anything after
    // that fails (the container is torn down above), drop the now-orphaned per-instance payload dir
    // instead of leaking it under backend/data/payloads. No-op if it was never created.
    unprivilegedLifecycle.cleanupPayload(sandboxId);
    throw e;
  }
}

// #70 -- start AND restart for an unprivileged instance: a full RE-CREATE. Its DeviceCgroupRules
// (the reserved loop minors) are frozen at create, so a plain docker start/restart would keep a
// stale range another instance may have grabbed while this one was stopped -- so every (re)start
// removes the old container and makes a new one with a fresh reservation, through the boot queue.
// The cgroup slice is keyed off the stable sandboxId, so it survives; the /data volume (the actual
// Android state) is never touched. Mirrors the unprivileged CREATE path, not the privileged start
// (no cpuFix/psiFix/installRcTrigger -- setup.sh owns the meminfo bind; those are a later step).
async function recreateUnprivilegedRuntime(instance) {
  // A 'default' instance born privileged (or any legacy record) may have no usable sandboxId when
  // the global flip first sends it into the sandbox -- mint one now and persist it before anything
  // keys the cgroup slice off it.
  if (!instance.sandboxId) {
    instance.sandboxId = unprivilegedLifecycle.newSandboxId();
    store.upsert({ ...instance });
  }
  await revalidateModulesIfImageKnown(instance);
  const catalogImg = catalog.find((i) => i.id === instance.imageId);
  if (!catalogImg) {
    throw httpError(`Image "${instance.imageId}" of this instance was not found in the catalog -- it cannot be restarted.`, 409);
  }
  const img = instance.gpuMode && instance.gpuMode !== catalogImg.gpuMode
    ? { ...catalogImg, gpuMode: instance.gpuMode }
    : catalogImg;
  const requiredModuleIds = requiredModuleIdsFor(instance);
  const bindHosts = instance.bindHosts || instanceParams.DEFAULT_BIND_HOSTS;
  const { adbPort, display } = instance;

  // Tear the old container down BEFORE reserving a fresh loop range -- same order as the display
  // recreate route. containerId may already be null (a previous recreate that failed after remove).
  if (instance.containerId) {
    await releaseWifiFixes(instance);
    meminfoFix.release(instance.id);
    await releaseKnockGuards(instance);
    moduleScheduler.stop(instance.id);
    await runtime.remove(instance.containerId, { force: true }).catch(() => {});
    instance.containerId = null;
    store.upsert({ ...instance });
  }

  // The stored binder slot may have been taken by another container while this one was stopped --
  // move to a free one on the way back up (same as the display recreate route).
  await binder.loadHostNodes(); // #71 piece 4: host legacy-binder snapshot (helper; no-op on binderfs)
  const holders = await binder.slotHolders(runtime.docker).catch(() => new Map());
  if ((holders.get(instance.binderSlot) || []).length > 0) {
    const newSlot = binder.nextFreeSlot({ inUse: [...holders.keys()] });
    console.warn(`[instances] "${instance.name}": binder slot ${instance.binderSlot} is taken -- moving to slot ${newSlot}`);
    instance.binderSlot = newSlot;
    store.upsert({ ...instance });
  }

  const binds = [
    ...(await binder.binderBinds(instance.binderSlot)),
    `${instance.volumeName}:/data`,
    ...(await meminfoFix.prepareBinds(instance.volumeName, instance.memoryMb)),
  ];
  const cmd = [
    `androidboot.redroid_width=${display.width}`,
    `androidboot.redroid_height=${display.height}`,
    `androidboot.redroid_dpi=${display.dpi}`,
    `androidboot.redroid_fps=${display.fps}`,
    `androidboot.redroid_gpu_mode=${img.gpuMode}`,
    'androidboot.use_redroid_c2=1',
    // #85: preserve the instance's lmkd cooldown across a recreate (boot-only prop).
    `ro.lmk.kill_timeout_ms=${instance.killTimeoutMs ?? instanceParams.DEFAULT_KILL_TIMEOUT_MS}`,
  ];
  const createReq = await moduleRunner.prepareCreate(requiredModuleIds);
  binds.push(...createReq.binds);
  cmd.push(...createReq.cmd);

  const { containerId, injectIds } = await bootUnprivileged({
    name: instance.name,
    sandboxId: instance.sandboxId,
    volumeName: instance.volumeName,
    img,
    display,
    resources: { memoryMb: instance.memoryMb, swapMb: instance.swapMb || 0, cpusetCpus: instance.cpusetCpus, cpus: instance.cpus },
    cmd,
    binds,
    adbPort,
    bindHosts,
    requiredModuleIds,
    removeVolumeOnFail: false,
  });

  const updated = store.upsert({
    ...instance,
    containerId,
    unprivilegedActive: true, // this container is now a sandbox (it may not have been before)
    requiredModuleIds,
    gpuMode: img.gpuMode,
    needsHwsimWifi: !!img.needsHwsimWifi || requiredModuleIds.includes('wifi-interno'),
    hasGapps: !!img.hasGapps || requiredModuleIds.includes('gapps'),
    hwencAndroid: hwencAndroidRecord(requiredModuleIds, img.androidVersion),
  });
  scheduleWifiFixes(updated);
  meminfoFix.scheduleRefresh(updated);
  moduleRunner.scheduleRuntimeFixups(injectIds, containerId, { androidVersion: img.androidVersion });
  moduleScheduler.start(updated.id, containerId, requiredModuleIds);
  if (updated.hasGapps) androidIdentity.scheduleFetch(updated.id);
  await applyKnockGuards(updated);
  return updated;
}

// #70 rollout cross-over (the rollback direction) -- the instance's live container is a sandbox but
// its resolved target is now privileged (the global rolled back, or a pin changed to 'privileged').
// A plain docker start would just re-run the sandbox, so the sandbox container is torn down and a
// plain PRIVILEGED container is created in its place, mirroring POST /'s privileged create
// (create -> integrate in the /vendor-writable window -> meminfo .rc -> start). The /data volume
// (Android state) is untouched; the parent cgroup slice the sandbox used simply goes unused. The
// forward direction (privileged -> sandbox) is recreateUnprivilegedRuntime, which already re-creates.
async function recreatePrivilegedRuntime(instance) {
  await revalidateModulesIfImageKnown(instance);
  const catalogImg = catalog.find((i) => i.id === instance.imageId);
  if (!catalogImg) {
    throw httpError(`Image "${instance.imageId}" of this instance was not found in the catalog -- it cannot be restarted.`, 409);
  }
  const img = instance.gpuMode && instance.gpuMode !== catalogImg.gpuMode
    ? { ...catalogImg, gpuMode: instance.gpuMode }
    : catalogImg;
  const requiredModuleIds = requiredModuleIdsFor(instance);
  const bindHosts = instance.bindHosts || instanceParams.DEFAULT_BIND_HOSTS;
  const { adbPort, display } = instance;
  const resources = { memoryMb: instance.memoryMb, swapMb: instance.swapMb || 0, cpusetCpus: instance.cpusetCpus, cpus: instance.cpus };

  await moduleRunner.ensureHostInfraReady(requiredModuleIds);

  // Tear the sandbox container down first (same order as the unprivileged recreate).
  if (instance.containerId) {
    await releaseWifiFixes(instance);
    meminfoFix.release(instance.id);
    await releaseKnockGuards(instance);
    moduleScheduler.stop(instance.id);
    await runtime.remove(instance.containerId, { force: true }).catch(() => {});
    instance.containerId = null;
    store.upsert({ ...instance });
  }

  // The stored binder slot may have been taken while this one was stopped -- move to a free one.
  await binder.loadHostNodes(); // #71 piece 4: host legacy-binder snapshot (helper; no-op on binderfs)
  const holders = await binder.slotHolders(runtime.docker).catch(() => new Map());
  if ((holders.get(instance.binderSlot) || []).length > 0) {
    const newSlot = binder.nextFreeSlot({ inUse: [...holders.keys()] });
    console.warn(`[instances] "${instance.name}": binder slot ${instance.binderSlot} is taken -- moving to slot ${newSlot}`);
    instance.binderSlot = newSlot;
    store.upsert({ ...instance });
  }

  const binds = [
    ...(await binder.binderBinds(instance.binderSlot)),
    `${instance.volumeName}:/data`,
    ...(await meminfoFix.prepareBinds(instance.volumeName, instance.memoryMb)),
  ];
  const cmd = [
    `androidboot.redroid_width=${display.width}`,
    `androidboot.redroid_height=${display.height}`,
    `androidboot.redroid_dpi=${display.dpi}`,
    `androidboot.redroid_fps=${display.fps}`,
    `androidboot.redroid_gpu_mode=${img.gpuMode}`,
    'androidboot.use_redroid_c2=1',
    // #85: preserve the instance's lmkd cooldown across a recreate (boot-only prop).
    `ro.lmk.kill_timeout_ms=${instance.killTimeoutMs ?? instanceParams.DEFAULT_KILL_TIMEOUT_MS}`,
  ];
  const createReq = await moduleRunner.prepareCreate(requiredModuleIds);
  binds.push(...createReq.binds);
  cmd.push(...createReq.cmd);

  const containerId = await runtime.create({
    name: `redroid-${instance.name}`,
    image: img.dockerImage,
    cmd,
    binds,
    adbPort,
    bindHosts,
    ...resources,
  });
  // #1.6.9: container attached to the isolated network -- (re)assert the forge->instance firewall.
  require('../lib/instanceIsolationClient').ensure().catch(() => {});
  try {
    await moduleRunner.integrate(requiredModuleIds, containerId, {
      display: { width: display.width, height: display.height },
      androidVersion: img.androidVersion,
    });
    await meminfoFix.installRcTrigger(containerId, resources.memoryMb);
  } catch (e) {
    await runtime.remove(containerId, { force: true }).catch(() => {});
    throw e; // never drop the /data volume on a recreate -- the instance keeps its Android state
  }
  await cpuFix.ensure({ ...instance, containerId });
  await psiFix.ensure({ ...instance, containerId });
  await grallocFix.ensure({ ...instance, containerId }, requiredModuleIds);
  await runtime.start(containerId);

  const updated = store.upsert({
    ...instance,
    containerId,
    unprivilegedActive: false, // this container is now the plain privileged one
    requiredModuleIds,
    gpuMode: img.gpuMode,
    needsHwsimWifi: !!img.needsHwsimWifi || requiredModuleIds.includes('wifi-interno'),
    hasGapps: !!img.hasGapps || requiredModuleIds.includes('gapps'),
    hwencAndroid: hwencAndroidRecord(requiredModuleIds, img.androidVersion),
  });
  const reconciled = await reconcileDeviceProfile(updated);
  scheduleWifiFixes(reconciled);
  meminfoFix.scheduleRefresh(reconciled);
  moduleRunner.scheduleRuntimeFixups(requiredModuleIds, containerId, { androidVersion: img.androidVersion });
  moduleScheduler.start(reconciled.id, containerId, requiredModuleIds);
  if (reconciled.hasGapps) androidIdentity.scheduleFetch(reconciled.id);
  await applyKnockGuards(reconciled);
  return reconciled;
}

// There is no prior convention of an "on-demand stage 6" (see ARCHITECTURE.md)
// triggered by the user against a particular instance -- this route is the first.
// Unlike scheduleWifiFixes (fire-and-forget after the start), this answers only
// when the spoof + restart have finished, so the frontend knows right away whether
// it worked.
router.post('/:id/device-profile', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const { profile } = req.body || {};
    if (profile !== undefined && typeof profile !== 'string') {
      throw httpError('"profile" must be a string (a profile name) or be omitted to revert to the default.', 400);
    }
    if (profile !== undefined && profile !== deviceProfile.DEFAULT_PROFILE && !deviceProfile.DEVICE_PROFILES[profile]) {
      throw httpError(`Unknown device profile: "${profile}".`, 400);
    }

    // Unlike revalidateModulesIfImageKnown (there start/restart never depended on the
    // catalog, so skipping the revalidation is benign), here the image is a real
    // prerequisite: without its androidVersion the profile's fingerprint cannot be
    // built.
    const img = catalog.find((i) => i.id === instance.imageId);
    if (!img) {
      throw httpError(
        `Image "${instance.imageId}" of this instance was not found in the catalog -- androidVersion cannot be determined to build the profile.`,
        409,
      );
    }
    assertStandaloneModuleReady('device-profile', img);
    const normalized = (profile === undefined || profile === deviceProfile.DEFAULT_PROFILE) ? null : profile;

    // Stopped: nothing to exec against (no running process to reach), and nothing running to
    // disrupt either -- just record what the user wants. reconcileDeviceProfile (see above)
    // applies it on the next start/restart, before the instance is ever reachable again, so
    // the change is never silently lost. Running: apply it right now -- a deliberate, visible
    // action (it restarts the instance) the user chose while something may already be using
    // it, same distinction jg-dashboard's own edit flow makes (editing while stopped only
    // stores it there too; editing while running restarts on the spot).
    const info = await runtime.inspect(instance.containerId).catch(() => null);
    const updated = info && info.State.Status === 'running'
      ? await applyAndRestartDeviceProfile(instance, img, normalized)
      : store.upsert({ ...instance, deviceProfile: normalized });

    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// Renaming is a plain metadata update, not a disguised recreate -- the container's own --name
// (cosmetic, nothing in this codebase looks containers up by name) moves with it, but nothing
// else does: volumeName (already stored on the instance rather than re-derived from name) and
// the container id/data never change, running or stopped. meminfoFix is deliberately NOT
// touched here any more (it used to try to rename its bind-mounted file alongside the
// container's name, which seemed safe -- a bind mount follows the inode, not the path -- but
// broke for real on the instance's next stop/restart: Docker re-resolves HostConfig.Binds'
// frozen path string from scratch on every (re)start, found the old name gone, and silently
// created a directory there instead of a file, which then fails to (re)mount at all. Fixed at
// the root instead: meminfoFix now keys its files by volumeName, which a rename never touches,
// so there is nothing left to keep in sync here.
router.put('/:id/name', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const { name } = req.body || {};
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,39}$/.test(name)) {
      throw httpError('"name" must be lowercase letters, digits and hyphens (1-40 characters, not starting with a hyphen)', 400);
    }
    if (name === instance.name) {
      res.json(await withRuntimeStatus(instance, req.user));
      return;
    }
    if (store.readAll().some((i) => i.id !== instance.id && i.name === name)) {
      throw httpError(`An instance named "${name}" already exists`, 409);
    }
    if (instance.containerId) {
      try {
        await runtime.rename(instance.containerId, `redroid-${name}`);
      } catch (e) {
        throw httpError(`Could not rename the underlying container: ${e.message}`, 502);
      }
    }
    const updated = store.upsert({ ...instance, name });
    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// #70: change an instance's sandbox mode after creation. ADMIN-ONLY on purpose -- the soft policy
// is that a non-admin may RUN a privileged instance handed to them, but only an admin decides the
// privileged-ness; letting an operator re-pin their own instance to 'privileged' would be exactly
// the self-escalation the model avoids. The change only persists the tri-state; the actual
// container flip happens on the next (re)start through the cross-over (recreate{Un,}privileged
// Runtime), so a running instance whose resolved target now differs from its live container is
// reported with restartNeededToApply.
router.put('/:id/sandbox-mode', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    if (!req.user || req.user.role !== 'admin') {
      throw httpError("Only an admin can change an instance's sandbox mode.", 403);
    }
    if (req.body.unprivileged === undefined) throw httpError('"unprivileged" (the sandbox mode) is required.', 400);
    const unprivilegedMode = unprivilegedLifecycle.parseMode(req.body.unprivileged); // throws 400 on a bad value
    const updated = store.upsert({ ...instance, unprivilegedMode });
    const restartNeededToApply = unprivilegedLifecycle.isUnprivileged(updated) !== unprivilegedLifecycle.isActiveUnprivileged(updated);
    const payload = await withRuntimeStatus(updated, req.user);
    res.json({ ...payload, restartNeededToApply });
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/:id/android-id', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
    const androidId = await androidIdentity.get(instance.id);
    res.json({ androidId, androidIdRegisteredAt: store.get(instance.id)?.androidIdRegisteredAt || null });
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/:id/android-id/registered', (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
  } catch (e) {
    return sendError(res, e);
  }
  const updated = androidIdentity.markRegistered(req.params.id);
  if (!updated) return res.status(404).json({ error: 'Instancia no encontrada' });
  res.json({ androidId: updated.androidId, androidIdRegisteredAt: updated.androidIdRegisteredAt });
});

// #34: the instance's scrcpy profile for the 📲 local launcher (lib/scrcpyProfile.js).
router.put('/:id/scrcpy-profile', (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const profile = scrcpyProfile.normalize(req.body);
    store.upsert({ ...store.get(instance.id), scrcpyProfile: profile });
    res.json(profile);
  } catch (e) {
    sendError(res, e);
  }
});

// #81: the per-instance health-watchdog escalation level (alert | semi | full). Just a stored
// field the health watch reads; no docker action. 'alert' (the default) means detect + alert only.
// Setting it to the global default removes the per-instance override so the instance follows the
// forge-wide default again.
router.put('/:id/watchdog-level', (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const level = instanceHealthWatch.normalizeLevel(req.body && req.body.level);
    const globalDefault = settings.get().watchdogLevel || instanceHealthWatch.DEFAULT_LEVEL;
    const next = { ...store.get(instance.id) };
    if (level === globalDefault) delete next.watchdogLevel; // follow the global default
    else next.watchdogLevel = level;
    store.upsert(next);
    res.json({ level, following: level === globalDefault });
  } catch (e) {
    sendError(res, e);
  }
});

// Live update of CPU/RAM limits -- unlike width/height/dpi/fps (baked into the kernel cmdline
// at create time, a real recreate), Docker's own Update API supports changing Memory/CpusetCpus
// on a container that already exists. Only the fields given are touched: {} changes nothing
// (not a way to "clear" a limit once set -- not asked for, not built).
//
// meminfoFix needs no wiring here: if a memory cap already existed, its refresh tick re-reads
// `instance.memoryMb` fresh from the store on every run (see meminfoFix.refresh), so a new value
// here takes effect on the tick right after this handler's store.upsert(). The one gap this
// does NOT cover: an instance created with NO cap at all has no /proc/meminfo bind-mount to
// begin with (Docker cannot attach a new mount to a running container) -- setting a cap here for
// the first time only gets the fix from the next recreate/display change onward.
router.post('/:id/resources', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const resources = instanceParams.parseResources(req.body);
    // Quota is checked against the instance's OWN `createdId`, not the actor making this
    // request -- they can differ once ownership/attribution has been transferred (see PUT
    // /:id/owners and /:id/created-by below), and the quota always follows createdId.
    quotas.assertWithinQuota({
      actorRole: req.user.role,
      createdId: instance.createdId,
      instances: store.readAll(),
      excludeInstanceId: instance.id,
      thisVcpus: instanceParams.countCpus(resources.cpusetCpus !== undefined ? resources.cpusetCpus : instance.cpusetCpus),
      thisMemoryMb: (resources.memoryMb !== undefined ? resources.memoryMb : instance.memoryMb) || 0,
      operatorIdSet: quotas.operatorIds(),
      pool: settings.get(),
    });
    const memoryMb = resources.memoryMb !== undefined ? resources.memoryMb : instance.memoryMb;
    const swapMb = resources.swapMb !== undefined ? resources.swapMb : (instance.swapMb || 0);
    instanceParams.assertSwapHasLimit(memoryMb, swapMb);
    // Memory and swap always go to Docker together (MemorySwap = memory + swap, #39).
    const dockerUpdate = { cpusetCpus: resources.cpusetCpus };
    if (resources.memoryMb !== undefined || resources.swapMb !== undefined) Object.assign(dockerUpdate, { memoryMb, swapMb });
    // #81: the CPU quota, applied live by the Update API (NanoCpus) just like cpuset/memory.
    if (resources.cpus !== undefined) dockerUpdate.cpus = resources.cpus;
    await runtime.updateResources(instance.containerId, dockerUpdate);
    let restartSuggestedAt = instance.restartSuggestedAt || null;
    if (resources.cpusetCpus !== undefined) {
      let removed = [];
      try { removed = cpuFix.removedCpus(instance.cpusetCpus, resources.cpusetCpus); } catch { removed = []; }
      if (removed.length > 0) restartSuggestedAt = new Date().toISOString();
    }
    const updated = store.upsert({
      ...instance,
      restartSuggestedAt,
      memoryMb,
      swapMb,
      cpusetCpus: resources.cpusetCpus !== undefined ? resources.cpusetCpus : instance.cpusetCpus,
      cpus: resources.cpus !== undefined ? resources.cpus : instance.cpus,
    });
    const withStatus = await withRuntimeStatus(updated, req.user);
    // 1.0.0-rc.5: the CPU count Android sees follows a live cpuset change right away (cpuFix.applyLive).
    // `androidCpus: 'next-start'` on a running instance tells the UI to offer a restart instead.
    if (resources.cpusetCpus !== undefined && withStatus.status === 'running') {
      withStatus.androidCpus = await cpuFix.applyLive(updated);
    }
    res.json(withStatus);
  } catch (e) {
    sendError(res, e);
  }
});

// `ownerId` (docs/ROADMAP.md Phase 7, 25/10/2026) is now a list, not a single id -- who can
// SEE/USE this instance, e.g. a household's shared TV instance owned by more than one person at
// once. Full replace, not add/remove (same "PUT the whole thing" shape as roleAssignments'
// setRole) -- the caller already has the current list from GET /api/instances if it wants to
// edit it incrementally. Always at least one id: this is the only thing a non-admin could use to
// lock themselves (and everyone else) out of an instance entirely, so it is rejected outright
// rather than silently keeping the old list.
router.put('/:id/owners', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'transfer-ownership', instance);
    const { ownerIds } = req.body || {};
    if (!Array.isArray(ownerIds) || ownerIds.length === 0 || ownerIds.some((id) => typeof id !== 'string' || !id)) {
      throw httpError('"ownerIds" must be a non-empty array of ids', 400);
    }
    const deduped = [...new Set(ownerIds)];
    const updated = store.upsert({ ...instance, ownerId: deduped });
    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// `createdId` says who the quota (src/lib/quotas.js) counts this instance against -- a
// deliberately different question from `ownerId` (who can see/use it). An operator can only
// "atribuirse" it to THEMSELVES, and only on an instance they already have access to
// (`transfer-ownership` is ownership-scoped, same as `configure`) -- they can never reassign an
// instance's quota attribution to a third party, which would let one operator dump their own
// usage onto someone else's quota without that person's own action. Admin has no such
// restriction (already bypasses quotas entirely, so handing an instance's attribution to any
// operator is just bookkeeping, not a way to dodge anything) -- including the "rescue" case of
// attributing it to themselves, which exempts it from every quota from then on.
router.put('/:id/created-by', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'transfer-ownership', instance);
    const { createdId } = req.body || {};
    if (typeof createdId !== 'string' || !createdId) {
      throw httpError('"createdId" is required', 400);
    }
    if (req.user.role !== 'admin' && createdId !== req.user.id) {
      throw httpError('Only an admin can attribute this instance\'s quota to someone other than themselves', 403);
    }
    const updated = store.upsert({ ...instance, createdId });
    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// width/height/dpi/fps/gpuMode are baked into the container's kernel command line at create
// time (androidboot.redroid_*) -- unlike resources (Docker's own Update API) or device-profile
// (exec + restart on the existing container), none of them has a live-update path. Changing
// any of them means a real recreate: stop (tolerant if already stopped, inside remove) + remove
// the CONTAINER ONLY (never the named volume -- dockerRuntime.remove's `v:true` only ever
// touches anonymous volumes, see its own comment) + create a fresh one with the new cmdline,
// reusing the same adbPort/binderSlot/volume/resources -- then start it again if it was
// already running, so the instance ends up in the state it was already in, just booted with
// the new values. `instance.id` is kept exactly as it was (it is NOT re-set to the new
// containerId): this codebase already threads id/containerId as two separate values
// everywhere (moduleScheduler.start(id, containerId, ...), scheduleWifiFixes(instance), ...),
// they just happen to start out equal at creation -- keeping `id` stable is what lets the
// instance's URL/identity survive a recreate at all.
router.post('/:id/display', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const display = instanceParams.parseDisplay(req.body, instance.display);
    const gpuModeChoice = instanceParams.parseGpuMode(req.body);
    const bindHosts = instanceParams.parseBindHosts(req.body, instance.bindHosts || instanceParams.DEFAULT_BIND_HOSTS);
    // GHSA-89hw L-06: same gate as create -- cannot move an instance onto a network interface while
    // auth is off or no account exists.
    instanceParams.assertNetworkExposureAllowed(bindHosts, { authMode: auth.AUTH_MODE, userCount: userStore.listUsers().length });
    // Same family as gpuMode above: a boot-time choice (Docker's PortBindings are immutable
    // once a container exists), so changing it always means this same recreate, never a live
    // update. Omitted = keep the current port, same convention as display's own `fallback`.
    // Checked against the live host BEFORE anything is removed -- `excludeInstanceId` so this
    // instance's OWN current binding (still up at this point) is never flagged as a conflict
    // with itself when the port was not actually changed.
    const adbPort = instanceParams.parseAdbPort(req.body, instance.adbPort);
    // #85: lmkd kill_timeout_ms is boot-only (ro.*), so it belongs to this same recreate panel,
    // not the live-resources one. Omitted = keep the instance's current value.
    const killTimeoutMs = instanceParams.parseKillTimeoutMs(req.body, instance.killTimeoutMs);
    if (adbPort !== instance.adbPort) {
      const portStatus = await portAllocator.portStatus(adbPort, { excludeInstanceId: instance.id });
      if (!portStatus.free) {
        throw httpError(
          `ADB port ${adbPort} is already in use (${portStatus.usedBy === 'host' ? 'by something else on the host' : `by instance "${portStatus.usedBy.slice('instance:'.length)}"`})`,
          409,
        );
      }
    }
    const catalogImg = catalog.find((i) => i.id === instance.imageId);
    if (!catalogImg) {
      throw httpError(`Image "${instance.imageId}" of this instance was not found in the catalog -- it cannot be recreated.`, 409);
    }
    const effectiveGpuMode = gpuModeChoice.gpuMode || instance.gpuMode || catalogImg.gpuMode;
    if (effectiveGpuMode === 'host') assertStandaloneModuleReady('gpu-mode', catalogImg);
    const img = effectiveGpuMode === catalogImg.gpuMode ? catalogImg : { ...catalogImg, gpuMode: effectiveGpuMode };

    // Every module's compatibility is re-checked against what the instance will boot with
    // next (hwenc/hwdec/redroid-gralloc-fix among them) -- same gate as creation, not skipped
    // just because the instance already exists. `req.body.modules`, if given, REPLACES the
    // optional list (same semantics as POST / at creation) -- this is what lets the codec
    // chip toggle hwenc/hwdec through this same route. Omitted (the display-only panel never
    // sends it): the optional modules already chosen stay exactly those.
    const extras = req.body.modules !== undefined
      ? req.body.modules
      : (instance.requiredModuleIds
        ? instance.requiredModuleIds.filter((id) => moduleGate.OPTIONAL_PER_INSTANCE.includes(id))
        : undefined);
    await assertModulesReady(img, extras);
    const requiredModuleIds = moduleGate.requiredModuleIds(img, extras);

    const info = instance.containerId ? await runtime.inspect(instance.containerId).catch(() => null) : null;
    const wasRunning = info?.State?.Status === 'running';

    // #70: an unprivileged instance must NOT be rebuilt by the plain privileged recreate below --
    // that would silently drop its sandbox (Privileged container, no CapDrop). Persist the new
    // config and hand off: if it was running, recreateUnprivilegedRuntime tears the old sandbox
    // down and builds a fresh one (loops + slice limits) from these values; if it was stopped, the
    // container is NOT touched at all -- every unprivileged (re)start recreates from scratch anyway
    // (fresh loop reservation), so the next /start will build the sandbox with exactly these values.
    if (unprivilegedLifecycle.isUnprivileged(instance)) {
      const staged = store.upsert({
        ...instance,
        display,
        adbPort,
        bindHosts,
        killTimeoutMs,
        gpuMode: img.gpuMode,
        requiredModuleIds,
        needsHwsimWifi: !!img.needsHwsimWifi || requiredModuleIds.includes('wifi-interno'),
        hasGapps: !!img.hasGapps || requiredModuleIds.includes('gapps'),
        hwencAndroid: hwencAndroidRecord(requiredModuleIds, img.androidVersion),
        deviceProfileApplied: null,
        watchdogPaused: moduleScheduler.defaultPauseForNewModules(instance.watchdogPaused, requiredModuleIds),
      });
      const result = (wasRunning && !staged.locked)
        ? await recreateUnprivilegedRuntime(staged)
        : staged;
      res.json(await withRuntimeStatus(result, req.user));
      return;
    }

    // `containerId` can already be null here -- a PREVIOUS call to this route may have
    // removed the old container and then failed before create() finished (found for real:
    // two modules sharing the same bind, see moduleRunner.prepareCreate's dedup). Nothing to
    // remove in that case; runtime.remove() itself has no "already gone" tolerance like
    // start()/stop() do, it would throw "No such container: null".
    if (instance.containerId) {
      await releaseWifiFixes(instance);
      meminfoFix.release(instance.id);
      // Guard rules (docs/ROADMAP.md Phase 9) are keyed by the OLD container's bridge IP --
      // Docker's allocator can hand that exact address to a later, unrelated container, so
      // this has to run before remove() below, not be skipped just because the instance keeps
      // the same knockRequiredHosts setting across the recreate.
      await releaseKnockGuards(instance);
      // 21/11/2026 (found on prod right after updating to 1.0.0-beta.1): the watchdog timers
      // captured THIS container's id, and moduleScheduler.start() at the end of this route
      // skips a module that is "already scheduled" -- so after a recreate the cifi watchdog
      // kept ticking against the deleted container ("No such container") and never reopened
      // the game. Cleared here, like the delete and restart routes already do; start() below
      // schedules it again against the new container.
      moduleScheduler.stop(instance.id);
      await runtime.remove(instance.containerId, { force: true });
      // Persisted right away, before create() is even attempted: if create() itself fails
      // below (a real possibility -- missing image, no free binder slot, ...), the stored
      // record still correctly says "no container" rather than pointing at the one just
      // deleted. The volume (the actual data) was never touched either way.
      instance.containerId = null;
      store.upsert({ ...instance });
    }

    // The stored slot is taken by another container of the host (another forge created an instance on
    // it while this one was stopped): this recreate is the chance to move to a free one.
    await binder.loadHostNodes(); // #71 piece 4: host legacy-binder snapshot (helper; no-op on binderfs)
    const holders = await binder.slotHolders(runtime.docker).catch(() => new Map());
    if ((holders.get(instance.binderSlot) || []).length > 0) {
      const newSlot = binder.nextFreeSlot({ inUse: [...holders.keys()] });
      console.warn(`[instances] "${instance.name}": binder slot ${instance.binderSlot} is taken by "${holders.get(instance.binderSlot).map((h) => h.name).join('", "')}" -- moving to slot ${newSlot}`);
      instance.binderSlot = newSlot;
      store.upsert({ ...instance });
    }
    const binds = [
      ...(await binder.binderBinds(instance.binderSlot)),
      `${instance.volumeName}:/data`,
      ...(await meminfoFix.prepareBinds(instance.volumeName, instance.memoryMb)),
    ];
    const cmd = [
      `androidboot.redroid_width=${display.width}`,
      `androidboot.redroid_height=${display.height}`,
      `androidboot.redroid_dpi=${display.dpi}`,
      `androidboot.redroid_fps=${display.fps}`,
      `androidboot.redroid_gpu_mode=${img.gpuMode}`,
      // See the sibling cmd array above (the fresh-create path) for why this is here.
      'androidboot.use_redroid_c2=1',
      // #85: the newly-chosen (or kept) lmkd cooldown for this recreate.
      `ro.lmk.kill_timeout_ms=${killTimeoutMs}`,
    ];
    const createReq = await moduleRunner.prepareCreate(requiredModuleIds);
    binds.push(...createReq.binds);
    cmd.push(...createReq.cmd);

    const containerId = await runtime.create({
      name: `redroid-${instance.name}`,
      image: img.dockerImage,
      cmd,
      binds,
      adbPort,
      bindHosts,
      memoryMb: instance.memoryMb,
      swapMb: instance.swapMb || 0,
      cpusetCpus: instance.cpusetCpus,
      cpus: instance.cpus,
    });
    // #1.6.9: container attached to the isolated network -- (re)assert the forge->instance firewall.
    require('../lib/instanceIsolationClient').ensure().catch(() => {});

    try {
      await moduleRunner.integrate(requiredModuleIds, containerId, {
        display: { width: display.width, height: display.height },
        androidVersion: img.androidVersion,
      });
      // Recreate means a brand new container -- the .rc installed in the old one is gone with
      // it, needs reinstalling here same as the create route.
      await meminfoFix.installRcTrigger(containerId, instance.memoryMb);
    } catch (e) {
      await runtime.remove(containerId, { force: true }).catch(() => {});
      throw e;
    }

    // build.prop lives in the container's OWN filesystem layer, not in the persistent /data
    // volume -- any previously-applied device profile spoof is gone with the old container.
    // deviceProfileApplied reset to null so reconcileDeviceProfile (see /start) knows to
    // re-apply the still-desired `deviceProfile` on the next boot, exactly like a change made
    // while the instance was stopped already does.
    let updated = store.upsert({
      ...instance,
      containerId,
      display,
      adbPort,
      bindHosts,
      killTimeoutMs,
      gpuMode: img.gpuMode,
      requiredModuleIds,
      needsHwsimWifi: !!img.needsHwsimWifi || requiredModuleIds.includes('wifi-interno'),
      // Same "declared by the image OR requested as a module" pattern as needsHwsimWifi right
      // above -- missing here until 30/10/2026 (found for real: gapps added to an existing
      // instance through this same route's `modules` param left hasGapps stuck at its
      // original, stale value, which hid the Android ID registration flow in the frontend and
      // skipped the gapps-aware backup/restore logic in backup.js/instanceSupport.js, both of
      // which read instance.hasGapps rather than re-deriving it from requiredModuleIds).
      hasGapps: !!img.hasGapps || requiredModuleIds.includes('gapps'),
      // #66: a recreate injects the Android side of hwenc/hwdec again, from today's artifacts.
      hwencAndroid: hwencAndroidRecord(requiredModuleIds, img.androidVersion),
      deviceProfileApplied: null,
      // Same default-paused seeding as creation -- only applies to a watchdog module this
      // instance never had before (e.g. cifi added just now through `modules`); one it already
      // had keeps whatever pause state it already had.
      watchdogPaused: moduleScheduler.defaultPauseForNewModules(instance.watchdogPaused, requiredModuleIds),
    });

    // A locked instance is always stopped (locking stops it), but never start one here either.
    if (wasRunning && !updated.locked) {
      await moduleRunner.ensureHostInfraReady(requiredModuleIds);
      await cpuFix.ensure(updated);
      await psiFix.ensure(updated);
      await runtime.start(containerId);
      updated = await reconcileDeviceProfile(updated);
      scheduleWifiFixes(updated);
      meminfoFix.scheduleRefresh(updated);
      moduleRunner.scheduleRuntimeFixups(requiredModuleIds, containerId, { androidVersion: img.androidVersion });
      moduleScheduler.start(updated.id, containerId, requiredModuleIds);
      // Same gate as the create route -- but there it is the ONLY place that ever calls this,
      // so an instance that gained gapps HERE instead (module added after creation, through
      // this same route's `modules` param) would otherwise never get its Android ID fetched at
      // all. scheduleFetch is idempotent (no-ops once instance.androidId is already set), so
      // this is harmless to call again for an instance that already had gapps before.
      if (updated.hasGapps) androidIdentity.scheduleFetch(updated.id);
      // The NEW container almost certainly got a different bridge IP than the one just
      // removed above -- re-apply against whatever it actually is now, same reasoning as
      // scheduleWifiFixes right above it.
      await applyKnockGuards(updated);
    }

    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// Which of this instance's own bound interfaces require a port-knock before the ADB port
// answers at all (docs/ROADMAP.md Phase 9) -- deliberately separate from /:id/display: this
// never needs a container recreate. Unlike the original (INPUT-based) design, the iptables rules
// this installs are keyed by the container's OWN bridge IP (see fwknop.js's header comment on
// why), which only exists while it is actually running -- if it is not, this just persists the
// new list and leaves the firewall alone; /:id/start's applyKnockGuards picks it up from there.
router.put('/:id/knock-hosts', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const bindHosts = instance.bindHosts || instanceParams.DEFAULT_BIND_HOSTS;
    const knockRequiredHosts = instanceParams.parseKnockRequiredHosts(
      req.body, bindHosts, instance.knockRequiredHosts || [],
    );
    const before = new Set(instance.knockRequiredHosts || []);
    const after = new Set(knockRequiredHosts);
    const containerIp = await runtime.getBridgeIp(instance.containerId).catch(() => undefined);
    if (containerIp) {
      for (const host of after) if (!before.has(host)) await fwknop.ensureGuardRules(containerIp, host, instance.adbPort);
      for (const host of before) if (!after.has(host)) await fwknop.removeGuardRules(containerIp, host, instance.adbPort);
    }
    const updated = store.upsert({ ...instance, knockRequiredHosts });
    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// Current knock state for one guarded interface (closed, or open until when -- advisory only,
// see fwknop.js's own comment on its in-memory openState), plus the request's own source IP so
// the UI can pre-fill the "open access" control (ROADMAP Phase 9: the device browsing the UI
// and the device that will run scrcpy are very often behind the same home NAT/public IP even
// when they are not the same device). `req.ip` is the raw socket address -- a known future gap
// if this app ever sits behind a reverse proxy (documented in ROADMAP, not fixed here).
router.get('/:id/adb-access', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'start-stop', instance);
    const { hostIp } = req.query;
    if (!hostIp || !(instance.knockRequiredHosts || []).includes(hostIp)) {
      throw httpError(`This instance's interface ${JSON.stringify(hostIp)} does not require a knock`, 400);
    }
    res.json({ ...(await fwknop.getState(hostIp, instance.adbPort)), detectedSourceIp: req.ip });
  } catch (e) {
    sendError(res, e);
  }
});

// Opens access for one guarded interface by having the BACKEND itself send the SPA knock --
// never the connecting device (see fwknop.js's own header comment for why that is sound: this
// project's role+ownership check just above IS the "prior authenticated channel"). `minutes`
// defaults to 1 (the agreed window); anything longer comes back as a `warning`, never a 4xx --
// explicit decision (ROADMAP Phase 9: "a riesgo del administrador") -- but bounded (F-02), because
// a window is how long the port ANSWERS before a client connects, which is minutes, not hours.
const ADB_ACCESS_MAX_MINUTES = 60;
router.post('/:id/adb-access', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'start-stop', instance);
    const { hostIp, sourceIp } = req.body || {};
    if (!hostIp || !(instance.knockRequiredHosts || []).includes(hostIp)) {
      throw httpError(`This instance's interface ${JSON.stringify(hostIp)} does not require a knock`, 400);
    }
    const resolvedSourceIp = sourceIp || req.ip;
    if (typeof resolvedSourceIp !== 'string' || !instanceParams.IP_SHAPE_RE.test(resolvedSourceIp)) {
      throw httpError('"sourceIp" must be a valid IP address', 400);
    }
    const minutesRaw = req.body?.minutes;
    const minutes = minutesRaw === undefined || minutesRaw === null ? 1 : Number(minutesRaw);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      throw httpError('"minutes" must be a positive number', 400);
    }
    if (minutes > ADB_ACCESS_MAX_MINUTES) { // GHSA-89hw F-02: bound the exposure window
      throw httpError(`"minutes" must be at most ${ADB_ACCESS_MAX_MINUTES}`, 400);
    }
    const containerIp = await runtime.getBridgeIp(instance.containerId).catch(() => undefined);
    if (!containerIp) throw httpError("This instance is not running -- there is nothing to open access to", 409);
    const state = await fwknop.requestAccess({
      containerIp, hostIp, port: instance.adbPort, sourceIp: resolvedSourceIp, seconds: Math.round(minutes * 60),
    });
    const warning = minutes > 1
      ? "A longer window leaves the port answering for longer before anything connects -- it does not extend how long an already-open session's own connection lasts."
      : undefined;
    res.json({ ...state, warning });
  } catch (e) {
    sendError(res, e);
  }
});

// Known-combinations verdict for THIS instance's actual base image + modules (section 3
// of docs/KNOWN-COMBINATIONS.md), not the image's defaults -- an instance with extra
// optional modules can legitimately differ from what the image alone would resolve to.
router.get('/:id/soporte', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
    res.json(await instanceSupport.resolveForInstance(instance));
  } catch (e) {
    sendError(res, e);
  }
});

// Read-only: where this instance's /data actually lives on the host. Not configurable --
// it's a Docker-managed named volume, redroid-forge does not pick the path -- but someone
// used to choosing a folder themselves (e.g. coming from Windows) may still want to see it.
router.get('/:id/storage', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
    const info = instance.volumeName ? await runtime.inspectVolume(instance.volumeName) : null;
    res.json({
      volumeName: instance.volumeName || null,
      mountpoint: info ? info.Mountpoint : null,
    });
  } catch (e) {
    sendError(res, e);
  }
});

// Whole-/data tar.gz, through a throwaway container (see lib/backup.js) -- safe to run
// against a running instance (mounts the volume read-only). The list of existing backups
// is NOT instance-scoped (GET /api/backups): restoring onto a different instance than the
// one that made the backup is a supported use case, not a special case.
// 1.0.0-beta.8: background jobs (lib/backupJobs.js) -- both answer 202 with the job right away;
// GET /:id/backup-job follows it. Body: { stopFirst? }.
//
// A backup of a RUNNING instance copies /data while Android keeps writing to it: its SQLite
// databases (accounts, Play services, the apps' own) can be caught half written, and that only
// shows up when the backup is restored. stopFirst: true stops the instance, backs it up and starts
// it again (unless it is locked) -- the consistent option; without it the backup is taken live,
// as before, and the page warns about it.
router.post('/:id/backup', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'backup-restore', instance);
    const stopFirst = !!(req.body && req.body.stopFirst);
    if (stopFirst) permissions.assertCan(req.user, 'start-stop', instance);
    if (!instance.volumeName) throw httpError('This instance has no volume to back up.', 409);
    const info = await runtime.inspect(instance.containerId).catch(() => null);
    const wasRunning = info?.State?.Status === 'running';
    const createdBy = req.user?.id || null;
    const job = backupJobs.start(instance.id, 'backup', async (j) => {
      let restartError = null;
      let backupResult;
      try {
        if (stopFirst && wasRunning) {
          j.phase = 'stopping';
          await stopInstanceRuntime(instance);
        }
        j.phase = 'archiving';
        backupResult = await backup.createBackup(instance, settings.effectiveBackupDir(), {
          createdBy,
          onProgress: ({ bytesTotal, bytesDone }) => { j.bytesTotal = bytesTotal; j.bytesDone = bytesDone; },
        });
      } finally {
        if (stopFirst && wasRunning) {
          const fresh = store.get(instance.id) || instance;
          if (fresh.locked) {
            restartError = 'not started again: the instance is locked';
          } else {
            j.phase = 'starting';
            try { await startInstanceRuntime(fresh); } catch (e) { restartError = `could not start it again: ${e.message}`; }
          }
        }
      }
      const pruned = backup.pruneBackups(settings.effectiveBackupDir(), instance.id, settings.get().backupKeepPerInstance);
      return { file: backupResult.file, live: wasRunning && !stopFirst, pruned, restartError };
    });
    if (stopFirst && wasRunning) backupJobs.markBlocking(instance.id);
    res.status(202).json(job);
  } catch (e) {
    sendError(res, e);
  }
});

// Requires the instance to be stopped (see restoreBackup -- /data cannot be safely
// replaced under a running container). Body: { file, resetIdentity? }.
router.post('/:id/restore', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'backup-restore', instance);
    const { file, resetIdentity } = req.body || {};
    // 1.0.0-beta.8: owning the TARGET is not enough -- the backup has to be yours too.
    if (!permissions.canAccessBackup(req.user, backup.readMeta(settings.effectiveBackupDir(), file), store.readAll())) {
      throw httpError('Not allowed: this backup belongs to an instance you do not own', 403);
    }
    // #66: refused here, before the job starts, so the answer comes back right away.
    const formatProblem = backup.formatProblem(backup.readMeta(settings.effectiveBackupDir(), file));
    if (formatProblem) throw httpError(formatProblem, 409);
    const info = await runtime.inspect(instance.containerId).catch(() => null);
    if (info?.State?.Status === 'running') {
      throw httpError('Stop the instance before restoring a backup -- its /data cannot be safely replaced while it is running.', 409);
    }
    const job = backupJobs.start(instance.id, 'restore', async (j) => {
      j.phase = 'restoring';
      return backup.restoreBackup(instance, settings.effectiveBackupDir(), file, { resetIdentity: !!resetIdentity });
    });
    backupJobs.markBlocking(instance.id);
    res.status(202).json(job);
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/:id/backup-job', (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
    res.json(backupJobs.current(instance.id));
  } catch (e) {
    sendError(res, e);
  }
});

// #53: history of video sessions (scrcpy) of this instance, newest first.
router.get('/:id/video-sessions', (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
  } catch (e) {
    return sendError(res, e);
  }
  res.json(videoSessions.list(instance.id).map(({ key, ...rest }) => rest));
});

// #50: the apps using this instance's memory, and acting on them. Read from the host (lib/appMemory.js),
// never with `dumpsys meminfo`, which can push an instance near its limit over it.
router.get('/:id/apps', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
    const r = await appMemory.list(instance);
    if (!r) return res.status(409).json({ error: 'The instance is not running.' });
    res.json({
      ...r,
      maxCachedApps: Number.isInteger(instance.maxCachedApps) ? instance.maxCachedApps : null,
      dedicatedApp: instance.dedicatedApp || null,
    });
  } catch (e) {
    sendError(res, e);
  }
});

// Only apps the user installed: closing or restricting a system app breaks the instance instead of freeing memory.
async function assertUserApp(instance, pkg) {
  appMemory.assertPackage(pkg);
  if (!(await appMemory.thirdPartyPackages(instance.containerId)).has(pkg)) {
    throw httpError(`"${pkg}" is not an app installed by the user: system apps are left alone.`, 409);
  }
}

router.post('/:id/apps/:pkg/stop', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'start-stop', instance);
    await assertUserApp(instance, req.params.pkg);
    await appMemory.forceStop(instance.containerId, req.params.pkg);
    console.log(`[apps] "${instance.name}": closed ${req.params.pkg}`);
    res.json({ ok: true });
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/:id/apps/:pkg/background', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const { allowed } = req.body || {};
    if (typeof allowed !== 'boolean') throw httpError('"allowed" must be true or false', 400);
    const pkg = req.params.pkg;
    await assertUserApp(instance, pkg);
    await appMemory.setBackground(instance.containerId, pkg, allowed);
    const denied = new Set(instance.backgroundDenied || []);
    if (allowed) denied.delete(pkg); else denied.add(pkg);
    const updated = store.upsert({ ...instance, backgroundDenied: [...denied].sort() });
    console.log(`[apps] "${instance.name}": ${pkg} ${allowed ? 'may' : 'may not'} run in the background`);
    res.json({ backgroundDenied: updated.backgroundDenied });
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/:id/apps/cached-limit', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const raw = (req.body || {}).maxCachedApps;
    const n = raw === null || raw === '' || raw === undefined ? null : Number(raw);
    appMemory.assertCachedLimit(n);
    const info = await runtime.inspect(instance.containerId).catch(() => null);
    if (info?.State?.Status === 'running') await appMemory.setCachedLimit(instance.containerId, n);
    const updated = store.upsert({ ...instance, maxCachedApps: n });
    console.log(`[apps] "${instance.name}": cached apps limit ${n === null ? "back to Android's own" : n}`);
    res.json({ maxCachedApps: updated.maxCachedApps });
  } catch (e) {
    sendError(res, e);
  }
});

// #50: dedicate the instance to one app (lib/dedicatedApp.js). On: the cached-apps limit goes to 4 and what
// is left cached while that app is on screen gets closed. Off (package null): back to the default limit.
router.post('/:id/apps/dedicated', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const raw = (req.body || {}).package;
    const pkg = raw === null || raw === '' || raw === undefined ? null : String(raw);
    const dedicated = require('../lib/dedicatedApp');
    if (pkg) await assertUserApp(instance, pkg);
    const limit = pkg ? dedicated.DEDICATED_CACHED_LIMIT : dedicated.DEFAULT_CACHED_LIMIT;
    const info = await runtime.inspect(instance.containerId).catch(() => null);
    if (info?.State?.Status === 'running') await appMemory.setCachedLimit(instance.containerId, limit);
    const updated = store.upsert({ ...instance, dedicatedApp: pkg, maxCachedApps: limit });
    console.log(`[apps] "${instance.name}": ${pkg ? `dedicated to ${pkg}` : 'no longer dedicated to one app'}, cached apps limit ${limit}`);
    res.json({ dedicatedApp: updated.dedicatedApp, maxCachedApps: updated.maxCachedApps });
  } catch (e) {
    sendError(res, e);
  }
});

router.get('/:id/watchdogs', (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'view', instance);
  } catch (e) {
    return sendError(res, e);
  }
  res.json(moduleScheduler.status(instance.id, requiredModuleIdsFor(instance)));
});

function watchdogPauseRoute(paused) {
  return (req, res) => {
    const instance = store.get(req.params.id);
    if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
    try {
      permissions.assertCan(req.user, 'configure', instance);
    } catch (e) {
      return sendError(res, e);
    }
    const ids = requiredModuleIdsFor(instance);
    if (!moduleRunner.watchdogModules(ids).some((m) => m.id === req.params.moduleId)) {
      return res.status(404).json({ error: `This instance has no watchdog module "${req.params.moduleId}"` });
    }
    // Turning ON restarts the watchdog from zero and runs one pass right away (resumeNow);
    // turning OFF just pauses it (the timer keeps firing but skips, see moduleScheduler.tick).
    if (paused) moduleScheduler.pause(instance.id, req.params.moduleId);
    else moduleScheduler.resumeNow(instance.id, req.params.moduleId);
    res.json(moduleScheduler.status(instance.id, ids).find((w) => w.moduleId === req.params.moduleId));
  };
}
router.post('/:id/watchdogs/:moduleId/pause', watchdogPauseRoute(true));
router.post('/:id/watchdogs/:moduleId/resume', watchdogPauseRoute(false));

router.delete('/:id', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instancia no encontrada' });
  try {
    permissions.assertCan(req.user, 'delete', instance);
    assertNotLocked(instance, 'delete');
    moduleScheduler.stop(instance.id);
    meminfoFix.release(instance.id);
    // Guard rules (docs/ROADMAP.md Phase 9) are keyed by this instance's own container bridge
    // IP -- Docker's allocator can hand that exact address to a completely different container
    // later, so they must not outlive this one. Read BEFORE remove() below, while the
    // container (and its address) still exist.
    await releaseKnockGuards(instance);
    await releaseWifiFixes(instance);
    await runtime.remove(instance.containerId, { force: true });
    if (instance.volumeName) await runtime.removeVolume(instance.volumeName);
    await meminfoFix.cleanup(instance.volumeName);
    // #70: drop the instance's assembled /system overlay payload (arm-translation/gapps, hundreds
    // of MB). No-op for a privileged or payload-less instance.
    if (instance.sandboxId) unprivilegedLifecycle.cleanupPayload(instance.sandboxId);
    crashLogs.cleanup(instance.id);
    require('../lib/appEvents').cleanup(instance.id);
    videoSessions.cleanup(instance.id);
    store.remove(instance.id);
    res.status(204).end();
  } catch (e) {
    sendError(res, e);
  }
});

// Lock = stop + mark (see assertNotLocked). Body: { reason } (optional, free text, trimmed).
router.post('/:id/lock', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instance not found' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const reason = String((req.body && req.body.reason) || '').trim().slice(0, 300) || null;
    let running = false;
    try { running = (await runtime.inspect(instance.containerId)).State.Status === 'running'; } catch { running = false; }
    if (running) {
      // Same teardown as the stop route.
      moduleScheduler.stop(instance.id);
      meminfoFix.release(instance.id);
      await releaseWifiFixes(instance);
      await releaseKnockGuards(instance);
      await runtime.stop(instance.containerId);
    }
    // The loopback/none-mode admin bypass has no username; say so rather than leave it blank.
    const locked = { at: new Date().toISOString(), by: req.user?.username || req.user?.name || req.user?.id || 'admin (local)', reason };
    const updated = store.upsert({ ...instance, locked });
    console.log(`[instances] "${instance.name}" locked by ${locked.by || '?'}${running ? ' (it was running: stopped)' : ''}: ${reason || 'no reason'}`);
    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

router.post('/:id/unlock', async (req, res) => {
  const instance = store.get(req.params.id);
  if (!instance) return res.status(404).json({ error: 'Instance not found' });
  try {
    permissions.assertCan(req.user, 'configure', instance);
    const { locked, ...rest } = instance;
    const updated = store.upsert({ ...rest, locked: null });
    console.log(`[instances] "${instance.name}" unlocked by ${req.user?.username || req.user?.name || req.user?.id || 'admin (local)'}`);
    res.json(await withRuntimeStatus(updated, req.user));
  } catch (e) {
    sendError(res, e);
  }
});

// Backend (re)start (21/11/2026, found updating prod to 1.0.0-beta.1): instances whose
// containers kept running across a restart/rebuild of this app were left without the two things
// the start route sets up -- the host's VA-API daemon (stage 5, ensureHostInfraReady: it is only
// launched on demand, and it dies with the old app container) and their watchdog timers
// (moduleScheduler lives in memory). So after any update every running hwenc instance had no
// hardware encoder and the cifi watchdog stopped, until someone restarted each instance by hand.
// Called once at boot: for every instance whose container is running, the same two steps the
// start route runs, without touching the container itself. Per-instance failures are logged
// and never stop the others (or the boot).
async function reattachRunningInstances() {
  for (const instance of store.readAll()) {
    try {
      if (!instance.containerId) continue;
      const info = await runtime.inspect(instance.containerId);
      if (info.State.Status !== 'running') continue;
      if (instance.locked) {
        // Locked but running: started outside this app (`docker start` by hand). Stop it.
        console.warn(`[instances] "${instance.name}" is locked but its container was running (started outside the app): stopping it`);
        await runtime.stop(instance.containerId, { graceSeconds: 2 });
        continue;
      }
      const requiredModuleIds = requiredModuleIdsFor(instance);
      await moduleRunner.ensureHostInfraReady(requiredModuleIds);
      moduleScheduler.start(instance.id, instance.containerId, requiredModuleIds);
      // The meminfo refresh timer lives in memory too (1.0.0-rc.3): without this, every instance
      // that kept running across an app restart was left showing Android the same MemFree forever.
      meminfoFix.scheduleRefresh(instance);
      console.log(`[instances] reattached running instance "${instance.name}" (${requiredModuleIds.join(', ') || 'no modules'})`);
    } catch (e) {
      console.warn(`[instances] could not reattach "${instance.name}" at boot: ${e.message}`);
    }
  }
}

// A container start that did not come from this app (lib/externalStartWatcher.js: `docker
// start` by hand, or Docker's restart policy after a crash / Docker restart / host reboot).
// Locked -> stop it right away. Otherwise -> exactly the post-start steps of the start route, so
// the instance ends up as if it had been started from the UI (hwenc daemon, device profile,
// fake-wifi radios, meminfo fix, runtime fixups, watchdogs from zero, knock guards).
async function handleExternalStart(instance) {
  const current = store.get(instance.id) || instance;
  if (current.locked) {
    console.warn(`[instances] "${current.name}" is locked but was started outside the app: stopping it`);
    // 2 s grace, not Docker's 10: it is only seconds into its boot, and every extra second is
    // Android running with an identity that is supposed to stay offline.
    await runtime.stop(current.containerId, { graceSeconds: 2 });
    return;
  }
  // Started by Docker (restart policy) or by hand on binder nodes another running Android already has:
  // it would break both -- stop it right away, same as a locked one.
  if (current.binderSlot != null) {
    const holder = binder.runningHolder(await binder.slotHolders(runtime.docker).catch(() => new Map()), current.binderSlot, current.containerId);
    if (holder) {
      console.warn(`[instances] "${current.name}" was started outside the app on binder slot ${current.binderSlot}, which the running container "${holder.name}" already has: stopping it`);
      await runtime.stop(current.containerId, { graceSeconds: 2 });
      return;
    }
  }
  const requiredModuleIds = requiredModuleIdsFor(current);
  await moduleRunner.ensureHostInfraReady(requiredModuleIds);
  const reconciled = await reconcileDeviceProfile(current);
  scheduleWifiFixes(reconciled);
  meminfoFix.scheduleRefresh(reconciled);
  const img = catalog.find((i) => i.id === reconciled.imageId);
  moduleRunner.scheduleRuntimeFixups(requiredModuleIds, reconciled.containerId, { androidVersion: img?.androidVersion });
  moduleScheduler.start(reconciled.id, reconciled.containerId, requiredModuleIds);
  await applyKnockGuards(reconciled);
  console.log(`[instances] "${current.name}" reconciled after an external start`);
}

// Watches every running instance for an Android that restarted inside its container and restarts the
// whole instance (lib/androidRestartWatch.js). Started once from server.js.
function startAndroidRestartWatch() {
  const watch = androidRestartWatch.createWatch({
    async listRunning() {
      const out = [];
      for (const instance of store.readAll()) {
        if (!instance.containerId || instance.locked) continue;
        try {
          const info = await runtime.inspect(instance.containerId);
          if (info.State.Status === 'running') out.push({ instance, startedAt: info.State.StartedAt });
        } catch { /* gone */ }
      }
      return out;
    },
    restart: (instance) => restartInstanceRuntime(store.get(instance.id) || instance),
    // #53: the video sessions of the last half hour go into the capture too, to see at a glance
    // whether the crash came right after a connection.
    beforeRestart: (instance, info) => {
      const sessions = videoSessions.describeRecent(instance.id);
      return crashLogs.capture(instance, {
        ...info,
        'video sessions in the last 30 min': sessions.length ? `\n  ${sessions.join('\n  ')}` : 'none',
      });
    },
    onBaseline: (instance) => crashLogs.setBufferSize(instance),
    onRestarted(instance, at) {
      const current = store.get(instance.id);
      if (current) store.upsert({ ...current, androidRestartedAt: at });
    },
  });
  watch.start();
  return watch;
}

// #81 piece 3: the host-side health watch -- detect + alert on a wedged instance (container Up but
// Android dead), the gap the androidRestartWatch above cannot see because it only probes through
// exec. Default behaviour, no actions: it records the diagnosis on the instance (`health`) and logs.
// Started once from server.js.
function startInstanceHealthWatch() {
  const watch = instanceHealthWatch.createHealthWatch({
    async listRunning() {
      const out = [];
      for (const instance of store.readAll()) {
        if (!instance.containerId || instance.locked) continue;
        try {
          const info = await runtime.inspect(instance.containerId);
          if (info.State.Status === 'running') out.push({ instance, startedAt: info.State.StartedAt });
        } catch { /* gone */ }
      }
      return out;
    },
    // The timed getprop probe -- the one fact that must come from inside the container. A hard
    // timeout means a wedged instance's hung exec cannot stall the watch.
    async probe(instance) {
      try {
        const out = await runtime.exec(instance.containerId, ['getprop', 'sys.boot_completed'], 10000);
        return { probeAnswered: true, bootCompleted: String(out).trim().startsWith('1') };
      } catch {
        return { probeAnswered: false, bootCompleted: false };
      }
    },
    // The host-side snapshot, from the privileged helper. If the helper is not reachable it throws
    // HELPER_UNAVAILABLE and the watch skips the instance this tick (never guesses a wedge blind).
    async snapshot(instance) {
      const r = await forgeHelper.instanceHealthSnapshot(instance.containerId, instance.adbPort);
      return r.snapshot;
    },
    // Per-instance watchdog level, else the forge-wide default from settings (both default to
    // 'alert' = detect-only). Read fresh each tick so a change takes effect without a restart.
    getLevel: (instance) => instanceHealthWatch.normalizeLevel(
      instance.watchdogLevel || settings.get().watchdogLevel || instanceHealthWatch.DEFAULT_LEVEL),
    // #81 piece 4: the recovery actions, gated by the level above. Dormant by default -- with every
    // instance at 'alert' none of these ever runs. killHelpers/restartSystemServer go through the
    // privileged helper (root, host-side, re-derived targets); restartContainer is the forge's own
    // full restart (the same one androidRestartWatch uses).
    actions: {
      killHelpers: (instance) => forgeHelper.instanceKillHelpers(instance.containerId, instance.adbPort),
      restartSystemServer: (instance) => forgeHelper.instanceRestartSystemServer(instance.containerId),
      restartContainer: (instance) => restartInstanceRuntime(store.get(instance.id) || instance),
      // #83: force-stop the runaway app (Android is healthy, so this goes through the normal
      // app-memory path). The offender package comes from the diagnosis; appMemory.assertPackage
      // re-validates it. Gated at 'full' in the watch.
      forceStopApp: (instance, diagnosis) => appMemory.forceStop(instance.containerId, diagnosis && diagnosis.offender),
    },
    // Persist (or clear) the health field the UI shows.
    onDiagnosis(instance, d) {
      const current = store.get(instance.id);
      if (!current) return;
      if (d === null) {
        if (current.health) { const next = { ...current }; delete next.health; store.upsert(next); }
        return;
      }
      store.upsert({ ...current, health: { status: d.status, reasons: d.reasons, actions: d.actions, level: d.level, at: d.at, ...(d.offender ? { offender: d.offender } : {}) } });
    },
  });
  watch.start();
  return watch;
}

// #54: every instance with a memory limit gets the video-session headroom on top of it, live
// (Docker's Update API, no restart). At startup -- instances created before 1.1.0 -- and after
// the headroom setting changes. Returns how many containers were changed.
async function applyVideoHeadroom({ log = (m) => console.log(`[videoMemory] ${m}`) } = {}) {
  let changed = 0;
  for (const instance of store.readAll()) {
    if (!instance.memoryMb || !instance.containerId) continue;
    const want = videoMemory.containerLimitMb(instance.memoryMb) * 1024 * 1024;
    try {
      const info = await runtime.inspect(instance.containerId);
      const wantSwap = want + (instance.swapMb || 0) * 1024 * 1024;
      if (info.HostConfig && info.HostConfig.Memory === want && info.HostConfig.MemorySwap === wantSwap) continue;
      await runtime.updateResources(instance.containerId, { memoryMb: instance.memoryMb, swapMb: instance.swapMb || 0 });
      changed++;
      log(`"${instance.name}": container limit set to ${instance.memoryMb} MB + ${videoMemory.headroomMb()} MB for video sessions`);
    } catch (e) {
      log(`"${instance.name}": could not set the container limit: ${e.message}`);
    }
  }
  return changed;
}

// #53: records when each video session (scrcpy) starts and ends (lib/videoSessions.js). Started
// once from server.js.
function startVideoSessionTracker() {
  const walled = require('../lib/forgeMode').isWalled();
  const tracker = videoSessions.createTracker({
    // Running = the Docker socket says so (works walled; the old cgroup probe did not -- see
    // videoSessions.js). Same pattern as the android-restart and health watches above.
    listRunning: async () => {
      const out = [];
      for (const inst of store.readAll()) {
        if (!inst.containerId) continue;
        if (await runtime.isRunning(inst.containerId)) out.push(inst);
      }
      return out;
    },
    // Host /proc + cgroup reads go through the privileged helper when walled (#71), directly
    // otherwise. The scan is host-global (all scrcpy servers); memory reuses the instance-mem-stats op.
    scan: walled
      ? async () => { const r = await forgeHelper.videoSessionScan(); return (r && r.servers) || []; }
      : () => videoSessions.scanServers(),
    memory: walled
      ? async (containerId) => {
        const r = await forgeHelper.instanceMemStats(containerId).catch(() => null);
        return r && r.stats ? videoSessions.memoryFromStats(r.stats) : null;
      }
      : (containerId) => videoSessions.readMemory(containerId),
    ownScids: () => require('../lib/scrcpy/viewerSession').activeServerScids(),
    // #54: while a session is open, Android sees the video headroom as free memory -- right away,
    // not at the next meminfo tick.
    onOpenChange(instanceId, has) {
      videoMemory.setOpen(instanceId, has);
      meminfoFix.refresh(instanceId).catch(() => { /* next tick */ });
    },
  });
  tracker.start();
  return tracker;
}

// #129 follow-up: the host-side memory guard (lib/memoryGuard.js). Walled instances no longer bind
// their own cgroup pressure (it crash-looped lmkd under nsdelegate -> black screen), so their
// in-container lmkd watches the host-global pressure, not their own. This restores the per-instance
// graceful layer: when an instance nears its OWN cap, `am kill` its most-expendable background app
// before the kernel cgroup-OOM hits something important. Walled only -- a privileged instance keeps
// its own lmkd on its own pressure. Started once from server.js. Everything host-privileged (pressure
// read, kill) goes through the forge's docker exec or the privileged helper, never a host pid.
function startMemoryGuard() {
  if (!require('../lib/forgeMode').isWalled()) return null;
  const guard = memoryGuard.createMemoryGuard({
    async listRunning() {
      const out = [];
      for (const instance of store.readAll()) {
        if (!instance.containerId || instance.locked) continue;
        try { if (await runtime.isRunning(instance.containerId)) out.push(instance); } catch { /* gone */ }
      }
      return out;
    },
    // Per-instance pressure + usage + cap, from the privileged helper (the walled forge cannot read
    // the instance's cgroup itself). null -> the guard skips the tick.
    pressure: async (instance) => {
      const r = await forgeHelper.instanceMemPressure(instance.containerId).catch(() => null);
      return r ? r.pressure : null;
    },
    // Live oom scores AMS computes -- the forge can dumpsys directly (works walled, through the proxy).
    priorities: (instance) => runtime.exec(instance.containerId, ['dumpsys', 'activity', 'oom'], 15000),
    // `am kill` (background/cached only; Android refuses foreground/persistent). appMemory re-validates
    // the package name.
    kill: (instance, pkg) => appMemory.amKill(instance.containerId, pkg),
    // Read fresh each tick so a settings change takes effect without a restart.
    getConfig: () => {
      const s = (settings.get() || {}).memoryGuard || {};
      return {
        enabled: s.enabled !== false,
        usageHi: Number.isFinite(s.usageHi) ? s.usageHi : 0.92,
        psiHi: Number.isFinite(s.psiHi) ? s.psiHi : 15,
        minAdj: Number.isFinite(s.minAdj) ? s.minAdj : 900,
        cooldownMs: Number.isFinite(s.cooldownMs) ? s.cooldownMs : 4000,
        intervalMs: Number.isFinite(s.intervalMs) ? s.intervalMs : 2000,
      };
    },
    // Record the last action on the instance so the UI can show it (same pattern as `health`).
    onAction: (instance, info) => {
      const current = store.get(instance.id);
      if (current) store.upsert({ ...current, memoryGuard: info });
    },
  });
  guard.start();
  return guard;
}

module.exports = router;
module.exports.startVideoSessionTracker = startVideoSessionTracker;
module.exports.startMemoryGuard = startMemoryGuard;
module.exports.applyVideoHeadroom = applyVideoHeadroom;
module.exports.requiredModuleIdsFor = requiredModuleIdsFor;
module.exports.reattachRunningInstances = reattachRunningInstances;
module.exports.startAndroidRestartWatch = startAndroidRestartWatch;
module.exports.startInstanceHealthWatch = startInstanceHealthWatch;
module.exports.handleExternalStart = handleExternalStart;
