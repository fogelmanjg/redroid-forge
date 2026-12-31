'use strict';

const test = require('node:test');
const assert = require('node:assert');
const runtime = require('../src/lib/dockerRuntime');
const { parseKillTimeoutMs } = require('../src/lib/instanceParams');

test('every instance is created with a ceiling on its number of tasks', async (t) => {
  let spec = null;
  t.mock.method(runtime.docker, 'createContainer', async (s) => { spec = s; return { id: 'abc' }; });
  await runtime.create({ name: 'x', image: 'img', cmd: [], binds: [], adbPort: 5601 });
  assert.strictEqual(spec.HostConfig.PidsLimit, 4096);
});

test('kill cooldown: default, kept on recreate, explicit value (0 included) and invalid ones', () => {
  assert.strictEqual(parseKillTimeoutMs({}), 2000);
  assert.strictEqual(parseKillTimeoutMs({}, undefined), 2000);
  assert.strictEqual(parseKillTimeoutMs({}, 500), 500);
  assert.strictEqual(parseKillTimeoutMs({ killTimeoutMs: 0 }, 500), 0);
  assert.strictEqual(parseKillTimeoutMs({ killTimeoutMs: '300' }), 300);
  for (const bad of [-1, 10001, 1.5, 'x', true, {}]) {
    assert.throws(() => parseKillTimeoutMs({ killTimeoutMs: bad }), (e) => e.httpStatus === 400);
  }
});
