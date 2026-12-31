const test = require('node:test');
const assert = require('node:assert');
const vc = require('../src/lib/versionCheck');

const fakeRes = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

test('getInstalledVersion: reads package.json\'s version', () => {
  const pkg = require('../package.json');
  assert.strictEqual(vc.getInstalledVersion(), pkg.version);
});

test('isNewer: numeric, left to right, a missing part counts as 0', () => {
  assert.strictEqual(vc.isNewer('0.5.0', '0.4.1'), true);
  assert.strictEqual(vc.isNewer('0.4.1', '0.4.1'), false);
  assert.strictEqual(vc.isNewer('0.4.0', '0.4.1'), false);
  assert.strictEqual(vc.isNewer('0.5', '0.4.9'), true);
  assert.strictEqual(vc.isNewer('1.0.0', '0.9.9'), true);
});

const release = (tag, extra = {}) => ({ tag_name: tag, html_url: `u/${tag}`, published_at: '2026-10-30T00:00:00Z', ...extra });

test('fetchLatestRelease: the newest release of the installed line, whatever else is published', async () => {
  const list = [
    release('v2.0.1'), release('v1.8.0'), release('v1.7.3', { draft: true }), release('v1.7.2'),
    release('v1.7.10'), release('v1.7.11-rc.1', { prerelease: true }), release('v1.6.30'), release('not-a-version'), {},
  ];
  const fetchImpl = async (url, opts) => {
    assert.match(url, /^https:\/\/api\.github\.com\/repos\/fogelmanjg\/redroid-forge\/releases\?per_page=100$/);
    assert.strictEqual(opts.headers['User-Agent'], 'redroid-forge');
    return fakeRes(200, list);
  };
  assert.deepStrictEqual(await vc.fetchLatestRelease({ installed: '1.7.1', fetchImpl }),
    { latest: '1.7.10', url: 'u/v1.7.10', publishedAt: '2026-10-30T00:00:00Z' });
  // Someone on a pre-release is offered the next ones too.
  assert.strictEqual((await vc.fetchLatestRelease({ installed: '1.7.0-rc.1', fetchImpl })).latest, '1.7.11-rc.1');
});

test('checkForUpdate: a newer line is never offered', async () => {
  const fetchImpl = async () => fakeRes(200, [release('v2.0.0'), release('v1.5.0')]);
  const r = await vc.checkForUpdate({ installed: '1.7.0', fetchImpl });
  assert.deepStrictEqual(r, { installed: '1.7.0', latest: '1.7.0', url: null, publishedAt: null, newer: false });
});

test('fetchLatestRelease: a repo with no releases (404) gets a clear, specific error', async () => {
  const fetchImpl = async () => fakeRes(404, {});
  await assert.rejects(vc.fetchLatestRelease({ fetchImpl }), (e) => e.code === 'sin-releases');
});

test('fetchLatestRelease: any other non-ok status is reported as "http"', async () => {
  const fetchImpl = async () => fakeRes(403, {});
  await assert.rejects(vc.fetchLatestRelease({ fetchImpl }), (e) => e.code === 'http');
});

test('fetchLatestRelease: a network failure is reported as "red"', async () => {
  const fetchImpl = async () => { throw new Error('getaddrinfo ENOTFOUND'); };
  await assert.rejects(vc.fetchLatestRelease({ fetchImpl }), (e) => e.code === 'red' && /ENOTFOUND/.test(e.message));
});

test('fetchLatestRelease: an answer that is not a list is reported as "formato"', async () => {
  const fetchImpl = async () => fakeRes(200, { html_url: 'x' });
  await assert.rejects(vc.fetchLatestRelease({ fetchImpl }), (e) => e.code === 'formato');
});

test('checkForUpdate: newer only when the line has a higher version', async () => {
  const fetchImpl = async () => fakeRes(200, [release('v0.4.2')]);
  assert.strictEqual((await vc.checkForUpdate({ installed: '0.4.1', fetchImpl })).newer, true);
  assert.strictEqual((await vc.checkForUpdate({ installed: '0.4.2', fetchImpl })).newer, false);
});

// 21/11/2026: pre-release suffixes (first one shipped: 1.0.0-beta.1).
test('isNewer: SemVer pre-releases', () => {
  assert.strictEqual(vc.isNewer('1.0.0-beta.1', '0.10.0'), true);
  assert.strictEqual(vc.isNewer('1.0.0', '1.0.0-beta.1'), true, 'a release beats its own pre-release');
  assert.strictEqual(vc.isNewer('1.0.0-beta.1', '1.0.0'), false);
  assert.strictEqual(vc.isNewer('1.0.0-beta.2', '1.0.0-beta.1'), true);
  assert.strictEqual(vc.isNewer('1.0.0-beta.10', '1.0.0-beta.2'), true, 'numeric identifiers compare numerically');
  assert.strictEqual(vc.isNewer('1.0.0-beta.1', '1.0.0-beta.1'), false);
  assert.strictEqual(vc.isNewer('1.0.0-rc.1', '1.0.0-beta.9'), true);
  assert.strictEqual(vc.isNewer('1.0.1-beta.1', '1.0.0'), true);
  assert.strictEqual(vc.isNewer('v1.0.0', '1.0.0-beta.1'), true, 'a leading v is ignored');
});
