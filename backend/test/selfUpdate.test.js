// #33 / #71 piece 2: update / rebuild / recreate the forge from its own UI, now brokered by the
// privileged helper (the forge no longer starts a socket-mounting child container).
const test = require('node:test');
const assert = require('node:assert/strict');
const su = require('../src/lib/selfUpdate');

test('update is offered only on a release tag; rebuild and recreate always', () => {
  assert.deepEqual(su.allowedActions({ tag: 'v1.0.1', branch: '' }), { update: true, rebuild: true, recreate: true });
  assert.equal(su.allowedActions({ tag: 'v1.1.0-rc.1' }).update, true);
  assert.equal(su.allowedActions({ tag: '', branch: 'main' }).update, false);
  assert.equal(su.allowedActions({ tag: 'my-local-tag' }).update, false);
  assert.equal(su.allowedActions(null).update, false);
});

test('context comes from the helper (which reads the forge container compose labels)', async () => {
  const helper = {
    selfUpdateContext: async () => ({ ok: true, context: { container: 'redroid-forge-prod', imageId: 'sha256:abc', image: 'img', workingDir: '/home/u/redroid-forge-prod', project: 'redroid-forge-prod', configFiles: '/home/u/redroid-forge-prod/docker-compose.yml', service: 'redroid-forge' } }),
  };
  const ctx = await su.context({ helper });
  assert.equal(ctx.container, 'redroid-forge-prod');
  assert.equal(ctx.workingDir, '/home/u/redroid-forge-prod');
  assert.equal(ctx.imageId, 'sha256:abc');
  assert.ok(ctx.port); // the forge adds its own PORT
  // not a compose container -> null
  assert.equal(await su.context({ helper: { selfUpdateContext: async () => ({ ok: true, context: null }) } }), null);
});

test('context propagates a helper-unreachable error (overview turns it into available:false)', async () => {
  const helper = { selfUpdateContext: async () => { const e = new Error('helper down'); e.code = 'HELPER_UNAVAILABLE'; throw e; } };
  await assert.rejects(su.context({ helper }), /helper down/);
});

test('start refuses a bad action or a non-release tag before touching the helper', async () => {
  await assert.rejects(su.start({}, { action: 'rm' }), (e) => e.httpStatus === 400);
  await assert.rejects(su.start({}, { action: 'update', tag: 'main; rm -rf /' }), (e) => e.httpStatus === 400);
});

test('start refuses when a self-update is already running', async () => {
  const helper = { selfUpdateRunning: async () => ({ ok: true, running: true }) };
  await assert.rejects(
    su.start({ container: 'redroid-forge', port: '8099' }, { action: 'recreate', helper }),
    (e) => e.httpStatus === 409,
  );
});

test('start (recreate) delegates to the helper once the pre-checks pass', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'su-'));
  const calls = [];
  const helper = {
    selfUpdateRunning: async () => ({ ok: true, running: false }),
    selfUpdateStart: async (req) => { calls.push(req); return { ok: true, started: true }; },
  };
  const r = await su.start({ container: 'redroid-forge', port: '8099' }, { action: 'recreate', helper, dataDir });
  assert.equal(r.started, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].container, 'redroid-forge');
  assert.equal(calls[0].action, 'recreate');
  assert.ok(calls[0].logName.endsWith('-recreate.log'));
});
