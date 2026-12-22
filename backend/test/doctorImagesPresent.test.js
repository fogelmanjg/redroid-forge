'use strict';

// Doctor "Image present" (rewritten 22/12/2026): reports ONLY the catalog images that are actually
// in the local Docker. A known-but-not-downloaded image is no longer a red "fail" -- on a fresh
// install that painted the Doctor red for every image you were not using and scared newcomers at
// Milestone 1. The known/downloadable list with support levels lives in the New instance dialog
// (/api/images) and docs/KNOWN-COMBINATIONS.md, not as Doctor failures. The only actionable case --
// no image present at all -- is a single `warn`.

const test = require('node:test');
const assert = require('node:assert');

const doctor = require('../src/lib/doctor');

const CATALOG = [
  { id: 'android-11-official', label: 'Android 11', dockerImage: 'redroid/redroid:11.0.0-latest', soporte: 'comunidad' },
  { id: 'android-15-official', label: 'Android 15', dockerImage: 'redroid/redroid:15.0.0-latest', soporte: 'oficial' },
];

test('only the present image is reported; the absent one is not shown and never fails', () => {
  const checks = doctor.imagesPresentChecks(CATALOG, new Set(['redroid/redroid:15.0.0-latest']));
  assert.strictEqual(checks.length, 1);
  assert.strictEqual(checks[0].id, 'image-android-15-official');
  assert.strictEqual(checks[0].status, 'ok');
  assert.ok(!checks.some((c) => c.status === 'fail'));
  assert.ok(!checks.some((c) => c.id === 'image-android-11-official'));
});

test('both present -> two ok checks, no fail', () => {
  const checks = doctor.imagesPresentChecks(
    CATALOG,
    new Set(['redroid/redroid:11.0.0-latest', 'redroid/redroid:15.0.0-latest']),
  );
  assert.strictEqual(checks.length, 2);
  assert.ok(checks.every((c) => c.status === 'ok'));
});

test('none present -> a single actionable warn (not a red fail), pointing at the default image', () => {
  const checks = doctor.imagesPresentChecks(CATALOG, new Set());
  assert.strictEqual(checks.length, 1);
  assert.strictEqual(checks[0].id, 'image-none');
  assert.strictEqual(checks[0].status, 'warn');
  assert.ok(/docker pull redroid\/redroid:15\.0\.0-latest/.test(checks[0].fix)); // official is the default
});
