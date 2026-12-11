'use strict';

// #70 (L2) -- computes the loop-device minors an unprivileged instance is allowed to use, so the
// forge can set exact `b 7:<minor> rmw` device-cgroup rules at (re)create time instead of the
// broad `b 7:* rmw` that would let one instance read or exhaust every other instance's loops.
//
// Android's apexd grabs loop devices via LOOP_CTL_GET_FREE, which always returns the LOWEST free
// minor (creating the next one only when none below is free). So the minors it will grab are
// exactly the lowest N that are not currently backed. We compute that same set while holding the
// boot-queue token (so nothing else allocates in between), reserve a little margin above what
// apexd needs, and allow precisely those minors -- apexd's actual grabs are then a subset.
//
// "In use" is read from /sys without root: a loop minor is backed iff
// /sys/block/loop<N>/loop/backing_file exists. A minor that does not exist yet, or exists but is
// unbound, is free (LOOP_CTL_GET_FREE would hand it out or create it).

const fs = require('fs');

// A15 needs ~36 (measured: "pre-allocate 36 loop devices for 33 APEX packages"); reserve margin
// so a slightly heavier image still fits without touching another instance's minors.
const DEFAULT_COUNT = Number(process.env.REDROID_FORGE_LOOP_RESERVE) || 48;
const SYS_BLOCK = '/sys/block';

// -> sorted array of currently-backed loop minors. Injectable for tests via `opts.readInUse`.
function inUseMinors(opts = {}) {
  if (opts.readInUse) return [...opts.readInUse()].sort((a, b) => a - b);
  let names = [];
  try { names = fs.readdirSync(SYS_BLOCK); } catch { return []; }
  const used = [];
  for (const name of names) {
    const m = /^loop(\d+)$/.exec(name);
    if (!m) continue;
    if (fs.existsSync(`${SYS_BLOCK}/${name}/loop/backing_file`)) used.push(Number(m[1]));
  }
  return used.sort((a, b) => a - b);
}

// Pure: the lowest `count` minors, from 0 up, that are not in `inUse`.
function firstFree(count, inUse) {
  const used = new Set(inUse);
  const out = [];
  for (let n = 0; out.length < count; n += 1) {
    if (!used.has(n)) out.push(n);
  }
  return out;
}

// Pure: device-cgroup rules (block major 7) for the given minors.
function deviceRules(minors) {
  return minors.map((n) => `b 7:${n} rmw`);
}

// Reserve `count` loop minors for an instance about to start. MUST be called while holding the
// boot-queue token. Returns { minors, rules }. `opts.readInUse` overrides the /sys scan (tests).
function reserve({ count = DEFAULT_COUNT, ...opts } = {}) {
  const minors = firstFree(count, inUseMinors(opts));
  return { minors, rules: deviceRules(minors) };
}

module.exports = {
  reserve, firstFree, deviceRules, inUseMinors, DEFAULT_COUNT,
};
