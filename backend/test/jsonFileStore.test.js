'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const store = require('../src/lib/jsonFileStore');

const modeOf = (p) => fs.statSync(p).mode & 0o777;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jsonstore-'));
}

test('writeJsonObject and writeJsonArray create owner-only (0600) files', () => {
  const dir = tmpDir();
  const obj = path.join(dir, 'session-secret.json');
  const arr = path.join(dir, 'users.json');
  store.writeJsonObject(obj, { secret: 'x' });
  store.writeJsonArray(arr, [{ u: 1 }]);
  assert.strictEqual(modeOf(obj), 0o600);
  assert.strictEqual(modeOf(arr), 0o600);
  assert.deepStrictEqual(store.readJsonObject(obj), { secret: 'x' });
  assert.deepStrictEqual(store.readJsonArray(arr), [{ u: 1 }]);
});

test('a leftover world-readable .tmp from a crash still ends up 0600', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'settings.json');
  fs.writeFileSync(`${file}.tmp`, 'garbage', { mode: 0o644 });
  fs.chmodSync(`${file}.tmp`, 0o644);
  store.writeJsonObject(file, { a: 1 });
  assert.strictEqual(modeOf(file), 0o600);
});

test('tightenDataDir restricts an old install: dir 0700, json files 0600, others untouched', () => {
  const dir = tmpDir();
  fs.chmodSync(dir, 0o775);
  const secret = path.join(dir, 'session-secret.json');
  const other = path.join(dir, 'notes.txt');
  fs.writeFileSync(secret, '{}');
  fs.chmodSync(secret, 0o664);
  fs.writeFileSync(other, 'x');
  fs.chmodSync(other, 0o644);

  const changed = store.tightenDataDir(dir);
  assert.strictEqual(modeOf(dir), 0o700);
  assert.strictEqual(modeOf(secret), 0o600);
  assert.strictEqual(modeOf(other), 0o644);
  assert.deepStrictEqual(changed.sort(), [dir, secret].sort());

  // idempotent: a second pass changes nothing
  assert.deepStrictEqual(store.tightenDataDir(dir), []);
});

test('tightenDataDir on a missing directory is a no-op', () => {
  assert.deepStrictEqual(store.tightenDataDir(path.join(tmpDir(), 'nope')), []);
});
