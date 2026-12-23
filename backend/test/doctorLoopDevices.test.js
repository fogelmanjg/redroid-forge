'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { checkLoopDevices } = require('../src/lib/doctor');

// A present, loaded loop driver is ok everywhere.
test('loop-devices: ok when loop-control and the driver are present', () => {
  const existsSync = (p) => p === '/dev/loop-control' || p === '/dev/loop0';
  assert.equal(checkLoopDevices({ env: {}, existsSync }).status, 'ok');
  assert.equal(checkLoopDevices({ env: { REDROID_FORGE_PUBLISH: 'docker' }, existsSync }).status, 'ok');
});

// On bare metal a missing loop driver is a real FAIL.
test('loop-devices: FAIL on bare metal when missing', () => {
  const none = () => false;
  assert.equal(checkLoopDevices({ env: {}, existsSync: none }).status, 'fail');
  // loop-control present but driver not loaded -> still fail on bare metal.
  const onlyCtrl = (p) => p === '/dev/loop-control';
  assert.equal(checkLoopDevices({ env: {}, existsSync: onlyCtrl }).status, 'fail');
});

// #1.6.9: inside a containerised forge the host's /dev and /sys are not visible, so a negative is a
// WARN (could not verify), never a false FAIL.
test('loop-devices: WARN (not fail) inside a containerised forge', () => {
  const none = () => false;
  for (const env of [{ REDROID_FORGE_PUBLISH: 'docker' }, {}]) {
    const existsSync = env.REDROID_FORGE_PUBLISH ? none : (p) => p === '/.dockerenv';
    const r = checkLoopDevices({ env, existsSync });
    assert.equal(r.status, 'warn');
    assert.match(r.detail, /containerised forge/);
  }
});
