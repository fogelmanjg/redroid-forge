const test = require('node:test');
const assert = require('node:assert');
const { binderBinds, useLegacyBinder } = require('../src/lib/binder');
const binder = require('../src/lib/binder');

test('useLegacyBinder: legacy when binder-control does not exist', () => {
  assert.strictEqual(useLegacyBinder(() => false), true);
  assert.strictEqual(useLegacyBinder(() => true), false);
});

test('binderBinds legacy: uses the host\'s /dev/binderN', async () => {
  const binds = await binderBinds(1, { legacy: true, exists: () => true });
  assert.deepStrictEqual(binds, [
    '/dev/binder1:/dev/binder',
    '/dev/hwbinder1:/dev/hwbinder',
    '/dev/vndbinder1:/dev/vndbinder',
  ]);
});

test('binderBinds legacy: a clear error if the slot is not in devices=', async () => {
  await assert.rejects(binderBinds(3, { legacy: true, exists: () => false }), /\/dev\/binder3.* missing/);
});

test('binderBinds legacy: slot 0 uses the nodes without a suffix', async () => {
  assert.deepStrictEqual(await binderBinds(0, { legacy: true, exists: () => true }), [
    '/dev/binder:/dev/binder',
    '/dev/hwbinder:/dev/hwbinder',
    '/dev/vndbinder:/dev/vndbinder',
  ]);
});

// #88 -- the device-cgroup rules must match the bound nodes' real major.
test('binderDeviceRules binderfs: the one wildcard binderfs-major rule', () => {
  const binds = ['/dev/binderfs/binder3:/dev/binder', '/dev/binderfs/hwbinder3:/dev/hwbinder', 'vol:/data'];
  assert.deepStrictEqual(binder.binderDeviceRules(binds, { legacy: false }), ['c 238:* rmw']);
});

test('binderDeviceRules legacy: per-node major:minor from the host snapshot', () => {
  const snapshot = {
    '/dev/binder1': { exists: true, major: 10, minor: 263 },
    '/dev/hwbinder1': { exists: true, major: 10, minor: 264 },
    '/dev/vndbinder1': { exists: true, major: 10, minor: 265 },
  };
  const binds = ['/dev/binder1:/dev/binder', '/dev/hwbinder1:/dev/hwbinder', '/dev/vndbinder1:/dev/vndbinder', 'vol:/data'];
  assert.deepStrictEqual(binder.binderDeviceRules(binds, { legacy: true, snapshot }),
    ['c 10:263 rmw', 'c 10:264 rmw', 'c 10:265 rmw']);
});

test('binderDeviceRules legacy: falls back to the misc major all-minors when the snapshot lacks the number', () => {
  const binds = ['/dev/binder:/dev/binder', '/dev/hwbinder:/dev/hwbinder'];
  assert.deepStrictEqual(binder.binderDeviceRules(binds, { legacy: true, snapshot: {} }), ['c 10:* rmw']);
});

const store = require('../src/lib/store');
const { nextFreeSlot } = require('../src/lib/binder');

function withInstances(list, fn) {
  const orig = store.readAll;
  store.readAll = () => list;
  try { fn(); } finally { store.readAll = orig; }
}
const nodes = (...present) => (p) => present.includes(p);

test('nextFreeSlot legacy: only nodes without a suffix -> slot 0', () => {
  withInstances([], () => {
    const exists = nodes('/dev/binder', '/dev/hwbinder', '/dev/vndbinder');
    assert.strictEqual(nextFreeSlot({ legacy: true, exists }), 0);
  });
});

test('nextFreeSlot legacy: prefers the numbered ones and skips the used ones', () => {
  const exists = () => true;
  withInstances([{ binderSlot: 1 }], () => assert.strictEqual(nextFreeSlot({ legacy: true, exists }), 2));
});

test('nextFreeSlot legacy: slot 0 taken and nothing else -> a clear error', () => {
  withInstances([{ binderSlot: 0 }], () => {
    const exists = nodes('/dev/binder', '/dev/hwbinder', '/dev/vndbinder');
    assert.throws(() => nextFreeSlot({ legacy: true, exists }), /no free slot/);
  });
});

test('nextFreeSlot binderfs: it is still the next integer >= 1 (0 counts as used)', () => {
  withInstances([{ binderSlot: 1 }, { binderSlot: 0 }], () => assert.strictEqual(nextFreeSlot({ legacy: false }), 2));
});

// Slots reserved to coexist with another orchestrator on the same host (REDROID_FORGE_BINDER_RESERVED).
const { reservedSlots } = require('../src/lib/binder');

test('reservedSlots: reads a comma-separated list and ignores what is not a number', () => {
  assert.deepStrictEqual(reservedSlots({ REDROID_FORGE_BINDER_RESERVED: '1, 2,3,x,50,,-4' }), [1, 2, 3, 50]);
  assert.deepStrictEqual(reservedSlots({}), []);
});

test('nextFreeSlot binderfs: skips the slots reserved by another orchestrator', () => {
  withInstances([], () => {
    const slot = nextFreeSlot({ legacy: false, reserved: [1, 2, 3, 4] });
    assert.strictEqual(slot, 5);
  });
});

// Hermetic since 21/11/2026: it used to read the REAL store and the real /dev permissions --
// it failed on server01 (got 4) as soon as a real dev instance held binder slot 3.
test('nextFreeSlot legacy: it also respects the reserved ones', () => {
  withInstances([], () => {
    const slot = nextFreeSlot({ legacy: true, exists: () => true, accessible: () => true, reserved: [1, 2] });
    assert.strictEqual(slot, 3);
  });
});

// ---- legacyDevicesParam: the `devices=` line that creates N slots ----

test('legacyDevicesParam(3) is exactly what the Waydroid package configures (slots 0, 1 and 2)', () => {
  const { legacyDevicesParam } = require('../src/lib/binder');
  assert.strictEqual(
    legacyDevicesParam(3),
    'binder,hwbinder,vndbinder,binder1,hwbinder1,vndbinder1,binder2,hwbinder2,vndbinder2',
  );
});

test('legacyDevicesParam(N): 3 nodes per slot, unique, slot 0 first and without suffix', () => {
  const { legacyDevicesParam } = require('../src/lib/binder');
  const list = legacyDevicesParam(12).split(',');
  assert.strictEqual(list.length, 36);
  assert.strictEqual(new Set(list).size, 36);
  assert.deepStrictEqual(list.slice(0, 3), ['binder', 'hwbinder', 'vndbinder']);
  assert.deepStrictEqual(list.slice(-3), ['binder11', 'hwbinder11', 'vndbinder11']);
});

test('legacyDevicesParam: what it declares is exactly what nextFreeSlot can then use', () => {
  const { legacyDevicesParam, nextFreeSlot } = require('../src/lib/binder');
  const present = new Set(legacyDevicesParam(5).split(',').map((n) => `/dev/${n}`));
  const exists = (p) => present.has(p);
  // Slots 1..4 exist and slot 0 is the fallback; with slot 0 reserved (Waydroid) and 1..4 used there is none left.
  // Hermetic (22/11/2026): an empty store and accessible nodes -- it used to read the real store, and failed as
  // soon as the dev host had an instance on slot 3 or 4.
  const taken = [1, 2, 3, 4];
  withInstances([], () => {
    assert.throws(() => nextFreeSlot({ legacy: true, exists, accessible: () => true, reserved: [0, ...taken] }), /no free slot/);
    assert.strictEqual(nextFreeSlot({ legacy: true, exists, accessible: () => true, reserved: [0, 1, 2, 3] }), 4);
  });
});

test('legacyDevicesParam: rejects a slot count that makes no sense', () => {
  const { legacyDevicesParam } = require('../src/lib/binder');
  for (const bad of [0, -1, 1.5, 65, '3', NaN, undefined]) {
    assert.throws(() => legacyDevicesParam(bad), /between 1 and 64/, String(bad));
  }
});

test('reserving slot 0 keeps redroid-forge away from it even when it is the only one free', () => {
  const { nextFreeSlot } = require('../src/lib/binder');
  const exists = (p) => ['/dev/binder', '/dev/hwbinder', '/dev/vndbinder'].includes(p); // a host with only slot 0
  assert.strictEqual(nextFreeSlot({ legacy: true, exists, reserved: [] }), 0);
  assert.throws(() => nextFreeSlot({ legacy: true, exists, reserved: [0] }), /no free slot/);
});

// ---- permissions: a root-only node kills the instance (found with slot 0 of the Polaris, 10/10/2026) ----

test('worldAccessible: only a node that every user can open for read and write counts', () => {
  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const { worldAccessible } = require('../src/lib/binder');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'binder-perm-'));
  try {
    const f = path.join(dir, 'node');
    fs.writeFileSync(f, '');
    fs.chmodSync(f, 0o600);
    assert.strictEqual(worldAccessible(f), false, '0600');
    fs.chmodSync(f, 0o660);
    assert.strictEqual(worldAccessible(f), false, '0660');
    fs.chmodSync(f, 0o664);
    assert.strictEqual(worldAccessible(f), false, '0664 (others can only read)');
    fs.chmodSync(f, 0o666);
    assert.strictEqual(worldAccessible(f), true, '0666');
    assert.strictEqual(worldAccessible(path.join(dir, 'does-not-exist')), true, 'a missing node is reported on its own');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// This container's own /dev/binder* is NOT the host's -- it is not bind-mounted (unlike
// /dev/binderfs), so this privileged container's devtmpfs auto-creates its own independent
// copy of each node, same major:minor, always 0600 regardless of what the host's real node is
// chmod'd to (confirmed live, n02, 02/11/2026). #71 piece 4 (mover 2): instead of peeking at
// /proc/1/root (which needs pid: host), nextFreeSlot/binderBinds read a snapshot the privileged
// helper fills (loadHostNodes); hostExistsSync/hostWorldAccessible just read that cache.
test('hostExistsSync / hostWorldAccessible: read the helper snapshot, never the bare path', async () => {
  const binder = require('../src/lib/binder');
  // loadHostNodes asks the injected helper and caches the result.
  await binder.loadHostNodes({
    legacy: true,
    helper: { binderCheckNodes: async () => ({ nodes: [{ path: '/dev/binder3', exists: true, worldAccessible: true }] }) },
  });
  assert.strictEqual(binder.hostExistsSync('/dev/binder3'), true);
  assert.strictEqual(binder.hostExistsSync('/dev/binder4'), false);
  assert.strictEqual(binder.hostWorldAccessible('/dev/binder3'), true);
  assert.strictEqual(binder.hostWorldAccessible('/dev/binder4'), true, 'a node not in the snapshot is reported accessible on its own');
  // binderfs mode -> no legacy snapshot needed, cache cleared.
  await binder.loadHostNodes({ legacy: false, helper: { binderCheckNodes: async () => { throw new Error('should not be called'); } } });
  assert.strictEqual(binder.hostExistsSync('/dev/binder3'), false);
  binder._setHostNodeSnapshotForTests({});
});

test('nextFreeSlot skips a slot whose nodes are root-only and takes the next usable one', () => {
  const { nextFreeSlot, legacyDevicesParam } = require('../src/lib/binder');
  const present = new Set(legacyDevicesParam(4).split(',').map((n) => `/dev/${n}`));
  const exists = (p) => present.has(p);
  const rootOnly = (p) => !/(binder|hwbinder|vndbinder)1$/.test(p); // slot 1 is root-only, the others are 0666
  withInstances([], () => {
    assert.strictEqual(nextFreeSlot({ legacy: true, exists, accessible: rootOnly, reserved: [] }), 2);
  });
});

test('nextFreeSlot: when the only free slots are root-only it says how to fix it, not "no free slot"', () => {
  const { nextFreeSlot } = require('../src/lib/binder');
  const exists = (p) => ['/dev/binder', '/dev/hwbinder', '/dev/vndbinder'].includes(p);
  assert.throws(
    () => nextFreeSlot({ legacy: true, exists, accessible: () => false, reserved: [] }),
    /not world-accessible[\s\S]*chmod 0666/,
  );
});

test('binderBinds refuses a slot with root-only nodes (the instance would die after a few seconds)', async () => {
  const { binderBinds } = require('../src/lib/binder');
  const exists = () => true;
  await assert.rejects(binderBinds(0, { legacy: true, exists, accessible: () => false }), /not world-accessible[\s\S]*servicemanager/);
  assert.deepStrictEqual(await binderBinds(0, { legacy: true, exists, accessible: () => true }), [
    '/dev/binder:/dev/binder', '/dev/hwbinder:/dev/hwbinder', '/dev/vndbinder:/dev/vndbinder',
  ]);
});

// ---- slots in use by containers that are not ours (another forge, another orchestrator) ----

test('slotsFromBinds reads the slot of the binder binds, legacy and binderfs, and ignores the rest', () => {
  assert.deepStrictEqual(
    binder.slotsFromBinds(['/dev/binder3:/dev/binder', '/dev/hwbinder3:/dev/hwbinder', '/dev/vndbinder3:/dev/vndbinder', 'vol:/data']).sort(),
    [3],
  );
  assert.deepStrictEqual(binder.slotsFromBinds(['/dev/binder:/dev/binder', '/dev/binderfs/binder7:/dev/binder']).sort(), [0, 7]);
  assert.deepStrictEqual(binder.slotsFromBinds(['/dev/binder3:/data', '/dev/null:/dev/null', 'x']), []);
  assert.deepStrictEqual(binder.slotsFromBinds(undefined), []);
});

test('slotsInUseOnHost asks Docker for every container, and a container that disappears does not break it', async () => {
  const info = {
    a: { HostConfig: { Binds: ['/dev/binder1:/dev/binder', '/dev/hwbinder1:/dev/hwbinder', '/dev/vndbinder1:/dev/vndbinder'] } },
    c: { HostConfig: { Binds: ['/dev/binder4:/dev/binder'] } },
  };
  const docker = {
    listContainers: async () => [{ Id: 'a' }, { Id: 'gone' }, { Id: 'c' }],
    getContainer: (id) => ({ inspect: async () => { if (!info[id]) throw new Error('no such container'); return info[id]; } }),
  };
  assert.deepStrictEqual((await binder.slotsInUseOnHost(docker)).sort(), [1, 4]);
});

test('nextFreeSlot skips the slots that a running container of the host already uses', () => {
  const exists = () => true;
  const free = (inUse) => binder.nextFreeSlot({
    legacy: true, exists, reserved: new Set(), accessible: () => true, inUse,
  });
  withInstances([], () => {
    assert.strictEqual(free([]), 1);
    assert.strictEqual(free([1]), 2);
    assert.strictEqual(free([1, 2, 4]), 3);
  });
});

// 1.0.0-beta.9: found live 23/11/2026 -- dev's stopped instance on slot 3, prod created one on slot 3,
// dev started its own again: two Androids on binder3.
test('slotHolders counts stopped containers too, and asks Docker for all of them', async () => {
  let askedAll = null;
  const info = {
    dev: { Id: 'dev', Name: '/redroid-test', State: { Running: false }, HostConfig: { Binds: ['/dev/binderfs/binder3:/dev/binder'] } },
    prod: { Id: 'prod', Name: '/redroid-pvz2', State: { Running: true }, HostConfig: { Binds: ['/dev/binderfs/binder5:/dev/binder'] } },
  };
  const docker = {
    listContainers: async (opts) => { askedAll = !!(opts && opts.all); return [{ Id: 'dev' }, { Id: 'prod' }]; },
    getContainer: (id) => ({ inspect: async () => info[id] }),
  };
  const holders = await binder.slotHolders(docker);
  assert.strictEqual(askedAll, true);
  assert.deepStrictEqual(holders.get(3), [{ id: 'dev', name: 'redroid-test', running: false }]);
  assert.deepStrictEqual((await binder.slotsInUseOnHost(docker)).sort(), [3, 5]);
});

test('runningHolder: only another RUNNING container blocks a start, never the instance itself', () => {
  const holders = new Map([[3, [{ id: 'mine', name: 'me', running: true }, { id: 'other', name: 'pvz2', running: false }]],
    [4, [{ id: 'other', name: 'pvz2', running: true }]]]);
  assert.strictEqual(binder.runningHolder(holders, 3, 'mine'), null);
  assert.strictEqual(binder.runningHolder(holders, 4, 'mine').name, 'pvz2');
  assert.strictEqual(binder.runningHolder(holders, 9, 'mine'), null);
});

test('assertSlotFreeToStart: 409 naming the container that has the slot', async () => {
  const docker = {
    listContainers: async () => [{ Id: 'other' }],
    getContainer: () => ({ inspect: async () => ({ Id: 'other', Name: '/redroid-pvz2', State: { Running: true }, HostConfig: { Binds: ['/dev/binderfs/binder3:/dev/binder'] } }) }),
  };
  await assert.rejects(binder.assertSlotFreeToStart(docker, 3, 'mine'), (e) => e.httpStatus === 409 && /redroid-pvz2/.test(e.message));
  await binder.assertSlotFreeToStart(docker, 4, 'mine');
});

test('GHSA-89hw L-03: loadHostNodes auto-chmods restricted legacy nodes via the helper and marks them accessible', async () => {
  const binder = require('../src/lib/binder');
  const calls = [];
  await binder.loadHostNodes({
    legacy: true,
    helper: {
      binderCheckNodes: async () => ({ nodes: [
        { path: '/dev/binder5', exists: true, worldAccessible: true },
        { path: '/dev/hwbinder5', exists: true, worldAccessible: false }, // restricted -> chmod via helper
        { path: '/dev/vndbinder5', exists: false, worldAccessible: true }, // missing -> cannot create, left alone
      ] }),
      binderEnsureLegacyWorldAccess: async (paths) => { calls.push(paths); return { chmodded: paths, alreadyOk: [], missing: [] }; },
    },
  });
  assert.deepEqual(calls, [['/dev/hwbinder5']]); // only the existing, restricted node
  assert.strictEqual(binder.hostWorldAccessible('/dev/hwbinder5'), true, 'snapshot updated to accessible after the helper chmod');
  binder._setHostNodeSnapshotForTests({});
});

test('GHSA-89hw L-03: loadHostNodes tolerates the helper lacking the chmod op (no throw; node stays as-is)', async () => {
  const binder = require('../src/lib/binder');
  await binder.loadHostNodes({
    legacy: true,
    helper: {
      binderCheckNodes: async () => ({ nodes: [{ path: '/dev/hwbinder6', exists: true, worldAccessible: false }] }),
      binderEnsureLegacyWorldAccess: async () => { throw new Error('op unavailable'); },
    },
  });
  assert.strictEqual(binder.hostWorldAccessible('/dev/hwbinder6'), false, 'stays restricted when the chmod op fails');
  binder._setHostNodeSnapshotForTests({});
});
