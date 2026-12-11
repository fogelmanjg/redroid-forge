// #70 unprivilegedLifecycle: identity, module split, payload assembly and the boot window.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
// PAYLOAD_ROOT is read at module load; point it at a writable temp dir before requiring, so the
// cleanupPayload test does not need (root-owned) backend/data/payloads.
process.env.REDROID_FORGE_PAYLOAD_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-payload-test-'));
// globalDefaultUnprivileged() reads settings.get().defaultUnprivileged first (then the env). Point
// settings at a dedicated temp file so these tests never see this host's real settings.json and can
// exercise the settings-vs-env precedence deterministically.
const SETTINGS_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rf-settings-test-')), 'settings.json');
process.env.REDROID_FORGE_SETTINGS_FILE = SETTINGS_FILE;
const ul = require('../src/lib/unprivilegedLifecycle');
const settings = require('../src/lib/settings');

test('cleanupPayload removes the instance payload dir and is a no-op when absent', () => {
  const id = `test-cleanup-${process.pid}`;
  const dir = ul.payloadDirFor(id);
  fs.mkdirSync(path.join(dir, 'system', 'lib64'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'system', 'lib64', 'x.so'), 'x');
  assert.equal(fs.existsSync(dir), true);
  ul.cleanupPayload(id);
  assert.equal(fs.existsSync(dir), false);
  assert.doesNotThrow(() => ul.cleanupPayload(id)); // already gone
  assert.doesNotThrow(() => ul.cleanupPayload(null)); // no id
});

test('isUnprivileged: pinned modes answer themselves, ignoring the global', () => {
  const prev = process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED;
  try {
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'true'; // global = unprivileged
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'privileged' }), false); // pin wins
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'false'; // global = privileged
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'unprivileged' }), true); // pin wins
  } finally { process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = prev; }
});

test("isUnprivileged: 'default' (and legacy/empty) defers to the global, read fresh each call", () => {
  const prev = process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED;
  try {
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'false';
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'default' }), false);
    assert.equal(ul.isUnprivileged({}), false);
    assert.equal(ul.isUnprivileged(null), false);
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'true';
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'default' }), true); // same instance, global flipped
    assert.equal(ul.isUnprivileged({}), true);
  } finally { process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = prev; }
});

test('globalDefaultUnprivileged: the UI setting wins over the env once set (even to false)', () => {
  const prevEnv = process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED;
  try {
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'true'; // env says unprivileged
    settings.update({ defaultUnprivileged: false }); // but the admin pinned privileged in the UI
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'default' }), false, 'UI false beats env true');
    settings.update({ defaultUnprivileged: true });
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'false';
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'default' }), true, 'UI true beats env false');
    settings.update({ defaultUnprivileged: null }); // cleared -> falls back to the env again
    assert.equal(ul.isUnprivileged({ unprivilegedMode: 'default' }), false, 'null falls back to env (false)');
  } finally {
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = prevEnv;
    settings.update({ defaultUnprivileged: null });
  }
});

test('isUnprivileged: a legacy record (bare unprivileged:true) is honoured as a pin', () => {
  const prev = process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED;
  try {
    process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = 'false'; // global = privileged
    assert.equal(ul.isUnprivileged({ unprivileged: true }), true); // still unprivileged
    assert.equal(ul.modeOf({ unprivileged: true }), 'unprivileged');
  } finally { process.env.REDROID_FORGE_DEFAULT_UNPRIVILEGED = prev; }
});

test('parseMode: the three words pass, undefined/null -> default, everything else throws 400', () => {
  assert.equal(ul.parseMode('privileged'), 'privileged');
  assert.equal(ul.parseMode('unprivileged'), 'unprivileged');
  assert.equal(ul.parseMode('default'), 'default');
  assert.equal(ul.parseMode(undefined), 'default');
  assert.equal(ul.parseMode(null), 'default');
  for (const bad of [true, false, 'on', 'off', 'yes', 1, 'Privileged', '']) {
    assert.throws(() => ul.parseMode(bad), (e) => e.httpStatus === 400, `should reject ${JSON.stringify(bad)}`);
  }
});

test('isActiveUnprivileged: reads the cached container flag, legacy falls back to the bare boolean', () => {
  assert.equal(ul.isActiveUnprivileged({ unprivilegedActive: true }), true);
  assert.equal(ul.isActiveUnprivileged({ unprivilegedActive: false }), false);
  assert.equal(ul.isActiveUnprivileged({ unprivileged: true }), true); // legacy record, no cached flag
  assert.equal(ul.isActiveUnprivileged({}), false);
  assert.equal(ul.isActiveUnprivileged(null), false);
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
    applyLimits: async (id, limits) => { order.push(`limits:${id}:${limits.memoryMb}`); },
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
