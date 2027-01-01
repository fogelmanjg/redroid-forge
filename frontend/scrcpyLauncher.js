'use strict';

// "Local scrcpy" (1.0.0-beta.5): open an instance in the real scrcpy on THIS computer from a link,
// through the local launcher (launcher/linux, handler of scrcpy-redroid:// links).
//
// A browser cannot tell whether a URL scheme has a handler installed, so nothing here guesses by
// user agent (except Android/iOS, where scrcpy does not exist). The toolbar button runs a real test
// instead: the backend opens a temporary fake ADB device and hands out a one-time code, this page
// opens scrcpy-redroid://test/<host>:<port>/<code>, the launcher answers through adb, and only when
// the backend sees that answer is the feature turned on -- in THIS browser only (localStorage: it is
// a per-browser fact, "this computer has the launcher"). A failed test shows the install guide.
const ScrcpyLauncher = (() => {
  const STORE_KEY = 'scrcpyLauncher';
  const WAIT_MS = 25000; // includes the time to answer the browser's "open with...?" prompt
  const POLL_MS = 1000;
  const GUIDE = {
    en: 'https://github.com/fogelmanjg/redroid-forge/blob/main/docs/HOWTO.md#open-an-instance-in-scrcpy-on-your-computer',
    es: 'https://github.com/fogelmanjg/redroid-forge/blob/main/docs/HOWTO.es.md#abrir-una-instancia-en-scrcpy-en-tu-computadora',
  };
  const t = (k, p) => I18n.t(k, p);
  const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);

  // The ADB host (app.js adbHost(): Settings > ADB address for clients, or the page's host name). The
  // test uses it too, so it proves exactly the address the 📲 links will use.
  let host = () => location.hostname;
  let saved = load();
  let onChange = () => {};
  let testing = false;

  function load() {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || 'null') || {}; } catch (e) { return {}; }
  }
  function save() {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(saved)); } catch (e) { /* no storage: lasts this page only */ }
  }

  const isTested = () => !!saved.testedAt;
  const isEnabled = () => !isMobile && isTested() && saved.enabled !== false;

  // The link carries host:port, the window title and (#34, launcher v4) the instance's scrcpy profile
  // as a few fixed options -- the launcher validates each one and never takes free arguments.
  const PROFILE_LAUNCHER_VERSION = 4;
  // #67: the launcher this forge ships (launcher/linux/scrcpy-redroid-launcher's LAUNCHER_VERSION; a
  // test checks they match). A link with a profile says which version it needs (`launcher=`), so a
  // launcher older than that says so instead of ignoring options silently.
  const CURRENT_LAUNCHER_VERSION = 5;
  const testedVersion = () => Number(saved.launcherVersion || 0);
  function profileQuery(p) {
    if (!p) return '';
    const q = [];
    if (p.maxSize) q.push(`max-size=${p.maxSize}`);
    if (p.videoCodec) q.push(`video-codec=${p.videoCodec}`);
    if (p.bitRateKbps) q.push(`video-bit-rate=${p.bitRateKbps}K`);
    if (p.maxFps) q.push(`max-fps=${p.maxFps}`);
    if (p.audio === false) q.push('audio=0');
    if (q.length) q.push(`launcher=${PROFILE_LAUNCHER_VERSION}`);
    return q.join('&');
  }
  // A launcher known (from this browser's test) to be too old for the profile gets a link without it:
  // a version 3 launcher would otherwise put the options in the window title.
  function linkFor(inst, profile = inst.scrcpyProfile) {
    const q = profileIgnored(profile) ? '' : profileQuery(profile);
    return `scrcpy-redroid://connect/${host()}:${inst.adbPort}/${encodeURIComponent(inst.name || 'redroid')}${q ? `?${q}` : ''}`;
  }
  // true when this browser's launcher is too old to apply a profile that has something set.
  function profileIgnored(profile) {
    return profileQuery(profile) !== '' && testedVersion() < PROFILE_LAUNCHER_VERSION;
  }
  // The launcher tested in this browser is older than the one this forge ships.
  function outdated() { return isTested() && testedVersion() < CURRENT_LAUNCHER_VERSION; }

  // Gives a scrcpy-redroid:// URL to the OS's handler. A top-level navigation to an external scheme
  // (what "open in the app" pages do) is handed to the system handler and the page stays where it
  // is. 22/11/2026: a programmatic click on a hidden <a> left an empty tab (only a title) behind in
  // Firefox ESR every time scrcpy opened.
  function handOff(url) {
    window.location.href = url;
  }

  // A short note on the page: it cannot know whether scrcpy connected (that happens between this
  // computer and the instance), so it says what is happening and where an error would show up.
  let toastTimer = null;
  function toast(text) {
    let el = document.getElementById('scrcpy-launcher-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'scrcpy-launcher-toast';
      el.className = 'scrcpy-launcher-toast';
      el.setAttribute('role', 'status');
      document.body.appendChild(el);
    }
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 6000);
  }
  let openAccess = async () => true;
  async function open(inst, profile = inst.scrcpyProfile) {
    // An instance that requires a knock answers nobody until it is opened for this computer.
    if ((inst.knockRequiredHosts || []).length) {
      toast(t('scrcpyLauncher.knocking', { name: inst.name }));
      try {
        if (!await openAccess(inst)) { toast(t('scrcpyLauncher.knockAsk', { name: inst.name })); return; }
      } catch (e) {
        toast(t('scrcpyLauncher.knockFailed', { name: inst.name, error: e.message }));
        return;
      }
    }
    handOff(linkFor(inst, profile));
    toast(t(profileIgnored(profile) ? 'scrcpyLauncher.openingOldLauncher' : 'scrcpyLauncher.opening', { name: inst.name }));
  }

  function guideUrl() { return GUIDE[I18n.lang] || GUIDE.en; }

  // --- toolbar button + dialog ---
  let btn; let dialog; let statusEl; let detailEl; let testBtn; let toggleBtn; let installEl;

  function renderButton() {
    if (!btn) return;
    if (isMobile) {
      btn.textContent = t('scrcpyLauncher.button.untested');
      btn.disabled = true;
      btn.title = t('scrcpyLauncher.mobileHint');
      return;
    }
    btn.disabled = false;
    btn.title = t('scrcpyLauncher.buttonHint');
    if (!isTested()) btn.textContent = t('scrcpyLauncher.button.untested');
    else btn.textContent = t(isEnabled() ? 'scrcpyLauncher.button.on' : 'scrcpyLauncher.button.off');
  }

  function renderDialog() {
    if (!dialog) return;
    if (testing) return; // the test writes its own progress
    if (isTested()) {
      statusEl.textContent = t(isEnabled() ? 'scrcpyLauncher.status.on' : 'scrcpyLauncher.status.off');
      detailEl.textContent = t('scrcpyLauncher.status.tested', {
        when: new Date(saved.testedAt).toLocaleString(), scrcpy: saved.scrcpyVersion || '?', launcher: saved.launcherVersion || '?',
      });
      if (saved.notifier === 'none') detailEl.textContent += ` ${t('scrcpyLauncher.status.noNotifier')}`;
      if (outdated()) {
        detailEl.textContent += ` ${t('scrcpyLauncher.status.outdated', { tested: saved.launcherVersion || '?', current: CURRENT_LAUNCHER_VERSION })}`;
      }
    } else {
      statusEl.textContent = t('scrcpyLauncher.status.untested');
      detailEl.textContent = t('scrcpyLauncher.status.untestedDetail');
    }
    toggleBtn.hidden = !isTested();
    toggleBtn.textContent = t(isEnabled() ? 'scrcpyLauncher.turnOff' : 'scrcpyLauncher.turnOn');
    testBtn.textContent = t(isTested() ? 'scrcpyLauncher.retest' : 'scrcpyLauncher.test');
    testBtn.disabled = false;
    installEl.hidden = isTested() && isEnabled() && !outdated();
  }

  function showInstall(show) {
    installEl.hidden = !show;
    const base = `${location.origin}/launcher/linux`;
    installEl.querySelector('code').textContent = [
      'mkdir -p ~/redroid-forge-launcher && cd ~/redroid-forge-launcher',
      `curl -fsSLO ${base}/scrcpy-redroid-launcher -O ${base}/install.sh -O ${base}/config.example`,
      'bash install.sh',
    ].join('\n');
    installEl.querySelector('a').href = guideUrl();
  }

  async function runTest() {
    if (testing) return;
    testing = true;
    testBtn.disabled = true;
    toggleBtn.hidden = true;
    showInstall(false);
    detailEl.textContent = '';
    let started;
    try {
      started = await api('/scrcpy-launcher/test', { method: 'POST' });
    } catch (e) {
      testing = false;
      statusEl.textContent = t('scrcpyLauncher.result.serverError', { error: e.message });
      testBtn.disabled = false;
      return;
    }
    statusEl.textContent = t('scrcpyLauncher.result.waiting');
    detailEl.textContent = t('scrcpyLauncher.result.waitingDetail');
    // A link click, not location.assign: if no handler exists most browsers just do nothing (or show
    // their own "no application" notice) instead of navigating away from the page.
    handOff(`scrcpy-redroid://test/${host()}:${started.port}/${started.code}`);

    const deadline = Date.now() + Math.min(WAIT_MS, started.expiresInMs || WAIT_MS);
    let r = { state: 'pending' };
    while (Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, POLL_MS));
      try { r = await api(`/scrcpy-launcher/test/${started.code}`); } catch (e) { /* keep waiting */ }
      if (r.state !== 'pending') break;
      const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      statusEl.textContent = t('scrcpyLauncher.result.waitingLeft', { s: left });
    }
    testing = false;

    if (r.state === 'ok') {
      saved = {
        enabled: true, testedAt: Date.now(), launcherVersion: r.launcherVersion, scrcpyVersion: r.scrcpyVersion, adbVersion: r.adbVersion,
        notifier: r.notifier || null,
      };
      save();
      renderDialog();
      if (!r.scrcpyVersion || r.scrcpyVersion === 'none') {
        statusEl.textContent = t('scrcpyLauncher.result.noScrcpy');
        showInstall(true);
      } else {
        statusEl.textContent = t('scrcpyLauncher.result.ok', { scrcpy: r.scrcpyVersion });
      }
    } else {
      // Not confirmed: the feature stays off in this browser whatever it was before.
      saved = { ...saved, enabled: false };
      if (!isTested()) saved = {};
      save();
      renderDialog();
      statusEl.textContent = t('scrcpyLauncher.result.failed');
      detailEl.textContent = t(r.firewall === 'unavailable' ? 'scrcpyLauncher.result.failedDetailNoFw' : 'scrcpyLauncher.result.failedDetail', { port: started.port });
      showInstall(true);
    }
    renderButton();
    onChange();
  }

  function toggle() {
    if (!isTested()) return;
    saved.enabled = !isEnabled();
    save();
    renderButton();
    renderDialog();
    onChange();
  }

  function init({ button, dialogEl, changed, adbHost, openAccess: opener }) {
    if (adbHost) host = adbHost;
    if (opener) openAccess = opener;
    btn = button;
    dialog = dialogEl;
    onChange = changed || onChange;
    statusEl = dialog.querySelector('#scrcpy-launcher-status');
    detailEl = dialog.querySelector('#scrcpy-launcher-detail');
    testBtn = dialog.querySelector('#btn-scrcpy-launcher-test');
    toggleBtn = dialog.querySelector('#btn-scrcpy-launcher-toggle');
    installEl = dialog.querySelector('#scrcpy-launcher-install');
    btn.addEventListener('click', () => {
      if (isMobile) return;
      renderDialog();
      showInstall(!isTested() || outdated());
      dialog.showModal();
    });
    testBtn.addEventListener('click', runTest);
    toggleBtn.addEventListener('click', toggle);
    dialog.querySelector('#btn-scrcpy-launcher-close').addEventListener('click', () => dialog.close());
    document.addEventListener('langchange', () => { renderButton(); renderDialog(); });
    renderButton();
  }

  return { init, isEnabled, linkFor, open, profileIgnored, outdated, CURRENT_LAUNCHER_VERSION };
})();
