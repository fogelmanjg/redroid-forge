'use strict';

// #71 piece 1 -- fwknop / ADB port-knock, FORGE SIDE. This used to run fwknopd as a child process
// and drive iptables directly (it needed the forge's `privileged` + `network: host` + `pid: host`).
// Now it is a THIN CLIENT: the forge no longer runs fwknopd or touches iptables at all -- the
// privileged helper does, behind a closed, re-validating op surface (helper/redroid-forge-helper.js
// + helper/fwknopDaemon.js). This module keeps the old function names/signatures so the call sites
// (routes/instances.js, routes/settings.js, server.js, doctor.js) barely change; each one maps to a
// helper op through forgeHelper, with graceful degradation when the helper is down.
//
// Degradation policy (see docs/design/71-forge-without-root.md): a GUARD rule that cannot be applied
// because the helper is unreachable is logged LOUDLY (the port is then not actually gated) rather
// than crashing a start -- Doctor's own helper/fwknop checks surface it. An explicit "open access"
// request that cannot reach the helper fails (the user asked for it; there is nothing to fail open).

const forgeHelper = require('./forgeHelper');
const portAllocator = require('./portAllocator');
const settings = require('./settings');
const fw = require('./fwknopFirewall');

const CHAIN_NAME = fw.CHAIN_NAME;

function isUnavailable(e) { return e && e.code === 'HELPER_UNAVAILABLE'; }

// Which knock provider the helper should run (setting knockProvider, same precedence as the rest:
// UI value wins once set, else env, else 'builtin' to preserve the pre-#71 "knocking works out of
// the box" behaviour). 'builtin' = the helper runs its own fwknopd; 'none' = iptables gate only;
// 'external' = a future broker (plenum-fwknop). Unknown values fall back to 'builtin'.
function knockProvider() {
  const ui = settings.get().knockProvider;
  const raw = ui || process.env.REDROID_FORGE_KNOCK_PROVIDER || 'builtin';
  return fw.KNOCK_PROVIDERS.includes(raw) ? raw : 'builtin';
}

// (Re)render + (re)start fwknopd on the host with the forge's current ADB range. Fire-and-forget
// from server.js/settings.js -- never block startup or a settings save on it; warn if the helper is
// down (the knock daemon is then simply not running, which Doctor reports).
async function ensure({ helper = forgeHelper } = {}) {
  try {
    await helper.fwknopdEnsure({ ...portAllocator.range(), provider: knockProvider() });
  } catch (e) {
    if (isUnavailable(e)) console.warn(`[fwknop] helper unreachable (${e.message}) -- fwknopd not (re)started; knock-gated ports will not answer a knock until the #71 helper runs`);
    else console.error(`[fwknop] fwknopd-ensure failed: ${e.message}`);
  }
}

// server.js lifecycle hooks: start = ensure the helper's fwknopd is up; stop = nothing (the helper
// owns fwknopd's lifecycle now, the forge stopping must not take it down).
function start() { ensure().catch(() => {}); }
function stop() { /* no-op: the helper owns fwknopd */ }
// settings.js port-range change: re-render OPEN_PORTS for the new range.
function restart() { return ensure(); }

// Persistent guard pair for one gated interface. Loud-but-non-fatal if the helper is down.
async function ensureGuardRules(containerIp, hostIp, port, { helper = forgeHelper } = {}) {
  try {
    await helper.fwRequireKnock({ containerIp, hostIp, port });
  } catch (e) {
    if (isUnavailable(e)) console.warn(`[fwknop] helper unreachable (${e.message}) -- NOT gating ${hostIp}:${port}; this interface's ADB port is NOT knock-protected until the #71 helper runs`);
    else throw e;
  }
}

async function removeGuardRules(containerIp, hostIp, port, { helper = forgeHelper } = {}) {
  try {
    await helper.fwUnrequireKnock({ containerIp, hostIp, port });
  } catch (e) {
    if (isUnavailable(e)) console.warn(`[fwknop] helper unreachable (${e.message}) -- could not remove the guard for ${hostIp}:${port}`);
    else throw e;
  }
}

// Advisory open/closed for the UI. Helper down -> treat as closed (the real state is unknown, and
// "closed" is the safe thing to show).
async function getState(hostIp, port, { helper = forgeHelper } = {}) {
  try {
    const { state } = await helper.fwState({ hostIp, port });
    return state;
  } catch (e) {
    if (isUnavailable(e)) return { open: false };
    throw e;
  }
}

// Open access: knock + temporary rule. No graceful fallback -- the caller explicitly asked to open,
// so a helper that cannot do it is a real failure the route returns.
async function requestAccess({ containerIp, hostIp, port, sourceIp, seconds }, { helper = forgeHelper } = {}) {
  const { state } = await helper.fwOpenAdb({ containerIp, hostIp, port, sourceIp, seconds });
  return state;
}

// --- Doctor-facing (read-only), via the helper ---
async function isRunning({ helper = forgeHelper } = {}) {
  const { running } = await helper.fwStatus();
  return !!running;
}
// Full status in one round-trip: running + the chain name the helper is ACTUALLY using (it may be a
// per-helper override on a multi-forge host), falling back to the default for display.
async function status({ helper = forgeHelper } = {}) {
  const s = await helper.fwStatus();
  return { running: !!s.running, provider: s.provider, chain: s.chain || CHAIN_NAME };
}
async function detectForeignFwknopd({ helper = forgeHelper } = {}) {
  const { foreign } = await helper.fwDetectForeign();
  return foreign || [];
}
async function detectBypassingRules(containerIp, { helper = forgeHelper } = {}) {
  const { bypassing } = await helper.fwDetectBypassing(containerIp);
  return bypassing || [];
}

module.exports = {
  CHAIN_NAME, knockProvider,
  start, stop, restart, ensure,
  ensureGuardRules, removeGuardRules, getState, requestAccess,
  isRunning, status, detectForeignFwknopd, detectBypassingRules,
};
