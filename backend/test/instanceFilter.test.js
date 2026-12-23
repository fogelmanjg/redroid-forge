'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { apply, group, isProblem, instanceInTrouble } = require('../../frontend/instanceFilter');

const I = (name, status, extra = {}) => ({ id: name, name, status, ...extra });
const names = (r) => r.visible.map((i) => i.name);

const fleet = [
  I('zeta', 'exited'),
  I('alfa', 'running'),
  I('inst-10', 'running'),
  I('inst-2', 'running'),
  I('beta', 'created'),
  I('caida', 'dead'),
  I('pausada', 'paused'),
  I('anti', 'exited', { locked: { reason: 'x' } }),
];

test('groups: running/restarting/paused are active, the rest stopped', () => {
  for (const s of ['running', 'restarting', 'paused']) assert.strictEqual(group(s), 'active', s);
  for (const s of ['exited', 'created', 'dead', 'missing', 'removing', 'weird']) assert.strictEqual(group(s), 'stopped', s);
  assert.ok(isProblem('dead') && isProblem('missing') && isProblem('weird'));
  assert.ok(!isProblem('exited') && !isProblem('running'));
});

test('all: active first, then the ones in trouble, then the rest; natural alphabetical order', () => {
  const r = apply(fleet);
  assert.deepStrictEqual(names(r), ['alfa', 'inst-2', 'inst-10', 'pausada', 'caida', 'anti', 'beta', 'zeta']);
  assert.deepStrictEqual(r.counts, { all: 8, active: 4, stopped: 4 });
});

test('active hides the stopped ones but never one in trouble', () => {
  assert.deepStrictEqual(names(apply(fleet, { filter: 'active' })), ['alfa', 'inst-2', 'inst-10', 'pausada', 'caida']);
});

test('stopped hides the active ones, except one with a backup/restore in progress', () => {
  assert.deepStrictEqual(names(apply(fleet, { filter: 'stopped' })), ['caida', 'anti', 'beta', 'zeta']);
  assert.deepStrictEqual(names(apply(fleet, { filter: 'stopped', busyIds: new Set(['alfa']) })), ['alfa', 'caida', 'anti', 'beta', 'zeta']);
});

test('search by name, case-insensitive; the counts follow it', () => {
  const r = apply(fleet, { query: '  INST ' });
  assert.deepStrictEqual(names(r), ['inst-2', 'inst-10']);
  assert.deepStrictEqual(r.counts, { all: 2, active: 2, stopped: 0 });
  // A search hides even a pinned one: typing a name is asking for that one.
  assert.deepStrictEqual(names(apply(fleet, { query: 'alfa' })), ['alfa']);
});

test('hideLocked leaves out the locked ones, unless they are in trouble', () => {
  assert.ok(!names(apply(fleet, { hideLocked: true })).includes('anti'));
  const dead = [I('anti', 'dead', { locked: {} })];
  assert.deepStrictEqual(names(apply(dead, { hideLocked: true })), ['anti']);
});

test('#81: a wedged instance (status running) counts as in trouble -- pinned and ranked with trouble', () => {
  const wedged = I('rush', 'running', { health: { status: 'wedged', reasons: ['x'] } });
  const healthy = I('ok', 'running');
  assert.ok(instanceInTrouble(wedged));
  assert.ok(!instanceInTrouble(healthy));
  assert.ok(!instanceInTrouble(I('h', 'running', { health: { status: 'healthy' } })));
  // The 'stopped' filter still shows a wedged (running) instance, because it is pinned.
  assert.ok(names(apply([wedged], { filter: 'stopped' })).includes('rush'));
  // A locked wedged instance is not hidden by hideLocked.
  const lockedWedged = [I('rush', 'running', { locked: {}, health: { status: 'wedged' } })];
  assert.deepStrictEqual(names(apply(lockedWedged, { hideLocked: true })), ['rush']);
  // It ranks in the trouble group (1), ahead of a healthy stopped instance (2).
  const mixed = apply([I('z-stopped', 'exited'), wedged], {});
  assert.deepStrictEqual(mixed.visible.map((i) => i.name), ['rush', 'z-stopped']);
});

test('sort by port: ascending inside each rank group; a missing port sorts last; rank still wins', () => {
  const f = [
    I('bravo', 'running', { adbPort: 5703 }),
    I('alfa', 'running', { adbPort: 5701 }),
    I('charlie', 'running', { adbPort: 5702 }),
    I('noport', 'running'),                 // no adbPort -> last among the active ones
    I('down', 'dead', { adbPort: 5700 }),   // trouble -> ahead of the plain stopped one, whatever the port
    I('stopped', 'exited', { adbPort: 5699 }),
  ];
  assert.deepStrictEqual(names(apply(f, { sort: 'port' })),
    ['alfa', 'charlie', 'bravo', 'noport', 'down', 'stopped']);
  // For contrast, the same fleet by name (still rank-grouped the same way).
  assert.deepStrictEqual(names(apply(f, { sort: 'name' })),
    ['alfa', 'bravo', 'charlie', 'noport', 'down', 'stopped']);
});

test('sort defaults to name; equal ports break by name; an unknown sort falls back to name', () => {
  const f = [I('alfa', 'running', { adbPort: 5703 }), I('beta', 'running', { adbPort: 5701 })];
  assert.deepStrictEqual(names(apply(f)), names(apply(f, { sort: 'name' })));
  const tie = [I('yankee', 'running', { adbPort: 5700 }), I('xray', 'running', { adbPort: 5700 })];
  assert.deepStrictEqual(names(apply(tie, { sort: 'port' })), ['xray', 'yankee']);
  assert.deepStrictEqual(names(apply(fleet, { sort: 'bogus' })), names(apply(fleet, { sort: 'name' })));
});

test('an unknown filter value falls back to all; empty input is fine', () => {
  assert.strictEqual(apply(fleet, { filter: 'bogus' }).visible.length, 8);
  assert.deepStrictEqual(apply(null), { visible: [], counts: { all: 0, active: 0, stopped: 0 } });
});
