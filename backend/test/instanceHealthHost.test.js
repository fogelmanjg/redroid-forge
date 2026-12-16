'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  createInstanceHealthHost, parseDockerTop, findSystemServer, findPreInitialized, findHungHelpers,
} = require('../../helper/instanceHealthHost');

// #81 piece 2: the host-side gatherer on the helper. The I/O (docker top / ps / /proc) is injected
// so the brittle parsing is tested without a real daemon, root or instance.

const DOCKER_TOP = [
  'PID                 STAT                ELAPSED             COMMAND',
  '12001               Ss                  7200                /init',
  '12050               S                   7100                zygote64',
  '12120               Sl                  7050                system_server',
  '12300               S                   30                  <pre-initialized>',
  '12777               S                   620                 com.ea.game.pvz2_row',
].join('\n');

test('parseDockerTop: pid, stat, age (seconds->ms) and the full args line', () => {
  const rows = parseDockerTop(DOCKER_TOP);
  assert.strictEqual(rows.length, 5);
  assert.deepStrictEqual(rows[2], { pid: 12120, stat: 'Sl', ageMs: 7050 * 1000, args: 'system_server' });
  assert.strictEqual(rows[3].args, '<pre-initialized>');
});

test('parseDockerTop: empty / header-only input is []', () => {
  assert.deepStrictEqual(parseDockerTop(''), []);
  assert.deepStrictEqual(parseDockerTop('PID STAT ELAPSED COMMAND'), []);
});

test('findSystemServer: matches system_server, not zygote or an app', () => {
  const rows = parseDockerTop(DOCKER_TOP);
  assert.strictEqual(findSystemServer(rows).pid, 12120);
  assert.strictEqual(findSystemServer(parseDockerTop('PID STAT ELAPSED COMMAND\n1 S 1 zygote64')), null);
});

test('findPreInitialized: only the stuck zygote children, with age', () => {
  const pre = findPreInitialized(parseDockerTop(DOCKER_TOP));
  assert.deepStrictEqual(pre, [{ ageMs: 30 * 1000 }]);
});

test('findHungHelpers: an adb client for THIS port doing a known op', () => {
  const ps = [
    '  999  10 /usr/lib/systemd/systemd',
    ' 4321 11000 adb -s 127.0.0.1:5700 exec-out screencap -p',   // this instance, hung 3h-ish
    ' 4400   5 adb -s 127.0.0.1:5700 exec-out screencap -p',     // same instance, fresh
    ' 4500 9000 adb -s 127.0.0.1:5999 shell dumpsys',            // a DIFFERENT instance's port
    ' 4600 9000 some-proc that mentions 5700 but is not adb',    // not adb
  ].join('\n');
  const found = findHungHelpers(ps, 5700);
  assert.strictEqual(found.length, 2);
  assert.deepStrictEqual(found.map((h) => h.ageMs).sort((a, b) => a - b), [5 * 1000, 11000 * 1000]);
  assert.ok(found.every((h) => /screencap/.test(h.cmd)));
});

test('snapshot: healthy instance -> system_server present, not D, no helpers', async () => {
  const host = createInstanceHealthHost({
    run: async (file, args) => {
      if (file === 'docker') return DOCKER_TOP;
      if (file === 'ps') return ' 4321 5 adb -s 127.0.0.1:5700 exec-out screencap -p'; // fresh, fine
      throw new Error(`unexpected ${file}`);
    },
    readThreadStates: async () => ['S', 'S', 'S'],
  });
  const snap = await host.snapshot({ containerId: 'redroid-pvz2-juan', adbPort: 5700 });
  assert.strictEqual(snap.containerRunning, true);
  assert.deepStrictEqual(snap.systemServer, { present: true, state: 'S', binderDState: false, ageMs: 7050 * 1000 });
  assert.deepStrictEqual(snap.preInitialized, [{ ageMs: 30 * 1000 }]);
  assert.strictEqual(snap.hungHelpers.length, 1);
});

test('snapshot: a system_server thread in D is reported as binderDState', async () => {
  const host = createInstanceHealthHost({
    run: async (file) => (file === 'docker' ? DOCKER_TOP : ''),
    readThreadStates: async (pid) => { assert.strictEqual(pid, 12120); return ['S', 'D', 'S']; },
  });
  const snap = await host.snapshot({ containerId: 'c', adbPort: 5700 });
  assert.strictEqual(snap.systemServer.binderDState, true);
});

test('snapshot: container not running (docker top fails) -> empty view, not wedged', async () => {
  const host = createInstanceHealthHost({
    run: async () => { throw new Error('No such container'); },
    readThreadStates: async () => [],
  });
  const snap = await host.snapshot({ containerId: 'c', adbPort: 5700 });
  assert.deepStrictEqual(snap, { systemServer: null, preInitialized: [], hungHelpers: [], containerRunning: false });
});

test('snapshot: docker top returns nothing (flaky) -> observed:false, NOT a wedge', async () => {
  // A running container always has init/zygote/dozens of procs; zero rows = observation failure.
  for (const out of ['', 'PID                 STAT                ELAPSED             COMMAND']) {
    const host = createInstanceHealthHost({ run: async () => out, readThreadStates: async () => [] });
    const snap = await host.snapshot({ containerId: 'c', adbPort: 5700 });
    assert.deepStrictEqual(snap, { observed: false });
  }
});

test('snapshot: missing system_server -> present:false', async () => {
  const top = 'PID STAT ELAPSED COMMAND\n1 Ss 10 /init\n2 S 9 zygote64';
  const host = createInstanceHealthHost({ run: async () => top, readThreadStates: async () => [] });
  const snap = await host.snapshot({ containerId: 'c' });
  assert.deepStrictEqual(snap.systemServer, { present: false });
});

test('snapshot: rejects a bad container id and a bad port', async () => {
  const host = createInstanceHealthHost({ run: async () => '', readThreadStates: async () => [] });
  await assert.rejects(() => host.snapshot({ containerId: 'bad name;rm -rf' }), /invalid containerId/);
  await assert.rejects(() => host.snapshot({ containerId: 'ok', adbPort: 'nope' }), /invalid adbPort/);
});

// ---- #81 piece 4: actions ----

const PS_WITH_HUNG = [
  ' 4321 11000 adb -s 127.0.0.1:5700 exec-out screencap -p', // stuck ~3h
  ' 4400   10 adb -s 127.0.0.1:5700 exec-out screencap -p',  // fresh (10s)
  ' 4500 9000 adb -s 127.0.0.1:5999 shell dumpsys',          // another instance
].join('\n');

test('killHelpers: kills only the stuck helper for this port, never a fresh one', async () => {
  const killed = [];
  const host = createInstanceHealthHost({
    run: async (file) => (file === 'ps' ? PS_WITH_HUNG : ''),
    kill: (pid, sig) => { assert.strictEqual(sig, 'SIGKILL'); killed.push(pid); },
    readThreadStates: async () => [],
  });
  const r = await host.killHelpers({ containerId: 'redroid-x', adbPort: 5700 });
  assert.deepStrictEqual(killed, [4321]);         // 4400 is under the 60s floor; 4500 is another port
  assert.deepStrictEqual(r.killed, [4321]);
});

test('killHelpers: the min-age floor cannot be lowered below 60s by the caller', async () => {
  const killed = [];
  const host = createInstanceHealthHost({
    run: async (file) => (file === 'ps' ? PS_WITH_HUNG : ''),
    kill: (pid) => killed.push(pid),
    readThreadStates: async () => [],
  });
  await host.killHelpers({ containerId: 'x', adbPort: 5700, minAgeMs: 0 }); // tries to lower the floor
  assert.deepStrictEqual(killed, [4321]); // 4400 (10s) still spared
});

test('killHelpers: rejects a bad container/port', async () => {
  const host = createInstanceHealthHost({ run: async () => '', kill: () => {}, readThreadStates: async () => [] });
  await assert.rejects(() => host.killHelpers({ containerId: 'x', adbPort: 'no' }), /invalid adbPort/);
  await assert.rejects(() => host.killHelpers({ containerId: 'bad;rm', adbPort: 5700 }), /invalid containerId/);
});

test('restartSystemServer: kills the re-derived system_server pid', async () => {
  const killed = [];
  const host = createInstanceHealthHost({
    run: async (file) => (file === 'docker' ? DOCKER_TOP : ''),
    kill: (pid, sig) => { assert.strictEqual(sig, 'SIGKILL'); killed.push(pid); },
    readThreadStates: async () => [],
  });
  const r = await host.restartSystemServer({ containerId: 'redroid-cifi' });
  assert.deepStrictEqual(killed, [12120]);
  assert.strictEqual(r.killed, 12120);
});

test('restartSystemServer: no system_server -> nothing killed, reported', async () => {
  const host = createInstanceHealthHost({
    run: async () => 'PID STAT ELAPSED COMMAND\n1 Ss 10 /init',
    kill: () => { throw new Error('should not kill'); },
    readThreadStates: async () => [],
  });
  const r = await host.restartSystemServer({ containerId: 'x' });
  assert.strictEqual(r.killed, null);
});

test('restartSystemServer: container not running -> rejects', async () => {
  const host = createInstanceHealthHost({
    run: async () => { throw new Error('No such container'); },
    kill: () => {}, readThreadStates: async () => [],
  });
  await assert.rejects(() => host.restartSystemServer({ containerId: 'x' }), /not running/);
});
