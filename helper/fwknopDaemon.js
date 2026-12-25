'use strict';

// #71 piece 1 -- the I/O half of the fwknop/ADB-firewall feature, running inside the privileged
// helper (the ONLY place that spawns fwknopd or touches iptables now; the forge stops doing either).
// The pure rule builders / config render / tag parser / validators live in
// backend/src/lib/fwknopFirewall.js and are shared; this file does the real child_process + fs,
// holds the long-lived daemon handle + expiry timers + advisory open-state, and only ever touches
// the project's own chain (fw.CHAIN_NAME) and its own tagged rules in DOCKER-USER. Every value it
// acts on was already re-validated by the helper op that calls it (see redroid-forge-helper.js).
//
// All external effects (child_process.execFile, spawn, fs) are injectable so this is unit-testable
// without a real fwknopd or iptables on the box -- same discipline as the forge's own fwknop.js.

const fsReal = require('fs');
const crypto = require('crypto');
const pathReal = require('path');
const { spawn: spawnReal, execFile } = require('child_process');
const { promisify } = require('util');
const fw = require('../backend/src/lib/fwknopFirewall');

const execFileAsync = promisify(execFile);

// Where the SPA keys + rendered fwknopd/access config live. Persistent (keys must survive a helper
// restart, or every in-flight access.conf pairing is instantly invalid) -- set on the helper's
// systemd unit; dev points it at the repo. NOT under /run (that is tmpfs, wiped on reboot).
const DEFAULT_DIR = process.env.REDROID_FORGE_HELPER_FWKNOP_DIR
  || pathReal.join(__dirname, 'state', 'fwknop');

// --- keys + config files (fs injectable) ---

function getOrGenerateKeys(dir, { fs = fsReal } = {}) {
  const keyFile = pathReal.join(dir, 'keys.json');
  try {
    const stored = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
    if (stored.rijndael && stored.hmac) return stored;
  } catch { /* missing/corrupt -- regenerate below */ }
  const keys = { rijndael: crypto.randomBytes(32).toString('base64'), hmac: crypto.randomBytes(32).toString('base64') };
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(keyFile, JSON.stringify(keys));
  fs.chmodSync(keyFile, 0o600);
  return keys;
}

// Render + write the two config files (0600 -- fwknopd refuses group/world-readable config holding
// the SPA key). `range` is the forge's ADB range for OPEN_PORTS, already clamped by the caller to
// the helper's own allowed range.
function ensureConfigFiles(dir, range, { fs = fsReal, chainName = fw.CHAIN_NAME } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const keys = getOrGenerateKeys(dir, { fs });
  const fwknopdConf = pathReal.join(dir, 'fwknopd.conf');
  const accessConf = pathReal.join(dir, 'access.conf');
  const pidFile = pathReal.join(dir, 'fwknopd.pid'); // our OWN pid file -> coexist with the host's fwknopd
  fs.writeFileSync(fwknopdConf, fw.renderFwknopdConf({ pidFile, chainName }));
  fs.chmodSync(fwknopdConf, 0o600);
  fs.writeFileSync(accessConf, fw.renderAccessConf(keys, range));
  fs.chmodSync(accessConf, 0o600);
  return { keys, fwknopdConf, accessConf, pidFile };
}

// --- daemon lifecycle + iptables I/O (one instance per helper process) ---

function createFwknopRuntime({ exec = execFileAsync, spawn = spawnReal, fs = fsReal, dir = DEFAULT_DIR, adbRange = null, chainName = fw.CHAIN_NAME } = {}) {
  const CHAIN = fw.DOCKER_USER_CHAIN;
  // This fwknopd's OWN SPA chain in INPUT (configurable so two redroid-forge helpers on one host do
  // not manage the same chain). Only the fwknopd.conf render uses it; the guard/temp rules live in
  // DOCKER_USER_CHAIN and are confined by adbRange, above.
  // The sweep removes EXPIRED tagged temp rules. On a host where more than one redroid-forge shares
  // DOCKER-USER (e.g. a dev + a prod forge), confine the sweep to THIS helper's own ADB range so it
  // never touches another forge's rules -- even an expired one. null = no confinement (tests).
  const inRange = (port) => !adbRange || (port >= adbRange.start && port <= adbRange.end);
  let daemonProcess = null;
  let provider = 'builtin'; // which knock provider is active (set by ensureDaemon); openAdb honours it
  // GHSA-89hw F-03: timers + state are keyed per RULE (its exact iptables args), NOT per hostIp:port.
  // Keying by interface meant a second open on the same interface (e.g. a different sourceIp, or the
  // same one with a fresh window) clearTimeout'd the first rule's expiry, leaving that ACCEPT orphaned
  // in the chain past its window (gone only on the next helper-restart sweep). Per-rule timers never
  // cancel each other, so every temp rule self-expires on its own deadline.
  const openTimers = new Map(); // ruleId -> Timeout
  const openState = new Map();  // ruleId -> { hostIp, port, sourceIp, openUntil }
  const ruleId = (ruleArgs) => ruleArgs.join('\u0001');

  // A previous helper killed uncleanly can leave an fwknopd with our exact config still alive on the
  // host; matching our own config path never touches the host's unrelated fwknop-server (SSH).
  function killStale(fwknopdConf) {
    try { require('child_process').execFileSync('pkill', ['-9', '-f', `fwknopd -f -c ${fwknopdConf}`]); } catch { /* none running */ }
  }

  async function ruleExists(args) {
    try { await exec('iptables', ['-C', CHAIN, ...args]); return true; } catch { return false; }
  }

  // Idempotent guard pair (ESTABLISHED before DROP, both -A, order matters).
  async function requireKnock(containerIp, hostIp, port) {
    const est = fw.establishedArgs(containerIp, hostIp, port);
    const drop = fw.dropArgs(containerIp, hostIp, port);
    if (!(await ruleExists(est))) await exec('iptables', ['-A', CHAIN, ...est]);
    if (!(await ruleExists(drop))) await exec('iptables', ['-A', CHAIN, ...drop]);
  }

  // Tolerant of already-gone (turning a knock requirement off twice is not an error).
  async function unrequireKnock(containerIp, hostIp, port) {
    await exec('iptables', ['-D', CHAIN, ...fw.dropArgs(containerIp, hostIp, port)]).catch(() => {});
    await exec('iptables', ['-D', CHAIN, ...fw.establishedArgs(containerIp, hostIp, port)]).catch(() => {});
  }

  // Advisory per-interface state for the UI: open if ANY temp rule for this interface is still live;
  // report the one that stays open longest (and its sourceIp).
  function getState(hostIp, port) {
    const now = Date.now();
    let best = null;
    for (const s of openState.values()) {
      if (s.hostIp === hostIp && s.port === port && s.openUntil >= now && (!best || s.openUntil > best.openUntil)) best = s;
    }
    return best ? { open: true, sourceIp: best.sourceIp, openUntil: best.openUntil } : { open: false };
  }

  function armExpiry(entry, remainingMs) {
    const id = ruleId(entry.ruleArgs);
    const existing = openTimers.get(id);
    if (existing) clearTimeout(existing); // re-arming this exact rule (e.g. the restart sweep)
    const timer = setTimeout(() => {
      exec('iptables', ['-D', CHAIN, ...entry.ruleArgs]).catch(() => {});
      openTimers.delete(id);
      openState.delete(id);
    }, Math.max(0, remainingMs));
    if (timer.unref) timer.unref();
    openTimers.set(id, timer);
    openState.set(id, { hostIp: entry.hostIp, port: entry.port, sourceIp: entry.sourceIp, openUntil: entry.openUntil });
  }

  // The temporary ACCEPT a successful open installs: guard rules first, then (only under the builtin
  // provider) the SPA knock as defense-in-depth, then the tagged, self-expiring ACCEPT ahead of
  // everything else in the chain. The real gate is the forge's own auth + this temp rule, so the SPA
  // knock is BEST-EFFORT: a daemon that is down/unreachable must not block an already-authenticated
  // open. Under 'none'/'external' the knock is skipped entirely (no fwknopd to talk to).
  async function openAdb(containerIp, hostIp, port, sourceIp, seconds, keys) {
    await requireKnock(containerIp, hostIp, port);
    if (provider === 'builtin') {
      const k = keys || getOrGenerateKeys(dir, { fs });
      try {
        await exec('fwknop', [
          '-A', `tcp/${port}`, '-a', sourceIp, '-D', '127.0.0.1',
          '-f', String(Math.max(1, Math.round(seconds))),
          '--key-base64-rijndael', k.rijndael, '--key-base64-hmac', k.hmac,
          '--use-hmac', '--no-save-args', '--no-rc-file',
        ]);
      } catch (e) {
        process.stderr.write(`fwknop knock best-effort failed (${e.message}) -- opening via the iptables gate anyway\n`);
      }
    }
    const openUntil = Date.now() + seconds * 1000;
    const args = fw.tempArgs(containerIp, hostIp, port, sourceIp, openUntil);
    await exec('iptables', ['-I', CHAIN, '1', ...args]); // ahead of every other rule in the chain
    armExpiry({ hostIp, port, sourceIp, openUntil, ruleArgs: args }, seconds * 1000);
    return getState(hostIp, port);
  }

  async function listTempRules() {
    const { stdout } = await exec('iptables', ['-S', CHAIN]);
    return stdout.split('\n').map(fw.parseTempRuleLine).filter(Boolean);
  }

  // Remove anything already past its expiry (leaked by an uncleanly-stopped predecessor) and re-arm
  // a timer for anything still legitimately open, so the remaining window survives a helper restart.
  async function sweepStaleTempRules() {
    const now = Date.now();
    for (const rule of await listTempRules().catch(() => [])) {
      if (!inRange(rule.port)) continue; // another forge's rule on the shared chain -- not ours to touch
      if (rule.openUntil <= now) {
        await exec('iptables', ['-D', CHAIN, ...rule.ruleArgs]).catch(() => {}); // eslint-disable-line no-await-in-loop
        continue;
      }
      armExpiry({ hostIp: rule.hostIp, port: rule.port, sourceIp: rule.sourceIp, openUntil: rule.openUntil, ruleArgs: rule.ruleArgs }, rule.openUntil - now);
    }
  }

  // Select the knock provider and, for 'builtin', (re)render config + (re)spawn fwknopd. For
  // 'none'/'external' no daemon is run (and any builtin one we started is stopped) -- the iptables
  // gate still applies on every (re)start via sweep. SIGKILL the old daemon first (FLUSH_IPT_AT_EXIT
  // N makes that safe -- no exit-time cleanup of our own chain), then sweep.
  async function ensureDaemon(range, prov = 'builtin') {
    provider = fw.KNOCK_PROVIDERS.includes(prov) ? prov : 'builtin';
    if (daemonProcess) { daemonProcess.kill('SIGKILL'); daemonProcess = null; }
    if (provider !== 'builtin') {
      // No SPA daemon under none/external; still sweep so expired temp rules are cleaned.
      await sweepStaleTempRules().catch(() => {});
      return { provider, running: false };
    }
    const { fwknopdConf, accessConf, keys } = ensureConfigFiles(dir, range, { fs, chainName });
    killStale(fwknopdConf);
    daemonProcess = spawn('fwknopd', ['-f', '-c', fwknopdConf, '-a', accessConf], { stdio: ['ignore', 'pipe', 'pipe'] });
    daemonProcess.on('exit', () => { daemonProcess = null; });
    daemonProcess.stderr?.on('data', (d) => process.stderr.write(`fwknopd: ${d}`));
    // A missing/unspawnable fwknopd binary emits 'error' (ENOENT when the `fwknop` package is not
    // installed on the host). WITHOUT a listener that is an unhandled 'error' event, which crashes
    // the whole privileged helper -- taking the Docker proxy (and so every instance operation) down
    // with it, then a systemd restart loop. Catch it and drop the handle instead: the built-in SPA
    // knock is best-effort (openAdb still gates via iptables + the forge's own auth), and Doctor
    // steers a host with no fwknopd toward knockProvider 'none'. Non-fatal, loud in the journal.
    daemonProcess.on('error', (e) => {
      daemonProcess = null;
      process.stderr.write(`fwknopd could not start (${e.code || e.message}) -- is the 'fwknop' package installed? Set knockProvider to "none" if this host should not run a built-in knock daemon.\n`);
    });
    await sweepStaleTempRules().catch(() => {});
    return { keys, provider, running: !!daemonProcess };
  }

  function stop() { if (daemonProcess) { daemonProcess.kill('SIGKILL'); daemonProcess = null; } }
  function isRunning() { return !!daemonProcess; }

  // --- Doctor detectors (read-only) ---
  async function detectForeign() {
    const fwknopdConf = pathReal.join(dir, 'fwknopd.conf');
    try {
      const { stdout } = await exec('pgrep', ['-af', 'fwknopd']);
      return stdout.split('\n').map((l) => l.trim()).filter(Boolean).filter((l) => !l.includes(fwknopdConf));
    } catch (e) {
      if (e.code === 1) return [];
      throw e;
    }
  }

  async function detectBypassing(containerIp) {
    const { stdout } = await exec('iptables', ['-S', CHAIN]);
    const lines = stdout.split('\n').map((l) => l.trim()).filter((l) => l.startsWith(`-A ${CHAIN}`));
    const bypassing = [];
    for (const line of lines) {
      const tokens = line.split(/\s+/);
      if (isOurDrop(tokens, containerIp)) break; // nothing after our own gate can matter
      if (wouldBypass(tokens, containerIp)) bypassing.push(line);
    }
    return bypassing;
  }

  return {
    ensureDaemon, stop, isRunning, requireKnock, unrequireKnock, openAdb, getState,
    sweepStaleTempRules, detectForeign, detectBypassing, currentProvider: () => provider,
    chainName: () => chainName, _dir: dir,
  };
}

// --- bypass detection helpers (kept here: they are iptables-token heuristics, not rule builders) ---
function tokenValue(tokens, flag) { const i = tokens.indexOf(flag); return i === -1 ? null : tokens[i + 1]; }
function isOurDrop(tokens, containerIp) {
  const d = tokenValue(tokens, '-d');
  return tokens[tokens.length - 1] === 'DROP'
    && (d === containerIp || d === `${containerIp}/32`)
    && tokenValue(tokens, '--dport') === String(fw.CONTAINER_ADB_PORT);
}
function portInDports(port, spec) {
  return spec.split(',').some((part) => {
    if (part.includes(':')) { const [lo, hi] = part.split(':').map(Number); return port >= lo && port <= hi; }
    return Number(part) === port;
  });
}
function wouldBypass(tokens, containerIp) {
  if (tokens[tokens.length - 1] !== 'ACCEPT') return false;
  if (tokenValue(tokens, '-i') === 'lo') return false;
  const state = tokenValue(tokens, '--state') || tokenValue(tokens, '--ctstate');
  if (state && !state.split(',').includes('NEW')) return false;
  const d = tokenValue(tokens, '-d');
  if (d && d !== containerIp && d !== `${containerIp}/32`) return false;
  const proto = tokenValue(tokens, '-p');
  if (proto && proto !== 'tcp') return false;
  const dport = tokenValue(tokens, '--dport');
  if (dport && dport !== String(fw.CONTAINER_ADB_PORT)) return false;
  const dports = tokenValue(tokens, '--dports');
  if (dports && !portInDports(fw.CONTAINER_ADB_PORT, dports)) return false;
  return true;
}

module.exports = { createFwknopRuntime, getOrGenerateKeys, ensureConfigFiles, DEFAULT_DIR, isOurDrop, wouldBypass };
