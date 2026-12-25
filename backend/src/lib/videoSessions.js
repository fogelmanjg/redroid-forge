'use strict';

// History of video sessions (scrcpy) per instance (#53), to set them against crashes.
//
// Why: apps in the foreground seem to close when someone connects with scrcpy, mostly in instances
// short on memory -- a connection starts a full Java VM (the scrcpy server) plus its clean-up
// helper and the encoder's buffers at once. Until now the forge only knew whether a session was
// open right now, not when sessions happened.
//
// Detection, with no docker exec: this app runs with `pid: host` and the host's cgroup tree
// mounted (docker-compose.yml), so every tick reads the host's /proc. A scrcpy server is a process
// whose comm is "main" and whose cmdline runs com.genymobile.scrcpy.Server; its /proc/<pid>/cgroup
// says which container (and so which instance) it belongs to, and /proc/<pid>/stat says exactly
// when it started. pid + start time identify it, so a reused pid is never mistaken for the same
// session. The end is when it is no longer there (accurate to one tick).
//
// Kind: "viewer" when it is one of this forge's own expanded viewer sessions (its scid), else
// "external" (scrcpy from a PC, the launcher, another forge on the same host).
//
// Memory, read from the instance's cgroup on every tick (two small files) and kept for the last
// couple of minutes: "before" is the last sample taken before the server process started, "peak
// after" the highest one during the first PEAK_WINDOW_MS after it. "used" leaves out the inactive
// page cache, as meminfoFix.js does for what Android sees as free memory.
//
// Storage: backend/data/video-sessions/<instance id>.json, written only when something changes.
// Retention follows the crash logs' rule (crashLogs.js): a session is dropped only when it ended
// more than KEEP_MS ago AND it is not among the KEEP_LAST newest of its instance.

const fs = require('fs');
const path = require('path');
const { readJsonArray, writeJsonArray } = require('./jsonFileStore');

const DIR = process.env.REDROID_FORGE_VIDEO_SESSIONS_DIR || path.join(__dirname, '..', '..', 'data', 'video-sessions');
const PROC_ROOT = process.env.REDROID_FORGE_PROC_ROOT || '/proc';
const CGROUP_ROOT = process.env.REDROID_FORGE_CGROUP_ROOT || '/sys/fs/cgroup';
const TICK_MS = 2000; // #54 acts on a new session, so it is noticed within this
const PEAK_WINDOW_MS = 30 * 1000;
const SAMPLE_KEEP_MS = 2 * 60 * 1000;
const KEEP_LAST = 50;
const KEEP_MS = 24 * 60 * 60 * 1000;
const CLK_TCK = 100; // USER_HZ: 100 on every Linux build Docker runs on (x86_64, arm64)
const SERVER_CLASS = 'com.genymobile.scrcpy.Server';
const CONTAINER_RE = /(?:docker-([0-9a-f]{64})\.scope|\/docker\/([0-9a-f]{64}))(?:\/|$)/;

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

function bootTimeMs(procRoot = PROC_ROOT) {
  const m = /^btime\s+(\d+)/m.exec(readText(path.join(procRoot, 'stat')) || '');
  return m ? Number(m[1]) * 1000 : null;
}

// /proc/<pid>/stat field 22 (starttime, in clock ticks since boot). The comm field (2) can hold
// spaces and parentheses, so fields are counted after its LAST ')'.
function parseStartTicks(stat) {
  const s = String(stat || '');
  const close = s.lastIndexOf(')');
  if (close < 0) return null;
  const fields = s.slice(close + 2).split(' ');
  const v = Number(fields[19]); // field 3 is index 0 here
  return Number.isFinite(v) ? v : null;
}

function containerIdFromCgroup(text) {
  const m = CONTAINER_RE.exec(String(text || ''));
  return m ? (m[1] || m[2]) : null;
}

// -> [{ key, pid, containerId, startedMs, scid }] for every scrcpy server on the host.
function scanServers({ procRoot = PROC_ROOT, btime = bootTimeMs(procRoot) } = {}) {
  let names;
  try { names = fs.readdirSync(procRoot); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const dir = path.join(procRoot, name);
    if ((readText(path.join(dir, 'comm')) || '').trim() !== 'main') continue;
    const argv = (readText(path.join(dir, 'cmdline')) || '').split('\0');
    if (!argv.includes(SERVER_CLASS)) continue;
    const containerId = containerIdFromCgroup(readText(path.join(dir, 'cgroup')));
    const ticks = parseStartTicks(readText(path.join(dir, 'stat')));
    if (!containerId || ticks === null) continue;
    const scidArg = argv.find((a) => a.startsWith('scid='));
    out.push({
      key: `${name}:${ticks}`,
      pid: Number(name),
      containerId,
      startedMs: btime !== null ? btime + Math.round((ticks * 1000) / CLK_TCK) : null,
      scid: scidArg ? scidArg.slice(5) : null,
    });
  }
  return out;
}

function cgroupDir(containerId, cgroupRoot = CGROUP_ROOT) {
  for (const cand of [`${cgroupRoot}/system.slice/docker-${containerId}.scope`, `${cgroupRoot}/docker/${containerId}`]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

// Map the raw bytes from the helper's instance-mem-stats op to readMemory's shape, so the walled
// path (which cannot read the host cgroup directly) yields the same { currentMb, usedMb }. Pure.
function memoryFromStats(stats) {
  if (!stats) return null;
  const current = Number(stats.currentBytes);
  if (!Number.isFinite(current) || current <= 0) return null;
  const inactive = Number(stats.inactiveFileBytes) || 0;
  const mb = (b) => Math.round(b / (1024 * 1024));
  return { currentMb: mb(current), usedMb: mb(Math.max(0, current - inactive)) };
}

// -> { currentMb, usedMb } or null. The privileged (forge-local) path; walled uses memoryFromStats
// over the helper's instance-mem-stats op instead (the forge has no host cgroup tree there).
function readMemory(containerId, { cgroupRoot = CGROUP_ROOT } = {}) {
  const dir = cgroupDir(containerId, cgroupRoot);
  if (!dir) return null;
  const current = Number((readText(path.join(dir, 'memory.current')) || '').trim());
  if (!Number.isFinite(current) || current <= 0) return null;
  const inactive = Number((/^inactive_file\s+(\d+)/m.exec(readText(path.join(dir, 'memory.stat')) || '') || [])[1] || 0);
  const mb = (b) => Math.round(b / (1024 * 1024));
  return { currentMb: mb(current), usedMb: mb(Math.max(0, current - inactive)) };
}

// Pure: which sessions to keep. Open sessions always stay.
function selectToKeep(sessions, { now, keepLast = KEEP_LAST, keepMs = KEEP_MS }) {
  const newestFirst = [...sessions].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return newestFirst.filter((s, i) => !s.endedAt || i < keepLast || now - Date.parse(s.endedAt) <= keepMs);
}

function fileFor(instanceId, dir = DIR) {
  return path.join(dir, `${String(instanceId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function list(instanceId, { dir = DIR } = {}) {
  const f = fileFor(instanceId, dir);
  if (!fs.existsSync(f)) return [];
  return readJsonArray(f).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

function cleanup(instanceId, { dir = DIR } = {}) {
  fs.rmSync(fileFor(instanceId, dir), { force: true });
}

// Sessions of an instance that overlap [fromMs, toMs], as one line each, for a crash capture.
function describeRecent(instanceId, { now = Date.now(), windowMs = 30 * 60 * 1000, dir = DIR } = {}) {
  const from = now - windowMs;
  return list(instanceId, { dir })
    .filter((s) => !s.endedAt || Date.parse(s.endedAt) >= from)
    .map((s) => {
      const mem = s.memoryBefore && s.memoryPeakAfter
        ? `, used memory ${s.memoryBefore.usedMb} -> ${s.memoryPeakAfter.usedMb} MB` : '';
      return `${s.kind} ${s.startedAt} -> ${s.endedAt || 'still open'}${mem}`;
    });
}

function createTracker({
  listRunning, // async () => [instance]: instances whose container is running (full containerId)
  ownScids = () => new Set(), // scids of this forge's own viewer sessions
  scan = () => scanServers(),
  memory = (containerId) => readMemory(containerId),
  dir = DIR,
  now = () => Date.now(),
  log = (m) => console.log(`[videoSessions] ${m}`),
  onOpenChange = () => {}, // (instanceId, hasOpenSession) -- called when it changes
} = {}) {
  const openState = new Map(); // instance id -> last hasOpenSession reported
  const samples = new Map(); // instance id -> [{ t, mem }], the last SAMPLE_KEEP_MS
  const open = new Map(); // key -> { instanceId, record, fromDisk }
  let firstTick = true;

  // Sessions left open by a previous run of the forge: still running ones are picked up again;
  // the others ended while the forge was down, so their end time is only "at the latest".
  function loadOpen() {
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return; }
    for (const f of files) {
      const instanceId = f.slice(0, -5);
      for (const record of list(instanceId, { dir })) {
        if (!record.endedAt) open.set(record.key, { instanceId, record, fromDisk: true });
      }
    }
  }

  function save(instanceId, changed) {
    const byKey = new Map(list(instanceId, { dir }).map((r) => [r.key, r]));
    for (const r of changed) byKey.set(r.key, r);
    writeJsonArray(fileFor(instanceId, dir), selectToKeep([...byKey.values()], { now: now() }));
  }

  async function tick() {
    let running;
    try { running = await listRunning(); } catch { return; }
    const t = now();
    if (firstTick) loadOpen();
    const byContainer = new Map(running.map((i) => [i.containerId, i]));
    const byId = new Map(running.map((i) => [i.id, i]));
    const changed = new Map(); // instance id -> [record]
    const mark = (id, r) => { if (!changed.has(id)) changed.set(id, []); if (!changed.get(id).includes(r)) changed.get(id).push(r); };

    for (const inst of running) {
      const mem = await memory(inst.containerId);
      if (!mem) continue;
      const kept = (samples.get(inst.id) || []).filter((x) => t - x.t <= SAMPLE_KEEP_MS);
      kept.push({ t, mem });
      samples.set(inst.id, kept);
    }
    for (const id of samples.keys()) if (!byId.has(id)) samples.delete(id);

    const seen = new Set();
    const own = ownScids();
    for (const s of await scan()) {
      const inst = byContainer.get(s.containerId);
      if (!inst) continue;
      seen.add(s.key);
      if (open.has(s.key)) continue;
      const startedMs = s.startedMs || t;
      const before = (samples.get(inst.id) || []).filter((x) => x.t < startedMs).pop();
      const record = {
        key: s.key,
        kind: s.scid && own.has(s.scid) ? 'viewer' : 'external',
        startedAt: new Date(startedMs).toISOString(),
        endedAt: null,
        memoryLimitMb: inst.memoryMb || null,
        memoryBefore: before ? before.mem : null,
        memoryPeakAfter: null,
      };
      open.set(s.key, { instanceId: inst.id, record, fromDisk: false });
      mark(inst.id, record);
      const memText = record.memoryBefore ? `, used memory before: ${record.memoryBefore.usedMb} MB` : '';
      log(`"${inst.name}": ${record.kind} video session started (pid ${s.pid})${memText}`);
    }

    for (const [key, o] of open) {
      const inst = byId.get(o.instanceId);
      const r = o.record;
      const startedMs = Date.parse(r.startedAt);
      for (const x of (inst && samples.get(inst.id)) || []) {
        if (x.t < startedMs || x.t - startedMs > PEAK_WINDOW_MS) continue;
        if (!r.memoryPeakAfter || x.mem.usedMb > r.memoryPeakAfter.usedMb) {
          r.memoryPeakAfter = x.mem;
          mark(o.instanceId, r);
        }
      }
      if (seen.has(key)) { o.fromDisk = false; continue; }
      r.endedAt = new Date(t).toISOString();
      if (o.fromDisk && firstTick) r.endedWhileForgeWasDown = true;
      open.delete(key);
      mark(o.instanceId, r);
      const why = r.endedWhileForgeWasDown ? ' (while the forge was not running)' : (inst ? '' : ' (instance stopped)');
      log(`"${inst ? inst.name : o.instanceId}": ${r.kind} video session ended${why} after ${Math.round((t - startedMs) / 1000)}s`);
    }
    firstTick = false;

    for (const [id, recs] of changed) {
      try { save(id, recs); } catch (e) { log(`could not save the history of ${id}: ${e.message}`); }
    }

    const nowOpen = new Set([...open.values()].map((o) => o.instanceId));
    for (const id of new Set([...nowOpen, ...openState.keys()])) {
      const has = nowOpen.has(id);
      if (openState.get(id) === has) continue;
      if (has) openState.set(id, true); else openState.delete(id);
      try { onOpenChange(id, has); } catch (e) { log(`onOpenChange failed for ${id}: ${e.message}`); }
    }
  }

  let timer = null;
  return {
    tick,
    start(ms = TICK_MS) { if (!timer) timer = setInterval(() => { tick().catch(() => {}); }, ms); },
    stop() { clearInterval(timer); timer = null; },
    _open: open,
  };
}

// Liveness (is the container running) now goes through dockerRuntime.isRunning (the Docker socket /
// filtering proxy), which works in both postures -- the old cgroup-existence probe here could not
// run in the walled posture (no host cgroup tree) and always said "not running".

module.exports = {
  createTracker, scanServers, readMemory, memoryFromStats, parseStartTicks, containerIdFromCgroup, selectToKeep,
  list, cleanup, describeRecent, fileFor, PEAK_WINDOW_MS, KEEP_LAST, KEEP_MS, TICK_MS,
};
