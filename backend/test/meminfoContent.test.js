'use strict';

// GHSA-pwxr: the shared pure lib both the forge and the helper use for the instance meminfo file.
const test = require('node:test');
const assert = require('node:assert/strict');
const mc = require('../src/lib/meminfoContent');

test('isSafeVolumeName accepts the forge\'s own names and rejects anything that could escape', () => {
  for (const ok of ['redroid-forge-cap', 'redroid-forge-x', 'a', 'A1._-z']) assert.equal(mc.isSafeVolumeName(ok), true, ok);
  for (const bad of ['', '../etc', 'a/b', '/abs', '.hidden', '-lead', 'has space', 'long-s\u017f', 'K\u212a', 'a'.repeat(129), null, 123, '..']) {
    assert.equal(mc.isSafeVolumeName(bad), false, JSON.stringify(bad));
  }
});

test('assertSafeVolumeName throws a MEMINFO_BAD_REQUEST on an unsafe name', () => {
  assert.throws(() => mc.assertSafeVolumeName('../etc'), (e) => e.code === 'MEMINFO_BAD_REQUEST');
  assert.equal(mc.assertSafeVolumeName('redroid-forge-ok'), 'redroid-forge-ok');
});

test('relPath is one meminfo file per volume subdir', () => {
  assert.equal(mc.relPath('redroid-forge-cap'), 'redroid-forge-cap/meminfo');
});

test('render clamps free+cached to total and sums MemAvailable', () => {
  const out = mc.render({ totalKb: 1000, freeKb: 900, cachedKb: 900 });
  assert.match(out, /MemFree:\s+900 kB/);
  assert.match(out, /Cached:\s+100 kB/);
  assert.match(out, /MemAvailable:\s+1000 kB/);
  assert.ok(Buffer.byteLength(out, 'utf8') <= mc.MAX_CONTENT_BYTES);
});
