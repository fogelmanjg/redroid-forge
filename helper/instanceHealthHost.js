'use strict';

// #81 piece 2 -- the HOST-side gatherer for the instance health watchdog, on the privileged helper
// (not in the forge). The forge's own container is unprivileged (#71) and cannot read the host's
// /proc or another container's process tree; this helper can, as root, behind a closed op list --
// the same split as apply-limits / load-apparmor. It never ACTS here: it only observes and returns a
// snapshot. The forge adds the one fact that must come through Docker (the timed `getprop
// sys.boot_completed` probe) and runs the pure instanceHealth.diagnose() on the merged snapshot. The
// escalation itself (kill/restart) is a later, separately-gated op.
//
// Why from the host: a wedged instance's Android stops answering `docker exec`, so anything that
// probes through exec cannot even tell it is wedged. system_server's state, a stuck binder thread,
// and the forge's own hung screencap/adb/dumpsys clients are all visible from the host and nowhere
// else once Android is dead.
//
// Observed, per instance:
//   - system_server: present?, main state, and whether any of its THREADS is stuck in D
//     (uninterruptible sleep -- a system_server thread in D while getprop hangs is the binder-wedge
//     signature; proving the stack is binder needs deeper inspection, so D-on-a-thread is the flag).
//   - apps stuck <pre-initialized>: zygote children that never finished starting.
//   - hung host-side helpers: the forge's own `adb`/`screencap`/`dumpsys` clients for this instance's
//     adb port, by elapsed time -- a 3-hour screencap is the thing that leaked in the real incident.
// CPU share is intentionally left out of this piece (a single sample is meaningless; "sustained high
// %sys" is the caller's job across polls) -- diagnose() treats cpu as optional.

const { execFile } = require('child_process');
const fs = require('fs');

const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/; // a docker name/id -- nothing that is an arg/path
const PORT_RE = /^\d{1,5}$/;

function bad(message) { const e = new Error(message); e.code = 'IH_BAD_REQUEST'; return e; }

// `docker top <c> -eo pid,stat,pcpu,etimes,args` -> [{ pid, stat, pcpu, ageMs, args }]. The first
// line is the header; each row is pid, stat, pcpu (%CPU, may have a decimal), etimes (elapsed
// SECONDS, integer) then args (which may contain spaces, so it is the whole rest of the line).
function parseDockerTop(output) {
  const lines = String(output || '').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());
  if (lines.length <= 1) return [];
  const rows = [];
  for (const line of lines.slice(1)) { // drop the header
    const m = /^\s*(\d+)\s+(\S+)\s+([\d.]+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), stat: m[2], pcpu: Number(m[3]), ageMs: Number(m[4]) * 1000, args: m[5] });
  }
  return rows;
}

function findSystemServer(rows) {
  // Android's system_server runs as `system_server` (exact arg) -- not zygote, not an app process.
  return rows.find((r) => / system_server\b/.test(` ${r.args}`)) || null;
}

function findPreInitialized(rows) {
  // A zygote child that never got a real process name is still `<pre-initialized>`.
  return rows.filter((r) => r.args.includes('<pre-initialized>')).map((r) => ({ ageMs: r.ageMs }));
}

// #83 (app-runaway): the highest-%CPU THIRD-PARTY app process. Android app processes are named by
// their package (`com.lavalabs.horderush`), so the top app is the top package-named process once
// Android's own layer is excluded -- system_server/surfaceflinger/zygote, /system/bin/*, and the
// framework/GMS (com.android.* / com.google.android.gms...). A busy framework process is not what
// "an app is running away" means. A SINGLE sample is noisy (a game spikes while loading); deciding
// "sustained" is the caller's job across polls, same as %sys -- this just reports the current top.
const SYSTEM_PROC_RE = /^(system_server|surfaceflinger|zygote(64)?|init|ueventd|webview_zygote|\/|\[|android\.|com\.android\.|com\.google\.android\.|com\.google\.process\.)/;
function findTopApp(rows) {
  let best = null;
  for (const r of rows) {
    const name = String(r.args || '').trim().split(/\s+/)[0];
    if (!name || SYSTEM_PROC_RE.test(name)) continue;
    if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/i.test(name)) continue; // a reverse-DNS package name only
    if (!Number.isFinite(r.pcpu)) continue;
    if (!best || r.pcpu > best.pct) best = { name, pct: r.pcpu };
  }
  return best;
}

// `ps -eo pid,etimes,args --no-headers` (host) -> the forge's hung clients FOR THIS INSTANCE. A host
// adb client for this instance names its `host:port` in argv; screencap/dumpsys ride on top of that
// (`adb -s 127.0.0.1:5700 exec-out screencap -p`). Match the port AND an adb-ish verb so an
// unrelated process that merely contains the number is not swept in. Ages are returned raw; the age
// threshold ("older than this is stuck") is diagnose()'s to apply.
function findHungHelpers(psOutput, adbPort) {
  const port = String(adbPort);
  const verb = /\b(screencap|dumpsys|exec-out|exec-in|shell)\b/;
  const out = [];
  for (const line of String(psOutput || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const args = m[3];
    if (!/\badb\b/.test(args)) continue;             // an adb client...
    if (!args.includes(`:${port}`)) continue;         // ...for THIS instance's adb endpoint...
    if (!verb.test(args)) continue;                   // ...doing a known adb op.
    out.push({ pid: Number(m[1]), cmd: args, ageMs: Number(m[2]) * 1000 });
  }
  return out;
}

// The floor under any caller-requested "kill helpers older than" age -- so the forge can never ask
// this helper to kill a fresh, legitimately-running screencap. 60s is already far above a healthy
// capture (sub-second).
const KILL_HELPER_MIN_AGE_MS = 60 * 1000;

function createInstanceHealthHost({
  run = (file, args) => new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  }),
  // Send a signal to a host pid. Injectable for tests. The helper runs as root, so it can signal the
  // forge's adb clients and the container's system_server alike.
  kill = (pid, signal) => process.kill(pid, signal),
  // States of all threads of a host pid (reads /proc/<pid>/task/<tid>/stat, field 3). Injectable.
  readThreadStates = async (pid) => {
    const tids = await fs.promises.readdir(`/proc/${pid}/task`);
    const states = [];
    for (const tid of tids) {
      try {
        const stat = await fs.promises.readFile(`/proc/${pid}/task/${tid}/stat`, 'utf8');
        // stat: "pid (comm) STATE ..." -- comm may contain spaces/parens, so split after the last ')'.
        const after = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/);
        if (after[0]) states.push(after[0]);
      } catch { /* the thread went away mid-read -- ignore */ }
    }
    return states;
  },
  // Read a host file as utf8 (/proc/<pid>/cgroup, /sys/fs/cgroup/.../memory.events). Injectable.
  readFile = (p) => fs.promises.readFile(p, 'utf8'),
} = {}) {
  // #83 (memory-runaway): the instance's cumulative cgroup-OOM-kill count. Resolve the instance's
  // cgroup from its init pid (`docker inspect` -> /proc/<pid>/cgroup, the v2 `0::<path>` line), then
  // read memory.events of the per-instance SLICE, not the scope. The walled cap lives on the parent
  // slice redroid-forge-<id>.slice (measured on n02: slice memory.max=4.37GB, scope memory.max=~max/
  // uncapped), so a cap-driven OOM counts on the slice and propagates UP to its ancestors -- never
  // DOWN to the scope. Reading the scope (as before) therefore saw 0 kills forever in walled, so the
  // runaway detection never fired. memory.events is hierarchical, so the slice also captures any kill
  // in its subtree (scope, and the psiFix `rf` child) -- strictly more complete than the scope.
  // Cumulative -- the RATE (a loop) is the caller's job across polls. This path runs only in the
  // helper (walled); a privileged forge reads its own layout. Best-effort: any failure returns null.
  async function readOomKills(containerId) {
    try {
      const pid = String(await run('docker', ['inspect', '-f', '{{.State.Pid}}', containerId])).trim();
      if (!/^\d+$/.test(pid) || pid === '0') return null;
      const cg = await readFile(`/proc/${pid}/cgroup`);
      let rel = (String(cg).split('\n').find((l) => l.startsWith('0::')) || '').slice(3).trim();
      if (!rel.startsWith('/')) return null;
      rel = rel.replace(/\.scope\/.*/, '.scope'); // normalize to the scope (drop a `/rf` or any child)
      if (!rel.endsWith(`docker-${containerId}.scope`)) return null; // R-02b: tie the scope to the (canonical) id -- pid-reuse
      const slice = rel.replace(/\/[^/]+\.scope$/, ''); // the scope's parent = the per-instance slice (the cap lives here)
      if (slice === rel || !slice) return null; // no scope segment -> unknown layout, skip
      const ev = await readFile(`/sys/fs/cgroup${slice}/memory.events`);
      const m = /(^|\n)oom_kill\s+(\d+)/.exec(String(ev));
      return m ? Number(m[2]) : null;
    } catch { return null; }
  }

  // Raw cgroup v2 memory numbers for one instance, read from the host (meminfoFix synthesizes the
  // fake /proc/meminfo from these; the forge's own container is unprivileged (#71) and, in the walled
  // layout, cannot find or read the instance's cgroup -- its CgroupParent is a custom slice, not the
  // standard docker one). Same pid->`0::<path>` resolution as readOomKills, then truncated at
  // `docker-<id>.scope` so it reads the SCOPE, which aggregates the whole instance regardless of any
  // child cgroup the sandbox nests below it (e.g. the psiFix child). Returns null on any failure so
  // the caller skips the tick (the instance keeps its last file, same as before).
  async function memStats(containerId) {
    try {
      const pid = String(await run('docker', ['inspect', '-f', '{{.State.Pid}}', containerId])).trim();
      if (!/^\d+$/.test(pid) || pid === '0') return null;
      const cg = await readFile(`/proc/${pid}/cgroup`);
      let rel = (String(cg).split('\n').find((l) => l.startsWith('0::')) || '').slice(3).trim();
      if (!rel.startsWith('/')) return null;
      rel = rel.replace(/\.scope\/.*/, '.scope'); // read the scope, not a child nested below it
      if (!rel.endsWith(`docker-${containerId}.scope`)) return null; // R-02b: tie the scope to the id (pid-reuse)
      const base = `/sys/fs/cgroup${rel}`;
      const current = Number((/^(\d+)/.exec(String(await readFile(`${base}/memory.current`))) || [])[1]);
      if (!Number.isFinite(current)) return null;
      const stat = String(await readFile(`${base}/memory.stat`).catch(() => ''));
      const fileBytes = Number((/^file\s+(\d+)/m.exec(stat) || [])[1] || 0);
      const inactiveFileBytes = Math.min(fileBytes, Number((/^inactive_file\s+(\d+)/m.exec(stat) || [])[1] || 0));
      const swapCurrentBytes = Number((/^(\d+)/.exec(String(await readFile(`${base}/memory.swap.current`).catch(() => '0'))) || [])[1] || 0);
      return { currentBytes: current, fileBytes, inactiveFileBytes, swapCurrentBytes };
    } catch { return null; }
  }

  // #129 follow-up: the memory guard's per-instance pressure + usage + cap, read host-side (the
  // walled forge cannot find/read the instance's cgroup -- custom slice, no host /proc). `current` is
  // the SCOPE (aggregates the whole instance); the cap `limit` and the aggregate `pressure` live on
  // the parent SLICE (the same place readOomKills reads the cap-driven OOM count). Returns null on
  // any failure so the guard skips the tick (containment is still the kernel cgroup-OOM on the cap).
  async function memPressure(containerId) {
    try {
      const pid = String(await run('docker', ['inspect', '-f', '{{.State.Pid}}', containerId])).trim();
      if (!/^\d+$/.test(pid) || pid === '0') return null;
      const cg = await readFile(`/proc/${pid}/cgroup`);
      let rel = (String(cg).split('\n').find((l) => l.startsWith('0::')) || '').slice(3).trim();
      if (!rel.startsWith('/')) return null;
      rel = rel.replace(/\.scope\/.*/, '.scope'); // the scope, not a child nested below it
      if (!rel.endsWith(`docker-${containerId}.scope`)) return null; // R-02b: tie the scope to the id (pid-reuse)
      const currentBytes = Number((/^(\d+)/.exec(String(await readFile(`/sys/fs/cgroup${rel}/memory.current`))) || [])[1]);
      if (!Number.isFinite(currentBytes)) return null;
      const slice = rel.replace(/\/[^/]+\.scope$/, ''); // the scope's parent slice -- the cap lives here
      let limitBytes = null; let pressureSome10 = null; let pressureFull10 = null;
      if (slice && slice !== rel) {
        const base = `/sys/fs/cgroup${slice}`;
        const maxRaw = String(await readFile(`${base}/memory.max`).catch(() => '')).trim();
        limitBytes = (maxRaw && maxRaw !== 'max' && Number.isFinite(Number(maxRaw))) ? Number(maxRaw) : null;
        const psi = String(await readFile(`${base}/memory.pressure`).catch(() => ''));
        const some = /^some\b.*?avg10=([\d.]+)/m.exec(psi); if (some) pressureSome10 = Number(some[1]);
        const full = /^full\b.*?avg10=([\d.]+)/m.exec(psi); if (full) pressureFull10 = Number(full[1]);
      }
      return { currentBytes, limitBytes, pressureSome10, pressureFull10 };
    } catch { return null; }
  }

  async function snapshot({ containerId, adbPort } = {}) {
    if (!containerId || !CONTAINER_RE.test(containerId)) throw bad(`invalid containerId ${JSON.stringify(containerId)}`);
    if (adbPort != null && !PORT_RE.test(String(adbPort))) throw bad('invalid adbPort');

    let rows;
    try {
      rows = parseDockerTop(await run('docker', ['top', containerId, '-eo', 'pid,stat,pcpu,etimes,args']));
    } catch {
      // `docker top` fails if the container is not running -- then there is nothing to diagnose as
      // wedged (a stopped instance is not wedged). Report an empty process view.
      return { systemServer: null, preInitialized: [], hungHelpers: [], containerRunning: false };
    }
    // `docker top` is flaky: it intermittently returns an EMPTY list (or "Couldn't find PID field in
    // ps output") even for a healthy container (seen live, 15/12/2026). A genuinely running container
    // -- even a WEDGED one -- always has init/zygote and dozens of processes; only system_server is
    // gone on a wedge. So zero rows means we could not observe this tick, NOT that Android is dead.
    // Signal that so the caller skips, instead of mistaking a glitch for a missing system_server.
    if (!rows.length) return { observed: false };

    const ssRow = findSystemServer(rows);
    let systemServer = null;
    if (ssRow) {
      let binderDState = /^D/.test(ssRow.stat); // the main process already in D
      if (!binderDState) {
        try { binderDState = (await readThreadStates(ssRow.pid)).includes('D'); } catch { /* best effort */ }
      }
      systemServer = { present: true, state: ssRow.stat[0], binderDState, ageMs: ssRow.ageMs };
    } else {
      systemServer = { present: false };
    }

    let hungHelpers = [];
    if (adbPort != null) {
      try { hungHelpers = findHungHelpers(await run('ps', ['-eo', 'pid,etimes,args', '--no-headers']), adbPort); }
      catch { /* ps missing/failed -- just omit helper detection */ }
    }

    // #83: the app-runaway inputs -- the top third-party app's %CPU now, and the cumulative cgroup
    // OOM-kill count. Both optional: diagnose() only flags app-runaway once the caller has confirmed
    // the CPU is SUSTAINED (across polls) or the OOM count is CLIMBING (a loop, not a one-off).
    return {
      systemServer,
      preInitialized: findPreInitialized(rows),
      hungHelpers,
      appCpu: findTopApp(rows),
      mem: { oomKills: await readOomKills(containerId) },
      containerRunning: true,
    };
  }

  // #81 piece 4 (action): reap the forge's own hung adb/screencap/dumpsys clients for this instance.
  // The targets are RE-DERIVED here from the live `ps` (never trusting a PID from the forge), and
  // only those older than max(minAgeMs, the floor) are killed -- a fresh capture is never touched.
  async function killHelpers({ containerId, adbPort, minAgeMs } = {}) {
    if (!containerId || !CONTAINER_RE.test(containerId)) throw bad(`invalid containerId ${JSON.stringify(containerId)}`);
    if (adbPort == null || !PORT_RE.test(String(adbPort))) throw bad('invalid adbPort');
    const floor = Math.max(KILL_HELPER_MIN_AGE_MS, Number.isFinite(minAgeMs) ? minAgeMs : 0);
    const helpers = findHungHelpers(await run('ps', ['-eo', 'pid,etimes,args', '--no-headers']), adbPort)
      .filter((h) => h.ageMs >= floor);
    const killed = [];
    for (const h of helpers) {
      try { kill(h.pid, 'SIGKILL'); killed.push(h.pid); } catch { /* already gone */ }
    }
    return { killed };
  }

  // #81 piece 4 (action): the surgical soft restart -- kill the container's system_server (re-derived
  // from the live `docker top`, never a PID from the forge) so Android's init respawns it. This is
  // what recovered the real wedge without tearing down the container. A container restart (the last
  // resort) is the forge's own job (it already owns runtime.restart), not this helper's.
  async function restartSystemServer({ containerId } = {}) {
    if (!containerId || !CONTAINER_RE.test(containerId)) throw bad(`invalid containerId ${JSON.stringify(containerId)}`);
    let rows;
    try { rows = parseDockerTop(await run('docker', ['top', containerId, '-eo', 'pid,stat,pcpu,etimes,args'])); }
    catch { throw bad('container not running'); }
    const ss = findSystemServer(rows);
    if (!ss) return { killed: null, note: 'no system_server to restart' };
    try { kill(ss.pid, 'SIGKILL'); return { killed: ss.pid }; }
    catch (e) { throw bad(`could not signal system_server (pid ${ss.pid}): ${e.message}`); }
  }

  return { snapshot, killHelpers, restartSystemServer, memStats, memPressure };
}

module.exports = { createInstanceHealthHost, parseDockerTop, findSystemServer, findPreInitialized, findTopApp, findHungHelpers, CONTAINER_RE };
