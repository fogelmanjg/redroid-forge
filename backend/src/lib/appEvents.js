'use strict';

// #49: crashes and unexpected app closures of every instance, kept even while the instance keeps running.
//
// Source: Android's own records, cheap to read (no app is asked to do anything):
//   - `dumpsys activity exit-info`: why each process ended (ApplicationExitInfo), with the time, the
//     process and how important it was to the user right then (on screen, in use, cached);
//   - `dumpsys dropbox --print <tag>`: the text Android saved for a crash, a native crash or an ANR.
// Every TICK_MS the collector reads exit-info of each running instance and keeps the closures that are
// not routine: what the user or this forge closed on purpose, an empty process trimmed, an app updated
// are left out. Android restarts are already kept by crashLogs.js; list() shows them as events too.
//
// Stored per instance in backend/data/app-events/<instance id>/: events.json (newest KEEP_LAST, none
// older than KEEP_MS) and <event id>.txt with the saved text, when there is one.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { readJsonArray, writeJsonArray } = require('./jsonFileStore');

const DIR = process.env.REDROID_FORGE_APP_EVENTS_DIR || path.join(__dirname, '..', '..', 'data', 'app-events');
const TICK_MS = 2 * 60 * 1000;
const KEEP_LAST = 500;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
const TEXT_MAX = 512 * 1024;

// ApplicationExitInfo.REASON_* -> the event type kept, or absent = routine, not kept.
const TYPE_BY_REASON = {
  2: 'killed', // SIGNALED: killed by a signal nobody in Android asked for
  3: 'low-memory', // LOW_MEMORY: lmkd
  4: 'crash',
  5: 'crash-native',
  6: 'anr',
  7: 'killed', // INITIALIZATION_FAILURE
  9: 'killed', // EXCESSIVE_RESOURCE_USAGE
  12: 'killed', // DEPENDENCY_DIED
};
const TYPES = ['crash', 'crash-native', 'anr', 'low-memory', 'killed', 'android-restart'];
const DROPBOX_TAGS = {
  crash: ['data_app_crash', 'system_app_crash'],
  'crash-native': ['data_app_native_crash', 'system_app_native_crash'],
  anr: ['data_app_anr', 'system_app_anr'],
};

function log(msg) { console.log(`[app-events] ${msg}`); }

// ActivityManager.RunningAppProcessInfo.IMPORTANCE_* -> what it was to the user when it ended.
function wasFromImportance(importance) {
  if (!Number.isFinite(importance)) return 'unknown';
  if (importance <= 100) return 'foreground'; // on screen
  if (importance <= 230) return 'perceptible'; // a foreground service, visible, or noticed (music...)
  if (importance <= 300) return 'service';
  return 'cached';
}

// Container time "2026-12-05 13:17:50.110" (redroid runs in UTC) -> ms.
function parseTime(s) {
  const ms = Date.parse(`${String(s).replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? ms : null;
}

// `dumpsys activity exit-info` -> [{ at, pid, process, package, reason, reasonName, subreason, importance,
// pssMb, rssMb, description }]
function parseExitInfo(text) {
  const out = [];
  let pkg = null;
  let cur = null;
  const flush = () => { if (cur) out.push(cur); cur = null; };
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    let m;
    if ((m = /^package: (\S+)/.exec(line))) { flush(); pkg = m[1]; continue; }
    if (/^ApplicationExitInfo #\d+:/.test(line)) { flush(); cur = { package: pkg }; continue; }
    if (!cur) continue;
    if ((m = /^timestamp=(\S+ \S+) pid=(\d+)/.exec(line))) {
      cur.at = parseTime(m[1]);
      cur.pid = Number(m[2]);
    } else if ((m = /^process=(\S+) reason=(\d+) \((.*?)\)(?: subreason=(\d+) \((.*?)\))? status=/.exec(line))) {
      cur.process = m[1];
      cur.reason = Number(m[2]);
      cur.reasonName = m[3];
      cur.subreason = m[4] ? m[5] : null;
    } else if ((m = /^importance=(\d+) pss=(\S+) rss=(\S+) description=(.*?) state=/.exec(line))) {
      cur.importance = Number(m[1]);
      const mb = (v) => (/MB$/.test(v) ? Number(v.replace('MB', '')) : (/KB$/.test(v) ? Number(v.replace('KB', '')) / 1024 : 0));
      cur.pssMb = Math.round(mb(m[2]));
      cur.rssMb = Math.round(mb(m[3]));
      cur.description = m[4] === 'null' ? null : m[4];
    }
  }
  flush();
  return out.filter((e) => Number.isFinite(e.at) && e.process);
}

function eventId(e) {
  return crypto.createHash('sha256').update(`${e.at}:${e.pid}:${e.process}:${e.reason}`).digest('hex').slice(0, 16);
}

// Pure: the closures worth keeping, as events. One process can be listed under several packages that share
// its uid (android.process.acore): kept once.
function toEvents(exits, { userApps = new Set() } = {}) {
  const seen = new Set();
  const events = [];
  for (const e of exits) {
    const type = TYPE_BY_REASON[e.reason];
    if (!type) continue;
    const id = eventId(e);
    if (seen.has(id)) continue;
    seen.add(id);
    events.push({
      id,
      at: e.at,
      type,
      app: e.process.split(':')[0],
      process: e.process,
      pid: e.pid,
      was: wasFromImportance(e.importance),
      reason: [e.reasonName, e.subreason].filter(Boolean).join(' / '),
      description: e.description || null,
      memoryMb: e.rssMb || e.pssMb || null,
      userApp: userApps.has(e.process.split(':')[0]),
    });
  }
  return events;
}

// `dumpsys dropbox --print <tag>` -> [{ at, text }]. Each entry starts with "========" and a time line.
function parseDropbox(text) {
  const entries = [];
  for (const block of String(text || '').split(/^={10,}$/m)) {
    const m = /^\s*(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)/.exec(block);
    if (m) entries.push({ at: parseTime(m[1]), text: block.trim() });
  }
  return entries;
}

// The dropbox entry for an event: the same process, within a minute of it.
function matchDropbox(entries, event) {
  return entries
    .filter((d) => Math.abs(d.at - event.at) <= 60 * 1000 && new RegExp(`Process: ${event.process.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(d.text))
    .sort((a, b) => Math.abs(a.at - event.at) - Math.abs(b.at - event.at))[0] || null;
}

function instanceDir(instanceId, dir = DIR) { return path.join(dir, instanceId); }
function eventsFile(instanceId, dir = DIR) { return path.join(instanceDir(instanceId, dir), 'events.json'); }

function read(instanceId, { dir = DIR } = {}) { return readJsonArray(eventsFile(instanceId, dir)); }

// Pure: newest KEEP_LAST, none older than KEEP_MS.
function selectToKeep(events, { now, keepLast = KEEP_LAST, keepMs = KEEP_MS }) {
  return [...events].sort((a, b) => b.at - a.at).filter((e, i) => i < keepLast && now - e.at <= keepMs);
}

function dockerExec(containerId, argv, timeout = 30000) {
  return new Promise((resolve, reject) => {
    execFile('docker', ['exec', containerId, ...argv], { maxBuffer: 32 * 1024 * 1024, timeout }, (err, stdout) => {
      if (err) return reject(err);
      return resolve(String(stdout));
    });
  });
}

// One instance: read exit-info, keep what is new, save the text of crashes and ANRs. -> new events.
async function collect(instance, { exec = dockerExec, dir = DIR, now = Date.now() } = {}) {
  const exits = parseExitInfo(await exec(instance.containerId, ['dumpsys', 'activity', 'exit-info']));
  const known = read(instance.id, { dir });
  const knownIds = new Set(known.map((e) => e.id));
  let fresh = toEvents(exits).filter((e) => !knownIds.has(e.id) && now - e.at <= KEEP_MS);
  if (fresh.length === 0) return [];
  // Only now, when there is something new: which apps the user installed, and the saved texts.
  const userApps = new Set(String(await exec(instance.containerId, ['pm', 'list', 'packages', '-3']).catch(() => ''))
    .split('\n').map((l) => l.trim().replace(/^package:/, '')).filter(Boolean));
  fresh = fresh.map((e) => ({ ...e, userApp: userApps.has(e.app) }));
  fs.mkdirSync(instanceDir(instance.id, dir), { recursive: true, mode: 0o700 });
  const byTag = {};
  for (const e of fresh) {
    for (const tag of DROPBOX_TAGS[e.type] || []) {
      // eslint-disable-next-line no-await-in-loop
      if (!byTag[tag]) byTag[tag] = parseDropbox(await exec(instance.containerId, ['dumpsys', 'dropbox', '--print', tag]).catch(() => ''));
      const hit = matchDropbox(byTag[tag], e);
      if (hit) {
        fs.writeFileSync(path.join(instanceDir(instance.id, dir), `${e.id}.txt`), hit.text.slice(0, TEXT_MAX), { mode: 0o600 });
        e.hasText = true;
        break;
      }
    }
  }
  const kept = selectToKeep([...known, ...fresh], { now });
  writeJsonArray(eventsFile(instance.id, dir), kept);
  // Texts of events no longer kept go too.
  const keepIds = new Set(kept.map((e) => e.id));
  for (const f of fs.readdirSync(instanceDir(instance.id, dir))) {
    if (f.endsWith('.txt') && !keepIds.has(f.slice(0, -4))) fs.rmSync(path.join(instanceDir(instance.id, dir), f), { force: true });
  }
  return fresh;
}

// Android restarts, from crashLogs.js's captures: one event per capture.
function restartEvents(instanceId, { crashDir } = {}) {
  // eslint-disable-next-line global-require
  const crashLogs = require('./crashLogs');
  const d = crashLogs.instanceDir(instanceId, crashDir || crashLogs.DIR);
  let names = [];
  try { names = fs.readdirSync(d); } catch { return []; }
  return names
    .map((stamp) => {
      const at = Date.parse(stamp.replace(/T(\d\d)-(\d\d)-(\d\d)Z$/, 'T$1:$2:$3Z'));
      let files = [];
      try { files = fs.readdirSync(path.join(d, stamp)); } catch { /* gone */ }
      return Number.isFinite(at) ? {
        id: `restart-${stamp}`, at, type: 'android-restart', app: 'android', process: 'system_server', was: 'foreground',
        reason: 'Android restarted on its own', description: null, memoryMb: null, userApp: false, files,
      } : null;
    })
    .filter(Boolean);
}

// Pure: the filters of the Events page.
function filter(events, {
  types = null, app = '', since = null, userOnly = false, inUseOnly = false,
} = {}) {
  const needle = String(app || '').toLowerCase();
  return events.filter((e) => (!types || types.includes(e.type))
    && (!needle || e.app.toLowerCase().includes(needle) || e.process.toLowerCase().includes(needle))
    && (!since || e.at >= since)
    && (!userOnly || e.userApp)
    && (!inUseOnly || e.was === 'foreground' || e.was === 'perceptible'));
}

function list(instances, opts = {}, { dir = DIR, crashDir } = {}) {
  const all = [];
  for (const inst of instances) {
    for (const e of [...read(inst.id, { dir }), ...restartEvents(inst.id, { crashDir })]) {
      all.push({ ...e, instanceId: inst.id, instanceName: inst.name });
    }
  }
  return filter(all, opts).sort((a, b) => b.at - a.at).slice(0, opts.limit || 1000);
}

function textFile(instanceId, eventIdArg, { dir = DIR } = {}) {
  if (!/^[0-9a-f]{16}$/.test(String(eventIdArg))) return null;
  const f = path.join(instanceDir(instanceId, dir), `${eventIdArg}.txt`);
  return fs.existsSync(f) ? f : null;
}

let timer = null;
function start({ instances, isRunning }) {
  if (timer) return;
  const tick = async () => {
    for (const inst of instances()) {
      // eslint-disable-next-line no-await-in-loop
      if (!inst.containerId || !(await isRunning(inst).catch(() => false))) continue;
      try {
        // eslint-disable-next-line no-await-in-loop
        const fresh = await collect(inst);
        if (fresh.length) log(`"${inst.name}": ${fresh.length} new event(s): ${fresh.map((e) => `${e.type} ${e.process}`).join(', ')}`);
      } catch { /* the instance is booting or stopping: next tick */ }
    }
  };
  timer = setInterval(tick, TICK_MS);
  timer.unref();
  setTimeout(tick, 30 * 1000).unref();
}

function cleanup(instanceId, { dir = DIR } = {}) {
  fs.rmSync(instanceDir(instanceId, dir), { recursive: true, force: true });
}

module.exports = {
  start, collect, list, filter, textFile, restartEvents, cleanup, read,
  parseExitInfo, toEvents, parseDropbox, matchDropbox, wasFromImportance, selectToKeep,
  TYPES, TYPE_BY_REASON, DIR, KEEP_LAST, KEEP_MS, TICK_MS,
};
