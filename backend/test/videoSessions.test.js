// #53: history of video sessions (scrcpy) per instance.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vs = require('../src/lib/videoSessions');

const CID = 'a'.repeat(64);
const CID2 = 'b'.repeat(64);

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'rf-vs-')); }

function fakeProc(root, pid, { comm = 'main', argv, cgroup, startTicks }) {
  const d = path.join(root, String(pid));
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'comm'), `${comm}\n`);
  fs.writeFileSync(path.join(d, 'cmdline'), `${argv.join('\0')}\0`);
  fs.writeFileSync(path.join(d, 'cgroup'), `0::${cgroup}\n`);
  // fields after "(comm)": state is field 3; starttime is field 22
  const rest = Array.from({ length: 20 }, (_, i) => (i === 0 ? 'S' : String(i)));
  rest[19] = String(startTicks);
  fs.writeFileSync(path.join(d, 'stat'), `${pid} (${comm}) ${rest.join(' ')}\n`);
}

test('parseStartTicks counts fields after the last ")" (comm can hold spaces and parens)', () => {
  const rest = Array.from({ length: 25 }, (_, i) => String(i + 3)); // fields 3..27
  assert.equal(vs.parseStartTicks(`42 (we(ird) name) ${rest.join(' ')}`), 22);
  assert.equal(vs.parseStartTicks('garbage'), null);
});

test('containerIdFromCgroup: systemd and cgroupfs layouts, nested Android cgroups', () => {
  assert.equal(vs.containerIdFromCgroup(`0::/system.slice/docker-${CID}.scope/uid_0/pid_298`), CID);
  assert.equal(vs.containerIdFromCgroup(`0::/docker/${CID}`), CID);
  assert.equal(vs.containerIdFromCgroup('0::/user.slice/user-1000.slice'), null);
});

test('scanServers finds scrcpy servers only, with their container, start time and scid', () => {
  const root = tmp();
  fs.writeFileSync(path.join(root, 'stat'), 'cpu 1 2 3\nbtime 1000\n');
  fakeProc(root, 10, { argv: ['app_process', '/', 'com.genymobile.scrcpy.Server', '5.0.1', 'scid=77d42d78'], cgroup: `/system.slice/docker-${CID}.scope/uid_0/pid_298`, startTicks: 500 });
  fakeProc(root, 11, { argv: ['app_process', '/', 'com.genymobile.scrcpy.CleanUp', '0'], cgroup: `/system.slice/docker-${CID}.scope/uid_0/pid_298`, startTicks: 501 });
  fakeProc(root, 12, { comm: 'bash', argv: ['bash', '-c', 'com.genymobile.scrcpy.Server'], cgroup: '/user.slice', startTicks: 502 });
  fakeProc(root, 13, { argv: ['app_process', '/', 'com.genymobile.scrcpy.Server', '5.0.1'], cgroup: '/user.slice', startTicks: 503 });
  const found = vs.scanServers({ procRoot: root });
  assert.equal(found.length, 1);
  assert.deepEqual(found[0], { key: '10:500', pid: 10, containerId: CID, startedMs: 1000 * 1000 + 5000, scid: '77d42d78' });
});

test('readMemory: used leaves out the inactive page cache', () => {
  const root = tmp();
  const d = path.join(root, 'system.slice', `docker-${CID}.scope`);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'memory.current'), `${2048 * 1024 * 1024}\n`);
  fs.writeFileSync(path.join(d, 'memory.stat'), `anon 1\nfile 9\ninactive_file ${512 * 1024 * 1024}\n`);
  assert.deepEqual(vs.readMemory(CID, { cgroupRoot: root }), { currentMb: 2048, usedMb: 1536 });
  assert.equal(vs.readMemory(CID2, { cgroupRoot: root }), null);
});

test('memoryFromStats maps the helper instance-mem-stats bytes to readMemory shape (walled path)', () => {
  assert.deepEqual(
    vs.memoryFromStats({ currentBytes: 2048 * 1024 * 1024, inactiveFileBytes: 512 * 1024 * 1024 }),
    { currentMb: 2048, usedMb: 1536 },
  );
  assert.equal(vs.memoryFromStats({ currentBytes: 0 }), null);
  assert.equal(vs.memoryFromStats(null), null);
});

test('selectToKeep: same rule as the crash logs; open sessions always stay', () => {
  const now = Date.parse('2026-12-10T00:00:00Z');
  const old = (i) => ({ startedAt: new Date(now - 3 * 86400000 - i * 1000).toISOString(), endedAt: new Date(now - 3 * 86400000).toISOString() });
  const sessions = Array.from({ length: 5 }, (_, i) => old(i));
  sessions.push({ startedAt: new Date(now - 5 * 86400000).toISOString(), endedAt: null });
  const kept = vs.selectToKeep(sessions, { now, keepLast: 2, keepMs: 86400000 });
  assert.equal(kept.length, 3);
  assert.ok(kept.some((s) => s.endedAt === null));
});

function harness() {
  const dir = tmp();
  const inst = { id: 'i1', name: 'game', containerId: CID, memoryMb: 3072 };
  let t = Date.parse('2026-12-02T20:00:00Z');
  let servers = [];
  let mem = 1000;
  let running = [inst];
  const logs = [];
  let own = new Set();
  const tracker = vs.createTracker({
    listRunning: async () => running,
    ownScids: () => own,
    scan: () => servers,
    memory: () => ({ currentMb: mem + 200, usedMb: mem }),
    dir,
    now: () => t,
    log: (m) => logs.push(m),
  });
  return {
    dir, inst, tracker, logs,
    at(ms) { t = ms; }, now: () => t,
    set servers(v) { servers = v; }, set mem(v) { mem = v; }, set running(v) { running = v; }, set own(v) { own = v; },
  };
}

test('tracker: start with memory before and peak after, then the end', async () => {
  const h = harness();
  const t0 = h.now();
  await h.tracker.tick(); // memory sample before the connection (1000 MB)
  h.at(t0 + 3000);
  h.mem = 1300;
  h.servers = [{ key: '10:1', pid: 10, containerId: CID, startedMs: t0 + 2000, scid: 'x' }];
  await h.tracker.tick();
  h.at(t0 + 6000); h.mem = 1450; await h.tracker.tick();
  h.at(t0 + 9000); h.mem = 1400; await h.tracker.tick();
  h.at(t0 + 60000); h.mem = 1900; await h.tracker.tick(); // after the peak window: not the peak
  let [s] = vs.list('i1', { dir: h.dir });
  assert.equal(s.kind, 'external');
  assert.equal(s.startedAt, new Date(t0 + 2000).toISOString());
  assert.equal(s.memoryBefore.usedMb, 1000);
  assert.equal(s.memoryPeakAfter.usedMb, 1450);
  assert.equal(s.memoryLimitMb, 3072);
  assert.equal(s.endedAt, null);

  h.servers = [];
  h.at(t0 + 90000);
  await h.tracker.tick();
  [s] = vs.list('i1', { dir: h.dir });
  assert.equal(s.endedAt, new Date(t0 + 90000).toISOString());
  assert.ok(h.logs.some((l) => /external video session started/.test(l)));
  assert.ok(h.logs.some((l) => /ended after 88s/.test(l)));
});

test('tracker: own viewer sessions are "viewer"; a reused pid is a new session', async () => {
  const h = harness();
  h.own = new Set(['abc']);
  h.servers = [{ key: '10:1', pid: 10, containerId: CID, startedMs: h.now(), scid: 'abc' }];
  await h.tracker.tick();
  h.servers = [{ key: '10:999', pid: 10, containerId: CID, startedMs: h.now() + 1000, scid: 'zzz' }];
  h.at(h.now() + 3000);
  await h.tracker.tick();
  const list = vs.list('i1', { dir: h.dir });
  assert.equal(list.length, 2);
  assert.equal(list[0].kind, 'external');
  assert.equal(list[1].kind, 'viewer');
  assert.ok(list[1].endedAt);
});

test('tracker: servers of containers that are not instances are ignored; stopping the instance ends its session', async () => {
  const h = harness();
  h.servers = [
    { key: '10:1', pid: 10, containerId: CID, startedMs: h.now(), scid: null },
    { key: '20:1', pid: 20, containerId: CID2, startedMs: h.now(), scid: null },
  ];
  await h.tracker.tick();
  assert.equal(h.tracker._open.size, 1);
  h.running = [];
  h.servers = [];
  h.at(h.now() + 3000);
  await h.tracker.tick();
  assert.ok(vs.list('i1', { dir: h.dir })[0].endedAt);
  assert.ok(h.logs.some((l) => /instance stopped/.test(l)));
});

test('tracker: after a forge restart, a still-running session continues and a gone one is marked', async () => {
  const h = harness();
  h.servers = [
    { key: '10:1', pid: 10, containerId: CID, startedMs: h.now(), scid: null },
    { key: '11:1', pid: 11, containerId: CID, startedMs: h.now(), scid: null },
  ];
  await h.tracker.tick();
  // a new tracker = the forge restarted; only pid 10 is still there
  const t2 = h.now() + 60000;
  const again = vs.createTracker({
    listRunning: async () => [h.inst], scan: () => [{ key: '10:1', pid: 10, containerId: CID, startedMs: 0, scid: null }],
    memory: () => null, dir: h.dir, now: () => t2, log: () => {},
  });
  await again.tick();
  const byKey = Object.fromEntries(JSON.parse(fs.readFileSync(vs.fileFor('i1', h.dir), 'utf8')).map((s) => [s.key, s]));
  assert.equal(byKey['10:1'].endedAt, null);
  assert.equal(byKey['11:1'].endedWhileForgeWasDown, true);
  assert.ok(byKey['11:1'].endedAt);
  assert.equal(again._open.size, 1);
});

test('describeRecent: one line per session of the last half hour, for a crash capture', async () => {
  const h = harness();
  await h.tracker.tick();
  h.servers = [{ key: '10:1', pid: 10, containerId: CID, startedMs: h.now() + 1000, scid: null }];
  h.at(h.now() + 3000); h.mem = 1500;
  await h.tracker.tick();
  const lines = vs.describeRecent('i1', { now: h.now(), dir: h.dir });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^external .* -> still open, used memory 1000 -> 1500 MB$/);
});

test('cleanup removes the history of a deleted instance', async () => {
  const h = harness();
  h.servers = [{ key: '10:1', pid: 10, containerId: CID, startedMs: h.now(), scid: null }];
  await h.tracker.tick();
  assert.equal(vs.list('i1', { dir: h.dir }).length, 1);
  vs.cleanup('i1', { dir: h.dir });
  assert.equal(vs.list('i1', { dir: h.dir }).length, 0);
});
