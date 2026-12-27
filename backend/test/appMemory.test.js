// #50: the apps using an instance's memory, read from the host.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const am = require('../src/lib/appMemory');
const forgeMode = require('../src/lib/forgeMode');

test('state from the priority Android gives a process', () => {
  assert.equal(am.stateFromAdj(-800), 'persistent');
  assert.equal(am.stateFromAdj(0), 'foreground');
  assert.equal(am.stateFromAdj(200), 'perceptible');
  assert.equal(am.stateFromAdj(700), 'service');
  assert.equal(am.stateFromAdj(905), 'cached');
  assert.equal(am.stateFromAdj(NaN), 'unknown');
});

test('groups processes into apps: by uid, isolated ones by name, highest priority wins, biggest first', () => {
  const byUid = am.parsePackagesList('com.game 10100 0 /data/user/0/com.game default:targetSdkVersion=34 none 0 0\n'
    + 'com.android.vending 10047 0 /data x\ncom.android.contacts 10010 0 /d x\ncom.android.providers.contacts 10010 0 /d x\n');
  const procs = [
    { pid: 1, uid: 10100, name: 'com.game', adj: 0, pssKb: 900 * 1024 },
    { pid: 2, uid: 10100, name: 'com.game:remote', adj: 905, pssKb: 50 * 1024 },
    { pid: 3, uid: 10047, name: 'com.android.vending', adj: 905, pssKb: 60 * 1024 },
    { pid: 4, uid: 99000, name: 'com.android.webview:sandboxed_process0:x', adj: 905, pssKb: 30 * 1024 },
    { pid: 5, uid: 10010, name: 'android.process.acore', adj: 700, pssKb: 10 * 1024 },
  ];
  const apps = am.groupApps(procs, byUid, { thirdParty: new Set(['com.game']), backgroundDenied: ['com.game'] });
  assert.deepEqual(apps.map((a) => a.package), ['com.game', 'com.android.vending', 'com.android.webview', 'com.android.contacts']);
  const game = apps[0];
  assert.equal(game.pssMb, 950);
  assert.equal(game.state, 'foreground');
  assert.equal(game.processes.length, 2);
  assert.equal(game.userApp, true);
  assert.equal(game.backgroundAllowed, false);
  assert.equal(apps[1].userApp, false);
  assert.deepEqual(apps[3].sharedWith, ['com.android.providers.contacts']);
});

test('reads processes from a /proc tree and the nested cgroups of the container', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'am-'));
  try {
    const cid = 'a'.repeat(64);
    const cg = path.join(root, 'cg', 'system.slice', `docker-${cid}.scope`);
    fs.mkdirSync(path.join(cg, 'uid_10100', 'pid_42'), { recursive: true });
    fs.writeFileSync(path.join(cg, 'cgroup.procs'), '1\n');
    fs.writeFileSync(path.join(cg, 'uid_10100', 'pid_42', 'cgroup.procs'), '42\n');
    const proc = (pid, uid, name, adj, pss) => {
      const d = path.join(root, 'proc', String(pid));
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'status'), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      fs.writeFileSync(path.join(d, 'cmdline'), `${name}\0`);
      fs.writeFileSync(path.join(d, 'oom_score_adj'), `${adj}\n`);
      fs.writeFileSync(path.join(d, 'smaps_rollup'), `Rss: 1 kB\nPss:   ${pss} kB\n`);
    };
    proc(1, 0, 'init', -1000, 100);
    proc(42, 10100, 'com.game', 0, 2048);
    assert.deepEqual(am.containerPids(cid, { cgroupRoot: path.join(root, 'cg') }).sort(), [1, 42]);
    assert.equal(am.readProcess(1, path.join(root, 'proc')), null); // not an app
    assert.deepEqual(am.readProcess(42, path.join(root, 'proc')), { pid: 42, uid: 10100, name: 'com.game', adj: 0, pssKb: 2048 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('package names and the cached limit are checked before anything runs', () => {
  for (const bad of ['', 'game', '; rm -rf /', 'com.game; reboot', '../x']) assert.throws(() => am.assertPackage(bad), /package/, bad);
  assert.doesNotThrow(() => am.assertPackage('com.game_2.x'));
  assert.doesNotThrow(() => am.assertCachedLimit(null));
  assert.doesNotThrow(() => am.assertCachedLimit(16));
  for (const bad of [0, 3, 65, 1.5, NaN]) assert.throws(() => am.assertCachedLimit(bad), /maxCachedApps/, String(bad));
});

test('what is put back at every start, after Android has booted', () => {
  assert.equal(am.reapplyScript({}), null);
  const s = am.reapplyScript({ backgroundDenied: ['com.a', 'bad; reboot'], maxCachedApps: 12 });
  assert.match(s, /^\[ "\$\(getprop sys\.boot_completed\)" = 1 \] \|\| exit 3; /);
  assert.match(s, /cmd appops set com\.a RUN_ANY_IN_BACKGROUND ignore/);
  assert.doesNotMatch(s, /reboot/);
  assert.match(s, /device_config put activity_manager max_cached_processes 12/);
});

const dedicated = require('../src/lib/dedicatedApp');
const { checkCachedAppsLimit } = require('../src/lib/doctor');

const app = (pkg, state) => ({ package: pkg, state });

test('dedicated: closes what is cached only while the dedicated app is on screen, never the app itself', () => {
  const apps = [app('com.game', 'foreground'), app('com.android.vending', 'cached'), app('org.mozilla.firefox', 'cached'),
    app('com.google.android.gms', 'perceptible')];
  assert.deepEqual(dedicated.toClose(apps, 'com.game'), ['com.android.vending', 'org.mozilla.firefox']);
  // the game's own helper process grouped under it, cached, is the game: not closed
  assert.deepEqual(dedicated.toClose([app('com.game', 'foreground'), app('com.x', 'cached')], 'com.game'), ['com.x']);
  // an ad opened the Play Store on screen: the game is not in front, nothing is closed
  assert.deepEqual(dedicated.toClose([app('com.game', 'service'), app('com.android.vending', 'foreground')], 'com.game'), []);
  assert.deepEqual(dedicated.toClose([app('com.android.vending', 'cached')], 'com.game'), []); // game not running
});

test('dedicated: one tick runs a single am kill per package left in the cache', async () => {
  const seen = [];
  const exec = async (cmd, args) => { seen.push(args); return { stdout: '' }; };
  const list = async () => ({ apps: [app('com.game', 'foreground'), app('com.android.vending', 'cached'), app('bad;reboot', 'cached')] });
  const closed = await dedicated.tickOne({ containerId: 'c', dedicatedApp: 'com.game' }, { list, exec });
  assert.deepEqual(closed, ['com.android.vending']);
  assert.deepEqual(seen, [['exec', 'c', 'sh', '-c', 'am kill com.android.vending']]);
  assert.deepEqual(await dedicated.tickOne({ containerId: 'c', dedicatedApp: 'com.game' }, { list: async () => null, exec }), []);
});

test('Doctor: instances with Android\'s own cached limit get a one-click fix', () => {
  assert.equal(checkCachedAppsLimit({ list: () => [{ id: 'a', name: 'a', maxCachedApps: 16 }] }).status, 'ok');
  const w = checkCachedAppsLimit({ list: () => [{ id: 'a', name: 'a', maxCachedApps: 16 }, { id: 'b', name: 'pvz2' }] });
  assert.equal(w.status, 'warn');
  assert.match(w.detail, /^pvz2 keeps Android's own limit/);
  assert.deepEqual(w.actions, [{
    kind: 'call', method: 'POST', path: '/instances/b/apps/cached-limit', body: { maxCachedApps: 16 },
    label: 'doctor.action.setCachedLimit', params: { name: 'pvz2', n: 16 },
  }]);
});

// Walled (#71): list() cannot read host /proc, so it gathers from the helper and groups in the forge.
test('list (walled): gathers raw data from the helper, groups into apps in the forge', async () => {
  forgeMode._setForTests(true);
  try {
    const helper = {
      instanceAppMemory: async (containerId) => {
        assert.equal(containerId, 'redroid-w');
        return {
          running: true,
          processes: [
            { pid: 1, uid: 10100, name: 'com.game', adj: 0, pssKb: 900 * 1024 },
            { pid: 2, uid: 10100, name: 'com.game:bg', adj: 905, pssKb: 50 * 1024 },
          ],
          packagesList: 'com.game 10100 0 /data/user/0/com.game default none 0 0\n',
          memory: { usedMb: 500, limitMb: 2048 },
        };
      },
    };
    const r = await am.list({ containerId: 'redroid-w', backgroundDenied: [] },
      { helper, exec: async () => ({ stdout: 'package:com.game\n' }) });
    assert.deepEqual(r.memory, { usedMb: 500, limitMb: 2048 }); // limit came from the slice, via the helper
    assert.equal(r.apps.length, 1);
    assert.equal(r.apps[0].package, 'com.game');
    assert.equal(r.apps[0].pssMb, 950);
    assert.equal(r.apps[0].state, 'foreground');
    assert.equal(r.apps[0].userApp, true); // pm list packages -3 (via exec) reported it third-party
  } finally {
    forgeMode._setForTests(null);
  }
});

test('list (walled): helper reports not running -> null', async () => {
  forgeMode._setForTests(true);
  try {
    const helper = { instanceAppMemory: async () => ({ running: false }) };
    assert.equal(await am.list({ containerId: 'x' }, { helper }), null);
  } finally {
    forgeMode._setForTests(null);
  }
});

test('amKill: runs `am kill <pkg>` via docker exec (background/cached only, never foreground)', async () => {
  const seen = [];
  await am.amKill('c1', 'com.example.cached', { exec: async (file, args) => { seen.push([file, ...args]); return { stdout: '' }; } });
  assert.deepEqual(seen, [['docker', 'exec', 'c1', 'am', 'kill', 'com.example.cached']]);
});

test('amKill: a bad package name is rejected before any exec', async () => {
  let called = false;
  await assert.rejects(
    am.amKill('c1', 'not a package;rm -rf', { exec: async () => { called = true; return { stdout: '' }; } }),
    /Not a package name/);
  assert.equal(called, false);
});
