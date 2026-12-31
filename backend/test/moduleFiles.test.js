const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mf = require('../src/lib/moduleFiles');

test('reads the pinned versions from scripts/setup-modules.sh', () => {
  const rows = mf.pinned();
  assert.deepStrictEqual(rows.map((r) => r.name).sort(), ['codec2', 'gl-nvidia', 'nvenc', 'wifi']);
  assert.ok(rows.every((r) => r.envVar && r.version));
  assert.deepStrictEqual(mf.pinned('/nonexistent'), []);
});

test('missing, old, current and own-build folders', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-mf-'));
  const rows = mf.pinned();
  const gl = rows.find((r) => r.name === 'gl-nvidia');
  const run = (env, used = {}) => mf.problems({ rows, env, usersOf: (...m) => m.flatMap((x) => used[x] || []) });
  assert.deepStrictEqual(run({}), [], 'nothing set up and nothing in use');
  assert.strictEqual(run({}, { 'gl-nvidia': ['a'] })[0].missing, true);
  assert.deepStrictEqual(run({}, { 'wifi-interno': ['a'] }), [], 'wifi has a default folder');
  assert.strictEqual(run({ [gl.envVar]: path.join(dir, 'no') })[0].missing, true);
  assert.deepStrictEqual(run({ [gl.envVar]: dir }), [], 'no mark: an own build');
  fs.writeFileSync(path.join(dir, '.sha256'), `${'0'.repeat(64)}\n`);
  const [old] = run({ [gl.envVar]: dir }, { 'gl-nvidia': ['a', 'b'] });
  assert.strictEqual(old.missing, false);
  assert.match(old.text, /a, b/);
  assert.strictEqual(old.group, 'nvidia');
  fs.writeFileSync(path.join(dir, '.sha256'), `${gl.sha256}\n`);
  assert.deepStrictEqual(run({ [gl.envVar]: dir }), []);
});
