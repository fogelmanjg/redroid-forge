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

  // instance id -> { wedgedStreak, alerted, reaped, ssRestarted, ssAt, containerRestarted } --
  // sustained-state + per-episode escalation tracking across polls.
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
    if (level !== 'full') return; // 'semi' never restarts system_server or the container -- it alerts
    // full: soft-restart system_server, then (after a settle, if still wedged) restart the container.
    if (!ep.ssRestarted) {
      ep.ssRestarted = true; ep.ssAt = now();
      await runAction(ACTIONS.RESTART_SYSTEM_SERVER, instance, () => restartSystemServer(instance));
      return;
    }
    if (!ep.containerRestarted && now() - ep.ssAt >= restartSettleMs) {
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

      const merged = { ...snap, ageSinceStartMs, probeAnswered: probed.probeAnswered, bootCompleted: probed.bootCompleted };
      const diagnosis = diagnoseFn(merged);
      const level = getLevel(instance) || DEFAULT_LEVEL;
      const enriched = { ...diagnosis, level, at: new Date(now()).toISOString() };

      const prev = seen.get(instance.id) || { wedgedStreak: 0, alerted: false };
      if (diagnosis.status === 'wedged') {
        const ep = { ...prev, wedgedStreak: prev.wedgedStreak + 1 };
        if (ep.wedgedStreak >= CONFIRM_CHECKS) {
          onDiagnosis(instance, enriched); // surface it (UI badge) every confirmed poll
          if (!ep.alerted) {
            log(`"${instance.name}": wedged -- ${diagnosis.reasons.join('; ')} (level=${level})`);
            try { onAlert(instance, enriched); } catch { /* alerting never throws into the loop */ }
            ep.alerted = true;
          }
          await escalate(instance, diagnosis, level, ep); // no-op at 'alert'
        }
        // else: not yet confirmed -- hold, do not surface a possibly-transient wedge.
        seen.set(instance.id, ep);
      } else {
        // healthy or booting. A hung host-side helper on an otherwise-healthy instance is still worth
        // surfacing, and worth reaping at semi/full (killHelpers is age-gated + idempotent).
        if (diagnosis.actions && diagnosis.actions.includes(ACTIONS.KILL_HUNG_HELPERS)) {
          onDiagnosis(instance, enriched);
          if (level === 'semi' || level === 'full') await runAction(ACTIONS.KILL_HUNG_HELPERS, instance, () => killHelpers(instance));
        } else if (prev.alerted || prev.wedgedStreak) {
          onDiagnosis(instance, null);
        }
        seen.set(instance.id, { wedgedStreak: 0, alerted: false });
      }
    } finally {
      busy.delete(instance.id);
    }
  }

  function clear(instance) {
    const prev = seen.get(instance.id);
    if (prev && (prev.alerted || prev.wedgedStreak)) onDiagnosis(instance, null);
    seen.set(instance.id, { wedgedStreak: 0, alerted: false });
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
