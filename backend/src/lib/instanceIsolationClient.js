'use strict';

// #1.6.9 -- forge side of instance isolation. Asks the privileged helper to (re)assert the
// forge->instance firewall rules on the isolated bridge (helper/instanceIsolationHost.js). Mirrors
// fwknop.js's start/ensure shape: fire-and-forget, loud-but-non-fatal if the helper is down.
//
// Re-assertion (chosen cadence "C"): at forge startup, after EVERY instance create (Docker can
// reorder the FORWARD chain on a topology change, so this closes that window at once), and a SLOW
// periodic safety net in case Docker reorders for some other reason. All three call the same
// idempotent ensure(). When no isolated network is configured (legacy / privileged path) ensure()
// is a no-op -- there is nothing to isolate.

const forgeHelper = require('./forgeHelper');
const dockerRuntime = require('./dockerRuntime');

function selfContainer() { return process.env.REDROID_FORGE_SELF_CONTAINER || ''; }
function isUnavailable(e) { return e && e.code === 'HELPER_UNAVAILABLE'; }

// Slow safety-net interval (ms). The real triggers are startup + after each create; this is only a
// backstop. Env-overridable; 0 disables the timer.
const PERIOD_MS = Number(process.env.REDROID_FORGE_ISOLATION_REASSERT_MS || 5 * 60 * 1000);

async function ensure({ helper = forgeHelper, runtime = dockerRuntime } = {}) {
  const net = runtime.instanceNetwork();
  if (!net) return; // legacy / privileged path: instances are on the default bridge, nothing to fence
  const self = selfContainer();
  if (!self) {
    console.warn('[isolation] REDROID_FORGE_SELF_CONTAINER unset -- cannot (re)assert instance isolation rules');
    return;
  }
  try {
    await helper.ensureInstanceIsolation(net, self);
  } catch (e) {
    if (isUnavailable(e)) {
      console.warn(`[isolation] helper unreachable (${e.message}) -- instance isolation NOT (re)asserted; the bridge stays fenced (icc=off), but the forge may not reach its instances until the helper runs`);
    } else {
      console.error(`[isolation] instance-isolation-ensure failed: ${e.message}`);
    }
  }
}

let timer = null;
// server.js lifecycle: start = assert now + arm the slow re-assert; stop = disarm.
function start() {
  ensure().catch(() => {});
  if (PERIOD_MS > 0 && !timer) {
    timer = setInterval(() => ensure().catch(() => {}), PERIOD_MS);
    if (timer.unref) timer.unref();
  }
}
function stop() { if (timer) { clearInterval(timer); timer = null; } }

module.exports = { ensure, start, stop, PERIOD_MS };
