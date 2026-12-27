'use strict';

// Client for the redroid-forge privileged helper (#71) -- see helper/redroid-forge-helper.js. The
// forge's own container is to stop being root-equivalent on the host; the root operations an
// unprivileged instance (#70) needs are done by that separate, validating helper, reached here over
// its unix socket (bound read-only into the forge's container at the same path).
//
// Every call is a single newline-delimited JSON request + one reply. If the socket is not there or
// the helper is unreachable, these reject with a typed error (`code: 'HELPER_UNAVAILABLE'`) so the
// caller can degrade gracefully -- an unprivileged instance still BOOTS without its slice ceiling
// applied (the limit is a capacity/isolation guarantee, not a boot requirement), it is just logged
// loudly. The real enforcement is on once the helper is installed and running.

const net = require('net');

const SOCKET_PATH = process.env.REDROID_FORGE_HELPER_SOCK || '/run/redroid-forge/helper.sock';
const TIMEOUT_MS = Number(process.env.REDROID_FORGE_HELPER_TIMEOUT_MS || 5000);

function unavailable(message) {
  return Object.assign(new Error(message), { code: 'HELPER_UNAVAILABLE' });
}

// Send one request object, resolve with the helper's reply object. `opts.socketPath`/`opts.connect`
// are injectable for tests (no real socket needed).
function request(req, opts = {}) {
  const socketPath = opts.socketPath || SOCKET_PATH;
  const connect = opts.connect || ((p) => net.createConnection(p));
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (!settled) { settled = true; try { conn.destroy(); } catch { /* noop */ } fn(arg); } };
    const conn = connect(socketPath);
    let buf = '';
    const timeoutMs = opts.timeoutMs || TIMEOUT_MS;
    const timer = setTimeout(() => done(reject, unavailable(`helper did not answer within ${timeoutMs}ms`)), timeoutMs);
    conn.on('connect', () => conn.write(`${JSON.stringify(req)}\n`));
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      clearTimeout(timer);
      let resp;
      try { resp = JSON.parse(buf.slice(0, nl)); } catch { return done(reject, new Error('malformed reply from helper')); }
      if (resp && resp.ok) return done(resolve, resp);
      return done(reject, new Error(`helper refused: ${resp && resp.error ? resp.error : 'unknown error'}`));
    });
    conn.on('error', (e) => { clearTimeout(timer); done(reject, unavailable(`helper socket error: ${e.code || e.message}`)); });
    conn.on('end', () => { clearTimeout(timer); if (!settled) done(reject, new Error('helper closed the connection with no reply')); });
  });
}

async function ping(opts = {}) { return request({ op: 'ping' }, opts); }

// Write the real memory/cpuset ceiling on the instance's parent slice. `limits` =
// { memoryMb, swapMb, cpusetCpus } (same shape as instanceCgroup). Matches the signature
// instanceCgroup.applyLimits had, so withBootWindow can call either.
async function applyLimits(sandboxId, limits = {}, opts = {}) {
  return request({ op: 'apply-limits', sandboxId, ...limits }, opts);
}

async function loadApparmor(opts = {}) { return request({ op: 'load-apparmor' }, opts); }

// --- #71 firewall (fwknop + ADB rules) -- the forge no longer runs fwknopd or touches iptables;
// it asks the helper, which re-validates every field (see helper/redroid-forge-helper.js). ---

// (Re)render fwknopd config + (re)start it on the host, OPEN_PORTS for the forge's ADB range.
async function fwknopdEnsure(range = {}, opts = {}) { return request({ op: 'fwknopd-ensure', ...range }, opts); }
// Persistent guard pair (DROP + ESTABLISHED) for one gated interface.
async function fwRequireKnock(target, opts = {}) { return request({ op: 'fw-require-knock', ...target }, opts); }
async function fwUnrequireKnock(target, opts = {}) { return request({ op: 'fw-unrequire-knock', ...target }, opts); }
// Knock + temporary ACCEPT for `seconds`. `req` = { containerIp, hostIp, port, sourceIp, seconds }.
async function fwOpenAdb(req, opts = {}) { return request({ op: 'fw-open-adb', ...req }, opts); }
async function fwState(target, opts = {}) { return request({ op: 'fw-state', ...target }, opts); }
async function fwStatus(opts = {}) { return request({ op: 'fw-status' }, opts); }
async function fwDetectForeign(opts = {}) { return request({ op: 'fw-detect-foreign' }, opts); }
async function fwDetectBypassing(containerIp, opts = {}) { return request({ op: 'fw-detect-bypassing', containerIp }, opts); }

// #71 piece 2: self-update, brokered by the helper (it runs the compose orchestration on the host
// instead of the forge handing a child the docker socket).
async function selfUpdateContext(container, opts = {}) { return request({ op: 'self-update-context', container }, opts); }
async function selfUpdateStatus(req, opts = {}) { return request({ op: 'self-update-status', ...req }, opts); }
async function selfUpdateStart(req, opts = {}) { return request({ op: 'self-update-start', ...req }, opts); }
async function selfUpdateRunning(opts = {}) { return request({ op: 'self-update-running' }, opts); }
// #71 piece 4: recreate THIS forge's container published on `publishHosts` (appBindHosts) -- for a
// bridge forge, where host exposure is Docker port-publishing, not an in-container bind.
async function forgeRepublish(req, opts = {}) { return request({ op: 'forge-republish', ...req }, opts); }

// #71 piece 3: (re)load an allowlisted kernel module on the host (mac80211_hwsim / virt_wifi).
async function kmodEnsure(name, params = {}, opts = {}) { return request({ op: 'kmod-ensure', name, ...params }, opts); }
async function kmodReload(name, params = {}, opts = {}) { return request({ op: 'kmod-reload', name, ...params }, opts); }

// #71 piece 3b: hwsim phy <-> netns moves on the host.
async function hwsimList(opts = {}) { return request({ op: 'hwsim-list' }, opts); }
async function hwsimClaim(phy, pid, opts = {}) { return request({ op: 'hwsim-claim', phy, pid }, opts); }
async function hwsimRelease(pid, opts = {}) { return request({ op: 'hwsim-release', pid }, opts); }
async function hwsimResetStaleIface(opts = {}) { return request({ op: 'hwsim-reset-stale-iface' }, opts); }
async function hwsimNeighProbe(ip, opts = {}) { return request({ op: 'hwsim-neigh-probe', ip }, opts); }
// #71 piece 3c: enforce (or dry-run) the host kernel-settings guard on the host.
async function hostSysctlEnforce(dryRun = false, opts = {}) { return request({ op: 'host-sysctl-enforce', dryRun }, opts); }
// #71 piece 4 (mover 1): the "Test local scrcpy" INPUT firewall rule, on the host via the helper.
async function launcherFwOpen(port, sources, opts = {}) { return request({ op: 'launcher-fw-open', port, sources }, opts); }
async function launcherFwClose(port, sources, opts = {}) { return request({ op: 'launcher-fw-close', port, sources }, opts); }
async function launcherFwSweep(opts = {}) { return request({ op: 'launcher-fw-sweep' }, opts); }
// #71 piece 4 (mover 2): existence + world-accessibility of host legacy binder nodes.
async function binderCheckNodes(paths, opts = {}) { return request({ op: 'binder-check-nodes', paths }, opts); }
// #71/#70: CREATE binderfs device nodes on the host (BINDER_CTL_ADD ioctl). An unprivileged forge
// cannot do that ioctl itself, so it delegates here. `names` are bare binderfs node names
// (binderN/hwbinderN/vndbinderN); the helper re-validates each + the slot against its own range.
async function binderEnsureNodes(names, opts = {}) { return request({ op: 'binder-ensure-nodes', names }, opts); }
// GHSA-89hw L-03: chmod 0666 the EXISTING legacy binder nodes (the module creates them, this only
// fixes their mode so the container's non-root servicemanager can open them). Replaces the manual chmod.
async function binderEnsureLegacyWorldAccess(paths, opts = {}) { return request({ op: 'binder-ensure-legacy-access', paths }, opts); }

// #81 piece 2: the host-side health snapshot for one instance (system_server state/binder-D, stuck
// <pre-initialized>, hung adb/screencap/dumpsys clients for its adb port). Read-only; the forge
// merges it with its own timed getprop probe and runs instanceHealth.diagnose().
async function instanceHealthSnapshot(container, adbPort, opts = {}) {
  return request({ op: 'instance-health-snapshot', container, adbPort }, opts);
}
// Raw cgroup memory numbers for one instance ({currentBytes, fileBytes, inactiveFileBytes,
// swapCurrentBytes}), read host-side by the helper. meminfoFix uses this in the walled layout, where
// the forge cannot find/read the instance's cgroup itself. Read-only.
async function instanceMemStats(container, opts = {}) {
  return request({ op: 'instance-mem-stats', container }, opts);
}
// #129 follow-up: per-instance memory pressure + usage + cap ({currentBytes, limitBytes,
// pressureSome10, pressureFull10}), read host-side by the helper for the memory guard. Read-only.
async function instanceMemPressure(container, opts = {}) {
  return request({ op: 'instance-mem-pressure', container }, opts);
}
// #50: raw per-process memory + packages.list + cgroup usage for one instance, gathered host-side by
// the helper. appMemory.list uses this in the walled layout (no host /proc); the forge groups it.
async function instanceAppMemory(container, opts = {}) {
  return request({ op: 'instance-app-memory', container }, opts);
}
// #53/#54: all scrcpy video-session servers on the host, read host-side by the helper (the walled
// forge has no pid:host). -> { servers: [{ key, pid, containerId, startedMs, scid }] }.
async function videoSessionScan(opts = {}) {
  return request({ op: 'video-session-scan' }, opts);
}
// #81 piece 4 (actions): reap hung helpers / soft-restart system_server, both re-derived host-side
// by the helper. The container restart (last resort) is the forge's own runtime.restart, not here.
async function instanceKillHelpers(container, adbPort, minAgeMs, opts = {}) {
  return request({ op: 'instance-kill-helpers', container, adbPort, minAgeMs }, opts);
}
async function instanceRestartSystemServer(container, opts = {}) {
  return request({ op: 'instance-restart-system-server', container }, opts);
}

// #1.6.9: (re)assert the forge->instance firewall rules on the isolated bridge (enable_icc=false).
// The helper reads the real bridge + this forge's IP from Docker; we only name the network and this
// forge's own container. Idempotent -- called at startup and after each instance create.
async function ensureInstanceIsolation(networkName, selfContainer, opts = {}) {
  return request({ op: 'instance-isolation-ensure', networkName, selfContainer }, opts);
}

// GHSA-pwxr: write the instance's fake /proc/meminfo in the helper's root-owned meminfo dir (the
// bind source, kept out of reach of the forge so no symlink can be planted there). The forge renders
// the bytes; the helper re-validates the volume name and writes atomically.
async function meminfoWrite(volumeName, content, opts = {}) {
  return request({ op: 'meminfo-write', volumeName, content }, opts);
}
async function meminfoCleanup(volumeName, opts = {}) {
  return request({ op: 'meminfo-cleanup', volumeName }, opts);
}

// GHSA-pwxr sandbox-assets: make the helper hold the static busybox root-owned (like meminfo). Call
// with no content to probe the current sha256; call with contentB64 to upload it when it differs.
async function sandboxAssetEnsure(name, sha256, contentB64, opts = {}) {
  return request({ op: 'sandbox-asset-ensure', name, sha256, contentB64 }, opts);
}

// GHSA-qv26/c486 structural fix: after starting an unprivileged instance (PID1 = wait-init.sh, which
// blocks), ask the helper to prepare its mount namespace from outside (nsenter + sandbox-prepare.sh)
// so init can start under the strict profile. A hard boot dependency for unprivileged instances: if
// this fails the waiter times out and the container exits -- surfaced as a clear error, never a hang.
// Longer timeout than the default: the prepare does the full proc/sys copy + loop-device setup.
async function sandboxPrepare(containerId, opts = {}) {
  return request({ op: 'sandbox-prepare', containerId }, { timeoutMs: 30000, ...opts });
}

module.exports = {
  request, ping, applyLimits, loadApparmor, SOCKET_PATH,
  fwknopdEnsure, fwRequireKnock, fwUnrequireKnock, fwOpenAdb, fwState, fwStatus, fwDetectForeign, fwDetectBypassing,
  selfUpdateContext, selfUpdateStatus, selfUpdateStart, selfUpdateRunning, forgeRepublish,
  kmodEnsure, kmodReload, hwsimList, hwsimClaim, hwsimRelease, hwsimResetStaleIface, hwsimNeighProbe,
  hostSysctlEnforce, launcherFwOpen, launcherFwClose, launcherFwSweep, binderCheckNodes, binderEnsureNodes, binderEnsureLegacyWorldAccess,
  instanceHealthSnapshot, instanceMemStats, instanceMemPressure, instanceAppMemory, videoSessionScan, instanceKillHelpers, instanceRestartSystemServer,
  ensureInstanceIsolation, meminfoWrite, meminfoCleanup, sandboxAssetEnsure, sandboxPrepare,
};
