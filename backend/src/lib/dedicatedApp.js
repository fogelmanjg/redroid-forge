'use strict';

// #50: an instance dedicated to one app (a game). What an ad or a visit to the Play Store opens -- the
// Play Store, the Google app, a browser, WebView -- stays cached after it, taking memory the game needs.
// Most of those are system apps, so "may not run in the background" does not reach them. Instead, while
// the dedicated app is on screen, every tick closes the apps left in the cache with `am kill`, which only
// stops a process Android itself considers safe to kill (cached, not in use). The dedicated app itself,
// its own helper processes and anything in use are never touched. Turning the mode on also lowers the
// cached-apps limit to 4, so Android trims what is left between ticks on its own.

const store = require('./store');
const appMemory = require('./appMemory');
const { execAndroidWithRetry } = require('./androidExec');

const TICK_MS = 60 * 1000;
const DEDICATED_CACHED_LIMIT = 4;
const DEFAULT_CACHED_LIMIT = 16;

function log(msg) { console.log(`[dedicated] ${msg}`); }

// Pure: what to close, given the instance's apps (appMemory.groupApps) and its dedicated package.
// -> [] when the dedicated app is not on screen (an ad that opened the Play Store, the user elsewhere).
function toClose(apps, dedicated) {
  const main = apps.find((a) => a.package === dedicated);
  if (!main || main.state !== 'foreground') return [];
  return apps.filter((a) => a.package !== dedicated && a.state === 'cached').map((a) => a.package);
}

async function tickOne(instance, { list = appMemory.list, exec } = {}) {
  const r = await list(instance);
  if (!r) return [];
  const pkgs = toClose(r.apps, instance.dedicatedApp).filter((p) => /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(p));
  if (pkgs.length === 0) return [];
  await execAndroidWithRetry(instance.containerId, ['sh', '-c', pkgs.map((p) => `am kill ${p}`).join('; ')],
    { attempts: 1, ...(exec ? { exec } : {}) });
  return pkgs;
}

let timer = null;
function start() {
  if (timer) return;
  timer = setInterval(async () => {
    for (const inst of store.readAll().filter((i) => i.dedicatedApp && i.containerId)) {
      // eslint-disable-next-line no-await-in-loop
      const closed = await tickOne(inst).catch(() => []);
      if (closed.length) log(`"${inst.name}": closed ${closed.length} cached app(s) while ${inst.dedicatedApp} was on screen: ${closed.join(', ')}`);
    }
  }, TICK_MS);
  timer.unref();
}

module.exports = {
  start, tickOne, toClose, TICK_MS, DEDICATED_CACHED_LIMIT, DEFAULT_CACHED_LIMIT,
};
