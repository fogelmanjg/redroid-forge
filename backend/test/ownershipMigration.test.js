'use strict';

// #71 piece 2 -- the ownership-label migrator: recreate only the instances whose container is not
// yet owned-by-label for this forge, preserving running/stopped state.
const test = require('node:test');
const assert = require('node:assert/strict');
const { migrate } = require('../src/lib/ownershipMigration');

function inspectMap(map) {
  return async (id) => { if (!(id in map)) { throw new Error('no such container'); } return map[id]; };
}

test('recreates only unlabelled containers; skips labelled ones and container-less instances', async () => {
  const instances = [
    { id: 'a', name: 'alpha', containerId: 'ca' }, // labelled -> skip
    { id: 'b', name: 'beta', containerId: 'cb' }, // unlabelled, running -> migrate
    { id: 'c', name: 'gamma', containerId: 'cc' }, // unlabelled, stopped -> migrate + stop
    { id: 'd', name: 'delta', containerId: null }, // no container -> skip
    { id: 'e', name: 'eps', containerId: 'gone' }, // container vanished -> skip
  ];
  const inspect = inspectMap({
    ca: { Config: { Labels: { 'redroid-forge.owned': '1' } }, State: { Running: true } },
    cb: { Config: { Labels: {} }, State: { Running: true } },
    cc: { Config: { Labels: {} }, State: { Running: false } },
  });
  const recreated = [];
  const stopped = [];
  const report = await migrate({
    instances,
    inspect,
    recreate: async (inst) => { recreated.push(inst.id); return inst; },
    stop: async (inst) => { stopped.push(inst.id); },
    ownerId: '',
  });
  assert.deepEqual(recreated.sort(), ['b', 'c']);
  assert.deepEqual(stopped, ['c']); // only the one that was stopped before
  assert.deepEqual(report.migrated.map((m) => m.id).sort(), ['b', 'c']);
  assert.equal(report.skipped.length, 3);
});

test('an owner id makes an owned-but-unowned-by-us container need migration', async () => {
  const report = await migrate({
    instances: [{ id: 'x', name: 'x', containerId: 'cx' }],
    inspect: inspectMap({ cx: { Config: { Labels: { 'redroid-forge.owned': '1' } }, State: { Running: false } } }),
    recreate: async (inst) => inst,
    stop: async () => {},
    ownerId: 'dev',
  });
  assert.equal(report.migrated.length, 1); // owned, but no owner id yet -> recreate to stamp it
});

test('a recreate failure is captured, not thrown', async () => {
  const report = await migrate({
    instances: [{ id: 'x', name: 'x', containerId: 'cx' }],
    inspect: inspectMap({ cx: { Config: { Labels: {} }, State: { Running: true } } }),
    recreate: async () => { throw new Error('boom'); },
    stop: async () => {},
    ownerId: '',
  });
  assert.equal(report.errors.length, 1);
  assert.match(report.errors[0].error, /boom/);
});
