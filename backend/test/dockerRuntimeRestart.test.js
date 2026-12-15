'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { restartContainer } = require('../src/lib/dockerRuntime');

// #80: restarting a wedged instance (container Up but Android hung) makes the daemon SIGKILL it and
// report a leftover/zombie process, yet the restart succeeds. restartContainer must not propagate
// that transient error when the container is back up, and must still throw if it genuinely is not.

test('restartContainer: a clean restart reports forced:false', async () => {
  let restarted = false;
  const container = {
    restart: async () => { restarted = true; },
    inspect: async () => { throw new Error('inspect should not be called'); },
    start: async () => { throw new Error('start should not be called'); },
  };
  const r = await restartContainer(container);
  assert.strictEqual(restarted, true);
  assert.deepStrictEqual(r, { forced: false });
});

test('restartContainer: restart throws but container is running -> forced, no throw', async () => {
  let onForcedErr = null;
  const container = {
    restart: async () => { const e = new Error('zombie process left behind'); throw e; },
    inspect: async () => ({ State: { Running: true } }),
    start: async () => { throw new Error('start should not be called when already running'); },
  };
  const r = await restartContainer(container, { onForced: (e) => { onForcedErr = e; } });
  assert.strictEqual(r.forced, true);
  assert.match(r.reason, /zombie/);
  assert.ok(onForcedErr instanceof Error, 'onForced is called with the swallowed error');
});

test('restartContainer: restart throws, not running, start brings it up -> forced', async () => {
  let started = false;
  const container = {
    restart: async () => { throw new Error('stop ok, start failed mid-restart'); },
    inspect: async () => ({ State: { Running: false } }),
    start: async () => { started = true; },
  };
  const r = await restartContainer(container);
  assert.strictEqual(started, true);
  assert.strictEqual(r.forced, true);
});

test('restartContainer: start returning 304 (already running) counts as back up', async () => {
  const container = {
    restart: async () => { throw new Error('transient'); },
    inspect: async () => ({ State: { Running: false } }),
    start: async () => { const e = new Error('already started'); e.statusCode = 304; throw e; },
  };
  const r = await restartContainer(container);
  assert.strictEqual(r.forced, true);
});

test('restartContainer: genuinely fails to come back -> rethrows the original error', async () => {
  const original = new Error('No such container / cannot start');
  const container = {
    restart: async () => { throw original; },
    inspect: async () => ({ State: { Running: false } }),
    start: async () => { throw new Error('still down'); },
  };
  await assert.rejects(() => restartContainer(container), /cannot start/);
});

test('restartContainer: inspect failing then start failing still rethrows', async () => {
  const container = {
    restart: async () => { throw new Error('boom'); },
    inspect: async () => { throw new Error('inspect hung'); },
    start: async () => { throw new Error('start failed'); },
  };
  await assert.rejects(() => restartContainer(container), /boom/);
});
