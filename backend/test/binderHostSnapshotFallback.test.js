'use strict';

// #71 / 22-12-2026: a privileged ("easy mode") forge runs NO helper, so loadHostNodes' helper call
// fails. It used to leave the host legacy-binder snapshot empty, which made nextFreeSlot throw
// "binder legacy: there is no free slot ... extend devices= and reboot" even on a host with a dozen
// free, 0666 slots -- while the Doctor (which stat()s the nodes directly) correctly saw them. The
// fix: on helper failure, fall back to stat()ing the REAL host nodes via /proc/1/root/dev (pid:host,
// which the privileged compose has). These tests cover that fallback.

const test = require('node:test');
const assert = require('node:assert');

const binder = require('../src/lib/binder');

test('hostNodeSnapshotFromProc: exists + world-access from /proc/1/root/dev stat', () => {
  const modes = {
    '/proc/1/root/dev/binder': 0o20666,   // char device, 0666 -> world rw
    '/proc/1/root/dev/hwbinder': 0o20600, // 0600 -> NOT world accessible
  };
  const stat = (p) => {
    if (p in modes) return { mode: modes[p] };
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  const snap = binder.hostNodeSnapshotFromProc(['/dev/binder', '/dev/hwbinder', '/dev/vndbinder'], { stat });
  assert.deepStrictEqual(snap['/dev/binder'], { exists: true, worldAccessible: true });
  assert.deepStrictEqual(snap['/dev/hwbinder'], { exists: true, worldAccessible: false });
  assert.deepStrictEqual(snap['/dev/vndbinder'], { exists: false, worldAccessible: true });
});

test('loadHostNodes: helper down -> falls back to the /proc snapshot (privileged easy mode)', async () => {
  const helper = { binderCheckNodes: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } };
  const fromProc = (paths) => {
    const m = {};
    for (const p of paths) m[p] = { exists: true, worldAccessible: true };
    return m;
  };
  await binder.loadHostNodes({ helper, legacy: true, fromProc });
  assert.strictEqual(binder.hostExistsSync('/dev/binder1'), true);
  assert.strictEqual(binder.hostWorldAccessible('/dev/binder1'), true);
});

test('loadHostNodes: helper OK -> uses the helper snapshot, fallback not called', async () => {
  const helper = {
    binderCheckNodes: async () => ({ nodes: [{ path: '/dev/binder', exists: true, worldAccessible: true }] }),
  };
  let fellBack = false;
  const fromProc = () => { fellBack = true; return {}; };
  await binder.loadHostNodes({ helper, legacy: true, fromProc });
  assert.strictEqual(fellBack, false);
  assert.strictEqual(binder.hostExistsSync('/dev/binder'), true);
});
