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
