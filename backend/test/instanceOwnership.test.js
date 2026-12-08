// #69: removing an identity also removes it from the instances it owned or created; ids removed
// before the fix are found by the Doctor and cleaned on request.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const http = require('http');
const own = require('../src/lib/instanceOwnership');
const store = require('../src/lib/store');
const userStore = require('../src/lib/userStore');
const roleAssignments = require('../src/lib/roleAssignments');
const doctor = require('../src/lib/doctor');

const sample = () => [
  { id: 'i1', name: 'shared', ownerId: ['admin', 'gone'], createdId: 'admin' },
  { id: 'i2', name: 'only-gone', ownerId: ['gone'], createdId: 'gone' },
  { id: 'i3', name: 'created-only', ownerId: ['ana'], createdId: 'gone' },
  { id: 'i4', name: 'untouched', ownerId: ['ana'], createdId: 'ana' },
];

test('plan: out of every owner list; an instance left with no owner and the quota go to the heir', () => {
  const changes = own.plan(sample(), ['gone'], 'admin');
  assert.deepStrictEqual(changes.map((c) => [c.name, c.ownerId, c.createdId, c.leftWithoutOwner, c.wasCreator]), [
    ['shared', ['admin'], 'admin', false, false],
    ['only-gone', ['admin'], 'admin', true, true],
    ['created-only', ['ana'], 'admin', false, true],
  ]);
});

test('plan: with no heir ("none" mode) an ownerless instance keeps an empty list and no creator', () => {
  const [c] = own.plan([{ id: 'i2', name: 'only-gone', ownerId: ['gone'], createdId: 'gone' }], ['gone'], null);
  assert.deepStrictEqual([c.ownerId, c.createdId], [[], null]);
});

test('forget: writes once, only when something changed, and reports without the new values', () => {
  let all = sample();
  let writes = 0;
  const io = { list: () => all, write: (x) => { writes++; all = x; } };
  const out = own.forget(['gone'], 'admin', io);
  assert.strictEqual(writes, 1);
  assert.deepStrictEqual(out.map((c) => c.name), ['shared', 'only-gone', 'created-only']);
  assert.ok(!('ownerId' in out[0]));
  assert.deepStrictEqual(all.find((i) => i.id === 'i2').ownerId, ['admin']);
  assert.deepStrictEqual(own.forget(['nobody'], 'admin', io), []);
  assert.strictEqual(writes, 1, 'nothing to change: nothing written');
});

test('orphans: only ids that match no identity, with the instances that name them', () => {
  const known = new Set(['admin', 'ana']);
  assert.deepStrictEqual(own.orphans(sample(), (id) => known.has(id)), [
    { id: 'gone', instances: ['shared', 'only-gone', 'created-only'] },
  ]);
});

test('identityExists: local accounts and OIDC identities count in any auth mode', (t) => {
  t.mock.method(userStore, 'findById', (id) => (id === 'u1' ? { id } : undefined));
  t.mock.method(roleAssignments, 'findByExternalId', (id) => (id === 'google:7' ? { externalId: id, role: null } : undefined));
  assert.ok(own.identityExists('u1'));
  assert.ok(own.identityExists('google:7'), 'seen but still pending is still an identity');
  assert.ok(!own.identityExists('27942007-gone'));
});

test('Doctor: warns about removed identities and offers the cleanup; nothing in "none" mode', () => {
  const list = () => sample();
  const isKnown = (id) => id === 'admin' || id === 'ana';
  const r = doctor.checkInstanceOwners({ list, isKnown, authMode: 'both' });
  assert.strictEqual(r.status, 'warn');
  assert.match(r.detail, /only-gone/);
  assert.strictEqual(r.actions[0].path, '/auth/identities/orphans/forget');
  assert.strictEqual(doctor.checkInstanceOwners({ list, isKnown: () => true, authMode: 'both' }).status, 'ok');
  assert.strictEqual(doctor.checkInstanceOwners({ list, isKnown, authMode: 'none' }).status, 'ok');
});

test('routes: DELETE removes the identity from its instances; preview and orphan cleanup', async (t) => {
  const express = require('express');
  const prev = { a: process.env.REDROID_FORGE_AUTH, s: process.env.REDROID_FORGE_SETTINGS_FILE, u: process.env.REDROID_FORGE_LOCAL_ADMIN_USER, p: process.env.REDROID_FORGE_LOCAL_ADMIN_PASSWORD };
  // "both" needs a way in (a local admin or a provider), or auth.js falls back to "none"
  Object.assign(process.env, { REDROID_FORGE_AUTH: 'both', REDROID_FORGE_SETTINGS_FILE: path.join(os.tmpdir(), `rf-69-settings-${process.pid}.json`), REDROID_FORGE_LOCAL_ADMIN_USER: 'x', REDROID_FORGE_LOCAL_ADMIN_PASSWORD: 'yyyyyyyy' });
  delete require.cache[require.resolve('../src/lib/auth')];
  delete require.cache[require.resolve('../src/routes/auth')];
  let all = sample();
  t.mock.method(store, 'readAll', () => all);
  t.mock.method(store, 'writeAll', (x) => { all = x; });
  const users = new Map([['admin', { id: 'admin', role: 'admin', username: 'admin' }], ['ana', { id: 'ana', role: 'operator', username: 'ana' }], ['gone', { id: 'gone', role: 'operator', username: 'gone' }]]);
  t.mock.method(userStore, 'findById', (id) => users.get(id));
  t.mock.method(userStore, 'deleteUser', (id) => { users.delete(id); });
  t.mock.method(roleAssignments, 'findByExternalId', () => undefined);
  const routes = require('../src/routes/auth');
  const app = express();
  app.use(express.json());
  app.use((rq, rs, next) => { rq.user = users.get('admin'); next(); });
  app.use('/api/auth', routes);
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const call = (method, p) => new Promise((resolve, reject) => {
    const req = http.request({ port: server.address().port, path: `/api/auth${p}`, method }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => resolve({ status: res.status || res.statusCode, body: b ? JSON.parse(b) : null }));
    });
    req.on('error', reject); req.end();
  });
  try {
    const preview = await call('GET', '/identities/gone/instances');
    assert.deepStrictEqual(preview.body.map((c) => c.name), ['shared', 'only-gone', 'created-only']);
    assert.deepStrictEqual(all.find((i) => i.id === 'i2').ownerId, ['gone'], 'the preview changes nothing');

    const del = await call('DELETE', '/identities/gone');
    assert.strictEqual(del.status, 200);
    assert.deepStrictEqual(del.body.instances.map((c) => c.name), ['shared', 'only-gone', 'created-only']);
    assert.ok(!JSON.stringify(all).includes('"gone"'));
    assert.deepStrictEqual(all.find((i) => i.id === 'i2').ownerId, ['admin']);

    // an id removed before the fix: still in an instance, matching no identity
    all.push({ id: 'i5', name: 'old-orphan', ownerId: ['ana', 'ghost'], createdId: 'ghost' });
    const clean = await call('POST', '/identities/orphans/forget');
    assert.strictEqual(clean.body.ids, 1);
    assert.deepStrictEqual(all.find((i) => i.id === 'i5'), { id: 'i5', name: 'old-orphan', ownerId: ['ana'], createdId: 'admin' });
    assert.deepStrictEqual(all.find((i) => i.id === 'i4').ownerId, ['ana'], 'known identities are never touched');
  } finally {
    server.close();
    for (const [k, v] of Object.entries({ REDROID_FORGE_AUTH: prev.a, REDROID_FORGE_SETTINGS_FILE: prev.s, REDROID_FORGE_LOCAL_ADMIN_USER: prev.u, REDROID_FORGE_LOCAL_ADMIN_PASSWORD: prev.p })) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    delete require.cache[require.resolve('../src/lib/auth')];
    delete require.cache[require.resolve('../src/routes/auth')];
  }
});
