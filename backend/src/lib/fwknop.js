'use strict';

// fwknop (Single Packet Authorization) integration for per-instance, per-interface
// ADB/scrcpy port-knocking (docs/ROADMAP.md Phase 9, design agreed 26/10/2026). `fwknopd` runs
// as one more supervised child process inside this same container -- `network_mode: host` +
// `privileged: true` (docker-compose.yml) already put it in the real host's netns with real
// `iptables` access, same reasoning as hwAccel.js's vaapi-daemon, no separate companion needed.
//
// The backend is the ONLY fwknop client that ever knocks (see routes/instances.js's
// POST /:id/adb-access), always from 127.0.0.1, on behalf of an already-authenticated,
// already role-checked UI session -- this project's own Phase 7 access control is the "prior
// authenticated channel" classic SPA exists to substitute for when there is none. The SPA
// crypto still does real work: `fwknopd`'s own PCAP_INTF: lo means it only ever SEES packets
// that originate on this host's own loopback (not a listening socket reachable from outside),
// and its own timeout-based firewall rule cleanup is more robust than a hand-rolled Node timer
// that would leak an open rule if this process restarted mid-window.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const { readJsonObject, writeJsonObject } = require('./jsonFileStore');
const portAllocator = require('./portAllocator');

const execFileAsync = promisify(execFile);

const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'fwknop');
const KEY_FILE = path.join(DATA_DIR, 'keys.json');
const FWKNOPD_CONF = path.join(DATA_DIR, 'fwknopd.conf');
const ACCESS_CONF = path.join(DATA_DIR, 'access.conf');

// "1 minute to successfully connect" is the agreed default (ROADMAP Phase 9). Any client-
// requested window beyond that is a warning, never a block (routes/instances.js) -- so
// MAX_FW_TIMEOUT (fwknopd's OWN cap, 300s if left unset) is raised here to effectively "no
// cap", matching that explicit decision instead of silently re-imposing one underneath it.
const DEFAULT_KNOCK_SECONDS = 60;
// fwknopd's own hard ceiling for this field (RCHK_MAX_FW_TIMEOUT in its source, `(2 << 22)`
// seconds, ~97 days) -- not a choice of this app's, it is the most fwknopd will ever accept;
// confirmed live (26/10/2026) that anything above it is rejected outright at config-parse time
// ("MAX_FW_TIMEOUT value not in range"), so this is the real value, not a round number picked
// to "look like" no cap.
const MAX_FW_TIMEOUT_SECONDS = 2 << 22;

// Generated once per file and persisted (not re-derived from an env var), same pattern as
// session.js's getSecret -- an fwknop key that changed on every restart would make every
// in-flight access.conf/fwknopd pairing instantly invalid for no reason.
function getOrGenerateKeys(file = KEY_FILE) {
  const stored = readJsonObject(file);
  if (stored.rijndael && stored.hmac) return stored;
  const keys = { rijndael: crypto.randomBytes(32).toString('base64'), hmac: crypto.randomBytes(32).toString('base64') };
  writeJsonObject(file, keys);
  return keys;
}

// fwknop has no port-RANGE syntax in OPEN_PORTS (confirmed against its own access.c parser,
// 26/10/2026 session -- expand_acc_port_list() splits on commas and parse_proto_and_port()
// strtol's the part after '/', a '-' just fails to parse) -- enumerated explicitly instead.
function buildOpenPortsList(start, end) {
  const ports = [];
  for (let p = start; p <= end; p++) ports.push(`tcp/${p}`);
  return ports.join(',');
}

// access.conf: one stanza, SOURCE pinned to 127.0.0.1 -- legitimacy was already decided by
// Phase 7's auth before the knock is even sent (see routes/instances.js), the knock itself is
// just the mechanism, so there is no per-user/per-instance stanza here. `start`/`end` default to
// portAllocator.range() -- evaluated on every CALL (default params are, in JS), not once at
// module load, so a range saved through Settings is picked up the next time this renders
// (ensureConfigFiles() below, called again by restart()).
function renderAccessConf(keys, { start, end } = portAllocator.range()) {
  return [
    'SOURCE              127.0.0.1',
    `OPEN_PORTS          ${buildOpenPortsList(start, end)}`,
    `KEY_BASE64          ${keys.rijndael}`,
    `HMAC_KEY_BASE64     ${keys.hmac}`,
    `FW_ACCESS_TIMEOUT   ${DEFAULT_KNOCK_SECONDS}`,
    `MAX_FW_TIMEOUT      ${MAX_FW_TIMEOUT_SECONDS}`,
    '',
  ].join('\n');
}

// The chain/jump name this feature's own fwknopd manages, deliberately NOT the library's own
// default ("FWKNOP_INPUT"). Found live (26/10/2026): this host already runs its OWN,
// completely unrelated `fwknop-server.service` (systemd, protecting SSH, pre-existing, not
// part of this project) that ALSO defaults to that exact chain name -- `network_mode: host` +
// `pid: host` mean there is no namespace of any kind separating the two, so sharing the
// default name would make this feature's fwknopd manage the SAME chain as the host's own SSH
// SPA setup. Confirmed live that fwknopd detects an existing jump rule and does not duplicate
// it, so no crash resulted -- but FLUSH_IPT_AT_EXIT: Y (the library default) on THIS fwknopd
// would still flush that SHARED chain when this container stops, deleting the host's own live
// SSH access rule. A chain name unique to this project removes the collision entirely instead
// of merely disabling the symptom.
const CHAIN_NAME = 'REDROID_FORGE_FWKNOP_INPUT';

function renderFwknopdConf() {
  return [
    // Only ever sniffs loopback -- a knock from any real network interface is invisible to
    // this process, not merely rejected by the SOURCE check below it.
    'PCAP_INTF           lo;',
    'ENABLE_SPA_OVER_HTTP N;',
    `IPT_INPUT_ACCESS    ACCEPT, filter, INPUT, 1, ${CHAIN_NAME}, 1;`,
    // Belt-and-suspenders beyond the unique chain name above: never flush ANY chain this
    // fwknopd did not create fresh itself, under any circumstance, on this shared-netns host.
    'FLUSH_IPT_AT_INIT   N;',
    'FLUSH_IPT_AT_EXIT   N;',
    '',
  ].join('\n');
}

// fwknopd refuses to start if either config file is group/world-readable (it holds the SPA
// key) -- confirmed live (26/10/2026): "file ... permissions should only be user read/write
// (0600, -rw-------)". fs.writeFileSync's default mode (0666 minus umask) is not strict
// enough, so both are chmod'd explicitly right after writing.
function ensureConfigFiles({
  dir = DATA_DIR, keyFile = KEY_FILE, fwknopdConf = FWKNOPD_CONF, accessConf = ACCESS_CONF,
} = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const keys = getOrGenerateKeys(keyFile);
  fs.writeFileSync(fwknopdConf, renderFwknopdConf());
  fs.chmodSync(fwknopdConf, 0o600);
  fs.writeFileSync(accessConf, renderAccessConf(keys));
  fs.chmodSync(accessConf, 0o600);
  return { keys, fwknopdConf, accessConf };
}

// Module-level handle, same single-instance-per-process pattern as hwAccel.js's
// daemonProcess -- fwknopd is a singleton (one set of iptables chains), never one per instance.
let daemonProcess = null;

// This container runs with `pid: host` (docker-compose.yml) -- a PREVIOUS container that
// exited uncleanly (killed rather than given a chance to run server.js's own SIGTERM handler,
// see server.js) can leave an fwknopd with the exact same `-c <our conf>` command line still
// alive on the host, outliving the container it belonged to. Starting a SECOND one against
// the same config/chain is the same kind of collision this module exists to avoid (see
// CHAIN_NAME's own comment) -- `pkill -f` matching our own config file's path is specific
// enough to never touch the host's unrelated `fwknop-server.service` (different config path
// entirely, /etc/fwknop/...).
function killStale(fwknopdConf, { execSync = require('child_process').execFileSync } = {}) {
  try {
    execSync('pkill', ['-9', '-f', `fwknopd -f -c ${fwknopdConf}`]);
  } catch {
    // exit code 1 = no matching process, the common case -- not an error
  }
}

function start({ spawnFn = spawn, conf } = {}) {
  if (daemonProcess) return daemonProcess;
  const { fwknopdConf, accessConf } = conf || ensureConfigFiles();
  killStale(fwknopdConf);
  daemonProcess = spawnFn('fwknopd', ['-f', '-c', fwknopdConf, '-a', accessConf], { stdio: ['ignore', 'pipe', 'pipe'] });
  daemonProcess.on('exit', (code) => {
    console.error(`fwknopd exited unexpectedly (code ${code})`);
    daemonProcess = null;
  });
  daemonProcess.stderr?.on('data', (d) => console.error(`fwknopd: ${d}`.trim()));
  // Fire-and-forget: self-heals anything a previous, uncleanly-stopped process left open past
  // its own expiry, and restores the remaining-time timers for anything still legitimately open
  // (see sweepStaleTempRules's own comment -- this module's temporary-access rules cannot reuse
  // fwknopd's own built-in expiry, so they need their own restart-survival story).
  sweepStaleTempRules().catch((e) => console.error(`fwknop: sweepStaleTempRules failed: ${e}`));
  return daemonProcess;
}

// SIGKILL, not SIGTERM: fwknopd's own graceful shutdown would run its exit-time rule cleanup
// (harmless here with FLUSH_IPT_AT_EXIT: N and our own unique chain, but SIGKILL is also just
// faster and simpler for a process this module fully owns and is about to stop tracking).
function stop() {
  if (daemonProcess) { daemonProcess.kill('SIGKILL'); daemonProcess = null; }
}

function isRunning() {
  return !!daemonProcess;
}

// Hot-apply path for a port range changed through Settings (routes/settings.js), same spirit
// as hwAccel.js's restartDaemonWithCurrentSettings() for encodeBackend: stop() (SIGKILL, no
// exit-time rule cleanup to wait for -- FLUSH_IPT_AT_EXIT: N makes that safe, see CHAIN_NAME's
// comment) then start() with no cached `conf`, which makes it call ensureConfigFiles() again
// and re-render access.conf with the NEW range (renderAccessConf's default now reads
// portAllocator.range() fresh). Without this, a range saved through the UI would only ever
// reach fwknopd's own OPEN_PORTS after a full container restart -- portAllocator.js itself
// needs no such thing (it already reads settings.get() on every call), only this file's
// on-disk config does.
function restart() {
  stop();
  return start();
}

// Any `fwknopd` process on the host that is NOT this project's own (matched by command line,
// same `pkill -f` target as killStale() above) -- for doctor.js's own check. `pid: host` is
// what makes this even meaningful to ask: on a normal container this would only ever see
// itself. Found live (26/10/2026, see CHAIN_NAME's comment): this host already runs an
// unrelated `fwknop-server.service` for SSH, and there is no reason another host running
// redroid-forge could not have its own unrelated fwknop setup too -- this is a real scenario
// to detect and explain, not a one-off fluke of this particular host.
async function detectForeignFwknopd({ exec = execFileAsync, fwknopdConf = FWKNOPD_CONF } = {}) {
  try {
    const { stdout } = await exec('pgrep', ['-af', 'fwknopd']);
    return stdout.split('\n').map((l) => l.trim()).filter(Boolean).filter((line) => !line.includes(fwknopdConf));
  } catch (e) {
    if (e.code === 1) return []; // pgrep's own "no process matched at all" -- not an error
    throw e;
  }
}

// Where the gate lives: this project's own chain in the `mangle` table, jumped to from the top of
// PREROUTING -- before Docker's DNAT and before any `filter` rule. Two earlier places did not hold:
//   - INPUT (28/10/2026): Docker DNATs a published port in PREROUTING, so instance traffic goes
//     through FORWARD and never reaches INPUT.
//   - DOCKER-USER (31/12/2026): Tailscale puts its own chain (ts-forward) at the top of FORWARD and
//     ACCEPTs everything that comes in through tailscale0. Whenever tailscaled (re)starts after
//     Docker, that chain is first and a rule in DOCKER-USER is never evaluated: the port answered
//     with the gate closed. Any other software that inserts an ACCEPT in FORWARD does the same.
// In PREROUTING the packet still carries the published address and port, so the rules do not depend
// on the container's bridge IP: they can be there before it starts, and stay while it is stopped.
// RETURN, not ACCEPT, for what is let through: the rest of PREROUTING still has to see it.
// Connections made on the host itself do not cross PREROUTING and are not gated (whoever is on the
// host already has 127.0.0.1).
const KNOCK_CHAIN = 'REDROID_FORGE_KNOCK';
const DOCKER_USER_CHAIN = 'DOCKER-USER'; // only to clean up what earlier versions left there

const ipt = (exec, ...args) => exec('iptables', ['-w', '5', '-t', 'mangle', ...args]);

const matchArgs = (hostIp, port) => ['-d', hostIp, '-p', 'tcp', '--dport', String(port)];
const ESTABLISHED_ARGS = (hostIp, port) => [...matchArgs(hostIp, port), '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', '-j', 'RETURN'];
const DROP_ARGS = (hostIp, port) => [...matchArgs(hostIp, port), '-j', 'DROP'];

async function ruleExists(args, exec) {
  try { await ipt(exec, '-C', KNOCK_CHAIN, ...args); return true; } catch { return false; }
}

// One change at a time: two instances starting together must not both add the jump.
let queue = Promise.resolve();
function serialized(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

const appendedRules = (stdout, chain) => stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`-A ${chain} `));
const isJump = (line) => line === `-A PREROUTING -j ${KNOCK_CHAIN}`;

// The chain exists and is the first thing PREROUTING does.
async function ensureChain(exec) {
  await ipt(exec, '-N', KNOCK_CHAIN).catch(() => {}); // already there; a real failure shows up right below
  const { stdout } = await ipt(exec, '-S', 'PREROUTING');
  const at = appendedRules(stdout, 'PREROUTING').findIndex(isJump);
  if (at === 0) return;
  await ipt(exec, '-I', 'PREROUTING', '1', '-j', KNOCK_CHAIN);
  if (at > 0) await ipt(exec, '-D', 'PREROUTING', String(at + 2)); // the old one, pushed down by the new one
}

// Idempotent. ESTABLISHED goes before DROP (both are appended).
function ensureGuardRules(hostIp, port, { exec = execFileAsync } = {}) {
  return serialized(async () => {
    await ensureChain(exec);
    for (const args of [ESTABLISHED_ARGS(hostIp, port), DROP_ARGS(hostIp, port)]) {
      if (!(await ruleExists(args, exec))) await ipt(exec, '-A', KNOCK_CHAIN, ...args);
    }
  });
}

// Tolerant of "already gone". Also closes any window still open on this interface: the port can go
// to another instance next.
function removeGuardRules(hostIp, port, { exec = execFileAsync } = {}) {
  return serialized(async () => {
    for (const [key, st] of [...openState]) {
      if (st.hostIp !== hostIp || st.port !== port) continue;
      clearTimeout(openTimers.get(key));
      openTimers.delete(key);
      openState.delete(key);
      await ipt(exec, '-D', KNOCK_CHAIN, ...st.ruleArgs).catch(() => {});
    }
    await ipt(exec, '-D', KNOCK_CHAIN, ...DROP_ARGS(hostIp, port)).catch(() => {});
    await ipt(exec, '-D', KNOCK_CHAIN, ...ESTABLISHED_ARGS(hostIp, port)).catch(() => {});
  });
}

// Up to 1.7.0-rc.1 the rules were in DOCKER-USER. Left there, the old DROP would keep the port
// closed even with an open window. Only the given endpoints ([{ hostIp, port }]): another forge on
// this host may still be using its own.
async function removeLegacyRules(endpoints, { exec = execFileAsync } = {}) {
  const ours = new Set(endpoints.map((e) => `${e.hostIp}:${e.port}`));
  if (!ours.size) return 0;
  let removed = 0;
  const { stdout } = await exec('iptables', ['-w', '5', '-S', DOCKER_USER_CHAIN]).catch(() => ({ stdout: '' }));
  for (const line of appendedRules(stdout, DOCKER_USER_CHAIN)) {
    const tokens = line.split(/\s+/);
    if (!ours.has(`${ruleTokenValue(tokens, '--ctorigdst')}:${ruleTokenValue(tokens, '--ctorigdstport')}`)) continue;
    await exec('iptables', ['-w', '5', '-D', DOCKER_USER_CHAIN, ...tokens.slice(2)]).then(() => { removed += 1; }, () => {});
  }
  return removed;
}

// In-memory only -- advisory display state for the UI ("open until HH:MM"); the real enforcement
// is the tagged temporary ACCEPT rule below. Losing this map on a restart is harmless on its own
// (the next GET just shows "closed" until the sweep below restores it), which is exactly why the
// rule itself carries its own expiry rather than relying on this map.
//
// Keyed per RULE (its exact iptables arguments), like the timers below, not per interface: a second
// open on the same interface, from another device for example, used to cancel the first one's expiry
// and leave its ACCEPT in the chain until the next restart.
const openState = new Map(); // ruleId -> { hostIp, port, sourceIp, openUntil, ruleArgs }
const ruleId = (ruleArgs) => ruleArgs.join('\u0001');

// Open if any rule of this interface is still live; reports the one that lasts longest.
function getState(hostIp, port) {
  const now = Date.now();
  let best = null;
  for (const s of openState.values()) {
    if (s.hostIp === hostIp && s.port === port && s.openUntil >= now && (!best || s.openUntil > best.openUntil)) best = s;
  }
  return best ? { open: true, sourceIp: best.sourceIp, openUntil: best.openUntil } : { open: false };
}

// The temporary rule a successful knock installs, tagged with its own expiry (no spaces, so a
// whitespace split never mis-parses it). fwknopd's OWN rule (IPT_INPUT_ACCESS/CHAIN_NAME) lands in a
// chain jumped from INPUT, which instance traffic never reaches (see KNOCK_CHAIN). The real SPA
// exchange still happens below; this is the rule that lets the connection through.
const TEMP_TAG = 'redroid-forge-knock-open';
const tempArgs = (hostIp, port, sourceIp, openUntil) => [
  '-d', hostIp, '-s', sourceIp, '-p', 'tcp', '--dport', String(port),
  '-m', 'comment', '--comment', `${TEMP_TAG}:${hostIp}:${port}:${openUntil}`,
  '-j', 'RETURN',
];

const openTimers = new Map(); // ruleId -> Node Timeout

function armExpiry({ hostIp, port, sourceIp, openUntil, ruleArgs }, remainingMs, { exec = execFileAsync } = {}) {
  const key = ruleId(ruleArgs);
  const existing = openTimers.get(key);
  if (existing) clearTimeout(existing); // this same rule again (the restart sweep)
  const timer = setTimeout(() => {
    ipt(exec, '-D', KNOCK_CHAIN, ...ruleArgs).catch(() => {});
    openTimers.delete(key);
    openState.delete(key);
  }, Math.max(0, remainingMs));
  openTimers.set(key, timer);
  openState.set(key, { hostIp, port, sourceIp, openUntil, ruleArgs });
}

// Finds this feature's own temporary rules directly in KNOCK_CHAIN by their --comment tag,
// independent of in-memory state -- what lets sweepStaleTempRules self-heal after a restart
// instead of leaking one open forever (the in-memory openTimers/openState above do not survive
// one, unlike fwknopd's own built-in expiry, which this rule shape cannot reuse -- see TEMP_TAG).
async function listTempRules({ exec = execFileAsync } = {}) {
  const { stdout } = await ipt(exec, '-S', KNOCK_CHAIN);
  const out = [];
  for (const rawLine of stdout.split('\n')) {
    const tokens = rawLine.trim().split(/\s+/);
    const ci = tokens.indexOf('--comment');
    if (ci === -1) continue;
    const comment = tokens[ci + 1];
    if (!comment || !comment.startsWith(`${TEMP_TAG}:`)) continue;
    const [, hostIp, port, openUntilStr] = comment.split(':');
    // tokens[0] is '-A', tokens[1] is the chain name -- the rest replays exactly against a `-D`.
    const source = tokens.indexOf('-s');
    const sourceIp = source === -1 ? undefined : tokens[source + 1].replace(/\/(32|128)$/, '');
    out.push({ hostIp, port: Number(port), sourceIp, openUntil: Number(openUntilStr), ruleArgs: tokens.slice(2) });
  }
  return out;
}

// Called once from start() -- removes anything already past its own expiry (leaked by an
// uncleanly-stopped previous process) and re-arms a fresh timer for anything still legitimately
// open, so the remaining window survives a restart instead of being silently lost either way.
async function sweepStaleTempRules({ exec = execFileAsync } = {}) {
  const rules = await listTempRules({ exec }).catch(() => []);
  const now = Date.now();
  for (const rule of rules) {
    if (rule.openUntil <= now) {
      await ipt(exec, '-D', KNOCK_CHAIN, ...rule.ruleArgs).catch(() => {});
      continue;
    }
    armExpiry(rule, rule.openUntil - now, { exec });
  }
}

// `seconds`: the actual firewall window requested (-f on the fwknop client, and this temporary
// rule's own lifetime) -- the caller (routes/instances.js) is where "no cap, just a warning past
// the 1-minute default" lives, this function does not re-judge that, it just forwards whatever it
// is given.
async function requestAccess({
  hostIp, port, sourceIp, seconds = DEFAULT_KNOCK_SECONDS, exec = execFileAsync, keys,
}) {
  await ensureGuardRules(hostIp, port, { exec });
  const k = keys || getOrGenerateKeys();
  const fwTimeout = String(Math.max(1, Math.round(seconds)));
  await exec('fwknop', [
    '-A', `tcp/${port}`,
    '-a', sourceIp,
    '-D', '127.0.0.1',
    '-f', fwTimeout,
    '--key-base64-rijndael', k.rijndael,
    '--key-base64-hmac', k.hmac,
    '--use-hmac',
    '--no-save-args',
    // NOT --no-home-dir: confirmed live (26/10/2026) that it refuses to run unless --rc-file
    // is ALSO given ("must set --rc-file path"), defeating the point of avoiding one entirely.
    // --no-rc-file alone needs neither a home directory nor an rc file at all.
    '--no-rc-file',
  ]);
  const openUntil = Date.now() + seconds * 1000;
  const args = tempArgs(hostIp, port, sourceIp, openUntil);
  await ipt(exec, '-I', KNOCK_CHAIN, '1', ...args); // ahead of the DROP
  armExpiry({ hostIp, port, sourceIp, openUntil, ruleArgs: args }, seconds * 1000, { exec });
  return getState(hostIp, port);
}

function ruleTokenValue(tokens, flag) {
  const i = tokens.indexOf(flag);
  return i === -1 ? null : tokens[i + 1];
}

// Is the gate really in effect for this interface? null = yes, otherwise why not (for the Doctor).
// Reads what is in the kernel now, not what this process believes it installed.
async function guardProblem(hostIp, port, { exec = execFileAsync } = {}) {
  const { stdout } = await ipt(exec, '-S');
  const pre = appendedRules(stdout, 'PREROUTING');
  const jump = pre.findIndex(isJump);
  const hasDrop = appendedRules(stdout, KNOCK_CHAIN).some((l) => {
    const t = l.split(/\s+/);
    return t[t.length - 1] === 'DROP' && ruleTokenValue(t, '-d') === `${hostIp}/32` && ruleTokenValue(t, '--dport') === String(port);
  });
  if (jump === -1 || !hasDrop) return 'its firewall rule is missing';
  const before = pre.slice(0, jump).find((l) => {
    const t = l.split(/\s+/);
    const state = ruleTokenValue(t, '--ctstate') || ruleTokenValue(t, '--state');
    return t[t.length - 1] === 'ACCEPT' && !(state && !state.split(',').includes('NEW'))
      && [null, hostIp, `${hostIp}/32`].includes(ruleTokenValue(t, '-d'));
  });
  return before ? `another rule lets the traffic through first: ${before}` : null;
}

module.exports = {
  DEFAULT_KNOCK_SECONDS, MAX_FW_TIMEOUT_SECONDS, CHAIN_NAME, FWKNOPD_CONF,
  KNOCK_CHAIN, DOCKER_USER_CHAIN,
  getOrGenerateKeys, buildOpenPortsList, renderAccessConf, renderFwknopdConf, ensureConfigFiles,
  start, stop, restart, isRunning, detectForeignFwknopd, sweepStaleTempRules,
  ensureGuardRules, removeGuardRules, requestAccess, getState, guardProblem, removeLegacyRules,
};
