'use strict';

// #70/#71 -- the helper's host-side binderfs node creation (binder-ensure-nodes). Re-validates every
// name + slot range and does the BINDER_CTL_ADD ioctl (here with an injected execFileSync, so no real
// binderfs is touched).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBinderHost } = require('../../helper/binderHost');

function fakeFs({ present = [] } = {}) {
  const chmodded = [];
  return {
    chmodded,
    existsSync: (p) => present.some((n) => p.endsWith(`/${n}`)),
    chmodSync: (p, m) => chmodded.push([p, m]),
  };
}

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
