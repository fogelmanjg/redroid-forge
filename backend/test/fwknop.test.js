'use strict';

// #71 piece 1 -- fwknop.js is now a THIN CLIENT to the privileged helper (the rule building /
// config / iptables logic moved to fwknopFirewall.js + helper/fwknopDaemon.js, covered by their own
// tests). Here we only check the delegation and the graceful-degradation policy, with an injected
// fake helper (no socket, no iptables).
const test = require('node:test');
const assert = require('node:assert/strict');
const fwknop = require('../src/lib/fwknop');

function okHelper(overrides = {}) {
  const calls = [];
  const rec = (name) => async (arg) => { calls.push([name, arg]); return { ok: true, state: { open: true, sourceIp: '10.0.0.5', openUntil: 1 }, running: true, foreign: [], bypassing: [] }; };
  return {
    calls,
    fwknopdEnsure: rec('fwknopdEnsure'),
    fwRequireKnock: rec('fwRequireKnock'),
    fwUnrequireKnock: rec('fwUnrequireKnock'),
    fwOpenAdb: rec('fwOpenAdb'),
    fwState: rec('fwState'),
    fwStatus: rec('fwStatus'),
    fwDetectForeign: rec('fwDetectForeign'),
    fwDetectBypassing: rec('fwDetectBypassing'),
    ...overrides,
  };
}

const unavailable = () => { const e = new Error('helper socket error: ENOENT'); e.code = 'HELPER_UNAVAILABLE'; throw e; };

test('CHAIN_NAME is re-exported for Doctor messages', () => {
  assert.equal(fwknop.CHAIN_NAME, 'REDROID_FORGE_FWKNOP_INPUT');
});

test('status() reports the chain the helper actually uses', async () => {
  const helper = okHelper({ fwStatus: async () => ({ ok: true, running: true, provider: 'builtin', chain: 'RF_FWKNOP_PROD' }) });
  assert.deepEqual(await fwknop.status({ helper }), { running: true, provider: 'builtin', chain: 'RF_FWKNOP_PROD' });
});

test('status() falls back to the default chain when the helper omits it', async () => {
  const helper = okHelper({ fwStatus: async () => ({ ok: true, running: false }) });
  const s = await fwknop.status({ helper });
  assert.equal(s.running, false);
  assert.equal(s.chain, fwknop.CHAIN_NAME);
});

test('ensureGuardRules delegates to fw-require-knock', async () => {
  const helper = okHelper();
  await fwknop.ensureGuardRules('172.18.0.9', '100.73.0.50', 5560, { helper });
  assert.deepEqual(helper.calls[0], ['fwRequireKnock', { containerIp: '172.18.0.9', hostIp: '100.73.0.50', port: 5560 }]);
});

test('ensureGuardRules: helper unavailable is a loud warning, NOT a throw (start must not crash)', async () => {
  const helper = okHelper({ fwRequireKnock: unavailable });
  await assert.doesNotReject(fwknop.ensureGuardRules('172.18.0.9', '100.73.0.50', 5560, { helper }));
});

test('ensureGuardRules: a non-availability error DOES propagate', async () => {
  const helper = okHelper({ fwRequireKnock: async () => { throw new Error('helper refused: FW_BAD_REQUEST'); } });
  await assert.rejects(fwknop.ensureGuardRules('172.18.0.9', '100.73.0.50', 5560, { helper }), /refused/);
});

test('removeGuardRules delegates and tolerates an unavailable helper', async () => {
  const helper = okHelper();
  await fwknop.removeGuardRules('172.18.0.9', '100.73.0.50', 5560, { helper });
  assert.equal(helper.calls[0][0], 'fwUnrequireKnock');
  const down = okHelper({ fwUnrequireKnock: unavailable });
  await assert.doesNotReject(fwknop.removeGuardRules('172.18.0.9', '100.73.0.50', 5560, { helper: down }));
});

test('getState unwraps the helper state; unavailable -> closed (safe default)', async () => {
  const helper = okHelper();
  assert.deepEqual(await fwknop.getState('100.73.0.50', 5560, { helper }), { open: true, sourceIp: '10.0.0.5', openUntil: 1 });
  const down = okHelper({ fwState: unavailable });
  assert.deepEqual(await fwknop.getState('100.73.0.50', 5560, { helper: down }), { open: false });
});

test('requestAccess delegates to fw-open-adb and returns the state', async () => {
  const helper = okHelper();
  const state = await fwknop.requestAccess({ containerIp: '172.18.0.9', hostIp: '100.73.0.50', port: 5560, sourceIp: '10.0.0.5', seconds: 90 }, { helper });
  assert.deepEqual(helper.calls[0], ['fwOpenAdb', { containerIp: '172.18.0.9', hostIp: '100.73.0.50', port: 5560, sourceIp: '10.0.0.5', seconds: 90 }]);
  assert.equal(state.open, true);
});

test('requestAccess does NOT fail open: an unavailable helper propagates (the user asked to open)', async () => {
  const helper = okHelper({ fwOpenAdb: unavailable });
  await assert.rejects(fwknop.requestAccess({ containerIp: '172.18.0.9', hostIp: '100.73.0.50', port: 5560, sourceIp: '10.0.0.5', seconds: 90 }, { helper }),
    (e) => e.code === 'HELPER_UNAVAILABLE');
});

test('ensure/restart ask the helper to (re)render fwknopd for the current ADB range', async () => {
  const helper = okHelper();
  await fwknop.ensure({ helper });
  assert.equal(helper.calls[0][0], 'fwknopdEnsure');
  assert.ok(Number.isInteger(helper.calls[0][1].start) && Number.isInteger(helper.calls[0][1].end));
});

test('ensure: an unavailable helper is swallowed (never blocks startup / a settings save)', async () => {
  const helper = okHelper({ fwknopdEnsure: unavailable });
  await assert.doesNotReject(fwknop.ensure({ helper }));
});

test('Doctor-facing delegators unwrap their fields', async () => {
  const helper = okHelper({
    fwStatus: async () => ({ ok: true, running: true }),
    fwDetectForeign: async () => ({ ok: true, foreign: ['x'] }),
    fwDetectBypassing: async () => ({ ok: true, bypassing: ['y'] }),
  });
  assert.equal(await fwknop.isRunning({ helper }), true);
  assert.deepEqual(await fwknop.detectForeignFwknopd({ helper }), ['x']);
  assert.deepEqual(await fwknop.detectBypassingRules('172.18.0.9', { helper }), ['y']);
});
