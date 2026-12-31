'use strict';

const test = require('node:test');
const assert = require('node:assert');
const runtime = require('../src/lib/dockerRuntime');
const { parseKillTimeoutMs, parseResources, countCpus, assertNetworkExposureAllowed } = require('../src/lib/instanceParams');
const fwknop = require('../src/lib/fwknop');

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

test('cpuset: absurd core numbers and backwards ranges are refused, and counting never enumerates', () => {
  for (const bad of ['0-99999999999999', '4096', '3-0']) {
    assert.throws(() => parseResources({ cpusetCpus: bad }), (e) => e.httpStatus === 400);
  }
  assert.strictEqual(countCpus('0-2000000000'), 2000000001);
  assert.strictEqual(countCpus('0-3,2-5,9'), 7);
});

test('no login: a new network address is refused, one already in use is not', () => {
  const refused = (hosts, current) => assert.throws(
    () => assertNetworkExposureAllowed(hosts, { authMode: 'none', current }), (e) => e.httpStatus === 400,
  );
  refused(['127.0.0.1', '192.0.2.5']);
  refused(['0.0.0.0']);
  refused(['192.0.2.5', '192.0.2.6'], ['192.0.2.5']);
  assertNetworkExposureAllowed(['127.0.0.1', '::1'], { authMode: 'none' });
  assertNetworkExposureAllowed(['192.0.2.5'], { authMode: 'none', current: ['192.0.2.5'] });
  for (const authMode of ['local', 'oidc', 'both']) assertNetworkExposureAllowed(['192.0.2.5'], { authMode });
});

test('knock: a second open on the same interface does not cancel the expiry of the first', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const calls = [];
  const exec = async (cmd, args) => { calls.push([cmd, ...args]); return { stdout: '' }; };
  const open = (sourceIp, seconds) => fwknop.requestAccess({
    containerIp: '172.17.0.20', hostIp: '192.0.2.7', port: 5677, sourceIp, seconds, exec, keys: { rijndael: 'R', hmac: 'H' },
  });
  await open('198.51.100.1', 10);
  await open('198.51.100.2', 60);
  assert.strictEqual(fwknop.getState('192.0.2.7', 5677).sourceIp, '198.51.100.2');
  const removed = () => calls.filter((c) => c[1] === '-D').map((c) => c[c.indexOf('-s') + 1]);
  t.mock.timers.tick(10001);
  assert.deepStrictEqual(removed(), ['198.51.100.1']);
  assert.strictEqual(fwknop.getState('192.0.2.7', 5677).open, true);
  t.mock.timers.tick(50000);
  assert.deepStrictEqual(removed(), ['198.51.100.1', '198.51.100.2']);
  assert.strictEqual(fwknop.getState('192.0.2.7', 5677).open, false);
});
