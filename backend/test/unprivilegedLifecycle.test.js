// #70 unprivilegedLifecycle: identity, module split, payload assembly and the boot window.
const test = require('node:test');
const assert = require('node:assert/strict');
const ul = require('../src/lib/unprivilegedLifecycle');

test('isUnprivileged reflects the instance flag', () => {
  assert.equal(ul.isUnprivileged({ unprivileged: true }), true);
  assert.equal(ul.isUnprivileged({ unprivileged: false }), false);
  assert.equal(ul.isUnprivileged({}), false);
  assert.equal(ul.isUnprivileged(null), false);
});

test('newSandboxId is hex with no dashes (so the slice path stays one clean level)', () => {
  for (let i = 0; i < 20; i++) {
    const id = ul.newSandboxId();
    assert.match(id, /^[0-9a-f]+$/);
    assert.ok(!id.includes('-'));
  }
  assert.notEqual(ul.newSandboxId(), ul.newSandboxId());
});

test('splitModules separates /system payload modules from /vendor injectors', () => {
  const { payloadIds, injectIds } = ul.splitModules(['arm-translation', 'hwenc', 'gapps', 'redroid-gralloc-fix']);
  assert.deepEqual(payloadIds, ['arm-translation', 'gapps']);
  assert.deepEqual(injectIds, ['hwenc', 'redroid-gralloc-fix']);
});

test('splitModules on an empty/undefined list is empty', () => {
  assert.deepEqual(ul.splitModules(), { payloadIds: [], injectIds: [] });
  assert.deepEqual(ul.splitModules([]), { payloadIds: [], injectIds: [] });
});

test('ensurePayload returns null when there are no payload modules (no assembly)', async () => {
  let assembled = false;
  const deps = {
    payloadAssembly: {
      hasPayload: () => false,
      assemble: async () => { assembled = true; },
    },
  };
  const dir = await ul.ensurePayload('abc123', ['hwenc'], {}, deps);
  assert.equal(dir, null);
  assert.equal(assembled, false);
});

test('ensurePayload assembles only the payload ids into the per-instance dir', async () => {
  const calls = [];
  const deps = {
    payloadAssembly: {
      hasPayload: (ids) => ids.some((id) => id === 'gapps' || id === 'arm-translation'),
      assemble: async (ids, dir, ctx) => { calls.push({ ids, dir, ctx }); },
    },
    payloadDirFor: (id) => `/payloads/${id}`,
  };
  const dir = await ul.ensurePayload('deadbeef', ['gapps', 'hwenc'], { androidVersion: 15 }, deps);
  assert.equal(dir, '/payloads/deadbeef');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].ids, ['gapps']); // hwenc excluded -- it is a /vendor injector
  assert.equal(calls[0].ctx.androidVersion, 15);
});

test('withBootWindow: reserves loops, runs fn with the rules, then writes slice limits -- in order', async () => {
  const order = [];
  const deps = {
    bootQueue: { runExclusive: async (fn) => fn() },
    loopReservation: { reserve: async () => { order.push('reserve'); return { minors: [8, 9], rules: ['b 7:8 rmw', 'b 7:9 rmw'] }; } },
    instanceCgroup: { applyLimits: async (id, limits) => { order.push(`limits:${id}:${limits.memoryMb}`); } },
  };
  let seenRules;
  const result = await ul.withBootWindow(
    { sandboxId: 'cab6963b', label: 'create x', limits: { memoryMb: 4096, cpusetCpus: '4,5' } },
    async (rules) => { order.push('fn'); seenRules = rules; return 'started'; },
    deps,
  );
  assert.equal(result, 'started');
  assert.deepEqual(seenRules, ['b 7:8 rmw', 'b 7:9 rmw']);
  assert.deepEqual(order, ['reserve', 'fn', 'limits:cab6963b:4096']);
});
