'use strict';

const test = require('node:test');
const assert = require('node:assert');
const client = require('../src/lib/instanceIsolationClient');

// #1.6.9 -- forge-side ensure(): gated on an isolated network being configured, passes the network
// name + this forge's own container to the helper, and is loud-but-non-fatal when the helper is down.

function withSelf(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, 'REDROID_FORGE_SELF_CONTAINER');
  const prev = process.env.REDROID_FORGE_SELF_CONTAINER;
  if (value === undefined) delete process.env.REDROID_FORGE_SELF_CONTAINER;
  else process.env.REDROID_FORGE_SELF_CONTAINER = value;
  return Promise.resolve(fn()).finally(() => {
    if (had) process.env.REDROID_FORGE_SELF_CONTAINER = prev;
    else delete process.env.REDROID_FORGE_SELF_CONTAINER;
  });
}

test('ensure: no-op when no isolated network is configured (legacy/privileged)', async () => {
  let called = false;
  await client.ensure({
    runtime: { instanceNetwork: () => null },
    helper: { ensureInstanceIsolation: async () => { called = true; } },
  });
  assert.strictEqual(called, false);
});

test('ensure: passes the network name + self container to the helper', async () => {
  await withSelf('redroid-forge', async () => {
    let args = null;
    await client.ensure({
      runtime: { instanceNetwork: () => 'redroid-forge-net' },
      helper: { ensureInstanceIsolation: async (n, s) => { args = [n, s]; } },
    });
    assert.deepStrictEqual(args, ['redroid-forge-net', 'redroid-forge']);
  });
});

test('ensure: warns but does not throw when self container is unset', async () => {
  await withSelf(undefined, async () => {
    let called = false;
    await client.ensure({
      runtime: { instanceNetwork: () => 'redroid-forge-net' },
      helper: { ensureInstanceIsolation: async () => { called = true; } },
    });
    assert.strictEqual(called, false); // never reaches the helper without a self container
  });
});

test('ensure: swallows a helper-unavailable error (non-fatal)', async () => {
  await withSelf('redroid-forge', async () => {
    await client.ensure({
      runtime: { instanceNetwork: () => 'redroid-forge-net' },
      helper: {
        ensureInstanceIsolation: async () => { const e = new Error('down'); e.code = 'HELPER_UNAVAILABLE'; throw e; },
      },
    });
    // reaching here (no throw) is the assertion
  });
});
