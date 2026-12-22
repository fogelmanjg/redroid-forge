'use strict';

// "Test local scrcpy" (1.0.0-beta.5). The browser cannot tell whether a custom URL scheme has a
// handler installed (on purpose, so pages cannot fingerprint what you have), so instead of guessing
// by user agent this PROVES it end to end:
//
//   1. start() hands out a one-time code and makes sure the test port is open: a minimal ADB device
//      (lib/adbTestDevice.js) listening on REDROID_FORGE_LAUNCHER_TEST_PORT, plus a temporary
//      firewall ACCEPT for it (a host whose INPUT policy is DROP would otherwise only let it through
//      on some interfaces -- instance ports are Docker-published and bypass INPUT, this one does not).
//   2. The page opens scrcpy-redroid://test/<host>:<port>/<code>; the local launcher
//      (launcher/linux) runs `adb connect` + `adb shell echo redroid-forge-launcher-test <code> ...`.
//   3. The fake device sees the code, marks it confirmed with the versions the launcher reported,
//      and the page (polling result()) turns the feature on in that browser.
//
// The port is NOT open by default: the listener and the firewall rule exist only while at least one
// code is pending (TTL_MS), and are both removed as soon as none is (confirmed or expired).

const crypto = require('crypto');
const adbTestDevice = require('./adbTestDevice');

const TTL_MS = 60_000;
const MAX_PENDING = 10;
const SHELL_TAG = 'redroid-forge-launcher-test';
const DEFAULT_PORT = 15599;

function testPort(env = process.env) {
  const n = Number(env.REDROID_FORGE_LAUNCHER_TEST_PORT || DEFAULT_PORT);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`REDROID_FORGE_LAUNCHER_TEST_PORT must be a TCP port, got "${env.REDROID_FORGE_LAUNCHER_TEST_PORT}"`);
  return n;
}

// Version strings the launcher reports end up in the UI: keep them short and printable.
function cleanVersion(s) {
  return String(s || '').replace(/[^\w.+-]/g, '').slice(0, 40) || null;
}

// Who may reach the test port through the temporary rule (1.0.0-beta.7): private and CGNAT/Tailscale
// source ranges by default, not the whole internet -- the same networks an instance's ADB is meant
// for. REDROID_FORGE_LAUNCHER_TEST_SOURCES (comma-separated CIDRs) overrides it.
const DEFAULT_SOURCES = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10'];
function testSources(env = process.env) {
  const list = String(env.REDROID_FORGE_LAUNCHER_TEST_SOURCES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const valid = list.filter((c) => /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(c));
  return valid.length ? valid : DEFAULT_SOURCES;
}

const NOTIFIERS = ['notify-send', 'kdialog', 'zenity', 'none'];

// #94: on a bridge forge the test port is Docker-published (routes/settings.js republish + the base
// compose), and a Docker-published port BYPASSES the host INPUT chain -- so the temporary INPUT
// ACCEPT is a no-op there and we skip it (the listener's TTL + the one-time code are the gate). In
// 'direct' (host-net) mode the listener binds the host directly and that ACCEPT is what lets it
// through a DROP policy, so it is still opened. Lazy require avoids a load-time cycle.
function defaultFwNeeded() {
  try { return require('./httpListeners').publishMode() !== 'docker'; } catch (e) { return true; }
}

// #71 piece 4 (mover 1): the INPUT firewall rule runs on the host through the privileged helper, not
// via a local iptables exec. `fw` is that client (injectable for tests).
const forgeHelper = require('./forgeHelper');
const helperFw = {
  open: (port, sources) => forgeHelper.launcherFwOpen(port, sources),
  close: (port, sources) => forgeHelper.launcherFwClose(port, sources),
  sweep: () => forgeHelper.launcherFwSweep(),
};

function createTester({
  port = testPort(), fw = helperFw, createServer = adbTestDevice.createServer, now = () => Date.now(),
  ttlMs = TTL_MS, log = console, sources = testSources(), fwNeeded = defaultFwNeeded,
} = {}) {
  const codes = new Map(); // code -> { state: 'pending'|'ok', createdAt, launcherVersion, scrcpyVersion, adbVersion }
  let server = null;
  let opening = null;
  let fwOpen = false;
  let firewall = 'unknown'; // 'opened' | 'unavailable' (no iptables / no privileges) | 'unknown'
  let sweepTimer = null;

  function onShell(cmd) {
    const parts = cmd.trim().split(/\s+/);
    // "echo redroid-forge-launcher-test <code> <launcherVersion> <scrcpyVersion> <adbVersion> [<notifier>]"
    // (#67, launcher 5: what it shows notices and errors with -- notify-send|kdialog|zenity|none)
    if (parts[0] === 'echo') parts.shift();
    if (parts[0] !== SHELL_TAG) return 'unknown-command\n';
    const entry = codes.get(parts[1]);
    if (!entry || entry.state !== 'pending' || now() - entry.createdAt > ttlMs) return 'unknown-code\n';
    entry.state = 'ok';
    entry.launcherVersion = cleanVersion(parts[2]);
    entry.scrcpyVersion = cleanVersion(parts[3]);
    entry.adbVersion = cleanVersion(parts[4]);
    entry.notifier = NOTIFIERS.includes(parts[5]) ? parts[5] : null; // null: a launcher before 5 does not say
    entry.confirmedAt = now();
    // Close a little later, not right now: adb still has to read the answer and close its stream.
    setTimeout(() => { sweep().catch(() => {}); }, 2000).unref();
    return 'ok\n';
  }

  async function openFirewall() {
    if (!fwNeeded()) { firewall = 'bypass'; return; } // bridge: Docker-publish bypasses INPUT (#94)
    try {
      await fw.open(port, sources);
      fwOpen = true;
      firewall = 'opened';
    } catch (e) {
      // Helper down, or no iptables / not privileged on the host: the listener still works wherever
      // the host firewall already lets the port through. The result tells the page, so a failed test
      // can say so.
      firewall = 'unavailable';
    }
  }

  async function closeFirewall() {
    if (!fwOpen) return;
    fwOpen = false;
    await fw.close(port, sources).catch(() => {});
  }

  async function ensureOpen() {
    if (server) return;
    if (opening) { await opening; return; }
    opening = (async () => {
      const s = createServer({ onShell });
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.listen(port, () => { s.removeListener('error', reject); resolve(); });
      });
      s.on('error', (e) => log.warn(`[scrcpyLauncherTest] test port ${port}: ${e.message}`));
      server = s;
      await openFirewall();
    })();
    try { await opening; } finally { opening = null; }
  }

  async function closeIfIdle() {
    const anyPending = [...codes.values()].some((c) => c.state === 'pending');
    if (anyPending || !server) return;
    const s = server;
    server = null;
    // Firewall first: a connection already established keeps working (RELATED,ESTABLISHED), and
    // close() below only stops NEW connections -- it would wait for adb's open one to time out.
    await closeFirewall();
    s.close();
  }

  // Expires pending codes past their TTL, forgets results nobody asked for in a while, and closes the
  // port when nothing is pending.
  async function sweep() {
    const t = now();
    for (const [code, c] of codes) {
      if (c.state === 'pending' && t - c.createdAt > ttlMs) c.state = 'expired';
      if (c.state !== 'pending' && t - c.createdAt > ttlMs * 5) codes.delete(code);
    }
    await closeIfIdle();
    if (![...codes.values()].some((c) => c.state === 'pending') && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  async function start() {
    const pending = [...codes.values()].filter((c) => c.state === 'pending').length;
    if (pending >= MAX_PENDING) {
      const err = new Error('Too many launcher tests in progress; wait a minute and try again');
      err.httpStatus = 429;
      throw err;
    }
    try {
      await ensureOpen();
    } catch (e) {
      const err = new Error(e.code === 'EADDRINUSE'
        ? `The launcher test port ${port} is in use by something else (another forge testing at the same time?). Set REDROID_FORGE_LAUNCHER_TEST_PORT to a free port.`
        : `Could not open the launcher test port ${port}: ${e.message}`);
      err.httpStatus = 409;
      throw err;
    }
    const code = crypto.randomBytes(16).toString('hex');
    codes.set(code, { state: 'pending', createdAt: now() });
    if (!sweepTimer) {
      sweepTimer = setInterval(() => { sweep().catch(() => {}); }, 1000);
      sweepTimer.unref();
    }
    return { code, port, expiresInMs: ttlMs, firewall };
  }

  function result(code) {
    const c = codes.get(code);
    if (!c) return { state: 'unknown' };
    if (c.state === 'pending' && now() - c.createdAt > ttlMs) c.state = 'expired';
    const { state, launcherVersion = null, scrcpyVersion = null, adbVersion = null, notifier = null } = c;
    return { state, launcherVersion, scrcpyVersion, adbVersion, notifier, firewall };
  }

  // At boot: a rule left behind by a previous process that died mid-test.
  // Any rule with our comment, whatever its source range (a previous version had none, a changed
  // REDROID_FORGE_LAUNCHER_TEST_SOURCES had others): read them back from iptables -S and delete each.
  async function removeLeftoverRule() {
    await fw.sweep().catch(() => {});
  }

  async function stop() {
    for (const c of codes.values()) if (c.state === 'pending') c.state = 'expired';
    await closeIfIdle();
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
  }

  return { start, result, sweep, stop, removeLeftoverRule, isOpen: () => !!server, port };
}

let shared = null;
function getShared() {
  if (!shared) shared = createTester();
  return shared;
}

module.exports = { createTester, getShared, testPort, testSources, SHELL_TAG, TTL_MS, MAX_PENDING, DEFAULT_PORT };
