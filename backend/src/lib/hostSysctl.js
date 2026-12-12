'use strict';

// Host kernel settings that Android overwrites.
//
// Android's init.rc (and a few of its services) write /proc/sys when it boots: kernel.modprobe,
// kernel.perf_event_paranoid, kernel.panic_on_oops, vm.overcommit_memory, kernel.pid_max... In a
// privileged container /proc/sys is the HOST's (everything outside net.* is global, not per
// container), so starting an instance silently changes the whole machine. Seen on a real host:
//   kernel.modprobe               /sbin/modprobe -> ''  (the host can no longer load modules on demand)
//   kernel.unprivileged_bpf_disabled           2 -> 0  (unprivileged eBPF back on)
//   kernel.perf_event_paranoid                 4 -> -1 (any user can profile the kernel)
//   kernel.panic_on_oops                       0 -> 1  (any kernel oops takes the whole host down)
//   vm.overcommit_memory, vm.mmap_min_addr, kernel.pid_max, kernel.sysrq, kernel.kptr_restrict...
//
// Until instances stop being privileged (planned for 1.3.0), this puts them back: every minute,
// for every key Android is known to write, the host's own value is restored. "The host's own
// value" is what the host's sysctl configuration says (/etc/sysctl.d, /usr/lib/sysctl.d...,
// read through /proc/1/root: this container shares the host's PID namespace), and where it says
// nothing, the kernel's or the distribution's default. Keys with neither are left alone.
// REDROID_FORGE_HOST_SYSCTL_GUARD=0 turns it off.

const fs = require('fs');
const path = require('path');
const forgeHelper = require('./forgeHelper');

const INTERVAL_MS = 60 * 1000;

// Every non-network key the official redroid images write (their *.rc files, plus netd/bpfloader's
// kernel.unprivileged_bpf_disabled), with the default used when the host's configuration does not
// set it. null = no safe universal default: only restored if the host's configuration sets it.
// perf_event_paranoid is distribution-specific (Ubuntu patches it to 4, Debian to 3).
function defaults(osId) {
  return {
    'kernel.modprobe': '/sbin/modprobe',
    'kernel.panic_on_oops': '0',
    'kernel.unprivileged_bpf_disabled': '2',
    'kernel.perf_event_paranoid': osId === 'ubuntu' ? '4' : (osId === 'debian' ? '3' : '2'),
    'kernel.kptr_restrict': '0',
    'kernel.hung_task_timeout_secs': '120',
    'kernel.hung_task_panic': '0',
    'kernel.hung_task_warnings': '10',
    'kernel.hung_task_check_count': '4194304',
    'kernel.sched_schedstats': '0',
    'kernel.perf_cpu_time_max_percent': '25',
    'kernel.perf_event_mlock_kb': '516',
    'kernel.randomize_va_space': '2',
    'kernel.pid_max': null,
    'kernel.sysrq': null,
    'kernel.sched_rt_period_us': '1000000',
    'kernel.sched_rt_runtime_us': '950000',
    'vm.overcommit_memory': '0',
    'vm.watermark_boost_factor': '15000',
    'vm.mmap_min_addr': '65536',
    'vm.dirty_background_ratio': '10',
    'vm.dirty_expire_centisecs': '3000',
  };
}

const norm = (v) => String(v).trim().replace(/\s+/g, ' ');
const procPath = (procSys, key) => path.join(procSys, ...key.split('.'));

// systemd-sysctl's order: one file per name (the first directory that has it wins), applied by
// name; then /etc/sysctl.conf. -> { key: value } for every key set, later files overriding.
function readHostConfig(root = '/proc/1/root') {
  const dirs = ['etc/sysctl.d', 'run/sysctl.d', 'usr/local/lib/sysctl.d', 'usr/lib/sysctl.d', 'lib/sysctl.d'];
  const byName = new Map();
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch { continue; }
    for (const n of names) if (n.endsWith('.conf') && !byName.has(n)) byName.set(n, path.join(root, d, n));
  }
  const files = [...byName.keys()].sort().map((n) => byName.get(n));
  files.push(path.join(root, 'etc/sysctl.conf'));
  const out = {};
  for (const f of files) {
    let text;
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith(';')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim().replace(/^-/, '').replace(/\//g, '.');
      if (key.includes('*')) continue;
      out[key] = norm(line.slice(eq + 1));
    }
  }
  return out;
}

function osId(root = '/proc/1/root') {
  try {
    const m = /^ID=("?)([^"\n]*)\1$/m.exec(fs.readFileSync(path.join(root, 'etc/os-release'), 'utf8'));
    return m ? m[2] : '';
  } catch { return ''; }
}

// -> { key: expected } for the keys that have an expected value.
function expected({ root = '/proc/1/root' } = {}) {
  const config = readHostConfig(root);
  const out = {};
  for (const [k, d] of Object.entries(defaults(osId(root)))) {
    const v = config[k] !== undefined ? config[k] : d;
    if (v !== null && v !== undefined) out[k] = v;
  }
  return out;
}

// Compares and (unless dryRun) writes back. Keys this kernel does not have are skipped.
// -> { changed: [{ key, from, to }], failed: [{ key, from, to, error }] }
function enforce({ root = '/proc/1/root', procSys = '/proc/sys', dryRun = false } = {}) {
  const res = { changed: [], failed: [] };
  for (const [key, to] of Object.entries(expected({ root }))) {
    const p = procPath(procSys, key);
    let from;
    try { from = norm(fs.readFileSync(p, 'utf8')); } catch { continue; }
    if (from === to) continue;
    if (dryRun) { res.changed.push({ key, from, to }); continue; }
    try { fs.writeFileSync(p, `${to}\n`); res.changed.push({ key, from, to }); } catch (e) { res.failed.push({ key, from, to, error: e.code || e.message }); }
  }
  return res;
}

const state = { lastRun: null, restored: [], failed: [] };   // restored: the last 50, newest first

function enabled(env = process.env) {
  return env.REDROID_FORGE_HOST_SYSCTL_GUARD !== '0';
}

// #71 piece 3c: the read/write of the HOST's /proc/sys moves to the privileged helper (the forge
// is losing privileged/pid:host). The forge keeps the schedule, the restored-history state and the
// Doctor formatting; only the actual enforce runs on the host, through the helper.
async function runOnce({ log = console, dryRun = false, helper = forgeHelper } = {}) {
  let r;
  try {
    r = await helper.hostSysctlEnforce(dryRun);
  } catch (e) {
    state.lastRun = new Date().toISOString();
    log.warn(`[host-sysctl] could not run the guard via the privileged helper: ${e.message || e}`);
    return { changed: [], failed: [] };
  }
  const at = new Date().toISOString();
  state.lastRun = at;
  state.failed = r.failed;
  if (r.changed.length) {
    state.restored = [...r.changed.map((c) => ({ ...c, at })), ...state.restored].slice(0, 50);
    log.warn(`[host-sysctl] put back ${r.changed.length} host kernel setting(s) changed by Android: `
      + r.changed.map((c) => `${c.key} ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)}`).join(', '));
  }
  for (const f of r.failed) log.warn(`[host-sysctl] could not put back ${f.key} (${JSON.stringify(f.from)} -> ${JSON.stringify(f.to)}): ${f.error}`);
  return r;
}

let timer = null;
function start({ intervalMs = INTERVAL_MS, log = console } = {}) {
  if (!enabled() || timer) return;
  const tick = () => { runOnce({ log }).catch((e) => log.warn(`[host-sysctl] ${e.message}`)); };
  tick();
  timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();
}

// Doctor: what was put back, or what differs when the guard is off. Async now: the "what differs"
// dry run reads the HOST's /proc/sys, which only the helper can do.
async function check({ isEnabled = enabled(), current = () => forgeHelper.hostSysctlEnforce(true).catch(() => ({ changed: [] })), st = state } = {}) {
  if (!isEnabled) {
    const diff = (await current()).changed;
    if (diff.length === 0) return { status: 'ok', detail: 'Off (REDROID_FORGE_HOST_SYSCTL_GUARD=0), and the host settings Android writes match the host\'s own.' };
    return {
      status: 'warn',
      detail: `Off (REDROID_FORGE_HOST_SYSCTL_GUARD=0). Android changed ${diff.length} host kernel setting(s): `
        + diff.map((c) => `${c.key} is ${JSON.stringify(c.from)}, the host's own is ${JSON.stringify(c.to)}`).join('; ') + '.',
      fix: 'Turn the guard on (remove REDROID_FORGE_HOST_SYSCTL_GUARD=0), or run `sysctl --system` on the host after instances start.',
    };
  }
  const failed = st.failed.length
    ? ` Could not put back: ${st.failed.map((f) => `${f.key} (${f.error})`).join(', ')}.` : '';
  const recent = st.restored.slice(0, 10);
  return {
    status: st.failed.length ? 'warn' : 'ok',
    detail: (recent.length
      ? `Android overwrites some of the host's kernel settings when an instance boots; redroid-forge puts them back every minute. Last put back: `
        + recent.map((c) => `${c.key} ${JSON.stringify(c.from)} -> ${JSON.stringify(c.to)} (${c.at})`).join('; ') + '.'
      : 'The host kernel settings Android writes are the host\'s own.') + failed,
    ...(st.failed.length ? { fix: 'Check those settings on the host. kernel.unprivileged_bpf_disabled=1 cannot be changed until a reboot.' } : {}),
  };
}

module.exports = { defaults, readHostConfig, osId, expected, enforce, runOnce, start, check, enabled, state };
