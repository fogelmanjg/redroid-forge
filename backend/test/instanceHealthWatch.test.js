'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createHealthWatch, CONFIRM_CHECKS } = require('../src/lib/instanceHealthWatch');

const INSTANCE = { id: 'i1', name: 'pvz2-juan', containerId: 'c1', adbPort: 5700 };

// Build a watch over one instance with scriptable probe/snapshot and recorded callbacks.
function harness({ probe, snapshot, getLevel } = {}) {
  const diagnoses = []; // [{instance, diagnosis|null}]
  const alerts = [];
  const watch = createHealthWatch({
    listRunning: async () => [{ instance: INSTANCE, startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString() }],
    probe: probe || (async () => ({ probeAnswered: true, bootCompleted: true })),
    snapshot: snapshot || (async () => ({ systemServer: { present: true, state: 'S', binderDState: false }, preInitialized: [], hungHelpers: [], containerRunning: true })),
    getLevel: getLevel || (() => 'alert'),
    onDiagnosis: (instance, d) => diagnoses.push({ id: instance.id, d }),
    onAlert: (instance, d) => alerts.push({ id: instance.id, d }),
    log: () => {},
  });
  return { watch, diagnoses, alerts };
}

const WEDGED_SNAP = { systemServer: { present: false }, preInitialized: [], hungHelpers: [], containerRunning: true };
const WEDGED_PROBE = { probeAnswered: false, bootCompleted: false };

test('healthy instance: never alerts, records nothing', async () => {
  const h = harness();
  await h.watch.tick();
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 0);
  assert.strictEqual(h.diagnoses.length, 0);
});

test('a single wedged poll does not alert (must be confirmed)', async () => {
  const h = harness({ probe: async () => WEDGED_PROBE, snapshot: async () => WEDGED_SNAP });
  await h.watch.tick();
  assert.strictEqual(CONFIRM_CHECKS, 2);
  assert.strictEqual(h.alerts.length, 0, 'first wedged poll is held, not surfaced');
  assert.strictEqual(h.diagnoses.length, 0);
});

test('wedged for CONFIRM_CHECKS polls: alerts once and records the diagnosis', async () => {
  const h = harness({ probe: async () => WEDGED_PROBE, snapshot: async () => WEDGED_SNAP });
  await h.watch.tick(); // streak 1
  await h.watch.tick(); // streak 2 -> confirmed
  assert.strictEqual(h.alerts.length, 1);
  assert.strictEqual(h.alerts[0].d.status, 'wedged');
  assert.strictEqual(h.alerts[0].d.level, 'alert');
  assert.ok(h.diagnoses.some((x) => x.d && x.d.status === 'wedged'));
  // a third wedged poll records again but does NOT re-alert
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 1, 'alert fires once per wedge episode');
});

test('wedged then recovered: clears the health field and resets', async () => {
  let wedged = true;
  const h = harness({
    probe: async () => (wedged ? WEDGED_PROBE : { probeAnswered: true, bootCompleted: true }),
    snapshot: async () => (wedged ? WEDGED_SNAP : { systemServer: { present: true, state: 'S', binderDState: false }, preInitialized: [], hungHelpers: [], containerRunning: true }),
  });
  await h.watch.tick();
  await h.watch.tick(); // confirmed wedged + alerted
  assert.strictEqual(h.alerts.length, 1);
  wedged = false;
  await h.watch.tick(); // recovered
  const last = h.diagnoses[h.diagnoses.length - 1];
  assert.strictEqual(last.d, null, 'health field cleared on recovery');
  // going wedged again later re-alerts (new episode)
  wedged = true;
  await h.watch.tick();
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 2);
});

test('helper unavailable: skips, never guesses a wedge from the probe alone', async () => {
  const h = harness({
    probe: async () => WEDGED_PROBE,
    snapshot: async () => { throw Object.assign(new Error('no helper'), { code: 'HELPER_UNAVAILABLE' }); },
  });
  await h.watch.tick();
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 0);
  assert.strictEqual(h.diagnoses.length, 0);
});

test('observed:false (docker top glitched) is skipped, state preserved, never a false wedge', async () => {
  let obs = false; // first return "not observed", then a real wedge
  const h = harness({
    probe: async () => WEDGED_PROBE,
    snapshot: async () => (obs ? WEDGED_SNAP : { observed: false }),
  });
  await h.watch.tick(); // observed:false -> skip, no streak
  await h.watch.tick(); // observed:false -> skip
  assert.strictEqual(h.alerts.length, 0, 'a glitch never raises an alert');
  assert.strictEqual(h.diagnoses.length, 0);
  // now real wedge: still needs CONFIRM_CHECKS consecutive REAL polls (the skips did not count)
  obs = true;
  await h.watch.tick(); // streak 1
  assert.strictEqual(h.alerts.length, 0, 'the earlier skips did not pre-load the streak');
  await h.watch.tick(); // streak 2 -> confirmed
  assert.strictEqual(h.alerts.length, 1);
});

test('stopped container (not running) is not wedged', async () => {
  const h = harness({
    probe: async () => WEDGED_PROBE,
    snapshot: async () => ({ systemServer: null, preInitialized: [], hungHelpers: [], containerRunning: false }),
  });
  await h.watch.tick();
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 0);
});

test('healthy but with a hung helper: surfaces it, does not alert as wedged', async () => {
  const h = harness({
    snapshot: async () => ({
      systemServer: { present: true, state: 'S', binderDState: false },
      preInitialized: [], hungHelpers: [{ cmd: 'adb ... screencap', ageMs: 5 * 60 * 1000 }], containerRunning: true,
    }),
  });
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 0, 'a hung helper on a healthy instance is not a wedge alert');
  const rec = h.diagnoses[h.diagnoses.length - 1];
  assert.strictEqual(rec.d.status, 'healthy');
  assert.ok(rec.d.actions.includes('kill-hung-helpers'));
});

test('the per-instance level is carried on the diagnosis', async () => {
  const h = harness({ probe: async () => WEDGED_PROBE, snapshot: async () => WEDGED_SNAP, getLevel: () => 'full' });
  await h.watch.tick();
  await h.watch.tick();
  assert.strictEqual(h.alerts[0].d.level, 'full');
});

// ---- #81 piece 4: escalation gated by level ----

const WEDGED_SNAP_HELPERS = {
  systemServer: { present: false }, preInitialized: [],
  hungHelpers: [{ cmd: 'adb ... screencap', ageMs: 3 * 60 * 60 * 1000 }], containerRunning: true,
};

function actionHarness({ level, snapshot, now } = {}) {
  const calls = [];
  const clock = { t: now || 1_000_000 };
  const watch = createHealthWatch({
    listRunning: async () => [{ instance: INSTANCE, startedAt: new Date(clock.t - 60 * 60 * 1000).toISOString() }],
    probe: async () => WEDGED_PROBE,
    snapshot: snapshot || (async () => WEDGED_SNAP),
    getLevel: () => level,
    onDiagnosis: () => {},
    onAlert: () => {},
    actions: {
      killHelpers: async () => calls.push('kill-hung-helpers'),
      restartSystemServer: async () => calls.push('restart-system-server'),
      restartContainer: async () => calls.push('restart-container'),
    },
    now: () => clock.t,
    restartSettleMs: 1000,
    log: () => {},
  });
  return { watch, calls, clock };
}

test("level 'alert' never acts, even when wedged", async () => {
  const h = actionHarness({ level: 'alert' });
  for (let i = 0; i < 5; i++) await h.watch.tick();
  assert.deepStrictEqual(h.calls, []);
});

test("level 'semi' reaps hung helpers but never restarts", async () => {
  const h = actionHarness({ level: 'semi', snapshot: async () => WEDGED_SNAP_HELPERS });
  for (let i = 0; i < 5; i++) await h.watch.tick();
  assert.deepStrictEqual([...new Set(h.calls)], ['kill-hung-helpers']);
  assert.ok(!h.calls.includes('restart-system-server'));
  assert.ok(!h.calls.includes('restart-container'));
});

test("level 'semi' with no reapable helper does nothing (alerts only)", async () => {
  const h = actionHarness({ level: 'semi', snapshot: async () => WEDGED_SNAP });
  for (let i = 0; i < 5; i++) await h.watch.tick();
  assert.deepStrictEqual(h.calls, []);
});

test("level 'full' escalates one step per tick: system_server then, after settle, container", async () => {
  const h = actionHarness({ level: 'full', snapshot: async () => WEDGED_SNAP });
  await h.watch.tick(); // streak 1, not confirmed
  await h.watch.tick(); // confirmed -> restart-system-server
  assert.deepStrictEqual(h.calls, ['restart-system-server']);
  await h.watch.tick(); // still wedged, but settle (1000ms) not elapsed -> nothing new
  assert.deepStrictEqual(h.calls, ['restart-system-server']);
  h.clock.t += 2000; // past the settle
  await h.watch.tick(); // -> restart-container
  assert.deepStrictEqual(h.calls, ['restart-system-server', 'restart-container']);
  // and it does not loop restarting the container forever
  h.clock.t += 2000;
  await h.watch.tick();
  assert.deepStrictEqual(h.calls, ['restart-system-server', 'restart-container']);
});

test("level 'full' reaps helpers first, then escalates to system_server", async () => {
  const h = actionHarness({ level: 'full', snapshot: async () => WEDGED_SNAP_HELPERS });
  await h.watch.tick(); // streak 1
  await h.watch.tick(); // confirmed -> kill-hung-helpers (cheapest first)
  assert.deepStrictEqual(h.calls, ['kill-hung-helpers']);
  await h.watch.tick(); // -> restart-system-server
  assert.deepStrictEqual(h.calls, ['kill-hung-helpers', 'restart-system-server']);
});

test('healthy instance with a hung helper: reaped at semi/full, left alone at alert', async () => {
  const healthyHelper = {
    systemServer: { present: true, state: 'S', binderDState: false },
    preInitialized: [], hungHelpers: [{ cmd: 'adb ... screencap', ageMs: 5 * 60 * 1000 }], containerRunning: true,
  };
  const semi = actionHarness({ level: 'semi', snapshot: async () => healthyHelper });
  // override the probe to healthy
  const semiWatch = createHealthWatch({
    listRunning: async () => [{ instance: INSTANCE, startedAt: new Date(Date.now() - 3600000).toISOString() }],
    probe: async () => ({ probeAnswered: true, bootCompleted: true }),
    snapshot: async () => healthyHelper,
    getLevel: () => 'semi',
    actions: { killHelpers: async () => semi.calls.push('kill-hung-helpers') },
    log: () => {},
  });
  await semiWatch.tick();
  assert.ok(semi.calls.includes('kill-hung-helpers'));

  const alertCalls = [];
  const alertWatch = createHealthWatch({
    listRunning: async () => [{ instance: INSTANCE, startedAt: new Date(Date.now() - 3600000).toISOString() }],
    probe: async () => ({ probeAnswered: true, bootCompleted: true }),
    snapshot: async () => healthyHelper,
    getLevel: () => 'alert',
    actions: { killHelpers: async () => alertCalls.push('kill-hung-helpers') },
    log: () => {},
  });
  await alertWatch.tick();
  assert.deepStrictEqual(alertCalls, []);
});

// ---- #83: app-runaway (Android healthy, the app on top is pathological) ----

const RUNAWAY_SNAP = {
  systemServer: { present: true, state: 'S', binderDState: false },
  preInitialized: [], hungHelpers: [], containerRunning: true,
  appCpu: { name: 'com.lavalabs.horderush', pct: 160 },
};

test('app-runaway: an app pegging CPU for CONFIRM_CHECKS polls alerts once, names the offender', async () => {
  const h = harness({ snapshot: async () => RUNAWAY_SNAP });
  await h.watch.tick(); // streak 1
  assert.strictEqual(h.alerts.length, 0, 'one poll is held');
  await h.watch.tick(); // streak 2 -> confirmed
  assert.strictEqual(h.alerts.length, 1);
  assert.strictEqual(h.alerts[0].d.status, 'app-runaway');
  assert.strictEqual(h.alerts[0].d.offender, 'com.lavalabs.horderush');
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 1, 'alerts once per episode');
});

test('app-runaway: a climbing cgroup-OOM counter (a loop) is detected via the per-poll delta', async () => {
  let kills = 100;
  const snapOom = () => ({
    systemServer: { present: true, state: 'S', binderDState: false },
    preInitialized: [], hungHelpers: [], containerRunning: true, mem: { oomKills: kills },
  });
  const h = harness({ snapshot: async () => snapOom() });
  await h.watch.tick();              // baseline (no prior counter -> delta 0 -> healthy)
  assert.strictEqual(h.alerts.length, 0);
  kills += 5; await h.watch.tick();  // delta 5 -> app-runaway streak 1
  assert.strictEqual(h.alerts.length, 0);
  kills += 5; await h.watch.tick();  // delta 5 -> streak 2 -> confirmed
  assert.strictEqual(h.alerts.length, 1);
  assert.strictEqual(h.alerts[0].d.status, 'app-runaway');
});

test('a single OOM burst that then stops is not a loop -> never alerts', async () => {
  let kills = 100;
  const h = harness({ snapshot: async () => ({
    systemServer: { present: true, state: 'S', binderDState: false },
    preInitialized: [], hungHelpers: [], containerRunning: true, mem: { oomKills: kills },
  }) });
  await h.watch.tick();              // baseline 100
  kills = 105; await h.watch.tick(); // delta 5 -> streak 1 (held)
  await h.watch.tick();              // steady -> delta 0 -> healthy, episode resets
  await h.watch.tick();
  assert.strictEqual(h.alerts.length, 0);
});

test("app-runaway: 'full' force-stops the offender once per episode; 'alert' never acts", async () => {
  const calls = [];
  const mk = (level) => createHealthWatch({
    listRunning: async () => [{ instance: INSTANCE, startedAt: new Date(Date.now() - 3600000).toISOString() }],
    probe: async () => ({ probeAnswered: true, bootCompleted: true }),
    snapshot: async () => RUNAWAY_SNAP,
    getLevel: () => level,
    actions: { forceStopApp: async (instance, d) => calls.push(`${level}:${d.offender}`) },
    log: () => {},
  });
  const full = mk('full');
  await full.tick(); await full.tick(); await full.tick();
  assert.deepStrictEqual(calls, ['full:com.lavalabs.horderush']);
  calls.length = 0;
  const alert = mk('alert');
  await alert.tick(); await alert.tick(); await alert.tick();
  assert.deepStrictEqual(calls, []);
});
