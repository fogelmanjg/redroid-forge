'use strict';

// #58: API tokens (lib/apiTokens.js), their use in auth.js, and the loopback trust transition
// (lib/loopbackTrust.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const apiTokens = require('../src/lib/apiTokens');

function tmp(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'apitok-')), name);
}

test('create: returns the plain token once, stores only its hash, owner-only file', () => {
  const file = tmp('api-tokens.json');
  const { token, record } = apiTokens.create({ ownerId: 'u1', ownerUsername: 'alice', name: 'sesiones prod' }, file);
  assert.match(token, /^rft_[A-Za-z0-9_-]{43}$/);
  assert.equal(record.readOnly, true, 'read-only by default');
  assert.equal(record.hash, undefined, 'the public record never carries the hash');
  const raw = fs.readFileSync(file, 'utf-8');
  assert.equal(raw.includes(token), false, 'the plain token is never written');
  assert.equal(raw.includes(apiTokens.hashToken(token)), true);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('create: validates the name, rejects duplicates per owner and past expiries', () => {
  const file = tmp('api-tokens.json');
  assert.throws(() => apiTokens.create({ ownerId: 'u1', name: '' }, file), /Name/);
  assert.throws(() => apiTokens.create({ ownerId: 'u1', name: 'x'.repeat(65) }, file), /Name/);
  assert.throws(() => apiTokens.create({ ownerId: 'u1', name: 'bad;name' }, file), /Name/);
  assert.throws(() => apiTokens.create({ name: 'n' }, file), /owner/);
  apiTokens.create({ ownerId: 'u1', name: 'dup' }, file);
  assert.throws(() => apiTokens.create({ ownerId: 'u1', name: 'dup' }, file), /already/);
  apiTokens.create({ ownerId: 'u2', name: 'dup' }, file); // another owner may reuse the name
  assert.throws(() => apiTokens.create({ ownerId: 'u1', name: 'old', expiresAt: 1000, now: 2000 }, file), /future/);
});

test('verify: right token -> record; wrong, malformed, expired or revoked -> null', () => {
  const file = tmp('api-tokens.json');
  const { token, record } = apiTokens.create({ ownerId: 'u1', name: 'a', expiresAt: 10_000, now: 1_000 }, file);
  assert.equal(apiTokens.verify(token, { now: 5_000, file }).id, record.id);
  assert.equal(apiTokens.verify(`${token}x`, { now: 5_000, file }), null);
  assert.equal(apiTokens.verify('not-a-token', { now: 5_000, file }), null);
  assert.equal(apiTokens.verify(undefined, { now: 5_000, file }), null);
  assert.equal(apiTokens.verify(token, { now: 10_000, file }), null, 'expired at its expiry instant');
  assert.equal(apiTokens.revoke(record.id, file), true);
  assert.equal(apiTokens.verify(token, { now: 5_000, file }), null);
  assert.equal(apiTokens.revoke(record.id, file), false);
});

test('verify: records lastUsedAt, at most once a minute', () => {
  const file = tmp('api-tokens.json');
  const { token, record } = apiTokens.create({ ownerId: 'u9', name: 'touch' }, file);
  apiTokens.verify(token, { now: 1_000_000, file });
  assert.equal(apiTokens.findById(record.id, file).lastUsedAt, 1_000_000);
  apiTokens.verify(token, { now: 1_030_000, file });
  assert.equal(apiTokens.findById(record.id, file).lastUsedAt, 1_000_000, 'not rewritten within the minute');
  apiTokens.verify(token, { now: 1_061_000, file });
  assert.equal(apiTokens.findById(record.id, file).lastUsedAt, 1_061_000);
});

test('revokeAllOf: removes every token of one account only', () => {
  const file = tmp('api-tokens.json');
  apiTokens.create({ ownerId: 'u1', name: 'a' }, file);
  apiTokens.create({ ownerId: 'u1', name: 'b' }, file);
  apiTokens.create({ ownerId: 'u2', name: 'c' }, file);
  assert.equal(apiTokens.revokeAllOf('u1', file), 2);
  assert.deepEqual(apiTokens.list(file).map((t) => t.ownerId), ['u2']);
});

test('readBearer: only a well-formed Bearer header', () => {
  assert.equal(apiTokens.readBearer({ headers: { authorization: 'Bearer rft_abc' } }), 'rft_abc');
  assert.equal(apiTokens.readBearer({ headers: { authorization: 'bearer   rft_abc  ' } }), 'rft_abc');
  assert.equal(apiTokens.readBearer({ headers: { authorization: 'Basic xyz' } }), undefined);
  assert.equal(apiTokens.readBearer({ headers: {} }), undefined);
});

// ---- through auth.js ----

const SETTINGS = path.join(os.tmpdir(), `redroid-forge-apitok-settings-${process.pid}.json`);

function freshAuth(mode) {
  const keep = ['REDROID_FORGE_AUTH', 'REDROID_FORGE_LOCAL_ADMIN_USER', 'REDROID_FORGE_LOCAL_ADMIN_PASSWORD', 'REDROID_FORGE_SETTINGS_FILE'];
  const prev = Object.fromEntries(keep.map((k) => [k, process.env[k]]));
  process.env.REDROID_FORGE_AUTH = mode;
  process.env.REDROID_FORGE_LOCAL_ADMIN_USER = 'test-admin';
  process.env.REDROID_FORGE_LOCAL_ADMIN_PASSWORD = 'test-password';
  process.env.REDROID_FORGE_SETTINGS_FILE = SETTINGS;
  delete require.cache[require.resolve('../src/lib/auth')];
  const auth = require('../src/lib/auth');
  for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return auth;
}

function mockRes() {
  const calls = {};
  return { status(c) { calls.status = c; return this; }, json(b) { calls.json = b; return this; }, _calls: calls };
}

function withTokens(t, tokens) {
  t.mock.method(apiTokens, 'verify', (plain) => tokens[plain] || null);
}

test('auth: a token acts as its owner with the owner\'s CURRENT role', (t) => {
  const auth = freshAuth('local');
  withTokens(t, { rft_ok: { id: 't1', name: 'tool', ownerId: 'u1', readOnly: false } });
  let role = 'operator';
  t.mock.method(require('../src/lib/userStore'), 'findById', (id) => (id === 'u1' ? { id: 'u1', role, username: 'alice' } : undefined));
  const req = { method: 'POST', headers: { authorization: 'Bearer rft_ok' }, ip: '192.168.1.5' };
  auth.attachUser(req, mockRes(), () => {});
  assert.deepEqual(req.user, { id: 'u1', role: 'operator', username: 'alice', viaToken: { id: 't1', name: 'tool', readOnly: false } });
  role = 'viewer';
  const req2 = { method: 'GET', headers: { authorization: 'Bearer rft_ok' } };
  auth.attachUser(req2, mockRes(), () => {});
  assert.equal(req2.user.role, 'viewer', 'a demoted account demotes its tokens at once');
});

test('auth: a token of a deleted account, or an unknown token, is "not logged in" (no fallback)', (t) => {
  const auth = freshAuth('local');
  withTokens(t, { rft_orphan: { id: 't2', name: 'x', ownerId: 'gone', readOnly: true } });
  t.mock.method(require('../src/lib/userStore'), 'findById', () => undefined);
  t.mock.method(require('../src/lib/roleAssignments'), 'findByExternalId', () => undefined);
  for (const bearer of ['rft_orphan', 'rft_unknown']) {
    // even from loopback with the legacy trust on: an explicit token always decides
    const prev = process.env.REDROID_FORGE_TRUST_LOOPBACK;
    process.env.REDROID_FORGE_TRUST_LOOPBACK = '1';
    const req = { method: 'GET', headers: { authorization: `Bearer ${bearer}` }, ip: '127.0.0.1' };
    auth.attachUser(req, mockRes(), () => {});
    if (prev === undefined) delete process.env.REDROID_FORGE_TRUST_LOOPBACK; else process.env.REDROID_FORGE_TRUST_LOOPBACK = prev;
    assert.equal(req.user, undefined, bearer);
  }
});

test('auth: a read-only token can read, cannot write, and never opens a WebSocket', (t) => {
  const auth = freshAuth('local');
  withTokens(t, { rft_ro: { id: 't3', name: 'monitor', ownerId: 'u1', readOnly: true } });
  t.mock.method(require('../src/lib/userStore'), 'findById', () => ({ id: 'u1', role: 'admin', username: 'root' }));
  const get = { method: 'GET', headers: { authorization: 'Bearer rft_ro' } };
  let next = false;
  auth.attachUser(get, mockRes(), () => { next = true; });
  assert.equal(next, true);
  assert.equal(get.user.role, 'admin');

  const post = { method: 'POST', headers: { authorization: 'Bearer rft_ro' } };
  const res = mockRes();
  next = false;
  auth.attachUser(post, res, () => { next = true; });
  assert.equal(next, false);
  assert.equal(res._calls.status, 403);
  assert.match(res._calls.json.error, /read-only/);

  const ws = { method: 'GET', headers: { authorization: 'Bearer rft_ro', upgrade: 'websocket' } };
  assert.equal(auth.resolveUser(ws), undefined);
});

test('auth: in "none" mode a Bearer header changes nothing', () => {
  const auth = freshAuth('none');
  const req = { method: 'POST', headers: { authorization: 'Bearer rft_whatever' } };
  auth.attachUser(req, mockRes(), () => {});
  assert.deepEqual(req.user, { id: null, role: 'admin', username: null });
});

// ---- loopback trust transition ----

test('loopbackTrust.initDefault: existing install keeps it on, a new one starts off, decided once', () => {
  const prev = process.env.REDROID_FORGE_SETTINGS_FILE;
  const lt = require('../src/lib/loopbackTrust');
  try {
    process.env.REDROID_FORGE_SETTINGS_FILE = tmp('settings.json');
    assert.equal(lt.initDefault({ existing: () => true }), true);
    assert.equal(lt.initDefault({ existing: () => false }), true, 'already decided: not re-decided');
    process.env.REDROID_FORGE_SETTINGS_FILE = tmp('settings.json');
    assert.equal(lt.initDefault({ existing: () => false }), false);
    const prevEnv = process.env.REDROID_FORGE_TRUST_LOOPBACK;
    process.env.REDROID_FORGE_TRUST_LOOPBACK = '1';
    assert.equal(lt.enabled(), true, '.env wins over the stored setting');
    assert.equal(lt.source(), 'env');
    if (prevEnv === undefined) delete process.env.REDROID_FORGE_TRUST_LOOPBACK; else process.env.REDROID_FORGE_TRUST_LOOPBACK = prevEnv;
    assert.equal(lt.enabled(), false);
    lt.set(true);
    assert.equal(lt.enabled(), true);
  } finally {
    if (prev === undefined) delete process.env.REDROID_FORGE_SETTINGS_FILE; else process.env.REDROID_FORGE_SETTINGS_FILE = prev;
  }
});

test('loopbackTrust.looksLikeExistingInstall: any non-empty store, or an auth mode set', () => {
  const lt = require('../src/lib/loopbackTrust');
  const prev = process.env.REDROID_FORGE_SETTINGS_FILE;
  try {
    const dir = path.dirname(tmp('x'));
    process.env.REDROID_FORGE_SETTINGS_FILE = path.join(dir, 'settings.json');
    assert.equal(lt.looksLikeExistingInstall(dir), false);
    fs.writeFileSync(path.join(dir, 'instances.json'), '[]');
    assert.equal(lt.looksLikeExistingInstall(dir), false, 'an empty store is not evidence');
    fs.writeFileSync(path.join(dir, 'instances.json'), '[{"id":"a"}]');
    assert.equal(lt.looksLikeExistingInstall(dir), true);
  } finally {
    if (prev === undefined) delete process.env.REDROID_FORGE_SETTINGS_FILE; else process.env.REDROID_FORGE_SETTINGS_FILE = prev;
  }
});

test('doctor: loopback-trust check warns only while it is on and login is on', () => {
  const { checkLoopbackTrust } = require('../src/lib/doctor');
  const on = { enabled: () => true, source: () => 'settings' };
  const off = { enabled: () => false, source: () => 'settings' };
  assert.equal(checkLoopbackTrust({ authMode: 'none', trust: on }).status, 'ok');
  assert.equal(checkLoopbackTrust({ authMode: 'both', trust: off }).status, 'ok');
  const w = checkLoopbackTrust({ authMode: 'both', trust: on });
  assert.equal(w.status, 'warn');
  assert.match(w.fix, /API token/);
  assert.match(checkLoopbackTrust({ authMode: 'local', trust: { enabled: () => true, source: () => 'env' } }).fix, /REDROID_FORGE_TRUST_LOOPBACK=0/);
});

test('doctor: authentication check warns only under no-login ("none") mode', () => {
  const { checkAuthentication } = require('../src/lib/doctor');
  for (const mode of ['local', 'oidc', 'both']) {
    const ok = checkAuthentication({ authMode: mode });
    assert.equal(ok.status, 'ok');
    assert.match(ok.detail, new RegExp(mode));
  }
  const w = checkAuthentication({ authMode: 'none' });
  assert.equal(w.status, 'warn');
  assert.match(w.detail, /full admin access/);
  assert.match(w.fix, /setup wizard/);
});
