'use strict';

const test = require('node:test');
const assert = require('node:assert');
const line = require('../src/lib/instanceLine');
const { differentLine } = require('../src/lib/selfUpdate');

const sandboxed = { id: 'u', name: 'walled', unprivilegedMode: 'unprivileged', unprivilegedActive: true };
const plain = { id: 'p', name: 'plain' };

test('recognises unprivileged instances in every format older versions stored', () => {
  for (const i of [sandboxed, { unprivilegedMode: 'default', unprivilegedActive: true }, { unprivileged: true }]) {
    assert.strictEqual(line.isUnsupported(i), true);
  }
  for (const i of [plain, { unprivilegedMode: 'privileged' }, { unprivilegedMode: 'default', unprivilegedActive: false }]) {
    assert.strictEqual(line.isUnsupported(i), false);
  }
  assert.throws(() => line.assertSupported(sandboxed), (e) => e.httpStatus === 409 && /MIGRATING/.test(e.message));
});

test('the guard lets an unsupported instance be read, stopped, backed up and deleted, nothing else', () => {
  const guard = line.guard({ get: (id) => ({ u: sandboxed, p: plain })[id] });
  const call = (method, path, id) => {
    let result = 'none';
    const res = { status: (c) => { result = c; return res; }, json: () => res };
    guard({ method, path, params: { id } }, res, () => { result = 'next'; });
    return result;
  };
  for (const [m, p] of [['GET', '/storage'], ['POST', '/stop'], ['POST', '/stop/'], ['POST', '/backup'], ['POST', '/unlock'], ['DELETE', '/']]) {
    assert.strictEqual(call(m, p, 'u'), 'next', `${m} ${p}`);
  }
  for (const [m, p] of [['POST', '/start'], ['POST', '/restart'], ['POST', '/display'], ['POST', '/resources'], ['POST', '/restore'], ['PUT', '/knock-hosts'], ['PUT', '/name']]) {
    assert.strictEqual(call(m, p, 'u'), 409, `${m} ${p}`);
    assert.strictEqual(call(m, p, 'p'), 'next', `${m} ${p} on a supported one`);
  }
  assert.strictEqual(call('POST', '/start', 'missing'), 'next');
});

test('self-update refuses another line', () => {
  assert.strictEqual(differentLine('v1.7.4', '1.7.0-rc.2'), null);
  assert.match(differentLine('v2.0.0', '1.7.0'), /MIGRATING/);
  assert.match(differentLine('v1.6.26', '1.7.0'), /MIGRATING/);
});
