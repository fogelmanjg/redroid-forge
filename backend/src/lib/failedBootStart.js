'use strict';

// An instance published on an address that shows up late (Tailscale, a VPN) can fail to start on a
// host reboot: "failed to bind host port ...: cannot assign requested address". Docker does not
// retry that, so the instance stayed off until someone started it by hand (found on a real reboot,
// 31/12/2026; it depends on which one is ready first). At boot this app starts it again.

const ATTEMPTS = 24;
const DELAY_MS = 5000;

// State.Error only holds the last start's failure; an instance the user stopped has none.
function failedForMissingAddress(state) {
  return !!state && state.Status !== 'running' && /cannot assign requested address/i.test(state.Error || '');
}

// `inspectState` returns the container's State, or null when it must be left alone (deleted, locked...).
async function startWhenReady(name, { inspectState, start, attempts = ATTEMPTS, delayMs = DELAY_MS, log = console.log }) {
  for (let i = 1; i <= attempts; i++) {
    // eslint-disable-next-line no-await-in-loop
    if (!failedForMissingAddress(await inspectState())) return false;
    try {
      // eslint-disable-next-line no-await-in-loop
      await start();
      log(`[instances] "${name}" had not started with the host (its network address was not up yet): started now`);
      return true;
    } catch (e) {
      if (i === attempts) log(`[instances] "${name}" could not be started after the host booted: ${e.message}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

module.exports = { failedForMissingAddress, startWhenReady };
