'use strict';

// #81, piece 1 -- the PURE wedge diagnosis for one instance, the default-behaviour core ("detect +
// alert"). A wedged instance is one whose container is Up but whose Android is dead: no
// system_server, or a system_server binder thread stuck in D state, while zygote still lives and
// `getprop` hangs. The existing androidRestartWatch only polls through `docker exec`, which is
// exactly what stops answering when Android is wedged, and does nothing on no-answer -- so a wedge
// went unnoticed for hours (see the issue). The fix observes from the HOST (/proc, cgroups) with a
// hard timeout on the one probe that does go through exec.
//
// This module is only the analysis: it takes an already-gathered snapshot and returns a diagnosis
// plus the least-invasive recovery that would apply. Gathering the snapshot (reading /proc/cgroups
// as root, the timed getprop probe) is the thin I/O layer that wraps this; keeping the decision
// pure makes it unit-testable with no daemon, no root and no real instance. The escalation POLICY
// (whether to act, and how far) lives in the watch that calls this, per the chosen default: detect
// + alert for everyone, with a per-instance level that can opt into acting.

// Least-invasive to most. The diagnosis lists only the steps that currently apply; the caller,
// bounded by the instance's configured level, decides which (if any) to actually run.
const ACTIONS = Object.freeze({
  KILL_HUNG_HELPERS: 'kill-hung-helpers',      // reap stuck host-side screencap/adb/dumpsys
  RESTART_SYSTEM_SERVER: 'restart-system-server', // soft restart -- what fixed the real case
  RESTART_CONTAINER: 'restart-container',       // last resort
  FORCE_STOP_APP: 'force-stop-app',             // #83: stop a runaway app, leaving the instance alone
});

// Defaults, overridable per call. Ages are "how long is too long" for a thing that should be quick.
const DEFAULTS = Object.freeze({
  hungHelperAgeMs: 2 * 60 * 1000,   // a screencap/dumpsys/adb older than this is stuck, not slow
  preInitializedAgeMs: 10 * 60 * 1000, // an app stuck <pre-initialized> this long never started
  bootGraceMs: 2 * 60 * 1000,       // right after a start, "not booted yet" is booting, not wedged
  highSysPct: 80,                   // sustained high kernel-CPU is a binder spin (sustained = caller's job)
  // #83 (app-runaway, with Android healthy). Both are confirmed SUSTAINED by the caller across polls.
  appRunawayCpuPct: 140,            // one app process pegging ~1.4 cores (horderush ran ~146%)
  oomLoopMinKills: 1,               // >=1 cgroup-OOM kill since the last poll; a real loop repeats
});

// snapshot (all host-observed, so valid even when exec is dead):
//   ageSinceStartMs : how long the container has been running (from Docker), to not flag a boot
//   probeAnswered   : did `getprop sys.boot_completed` answer within its hard timeout? (null = not run)
//   bootCompleted   : ... and was the answer '1'
//   systemServer    : { present, state, binderDState, cpuPct } | null  (null = not found on the host)
//   hungHelpers     : [{ cmd, ageMs }]      host-side helpers (screencap/adb/dumpsys) and their age
//   preInitialized  : [{ ageMs }]           zygote children stuck <pre-initialized>
//   cpu             : { sysPct }             container cgroup/host-measured kernel-CPU share
//   appCpu          : { name, pct } | null   top third-party app process and its current %CPU (#83)
//   oomKillDelta    : number                 cgroup-OOM kills since the last poll (caller-computed rate, #83)
//
// returns { status: 'healthy'|'booting'|'wedged'|'app-runaway', reasons: [string], actions: [ACTIONS...],
//           offender?: string (app-runaway only: the package to force-stop, when known) }
function diagnose(snapshot = {}, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const reasons = [];
  const actions = [];

  const hungHelpers = (snapshot.hungHelpers || []).filter((h) => (h.ageMs || 0) >= cfg.hungHelperAgeMs);
  const stuckPreInit = (snapshot.preInitialized || []).filter((p) => (p.ageMs || 0) >= cfg.preInitializedAgeMs);
  // Reaping stuck helpers / never-started processes is the cheapest, most-reversible step and it
  // applies whether or not Android itself is wedged.
  if (hungHelpers.length) {
    reasons.push(`${hungHelpers.length} host-side helper(s) hung (screencap/adb/dumpsys) older than ${cfg.hungHelperAgeMs}ms`);
    actions.push(ACTIONS.KILL_HUNG_HELPERS);
  }
  if (stuckPreInit.length) {
    reasons.push(`${stuckPreInit.length} process(es) stuck <pre-initialized> for over ${cfg.preInitializedAgeMs}ms`);
    if (!actions.includes(ACTIONS.KILL_HUNG_HELPERS)) actions.push(ACTIONS.KILL_HUNG_HELPERS);
  }

  const ss = snapshot.systemServer;
  const binderStuck = !!(ss && ss.binderDState);
  const ssMissing = ss === null || (ss && ss.present === false);
  const probeHung = snapshot.probeAnswered === false; // ran but did not answer in time -> getprop hangs
  const highSys = (snapshot.cpu && snapshot.cpu.sysPct != null) ? snapshot.cpu.sysPct >= cfg.highSysPct : false;

  // A container that has only just started and has not reported boot_completed yet, with no sign of
  // a stuck system_server, is booting -- never flag that as wedged.
  const booting = !snapshot.bootCompleted
    && !binderStuck && !ssMissing && !probeHung
    && (snapshot.ageSinceStartMs != null && snapshot.ageSinceStartMs < cfg.bootGraceMs);
  if (booting) {
    return { status: 'booting', reasons: ['container recently started, Android still booting'], actions };
  }

  const wedged = binderStuck || ssMissing || probeHung;
  if (wedged) {
    if (probeHung) reasons.push('getprop sys.boot_completed did not answer within its timeout (Android unresponsive)');
    if (ssMissing) reasons.push('system_server not found while the container is up (Android process layer is dead)');
    if (binderStuck) reasons.push(`system_server has a binder thread stuck in D state${highSys ? ' with sustained high kernel CPU' : ''}`);
    else if (highSys) reasons.push('sustained high kernel CPU on the container (possible binder spin)');
    // Escalate: a soft system_server restart is what recovers a wedge; a container restart is the
    // last resort when that is not enough (the caller decides "not enough" across checks).
    actions.push(ACTIONS.RESTART_SYSTEM_SERVER);
    actions.push(ACTIONS.RESTART_CONTAINER);
    return { status: 'wedged', reasons, actions };
  }

  // #83: Android's process layer is healthy (every wedge check above is green), but the app ON TOP
  // may be pathological -- a busy-loop burning CPU, or an app looping against its memory cap (a
  // cgroup-OOM storm, the pvz2-juan case that helped lock the host). That is "app-runaway", a
  // DISTINCT failure from a wedge. Both signals are confirmed SUSTAINED by the caller across polls
  // (a game spikes while loading; one OOM kill is normal lmkd) -- this just classifies the snapshot.
  const app = snapshot.appCpu;
  const cpuRunaway = !!(app && Number.isFinite(app.pct) && app.pct >= cfg.appRunawayCpuPct);
  const oomLooping = (snapshot.oomKillDelta || 0) >= cfg.oomLoopMinKills;
  if (cpuRunaway || oomLooping) {
    if (cpuRunaway) reasons.push(`app "${app.name}" sustaining ~${Math.round(app.pct)}% CPU while Android is healthy`);
    if (oomLooping) reasons.push(`instance looping against its memory cap (${snapshot.oomKillDelta} cgroup-OOM kill(s) since the last check)`);
    // The remedy is to force-stop the OFFENDING APP, not to touch the instance -- a normal close
    // leaves the instance clean (validated live). We can only target it when we know which app it is
    // (the CPU case names the top process; a bare OOM loop may not), so the action needs an offender.
    const offender = cpuRunaway && app ? app.name : null;
    if (offender) actions.push(ACTIONS.FORCE_STOP_APP);
    return { status: 'app-runaway', reasons, actions, offender };
  }

  // Healthy Android. There may still be hung helpers to reap (actions already set above).
  return { status: 'healthy', reasons, actions };
}

module.exports = { diagnose, ACTIONS, DEFAULTS };
