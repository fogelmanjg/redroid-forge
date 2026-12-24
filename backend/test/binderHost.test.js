'use strict';

// #70/#71 -- the helper's host-side binderfs node creation (binder-ensure-nodes). Re-validates every
// name + slot range and does the BINDER_CTL_ADD ioctl (here with an injected execFileSync, so no real
// binderfs is touched).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBinderHost, devMajor, devMinor } = require('../../helper/binderHost');

function fakeFs({ present = [] } = {}) {
  const chmodded = [];
  return {
    chmodded,
    existsSync: (p) => present.some((n) => p.endsWith(`/${n}`)),
    chmodSync: (p, m) => chmodded.push([p, m]),
  };
}

test('devMajor/devMinor decode a legacy binder rdev with a minor > 255 (full glibc encoding)', () => {
  // makedev(10, 260): the naive (rdev>>8, rdev&0xff) would give minor 4, not 260. #88 depends on this.
  const rdev = 1051140; // = makedev(10, 260)
  assert.equal(devMajor(rdev), 10);
  assert.equal(devMinor(rdev), 260);
  // binderfs-style small numbers still decode correctly.
  assert.equal(devMajor(0xee00 + 3), 238); // makedev(238, 3)
  assert.equal(devMinor(0xee00 + 3), 3);
});

test('check reports exists/worldAccessible + the real major:minor of each node (#88)', () => {
  const statSync = (p) => {
    if (p === '/dev/binder') return { mode: 0o20666, rdev: 1051140 };   // 0666, makedev(10,260)
    if (p === '/dev/hwbinder') return { mode: 0o20600, rdev: 1051141 }; // 0600, makedev(10,261)
    const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e;
  };
  const rt = createBinderHost({ fs: { statSync } });
  const { nodes } = rt.check({ paths: ['/dev/binder', '/dev/hwbinder', '/dev/vndbinder'] });
  assert.deepEqual(nodes[0], { path: '/dev/binder', exists: true, worldAccessible: true, major: 10, minor: 260 });
  assert.deepEqual(nodes[1], { path: '/dev/hwbinder', exists: true, worldAccessible: false, major: 10, minor: 261 });
  assert.deepEqual(nodes[2], { path: '/dev/vndbinder', exists: false, worldAccessible: true });
});

test('ensureNodes creates missing nodes via the ioctl and chmods them 0666; skips existing', () => {
  const execd = [];
  const fs = fakeFs({ present: ['binder4'] });
  const rt = createBinderHost({ fs, execFileSync: (file, args) => execd.push({ file, args }) });
  const r = rt.ensureNodes({ names: ['binder4', 'hwbinder4', 'vndbinder4'] });
  assert.deepEqual(r.existing, ['binder4']);
  assert.deepEqual(r.created, ['hwbinder4', 'vndbinder4']);
  assert.equal(execd.length, 2);                 // only the two missing ones were created
  assert.ok(execd.every((c) => c.file === 'python3'));
  assert.deepEqual(fs.chmodded.map(([p]) => p), ['/dev/binderfs/hwbinder4', '/dev/binderfs/vndbinder4']);
});

test('ensureNodes rejects a name that is not a binderfs node (no ioctl runs)', () => {
  let ran = false;
  const rt = createBinderHost({ fs: fakeFs(), execFileSync: () => { ran = true; } });
  assert.throws(() => rt.ensureNodes({ names: ['binder4', 'rm -rf /'] }), /BINDER_BAD_REQUEST|not a binderfs node name/);
  assert.equal(ran, false); // validated the whole set before creating anything
});

test('ensureNodes rejects a slot outside this helper\'s allowed range', () => {
  const rt = createBinderHost({ fs: fakeFs(), execFileSync: () => {}, slotRange: { start: 4, end: 7 } });
  assert.throws(() => rt.ensureNodes({ names: ['binder3'] }), /outside this helper's allowed range 4-7/);
  // within range is fine
  assert.doesNotThrow(() => rt.ensureNodes({ names: ['binder5'] }));
});

test('ensureNodes rejects an empty request', () => {
  const rt = createBinderHost({ fs: fakeFs(), execFileSync: () => {} });
  assert.throws(() => rt.ensureNodes({ names: [] }), /non-empty array/);
});

test('ensureNodes interpolates only validated names into the ioctl script (no injection surface)', () => {
  const execd = [];
  const rt = createBinderHost({ fs: fakeFs(), execFileSync: (f, a) => execd.push(a[1]) });
  rt.ensureNodes({ names: ['vndbinder12'] });
  assert.match(execd[0], /dev\.name = b"vndbinder12"/);
});

test('GHSA-89hw L-03: ensureLegacyWorldAccess chmods 0666 only existing non-accessible legacy nodes', () => {
  const chmodded = [];
  const statSync = (p) => {
    if (p === '/dev/binder') return { mode: 0o20666 };  // already world-accessible
    if (p === '/dev/hwbinder') return { mode: 0o20600 }; // needs chmod
    const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; // vndbinder missing (cannot create here)
  };
  const rt = createBinderHost({ fs: { statSync, chmodSync: (p, m) => chmodded.push([p, m]) } });
  const r = rt.ensureLegacyWorldAccess({ paths: ['/dev/binder', '/dev/hwbinder', '/dev/vndbinder'] });
  assert.deepEqual(r.chmodded, ['/dev/hwbinder']);
  assert.deepEqual(r.alreadyOk, ['/dev/binder']);
  assert.deepEqual(r.missing, ['/dev/vndbinder']);
  assert.deepEqual(chmodded, [['/dev/hwbinder', 0o666]]);
});

test('GHSA-89hw L-03: ensureLegacyWorldAccess validates every path before touching anything', () => {
  const chmodded = [];
  const rt = createBinderHost({ fs: { statSync: () => ({ mode: 0o20600 }), chmodSync: (p, m) => chmodded.push([p, m]) } });
  assert.throws(() => rt.ensureLegacyWorldAccess({ paths: ['/dev/binder', '/etc/passwd'] }), /not a binder device node/);
  assert.equal(chmodded.length, 0); // bad path fails the whole request, nothing half-applied
  assert.throws(() => rt.ensureLegacyWorldAccess({ paths: [] }), /non-empty array/);
});
