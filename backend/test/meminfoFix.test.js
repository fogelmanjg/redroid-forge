'use strict';

// Coverage for the /proc/meminfo cgroup-visibility workaround (see the file comment in
// meminfoFix.js and the memory note it links to). store.js has no test-root override (same
// caveat as moduleScheduler.test.js) -- get/upsert/remove are mocked with an in-memory map for
// the duration of each test instead of touching the real backend/data/instances.json.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meminfo-fix-data-'));
const cgroupRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meminfo-fix-cgroup-'));
process.env.REDROID_FORGE_MEMINFO_FIX_DIR = dataDir;
process.env.REDROID_FORGE_CGROUP_ROOT = cgroupRoot;

// eslint-disable-next-line global-require -- the env vars above must be set before this loads.
const meminfoFix = require('../src/lib/meminfoFix');
// eslint-disable-next-line global-require
const store = require('../src/lib/store');

async function withFakeStore(fn) {
  const fakeStore = new Map();
  const getRestore = store.get;
  const upsertRestore = store.upsert;
  const removeRestore = store.remove;
  store.get = (id) => fakeStore.get(id);
  store.upsert = (instance) => { fakeStore.set(instance.id, instance); return instance; };
  store.remove = (id) => fakeStore.delete(id);
  try {
    return await fn(fakeStore);
  } finally {
    store.get = getRestore;
    store.upsert = upsertRestore;
    store.remove = removeRestore;
  }
}

test('render clamps so free+cached never exceeds total, and MemAvailable is their sum', () => {
  const out = meminfoFix.render({ totalKb: 4096 * 1024, freeKb: 1000 * 1024, cachedKb: 500 * 1024 });
  assert.match(out, /MemTotal:\s+4194304 kB/);
  assert.match(out, /MemFree:\s+1024000 kB/);
  assert.match(out, /Cached:\s+512000 kB/);
  assert.match(out, /MemAvailable:\s+1536000 kB/);
});

test('render clamps an over-budget cached value instead of reporting more than total', () => {
  const out = meminfoFix.render({ totalKb: 1000, freeKb: 900, cachedKb: 900 });
  assert.match(out, /MemFree:\s+900 kB/);
  assert.match(out, /Cached:\s+100 kB/); // clamped to totalKb - freeKb, not the full 900
  assert.match(out, /MemAvailable:\s+1000 kB/);
});

test('render never goes negative on a momentarily inconsistent read', () => {
  const out = meminfoFix.render({ totalKb: 1000, freeKb: -50, cachedKb: 10 });
  assert.match(out, /MemFree:\s+0 kB/);
});

test('prepareBinds returns nothing for an instance with no memory cap', async () => {
  assert.deepStrictEqual(await meminfoFix.prepareBinds('no-cap-instance', null), []);
  assert.deepStrictEqual(await meminfoFix.prepareBinds('no-cap-instance', undefined), []);
  assert.deepStrictEqual(await meminfoFix.prepareBinds('no-cap-instance', 0), []);
});

test('prepareBinds writes the host file sized to the cap and binds it onto the stable in-container path', async () => {
  const binds = await meminfoFix.prepareBinds('capped-instance', 4096);
  assert.strictEqual(binds.length, 1);
  const [bind] = binds;
  // NOT bound directly onto /proc/meminfo -- see the file comment on why that bind alone gets
  // shadowed by Android's own boot-time /proc remount.
  assert.strictEqual(bind, `${meminfoFix.hostFilePath('capped-instance')}:${meminfoFix.IN_CONTAINER_SRC}`);
  const content = fs.readFileSync(meminfoFix.hostFilePath('capped-instance'), 'utf8');
  assert.match(content, /MemTotal:\s+4194304 kB/);
  assert.match(content, /MemFree:\s+4194304 kB/); // a brand-new container: nothing used yet
});

test('cgroupPath finds the systemd-driver layout, then the cgroupfs one, then neither', () => {
  const systemdDir = path.join(cgroupRoot, 'system.slice', 'docker-abc123.scope');
  fs.mkdirSync(systemdDir, { recursive: true });
  assert.strictEqual(meminfoFix.cgroupPath('abc123'), systemdDir);

  const cgroupfsDir = path.join(cgroupRoot, 'docker', 'def456');
  fs.mkdirSync(cgroupfsDir, { recursive: true });
  assert.strictEqual(meminfoFix.cgroupPath('def456'), cgroupfsDir);

  assert.strictEqual(meminfoFix.cgroupPath('does-not-exist'), null);
});

test("refresh reads the container's real cgroup usage and rewrites the host file", async () => {
  await withFakeStore(async () => {
    const containerId = 'refresh-container';
    const cg = path.join(cgroupRoot, 'docker', containerId);
    fs.mkdirSync(cg, { recursive: true });
    fs.writeFileSync(path.join(cg, 'memory.current'), '1073741824\n'); // 1 GiB used
    fs.writeFileSync(path.join(cg, 'memory.stat'), 'anon 536870912\nfile 268435456\nkernel_stack 1000\n');

    const instance = { id: 'inst-1', name: 'refresh-instance', volumeName: 'redroid-forge-refresh-instance', memoryMb: 4096, containerId };
    store.upsert(instance);
    await meminfoFix.prepareBinds(instance.volumeName, instance.memoryMb);

    await meminfoFix.refresh(instance.id);

    const content = fs.readFileSync(meminfoFix.hostFilePath(instance.volumeName), 'utf8');
    assert.match(content, /MemTotal:\s+4194304 kB/);
    assert.match(content, /MemFree:\s+3145728 kB/); // 4096MB - 1GB used, in kB
    assert.match(content, /Cached:\s+262144 kB/); // the "file" line of memory.stat, in kB
  });
});

test('refresh counts the inactive page cache as free, so a cgroup full of cache is not "out of memory"', async () => {
  await withFakeStore(async () => {
    // retrato-foto, 24/11/2026: 3 GB cap, all of it in use, 1.6 GB of that page cache (0.5 inactive).
    const containerId = 'cache-full-container';
    const cg = path.join(cgroupRoot, 'docker', containerId);
    fs.mkdirSync(cg, { recursive: true });
    const MB = 1024 * 1024;
    fs.writeFileSync(path.join(cg, 'memory.current'), `${3072 * MB}\n`);
    fs.writeFileSync(path.join(cg, 'memory.stat'),
      `anon ${1242 * MB}\nfile ${1600 * MB}\nactive_file ${1088 * MB}\ninactive_file ${512 * MB}\n`);
    const instance = { id: 'inst-cache', name: 'cache', volumeName: 'redroid-forge-cache', memoryMb: 3072, containerId };
    store.upsert(instance);
    await meminfoFix.prepareBinds(instance.volumeName, instance.memoryMb);

    await meminfoFix.refresh(instance.id);

    const content = fs.readFileSync(meminfoFix.hostFilePath(instance.volumeName), 'utf8');
    assert.match(content, /MemFree:\s+524288 kB/); // 0 truly free + 512 MB inactive cache
    assert.match(content, /Cached:\s+1114112 kB/); // the active 1088 MB
    assert.match(content, /MemAvailable:\s+1638400 kB/); // all the cache
  });
});

test('refresh is a no-op for an instance with no cap, no container, or an unknown cgroup', async () => {
  await withFakeStore(async () => {
    await assert.doesNotReject(meminfoFix.refresh('no-such-instance'));

    store.upsert({ id: 'inst-2', name: 'uncapped', memoryMb: null, containerId: 'whatever' });
    await assert.doesNotReject(meminfoFix.refresh('inst-2'));

    store.upsert({ id: 'inst-3', name: 'gone', memoryMb: 2048, containerId: 'no-cgroup-for-this-one' });
    await assert.doesNotReject(meminfoFix.refresh('inst-3'));
  });
});

test('scheduleRefresh/release never throw and are idempotent to call repeatedly', () => {
  const instance = { id: 'inst-4', name: 'sched-test', memoryMb: null, containerId: null };
  meminfoFix.scheduleRefresh(instance);
  meminfoFix.scheduleRefresh(instance);
  meminfoFix.release(instance.id);
  meminfoFix.release(instance.id); // releasing twice must not throw
});

// installRcTrigger replaced the old docker-exec-retry mechanism (bindOnce/scheduleBindMount,
// removed 31/10/2026 -- see git history and meminfoFix.js's own comment on why: found for real
// that its 20s retry budget was not always enough, and nothing ever retried again after that).
// Android's own init does the actual /proc/meminfo bind now, triggered by a `.rc` dropped into
// /vendor/etc/init/ at stage 4 -- live-verified end to end against a real instance the same day,
// see the memory note this links to for that verification; this is just the pure
// copy-the-file-in call, same shape as redroid-gralloc-fix's own stage-4 `copyIn` pattern.
test('installRcTrigger copies RC_SOURCE to RC_TARGET inside the container', async () => {
  const calls = [];
  await meminfoFix.installRcTrigger('c1', 2048, {
    copyIn: async (src, dest) => { calls.push([src, dest]); },
  });
  assert.deepStrictEqual(calls, [[meminfoFix.RC_SOURCE, meminfoFix.RC_TARGET]]);
});

test('installRcTrigger is a no-op for an instance with no memory cap (never copies)', async () => {
  await meminfoFix.installRcTrigger('c2', null, {
    copyIn: async () => { throw new Error('copyIn must not be called'); },
  });
  await meminfoFix.installRcTrigger('c2', undefined, {
    copyIn: async () => { throw new Error('copyIn must not be called'); },
  });
});

// Regression (30/10/2026): renaming an instance (routes/instances.js's PUT /:id/name) used to
// also rename this module's on-disk directory to match the new `name`, reasoning that a bind
// mount follows the inode, not the path -- true only while that exact mount stays continuously
// active. The container's HostConfig.Binds is a path STRING frozen at create time; the next time
// Docker has to (re)mount it (any stop/restart after the rename), it re-resolves that frozen old
// path, finds nothing there any more, and silently creates a DIRECTORY in its place -- which then
// fails to bind-mount onto a file target and the container can never start again. Found for real
// on a live instance. Fixed by keying everything off volumeName (immutable once set at creation,
// never re-derived from the renamable `name`) instead, so a rename has nothing to keep in sync.
test("prepareBinds/hostFilePath are keyed by volumeName, which an instance rename never touches -- renaming `name` alone can't orphan the bind", async () => {
  const instance = { id: 'inst-5', name: 'original-name', volumeName: 'redroid-forge-original-name', memoryMb: 2048, containerId: null };
  await meminfoFix.prepareBinds(instance.volumeName, instance.memoryMb);
  const fileBeforeRename = meminfoFix.hostFilePath(instance.volumeName);
  assert.ok(fs.existsSync(fileBeforeRename));

  // Simulate the rename route: only `name` changes, volumeName (and therefore every meminfoFix
  // path) stays exactly as it was -- nothing here needs renaming or moving.
  const renamed = { ...instance, name: 'renamed-name' };
  assert.strictEqual(meminfoFix.hostFilePath(renamed.volumeName), fileBeforeRename);
  assert.ok(fs.existsSync(meminfoFix.hostFilePath(renamed.volumeName)), 'still the same file, nothing moved');
});

test("cleanup removes the instance's generated directory", async () => {
  await meminfoFix.prepareBinds('to-delete', 2048);
  assert.ok(fs.existsSync(meminfoFix.hostFilePath('to-delete')));
  await meminfoFix.cleanup('to-delete');
  assert.ok(!fs.existsSync(path.dirname(meminfoFix.hostFilePath('to-delete'))));
});

test('ensureRcTrigger re-installs the .rc for a capped instance and never throws', async () => {
  const copies = [];
  await meminfoFix.ensureRcTrigger({ name: 'x', containerId: 'c1', memoryMb: 3072 }, { copyIn: async (src, dest) => copies.push(dest) });
  assert.deepStrictEqual(copies, [meminfoFix.RC_TARGET]);
  await meminfoFix.ensureRcTrigger({ name: 'uncapped', containerId: 'c2', memoryMb: null }, { copyIn: async () => copies.push('no') });
  assert.strictEqual(copies.length, 1);
  await assert.doesNotReject(meminfoFix.ensureRcTrigger({ name: 'y', containerId: 'c3', memoryMb: 1024 }, { copyIn: async () => { throw new Error('docker cp failed'); } }));
});
