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

  return { ensureModule, reloadModule, moduleLoaded };
}

module.exports = { createHwsimHost };
