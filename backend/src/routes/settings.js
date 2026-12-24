const express = require('express');
const settings = require('../lib/settings');
const permissions = require('../lib/permissions');
const hwAccel = require('../lib/hwAccel');
const httpListeners = require('../lib/httpListeners');
const fwknop = require('../lib/fwknop');
const portAllocator = require('../lib/portAllocator');
const { IP_SHAPE_RE, assertNetworkExposureAllowed } = require('../lib/instanceParams');
const auth = require('../lib/auth');
const userStore = require('../lib/userStore');
const declaredIfaces = require('../lib/declaredInterfaces');
const forgeHelper = require('../lib/forgeHelper');
const selfUpdateLib = require('../lib/selfUpdate');
const scrcpyLauncherTest = require('../lib/scrcpyLauncherTest');

const router = express.Router();

// Admin only, and OIDC client secrets never leave the server (1.0.0-beta.7 security review): this
// used to answer any logged-in account -- a "viewer" too -- with the whole settings file, including
// the clientSecret of every OIDC provider added from the UI. The Settings tab is admin-only anyway,
// and the providers' own editor (GET /api/auth/oidc-providers) already keeps secrets out.
// Host name, IPv4, or a bracket-less IPv6 -- what goes before ":<port>" in an address.
const ADB_HOST_RE = /^([A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|[0-9A-Fa-f:.]{2,45})$/;

// What any logged-in page needs from the settings, nothing else (GET / above is admin only).
function clientSettings(all, env = process.env) {
  return { adbHost: all.adbHost || env.REDROID_FORGE_ADB_HOST || null };
}

function redactSettings(all) {
  const out = { ...all };
  if (Array.isArray(out.oidcProviders)) {
    out.oidcProviders = out.oidcProviders.map(({ clientSecret, ...p }) => ({ ...p, hasClientSecret: !!clientSecret }));
  }
  return out;
}

router.get('/client', (req, res) => {
  res.json(clientSettings(settings.get()));
});

router.get('/', (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  // #72: the UI builds its backup-folder <select> from this allowlist (it cannot type a path).
  // #71 piece 4: publishMode tells the UI whether appBindHosts is applied by binding (host-net,
  // 'direct') or by recreating the container with new published ports ('docker', bridge) -- the
  // latter is behind an explicit "Apply & restart" button (POST /republish below).
  res.json({
    ...redactSettings(settings.get()),
    backupDirOptions: settings.allowedBackupDirs(),
    publishMode: httpListeners.publishMode(),
    // #71 / forge-mode: is this forge the walled (unprivileged-only) posture, derived from being
    // behind the filtering proxy? The UI shows the mode, offers the operator the switch command, and
    // locks the per-instance default when walled (it is forced unprivileged -- see forgeMode.js).
    forgeMode: { walled: require('../lib/forgeMode').isWalled() },
  });
});

// Live check while the admin is still typing a range in Settings, before saving it -- same
// portAllocator.rangeStatus() the Doctor tab's "ADB port range availability" check and the
// saved PUT below both use, so the three never disagree. Declared before PUT '/' so this path
// is never swallowed by anything -- there is no other '/:something' route on this router to
// collide with, but same defensive habit as modules.js's gapps/arm-translation status routes.
router.get('/adb-port-range-check', async (req, res) => {
  const start = Number(req.query.start);
  const end = Number(req.query.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
    return res.status(400).json({ error: '"start"/"end" must be integers with 1 <= start <= end <= 65535' });
  }
  try {
    const { total, taken } = await portAllocator.rangeStatus({ start, end });
    res.json({ total, taken, ok: taken.length === 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Admin only (docs/ROADMAP.md Phase 7) -- this changes where every instance's backups land,
// which interfaces are offered at all, and (appBindHosts) this app's OWN listen addresses -- none
// of it scoped to any one instance's ownership.
// Shared hwenc (VA-API) daemon: state + a manual restart (21/11/2026, 1.0.0-beta.4). Until now
// the only way to relaunch it from the UI was changing the encode backend; restarting it by hand
// (killing the process) was a routine fix while its memory leak existed. Admin only, like every
// other host-wide setting here: a restart cuts hardware encode for EVERY instance on this host
// for a few seconds (the same blip as the daemon's own crash-restart supervisor).
router.get('/hwenc-daemon', async (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  res.json(await hwAccel.daemonStatus());
});

router.post('/hwenc-daemon/restart', async (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  const before = await hwAccel.daemonStatus();
  if (before.adopted) {
    // Another forge on this host owns it (same socket path): killing it is not this forge's call.
    return res.status(409).json({ error: `The VA-API daemon at ${before.socketPath} belongs to another forge on this host -- restart it from there` });
  }
  try {
    await hwAccel.restartDaemonWithCurrentSettings();
    res.json(await hwAccel.daemonStatus());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.put('/', async (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  const {
    backupDir, networkInterfaceOverrides, appBindHosts, operatorPoolMaxVcpus, operatorPoolMaxMemoryMb, encodeBackend,
    adbPortStart, adbPortEnd, adbHost, backupKeepPerInstance, videoSessionMemoryMb, defaultUnprivileged, knockProvider,
    declaredInterfaces,
  } = req.body || {};
  // #71: the ADB knock provider. null clears the UI override (falls back to env/'builtin').
  if (knockProvider !== undefined && knockProvider !== null && !require('../lib/fwknopFirewall').KNOCK_PROVIDERS.includes(knockProvider)) {
    return res.status(400).json({ error: `knockProvider must be one of ${require('../lib/fwknopFirewall').KNOCK_PROVIDERS.join(', ')}, or null` });
  }
  // #70: the forge-wide default sandbox. true = unprivileged, false = privileged, null = clear the
  // UI override (fall back to REDROID_FORGE_DEFAULT_UNPRIVILEGED). No hot-apply: it is read fresh on
  // each instance (re)start, so persisting is enough.
  if (defaultUnprivileged !== undefined && defaultUnprivileged !== null && typeof defaultUnprivileged !== 'boolean') {
    return res.status(400).json({ error: 'defaultUnprivileged must be true, false, or null (clear the override)' });
  }
  if (videoSessionMemoryMb !== undefined && !(Number.isInteger(videoSessionMemoryMb) && videoSessionMemoryMb >= 0 && videoSessionMemoryMb <= 4096)) {
    return res.status(400).json({ error: 'videoSessionMemoryMb must be an integer from 0 (off) to 4096' });
  }
  if (backupKeepPerInstance !== undefined && !(Number.isInteger(backupKeepPerInstance) && backupKeepPerInstance >= 0 && backupKeepPerInstance <= 1000)) {
    return res.status(400).json({ error: 'backupKeepPerInstance must be an integer from 0 (keep all) to 1000' });
  }
  if (adbHost !== undefined && adbHost !== null && adbHost !== ''
    && (typeof adbHost !== 'string' || !ADB_HOST_RE.test(adbHost.trim()))) {
    return res.status(400).json({ error: 'adbHost must be a host name or an IP address (no port, no scheme), or empty' });
  }
  if (backupDir !== undefined && !settings.isAllowedBackupDir(backupDir)) {
    // #72: only a folder the forge owns or one fixed outside the UI (REDROID_FORGE_BACKUP_DIRS).
    return res.status(400).json({ error: `backupDir must be one of the allowed folders: ${settings.allowedBackupDirs().join(', ')} (set more in REDROID_FORGE_BACKUP_DIRS, not here)` });
  }
  if (networkInterfaceOverrides !== undefined) {
    if (typeof networkInterfaceOverrides !== 'object' || networkInterfaceOverrides === null || Array.isArray(networkInterfaceOverrides)) {
      return res.status(400).json({ error: 'networkInterfaceOverrides must be an object of {ifaceName: boolean}' });
    }
    for (const [name, value] of Object.entries(networkInterfaceOverrides)) {
      if (typeof value !== 'boolean') {
        return res.status(400).json({ error: `networkInterfaceOverrides["${name}"] must be a boolean` });
      }
    }
  }
  // 127.0.0.1 is implicit (server.js always binds it regardless) and never needs to be listed
  // here -- an empty array = "nothing beyond localhost, or REDROID_FORGE_BIND_HOST" (server.js).
  if (appBindHosts !== undefined) {
    if (!Array.isArray(appBindHosts)) {
      return res.status(400).json({ error: 'appBindHosts must be an array of IP addresses' });
    }
    for (const h of appBindHosts) {
      if (typeof h !== 'string' || !IP_SHAPE_RE.test(h)) {
        return res.status(400).json({ error: `appBindHosts contains an invalid address: ${JSON.stringify(h)}` });
      }
    }
    // GHSA-89hw L-06: the app may only listen on a network interface when auth is actually on and a
    // real account exists -- same invariant as an instance's bindHosts (auth=none is loopback-only).
    try {
      assertNetworkExposureAllowed(appBindHosts, { authMode: auth.AUTH_MODE, userCount: userStore.listUsers().length });
    } catch (e) {
      return res.status(e.httpStatus || 400).json({ error: e.message });
    }
  }
  // #71 "declare, don't discover": the menu of host interfaces this forge may use. Validated (and
  // normalized to [{address,label}]) by lib/declaredInterfaces.js; null clears the override back to
  // REDROID_FORGE_DECLARED_INTERFACES / discovery. Not consumed yet (piece 1 is plumbing only) --
  // routes/network.js starts serving it in piece 2.
  let declaredInterfacesValue;
  if (declaredInterfaces !== undefined) {
    const r = declaredIfaces.validate(declaredInterfaces);
    if (!r.ok) return res.status(400).json({ error: r.error });
    declaredInterfacesValue = r.value;
  }
  // Shared ceiling across every operator at once (src/lib/quotas.js) -- null/empty = unlimited.
  for (const [key, value] of [['operatorPoolMaxVcpus', operatorPoolMaxVcpus], ['operatorPoolMaxMemoryMb', operatorPoolMaxMemoryMb]]) {
    if (value !== undefined && value !== null && value !== '' && !(Number.isInteger(value) && value > 0)) {
      return res.status(400).json({ error: `${key} must be a positive integer, or null/empty to leave it unlimited` });
    }
  }
  if (encodeBackend !== undefined && encodeBackend !== null && encodeBackend !== 'legacy' && encodeBackend !== 'ffmpeg') {
    return res.status(400).json({ error: 'encodeBackend must be "legacy", "ffmpeg", or null (automatic)' });
  }
  // Validated as a PAIR even though each can be omitted independently (a partial PUT only
  // sending one of the two) -- the "effective" other side is whatever is already saved, same
  // null-falls-back-to-env rule portAllocator.range() itself applies. Only this project's own
  // sanity bounds (1-65535, start<=end) are enforced here; whether the range is actually FREE on
  // the host is never a hard block, same as the Doctor tab's own check -- see the
  // adb-port-range-check route above for the live warning this is paired with in the UI.
  if (adbPortStart !== undefined || adbPortEnd !== undefined) {
    const current = settings.get();
    const effectiveStart = adbPortStart !== undefined ? adbPortStart : current.adbPortStart;
    const effectiveEnd = adbPortEnd !== undefined ? adbPortEnd : current.adbPortEnd;
    const start = effectiveStart === null || effectiveStart === '' ? Number(process.env.ADB_PORT_START || 5555) : Number(effectiveStart);
    const end = effectiveEnd === null || effectiveEnd === '' ? Number(process.env.ADB_PORT_END || 5595) : Number(effectiveEnd);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end > 65535 || start > end) {
      return res.status(400).json({ error: 'adbPortStart/adbPortEnd must be integers with 1 <= start <= end <= 65535' });
    }
  }
  const patch = {};
  if (backupDir !== undefined) patch.backupDir = require('path').resolve(backupDir.trim());
  if (networkInterfaceOverrides !== undefined) patch.networkInterfaceOverrides = networkInterfaceOverrides;
  const beforeAppBindHosts = settings.get().appBindHosts;
  if (appBindHosts !== undefined) {
    const deduped = [...new Set(appBindHosts)].filter((h) => h !== '127.0.0.1');
    patch.appBindHosts = deduped.includes('0.0.0.0') ? ['0.0.0.0'] : deduped;
  }
  if (declaredInterfaces !== undefined) patch.declaredInterfaces = declaredInterfacesValue;
  if (operatorPoolMaxVcpus !== undefined) patch.operatorPoolMaxVcpus = operatorPoolMaxVcpus || null;
  if (operatorPoolMaxMemoryMb !== undefined) patch.operatorPoolMaxMemoryMb = operatorPoolMaxMemoryMb || null;
  const beforeEncodeBackend = settings.get().encodeBackend;
  if (encodeBackend !== undefined) patch.encodeBackend = encodeBackend || null;
  const beforeAdbPorts = { start: settings.get().adbPortStart, end: settings.get().adbPortEnd };
  if (adbPortStart !== undefined) patch.adbPortStart = adbPortStart === '' ? null : adbPortStart;
  if (adbPortEnd !== undefined) patch.adbPortEnd = adbPortEnd === '' ? null : adbPortEnd;
  if (adbHost !== undefined) patch.adbHost = adbHost ? adbHost.trim() : null;
  if (backupKeepPerInstance !== undefined) patch.backupKeepPerInstance = backupKeepPerInstance;
  if (defaultUnprivileged !== undefined) patch.defaultUnprivileged = defaultUnprivileged === null ? null : !!defaultUnprivileged;
  if (knockProvider !== undefined) patch.knockProvider = knockProvider || null;
  const beforeVideoMemory = settings.get().videoSessionMemoryMb;
  if (videoSessionMemoryMb !== undefined) patch.videoSessionMemoryMb = videoSessionMemoryMb;
  const updated = settings.update(patch);
  // Unlike authMode (needs a full app restart, never automated -- see auth.js's own comment),
  // this one can be hot-applied: hwAccel.restartDaemonWithCurrentSettings() waits for the old
  // native daemon to actually exit before relaunching it with the new backend (see its own
  // comment on why that matters). It briefly cuts hw-accel for EVERY instance on this host (the
  // daemon is shared, not per-instance -- see settings.js's comment on encodeBackend), the same
  // kind of blip the daemon's own crash-restart supervisor already causes on its own. Never
  // fails the request: the setting is saved either way, and a manual restart still applies it if
  // this hot-restart itself has trouble.
  if (encodeBackend !== undefined && patch.encodeBackend !== beforeEncodeBackend) {
    try {
      await hwAccel.restartDaemonWithCurrentSettings();
    } catch (e) {
      console.warn(`[settings] could not relaunch the VA-API daemon with the new encode backend: ${e.message}`);
    }
  }
  // Same "hot-apply, never fail the request over it" reasoning, for the ADB port range --
  // portAllocator.js itself needs nothing special (settings.get() is read fresh on every
  // nextPort()/portStatus() call already), but fwknop.js's access.conf is a FILE, only ever
  // written at ensureConfigFiles() time: without this, OPEN_PORTS there would keep listing the
  // OLD range until the next full container restart, silently refusing a legitimate knock on
  // any port in the new one. fwknop.restart() is a local SIGKILL+respawn (a few ms), not worth
  // delaying the response for.
  const adbPortsChanged = (adbPortStart !== undefined && patch.adbPortStart !== beforeAdbPorts.start)
    || (adbPortEnd !== undefined && patch.adbPortEnd !== beforeAdbPorts.end);
  // #54: a new video-session headroom goes onto every instance's container limit, live.
  if (videoSessionMemoryMb !== undefined && patch.videoSessionMemoryMb !== beforeVideoMemory) {
    require('./instances').applyVideoHeadroom()
      .catch((e) => console.warn(`[settings] could not apply the new video-session memory: ${e.message}`));
  }
  if (adbPortsChanged) {
    // #71: restart() now asks the helper to re-render fwknopd's OPEN_PORTS for the new range; it is
    // async and already swallows a helper-down case internally (warns), so just guard the promise.
    Promise.resolve(fwknop.restart()).catch((e) => console.warn(`[settings] could not reload fwknopd with the new ADB port range: ${e.message}`));
  }
  // Same "hot-apply, never fail the request over it" reasoning as encodeBackend above, but for
  // this app's OWN listeners (lib/httpListeners.js) instead of the native daemon -- a changed
  // appBindHosts used to need a manual `docker compose restart` (real gotcha, 28/10/2026: "up -d"
  // alone does nothing, since this setting lives in data, not .env/the image); now the close+
  // relisten happens here instead. Compared by value, not reference: patch.appBindHosts is a new
  // deduped array every time, so `!==` would "change" on every save even with the same hosts.
  const appBindHostsChanged = appBindHosts !== undefined && JSON.stringify([...patch.appBindHosts].sort())
    !== JSON.stringify([...beforeAppBindHosts].sort());
  // Responds BEFORE restarting, unlike encodeBackend above: the admin's own request may itself be
  // arriving on the very address about to be closed, and httpListeners.closeAll() waits (with a
  // timeout) for that connection to end -- awaiting it before res.json() would deadlock the
  // request against its own response. The setting is already saved either way (settings.update()
  // ran above), so there's nothing wrong with the client getting its answer first.
  res.json(redactSettings(updated));
  // #71 piece 4: only in 'direct' mode (host-net) does the app itself bind the chosen addresses, so
  // only there is an in-process relisten what applies the change. In 'docker' mode the app always
  // binds 0.0.0.0 and host exposure is Docker port-publishing -- changing appBindHosts applies only
  // when the container is recreated with new ports, which is the explicit POST /republish below, not
  // this save. Relistening here would just be a pointless blip on the same 0.0.0.0.
  if (appBindHostsChanged && httpListeners.publishMode() !== 'docker') {
    try {
      await httpListeners.restart();
    } catch (e) {
      console.warn(`[settings] could not rebind this app's own listeners with the new network settings: ${e.message}`);
    }
  }
});

// #71 piece 4: apply the current appBindHosts on a bridge forge by RECREATING this container with
// the matching published ports (the helper does it -- the forge must not recreate itself). The
// admin's connection drops for a few seconds while the container restarts; the UI warns first.
// Only meaningful in 'docker' mode; 'direct' (host-net) applies appBindHosts by binding, via PUT.
router.post('/republish', async (req, res) => {
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  if (httpListeners.publishMode() !== 'docker') {
    return res.status(409).json({ error: 'Republish only applies to a bridge-network forge; this one binds host addresses directly (changes apply on save).' });
  }
  try {
    const ctx = await selfUpdateLib.context();
    if (!ctx) return res.status(409).json({ error: 'This forge was not started with Docker Compose, so it cannot republish itself.' });
    const publishHosts = settings.get().appBindHosts || [];
    // #94: the launcher test port rides the same host interfaces as the UI. Its in-container
    // listener is only reachable on a host IP when Docker-published (a published port bypasses the
    // host INPUT chain), so a bridge forge must publish it alongside the UI port, not rely on the
    // old temporary INPUT ACCEPT (which never worked here). The UI port stays loopback-pinned by the
    // base compose and gets each appBindHost from the override; same now for the test port.
    const r = await forgeHelper.forgeRepublish({
      container: ctx.container, port: ctx.port, extraPorts: [scrcpyLauncherTest.testPort()], publishHosts, logName: 'republish.log',
    });
    console.log(`[settings] ${req.user && req.user.username ? req.user.username : 'admin'} republished on ${JSON.stringify(publishHosts)}`);
    res.status(202).json(r);
  } catch (e) {
    res.status(e.httpStatus || 500).json({ error: e.message });
  }
});

module.exports = router;
module.exports.redactSettings = redactSettings;
module.exports.clientSettings = clientSettings;
module.exports.ADB_HOST_RE = ADB_HOST_RE;
