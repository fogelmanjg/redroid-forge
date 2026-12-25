'use strict';

// #71 piece 3 -- host side of the fake-WiFi kernel work. The only place that (re)loads the known
// modules now. Sub-step 3a: module load/reload (allowlisted). 3b will add the hwsim phy netns moves
// here. All I/O injectable so it is testable without touching the real kernel.

const hk = require('../backend/src/lib/hwsimKernel');

function createHwsimHost({ execFile, fs, virtWifiKoPath } = {}) {
  const exec = execFile || require('child_process').execFile;
  const fsmod = fs || require('fs');
  const koPath = virtWifiKoPath != null ? virtWifiKoPath : (process.env.REDROID_FORGE_HELPER_VIRTWIFI_KO || '');

  function execFileAsync(file, args) {
    return new Promise((resolve, reject) => {
      exec(file, args, (err, stdout, stderr) => {
        if (err) { err.stderr = stderr; return reject(err); }
        resolve(String(stdout || ''));
      });
    });
  }

  function moduleLoaded(sysName) {
    try { return fsmod.existsSync(`/sys/module/${sysName}`); } catch { return false; }
  }

  // Load an allowlisted module. mac80211_hwsim -> modprobe with radios; virt_wifi -> insmod the
  // helper's OWN configured .ko (idempotent: a no-op if already loaded).
  async function ensureModule(name, { radios } = {}) {
    hk.assertKmodName(name);
    if (name === 'mac80211_hwsim') {
      const r = hk.assertRadios(radios == null ? 20 : radios);
      await execFileAsync('modprobe', ['mac80211_hwsim', `radios=${r}`]);
      return { loaded: true, name, radios: r };
    }
    // virt_wifi
    if (moduleLoaded('virt_wifi')) return { loaded: true, name, already: true };
    if (!koPath) throw hk.kmodError('virt_wifi requested but the helper has no REDROID_FORGE_HELPER_VIRTWIFI_KO configured');
    try {
      await execFileAsync('insmod', [koPath]);
    } catch (e) {
      if (moduleLoaded('virt_wifi')) return { loaded: true, name, already: true }; // lost a load race
      throw e;
    }
    return { loaded: true, name };
  }

  // Reset mac80211_hwsim (rmmod + modprobe) -- used when 0 phys are free and no other instance holds
  // any. Only this module; virt_wifi is per-netns and never host-reloaded.
  async function reloadModule(name, { radios } = {}) {
    hk.assertKmodName(name);
    if (name !== 'mac80211_hwsim') throw hk.kmodError(`reload is only for mac80211_hwsim, not ${name}`);
    const r = hk.assertRadios(radios == null ? 20 : radios);
    await execFileAsync('rmmod', ['mac80211_hwsim']).catch(() => {}); // tolerate "not loaded"
    await execFileAsync('modprobe', ['mac80211_hwsim', `radios=${r}`]);
    return { reloaded: true, radios: r };
  }

  // --- sub-step 3b: hwsim phy <-> netns moves (the pid:host-dependent part) -----------------

  // A phy is a mac80211_hwsim (fake) radio iff its /sys/class/ieee80211/<phy> resolves under the
  // mac80211_hwsim virtual device. This is the line that keeps the helper off real NICs: it will
  // only ever move a fake radio, so a compromised forge cannot hand itself a real wireless card.
  function isHwsimPhy(phy) {
    try {
      const real = fsmod.realpathSync(`/sys/class/ieee80211/${phy}`);
      return real.includes('mac80211_hwsim');
    } catch { return false; }
  }

  function pidAlive(pid) {
    try { return fsmod.existsSync(`/proc/${pid}`); } catch { return false; }
  }

  // List the host's phy/iface pairs (`iw dev`, host default netns).
  async function listPhys() {
    const out = await execFileAsync('iw', ['dev']);
    return { phys: hk.parsePhyIfacePairs(out) };
  }

  // Move one hwsim phy into the netns of `pid`. Validates: the phy name shape, that it is really a
  // mac80211_hwsim radio, and that the target pid is live.
  async function claimPhy({ phy, pid }) {
    hk.assertPhy(phy);
    hk.assertPid(pid);
    if (!isHwsimPhy(phy)) throw hk.kmodError(`${phy} is not a mac80211_hwsim phy -- refusing to move it`);
    if (!pidAlive(pid)) throw hk.kmodError(`pid ${pid} is not a live process`);
    await execFileAsync('iw', ['phy', phy, 'set', 'netns', String(pid)]);
    return { moved: phy, pid: Number(pid) };
  }

  // Does `pid`'s netns currently hold any wifi phy? `iw dev` is netlink (per-netns), not sysfs, so it
  // lists exactly what is in that netns. An instance only ever receives hwsim (fake) radios via
  // claimPhy, so any phy here means a live fake-WiFi instance -- used by the helper's M-02 guard that
  // refuses a host mac80211_hwsim reload while an owned instance is still using it.
  async function pidHasPhy(pid) {
    hk.assertPid(pid);
    if (!pidAlive(pid)) return false;
    try {
      const out = await execFileAsync('nsenter', ['-t', String(pid), '-n', 'iw', 'dev']);
      return hk.parsePhyIfacePairs(out).length > 0;
    } catch { return false; }
  }

  // Release every hwsim phy currently in `pid`'s netns back to the host default netns (netns 1).
  // Best-effort per phy (a known kernel gap on some hosts; see hwsimWifi.js) -- never throws on a
  // single phy, returns what it managed.
  async function releasePhys({ pid }) {
    hk.assertPid(pid);
    if (!pidAlive(pid)) return { released: [] }; // container already gone -> nothing to do
    let pairs = [];
    try {
      const out = await execFileAsync('nsenter', ['-t', String(pid), '-n', 'iw', 'dev']);
      pairs = hk.parsePhyIfacePairs(out);
    } catch { return { released: [] }; }
    const released = [];
    for (const { phy } of pairs) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await execFileAsync('nsenter', ['-t', String(pid), '-n', 'iw', 'phy', phy, 'set', 'netns', '1']);
        released.push(phy);
      } catch { /* known gap on some kernels -- best effort */ }
    }
    return { released };
  }

  // --- sub-step 3c: the remaining host-net glue for the fake-WiFi path ----------------------

  const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
  function assertIpv4(ip) {
    if (typeof ip !== 'string' || !IPV4_RE.test(ip)) throw hk.kmodError(`invalid IPv4 ${JSON.stringify(ip)}`);
    return ip;
  }

  // A phy left named "wlan0_fake" in the HOST default netns by a previous swap -- put it back to
  // "wlan0" before the next claim reads `iw dev`. Fixed names (no params): the only interface the
  // fake-WiFi path ever renames on the host.
  async function resetStaleWlanIface() {
    await execFileAsync('ip', ['link', 'set', 'wlan0_fake', 'down']).catch(() => {});
    await execFileAsync('ip', ['link', 'set', 'wlan0_fake', 'name', 'wlan0']).catch(() => {});
    return { ok: true };
  }

  // Nudge the host's ARP/neighbour entry for a container's bridge IP (ensureEth0Routing): flush,
  // ping once, report the neighbour state. Host-net, so it moves here. `ip` is validated IPv4.
  async function neighProbe({ ip }) {
    assertIpv4(ip);
    await execFileAsync('ip', ['neigh', 'flush', ip]).catch(() => {});
    await execFileAsync('ping', ['-c', '1', '-W', '1', ip]).catch(() => {});
    let neigh = '';
    try { neigh = await execFileAsync('ip', ['neigh', 'show', ip]); } catch { /* none */ }
    return { neigh };
  }

  return {
    ensureModule, reloadModule, moduleLoaded, listPhys, claimPhy, releasePhys, isHwsimPhy, pidHasPhy,
    resetStaleWlanIface, neighProbe,
  };
}

module.exports = { createHwsimHost };
