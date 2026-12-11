'use strict';

// #70 -- serializes the exclusive window of an unprivileged instance's (re)start: the few seconds
// from `docker start` until apexd has grabbed its loop devices (apexd.status == activated, ~4 s).
// Two instances whose windows overlap would race for the same "first free" host loop minors
// (apexd always takes the lowest-free). Outside that window instances boot in parallel as before.
//
// Same shape as hwsimWifi.js's hwsimClaimTail: a single module-level promise chain (so section
// N+1 does not begin until N has fully settled) plus a per-section timeout, so one hung start
// cannot jam every future (re)start on the host forever. On timeout the token is released and the
// next waiter proceeds; the abandoned section's own work (a container that is still booting) is
// not killed -- by the time the apexd wait times out the loops are almost always already taken,
// and a late section running alongside the next is far more bounded than a permanent deadlock.
//
// This queue is independent of, and composes with, hwsimWifi.js's radio-claim queue: loops here,
// wifi radios there, each serial on its own.

const DEFAULT_TIMEOUT_MS = Number(process.env.REDROID_FORGE_BOOT_WINDOW_TIMEOUT_MS) || 45000;

let tail = Promise.resolve();
let depth = 0; // how many sections are queued or running (for observability/tests)

function log(msg) { console.log(`[bootQueue] ${msg}`); }

// Rejects with a timeout error after `timeoutMs` if `fn` has not settled, but never cancels `fn`
// (there is no portable way to abort what it launched -- same accepted residual as hwsimWifi.js).
function withTimeout(fn, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(`bootQueue: "${label}" exceeded ${timeoutMs}ms, token released so the queue is not jammed`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    Promise.resolve()
      .then(fn)
      .then(
        (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } },
        (e) => { if (!done) { done = true; clearTimeout(timer); reject(e); } },
      );
  });
}

// Run `fn` as the sole holder of the start token. Returns fn's result (or throws its error / the
// timeout). The queue advances whether fn resolved, threw, or timed out. `label` is for logs.
function runExclusive(fn, { timeoutMs = DEFAULT_TIMEOUT_MS, label = 'start' } = {}) {
  depth += 1;
  const section = tail.then(() => {
    log(`entering exclusive window: ${label}${depth > 1 ? ` (${depth - 1} waiting)` : ''}`);
    return withTimeout(fn, timeoutMs, label);
  });
  // The chain must never reject, or every later section would be rejected too: swallow here and
  // let the real outcome go only to the caller's handle below.
  tail = section.then(() => {}, () => {});
  // Decrement on the caller's own handle so that by the time the caller's await returns, `depth`
  // already reflects this section finishing (success, throw or timeout alike).
  return section.finally(() => { depth -= 1; });
}

// Current number of sections queued or running (0 when idle). For a Doctor check / tests.
function pending() { return depth; }

// Tests only: reset the module-level chain so one test's queue does not bleed into the next.
function _resetForTests() { tail = Promise.resolve(); depth = 0; }

module.exports = {
  runExclusive, pending, _resetForTests, DEFAULT_TIMEOUT_MS,
};
