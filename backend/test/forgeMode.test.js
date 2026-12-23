'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const forgeMode = require('../src/lib/forgeMode');
const lifecycle = require('../src/lib/unprivilegedLifecycle');

// A minimal stand-in for http.request: drives the callback with a fake response, or emits
// error/timeout, on req.end().
function fakeRequest({ status = 200, body = '', fail = null } = {}) {
  return (_opts, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      setImmediate(() => {
        if (fail === 'error') { req.emit('error', new Error('socket gone')); return; }
        if (fail === 'timeout') { req.emit('timeout'); return; }
        const res = new EventEmitter();
        res.statusCode = status;
        cb(res);
        setImmediate(() => { if (body) res.emit('data', body); res.emit('end'); });
      });
    };
    return req;
  };
}

test('probeOnce: true only when the socket answers { proxy: true } with 200', async () => {
  assert.equal(await forgeMode.probeOnce({ request: fakeRequest({ status: 200, body: '{"proxy":true}' }) }), true);
  assert.equal(await forgeMode.probeOnce({ request: fakeRequest({ status: 200, body: '{"proxy":false}' }) }), false);
  assert.equal(await forgeMode.probeOnce({ request: fakeRequest({ status: 404, body: '{}' }) }), false);
  assert.equal(await forgeMode.probeOnce({ request: fakeRequest({ status: 200, body: 'not json' }) }), false);
  assert.equal(await forgeMode.probeOnce({ request: fakeRequest({ fail: 'error' }) }), false);
  assert.equal(await forgeMode.probeOnce({ request: fakeRequest({ fail: 'timeout' }) }), false);
});

test('sockPath: explicit socket wins, else unix:// DOCKER_HOST, else the raw socket', () => {
  assert.equal(forgeMode.sockPath({ REDROID_FORGE_DOCKER_SOCK: '/run/x/proxy.sock' }), '/run/x/proxy.sock');
  assert.equal(forgeMode.sockPath({ DOCKER_HOST: 'unix:///run/y.sock' }), '/run/y.sock');
  assert.equal(forgeMode.sockPath({ DOCKER_HOST: 'tcp://1.2.3.4:2375' }), '/var/run/docker.sock');
  assert.equal(forgeMode.sockPath({}), '/var/run/docker.sock');
});

test('walled forge forces unprivileged and refuses a privileged pin', () => {
  forgeMode._setForTests(true);
  try {
    assert.equal(lifecycle.globalDefaultUnprivileged(), true);
    // Even a record pinned 'privileged' resolves to unprivileged -> recreates on next (re)start.
    assert.equal(lifecycle.isUnprivileged({ unprivilegedMode: 'privileged' }), true);
    assert.equal(lifecycle.isUnprivileged({ unprivilegedMode: 'default' }), true);
    // Pinning privileged is refused up front (409), not left to come back as a bare proxy 403.
    assert.throws(() => lifecycle.parseMode('privileged'), (e) => e.httpStatus === 409 && /unprivileged mode/.test(e.message));
    // The unprivileged pin and 'default' still parse fine.
    assert.equal(lifecycle.parseMode('unprivileged'), 'unprivileged');
    assert.equal(lifecycle.parseMode('default'), 'default');
  } finally {
    forgeMode._setForTests(false);
  }
});

test('not walled: privileged pin is allowed again (no mode change leaks between tests)', () => {
  forgeMode._setForTests(false);
  assert.equal(lifecycle.parseMode('privileged'), 'privileged');
  assert.equal(lifecycle.isUnprivileged({ unprivilegedMode: 'privileged' }), false);
});
