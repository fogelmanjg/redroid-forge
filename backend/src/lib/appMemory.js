'use strict';

// #50: which apps are using an instance's memory, and what runs in the background.
//
// Read from the host, with no docker exec and no `dumpsys meminfo`: that command makes every app build a
// memory report, and on an instance near its limit that allocation alone made lmkd close every app
// (27/11/2026). This app runs with `pid: host` and the host's cgroup tree mounted, so:
//   - the instance's processes are the ones in its cgroup (Android nests uid_N/pid_N groups inside);
//   - an app process runs with an app uid (>= 10000); packages.list, read through /proc/<pid>/root,
//     says which package(s) own that uid;
//   - /proc/<pid>/smaps_rollup gives its real memory (PSS: shared pages split among their users);
//   - /proc/<pid>/oom_score_adj is the priority Android gives it, which says whether it is on screen,
//     in use in the background, or only cached (Android's ProcessList values).
//
// Acting goes through Android's own commands (docker exec): `am force-stop`, and the
// RUN_ANY_IN_BACKGROUND app op, which Android keeps across restarts.

const fs = require('fs');
const path = require('path');
const { execAndroidWithRetry } = require('./androidExec');
const forgeMode = require('./forgeMode');
const forgeHelper = require('./forgeHelper');

const PROC_ROOT = process.env.REDROID_FORGE_PROC_ROOT || '/proc';
const CGROUP_ROOT = process.env.REDROID_FORGE_CGROUP_ROOT || '/sys/fs/cgroup';
const FIRST_APP_UID = 10000;
const ISOLATED_UID_START = 90000; // isolated processes (WebView renderers...) belong to the app that started them
const PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function cgroupDir(containerId, cgroupRoot = CGROUP_ROOT) {
  for (const cand of [`${cgroupRoot}/system.slice/docker-${containerId}.scope`, `${cgroupRoot}/docker/${containerId}`]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

// Every pid in the container's cgroup, nested groups included.
function containerPids(containerId, { cgroupRoot = CGROUP_ROOT } = {}) {
  const root = cgroupDir(containerId, cgroupRoot);
  if (!root) return [];
  const pids = [];
  const walk = (dir) => {
    for (const line of (readText(path.join(dir, 'cgroup.procs')) || '').split('\n')) {
      if (/^\d+$/.test(line)) pids.push(Number(line));
    }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { /* gone */ }
    for (const e of entries) if (e.isDirectory()) walk(path.join(dir, e.name));
  };
  walk(root);
  return pids;
}

// Android's ProcessList: what the priority it gives a process means for the user.
function stateFromAdj(adj) {
  if (!Number.isFinite(adj)) return 'unknown';
  if (adj < 0) return 'persistent'; // system processes Android keeps loaded all the time (systemui, Play services)
  if (adj === 0) return 'foreground';
  if (adj < 300) return 'perceptible'; // visible or noticed by the user (music, keyboard...)
  if (adj < 900) return 'service'; // background work, the launcher, the previous app
  return 'cached';
}
const STATE_RANK = {
  foreground: 0, persistent: 1, perceptible: 2, service: 3, cached: 4, unknown: 5,
};

// packages.list: "<name> <uid> <debuggable> <dataDir> ..." -> Map uid -> [packages]
function parsePackagesList(text) {
  const byUid = new Map();
  for (const line of String(text || '').split('\n')) {
    const [name, uid] = line.trim().split(/\s+/);
    if (!name || !/^\d+$/.test(uid || '')) continue;
    const u = Number(uid);
    if (!byUid.has(u)) byUid.set(u, []);
    byUid.get(u).push(name);
  }
  return byUid;
}

function readProcess(pid, procRoot) {
  const dir = path.join(procRoot, String(pid));
  const uid = Number((/^Uid:\s+(\d+)/m.exec(readText(path.join(dir, 'status')) || '') || [])[1]);
  if (!Number.isFinite(uid) || uid < FIRST_APP_UID) return null;
  const name = (readText(path.join(dir, 'cmdline')) || '').split('\0')[0];
  const adj = Number((readText(path.join(dir, 'oom_score_adj')) || '').trim());
  const pssKb = Number((/^Pss:\s+(\d+)/m.exec(readText(path.join(dir, 'smaps_rollup')) || '') || [])[1] || 0);
  return { pid, uid, name, adj, pssKb };
}

// Pure: groups processes into apps.
function groupApps(processes, byUid, { thirdParty = new Set(), backgroundDenied = [] } = {}) {
  const apps = new Map();
  for (const p of processes) {
    let pkgs = byUid.get(p.uid % 100000);
    if (!pkgs && p.uid % 100000 >= ISOLATED_UID_START) {
      // An isolated process is named after its owner: "com.android.webview:sandboxed_process0:..." is
      // started FOR another app, so it is shown under its own name rather than guessed.
      pkgs = [p.name.split(':')[0]];
    }
    const main = (pkgs && pkgs.find((n) => p.name === n || p.name.startsWith(`${n}:`))) || (pkgs && pkgs[0]) || p.name;
    if (!apps.has(main)) {
      apps.set(main, {
        package: main, sharedWith: (pkgs || []).filter((n) => n !== main), processes: [], pssKb: 0, state: 'unknown',
      });
    }
    const a = apps.get(main);
    a.processes.push({ pid: p.pid, name: p.name, state: stateFromAdj(p.adj), pssMb: Math.round(p.pssKb / 1024) });
    a.pssKb += p.pssKb;
    const s = stateFromAdj(p.adj);
    if (STATE_RANK[s] < STATE_RANK[a.state]) a.state = s;
  }
  return [...apps.values()]
    .map(({ pssKb, ...a }) => ({
      ...a,
      pssMb: Math.round(pssKb / 1024),
      // Only apps the user installed can be acted on: closing or restricting a system app (the launcher,
      // the keyboard, Play services) breaks the instance rather than freeing memory.
      userApp: thirdParty.has(a.package),
      backgroundAllowed: !backgroundDenied.includes(a.package),
    }))
    .sort((x, y) => y.pssMb - x.pssMb);
}

function readCgroupMemory(containerId, cgroupRoot) {
  const dir = cgroupDir(containerId, cgroupRoot);
  if (!dir) return null;
  const n = (f) => Number((readText(path.join(dir, f)) || '').trim());
  const current = n('memory.current');
  const max = (readText(path.join(dir, 'memory.max')) || '').trim();
  const inactive = Number((/^inactive_file\s+(\d+)/m.exec(readText(path.join(dir, 'memory.stat')) || '') || [])[1] || 0);
  const mb = (b) => Math.round(b / (1024 * 1024));
  return {
    usedMb: Number.isFinite(current) ? mb(Math.max(0, current - inactive)) : null,
    limitMb: /^\d+$/.test(max) ? mb(Number(max)) : null,
  };
}

async function thirdPartyPackages(containerId, opts = {}) {
  try {
    const { stdout } = await execAndroidWithRetry(containerId, ['pm', 'list', 'packages', '-3'], { attempts: 2, delayMs: 500, ...opts });
    return new Set(String(stdout).split('\n').map((l) => l.trim().replace(/^package:/, '')).filter(Boolean));
  } catch {
    return new Set();
  }
}

// Gather the host-side inputs ({ processes, byUid, memory }) for one instance, or null if not
// running. Two paths for the two postures (same split as binder.js):
//   - walled (#71): the forge has no pid:host and cannot read the instance's /proc, nor find its
//     cgroup (custom slice) -- the privileged helper reads the raw numbers and returns them; the
//     grouping below stays in the forge. The helper reads the LIMIT from the slice (the real cap).
//   - privileged: this process has pid:host and the host cgroup tree, so it reads directly as before.
async function gather(instance, { procRoot, cgroupRoot, helper = forgeHelper } = {}) {
  if (forgeMode.isWalled()) {
    const g = await helper.instanceAppMemory(instance.containerId);
    if (!g || !g.running) return null;
    return { processes: g.processes || [], byUid: parsePackagesList(g.packagesList), memory: g.memory || null };
  }
  const pids = containerPids(instance.containerId, { cgroupRoot });
  if (pids.length === 0) return null; // not running
  const processes = pids.map((pid) => readProcess(pid, procRoot)).filter(Boolean);
  // Any process of the container sees its /data: read packages.list through it.
  const byUid = parsePackagesList(readText(path.join(procRoot, String(pids[0]), 'root', 'data', 'system', 'packages.list')));
  return { processes, byUid, memory: readCgroupMemory(instance.containerId, cgroupRoot) };
}

async function list(instance, {
  procRoot = PROC_ROOT, cgroupRoot = CGROUP_ROOT, exec, helper,
} = {}) {
  const g = await gather(instance, { procRoot, cgroupRoot, helper });
  if (!g) return null; // not running
  const thirdParty = await thirdPartyPackages(instance.containerId, exec ? { exec } : {});
  return {
    memory: g.memory,
    apps: groupApps(g.processes, g.byUid, { thirdParty, backgroundDenied: instance.backgroundDenied || [] }),
  };
}

function assertPackage(pkg) {
  if (!PACKAGE_RE.test(String(pkg || ''))) {
    throw Object.assign(new Error('Not a package name'), { httpStatus: 400 });
  }
}

async function forceStop(containerId, pkg, opts = {}) {
  assertPackage(pkg);
  await execAndroidWithRetry(containerId, ['am', 'force-stop', pkg], { attempts: 2, delayMs: 500, ...opts });
}

// Like forceStop but `am kill` -- Android kills only KILLABLE (background/cached) processes and
// refuses a foreground or persistent one. The host-side memory guard (#129, lib/memoryGuard.js) uses
// this so a mis-ranked victim can never take down a foreground app.
async function amKill(containerId, pkg, opts = {}) {
  assertPackage(pkg);
  await execAndroidWithRetry(containerId, ['am', 'kill', pkg], { attempts: 2, delayMs: 500, ...opts });
}

async function setBackground(containerId, pkg, allowed, opts = {}) {
  assertPackage(pkg);
  await execAndroidWithRetry(containerId,
    ['cmd', 'appops', 'set', pkg, 'RUN_ANY_IN_BACKGROUND', allowed ? 'allow' : 'ignore'],
    { attempts: 2, delayMs: 500, ...opts });
}

// How many cached apps Android keeps. redroid ships 1024 (a phone keeps about 32): in practice every app
// opened since the start stays loaded until lmkd has to kill something. null = Android's own value.
const CACHED_LIMITS = [4, 64];
function assertCachedLimit(n) {
  if (n === null) return;
  if (!Number.isInteger(n) || n < CACHED_LIMITS[0] || n > CACHED_LIMITS[1]) {
    throw Object.assign(new Error(`maxCachedApps must be ${CACHED_LIMITS[0]}..${CACHED_LIMITS[1]}, or null for Android's own value`), { httpStatus: 400 });
  }
}

function cachedLimitArgv(n) {
  return n === null
    ? ['device_config', 'delete', 'activity_manager', 'max_cached_processes']
    : ['device_config', 'put', 'activity_manager', 'max_cached_processes', String(n)];
}

async function setCachedLimit(containerId, n, opts = {}) {
  assertCachedLimit(n);
  await execAndroidWithRetry(containerId, cachedLimitArgv(n), { attempts: 2, delayMs: 500, ...opts });
}

// Pure: the shell script that puts back what the forge keeps for this instance, once Android has booted
// (exit 3 until then, so execAndroidWithRetry tries again). Android keeps both across restarts on its
// own; this covers a restored backup or a /data that lost them.
function reapplyScript(instance) {
  const cmds = (instance.backgroundDenied || []).filter((p) => PACKAGE_RE.test(p))
    .map((p) => `cmd appops set ${p} RUN_ANY_IN_BACKGROUND ignore`);
  if (Number.isInteger(instance.maxCachedApps)) cmds.push(cachedLimitArgv(instance.maxCachedApps).join(' '));
  if (cmds.length === 0) return null;
  return `[ "$(getprop sys.boot_completed)" = 1 ] || exit 3; ${cmds.join('; ')}`;
}

async function reapply(instance, opts = {}) {
  const script = reapplyScript(instance);
  if (!script) return false;
  await execAndroidWithRetry(instance.containerId, ['sh', '-c', script], { attempts: 60, delayMs: 5000, ...opts });
  return true;
}

module.exports = {
  list, gather, thirdPartyPackages, forceStop, amKill, setBackground, setCachedLimit, assertCachedLimit, reapply, reapplyScript, assertPackage, CACHED_LIMITS,
  containerPids, stateFromAdj, parsePackagesList, groupApps, readProcess,
};
