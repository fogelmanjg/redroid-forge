'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { runScreencap } = require('../src/lib/screenshotCapture');

// #81: a screencap against a wedged instance can hang with no 'close' event forever. runScreencap
// must time out, SIGKILL the adb client, and reject -- so the live-preview loop recovers instead of
// leaking a stuck child. Driven here with a fake spawn (no real adb/device).

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = null;
  child.kill = (sig) => { child.killed = sig; };
  return child;
}

test('runScreencap: a healthy capture resolves with the PNG bytes', async () => {
  const child = fakeChild();
  const p = runScreencap(() => child, ['exec-out', 'screencap', '-p'], 10000);
  child.stdout.emit('data', Buffer.from([0x89, 0x50]));
  child.stdout.emit('data', Buffer.from([0x4e, 0x47]));
  child.emit('close', 0);
  const png = await p;
  assert.deepStrictEqual([...png], [0x89, 0x50, 0x4e, 0x47]);
  assert.strictEqual(child.killed, null, 'a healthy capture is never killed');
});

test('runScreencap: a hung capture times out, SIGKILLs the client, and rejects', async () => {
  const child = fakeChild();
  // Never emit 'close' -- simulate a wedged instance. Short timeout so the test is fast.
  const p = runScreencap(() => child, ['exec-out', 'screencap', '-p'], 20);
  await assert.rejects(p, /timed out/);
  assert.strictEqual(child.killed, 'SIGKILL', 'the adb client was killed');
});

test('runScreencap: a close after the timeout does not double-settle', async () => {
  const child = fakeChild();
  const p = runScreencap(() => child, ['exec-out', 'screencap', '-p'], 20);
  await assert.rejects(p, /timed out/);
  // A late 'close' (the killed child finally exits) must be a no-op, not an unhandled rejection.
  assert.doesNotThrow(() => { child.emit('close', 0); child.stdout.emit('data', Buffer.from([1])); });
});

test('runScreencap: a non-zero exit rejects with the stderr', async () => {
  const child = fakeChild();
  const p = runScreencap(() => child, ['exec-out', 'screencap', '-p'], 10000);
  child.stderr.emit('data', Buffer.from('device offline'));
  child.emit('close', 1);
  await assert.rejects(p, /screencap exited 1: device offline/);
});

test('runScreencap: an empty capture rejects', async () => {
  const child = fakeChild();
  const p = runScreencap(() => child, ['exec-out', 'screencap', '-p'], 10000);
  child.emit('close', 0);
  await assert.rejects(p, /no data/);
});

test('runScreencap: a spawn error rejects', async () => {
  const child = fakeChild();
  const p = runScreencap(() => child, ['exec-out', 'screencap', '-p'], 10000);
  child.emit('error', new Error('adb not found'));
  await assert.rejects(p, /adb not found/);
});
