'use strict';

const test = require('node:test');
const assert = require('node:assert');

const sc = require('../src/lib/vaapiSidecar');

const ME = 'redroid-forge';

test('decide: no container and nobody on the socket -> create', () => {
  assert.strictEqual(sc.decide({ container: null, socketAnswers: false, mine: 'a', me: ME }), 'create');
});

test('decide: no container but a daemon answers (older in-process forge) -> adopt it, never replace', () => {
  assert.strictEqual(sc.decide({ container: null, socketAnswers: true, mine: 'a', me: ME }), 'adopt-legacy');
});

test('decide: running with the same fingerprint -> reuse (sessions survive the update)', () => {
  const container = { running: true, fingerprint: 'a', owner: ME };
  assert.strictEqual(sc.decide({ container, socketAnswers: true, mine: 'a', me: ME }), 'reuse');
  // same daemon created by another forge: reused just the same
  assert.strictEqual(sc.decide({ container: { ...container, owner: 'other' }, socketAnswers: true, mine: 'a', me: ME }), 'reuse');
});

test('decide: running a different daemon -> replace only if this forge created it', () => {
  const container = { running: true, fingerprint: 'old', owner: ME };
  assert.strictEqual(sc.decide({ container, socketAnswers: true, mine: 'new', me: ME }), 'replace');
  assert.strictEqual(sc.decide({ container: { ...container, owner: 'redroid-forge-prod' }, socketAnswers: true, mine: 'new', me: ME }), 'adopt');
});

test('decide: a stopped container is replaced, whoever created it', () => {
  const container = { running: false, fingerprint: 'a', owner: 'other' };
  assert.strictEqual(sc.decide({ container, socketAnswers: false, mine: 'a', me: ME }), 'replace');
});

test('decide: no VA-API device on the host -> never run the daemon (it would crash-loop)', () => {
  // Nothing of ours there: there is nothing to create or clean up.
  assert.strictEqual(sc.decide({ container: null, socketAnswers: false, mine: 'a', me: ME, hasDevices: false }), 'skip');
  // A legacy daemon answers but there is no device: do not adopt a daemon that cannot encode.
  assert.strictEqual(sc.decide({ container: null, socketAnswers: true, mine: 'a', me: ME, hasDevices: false }), 'skip');
  // Our own container (running or stopped) is crash-looping on a GPU-less host: tear it down.
  assert.strictEqual(sc.decide({ container: { running: true, fingerprint: 'a', owner: ME }, socketAnswers: true, mine: 'a', me: ME, hasDevices: false }), 'remove-idle');
  assert.strictEqual(sc.decide({ container: { running: false, fingerprint: 'a', owner: ME }, socketAnswers: false, mine: 'a', me: ME, hasDevices: false }), 'remove-idle');
  // Another forge's container is never touched from here, device or not.
  assert.strictEqual(sc.decide({ container: { running: true, fingerprint: 'a', owner: 'redroid-forge-prod' }, socketAnswers: true, mine: 'a', me: ME, hasDevices: false }), 'skip');
});

test('decide: hasDevices defaults to true -> existing behaviour is unchanged', () => {
  assert.strictEqual(sc.decide({ container: null, socketAnswers: false, mine: 'a', me: ME }),
    sc.decide({ container: null, socketAnswers: false, mine: 'a', me: ME, hasDevices: true }));
});

test('fingerprint: changes with the binary, the libraries and the env, not with their order', () => {
  const files = { '/bin/d': 'v1', '/usr/lib/libavcodec.so.62': 'c', '/usr/lib/libavutil.so.60': 'u' };
  const readFile = (p) => { if (!(p in files)) throw new Error('ENOENT'); return Buffer.from(files[p]); };
  const libs = ['/usr/lib/libavutil.so.60', '/usr/lib/libavcodec.so.62'];
  const env = { REDROID_FORGE_ENCODE_BACKEND: 'legacy', LIBVA_DRIVER_NAME: 'radeonsi' };
  const base = sc.fingerprint({ binPath: '/bin/d', libPaths: libs, env, readFile });

  assert.strictEqual(sc.fingerprint({ binPath: '/bin/d', libPaths: [...libs].reverse(), env: { LIBVA_DRIVER_NAME: 'radeonsi', REDROID_FORGE_ENCODE_BACKEND: 'legacy' }, readFile }), base);
  files['/bin/d'] = 'v2';
  assert.notStrictEqual(sc.fingerprint({ binPath: '/bin/d', libPaths: libs, env, readFile }), base);
  files['/bin/d'] = 'v1';
  files['/usr/lib/libavcodec.so.62'] = 'c2';
  assert.notStrictEqual(sc.fingerprint({ binPath: '/bin/d', libPaths: libs, env, readFile }), base);
  files['/usr/lib/libavcodec.so.62'] = 'c';
  assert.notStrictEqual(sc.fingerprint({ binPath: '/bin/d', libPaths: libs, env: { ...env, REDROID_FORGE_ENCODE_BACKEND: 'ffmpeg' }, readFile }), base);
});

test('daemonEnv: only what the daemon reads, plus overrides', () => {
  const env = sc.daemonEnv({
    REDROID_FORGE_ENCODE_IDR_PERIOD: '120',
    REDROID_FORGE_HWDEC_STATS: '1',
    REDROID_FORGE_DRM_NODE: '/dev/dri/renderD129',
    REDROID_VAAPI_FULL_RANGE: '1',
    LIBVA_DRIVER_NAME: 'iHD',
    REDROID_FORGE_AUTH: 'oidc',
    REDROID_FORGE_OIDC_PROVIDERS: '[{"clientSecret":"x"}]',
    PATH: '/usr/bin',
  }, { REDROID_FORGE_ENCODE_BACKEND: 'legacy' });
  assert.deepStrictEqual(Object.keys(env).sort(), [
    'LIBVA_DRIVER_NAME', 'REDROID_FORGE_DRM_NODE', 'REDROID_FORGE_ENCODE_BACKEND',
    'REDROID_FORGE_ENCODE_IDR_PERIOD', 'REDROID_FORGE_HWDEC_STATS', 'REDROID_VAAPI_FULL_RANGE',
  ]);
});

test('containerNameFor: default path gets the plain name, others a stable distinct one', () => {
  assert.strictEqual(sc.containerNameFor('/dev/vaapi-helper'), 'redroid-forge-vaapi');
  const a = sc.containerNameFor('/tmp/run1/vaapi');
  assert.match(a, /^redroid-forge-vaapi-[0-9a-f]{8}$/);
  assert.strictEqual(sc.containerNameFor('/tmp/run1/vaapi'), a);
  assert.notStrictEqual(sc.containerNameFor('/tmp/run2/vaapi'), a);
});

test('describe: reads state and labels from docker inspect', () => {
  const d = sc.describe({
    Id: 'abc',
    State: { Running: true, Pid: 42, StartedAt: '2026-12-02T00:00:00Z' },
    Config: { Labels: { [sc.LABEL_FINGERPRINT]: 'fp', [sc.LABEL_OWNER]: ME } },
  });
  assert.deepStrictEqual(d, { id: 'abc', running: true, pid: 42, startedAt: '2026-12-02T00:00:00Z', fingerprint: 'fp', owner: ME });
  assert.strictEqual(sc.describe(null), null);
});

test('gpuDevices: only DRM render nodes, plus a forced node if set elsewhere (#61)', () => {
  const readdir = () => ['by-path', 'card0', 'card1', 'renderD129', 'renderD128'];
  assert.deepStrictEqual(sc.gpuDevices({}, readdir), ['/dev/dri/renderD128', '/dev/dri/renderD129']);
  assert.deepStrictEqual(sc.gpuDevices({ REDROID_FORGE_DRM_NODE: '/dev/dri/renderD128' }, readdir), ['/dev/dri/renderD128', '/dev/dri/renderD129']);
  assert.deepStrictEqual(sc.gpuDevices({ REDROID_FORGE_DRM_NODE: '/dev/dri/renderD200' }, readdir).includes('/dev/dri/renderD200'), true);
  assert.deepStrictEqual(sc.gpuDevices({}, () => { throw new Error('ENOENT'); }), []);
});

test('fingerprint: a new container spec version replaces the container once (#61)', () => {
  const readFile = () => Buffer.from('bin');
  const a = sc.fingerprint({ binPath: '/d', env: {}, readFile, spec: 1 });
  const b = sc.fingerprint({ binPath: '/d', env: {}, readFile, spec: 2 });
  assert.notStrictEqual(a, b);
  assert.strictEqual(sc.fingerprint({ binPath: '/d', env: {}, readFile }), b);
});
