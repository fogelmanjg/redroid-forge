'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { diagnose, ACTIONS } = require('../src/lib/instanceHealth');

// #81 piece 1: the pure wedge diagnosis. Drive it with host-observed snapshots; no daemon/root.

test('healthy: booted, system_server alive, nothing stuck', () => {
  const d = diagnose({
    ageSinceStartMs: 60 * 60 * 1000,
    probeAnswered: true, bootCompleted: true,
    systemServer: { present: true, state: 'S', binderDState: false, cpuPct: 3 },
    hungHelpers: [], preInitialized: [], cpu: { sysPct: 10 },
  });
  assert.strictEqual(d.status, 'healthy');
  assert.deepStrictEqual(d.actions, []);
});

test('booting: recently started, not booted yet, no stuck signs -> not wedged', () => {
  const d = diagnose({
    ageSinceStartMs: 20 * 1000, // 20s in
    probeAnswered: true, bootCompleted: false,
    systemServer: { present: true, state: 'R', binderDState: false, cpuPct: 40 },
    hungHelpers: [], preInitialized: [],
  });
  assert.strictEqual(d.status, 'booting');
});

test('wedged: getprop probe did not answer within its timeout', () => {
  const d = diagnose({
    ageSinceStartMs: 3 * 60 * 60 * 1000,
    probeAnswered: false, bootCompleted: false,
    systemServer: { present: true, state: 'D', binderDState: true, cpuPct: 65 },
    hungHelpers: [], preInitialized: [], cpu: { sysPct: 92 },
  });
  assert.strictEqual(d.status, 'wedged');
  assert.ok(d.reasons.some((r) => /did not answer/.test(r)));
  assert.ok(d.reasons.some((r) => /binder thread stuck in D state/.test(r)));
  assert.ok(d.reasons.some((r) => /kernel CPU/.test(r)));
  // escalation order: least-invasive first
  assert.deepStrictEqual(d.actions, [ACTIONS.RESTART_SYSTEM_SERVER, ACTIONS.RESTART_CONTAINER]);
});

test('wedged: system_server missing while container is up', () => {
  const d = diagnose({
    ageSinceStartMs: 60 * 60 * 1000,
    probeAnswered: false, bootCompleted: false,
    systemServer: null, hungHelpers: [], preInitialized: [],
  });
  assert.strictEqual(d.status, 'wedged');
  assert.ok(d.reasons.some((r) => /system_server not found/.test(r)));
  assert.ok(d.actions.includes(ACTIONS.RESTART_SYSTEM_SERVER));
});

test('wedged with hung helpers: kill-helpers comes before the restart steps', () => {
  const d = diagnose({
    ageSinceStartMs: 3 * 60 * 60 * 1000,
    probeAnswered: false, bootCompleted: false,
    systemServer: { present: true, state: 'D', binderDState: true, cpuPct: 70 },
    hungHelpers: [{ cmd: 'adb exec-out screencap -p', ageMs: 3 * 60 * 60 * 1000 }],
    preInitialized: [{ ageMs: 8.5 * 60 * 60 * 1000 }],
    cpu: { sysPct: 95 },
  });
  assert.strictEqual(d.status, 'wedged');
  assert.strictEqual(d.actions[0], ACTIONS.KILL_HUNG_HELPERS);
  assert.deepStrictEqual(d.actions, [
    ACTIONS.KILL_HUNG_HELPERS, ACTIONS.RESTART_SYSTEM_SERVER, ACTIONS.RESTART_CONTAINER,
  ]);
});

test('healthy Android but a hung screencap -> only reap the helper, no restart', () => {
  const d = diagnose({
    ageSinceStartMs: 60 * 60 * 1000,
    probeAnswered: true, bootCompleted: true,
    systemServer: { present: true, state: 'S', binderDState: false, cpuPct: 2 },
    hungHelpers: [{ cmd: 'adb exec-out screencap -p', ageMs: 5 * 60 * 1000 }],
    preInitialized: [],
  });
  assert.strictEqual(d.status, 'healthy');
  assert.deepStrictEqual(d.actions, [ACTIONS.KILL_HUNG_HELPERS]);
});

test('a slow-but-not-stuck helper under the age threshold is ignored', () => {
  const d = diagnose({
    ageSinceStartMs: 60 * 60 * 1000,
    probeAnswered: true, bootCompleted: true,
    systemServer: { present: true, state: 'S', binderDState: false, cpuPct: 2 },
    hungHelpers: [{ cmd: 'adb exec-out screencap -p', ageMs: 5 * 1000 }], // 5s, fine
    preInitialized: [{ ageMs: 30 * 1000 }], // 30s pre-init, still starting
  });
  assert.strictEqual(d.status, 'healthy');
  assert.deepStrictEqual(d.actions, []);
});

test('not booted but past the boot grace, with no stuck signs -> not booting, not wedged', () => {
  // E.g. an instance the user left at a setup screen: boot_completed never flips, but nothing is
  // actually stuck. Must not be flagged wedged (no restart action).
  const d = diagnose({
    ageSinceStartMs: 10 * 60 * 1000, // past the 2min grace
    probeAnswered: true, bootCompleted: false,
    systemServer: { present: true, state: 'S', binderDState: false, cpuPct: 1 },
    hungHelpers: [], preInitialized: [],
  });
  assert.strictEqual(d.status, 'healthy');
  assert.deepStrictEqual(d.actions, []);
});

test('thresholds are overridable', () => {
  const snap = {
    ageSinceStartMs: 60 * 60 * 1000, probeAnswered: true, bootCompleted: true,
    systemServer: { present: true, state: 'S', binderDState: false, cpuPct: 2 },
    hungHelpers: [{ cmd: 'dumpsys', ageMs: 30 * 1000 }], preInitialized: [],
  };
  assert.deepStrictEqual(diagnose(snap).actions, []); // 30s < 2min default
  assert.deepStrictEqual(diagnose(snap, { hungHelperAgeMs: 10 * 1000 }).actions, [ACTIONS.KILL_HUNG_HELPERS]);
});
