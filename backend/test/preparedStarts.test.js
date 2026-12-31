'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ps = require('../src/lib/preparedStarts');
const watcher = require('../src/lib/externalStartWatcher');

function tmpFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prepared-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'p.json');
}

test('the recorded start is prepared; a later start of the same container is not', (t) => {
  const f = tmpFile(t);
  assert.equal(ps.isFirstRun(f), true);
  ps.record('c1', 'T1', ['c1'], f);
  assert.equal(ps.isFirstRun(f), false);
  assert.equal(ps.isPrepared('c1', 'T1', f), true);
  assert.equal(ps.isPrepared('c1', 'T2', f), false); // host reboot
  assert.equal(ps.isPrepared('c2', 'T1', f), false); // the app died before finishing its steps
});

test('recording keeps the other instances and drops deleted containers', (t) => {
  const f = tmpFile(t);
  ps.record('c1', 'T1', ['c1'], f);
  ps.record('gone', 'T1', ['c1', 'gone'], f);
  ps.record('c2', 'T1', ['c1', 'c2'], f);
  assert.equal(ps.isPrepared('c1', 'T1', f), true);
  assert.equal(ps.isPrepared('gone', 'T1', f), false);
});

test('boot and the Docker event racing for the same start run the steps once', async () => {
  let runs = 0;
  const steps = async () => { runs++; await new Promise((r) => setTimeout(r, 10)); };
  const inst = { id: 'i1', name: 'a' };
  await Promise.all([watcher.reconcile(inst, steps), watcher.reconcile(inst, steps)]);
  assert.equal(runs, 1);
});
