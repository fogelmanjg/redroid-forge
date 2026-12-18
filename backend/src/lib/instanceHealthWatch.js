'use strict';

// #81 piece 3 -- the forge-side health watch that ties pieces 1 and 2 together. Per running
// instance, every poll it:
//   1. runs the timed getprop probe through docker exec (the one fact that must come from inside;
//      a hard timeout means a wedged instance's hung exec cannot stall the watch),
//   2. gets the host-side snapshot from the privileged helper (system_server state, binder-D, stuck
//      <pre-initialized>, hung helpers -- observable even when exec is dead),
//   3. merges them and runs the pure instanceHealth.diagnose().
//
// Default behaviour is DETECT + ALERT, for everyone: it records the diagnosis on the instance (so the
// UI can show a wedge badge) and logs the first time an instance goes wedged. It does NOT act here --
// killing system_server / restarting is piece 4, gated by the instance's per-instance watchdog level
// (default 'alert' = never act). The level is read and carried on the diagnosis now so piece 4 can
// gate on it and the UI can show it, but this watch only ever alerts.
//
// A transient wedged reading (an instance mid-boot or mid-restart can momentarily have no
// system_server) must not raise a false alert, so a wedge has to persist for CONFIRM_CHECKS
// consecutive polls before it is surfaced. Everything is injected so the loop is unit-testable with
// no docker, helper or real instance.

const instanceHealth = require('./instanceHealth');

const POLL_MS = 90 * 1000;     // 1.5 min -- between the issue's 1-2 min
const CONFIRM_CHECKS = 2;      // consecutive wedged polls before alerting (ride out boot/restart races)
// Per-instance escalation level (the user's chosen model: conservative default, opt in per instance):
//   alert = detect + alert only, never act (the default for everyone)
//   semi  = auto-reap hung helpers (reversible, low-risk); alert for the real wedge, do not act
//   full  = full auto escalation (reap -> soft-restart system_server -> restart container)
// Piece 3 only ever alerts; the actions these gate are piece 4.
const LEVELS = ['alert', 'semi', 'full'];
const DEFAULT_LEVEL = 'alert';
function normalizeLevel(v) { return LEVELS.includes(v) ? v : DEFAULT_LEVEL; }

const ACTIONS = instanceHealth.ACTIONS;
const RESTART_SETTLE_MS = 2 * POLL_MS; // after a system_server restart, wait before escalating to a container restart

function createHealthWatch({
  listRunning,                 // async () => [{ instance, startedAt }]
  probe,                       // async (instance) => { probeAnswered, bootCompleted }
  snapshot,                    // async (instance) => host snapshot, or throws (helper unavailable)
  getLevel = () => DEFAULT_LEVEL, // (instance) => the instance's watchdog level
  onDiagnosis = () => {},      // (instance, diagnosis|null) => persist the health field (null = clear)
  onAlert = () => {},          // (instance, diagnosis) => first time it is confirmed wedged
  // #81 piece 4: the recovery actions, gated by level. Default no-ops so the watch is inert unless
  // an instance is set to 'semi'/'full' AND real actions are wired in. killHelpers/restartSystemServer
  // go through the privileged helper; restartContainer is the forge's own runtime.restart.
  actions = {},
  diagnoseFn = instanceHealth.diagnose,
  now = () => Date.now(),
  restartSettleMs = RESTART_SETTLE_MS,
  log = (m) => console.log(`[instanceHealthWatch] ${m}`),
} = {}) {
  const killHelpers = actions.killHelpers || (async () => {});
  const restartSystemServer = actions.restartSystemServer || (async () => {});
  const restartContainer = actions.restartContainer || (async () => {});
  const forceStopApp = actions.forceStopApp || (async () => {}); // #83: stop a runaway app (full only)

  // instance id -> { status, streak, alerted, lastOomKills, reaped, appStopped, ssRestarted, ssAt,
  // containerRestarted } -- sustained-state + per-episode escalation tracking across polls. `streak`
  // counts consecutive polls in the SAME non-healthy status (wedged or app-runaway); it resets when
  // the status changes or the instance goes healthy. `lastOomKills` carries the cgroup OOM counter
  // between polls so the watch can derive the kill RATE (#83).
  const seen = new Map();
  const busy = new Set();

  async function runAction(name, instance, fn) {
    log(`"${instance.name}": watchdog action -> ${name}`);
    try { await fn(); } catch (e) { log(`"${instance.name}": action ${name} failed: ${e.message}`); }
  }

  // One escalation step per confirmed-wedge tick, least-invasive first, bounded by the level. Mutates
  // the episode record `ep` to remember what has already been tried this episode.
  async function escalate(instance, diagnosis, level, ep) {
    const applies = (a) => (diagnosis.actions || []).includes(a);
    // semi + full: reap hung host-side helpers (cheap, reversible). Once per episode.
    if ((level === 'semi' || level === 'full') && applies(ACTIONS.KILL_HUNG_HELPERS) && !ep.reaped) {
      ep.reaped = true;
      await runAction(ACTIONS.KILL_HUNG_HELPERS, instance, () => killHelpers(instance));
      return;
    }
    if (level !== 'full') return; // 'semi' never restarts/force-stops -- it alerts
    // #83 full: a runaway app with Android healthy -> force-stop the offending app. This touches only
    // the app, not the instance (the least-invasive remedy for this class), so it is its own step.
    if (applies(ACTIONS.FORCE_STOP_APP) && !ep.appStopped) {
      ep.appStopped = true;
      await runAction(ACTIONS.FORCE_STOP_APP, instance, () => forceStopApp(instance, diagnosis));
      return;
    }
    // full wedge recovery: soft-restart system_server, then (after a settle, if still wedged) the
    // container. Guarded by `applies` so an app-runaway episode never reaches these.
    if (applies(ACTIONS.RESTART_SYSTEM_SERVER) && !ep.ssRestarted) {
      ep.ssRestarted = true; ep.ssAt = now();
      await runAction(ACTIONS.RESTART_SYSTEM_SERVER, instance, () => restartSystemServer(instance));
      return;
    }
    if (applies(ACTIONS.RESTART_CONTAINER) && !ep.containerRestarted && now() - ep.ssAt >= restartSettleMs) {
      ep.containerRestarted = true;
      await runAction(ACTIONS.RESTART_CONTAINER, instance, () => restartContainer(instance));
    }
  }

  async function checkOne({ instance, startedAt }) {
    if (busy.has(instance.id)) return;
    busy.add(instance.id);
    try {
      const ageSinceStartMs = startedAt ? Math.max(0, now() - Date.parse(startedAt)) : null;

      let probed = { probeAnswered: null, bootCompleted: false };
      try { probed = await probe(instance); } catch { probed = { probeAnswered: false, bootCompleted: false }; }

      let snap;
      try { snap = await snapshot(instance); }
      catch (e) {
        // Helper not reachable -> we cannot observe from the host, so we do NOT guess a wedge from
        // the probe alone (that is the false-positive risk). Skip this instance this tick.
        if (e && e.code === 'HELPER_UNAVAILABLE') return;
        return;
      }
      // Could not observe this tick (docker top glitched -- it is flaky, returns empty at random):
      // skip without touching state, so a transient glitch is never mistaken for a wedge.
      if (snap && snap.observed === false) return;
      // A stopped container is not wedged; nothing to diagnose.
      if (snap && snap.containerRunning === false) { clear(instance); return; }

      const prev = seen.get(instance.id) || { status: null, streak: 0, alerted: false, lastOomKills: null };

      // #83: the memory-runaway signal is a RATE -- cgroup-OOM kills SINCE THE LAST POLL. A single
      // kill is normal (lmkd); a loop keeps producing them, which CONFIRM_CHECKS then requires. The
      // first poll with a counter has no baseline, so its delta is 0 (never flag the historical total).
      const curOom = (snap.mem && Number.isFinite(snap.mem.oomKills)) ? snap.mem.oomKills : null;
      const oomKillDelta = (curOom != null && prev.lastOomKills != null) ? Math.max(0, curOom - prev.lastOomKills) : 0;

      const merged = { ...snap, ageSinceStartMs, probeAnswered: probed.probeAnswered, bootCompleted: probed.bootCompleted, oomKillDelta };
      const diagnosis = diagnoseFn(merged);
      const level = getLevel(instance) || DEFAULT_LEVEL;
      const enriched = { ...diagnosis, level, at: new Date(now()).toISOString() };

      // A wedge OR an app-runaway must persist CONFIRM_CHECKS consecutive polls in the SAME status
      // before it is surfaced (mid-boot/mid-restart, or a one-off OOM kill, must not raise a false
      // alert). A change of status starts a fresh episode.
      const confirmable = diagnosis.status === 'wedged' || diagnosis.status === 'app-runaway';
      if (confirmable) {
        const sameEpisode = prev.status === diagnosis.status;
        const ep = sameEpisode
          ? { ...prev, streak: prev.streak + 1, lastOomKills: curOom != null ? curOom : prev.lastOomKills }
          : { status: diagnosis.status, streak: 1, alerted: false, lastOomKills: curOom != null ? curOom : prev.lastOomKills };
        ep.status = diagnosis.status;
        if (ep.streak >= CONFIRM_CHECKS) {
          onDiagnosis(instance, enriched); // surface it (UI badge) every confirmed poll
          if (!ep.alerted) {
            log(`"${instance.name}": ${diagnosis.status} -- ${diagnosis.reasons.join('; ')} (level=${level})`);
            try { onAlert(instance, enriched); } catch { /* alerting never throws into the loop */ }
            ep.alerted = true;
          }
          await escalate(instance, diagnosis, level, ep); // no-op at 'alert'
        }
        // else: not yet confirmed -- hold, do not surface a possibly-transient state.
        seen.set(instance.id, ep);
      } else {
        // healthy or booting. A hung host-side helper on an otherwise-healthy instance is still worth
        // surfacing, and worth reaping at semi/full (killHelpers is age-gated + idempotent).
        if (diagnosis.actions && diagnosis.actions.includes(ACTIONS.KILL_HUNG_HELPERS)) {
          onDiagnosis(instance, enriched);
          if (level === 'semi' || level === 'full') await runAction(ACTIONS.KILL_HUNG_HELPERS, instance, () => killHelpers(instance));
        } else if (prev.alerted || prev.streak) {
          onDiagnosis(instance, null);
        }
        seen.set(instance.id, { status: diagnosis.status, streak: 0, alerted: false, lastOomKills: curOom != null ? curOom : prev.lastOomKills });
      }
    } finally {
      busy.delete(instance.id);
    }
  }

  function clear(instance) {
    const prev = seen.get(instance.id);
    if (prev && (prev.alerted || prev.streak)) onDiagnosis(instance, null);
    seen.set(instance.id, { status: null, streak: 0, alerted: false, lastOomKills: prev ? prev.lastOomKills : null });
  }

  async function tick() {
    let running;
    try { running = await listRunning(); } catch { return; }
    const live = new Set(running.map((r) => r.instance.id));
    for (const id of seen.keys()) if (!live.has(id)) seen.delete(id);
    await Promise.all(running.map((r) => checkOne(r)));
  }

  let timer = null;
  return {
    tick,
    start(pollMs = POLL_MS) { if (!timer) timer = setInterval(() => { tick().catch(() => {}); }, pollMs); },
    stop() { clearInterval(timer); timer = null; },
    _seen: seen,
  };
}

module.exports = { createHealthWatch, POLL_MS, CONFIRM_CHECKS, LEVELS, DEFAULT_LEVEL, normalizeLevel, RESTART_SETTLE_MS };
