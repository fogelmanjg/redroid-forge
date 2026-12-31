'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { failedForMissingAddress, startWhenReady } = require('../src/lib/failedBootStart');

const failed = { Status: 'exited', Error: 'failed to bind host port 192.0.2.1:5555/tcp: cannot assign requested address' };
const opts = (o) => ({ delayMs: 1, log: () => {}, ...o });

test('only a start that failed for a missing address counts', () => {
  assert.equal(failedForMissingAddress(failed), true);
  assert.equal(failedForMissingAddress({ Status: 'exited', Error: '' }), false); // stopped by the user
  assert.equal(failedForMissingAddress({ Status: 'exited', Error: 'port is already allocated' }), false);
  assert.equal(failedForMissingAddress({ ...failed, Status: 'running' }), false);
  assert.equal(failedForMissingAddress(null), false);
});

test('it keeps trying until the address is there', async () => {
  let calls = 0;
  const start = async () => { if (++calls < 3) throw new Error('cannot assign requested address'); };
  assert.equal(await startWhenReady('a', opts({ inspectState: async () => failed, start })), true);
  assert.equal(calls, 3);
});

test('it stops when the instance was locked, deleted or started meanwhile, and gives up at the limit', async () => {
  let calls = 0;
  const start = async () => { calls++; throw new Error('no'); };
  const states = [failed, null];
  assert.equal(await startWhenReady('a', opts({ inspectState: async () => states.shift(), start })), false);
  assert.equal(calls, 1);
  assert.equal(await startWhenReady('a', opts({ inspectState: async () => failed, start, attempts: 2 })), false);
  assert.equal(calls, 3);
});
