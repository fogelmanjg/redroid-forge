'use strict';

// Display parameters of an instance, validated on the server. They end up in the container's
// kernel command line (`androidboot.redroid_width=<value>` ...), so an unvalidated string such as
// "720 androidboot.redroid_gpu_mode=guest" would inject extra arguments: only plain integers
// within sane limits get through. Pure (no I/O).

const DEFAULTS = { width: 720, height: 1280, dpi: 160, fps: 60 };
const LIMITS = {
  width: [240, 7680], height: [240, 7680], dpi: [72, 640], fps: [1, 120],
};

function httpError(message, httpStatus) {
  return Object.assign(new Error(message), { httpStatus });
}

// `body`: the request body. A missing (undefined, null or empty) value takes `fallback[key]`
// (DEFAULTS at creation; an existing instance's own current `display` when editing one, see
// POST /:id/display -- so changing just `dpi` there does not reset width/height/fps back to
// the generic defaults).
// -> { width, height, dpi, fps } as integers. Throws Error with httpStatus 400.
function parseDisplay(body = {}, fallback = DEFAULTS) {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) {
    const raw = body[key];
    if (raw === undefined || raw === null || raw === '') { out[key] = fallback[key] ?? DEFAULTS[key]; continue; }
    // Numbers, or strings made only of digits: nothing else (no spaces, signs or decimals).
    const ok = (typeof raw === 'number' && Number.isInteger(raw))
      || (typeof raw === 'string' && /^\d{1,5}$/.test(raw));
    const n = ok ? Number(raw) : NaN;
    const [min, max] = LIMITS[key];
    if (!Number.isInteger(n) || n < min || n > max) {
      throw httpError(`"${key}" must be an integer between ${min} and ${max}`, 400);
    }
    out[key] = n;
  }
  return out;
}

// CPU/RAM limits -- unlike display, there is no default: omitting them keeps today's behavior
// exactly (no limit at all, Docker's own default). dockerRuntime.create() already accepted
// `memoryMb` since it was written, nothing ever called it with one -- this is what actually
// wires it through from a request. `cpusetCpus` goes straight into HostConfig.CpusetCpus, which
// Docker itself validates against the real host topology; the character-set check here is only
// defense in depth (same reasoning as parseDisplay: never let a request body smuggle something
// unexpected into a Docker HostConfig field), not a topology check.
const MEMORY_MB_LIMITS = [128, 65536];
const SWAP_MB_LIMITS = [0, 65536];
const CPUSET_RE = /^[\d,-]{1,64}$/;
// CPUSET_RE checks the character SET, not the magnitude: it happily accepts "0-99999999999999". A
// core index that large is nonsense (no host has it, Docker would reject it), but if one reaches
// countCpus() -- used server-side for quota math -- the old enumerate-into-a-Set expansion would
// spin the event loop and blow the Node heap, taking the whole forge down (a control-plane DoS).
// So bound every index to a sane ceiling at parse time. 4095 covers any real host topology.
const CPUSET_MAX_INDEX = 4095;

// -> { memoryMb?, cpusetCpus? } -- only the keys that were actually given, so the caller (e.g.
// dockerRuntime.create's `...(memoryMb ? {...} : {})`) keeps behaving exactly as it does for an
// instance that never asked for a limit. Throws Error with httpStatus 400.
function parseResources(body = {}) {
  const out = {};
  if (body.memoryMb !== undefined && body.memoryMb !== null && body.memoryMb !== '') {
    const raw = body.memoryMb;
    const ok = (typeof raw === 'number' && Number.isInteger(raw))
      || (typeof raw === 'string' && /^\d{1,6}$/.test(raw));
    const n = ok ? Number(raw) : NaN;
    const [min, max] = MEMORY_MB_LIMITS;
    if (!Number.isInteger(n) || n < min || n > max) {
      throw httpError(`"memoryMb" must be an integer between ${min} and ${max}`, 400);
    }
    out.memoryMb = n;
  }
  if (body.cpusetCpus !== undefined && body.cpusetCpus !== null && body.cpusetCpus !== '') {
    if (typeof body.cpusetCpus !== 'string' || !CPUSET_RE.test(body.cpusetCpus)) {
      throw httpError('"cpusetCpus" must look like "0,1,8,9" or "0-3" (digits, commas and hyphens only)', 400);
    }
    // Shape is not enough -- bound the magnitude (see CPUSET_MAX_INDEX) and reject backwards ranges
    // before this value can reach countCpus or Docker. Malformed parts are left for Docker's own
    // topology check, same leniency as countCpus.
    for (const part of body.cpusetCpus.split(',')) {
      const range = part.match(/^(\d+)-(\d+)$/);
      if (range) {
        const a = Number(range[1]); const b = Number(range[2]);
        if (a > CPUSET_MAX_INDEX || b > CPUSET_MAX_INDEX) throw httpError(`"cpusetCpus" core index must be 0..${CPUSET_MAX_INDEX}`, 400);
        if (b < a) throw httpError('"cpusetCpus" range must not be backwards (e.g. "0-3", not "3-0")', 400);
      } else if (/^\d+$/.test(part) && Number(part) > CPUSET_MAX_INDEX) {
        throw httpError(`"cpusetCpus" core index must be 0..${CPUSET_MAX_INDEX}`, 400);
      }
    }
    out.cpusetCpus = body.cpusetCpus;
  }
  // #39: swap the instance may use beyond its memory limit (0 = none, the default). Only means
  // something next to a memory limit: the caller checks that one is set (assertSwapHasLimit).
  if (body.swapMb !== undefined && body.swapMb !== null && body.swapMb !== '') {
    const raw = body.swapMb;
    const ok = (typeof raw === 'number' && Number.isInteger(raw))
      || (typeof raw === 'string' && /^\d{1,6}$/.test(raw));
    const n = ok ? Number(raw) : NaN;
    const [min, max] = SWAP_MB_LIMITS;
    if (!Number.isInteger(n) || n < min || n > max) {
      throw httpError(`"swapMb" must be an integer between ${min} and ${max}`, 400);
    }
    out.swapMb = n;
  }
  // #81: a real CPU quota (how MUCH CPU), in cores, applied as Docker NanoCpus / cgroup cpu.max --
  // separate from cpusetCpus (WHICH cores). Without it a cpuset only pins an instance to cores it can
  // still saturate. A float: 0.5 = half a core, 2 = two cores' worth. Up to two decimals.
  if (body.cpus !== undefined && body.cpus !== null && body.cpus !== '') {
    const raw = body.cpus;
    const ok = (typeof raw === 'number') || (typeof raw === 'string' && /^\d{1,3}(\.\d{1,2})?$/.test(raw));
    const n = ok ? Number(raw) : NaN;
    if (!(Number.isFinite(n) && n >= 0.1 && n <= 64)) {
      throw httpError('"cpus" must be a number between 0.1 and 64 (cores)', 400);
    }
    out.cpus = Math.round(n * 100) / 100;
  }
  return out;
}

// GHSA-89hw L-07: a safe-by-default resource CEILING for an instance the operator did NOT cap, so a
// single instance can never exhaust the host. The slice's pids.max net (instanceCgroup) already
// bounds fork storms; this bounds RAM and CPU. Resolved at CREATE into the instance's effective
// memoryMb/cpus, so the SAME value drives the cgroup slice, the fake /proc/meminfo (lmkd, which only
// runs when memoryMb is set -- meminfoFix.js) and the UI; never a hidden slice-only cap the meminfo
// fix would skip. memory default = max(3 GB, 25% of host RAM) clamped to MEMORY_MB_LIMITS; cpu
// default leaves DEFAULT_CPU_HOST_HEADROOM cores for the host (clamped to the cpus range). Host
// totals are injected -- the forge's os.totalmem()/os.cpus() already see the real host (doctor.js).
const DEFAULT_MEMORY_MIN_MB = 3072;
const DEFAULT_MEMORY_HOST_FRACTION = 0.25;
const DEFAULT_CPU_HOST_HEADROOM = 2;

function defaultMemoryMb(hostMb) {
  const [min, max] = MEMORY_MB_LIMITS;
  const want = Math.max(DEFAULT_MEMORY_MIN_MB, Math.floor((hostMb || 0) * DEFAULT_MEMORY_HOST_FRACTION));
  return Math.min(max, Math.max(min, want));
}

function defaultCpus(hostCpus) {
  if (!hostCpus || hostCpus <= DEFAULT_CPU_HOST_HEADROOM) return null; // tiny host: leave CPU unthrottled
  return Math.min(64, Math.max(1, hostCpus - DEFAULT_CPU_HOST_HEADROOM));
}

// Fill memoryMb/cpus with the safe default when the operator chose none. Pure (host totals injected),
// idempotent, and leaves an explicit choice untouched.
function resolveResourceDefaults(resources = {}, { hostMb, hostCpus } = {}) {
  const out = { ...resources };
  if (out.memoryMb === undefined || out.memoryMb === null) out.memoryMb = defaultMemoryMb(hostMb);
  if (out.cpus === undefined || out.cpus === null) {
    const c = defaultCpus(hostCpus);
    if (c !== null) out.cpus = c;
  }
  return out;
}

// GHSA-89hw L-07 (overcommit admission control): the per-instance default ceiling bounds ONE
// instance, but N instances whose limits SUM past host RAM still take the host down. So refuse to
// start an instance when the committed RAM (the memory limits of the instances that would be running)
// would exceed a budget = host RAM minus a headroom reserved for the host itself. Headroom =
// max(2 GB, 10% of host). Pure: host total and the running sum are passed in by the caller.
const HOST_MEMORY_HEADROOM_MIN_MB = 2048;
const HOST_MEMORY_HEADROOM_FRACTION = 0.10;

function hostMemoryHeadroomMb(hostMb) {
  return Math.max(HOST_MEMORY_HEADROOM_MIN_MB, Math.floor((hostMb || 0) * HOST_MEMORY_HEADROOM_FRACTION));
}

// Throws 409 when starting an instance whose `newMemoryMb` on top of `runningMemoryMb` (the summed
// limits of the OTHER instances that are already running) would overcommit the host. `hostMb` is the
// host's total RAM. A host total of 0/unknown disables the check (fail-open: never block on a bad read).
function assertWithinHostMemory({ runningMemoryMb = 0, newMemoryMb = 0, hostMb = 0 } = {}) {
  if (!hostMb) return;
  const headroom = hostMemoryHeadroomMb(hostMb);
  const budget = hostMb - headroom;
  const committed = runningMemoryMb + (newMemoryMb || 0);
  if (committed > budget) {
    throw httpError(
      `Not enough host memory: this would commit ${committed} MB of instance memory limits, over the ${budget} MB budget `
      + `(host ${hostMb} MB minus ${headroom} MB reserved for the host). Stop another instance or lower memory limits.`,
      409,
    );
  }
}

// Swap with no memory limit would mean nothing (an instance without a limit already uses the
// host's swap freely, like any process). -> throws 400 when swap is asked for without one.
function assertSwapHasLimit(memoryMb, swapMb) {
  if (swapMb && !memoryMb) throw httpError('"swapMb" needs a memory limit ("memoryMb") on the instance', 400);
}

// gpuMode override -- same family of boot-cmdline value as display (androidboot.redroid_gpu_mode),
// not a runtime toggle: changing it on an existing instance needs a real recreate, there is no
// live-update route for it (unlike resources/device-profile). Omitted = the image's own default
// (img.gpuMode), the only behavior there was before this existed.
const GPU_MODES = ['host', 'guest'];

// -> { gpuMode? } -- only set if the request actually asked for a specific one. Throws Error
// with httpStatus 400 for anything that is not exactly 'host' or 'guest'.
function parseGpuMode(body = {}) {
  const raw = body.gpuMode;
  if (raw === undefined || raw === null || raw === '') return {};
  if (!GPU_MODES.includes(raw)) {
    throw httpError(`"gpuMode" must be one of: ${GPU_MODES.join(', ')}`, 400);
  }
  return { gpuMode: raw };
}

// Which host interfaces an instance's ADB port binds to (dockerRuntime.create's `bindHosts` --
// see docs/ROADMAP.md Phase 6). `redroid` itself has no access control of its own, so the
// default has to be the safe one: localhost only, nobody else on the LAN/Internet can even see
// the port. Docker supports binding the same container port to several host interfaces at once
// (an array of {HostIp, HostPort}), so this is a list, not a single value. Only the shape of
// each address is checked here (IPv4/IPv6-looking), same "defense in depth, not a topology
// check" reasoning as cpusetCpus above -- Docker itself rejects an address that is not really
// one of the host's own.
const DEFAULT_BIND_HOSTS = ['127.0.0.1'];
const IP_SHAPE_RE = /^[0-9a-fA-F:.]{2,45}$/;

// -> string[]. `fallback`: DEFAULT_BIND_HOSTS at creation, an existing instance's own current
// `bindHosts` when editing one (so changing just the display settings does not silently reset
// network exposure back to localhost). Throws Error with httpStatus 400.
function parseBindHosts(body = {}, fallback = DEFAULT_BIND_HOSTS) {
  const raw = body.bindHosts;
  if (raw === undefined || raw === null) return fallback;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw httpError('"bindHosts" must be a non-empty array of IP addresses', 400);
  }
  const out = [];
  for (const h of raw) {
    if (typeof h !== 'string' || !IP_SHAPE_RE.test(h)) {
      throw httpError(`"bindHosts" contains an invalid address: ${JSON.stringify(h)}`, 400);
    }
    out.push(h);
  }
  // 0.0.0.0 (or IPv6's ::) already covers every other address on the list, including
  // 127.0.0.1 -- binding both at once is not "localhost + everything", it is the SAME port
  // claimed twice. Confirmed live (24/10/2026): Docker rejects this outright through the CLI
  // ("address already in use"), and through the Engine API (what dockerode uses) it is worse --
  // no error at all, the container starts with NO port published, silently. Collapsing to the
  // wildcard alone avoids ever sending Docker that combination.
  if (out.includes('0.0.0.0')) return ['0.0.0.0'];
  if (out.includes('::')) return ['::'];
  return out;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1']);

// GHSA-89hw L-06: the invariant the operator defined -- auth=none is for LOCAL/loopback use only;
// publishing on any network interface must require real authentication. The app never coupled the
// two, so under auth=none a caller (operator or the synthetic NONE_MODE admin) could bind an
// instance's root, no-auth ADB -- or the app itself -- onto a routable address with no account at
// all, gated only by whatever host firewall happened to be there. This enforces it, for both an
// instance's `bindHosts` and the app's own `appBindHosts`: a non-loopback bind needs auth != none
// AND at least one real user account (so access is actually gated, not just nominally "on").
// `authMode` is the EFFECTIVE running mode (auth.AUTH_MODE), `userCount` is userStore.listUsers().
function assertNetworkExposureAllowed(hosts, { authMode, userCount } = {}) {
  const nonLoopback = (hosts || []).filter((h) => !LOOPBACK_HOSTS.has(h));
  if (!nonLoopback.length) return; // loopback-only is always fine
  if (authMode === 'none') {
    throw httpError('Publishing on a network interface is not allowed while authentication is off: set the auth mode to "local" or "both" and create a user account first (auth=none is for local/loopback use only).', 400);
  }
  if (!userCount) {
    throw httpError('Publishing on a network interface requires at least one user account to exist, so access is actually gated by a login.', 400);
  }
}

// Which of an instance's own `bindHosts` require a port-knock (docs/ROADMAP.md Phase 9) before
// the ADB port answers at all -- a subset, never a value of its own. Default [] (nothing
// gated) preserves today's behavior for every instance that never touches this.
//
// 127.0.0.1 is rejected on purpose: the backend's own knock always originates from there (see
// lib/fwknop.js), gating it would just lock the one client fwknop ever has out of its own
// mechanism. The wildcard (0.0.0.0/::) is rejected too, for a different reason -- it means
// "every interface at once", and the iptables rules this feature adds are scoped by `-d
// <hostIp>`; there is no destination address that means "all interfaces but not loopback", so
// a wildcard-bound instance cannot be gated on just its non-local exposure the way this feature
// promises ("per instance AND per bound interface").
const KNOCK_INELIGIBLE = new Set(['127.0.0.1', '::1', '0.0.0.0', '::']);

// `currentBindHosts`: the instance's OWN `bindHosts` (not the request's) -- membership is
// checked against what the instance is actually bound to right now, never against whatever the
// same request also happens to be changing bindHosts to (those two are edited independently,
// see routes/instances.js's PUT /:id/knock-hosts vs POST /:id/display).
function parseKnockRequiredHosts(body = {}, currentBindHosts = [], fallback = []) {
  const raw = body.knockRequiredHosts;
  if (raw === undefined || raw === null) return fallback;
  if (!Array.isArray(raw)) {
    throw httpError('"knockRequiredHosts" must be an array of IP addresses', 400);
  }
  const out = [];
  for (const h of raw) {
    if (typeof h !== 'string' || !currentBindHosts.includes(h)) {
      throw httpError(`"knockRequiredHosts" contains an address this instance is not bound to: ${JSON.stringify(h)}`, 400);
    }
    if (KNOCK_INELIGIBLE.has(h)) {
      throw httpError(`"knockRequiredHosts" cannot include ${JSON.stringify(h)} (localhost and the wildcard address can never be knock-gated)`, 400);
    }
    out.push(h);
  }
  return [...new Set(out)];
}

// #75: an instance's ADB exposure beyond localhost, split by whether each interface requires a
// knock. `withoutKnock` is the dangerous set (reachable, no gate -- and, while the instance is
// privileged, ADB there is root on the host); `withKnock` is the calm set; `knockable` is the
// subset of `withoutKnock` a knock CAN still be required on (not the wildcard, which cannot be
// gated -- see KNOCK_INELIGIBLE). Pure.
function exposedInterfaces(instance = {}) {
  const bind = instance.bindHosts || DEFAULT_BIND_HOSTS;
  const knock = new Set(instance.knockRequiredHosts || []);
  const nonLocal = bind.filter((h) => h !== '127.0.0.1' && h !== '::1');
  const withoutKnock = nonLocal.filter((h) => !knock.has(h));
  const withKnock = nonLocal.filter((h) => knock.has(h));
  const knockable = withoutKnock.filter((h) => !KNOCK_INELIGIBLE.has(h));
  return { withoutKnock, withKnock, knockable };
}

// How many distinct cores a `cpusetCpus` string claims -- "4,13" -> 2, "4-7" -> 4, "4-7,13" -> 5
// (same expansion the frontend's own `parseCoreSet` does for its checkbox grid, see
// frontend/app.js, mirrored here because quota math (docs/ROADMAP.md Phase 7's operator
// vCPU/RAM quotas) needs it server-side too). A string that fails CPUSET_RE should never reach
// here (parseResources already rejected it); garbage past that (overlapping/backwards ranges) is
// deduped by the Set, never thrown -- Docker is still the real topology check, this is only ever
// used for counting, never for validating.
function countCpus(cpusetCpus) {
  if (!cpusetCpus) return 0;
  // Count DISTINCT cores by MERGING intervals -- never enumerate them into a Set. Enumerating is
  // O(highest index), so a crafted "0-2000000000" (which passes CPUSET_RE's shape check) would spin
  // the event loop for minutes and blow the Node heap, taking the forge down. Interval math is
  // O(number of parts) and immune to how large the indices are. Same results as the old Set for any
  // real input: "4,13"->2, "4-7"->4, "4-7,13"->5, overlaps deduped.
  const intervals = [];
  for (const part of cpusetCpus.split(',')) {
    const range = part.match(/^(\d+)-(\d+)$/);
    if (range) {
      const a = Number(range[1]); const b = Number(range[2]);
      if (b >= a) intervals.push([a, b]);
    } else if (/^\d+$/.test(part)) {
      const n = Number(part); intervals.push([n, n]);
    }
  }
  if (!intervals.length) return 0;
  intervals.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let count = 0;
  let [lo, hi] = intervals[0];
  for (let i = 1; i < intervals.length; i += 1) {
    const [a, b] = intervals[i];
    if (a <= hi + 1) { if (b > hi) hi = b; } // overlapping or adjacent -> extend the run
    else { count += hi - lo + 1; [lo, hi] = [a, b]; } // gap -> close the run, start a new one
  }
  count += hi - lo + 1;
  return count;
}

// adbPort override -- same family as gpuMode (a boot-time/creation-time choice, not a live
// Docker update: Docker's own PortBindings are immutable once a container exists, so changing
// this always means the same real recreate as display/gpuMode, see POST /:id/display).
// `fallback`: undefined at creation (omitted = auto-allocate via portAllocator.nextPort()), the
// instance's OWN current `adbPort` when editing one (omitted = keep it, same "do not reset
// other fields" convention as parseDisplay's `fallback` above). Whether the resulting port is
// actually FREE is checked by the caller (routes/instances.js, via portAllocator.portStatus) --
// this function only validates the shape of what was sent, same division of labor as every
// other parse* here.
function parseAdbPort(body = {}, fallback = undefined) {
  const raw = body.adbPort;
  if (raw === undefined || raw === null || raw === '') return fallback;
  const ok = (typeof raw === 'number' && Number.isInteger(raw)) || (typeof raw === 'string' && /^\d{1,5}$/.test(raw));
  const n = ok ? Number(raw) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw httpError('"adbPort" must be an integer between 1 and 65535', 400);
  }
  return n;
}

// #85 (18/12/2026): lmkd's post-kill cooldown (ro.lmk.kill_timeout_ms). Left unset, Android's
// default (~100ms) is too short: after lmkd SIGKILLs a victim the kernel has not finished
// reclaiming its pages yet, so lmkd re-reads /proc/meminfo (here, the faked one), still sees the
// watermark breached, and cascades -- killing innocents. Confirmed live with the memstress APK: an
// assertive foreground app that correctly evicted a background one was itself killed ~150ms later;
// raising this to 2000ms fixed it (only the background died, the foreground survived with its full
// RAM). A longer cooldown lets the freed RAM actually come back before the next kill decision.
// Boot-only prop (ro.*) -> changing it needs a real recreate, same family as gpuMode/display.
// Default 2000ms for every new instance; 0 restores Android's own (aggressive) behavior.
const KILL_TIMEOUT_MS_LIMITS = [0, 10000];
const DEFAULT_KILL_TIMEOUT_MS = 2000;

// `fallback`: DEFAULT_KILL_TIMEOUT_MS at creation; an existing instance's own `killTimeoutMs` when
// recreating one (so it is not silently reset). -> integer milliseconds. Throws 400.
function parseKillTimeoutMs(body = {}, fallback = DEFAULT_KILL_TIMEOUT_MS) {
  const raw = body.killTimeoutMs;
  if (raw === undefined || raw === null || raw === '') return fallback ?? DEFAULT_KILL_TIMEOUT_MS;
  const ok = (typeof raw === 'number' && Number.isInteger(raw)) || (typeof raw === 'string' && /^\d{1,5}$/.test(raw));
  const n = ok ? Number(raw) : NaN;
  const [min, max] = KILL_TIMEOUT_MS_LIMITS;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw httpError(`"killTimeoutMs" must be an integer between ${min} and ${max}`, 400);
  }
  return n;
}

module.exports = {
  parseDisplay, DEFAULTS, LIMITS, parseResources, resolveResourceDefaults, defaultMemoryMb, defaultCpus,
  DEFAULT_MEMORY_MIN_MB, DEFAULT_MEMORY_HOST_FRACTION, DEFAULT_CPU_HOST_HEADROOM,
  MEMORY_MB_LIMITS, SWAP_MB_LIMITS, assertSwapHasLimit, CPUSET_RE, CPUSET_MAX_INDEX, parseGpuMode, GPU_MODES,
  hostMemoryHeadroomMb, assertWithinHostMemory, HOST_MEMORY_HEADROOM_MIN_MB, HOST_MEMORY_HEADROOM_FRACTION,
  parseBindHosts, DEFAULT_BIND_HOSTS, IP_SHAPE_RE, LOOPBACK_HOSTS, assertNetworkExposureAllowed,
  countCpus, parseKnockRequiredHosts, parseAdbPort,
  exposedInterfaces, parseKillTimeoutMs, KILL_TIMEOUT_MS_LIMITS, DEFAULT_KILL_TIMEOUT_MS,
};
