// #70 bootQueue: serialization of the exclusive loop-grabbing window of (re)starts.
const test = require('node:test');
const assert = require('node:assert/strict');
const bootQueue = require('../src/lib/bootQueue');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('sections never overlap (strict serialization)', async () => {
  bootQueue._resetForTests();
  let running = 0;
  let maxConcurrent = 0;
  const order = [];
  async function section(id) {
    running += 1; maxConcurrent = Math.max(maxConcurrent, running);
    await sleep(10);
    order.push(id);
    running -= 1;
  }
  await Promise.all([
    bootQueue.runExclusive(() => section('a'), { label: 'a' }),
    bootQueue.runExclusive(() => section('b'), { label: 'b' }),
    bootQueue.runExclusive(() => section('c'), { label: 'c' }),
  ]);
  assert.equal(maxConcurrent, 1, 'only one section may run at a time');
  assert.deepEqual(order, ['a', 'b', 'c'], 'FIFO order preserved');
  assert.equal(bootQueue.pending(), 0, 'queue idle afterwards');
});

test('a section that throws does not jam the queue; its error reaches only its caller', async () => {
  bootQueue._resetForTests();
  const after = [];
  const failing = bootQueue.runExclusive(() => { throw new Error('boom'); }, { label: 'fail' });
  await assert.rejects(failing, /boom/);
  await bootQueue.runExclusive(() => { after.push('ran'); }, { label: 'next' });
  assert.deepEqual(after, ['ran'], 'the next section still runs after a failure');
  assert.equal(bootQueue.pending(), 0);
});

test('a hung section times out, releasing the token for the next', async () => {
  bootQueue._resetForTests();
  const ran = [];
  // a "slow start" that settles on its OWN timer, later than the queue's timeout -- stands in for
  // a start that hangs past the apexd wait. It settles (at 60ms) so the test leaves nothing
  // pending, but well after the 20ms timeout has already released the token.
  const slow = new Promise((r) => setTimeout(() => r('late'), 60));
  const hung = bootQueue.runExclusive(() => slow, { timeoutMs: 20, label: 'hung' });
  await assert.rejects(hung, /exceeded 20ms/);
  await bootQueue.runExclusive(() => { ran.push('next'); }, { label: 'next' });
  assert.deepEqual(ran, ['next'], 'the queue advanced after the timeout, not waiting for the hung one');
  await slow; // let the abandoned section settle so nothing is left pending
});

test('result of the section is returned to the caller', async () => {
  bootQueue._resetForTests();
  const v = await bootQueue.runExclusive(() => 42, { label: 'v' });
  assert.equal(v, 42);
});
