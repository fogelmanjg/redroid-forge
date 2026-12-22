'use strict';

// Consent-gated module artifact download (see moduleArtifacts.js). The caller runs
// ensureForModules() only AFTER the acceptance gate has passed, so these tests cover the download
// decision, checksum verification, idempotency, and that proprietary modules are never auto-fetched.

const test = require('node:test');
const assert = require('node:assert');
const crypto = require('node:crypto');

const ma = require('../src/lib/moduleArtifacts');

const BUF = Buffer.from('a fake artifact tarball');
const SHA = crypto.createHash('sha256').update(BUF).digest('hex');
const REG = {
  foo: {
    repo: 'owner/repo', tag: 'v1.2.3', asset: 'foo.tar.gz', sha256: SHA,
    envVar: 'FOO_DIR', defaultDir: '/cache/foo', marker: 'lib64',
  },
};

function fakeIo(existsFn) {
  const calls = [];
  return {
    calls,
    exists: existsFn,
    writeFile: (p) => calls.push(['writeFile', p]),
    rm: (p) => calls.push(['rm', p]),
    rename: (a, b) => calls.push(['rename', a, b]),
    extract: (tgz, dest) => calls.push(['extract', tgz, dest]),
  };
}

// ---- plan (pure) ----

test('plan: a module not in the registry is not-managed (gapps/arm stay bring-your-own)', () => {
  assert.strictEqual(ma.plan('gapps', { registry: REG, env: {}, exists: () => false }).action, 'not-managed');
});

test('plan: env override set -> env-provided, never auto-downloaded', () => {
  const p = ma.plan('foo', { registry: REG, env: { FOO_DIR: '/my/own' }, exists: () => false });
  assert.strictEqual(p.action, 'env-provided');
  assert.strictEqual(p.dir, '/my/own');
});

test('plan: marker present in default dir -> present (skip)', () => {
  const p = ma.plan('foo', { registry: REG, env: {}, exists: (x) => x === '/cache/foo/lib64' });
  assert.strictEqual(p.action, 'present');
});

test('plan: env unset and marker missing -> download, with the pinned url + sha256', () => {
  const p = ma.plan('foo', { registry: REG, env: {}, exists: () => false });
  assert.strictEqual(p.action, 'download');
  assert.strictEqual(p.url, 'https://github.com/owner/repo/releases/download/v1.2.3/foo.tar.gz');
  assert.strictEqual(p.sha256, SHA);
});

test('resolvedDir: env override wins, else the default cache dir', () => {
  assert.strictEqual(ma.resolvedDir('foo', { registry: REG, env: { FOO_DIR: '/x' } }), '/x');
  assert.strictEqual(ma.resolvedDir('foo', { registry: REG, env: {} }), '/cache/foo');
});

// ---- ensure ----

test('ensure: downloads, verifies checksum, extracts to .incoming then renames into place', async () => {
  const io = fakeIo(() => false);
  const res = await ma.ensure('foo', {
    registry: REG, env: {}, io, fetchAsset: async () => BUF, tmpdir: () => '/tmp',
  });
  assert.strictEqual(res.action, 'downloaded');
  assert.strictEqual(res.dir, '/cache/foo');
  // extracted to the incoming dir, then renamed onto the real dir
  const extract = io.calls.find((c) => c[0] === 'extract');
  assert.ok(extract && extract[2].startsWith('/cache/foo.incoming-'));
  const rename = io.calls.find((c) => c[0] === 'rename');
  assert.deepStrictEqual([rename[2]], ['/cache/foo']);
});

test('ensure: checksum mismatch throws and never extracts', async () => {
  const io = fakeIo(() => false);
  await assert.rejects(
    () => ma.ensure('foo', { registry: REG, env: {}, io, fetchAsset: async () => Buffer.from('tampered') }),
    /checksum mismatch/,
  );
  assert.ok(!io.calls.some((c) => c[0] === 'extract'), 'must not extract a bad download');
});

test('ensure: present -> no fetch, no extract', async () => {
  const io = fakeIo((x) => x === '/cache/foo/lib64');
  let fetched = false;
  const res = await ma.ensure('foo', { registry: REG, env: {}, io, fetchAsset: async () => { fetched = true; return BUF; } });
  assert.strictEqual(res.action, 'present');
  assert.strictEqual(fetched, false);
});

test('ensure: env-provided -> no fetch (never writes into a user-managed, read-only-mounted dir)', async () => {
  const io = fakeIo(() => false);
  let fetched = false;
  const res = await ma.ensure('foo', { registry: REG, env: { FOO_DIR: '/mine' }, io, fetchAsset: async () => { fetched = true; return BUF; } });
  assert.strictEqual(res.action, 'env-provided');
  assert.strictEqual(fetched, false);
});

test('ensure: a network failure is wrapped with the env var and the docs pointer', async () => {
  const io = fakeIo(() => false);
  await assert.rejects(
    () => ma.ensure('foo', { registry: REG, env: {}, io, fetchAsset: async () => { throw new Error('ENOTFOUND'); } }),
    (err) => /FOO_DIR/.test(err.message) && /MODULE-ARTIFACTS\.md/.test(err.message),
  );
});

test('ensureForModules: runs managed modules, silently skips unmanaged ones', async () => {
  const io = fakeIo(() => false);
  const results = await ma.ensureForModules(['foo', 'gapps', 'arm-translation'], {
    registry: REG, env: {}, io, fetchAsset: async () => BUF, tmpdir: () => '/tmp',
  });
  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].id, 'foo');
});

// ---- the real REGISTRY ----

test('REGISTRY: proprietary modules are never auto-downloadable', () => {
  assert.ok(!('gapps' in ma.REGISTRY));
  assert.ok(!('arm-translation' in ma.REGISTRY));
});

test('REGISTRY: every shareable artifact module is present with a 64-hex sha256', () => {
  for (const id of ['hwenc', 'hwdec', 'nvenc', 'venus3d', 'wifi-interno', 'wifi-interno-virtwifi']) {
    const e = ma.REGISTRY[id];
    assert.ok(e, `${id} must be in the registry`);
    assert.match(e.sha256, /^[0-9a-f]{64}$/, `${id} needs a sha256`);
    assert.ok(e.repo && e.tag && e.asset && e.envVar && e.defaultDir && e.marker, `${id} fully specified`);
  }
  // hwdec shares hwenc's dir + asset.
  assert.strictEqual(ma.REGISTRY.hwdec.defaultDir, ma.REGISTRY.hwenc.defaultDir);
  assert.strictEqual(ma.REGISTRY.hwdec.asset, ma.REGISTRY.hwenc.asset);
});
