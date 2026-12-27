'use strict';
// Host-side memory guard (#129 follow-up). Walled instances no longer bind their own cgroup
// memory.pressure over /proc/pressure/memory: that made the in-container lmkd write a cgroup control
// file, which a host whose cgroup2 carries `nsdelegate` (Debian 13 / systemd default) forbids for the
// cgroup-namespace root lmkd ends up running in -> EPERM -> lmkd crash-loop -> black screen (see
// backend/assets/instance-sandbox/sandbox-prepare.sh). lmkd now registers its PSI trigger on the
// host-GLOBAL /proc/pressure/memory, which boots reliably on every host but is NOT per-instance.
//
// Containment is unchanged and always on: the cgroup memory.max cap on the per-instance slice (the
// kernel OOM-killer, scoped to that one instance). This guard restores only the GRACEFUL per-instance
// layer the in-container lmkd used to give: when an instance nears its OWN cap (or its cgroup shows
// real memory stall), kill that instance's most-expendable BACKGROUND app -- through Android's own
// `am kill`, which refuses to touch a foreground or persistent process -- before the kernel OOM hits
// something that matters (e.g. system_server). Walled only: a privileged instance keeps its
// in-container lmkd watching its own pressure, so it does not need this.

// Parse `dumpsys activity oom` -> [{ gpid, pkg, uid, adj, cached, empty }]. `adj` is the oom score
// ActivityManager computes live (the `cur=` on the `oom:` line), authoritative even when lmkd is not
// acting on it. The entry line looks like:
//     Proc #34: psvc   F/ /PER  LCMNFUAT  t: 0 4710:com.android.bluetooth/1002 (service)
// then an `oom: ... cur=<n> ...` line and a `cached=<bool> empty=<bool> ...` line.
const PROC_RE = /t:\s*\d+\s+(\d+):(\S+?)\/(\S+)/;
const CUR_RE = /\bcur=(-?\d+)/;
function parseOomPriorities(out) {
  const procs = [];
  let cur = null;
  for (const line of String(out || '').split('\n')) {
    const m = PROC_RE.exec(line);
    if (m && (line.includes('Proc #') || line.includes('PERS #'))) {
      cur = { gpid: Number(m[1]), pkg: m[2], uid: m[3], adj: null, cached: false, empty: false };
      procs.push(cur);
    } else if (cur) {
      if (line.trim().startsWith('oom:')) {
        const cm = CUR_RE.exec(line); // the oom: line's own cur= (curRaw= does not match \bcur=)
        if (cm) cur.adj = Number(cm[1]);
      } else if (line.includes('cached=')) {
        cur.cached = line.includes('cached=true');
        cur.empty = line.includes('empty=true');
        cur = null; // end of this entry
      }
    }
  }
  return procs;
}

// Pick the kill victim like lmkd: the most expendable first. Only processes whose adj is at or above
// the floor are eligible (default 900 = CACHED_APP_MIN_ADJ -> cached/empty apps only; never
// foreground(0), persistent(<0) or system). Ties: an empty process over a merely cached one.
function selectVictim(procs, minAdj) {
  const cands = (procs || []).filter((p) => p && p.pkg && Number.isFinite(p.adj) && p.adj >= minAdj);
  if (!cands.length) return null;
  cands.sort((a, b) => (b.adj - a.adj) || (Number(b.empty) - Number(a.empty)) || (Number(b.cached) - Number(a.cached)));
  return cands[0];
}

// The watcher. Everything host-privileged (pressure read, dumpsys, kill) is injected so the forge can
// route it through the privileged helper when walled and the whole thing stays unit-testable.
function createMemoryGuard({
  listRunning,                 // async () => [instance]          running instances this forge owns
  pressure,                    // async (instance) => { currentBytes, limitBytes, pressureSome10 } | null
  priorities,                  // async (instance) => string      raw `dumpsys activity oom`
  kill,                        // async (instance, pkg) => void    `am kill <pkg>`
  getConfig,                   // () => { enabled, usageHi, psiHi, minAdj, cooldownMs, intervalMs }
  onAction = () => {},         // (instance, info) => void         record for the UI
  log = (m) => console.log(`[memoryGuard] ${m}`),
  now = () => Date.now(),
  setTimer = setInterval, clearTimer = clearInterval,
} = {}) {
  const lastKill = new Map(); // instanceId -> ts of the last kill (cooldown)
  let timer = null;

  async function tickInstance(instance) {
    const cfg = getConfig();
    if (!cfg.enabled) return;
    const p = await pressure(instance);
    // No cap known -> cannot compute a ratio. Skip: containment is still the kernel cgroup-OOM.
    if (!p || !(p.limitBytes > 0) || !(p.currentBytes >= 0)) return;
    const ratio = p.currentBytes / p.limitBytes;
    const some10 = Number.isFinite(p.pressureSome10) ? p.pressureSome10 : 0;
    if (!(ratio >= cfg.usageHi || some10 >= cfg.psiHi)) return;
    if (now() - (lastKill.get(instance.id) || 0) < cfg.cooldownMs) return; // cooling down
    let out;
    try { out = await priorities(instance); } catch (e) { log(`"${instance.name}": dumpsys activity oom failed: ${e.message}`); return; }
    const victim = selectVictim(parseOomPriorities(out), cfg.minAdj);
    const sig = `ratio=${ratio.toFixed(2)} psi_some10=${some10.toFixed(1)}`;
    if (!victim) { log(`"${instance.name}": memory pressure (${sig}) but nothing killable at adj>=${cfg.minAdj} (only foreground/system); kernel cgroup-OOM is the backstop`); return; }
    try {
      await kill(instance, victim.pkg);
      lastKill.set(instance.id, now());
      log(`"${instance.name}": memory pressure (${sig}) -> am kill ${victim.pkg} (adj=${victim.adj}${victim.cached ? ',cached' : ''}${victim.empty ? ',empty' : ''})`);
      onAction(instance, { pkg: victim.pkg, adj: victim.adj, ratio, psiSome10: some10, at: new Date(now()).toISOString() });
    } catch (e) {
      log(`"${instance.name}": am kill ${victim.pkg} failed: ${e.message}`);
    }
  }

  async function tick() {
    let running;
    try { running = await listRunning(); } catch { return; }
    const live = new Set(running.map((i) => i.id));
    for (const id of lastKill.keys()) if (!live.has(id)) lastKill.delete(id); // forget gone instances
    for (const instance of running) {
      try { await tickInstance(instance); } catch (e) { log(`"${instance && instance.name}": tick error: ${e.message}`); }
    }
  }

  return {
    tick,
    tickInstance,
    _lastKill: lastKill,
    start() {
      if (timer) return;
      const ms = getConfig().intervalMs || 2000;
      timer = setTimer(() => { tick().catch(() => { /* next tick */ }); }, ms);
      if (timer && timer.unref) timer.unref();
    },
    stop() { if (timer) { clearTimer(timer); timer = null; } },
  };
}

module.exports = { createMemoryGuard, parseOomPriorities, selectVictim };
