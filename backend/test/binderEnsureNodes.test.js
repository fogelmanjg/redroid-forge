'use strict';

// #70/#71 -- binderfs node creation delegates to the privileged helper when the local ioctl cannot
// be done (unprivileged forge). Local-first keeps a privileged forge unchanged.
const test = require('node:test');
const assert = require('node:assert/strict');
const binder = require('../src/lib/binder');

const NAMES = ['binder4', 'hwbinder4', 'vndbinder4'];

test('ensureBinderNodes: all nodes already present -> neither local nor helper is touched', async () => {
  let localCalls = 0;
  const helper = { binderEnsureNodes: async () => { throw new Error('helper should not be called'); } };
  const r = await binder.ensureBinderNodes(NAMES, {
    helper, existsSync: () => true, createLocal: () => { localCalls++; },
  });
  assert.equal(localCalls, 0);
  assert.deepEqual(r, { created: [], delegated: [] });
});

test('ensureBinderNodes: privileged (local ioctl works) -> creates locally, helper NOT consulted', async () => {
  const created = [];
  const helper = { binderEnsureNodes: async () => { throw new Error('helper should not be called'); } };
  const r = await binder.ensureBinderNodes(NAMES, {
    helper, existsSync: () => false, createLocal: (n) => created.push(n),
  });
  assert.deepEqual(created, NAMES);
  assert.deepEqual(r, { created: NAMES, delegated: [] });
});

test('ensureBinderNodes: unprivileged (local throws EPERM) -> delegates the missing set to the helper', async () => {
  const sent = [];
  const helper = { binderEnsureNodes: async (names) => { sent.push(...names); return { created: names, existing: [] }; } };
  const r = await binder.ensureBinderNodes(NAMES, {
    helper,
    existsSync: () => false,
    createLocal: () => { const e = new Error('EACCES'); throw e; },
  });
  assert.deepEqual(sent, NAMES);
  assert.deepEqual(r, { created: [], delegated: NAMES });
});

test('ensureBinderNodes: only the MISSING nodes are created/delegated', async () => {
  const sent = [];
  const helper = { binderEnsureNodes: async (names) => { sent.push(...names); return {}; } };
  await binder.ensureBinderNodes(NAMES, {
    helper,
    existsSync: (p) => p.endsWith('/binder4'), // only binder4 exists; hwbinder4/vndbinder4 are missing
    createLocal: () => { throw new Error('EPERM'); },
  });
  assert.deepEqual(sent, ['hwbinder4', 'vndbinder4']);
});

test('ensureBinderNodes: local fails AND helper unreachable -> one combined, actionable error', async () => {
  const helper = { binderEnsureNodes: async () => { const e = new Error('helper socket error: ENOENT'); e.code = 'HELPER_UNAVAILABLE'; throw e; } };
  await assert.rejects(
    binder.ensureBinderNodes(NAMES, { helper, existsSync: () => false, createLocal: () => { throw new Error('EPERM'); } }),
    /local ioctl failed.*helper could not do it either/s,
  );
});

test('binderBinds binderfs: returns the /dev/binderfs binds and routes creation through ensureBinderNodes', async () => {
  const created = [];
  const binds = await binder.binderBinds(4, {
    legacy: false, helper: {}, existsSync: () => false, createLocal: (n) => created.push(n),
  });
  assert.deepEqual(binds, [
    '/dev/binderfs/binder4:/dev/binder',
    '/dev/binderfs/hwbinder4:/dev/hwbinder',
    '/dev/binderfs/vndbinder4:/dev/vndbinder',
  ]);
  assert.deepEqual(created, ['binder4', 'hwbinder4', 'vndbinder4']);
});
