// #59: framing policy (clickjacking).
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const SETTINGS_FILE = path.join(os.tmpdir(), `redroid-forge-test-frame-${process.pid}.json`);
process.env.REDROID_FORGE_SETTINGS_FILE = SETTINGS_FILE;
const settings = require('../src/lib/settings');
const fa = require('../src/lib/frameAncestors');
const { checkFrameAncestors } = require('../src/lib/doctor');

function fresh() { try { fs.unlinkSync(SETTINGS_FILE); } catch { /* none */ } }
test.after(() => { fresh(); });

test('parseEnv: unset -> null; "*" -> any; "self" -> self', () => {
  assert.equal(fa.parseEnv({}), null);
  assert.equal(fa.parseEnv({ REDROID_FORGE_FRAME_ANCESTORS: '  ' }), null);
  assert.equal(fa.parseEnv({ REDROID_FORGE_FRAME_ANCESTORS: '*' }).mode, 'any');
  assert.equal(fa.parseEnv({ REDROID_FORGE_FRAME_ANCESTORS: 'self' }).mode, 'self');
});

test('parseEnv: origin list, comma or space separated, trailing slash and case normalized', () => {
  const p = fa.parseEnv({ REDROID_FORGE_FRAME_ANCESTORS: 'self, https://Dash.Example.org/  https://*.lab.example:8443' });
  assert.equal(p.mode, 'list');
  assert.deepEqual(p.origins, ['https://dash.example.org', 'https://*.lab.example:8443']);
  assert.deepEqual(p.invalid, []);
});

test('parseEnv: entries that are not origins are dropped and reported, never put in the header', () => {
  const p = fa.parseEnv({ REDROID_FORGE_FRAME_ANCESTORS: "https://ok.example; script-src * dash.example.org" });
  assert.deepEqual(p.origins, []);
  assert.equal(p.mode, 'self');
  assert.ok(p.invalid.length >= 2);
  const h = fa.headersFor(p);
  assert.equal(h['Content-Security-Policy'], "frame-ancestors 'self'");
});

test('"*" in a list is not "any": only a lone "*" means any', () => {
  const p = fa.parseEnv({ REDROID_FORGE_FRAME_ANCESTORS: '* https://a.example' });
  assert.equal(p.mode, 'list');
  assert.deepEqual(p.origins, ['https://a.example']);
  assert.deepEqual(p.invalid, ['*']);
});

test('headersFor: self -> CSP + X-Frame-Options; list -> CSP only; any -> nothing', () => {
  assert.deepEqual(fa.headersFor({ mode: 'self', origins: [] }),
    { 'Content-Security-Policy': "frame-ancestors 'self'", 'X-Frame-Options': 'SAMEORIGIN' });
  assert.deepEqual(fa.headersFor({ mode: 'list', origins: ['https://a.example', 'https://b.example'] }),
    { 'Content-Security-Policy': "frame-ancestors 'self' https://a.example https://b.example" });
  assert.deepEqual(fa.headersFor({ mode: 'any', origins: [] }), {});
});

test('initDefault: new install -> only self; existing install -> legacy any; decided once', () => {
  fresh();
  assert.equal(fa.initDefault({ existing: () => false }), false);
  assert.equal(fa.policy({}).mode, 'self');
  assert.equal(fa.initDefault({ existing: () => true }), false, 'already decided, not re-evaluated');

  fresh();
  assert.equal(fa.initDefault({ existing: () => true }), true);
  assert.equal(settings.get().frameAnyOrigin, true);
  assert.equal(fa.policy({}).mode, 'any');
  assert.equal(fa.policy({}).source, 'settings');
});

test('the env always wins over the stored legacy default', () => {
  fresh();
  fa.initDefault({ existing: () => true });
  const p = fa.policy({ REDROID_FORGE_FRAME_ANCESTORS: 'https://dash.example.org' });
  assert.equal(p.mode, 'list');
  assert.equal(p.source, 'env');
});

test('middleware sets the headers on every response', () => {
  const set = {};
  const res = { setHeader: (k, v) => { set[k] = v; } };
  let called = false;
  fa.middleware({ REDROID_FORGE_FRAME_ANCESTORS: 'self' })({}, res, () => { called = true; });
  assert.ok(called);
  assert.equal(set['X-Frame-Options'], 'SAMEORIGIN');
});

test('Doctor: warns on legacy any, ok on self/list, warns on ignored entries', () => {
  const mk = (p) => ({ fa: { policy: () => ({ invalid: [], origins: [], ...p }) } });
  assert.equal(checkFrameAncestors(mk({ mode: 'any', source: 'settings' })).status, 'warn');
  assert.match(checkFrameAncestors(mk({ mode: 'any', source: 'settings' })).fix, /REDROID_FORGE_FRAME_ANCESTORS/);
  assert.equal(checkFrameAncestors(mk({ mode: 'self', source: 'settings' })).status, 'ok');
  assert.equal(checkFrameAncestors(mk({ mode: 'list', origins: ['https://a.example'], source: 'env' })).status, 'ok');
  assert.equal(checkFrameAncestors(mk({ mode: 'self', invalid: ['x'], source: 'env' })).status, 'warn');
});
