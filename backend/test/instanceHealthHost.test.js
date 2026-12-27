'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  createInstanceHealthHost, parseDockerTop, findSystemServer, findPreInitialized, findTopApp, findHungHelpers,
} = require('../../helper/instanceHealthHost');

// #81 piece 2: the host-side gatherer on the helper. The I/O (docker top / ps / /proc) is injected
// so the brittle parsing is tested without a real daemon, root or instance.

const DOCKER_TOP = [
  'PID                 STAT                %CPU   ELAPSED             COMMAND',
  '12001               Ss                  0.0    7200                /init',
  '12050               S                   0.0    7100                zygote64',
  '12120               Sl                  1.5    7050                system_server',
  '12300               S                   0.0    30                  <pre-initialized>',
  '12777               S                   150    620                 com.ea.game.pvz2_row',
].join('\n');

test('parseDockerTop: pid, stat, pcpu, age (seconds->ms) and the full args line', () => {
  const rows = parseDockerTop(DOCKER_TOP);
  assert.strictEqual(rows.length, 5);
  assert.deepStrictEqual(rows[2], { pid: 12120, stat: 'Sl', pcpu: 1.5, ageMs: 7050 * 1000, args: 'system_server' });
  assert.strictEqual(rows[3].args, '<pre-initialized>');
  assert.strictEqual(rows[4].pcpu, 150);
});

test('parseDockerTop: empty / header-only input is []', () => {
  assert.deepStrictEqual(parseDockerTop(''), []);
  assert.deepStrictEqual(parseDockerTop('PID STAT %CPU ELAPSED COMMAND'), []);
});

test('findSystemServer: matches system_server, not zygote or an app', () => {
  const rows = parseDockerTop(DOCKER_TOP);
  assert.strictEqual(findSystemServer(rows).pid, 12120);
  assert.strictEqual(findSystemServer(parseDockerTop('PID STAT %CPU ELAPSED COMMAND\n1 S 0.0 1 zygote64')), null);
});

test('findTopApp: the top third-party package by %CPU, not Android/framework', () => {
  const top = parseDockerTop([
    'PID STAT %CPU ELAPSED COMMAND',
    '10 Sl 1.5 100 system_server',          // excluded: Android core
    '11 S 90 100 com.android.systemui',     // excluded: framework
    '12 S 40 100 com.google.android.gms',   // excluded: GMS
    '13 S 150 100 com.lavalabs.horderush',  // a third-party app, the runaway
    '14 S 20 100 com.OctocubeGamesCompany.CIFI', // another app, lower
    '15 S 99 100 /system/bin/surfaceflinger',    // excluded: /system path
  ].join('\n'));
  assert.deepStrictEqual(findTopApp(top), { name: 'com.lavalabs.horderush', pct: 150 });
  assert.strictEqual(findTopApp(parseDockerTop('PID STAT %CPU ELAPSED COMMAND\n1 Sl 99 10 system_server')), null);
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
  const top = 'PID STAT %CPU ELAPSED COMMAND\n1 Ss 0.0 10 /init\n2 S 0.0 9 zygote64';
  const host = createInstanceHealthHost({ run: async () => top, readThreadStates: async () => [] });
  const snap = await host.snapshot({ containerId: 'c' });
  assert.deepStrictEqual(snap.systemServer, { present: false });
});

test('snapshot: reports appCpu (top app) and mem.oomKills (from the cgroup)', async () => {
  const host = createInstanceHealthHost({
    run: async (file, args) => {
      if (file === 'docker' && args[0] === 'top') return DOCKER_TOP;
      if (file === 'docker' && args[0] === 'inspect') return '4242\n'; // container init pid
      if (file === 'ps') return '';
      throw new Error(`unexpected ${file} ${args}`);
    },
    readThreadStates: async () => ['S'],
    readFile: async (p) => {
      if (p === '/proc/4242/cgroup') return '0::/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope\n';
      // read from the per-instance SLICE (the scope's parent), where the cap and thus the OOM count live
      if (p === '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/memory.events') return 'low 0\nhigh 0\nmax 12\noom 5\noom_kill 372\n';
      throw new Error(`unexpected readFile ${p}`);
    },
  });
  const snap = await host.snapshot({ containerId: 'abc', adbPort: 5700 });
  assert.deepStrictEqual(snap.appCpu, { name: 'com.ea.game.pvz2_row', pct: 150 });
  assert.strictEqual(snap.mem.oomKills, 372); // oom_kill, not the 5 of `oom`
});

test('readOomKills: reads the slice (not the scope) and works when init is in the psiFix rf child', async () => {
  const sliceEvents = '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/memory.events';
  const scopeEvents = '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope/memory.events';
  const host = createInstanceHealthHost({
    run: async (file, args) => {
      if (file === 'docker' && args[0] === 'top') return DOCKER_TOP;
      if (file === 'docker' && args[0] === 'inspect') return '4242\n';
      return '';
    },
    readThreadStates: async () => ['S'],
    readFile: async (p) => {
      // init lives under the rf child: the leaf path ends in /rf, which has no memory.events
      if (p === '/proc/4242/cgroup') return '0::/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope/rf\n';
      if (p === sliceEvents) return 'oom 2\noom_kill 9\n';
      if (p === scopeEvents) throw new Error('must not read the scope -- the cap/OOM is on the slice');
      throw new Error(`unexpected readFile ${p}`);
    },
  });
  const snap = await host.snapshot({ containerId: 'abc', adbPort: 5700 });
  assert.strictEqual(snap.mem.oomKills, 9);
});

test('snapshot: oomKills is null (best-effort) when the cgroup cannot be read', async () => {
  const host = createInstanceHealthHost({
    run: async (file, args) => (file === 'docker' && args[0] === 'top' ? DOCKER_TOP : (file === 'docker' ? 'not-a-pid' : '')),
    readThreadStates: async () => ['S'],
    readFile: async () => { throw new Error('nope'); },
  });
  const snap = await host.snapshot({ containerId: 'c', adbPort: 5700 });
  assert.strictEqual(snap.mem.oomKills, null);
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
    run: async () => 'PID STAT %CPU ELAPSED COMMAND\n1 Ss 0.0 10 /init',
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

// Raw cgroup memory stats, read host-side (meminfoFix reads them from here in the walled layout).
test('memStats: resolves the scope from the init pid, reads current/file/inactive/swap', async () => {
  const files = {
    '/proc/777/cgroup': '0::/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope\n',
    '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope/memory.current': '1234567\n',
    '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope/memory.stat':
      'anon 100\nfile 500000\ninactive_file 300000\nslab 10\n',
    '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope/memory.swap.current': '4096\n',
  };
  const host = createInstanceHealthHost({
    run: async (file, args) => { assert.deepStrictEqual(args.slice(0, 2), ['inspect', '-f']); return '777\n'; },
    readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  const s = await host.memStats('abc');
  assert.deepStrictEqual(s, { currentBytes: 1234567, fileBytes: 500000, inactiveFileBytes: 300000, swapCurrentBytes: 4096 });
});

test('memStats: strips a child cgroup nested below the scope (e.g. psiFix rf), reads the scope', async () => {
  const scope = '/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope';
  const files = {
    '/proc/777/cgroup': `0::${scope}/rf\n`, // init is in the rf child; we want the scope, which aggregates it
    [`/sys/fs/cgroup${scope}/memory.current`]: '999\n',
    [`/sys/fs/cgroup${scope}/memory.stat`]: 'file 0\ninactive_file 0\n',
  };
  const host = createInstanceHealthHost({
    run: async () => '777\n',
    readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  const s = await host.memStats('abc');
  assert.strictEqual(s.currentBytes, 999);
  assert.strictEqual(s.swapCurrentBytes, 0); // swap file absent -> 0, not a throw
});

test('memStats: container not up (pid 0) or unreadable -> null', async () => {
  const down = createInstanceHealthHost({ run: async () => '0\n', readFile: async () => { throw new Error('nope'); } });
  assert.strictEqual(await down.memStats('x'), null);
  const nocurrent = createInstanceHealthHost({
    run: async () => '777\n',
    readFile: async (p) => (p === '/proc/777/cgroup' ? '0::/a/docker-abc.scope\n' : (() => { throw new Error('ENOENT'); })()),
  });
  assert.strictEqual(await nocurrent.memStats('abc'), null); // no memory.current -> skip the tick
});

test('memStats: R-02b -- the resolved scope must end in docker-<id>.scope (pid reuse) -> null', async () => {
  const host = createInstanceHealthHost({
    run: async () => '777\n',
    readFile: async (p) => (p === '/proc/777/cgroup'
      ? '0::/redroid.slice/redroid-forge.slice/redroid-forge-x.slice/docker-abc.scope\n'
      : (() => { throw new Error('must not read: scope does not match the requested id'); })()),
  });
  assert.strictEqual(await host.memStats('deadbeef'), null); // scope is docker-abc, not docker-deadbeef
});

test('memPressure: current from the scope, cap + pressure from the parent slice', async () => {
  const slice = '/redroid.slice/redroid-forge.slice/redroid-forge-x.slice';
  const scope = `${slice}/docker-abc.scope`;
  const files = {
    '/proc/777/cgroup': `0::${scope}/rf\n`, // init nested below the scope: still resolves to the scope + slice
    [`/sys/fs/cgroup${scope}/memory.current`]: '2000000000\n',
    [`/sys/fs/cgroup${slice}/memory.max`]: '4294967296\n',
    [`/sys/fs/cgroup${slice}/memory.pressure`]:
      'some avg10=12.34 avg60=5.00 avg300=1.00 total=123456\nfull avg10=3.21 avg60=1.00 avg300=0.50 total=6789\n',
  };
  const host = createInstanceHealthHost({
    run: async () => '777\n',
    readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  const p = await host.memPressure('abc');
  assert.deepStrictEqual(p, { currentBytes: 2000000000, limitBytes: 4294967296, pressureSome10: 12.34, pressureFull10: 3.21 });
});

test('memPressure: uncapped slice (memory.max=max) -> limitBytes null; current still read', async () => {
  const slice = '/redroid.slice/redroid-forge.slice/redroid-forge-x.slice';
  const scope = `${slice}/docker-abc.scope`;
  const files = {
    '/proc/777/cgroup': `0::${scope}\n`,
    [`/sys/fs/cgroup${scope}/memory.current`]: '500\n',
    [`/sys/fs/cgroup${slice}/memory.max`]: 'max\n',
    // no memory.pressure -> some/full stay null
  };
  const host = createInstanceHealthHost({
    run: async () => '777\n',
    readFile: async (p) => { if (p in files) return files[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  const p = await host.memPressure('abc');
  assert.deepStrictEqual(p, { currentBytes: 500, limitBytes: null, pressureSome10: null, pressureFull10: null });
});

test('memPressure: container not up (pid 0) -> null', async () => {
  const down = createInstanceHealthHost({ run: async () => '0\n', readFile: async () => { throw new Error('nope'); } });
  assert.strictEqual(await down.memPressure('x'), null);
});
