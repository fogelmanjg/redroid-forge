const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const runtime = require('./dockerRuntime');
const store = require('./store');
const { isContainerGone } = require('./androidExec');

// This is deliberately NOT `promisify(execFile)` (as before, neither resolved
// once at import time nor per call): `child_process.execFile` carries its own
// `util.promisify.custom` symbol, which survives `t.mock.method` -- so
// `promisify(cp.execFile)` in a mocked test still ends up calling Node's real
// implementation inside, ignoring the mock (confirmed by hand). Wrapping
// `cp.execFile`'s callback by hand avoids that shortcut and lets the tests really
// mock `child_process.execFile`.
function execFileAsync(file, args) {
  return new Promise((resolve, reject) => {
    cp.execFile(file, args, (err, stdout, stderr) => {
      if (err) return reject(err);
      resolve({ stdout, stderr });
    });
  });
}

// 2 radios/instance. Shared host-wide with jg-dashboard's OWN hwsim pool (same kernel
// module, same host) -- keep this value in sync with HWSIM_RADIO_COUNT in
// jg-dashboard/api/src/remote/redroid/redroid.service.ts, or whichever project's own
// "0 free -> reload" self-heal runs next silently resets the other back down.
const HWSIM_RADIO_COUNT = process.env.HWSIM_RADIO_COUNT || '20'; // 10 simultaneous needs-hwsim-wifi instances

function log(msg) { console.log(`[hwsimWifi] ${msg}`); }
function warn(msg) { console.warn(`[hwsimWifi] ${msg}`); }

// Stage 4 (integrate): fake WiFi HAL overlay for the hwsim-backed path (patched
// com.android.wifi.apex + com.android.tethering.apex + framework-res.apk, built
// 24/10/2026 against android-15.0.0_r36, redroid-wifi-patches/Wifi.patch --
// the SAME patch that backs jg-dashboard/pvz2-tv's own custom images, just
// applied here as an overlay on the plain official image instead of baked into
// a whole custom AOSP build). Found missing the hard way (24/10/2026, first
// aurora-host-test attempt on android-15-official): claiming hwsim phys and
// running `svc wifi enable`/`cmd wifi connect-network` (what this module already
// did) only wires the KERNEL side -- without this, the plain official image has
// no supplicant/HAL at all behind wlan0 (logcat: "WifiHal is null", "Vendor Hal
// not supported"), so the connect attempt times out. Same reasoning as
// virtWifi.js's own OVERLAY_DIR/integrate() for the virt_wifi-backed module --
// our own AOSP build, Apache-2.0, not a third party's.
const OVERLAY_DIR = process.env.REDROID_FORGE_HWSIM_OVERLAY_DIR
  || path.join(__dirname, '..', '..', 'data', 'hwsim-wifi-overlay');

async function integrate(containerId) {
  const dir = OVERLAY_DIR;
  if (!fs.existsSync(path.join(dir, 'system'))) {
    throw new Error(
      `wifi-interno: no HAL overlay at ${dir} (expected <dir>/system/apex/{com.android.wifi.apex,`
      + 'com.android.tethering.apex} + <dir>/system/framework/framework-res.apk + <dir>/jg_netfix.sh, '
      + 'built from an AOSP tree with redroid-wifi-patches/Wifi.patch + Connectivity.patch + '
      + 'frameworks-base.patch applied) -- set REDROID_FORGE_HWSIM_OVERLAY_DIR or place it at the default path',
    );
  }
  for (const unit of ['apex', 'framework']) {
    // eslint-disable-next-line no-await-in-loop
    await execFileAsync('docker', ['cp', `${path.join(dir, 'system', unit)}/.`, `${containerId}:/system/${unit}/`]);
  }
  // jg_netfix.sh (device/redroid/jg_netfix.sh in the AOSP tree, ported here as a
  // standalone file since we are not building a whole custom device image): the
  // native root daemon the HAL patch depends on for the actual interface-swap +
  // static-IP self-heal (see the file's own header for why it is not done via
  // `su -c` from system_server). Normally started by init.rc on a real device
  // build; there is no init.rc here (plain official image, not our own device
  // tree), so ensureRuntimeReady (stage 6, below) launches it by hand instead,
  // same adaptation already applied to its init.redroid.rc `service` stanza.
  await execFileAsync('docker', ['cp', path.join(dir, 'jg_netfix.sh'), `${containerId}:/system/bin/jg_netfix.sh`]);
  await runtime.exec(containerId, ['chmod', '755', '/system/bin/jg_netfix.sh']).catch(() => {});
  log(`HAL overlay (wifi apex + tethering apex + framework-res.apk + jg_netfix.sh) injected into ${containerId}`);
}

// jg_netfix.sh must run as root natively, never through Magisk's `su -c` from
// system_server (see the script's own header -- that reproducibly broke gralloc
// HAL resolution on the images where it was first found). `docker exec` already
// runs as root, so no su wrapper is needed or wanted here, unlike
// execMaybeSu/ensureWifiConnected below.
// `ps -A`'s NAME column is truncated to the executable ("sh"), never the
// full command -- confirmed by hand 24/10/2026, it silently never matches
// and the `||` branch always runs, launching a new daemon on every call
// (found running 3 duplicates after 3 manual tests). `-ef`'s CMD column has
// the full command line.
//
// `setsid`, not plain `nohup ... &`: confirmed by hand 24/10/2026 that a
// background job started through dockerode's exec (runtime.exec, unlike a
// bare `docker exec` CLI call) does not reliably survive past the exec call
// returning -- `setsid` gives the daemon its own session, detached from
// whatever process group dockerode's exec itself runs under, which does.
const NETFIX_SCRIPT = 'ps -ef 2>/dev/null | grep -v grep | grep -q jg_netfix.sh'
  + ' || (setsid sh /system/bin/jg_netfix.sh </dev/null >/dev/null 2>&1 &)';

// Same race already documented/retried in virtWifi.js's ensureVirtWifiIface
// (calling `ip` right after start() can race Android's own mount sequence):
// found by hand 24/10/2026 that scheduleRuntimeFixups calls this with no
// delay at all, unlike the other hwsim fixups below (which all wait 20s) --
// `exec /system/bin/sh: no such file or directory` right after a restart.
const NETFIX_MAX_ATTEMPTS = 8;
const NETFIX_RETRY_DELAY_MS = 2000;

async function ensureNetfixDaemon(containerId) {
  for (let attempt = 1; attempt <= NETFIX_MAX_ATTEMPTS; attempt++) {
    try {
      await runtime.exec(containerId, ['sh', '-c', NETFIX_SCRIPT]);
      return;
    } catch (e) {
      if (isContainerGone(e)) return; // beta.8: stopped meanwhile -- nothing left to fix
      if (attempt === NETFIX_MAX_ATTEMPTS) {
        warn(`could not ensure jg_netfix.sh is running in ${containerId} after ${attempt} attempts: ${e.message || e}`);
        return;
      }
      await new Promise((r) => setTimeout(r, NETFIX_RETRY_DELAY_MS));
    }
  }
}

async function ensureRuntimeReady(containerId) {
  await ensureNetfixDaemon(containerId);
}

// Some images (jg-dashboard's own custom builds, Magisk-rooted) have `su`;
// the plain official image this module also targets does not (confirmed by
// hand 24/10/2026 on aurora-host-test: "su: executable file not found in
// $PATH"). `docker exec` already runs as root for either kind of image, so
// `su` was never required for privilege -- only harmless when present. Try it
// first (cheapest no-op change for images that do have it) and fall back to
// running the command directly the moment it is confirmed missing.
let suConfirmedMissing = false;
async function execMaybeSu(containerId, script) {
  if (!suConfirmedMissing) {
    try {
      return await runtime.exec(containerId, ['su', '0', 'sh', '-c', script]);
    } catch (e) {
      if (!/executable file not found|no such file or directory/i.test(e.message || String(e))) throw e;
      suConfirmedMissing = true;
    }
  }
  return runtime.exec(containerId, ['sh', '-c', script]);
}

// Ports fake-wifi-networking.service.ts from plenum-redroid. It runs as root
// inside the privileged --pid=host --network=host container, so the commands act
// directly on the host without needing sudo.

function parsePhyIfacePairs(iwDevOutput) {
  const pairs = [];
  let currentPhy = null;
  for (const line of iwDevOutput.split('\n')) {
    const phyMatch = line.match(/^phy#(\d+)/);
    if (phyMatch) { currentPhy = `phy${phyMatch[1]}`; continue; }
    const ifaceMatch = line.match(/^\s*Interface (\S+)/);
    if (ifaceMatch && currentPhy) {
      pairs.push({ phy: currentPhy, iface: ifaceMatch[1] });
      currentPhy = null;
    }
  }
  return pairs;
}

// Serialization queue for claiming hwsim phy/iface pairs (a known bug, see
// docs/ROADMAP.md Phase 3 step 4): without this, two instances that start/restart
// at almost the same time may call ensureHwsimWifi in parallel, both read 'iw dev'
// before either has claimed anything, see the same "free" pairs, and both try to
// move them -- one of the two ends up without wifi radios that boot. By chaining
// every attempt to this single module-level promise (the same pattern as a queue
// with a mutex: attempt N+1 does not even start reading 'iw dev' until attempt N
// has fully resolved, success or failure) it is guaranteed that there are never two
// 'iw dev' reads in flight at the same time.
let hwsimClaimTail = Promise.resolve();

// Ceiling for every attempt in the queue: without this, a single hung host command
// inside the critical section (e.g. an `iw phy ... set netns` that never returns
// because of a stuck netlink call) leaves `hwsimClaimTail` never advancing, and ANY
// future instance that needs fake wifi on this host waits forever -- a single hung
// command went from "that instance is out of luck this boot" to "the whole host
// can no longer start fake wifi until the backend is restarted" (a real
// code-review finding, PR #3). The abandoned attempt may keep running in the
// background (there is no generic way to kill what `fn` launched inside, which
// includes both execFileAsync and runtime.exec via dockerode) -- an accepted
// residual risk: a late claim running in parallel with the next one, far more
// bounded than the total deadlock it replaces.
const HWSIM_CLAIM_TIMEOUT_MS = Number(process.env.HWSIM_CLAIM_TIMEOUT_MS) || 30000;

function runHwsimClaim(fn) {
  const attempt = hwsimClaimTail.then(() => new Promise((resolve, reject) => {
    let settled = false;
    // If fn() wins the race (the normal case, almost always) the timer has to be
    // cancelled -- without this a 30 s setTimeout stays alive for every successful
    // claim, holding the event loop and, if nobody else references it, ending up in
    // a reject() without a handler later (an unhandled rejection).
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error(`runHwsimClaim: attempt hung for more than ${HWSIM_CLAIM_TIMEOUT_MS}ms, abandoned so as not to jam the queue`));
    }, HWSIM_CLAIM_TIMEOUT_MS);
    fn().then(
      (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value); },
      (err) => { if (settled) return; settled = true; clearTimeout(timer); reject(err); },
    );
  }));
  // The tail keeps advancing even if this attempt failed or was abandoned by a
  // timeout -- a rejected claim must never jam those behind it in the queue.
  // `attempt` (what is returned to the caller) does keep the real result/error.
  hwsimClaimTail = attempt.then(() => {}, () => {});
  return attempt;
}

// Only for tests: the queue is a module-level singleton, so without this a test
// could start with the tail still "dirty" from a previous test (for example one
// that left a mock half-resolved).
function _resetHwsimClaimTailForTests() {
  hwsimClaimTail = Promise.resolve();
}

// Instances that effectively have hwsim phys assigned at this moment -- "the
// container is running" is not enough (see below). It is added when
// claimAndAssignHwsimPair() moves at least one phy into that instance's netns; an
// old entry for a container that already died is discarded on its own the next
// time it is queried (containerId is never reused between instances, so there is
// no risk of a false positive in the meantime).
const instancesHoldingHwsim = new Set();

// To decide whether it is safe to reload mac80211_hwsim when 'iw dev' shows no
// free phy: if they are really all in use by another instance that keeps running,
// reloading the module would steal them (see the nuance ported from
// jg-dashboard/redroid.service.ts). It is only reloaded if NO other instance with
// fake wifi is using hwsim right now.
//
// NOTE: "using hwsim" is instancesHoldingHwsim, not "the container is running"
// (info.State.Running) -- two instances A and B may start almost together, both
// with their container already "Running" in Docker before either has claimed
// anything (the claim is serialized by runHwsimClaim). If A checks this while B's
// claim is STILL queued behind A's, counting B as "running" was enough for A to
// wrongly conclude "someone else is using hwsim" and skip a reload that could
// have freed radios for both (a real code-review finding, PR #3).
async function anyOtherInstanceUsingHwsim(excludeContainerId) {
  const others = store.readAll().filter((i) => (i.requiredModuleIds || []).includes('wifi-interno') && i.containerId && i.containerId !== excludeContainerId);
  for (const other of others) {
    if (!instancesHoldingHwsim.has(other.containerId)) continue;
    try {
      const info = await runtime.inspect(other.containerId);
      if (info.State.Running) return true;
      instancesHoldingHwsim.delete(other.containerId); // it died, it has nothing assigned anymore
    } catch {
      instancesHoldingHwsim.delete(other.containerId); // the container no longer exists
    }
  }
  return false;
}

// Critical section of ensureHwsimWifi, always run through runHwsimClaim: it picks a
// free phy/iface pair and moves it into the instance's netns, including renaming
// the interfaces once inside that netns. It never runs overlapped with another claim.
async function claimAndAssignHwsimPair(instanceId, containerId, pid) {
  // A phy from a previous swap may still carry the name "wlan0_fake".
  await execFileAsync('ip', ['link', 'set', 'wlan0_fake', 'down']).catch(() => {});
  await execFileAsync('ip', ['link', 'set', 'wlan0_fake', 'name', 'wlan0']).catch(() => {});

  let freePairs = [];
  try {
    const { stdout } = await execFileAsync('iw', ['dev']);
    freePairs = parsePhyIfacePairs(stdout);
  } catch (e) {
    warn(`'iw dev' failed for ${instanceId}: ${e}`);
    return;
  }

  // Seen in practice: sometimes a phy does not return to the host's default netns
  // when the container that held it dies -- it simply disappears (root cause never
  // confirmed). If NONE is free, reloading the module only makes sense if no other
  // instance with fake wifi is running right now -- if one is, reloading would steal
  // the radios it already has assigned.
  if (freePairs.length === 0) {
    if (await anyOtherInstanceUsingHwsim(containerId)) {
      warn(`0 free phys for ${instanceId} but another instance is using hwsim -- the module is not reloaded`);
    } else {
      warn(`0 free phys for ${instanceId} and no other instance using hwsim -- reloading mac80211_hwsim`);
      try {
        await execFileAsync('rmmod', ['mac80211_hwsim']);
        await execFileAsync('modprobe', ['mac80211_hwsim', `radios=${HWSIM_RADIO_COUNT}`]);
        const { stdout } = await execFileAsync('iw', ['dev']);
        freePairs = parsePhyIfacePairs(stdout);
      } catch (e) {
        warn(`reloading mac80211_hwsim failed for ${instanceId}: ${e}`);
      }
    }
  }

  if (freePairs.length < 2) {
    warn(`only ${freePairs.length} free phy(s) for ${instanceId} (it needs 2) — wifi will not work this boot`);
    return;
  }

  const [a, b] = freePairs;
  const targetNames = ['wlan0', 'wlan1'];
  const renamedOk = [];
  for (const [i, pair] of [a, b].entries()) {
    try {
      await execFileAsync('iw', ['phy', pair.phy, 'set', 'netns', pid]);
      // From here on the phy is already physically in this instance's netns
      // (regardless of whether the interface rename below goes well) -- it is
      // marked right away, not only if renamedOk ends up true, because
      // instancesHoldingHwsim exists for "do not steal this phy from this
      // instance", not for "the rename went perfectly for it".
      instancesHoldingHwsim.add(containerId);
      if (pair.iface !== targetNames[i]) {
        let ok = false;
        for (let attempt = 0; attempt < 5 && !ok; attempt++) {
          await runtime.exec(containerId, ['ip', 'link', 'set', pair.iface, 'down']).catch(() => {});
          await runtime.exec(containerId, ['ip', 'link', 'set', pair.iface, 'name', targetNames[i]]).catch(() => {});
          try {
            await runtime.exec(containerId, ['ip', 'link', 'show', targetNames[i]]);
            ok = true;
          } catch {
            await new Promise((r) => setTimeout(r, 500));
          }
        }
        renamedOk.push(ok);
        if (!ok) warn(`could not rename ${pair.iface}->${targetNames[i]} for ${instanceId}`);
      } else {
        renamedOk.push(true);
      }
    } catch (e) {
      warn(`could not move ${pair.phy} into ${instanceId}'s netns: ${e}`);
      renamedOk.push(false);
    }
  }

  if (renamedOk.every(Boolean)) {
    log(`${a.phy} (${a.iface}->wlan0), ${b.phy} (${b.iface}->wlan1) moved into ${instanceId}'s netns (pid ${pid})`);
  } else {
    warn(`incomplete setup for ${instanceId} (pid ${pid})`);
  }
}

// Attempts to release this instance's claimed phys back to the host's default netns BEFORE Docker
// tears the container's netns down (stop/restart/remove/recreate) -- jg-dashboard's documented fix
// for "phys do not return on their own" (docs/ROADMAP.md Phase 3 step 5, confirmed for real there
// 22/10/2026: a phy still inside a netns when the netns itself is torn down was observed to be
// FREED by the kernel instead of migrated back, on that host/kernel).
//
// **Ported here 23/10/2026, but the move itself (`iw phy <phy> set netns <target>`, nsentered into
// the instance's netns so the phy is actually visible to the caller) reproducibly fails with
// "No such file or directory (-2)" on this host (confirmed: same failure with the plain
// non-nsentered form, with a valid non-"1" target pid, and with `iw dev` succeeding in the exact
// same nsenter call right before it -- root cause not found; likely some nl80211 netns-ownership
// check on the SET_WIPHY_NETNS path that the claim direction never exercises).** Despite that,
// phys were empirically observed to correctly return to the host's default netns after both a
// plain stop() and a display-triggered recreate on THIS host (`iw dev` count back to the full
// pool both times) -- i.e. whatever bug jg-dashboard hit may not reproduce on this kernel, or only
// under conditions not exercised by these two tests. Kept anyway as a cheap, harmless best-effort
// attempt (every failure is only logged, never thrown) for whichever host this does matter on --
// NOT yet a trusted safety net. If phys do go missing on some host, `claimAndAssignHwsimPair`'s
// own "0 free phys -> reload mac80211_hwsim" fallback is the actual safety net today.
async function releaseHwsimPhys(instanceId, containerId) {
  let pid;
  try {
    pid = await runtime.getPid(containerId);
  } catch (e) {
    log(`releaseHwsimPhys: could not get the PID of ${instanceId} (container likely already gone): ${e}`);
    return;
  }
  let pairs = [];
  try {
    const { stdout } = await execFileAsync('nsenter', ['-t', String(pid), '-n', 'iw', 'dev']);
    pairs = parsePhyIfacePairs(stdout);
  } catch (e) {
    log(`releaseHwsimPhys: 'nsenter -n iw dev' failed for ${instanceId}: ${e}`);
    return;
  }
  for (const { phy } of pairs) {
    try {
      await execFileAsync('nsenter', ['-t', String(pid), '-n', 'iw', 'phy', phy, 'set', 'netns', '1']);
      log(`${phy} released from ${instanceId}'s netns back to the host`);
    } catch (e) {
      // Downgraded to log() (not warn()): this is currently EXPECTED to fail on this host/kernel
      // (see the function comment) -- warn() would cry wolf on every single stop of a wifi-interno
      // instance, drowning out real warnings.
      log(`releaseHwsimPhys: could not release ${phy} for ${instanceId} (known gap, see comment): ${e.message || e}`);
    }
  }
  instancesHoldingHwsim.delete(containerId);
}

// Runs on every start (Docker recreates the netns each time).
async function ensureHwsimWifi(instanceId, containerId) {
  try {
    await execFileAsync('modprobe', ['mac80211_hwsim', `radios=${HWSIM_RADIO_COUNT}`]);
  } catch (e) {
    warn(`modprobe failed for ${instanceId}: ${e}`);
  }

  let pid;
  try {
    pid = await runtime.getPid(containerId);
  } catch (e) {
    warn(`could not get the PID of ${instanceId}: ${e}`);
    return;
  }

  await runHwsimClaim(() => claimAndAssignHwsimPair(instanceId, containerId, pid));
}

function scheduleHwsimWifiFix(instanceId, containerId) {
  ensureHwsimWifi(instanceId, containerId).catch((e) => warn(`scheduleHwsimWifiFix failed for ${instanceId}: ${e}`));
}

// The fake wifi HAL only fires when something asks Android to connect.
// `su 0 sh -c '...'`, not `su -c '...'`: toybox's su (the official redroid image) parses
// its first argument as a WHO (uid/user), not a getopt flag -- see deviceProfile.js.
//
// "Fake wifi never connects on the first boot, a restart fixes it" (root cause found 22/11/2026,
// 1.0.0-beta.7): on connect the HAL patch builds a STATIC IP config from /data/local/tmp/.jg-netinfo,
// which jg_netfix.sh only writes AFTER the eth0<->wlan0 swap -- and the swap waits for that very
// connect's trigger. On a container's first boot the file does not exist yet, so Android falls back
// to DHCP (there is no DHCP server on this fake network), gives up after ~18 s and disconnects. A
// restart "fixed" it only because the file, in /data, survives into the next boot. Fixes here:
//  - NETINFO_SCRIPT writes the file from eth0's current address BEFORE every connect attempt (eth0
//    has its address from the start; after the swap eth0 no longer exists and jg_netfix.sh keeps the
//    file up to date). Also corrects a stale file whose address a recreate changed.
//  - "connected" must still hold CONFIRM_MS later -- past that ~18 s DHCP give-up -- before this
//    counts as done (it used to return on the first "connected" it saw, seconds before the drop).
//  - the attempts start once Android reports boot completed (a slow first boot used to burn them).
const NETINFO_SCRIPT = "IP=$(ip -4 addr show dev eth0 2>/dev/null | awk '/inet /{print $2; exit}'); "
  + "GW=$(ip route show dev eth0 2>/dev/null | awk '/^default/{print $3; exit}'); "
  + 'F=/data/local/tmp/.jg-netinfo; '
  + '[ -n "$IP" ] && echo "$IP ${GW:-172.17.0.1}" > "$F.tmp" && chmod 644 "$F.tmp" && mv "$F.tmp" "$F"; true';
const WIFI_TIMING = { bootWaitMs: 5 * 60 * 1000, pollMs: 5000, enableWaitMs: 3000, afterConnectMs: 5000, confirmMs: 25000 };

async function wifiStatus(containerId) {
  try { return await execMaybeSu(containerId, 'cmd wifi status'); } catch (e) { return ''; }
}
const isConnected = (status) => /Wifi is connected/.test(status);

// -> false if the container stopped meanwhile, true otherwise (also when the wait runs out).
async function waitForBoot(instanceId, containerId, { bootWaitMs, pollMs }) {
  const deadline = Date.now() + bootWaitMs;
  for (;;) {
    let booted = '';
    // Through execMaybeSu like every other Android command here: a bare runtime.exec(['getprop'])
    // has no /system/bin in its PATH and always failed (found live 22/11/2026, burning the whole wait).
    // runtime.exec hands back Docker's multiplexed stream, 8-byte frame headers included
    // ("\u0001\u0000...\u0002" before the "1"): strip control characters before comparing.
    try {
      booted = String(await execMaybeSu(containerId, 'getprop sys.boot_completed')).replace(/[\x00-\x08\x0e-\x1f]/g, '').trim();
    } catch (e) {
      if (isContainerGone(e)) { log(`${instanceId} stopped before finishing boot; network left alone`); return false; }
      /* not up yet */
    }
    if (booted === '1') return true;
    if (Date.now() > deadline) { warn(`${instanceId} did not finish booting in time; going on anyway`); return true; }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

async function ensureWifiConnected(instanceId, containerId, timing = WIFI_TIMING) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (!await waitForBoot(instanceId, containerId, timing)) return;

  const MAX_ATTEMPTS = 6;
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    if (isConnected(await wifiStatus(containerId))) {
      await sleep(timing.confirmMs);
      if (isConnected(await wifiStatus(containerId))) {
        log(`wifi connected and stable for ${instanceId} (attempt ${i + 1})`);
        return;
      }
      warn(`wifi dropped for ${instanceId} after connecting; retrying`);
    }
    try {
      await execMaybeSu(containerId, NETINFO_SCRIPT);
      await execMaybeSu(containerId, 'svc wifi enable');
      await sleep(timing.enableWaitMs);
      await execMaybeSu(containerId, 'cmd wifi connect-network jg-wifi open');
    } catch (e) {
      if (isContainerGone(e)) { log(`${instanceId} stopped; wifi left alone`); return; }
      warn(`attempt ${i + 1} failed for ${instanceId}: ${e}`);
    }
    await sleep(timing.afterConnectMs);
  }
  warn(`attempts exhausted for ${instanceId} — it may need a manual reconnection`);
}

function scheduleWifiConnectedFix(instanceId, containerId) {
  setTimeout(() => {
    ensureWifiConnected(instanceId, containerId).catch((e) => warn(`scheduleWifiConnectedFix failed for ${instanceId}: ${e}`));
  }, 20000);
}

// The fake-wifi images hide eth0 from ConnectivityService, so netd never adds an
// ip rule "lookup main" for that interface — without it, eth0 stays behind the
// catch-all "unreachable" rule until the wifi swap happens, and ADB becomes
// unreliable.
async function ensureEth0Routing(instanceId, containerId) {
  const script = "ip rule show | grep -q 'lookup main' || ip rule add priority 25000 lookup main";
  const MAX_ATTEMPTS = 8;
  const RETRY_DELAY_MS = 2000;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await execMaybeSu(containerId, script);
    } catch (e) {
      if (isContainerGone(e)) return; // beta.8: stopped meanwhile
      warn(`ip rule add failed for ${instanceId} (attempt ${attempt}): ${e}`);
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      continue;
    }

    const ip = await runtime.getBridgeIp(containerId).catch(() => undefined);
    if (!ip) { await new Promise((r) => setTimeout(r, RETRY_DELAY_MS)); continue; }

    try {
      await execFileAsync('ip', ['neigh', 'flush', ip]);
      await execFileAsync('ping', ['-c', '1', '-W', '1', ip]).catch(() => {});
    } catch (e) {
      warn(`neigh flush failed for ${instanceId}: ${e}`);
    }

    try {
      const { stdout } = await execFileAsync('ip', ['neigh', 'show', ip]);
      if (/\b(REACHABLE|STALE|DELAY|PROBE)\b/.test(stdout)) {
        log(`neighbor resolved for ${instanceId} on attempt ${attempt}`);
        return;
      }
    } catch (e) {
      warn(`neigh show failed for ${instanceId}: ${e}`);
    }

    await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
  }
  warn(`neighbor still unresolved for ${instanceId} after ${MAX_ATTEMPTS} attempts`);
}

// As soon as Android has booted: netd puts the "unreachable" rule in during the boot, and until this
// runs nothing outside the instance can reach it.
const ROUTING_TIMING = { bootWaitMs: 5 * 60 * 1000, pollMs: 1000 };
async function fixEth0RoutingAfterBoot(instanceId, containerId, timing = ROUTING_TIMING) {
  if (await waitForBoot(instanceId, containerId, timing)) await ensureEth0Routing(instanceId, containerId);
}

function scheduleEth0RoutingFix(instanceId, containerId) {
  fixEth0RoutingAfterBoot(instanceId, containerId)
    .catch((e) => warn(`scheduleEth0RoutingFix failed for ${instanceId}: ${e}`));
}

module.exports = {
  ensureHwsimWifi, scheduleHwsimWifiFix,
  ensureWifiConnected, scheduleWifiConnectedFix, NETINFO_SCRIPT,
  ensureEth0Routing, fixEth0RoutingAfterBoot, scheduleEth0RoutingFix,
  releaseHwsimPhys,
  integrate, ensureRuntimeReady,
  _resetHwsimClaimTailForTests,
};
