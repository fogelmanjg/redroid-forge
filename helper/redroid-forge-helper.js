#!/usr/bin/env node
'use strict';

// redroid-forge privileged helper (#71, first slice of it that #70 needs).
//
// The forge's own container is to STOP being root-equivalent on the host (see issue #71 and
// SECURITY.md). The root operations it genuinely needs are moved out to small, separate pieces
// that accept only a CLOSED list of operations and validate every one again on their side. This is
// that piece for the two root operations an unprivileged instance (#70) needs the host for:
//
//   - apply-limits : write the REAL memory/cpuset ceiling on an instance's parent cgroup slice
//                    (redroid-forge-<hex>.slice), which lives above the instance's own cgroup
//                    namespace so it cannot raise it from inside. The forge's container sees
//                    /sys/fs/cgroup read-only; this helper, on the host, writes it.
//   - load-apparmor: (re)load the two instance AppArmor profiles into the host kernel, so a
//                    container can be created referencing them by name.
//
// It listens on a unix socket (root-owned, 0660, group chosen at install) -- only the forge may
// talk to it. It takes newline-delimited JSON: one request object in, one reply object out. It
// imports ONLY the pure path/value helpers from the forge's instanceCgroup (no network, no Docker,
// no backend state), and re-validates every field itself -- it never trusts the caller.
//
// Deliberately NOT here: creating/removing containers, touching any cgroup slice whose name is not
// redroid-forge-<hex>, any AppArmor profile other than the two fixed ones, or any path the caller
// names directly. Run as a systemd service on the host (see redroid-forge-helper.service); the
// forge reaches the socket through a read-only bind of its directory.

const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
// Pure functions only (slicePath, limitValues) -- same code the forge and its tests use, so the
// slice path and the cgroup-v2 values can never drift between the two sides.
const instanceCgroup = require('../backend/src/lib/instanceCgroup');
// Single source of truth for the instance seccomp file name + apparmor profile the proxy pins to.
const instanceSandbox = require('../backend/src/lib/instanceSandbox');
// Shared ownership helpers (OWNER_LABEL/ownershipOk) so sandbox-prepare re-validates a container the
// same way the proxy does before it nsenters into it.
const dockerProxyPolicy = require('../backend/src/lib/dockerProxyPolicy');
// #71 piece 1: the pure firewall half (rule builders, config render, re-validators) + the I/O half
// (runs fwknopd + iptables). This helper is the only place either runs now; the forge delegates.
const fw = require('../backend/src/lib/fwknopFirewall');
const fwknopDaemon = require('./fwknopDaemon');
// #71 piece 2: the Docker filtering proxy. Logically a separate privileged component (its own
// socket, its own policy), but hosted by this same root process so there is one thing to supervise.
// Off unless REDROID_FORGE_DOCKER_PROXY_SOCK is set.
const { createDockerProxy } = require('./dockerProxy');
// #71 piece 2: self-update orchestration, moved off the socket-mounting child container onto this
// host process.
const selfUpdateHost = require('./selfUpdateHost');
const forgeRepublishHost = require('./forgeRepublishHost');
// #71 piece 3: load the known fake-WiFi kernel modules (and, later, move hwsim radios across
// netns) on the host, behind an allowlist.
const hwsimHost = require('./hwsimHost');
// #71 piece 3c: put back the host kernel settings Android overwrites. The pure compute lives in the
// forge's hostSysctl.js; the helper runs it against the real host root (no /proc/1/root needed).
const hostSysctl = require('../backend/src/lib/hostSysctl');
// #71 piece 4 (mover 1): the "Test local scrcpy" INPUT firewall rule.
const launcherFirewallHost = require('./launcherFirewallHost');
// #71 piece 4 (mover 2): read the host's legacy binder nodes for slot assignment.
const binderHost = require('./binderHost');
// #81 piece 2: read-only host-side health snapshot of an instance (for the wedge watchdog).
const instanceHealthHost = require('./instanceHealthHost');
const appMemoryHost = require('./appMemoryHost');
// #53/#54: scrcpy video-session scan of the host (the walled forge has no pid:host to read /proc).
const videoSessions = require('../backend/src/lib/videoSessions');
// #1.6.9: installs the forge->instance firewall rules on the isolated bridge (enable_icc=false).
const instanceIsolationHost = require('./instanceIsolationHost');
// GHSA-pwxr: shared pure lib for the per-instance /proc/meminfo file. The forge renders the bytes;
// this helper writes them in a root-owned dir so the bind source is never forge-writable (no planted
// symlink, no TOCTOU). Both sides import it so the volume-name check and layout cannot drift.
const meminfoContent = require('../backend/src/lib/meminfoContent');

const VERSION = 1;
const SOCKET_PATH = process.env.REDROID_FORGE_HELPER_SOCK || '/run/redroid-forge/helper.sock';
// Where the two instance AppArmor profiles live on the host. Install copies them next to the
// helper; dev points this at the repo's assets dir.
const APPARMOR_DIR = process.env.REDROID_FORGE_HELPER_APPARMOR_DIR
  || path.join(__dirname, '..', 'backend', 'assets', 'instance-sandbox');
// GHSA-pwxr: root-owned dir holding each instance's fake /proc/meminfo, bind-mounted into instances.
// Must be the SAME host path the forge puts in the bind (its REDROID_FORGE_MEMINFO_FIX_DIR); the
// walled compose sets both to this. Owned by root, so the forge cannot plant a symlink here.
const MEMINFO_DIR = process.env.REDROID_FORGE_HELPER_MEMINFO_DIR || '/run/redroid-forge/meminfo';

// --- validation (every request is re-checked here, the caller is never trusted) ---
const SANDBOX_ID_RE = /^[0-9a-f]{6,32}$/;           // hex, no dashes (instanceCgroup.slicePath relies on it)
const CPUSET_RE = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;
const MEMORY_MB_MAX = 131072;                        // 128 GiB ceiling -- a sane upper bound, not a policy
// Since 1.6.16 there is a single profile: the instance enters directly under the strict profile and the
// helper prepares the mounts from outside; the old weak redroid-forge-instance-setup profile is gone.
const APPARMOR_PROFILES = ['redroid-forge-instance'];
const APPARMOR_FILES = { // profile name -> the ONLY file this helper will load it from
  'redroid-forge-instance': 'redroid-forge-instance.apparmor',
};

// #71: the ADB port range this helper is ALLOWED to manage, read from its OWN env (set on the
// systemd unit), never taken from the forge -- so a compromised forge cannot ask it to gate/open an
// arbitrary port like 22. Every fw op validates the port against THIS range. Default matches
// portAllocator's own 5555-5595.
function helperAdbRange() {
  const raw = process.env.REDROID_FORGE_HELPER_ADB_RANGE || '5555-5595';
  const m = /^(\d+)-(\d+)$/.exec(raw.trim());
  const start = m ? Number(m[1]) : 5555;
  const end = m ? Number(m[2]) : 5595;
  return { start, end };
}

// #71: this helper's OWN fwknopd SPA chain, from its env (set on the systemd unit), never the forge.
// Default = the shared constant (back-compatible, single-forge). A host with more than one
// redroid-forge gives each helper a DISTINCT name so two fwknopd never manage the same chain.
// Validated here so a bad env value fails loudly at startup, not inside a rendered config.
function helperFwknopChain() {
  return fw.assertChainName((process.env.REDROID_FORGE_HELPER_FWKNOP_CHAIN || fw.CHAIN_NAME).trim());
}

// #70/#71: the binderfs slot range this helper is ALLOWED to create nodes in, from its OWN env
// (REDROID_FORGE_HELPER_BINDER_SLOTS="4-7"), never the forge. Unset = no restriction (single-forge
// default). On a multi-forge host each helper gets a disjoint range so it can never be asked to
// create a node in another forge's slot. null = allow all.
function helperBinderSlots() {
  const raw = (process.env.REDROID_FORGE_HELPER_BINDER_SLOTS || '').trim();
  if (!raw) return null;
  const m = /^(\d+)-(\d+)$/.exec(raw);
  if (!m) return null;
  return { start: Number(m[1]), end: Number(m[2]) };
}

// This host's own IPv4 interface addresses -- the helper enumerates them itself (os), so the forge
// cannot name a hostIp that is not really on the machine. 127.0.0.1 is always included.
function hostIpv4s() {
  const out = new Set(['127.0.0.1']);
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) if (a.family === 'IPv4') out.add(a.address);
  }
  return [...out];
}

function log(msg) { process.stdout.write(`[redroid-forge-helper] ${msg}\n`); }

// Promisified execFile: resolves stdout (string). Rejects with stderr attached. 8 MiB cap.
function execFileAsync(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
    });
  });
}
// Like execFileAsync but feeds `input` on stdin (used to hand sandbox-prepare.sh to the in-container
// busybox via nsenter without ever materialising the script inside the container). Resolves
// { stdout, stderr }.
function execFileStdin(file, args, input, opts = {}) {
  return new Promise((resolve, reject) => {
    const cp = execFile(file, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; err.stdout = stdout; reject(err); } else resolve({ stdout, stderr });
    });
    cp.stdin.on('error', () => { /* child may exit before we finish writing; the exec callback reports it */ });
    cp.stdin.end(input);
  });
}

// Like execFileStdin but ALSO inherits a list of already-open fds into the child at positions 3,4,5…
// (GHSA-vh59 O-02). sandbox-prepare opens the instance's namespace fds ONCE and enters via
// nsenter --mount=/proc/self/fd/3 … -- so the ns the helper enters is pinned to those fds and immune
// to the pid being reused between the inspect and the nsenter. The stdio array maps extraFds[i] -> the
// child's fd 3+i (node dup2's them, clearing cloexec on the child's copies).
function spawnStdinFds(file, args, input, extraFds = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const cp = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe', ...extraFds], ...opts });
    let stdout = '', stderr = '';
    cp.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    cp.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    cp.on('error', reject);
    cp.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else { const e = new Error(`${file} exited with code ${code}`); e.stdout = stdout; e.stderr = stderr; reject(e); }
    });
    cp.stdin.on('error', () => { /* child may exit before we finish writing; close reports it */ });
    cp.stdin.end(input);
  });
}

class BadRequest extends Error {}

// #71: one fwknop runtime per helper process (holds the fwknopd handle, expiry timers, open-state).
// Lazily created so the helper starts fine on a host that never uses the firewall ops.
let fwRuntime = null;
function fwknop() { if (!fwRuntime) fwRuntime = fwknopDaemon.createFwknopRuntime({ adbRange: helperAdbRange(), chainName: helperFwknopChain() }); return fwRuntime; }

// #71 piece 2: one self-update host runtime per helper process (tracks the running flag so a second
// update is refused). Lazily created.
let suRuntime = null;
function selfUpdate() { if (!suRuntime) suRuntime = selfUpdateHost.createSelfUpdateHost(); return suRuntime; }

// #71 piece 3: one hwsim host runtime per helper process. Lazily created.
let hwsimRuntime = null;
function hwsim() { if (!hwsimRuntime) hwsimRuntime = hwsimHost.createHwsimHost(); return hwsimRuntime; }

// #71 piece 4 (mover 1): one launcher-firewall runtime per helper process.
let launcherFwRuntime = null;
function launcherFw() { if (!launcherFwRuntime) launcherFwRuntime = launcherFirewallHost.createLauncherFirewall(); return launcherFwRuntime; }

// #71 piece 4 (mover 2): one binder host reader per helper process.
let binderRuntime = null;
function binderHostRt() { if (!binderRuntime) binderRuntime = binderHost.createBinderHost({ slotRange: helperBinderSlots() }); return binderRuntime; }

// #81 piece 2: one instance-health host reader per helper process. Lazily created.
let healthRuntime = null;
function instanceHealth() { if (!healthRuntime) healthRuntime = instanceHealthHost.createInstanceHealthHost(); return healthRuntime; }

// #50: one app-memory host gatherer per helper process. Lazily created.
let appMemoryRuntime = null;
function appMemoryHostRt() { if (!appMemoryRuntime) appMemoryRuntime = appMemoryHost.createAppMemoryHost(); return appMemoryRuntime; }

// #1.6.9: one instance-isolation firewall runtime per helper process. Lazily created.
let isoRuntime = null;
function instanceIso() { if (!isoRuntime) isoRuntime = instanceIsolationHost.createInstanceIsolation({ log: (m) => log(`instance-isolation: ${m}`) }); return isoRuntime; }

function assertInt(v, name, { min, max }) {
  if (!Number.isInteger(v) || v < min || v > max) {
    throw new BadRequest(`"${name}" must be an integer in [${min}, ${max}], got ${JSON.stringify(v)}`);
  }
}

// cgroup v2 numeric control files only take whole numbers; validate the computed value too.
function assertNumericCgroupValue(value, file) {
  if (!/^[0-9]+$/.test(value)) throw new BadRequest(`refusing non-numeric value for ${file}`);
}

// apply-limits: write memory.max / memory.swap.max / cpuset.cpus on the instance's OWN slice.
async function applyLimits(req, deps = {}) {
  const writeFile = deps.writeFile || fs.promises.writeFile;
  const { sandboxId } = req;
  if (typeof sandboxId !== 'string' || !SANDBOX_ID_RE.test(sandboxId)) {
    throw new BadRequest(`"sandboxId" must match ${SANDBOX_ID_RE}`);
  }
  const limits = {};
  if (req.memoryMb != null) { assertInt(req.memoryMb, 'memoryMb', { min: 128, max: MEMORY_MB_MAX }); limits.memoryMb = req.memoryMb; }
  if (req.swapMb != null) { assertInt(req.swapMb, 'swapMb', { min: 0, max: MEMORY_MB_MAX }); limits.swapMb = req.swapMb; }
  if (req.cpusetCpus != null) {
    if (typeof req.cpusetCpus !== 'string' || !CPUSET_RE.test(req.cpusetCpus)) {
      throw new BadRequest(`"cpusetCpus" must match ${CPUSET_RE}`);
    }
    limits.cpusetCpus = req.cpusetCpus;
  }
  // #81: a real CPU quota on the slice (cgroup v2 cpu.max). A number of cores; the helper re-checks
  // the range itself and never trusts a value from the forge.
  if (req.cpus != null) {
    if (typeof req.cpus !== 'number' || !(req.cpus >= 0.1 && req.cpus <= 64)) {
      throw new BadRequest('"cpus" must be a number between 0.1 and 64');
    }
    limits.cpus = req.cpus;
  }
  // instanceCgroup owns the slice path + the cgroup-v2 values (same code the forge/tests use);
  // this writer adds the value guards and does the real write, as root, on the host.
  const write = async (abs, value) => {
    // cpuset.cpus is a list; cpu.max is "<quota> <period>" -- both validated by shape, not numeric.
    if (abs.endsWith('cpu.max')) {
      if (!/^\d+ \d+$/.test(value)) throw new BadRequest(`refusing malformed cpu.max value ${JSON.stringify(value)}`);
    } else if (!abs.endsWith('cpuset.cpus')) {
      assertNumericCgroupValue(value, abs);
    }
    await writeFile(abs, value);
  };
  const { slicePath, applied } = await instanceCgroup.applyLimits(sandboxId, limits, { write });
  log(`apply-limits ${sandboxId}: ${Object.keys(applied).join(', ') || '(none)'} on ${slicePath}`);
  return { slicePath, applied };
}

// load-apparmor: (re)load the two fixed instance profiles into the host kernel. Idempotent.
async function loadApparmor(req, deps = {}) {
  const run = deps.run || ((file, args) => new Promise((resolve, reject) => {
    execFile(file, args, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve({ stdout, stderr })));
  }));
  // One file holds both profiles; load it once, report both names.
  const files = [...new Set(Object.values(APPARMOR_FILES))];
  for (const f of files) {
    const abs = path.join(APPARMOR_DIR, f);
    if (!fs.existsSync(abs)) throw new BadRequest(`apparmor profile file not found: ${abs}`);
    // eslint-disable-next-line no-await-in-loop
    await run('apparmor_parser', ['-r', '-W', abs]); // -r replace (idempotent), -W write cache
  }
  log(`load-apparmor: ${APPARMOR_PROFILES.join(', ')}`);
  return { loaded: APPARMOR_PROFILES };
}

// #71 firewall ops. Each re-validates every field against the helper's own range + real host IPs
// (never the forge's word) via fwknopFirewall, then calls the I/O runtime. The validators throw
// Error.code='FW_BAD_REQUEST', which handle() maps to a clean bad-request reply.
function validatedKnockTarget(req) {
  const containerIp = fw.assertIpv4(req.containerIp, 'containerIp');
  const hostIp = fw.assertHostIp(req.hostIp, hostIpv4s());
  const port = fw.assertAdbPort(req.port, helperAdbRange());
  return { containerIp, hostIp, port };
}

async function fwknopdEnsure(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  const emit = deps.log || log;
  // Clamp the forge-requested OPEN_PORTS range to the helper's own allowed range (intersection), so
  // fwknopd never opens a port outside what this helper is configured to manage.
  const allowed = helperAdbRange();
  const start = Math.max(allowed.start, Number.isInteger(req.start) ? req.start : allowed.start);
  const end = Math.min(allowed.end, Number.isInteger(req.end) ? req.end : allowed.end);
  if (start > end) throw new BadRequest(`requested range ${req.start}-${req.end} does not intersect the helper's allowed range ${allowed.start}-${allowed.end}`);
  // A PARTIAL clamp (the forge's range extends past this helper's allowed range) used to be silent:
  // fwknopd then gated only the overlap, so instances landing on a port above this helper's end
  // could never be knock-opened, with nothing saying why. Warn loudly and name the gap so the
  // operator widens REDROID_FORGE_HELPER_ADB_RANGE to cover the forge's ADB range.
  if (Number.isInteger(req.start) && Number.isInteger(req.end) && (start > req.start || end < req.end)) {
    emit(`WARNING: the forge asked to knock-open ADB ports ${req.start}-${req.end}, but this helper is only allowed to manage ${allowed.start}-${allowed.end} (REDROID_FORGE_HELPER_ADB_RANGE). Opening ${start}-${end} only; ports outside that are NOT gated and cannot be knock-opened. Set REDROID_FORGE_HELPER_ADB_RANGE to cover the forge's ADB range.`);
  }
  const provider = req.provider == null ? 'builtin' : req.provider;
  if (!fw.KNOCK_PROVIDERS.includes(provider)) throw new BadRequest(`"provider" must be one of ${fw.KNOCK_PROVIDERS.join(', ')}`);
  const r = await rt.ensureDaemon({ start, end }, provider);
  log(`fwknopd-ensure: provider=${provider}, OPEN_PORTS ${start}-${end}, running=${r.running}`);
  return { provider, running: r.running, range: { start, end } };
}

async function fwRequireKnock(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  const { containerIp, hostIp, port } = validatedKnockTarget(req);
  await rt.requireKnock(containerIp, hostIp, port);
  log(`fw-require-knock: ${hostIp}:${port} -> ${containerIp}`);
  return {};
}

async function fwUnrequireKnock(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  const { containerIp, hostIp, port } = validatedKnockTarget(req);
  await rt.unrequireKnock(containerIp, hostIp, port);
  log(`fw-unrequire-knock: ${hostIp}:${port} -> ${containerIp}`);
  return {};
}

async function fwOpenAdb(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  const { containerIp, hostIp, port } = validatedKnockTarget(req);
  const sourceIp = fw.assertIpv4(req.sourceIp, 'sourceIp');
  const seconds = fw.assertSeconds(req.seconds == null ? fw.DEFAULT_KNOCK_SECONDS : req.seconds);
  const state = await rt.openAdb(containerIp, hostIp, port, sourceIp, seconds);
  log(`fw-open-adb: ${hostIp}:${port} for ${sourceIp} (${seconds}s)`);
  return { state };
}

async function fwState(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  const hostIp = fw.assertHostIp(req.hostIp, hostIpv4s());
  const port = fw.assertAdbPort(req.port, helperAdbRange());
  return { state: rt.getState(hostIp, port) };
}

// Read-only status for Doctor: is the helper's fwknopd running, and the project's chain name.
async function fwStatus(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  return { running: rt.isRunning(), provider: rt.currentProvider(), chain: rt.chainName ? rt.chainName() : fw.CHAIN_NAME };
}

async function fwDetectForeign(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  return { foreign: await rt.detectForeign() };
}

async function fwDetectBypassing(req, deps = {}) {
  const rt = deps.runtime || fwknop();
  const containerIp = fw.assertIpv4(req.containerIp, 'containerIp');
  return { bypassing: await rt.detectBypassing(containerIp) };
}

// #71 piece 2: self-update ops. The helper re-derives the compose context from Docker and
// re-validates action/tag itself (never trusting a path from the forge).
async function selfUpdateContext(req, deps = {}) {
  const rt = deps.runtime || selfUpdate();
  return { context: await rt.context({ container: req.container }) };
}
async function selfUpdateStatus(req, deps = {}) {
  const rt = deps.runtime || selfUpdate();
  return { status: await rt.status({ container: req.container, port: req.port }) };
}
async function selfUpdateStart(req, deps = {}) {
  const rt = deps.runtime || selfUpdate();
  return rt.start({ container: req.container, action: req.action, tag: req.tag, port: req.port, logName: req.logName });
}
async function selfUpdateRunning(req, deps = {}) {
  const rt = deps.runtime || selfUpdate();
  return rt.isRunning();
}
// #71 piece 4: republish a bridge forge on new host IPs (appBindHosts change) -- writes a generated
// ports-override and recreates the forge via the self-update recreate path. Shares self-update's
// one-at-a-time lock (both recreate the forge).
async function forgeRepublish(req, deps = {}) {
  const rt = deps.runtime || forgeRepublishHost.createForgeRepublishHost({ selfUpdate: selfUpdate() });
  return rt.republish({ container: req.container, port: req.port, extraPorts: req.extraPorts, publishHosts: req.publishHosts, logName: req.logName });
}

// #71 piece 3 -- load/reload an allowlisted kernel module (the hwsimHost re-validates the name).
async function kmodEnsure(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  return rt.ensureModule(req.name, { radios: req.radios });
}
// The ownership options the proxy/sandbox checks use, from deps or the helper's own env.
function ownOptsFrom(deps = {}) {
  return {
    ownerId: deps.ownerId != null ? deps.ownerId : (process.env.REDROID_FORGE_DOCKER_PROXY_OWNER_ID || ''),
    namePrefixes: deps.namePrefixes || envList('REDROID_FORGE_DOCKER_PROXY_NAME_PREFIXES'),
  };
}

// GHSA-89hw M-01: a hwsim phy may only move into the netns of an instance THIS forge owns. The forge
// used to pass a raw pid the helper trusted (alive-only), so a compromised forge could move a fake
// radio into ANY pid's netns (another forge's instance, or pid 1 = the host default netns). Map the
// pid -> its container via /proc/<pid>/cgroup, inspect it, and require forge ownership AND that the
// pid really is that container's running init (State.Pid) -- which also closes a pid-reuse race.
const CONTAINER_ID_IN_CGROUP_RE = /\bdocker[-/]([0-9a-f]{64})(?:\.scope)?\b/;
async function assertPidOwnsForgeInstance(pid, deps = {}) {
  const io = deps.fs || fs;
  const run = deps.run || execFileAsync;
  pid = Number(pid); // getPid()/JSON hand the pid over as a numeric string; coerce in the TCB so the
  // Number.isInteger guard below and the `c.State.Pid !== pid` identity check both see a number
  // (NaN/non-integer/<=1 still rejected). Matches hwsimKernel.assertPid on the privileged path.
  if (!Number.isInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`invalid pid ${JSON.stringify(pid)}`), { code: 'KMOD_BAD_REQUEST' });
  }
  let cgroup;
  try { cgroup = io.readFileSync(`/proc/${pid}/cgroup`, 'utf8'); }
  catch (e) { throw Object.assign(new Error(`cannot read cgroup for pid ${pid}: ${e.message}`), { code: 'KMOD_BAD_REQUEST' }); }
  const m = CONTAINER_ID_IN_CGROUP_RE.exec(String(cgroup));
  if (!m) throw Object.assign(new Error(`pid ${pid} is not inside a docker container`), { code: 'KMOD_BAD_REQUEST' });
  const cid = m[1];
  let info;
  try { info = JSON.parse(await run('docker', ['inspect', cid])); }
  catch (e) { throw Object.assign(new Error(`cannot inspect container ${cid}: ${e.message}`), { code: 'KMOD_BAD_REQUEST' }); }
  const c = Array.isArray(info) ? info[0] : info;
  if (!c) throw Object.assign(new Error(`container ${cid} not found`), { code: 'KMOD_BAD_REQUEST' });
  const labels = (c.Config && c.Config.Labels) || {};
  if (!dockerProxyPolicy.ownershipOk({ labels, name: c.Name || '' }, ownOptsFrom(deps))) {
    throw Object.assign(new Error(`refusing hwsim claim: pid ${pid}'s container ${cid} is not owned by this forge`), { code: 'KMOD_BAD_REQUEST' });
  }
  if (!(c.State && c.State.Running) || c.State.Pid !== pid) {
    throw Object.assign(new Error(`pid ${pid} is not the running init of container ${cid} (State.Pid ${c.State && c.State.Pid})`), { code: 'KMOD_BAD_REQUEST' });
  }
  return cid;
}

// A read-only op that takes a container id (instance-mem-stats, instance-app-memory) must confirm the
// container is one THIS forge owns before the helper (root, host namespaces) reads its cgroup/proc on
// the forge's behalf. Without this a compromised forge could pass ANY container id on the host and have
// the helper hand back /proc/<pid>/{cmdline,smaps_rollup,oom_score_adj} + packages + uid of a container
// it does not own (cmdline can carry secrets) -- a superset of what the old :ro /sys/fs/cgroup bind
// ever exposed. Returns the canonical full id so the caller resolves the scope against a TRUSTED id,
// which also closes a pid-reuse TOCTOU (the resolved scope must end in docker-<id>.scope).
async function assertContainerOwned(containerId, deps = {}) {
  const run = deps.run || execFileAsync;
  if (typeof containerId !== 'string' || !containerId.trim()) {
    throw Object.assign(new Error('missing container'), { code: 'OWNERSHIP_DENIED' });
  }
  let info;
  try { info = JSON.parse(await run('docker', ['inspect', containerId])); }
  catch (e) { throw Object.assign(new Error(`cannot inspect container ${containerId}: ${e.message}`), { code: 'OWNERSHIP_DENIED' }); }
  const c = Array.isArray(info) ? info[0] : info;
  if (!c) throw Object.assign(new Error(`container ${containerId} not found`), { code: 'OWNERSHIP_DENIED' });
  const labels = (c.Config && c.Config.Labels) || {};
  if (!dockerProxyPolicy.ownershipOk({ labels, name: c.Name || '' }, ownOptsFrom(deps))) {
    throw Object.assign(new Error(`container ${containerId} is not owned by this forge`), { code: 'OWNERSHIP_DENIED' });
  }
  return c.Id;
}

// The set of running container ids (full) THIS forge owns. Scopes the host-wide video-session scan to
// the forge's own instances, so a compromised forge never receives session data about containers it
// does not own. Fails CLOSED (empty set) on an enumeration error -- a read scan simply sees nothing.
async function ownedContainerIds(deps = {}) {
  const run = deps.run || execFileAsync;
  const ownOpts = ownOptsFrom(deps);
  let ids = [];
  try { ids = (await run('docker', ['ps', '-q', '--no-trunc'])).split('\n').map((s) => s.trim()).filter(Boolean); }
  catch { return new Set(); }
  const owned = new Set();
  for (const id of ids) {
    let c;
    try { c = (JSON.parse(await run('docker', ['inspect', id])))[0]; } catch { continue; } // eslint-disable-line no-await-in-loop
    if (!c) continue;
    const labels = (c.Config && c.Config.Labels) || {};
    if (dockerProxyPolicy.ownershipOk({ labels, name: c.Name || '' }, ownOpts)) owned.add(c.Id);
  }
  return owned;
}

// GHSA-89hw M-02: does any RUNNING instance this forge owns still hold a wifi phy? The forge's own
// "reload only if no other instance uses hwsim" guard is not trustworthy (a compromised forge could
// call kmod-reload directly and rmmod mac80211_hwsim out from under every fake-WiFi instance), so the
// helper re-checks it. Enumeration failures fail OPEN (do not block) -- the forge's guard still runs.
async function anyOwnedInstanceHoldsHwsim(deps = {}) {
  const run = deps.run || execFileAsync;
  const rt = deps.runtime || hwsim();
  let ids = [];
  try { ids = (await run('docker', ['ps', '-q', '--no-trunc'])).split('\n').map((s) => s.trim()).filter(Boolean); }
  catch { return false; }
  const ownOpts = ownOptsFrom(deps);
  for (const id of ids) {
    let c;
    try { c = (JSON.parse(await run('docker', ['inspect', id])))[0]; } catch { continue; } // eslint-disable-line no-await-in-loop
    if (!c || !c.State || !c.State.Running || !Number.isInteger(c.State.Pid)) continue;
    const labels = (c.Config && c.Config.Labels) || {};
    if (!dockerProxyPolicy.ownershipOk({ labels, name: c.Name || '' }, ownOpts)) continue;
    if (await rt.pidHasPhy(c.State.Pid)) return true; // eslint-disable-line no-await-in-loop
  }
  return false;
}

async function kmodReload(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  if (req.name === 'mac80211_hwsim' && await anyOwnedInstanceHoldsHwsim(deps)) {
    throw Object.assign(new Error('refusing to reload mac80211_hwsim: an instance this forge owns is still using a fake-WiFi radio'), { code: 'KMOD_BAD_REQUEST' });
  }
  return rt.reloadModule(req.name, { radios: req.radios });
}
async function hwsimList(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  return rt.listPhys();
}
async function hwsimClaim(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  await assertPidOwnsForgeInstance(req.pid, deps); // GHSA-89hw M-01: pid must be an owned instance's init
  return rt.claimPhy({ phy: req.phy, pid: req.pid });
}
async function hwsimRelease(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  return rt.releasePhys({ pid: req.pid });
}
async function hwsimResetStaleIface(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  return rt.resetStaleWlanIface();
}
async function hwsimNeighProbe(req, deps = {}) {
  const rt = deps.runtime || hwsim();
  return rt.neighProbe({ ip: req.ip });
}
// Read current vs expected host kernel settings and (unless dryRun) put back the ones Android
// changed. Runs against the real host root -- the helper IS on the host.
async function hostSysctlEnforce(req, deps = {}) {
  const hs = deps.hostSysctl || hostSysctl;
  return hs.enforce({ root: '/', procSys: '/proc/sys', dryRun: req.dryRun === true });
}
async function launcherFwOpen(req, deps = {}) {
  const rt = deps.runtime || launcherFw();
  return rt.open({ port: req.port, sources: req.sources });
}
async function launcherFwClose(req, deps = {}) {
  const rt = deps.runtime || launcherFw();
  return rt.close({ port: req.port, sources: req.sources });
}
async function launcherFwSweep(req, deps = {}) {
  const rt = deps.runtime || launcherFw();
  return rt.sweep();
}
async function binderCheckNodes(req, deps = {}) {
  const rt = deps.runtime || binderHostRt();
  return rt.check({ paths: req.paths });
}
// #70/#71: CREATE binderfs nodes host-side for an unprivileged forge (BINDER_CTL_ADD ioctl). The
// runtime re-validates every name + slot range; a bad one throws BINDER_BAD_REQUEST (clean 4xx).
async function binderEnsureNodes(req, deps = {}) {
  const rt = deps.runtime || binderHostRt();
  return rt.ensureNodes({ names: req.names });
}
// GHSA-89hw L-03: chmod 0666 the EXISTING legacy binder nodes so the container's non-root
// servicemanager can open them (it never creates nodes -- those come from the module's `devices=`).
// Replaces the old manual, self-masking chmod. The runtime re-validates each path shape.
async function binderEnsureLegacyWorldAccess(req, deps = {}) {
  const rt = deps.runtime || binderHostRt();
  return rt.ensureLegacyWorldAccess({ paths: req.paths });
}
// #81 piece 2: read-only health snapshot. instanceHealthHost re-validates container/adbPort.
async function instanceHealthSnapshot(req, deps = {}) {
  const rt = deps.runtime || instanceHealth();
  const id = await assertContainerOwned(req.container, deps); // R-02 (pre-existing): owned-only; canonical id ties the scope
  return { snapshot: await rt.snapshot({ containerId: id, adbPort: req.adbPort }) };
}
// Raw cgroup memory numbers for one instance (meminfoFix reads them from here in the walled layout,
// where the forge's own container cannot find/read the instance's cgroup). Read-only.
async function instanceMemStats(req, deps = {}) {
  const rt = deps.runtime || instanceHealth();
  const id = await assertContainerOwned(req.container, deps); // R-02: owned-only; canonical id ties the scope
  return { stats: await rt.memStats(id) };
}
// #129 follow-up: per-instance memory pressure + usage + cap for the host-side memory guard. Read-only.
async function instanceMemPressure(req, deps = {}) {
  const rt = deps.runtime || instanceHealth();
  const id = await assertContainerOwned(req.container, deps); // R-02: owned-only; canonical id ties the scope
  return { pressure: await rt.memPressure(id) };
}
// #50: raw per-process memory + packages.list + cgroup usage for one instance, read host-side (the
// walled forge has no pid:host and cannot find/read the instance's /proc or cgroup). Read-only; the
// forge groups the processes into apps itself.
async function instanceAppMemory(req, deps = {}) {
  const rt = deps.runtime || appMemoryHostRt();
  const id = await assertContainerOwned(req.container, deps); // R-02: owned-only (cmdline/smaps/uid leak otherwise)
  return await rt.collect(id);
}
// #53/#54: the scrcpy video-session server processes on the host, read host-side, SCOPED to the
// instances THIS forge owns (R-02: scanServers sees every scrcpy on the host, so the helper filters to
// owned container ids before anything crosses back to the forge -- the forge used to receive the whole
// host list and filter it itself). Read-only.
async function videoSessionScan(req, deps = {}) {
  const scan = deps.scan || videoSessions.scanServers;
  const owned = deps.ownedIds || await ownedContainerIds(deps);
  return { servers: scan().filter((s) => owned.has(s.containerId)) };
}
// #81 piece 4 (actions): reap the instance's hung adb helpers / soft-restart its system_server. The
// helper re-derives the targets host-side (never a PID from the forge) and re-validates every field.
async function instanceKillHelpers(req, deps = {}) {
  const rt = deps.runtime || instanceHealth();
  return rt.killHelpers({ containerId: req.container, adbPort: req.adbPort, minAgeMs: req.minAgeMs });
}
async function instanceRestartSystemServer(req, deps = {}) {
  const rt = deps.runtime || instanceHealth();
  return rt.restartSystemServer({ containerId: req.container });
}

// #1.6.9: (re)assert the forge->instance firewall rules on the isolated bridge. The forge passes its
// instance network name and its own container name; the host side reads the real bridge + forge IP
// from Docker (never the caller's word) and rebuilds the rules. Idempotent -- safe to call at forge
// startup and after every instance create.
async function instanceIsolationEnsure(req, deps = {}) {
  const rt = deps.runtime || instanceIso();
  const r = await rt.ensure({ networkName: req.networkName, selfContainer: req.selfContainer });
  log(`instance-isolation-ensure: net=${req.networkName}, bridge=${r.bridge}, forge=${r.forgeIp}`);
  return r;
}

// GHSA-pwxr: write one instance's fake /proc/meminfo in MEMINFO_DIR (root-owned). The volume name is
// re-validated here (never trust the caller) so it cannot escape the dir, and the content is
// size-capped. The write is IN PLACE (see the body for why a rename would freeze the container's
// bind). Because this dir is not forge-writable, the forge cannot plant a symlink in the bind source
// -- closing the TOCTOU the forge-side realpath could not.
async function meminfoWrite(req, deps = {}) {
  const io = deps.fs || fs;
  const vol = meminfoContent.assertSafeVolumeName(req.volumeName);
  if (typeof req.content !== 'string' || Buffer.byteLength(req.content, 'utf8') > meminfoContent.MAX_CONTENT_BYTES) {
    throw Object.assign(new Error('invalid meminfo content'), { code: 'MEMINFO_BAD_REQUEST' });
  }
  const dir = path.join(MEMINFO_DIR, vol);
  io.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'meminfo');
  // Write IN PLACE on the SAME inode the container bind-mounts (frozen at boot), NOT tmp+rename: a
  // rename swaps the inode out from under the bind, so the instance stays pinned to whatever it bound
  // and never sees a refresh (found live 25/12/2026: a walled instance's fake meminfo was stuck at the
  // create-time placeholder while the host file updated fine). But do NOT truncate-then-write
  // (fs.writeFileSync's O_TRUNC), which leaves a window where /proc/meminfo is EMPTY for a concurrent
  // reader (Android/lmkd). Open without O_TRUNC, overwrite from offset 0, then ftruncate to the new
  // length: the file is always old-or-new, never empty (a few hundred bytes = one write(), and Android
  // reads meminfo in one read, so no torn mix). GHSA-pwxr was about the bind source being root-owned
  // (it still is: 0644 in this root-only dir), not about rename.
  const buf = Buffer.from(req.content, 'utf8');
  const C = io.constants || fs.constants;
  const fd = io.openSync(file, C.O_WRONLY | C.O_CREAT, 0o644);
  try {
    io.writeSync(fd, buf, 0, buf.length, 0);
    io.ftruncateSync(fd, buf.length);
  } finally {
    io.closeSync(fd);
  }
  return { path: file };
}

async function meminfoCleanup(req, deps = {}) {
  const io = deps.fs || fs;
  const vol = meminfoContent.assertSafeVolumeName(req.volumeName);
  io.rmSync(path.join(MEMINFO_DIR, vol), { recursive: true, force: true });
  return {};
}

// GHSA-pwxr sandbox-assets: the static busybox the forge binds into instances must also come from a
// root-owned dir (not the old forge-writable sandbox-assets, which was a TOCTOU-able symlink source).
// The forge ships busybox inside its own image; it sends the bytes here and the helper writes them
// root-owned next to setup.sh (APPARMOR_DIR, the trusted, install-copied asset dir). Only a fixed set
// of names is accepted (never a path), the content must match its sha256, and the write is atomic.
// Idempotent: a call with no content just reports the current sha256 so the forge can skip resending.
//
// GHSA-xf7j R-01: both assets are the FIRST process in the instance and enter under the weak
// `-setup` AppArmor profile with CAP_SYS_ADMIN; setup.sh does the change_profile to the strict one.
// A compromised forge must not be able to ship bytes that never switch profiles, so the helper
// accepts ONLY content whose sha256 is pinned in helper/sandbox-asset-pins.json (root-owned, copied
// into the helper's own install dir -- the forge cannot write it). Anything else is refused. The pin
// lives beside this file; it is read fresh each call so an install-time pin update takes effect.
const SANDBOX_ASSET_NAMES = new Set(['busybox', 'wait-init.sh', 'sandbox-prepare.sh']);
function sandboxAssetPins(deps = {}) {
  const io = deps.fs || fs;
  const pinFile = deps.pinFile || path.join(__dirname, 'sandbox-asset-pins.json');
  return JSON.parse(io.readFileSync(pinFile, 'utf8'));
}
async function sandboxAssetEnsure(req, deps = {}) {
  const io = deps.fs || fs;
  const hash = deps.createHash || ((b) => require('crypto').createHash('sha256').update(b).digest('hex'));
  if (!SANDBOX_ASSET_NAMES.has(req.name)) {
    throw Object.assign(new Error(`unknown sandbox asset ${JSON.stringify(req.name)}`), { code: 'SANDBOX_BAD_REQUEST' });
  }
  // R-01: the requested hash must be the pinned one -- the forge may only deliver the trusted bytes.
  const pins = sandboxAssetPins(deps);
  const pinned = pins[req.name];
  if (!pinned) throw Object.assign(new Error(`no pinned hash for sandbox asset ${JSON.stringify(req.name)}`), { code: 'SANDBOX_BAD_REQUEST' });
  if (req.sha256 !== pinned) {
    throw Object.assign(new Error(`sandbox asset ${req.name} sha256 ${req.sha256} is not the pinned ${pinned}`), { code: 'SANDBOX_BAD_REQUEST' });
  }
  const file = path.join(APPARMOR_DIR, req.name);
  let have = null;
  try { have = hash(io.readFileSync(file)); } catch { /* absent */ }
  if (have && have === pinned) return { present: true, sha256: have };
  if (typeof req.contentB64 !== 'string') return { present: false, sha256: have }; // ask the forge to resend with content
  const buf = Buffer.from(req.contentB64, 'base64');
  if (buf.length > 8 * 1024 * 1024) throw Object.assign(new Error('sandbox asset too large'), { code: 'SANDBOX_BAD_REQUEST' });
  const got = hash(buf);
  if (got !== pinned) throw Object.assign(new Error('sandbox asset content does not match its pinned sha256'), { code: 'SANDBOX_BAD_REQUEST' });
  io.mkdirSync(APPARMOR_DIR, { recursive: true });
  const tmp = path.join(APPARMOR_DIR, `.${req.name}.tmp.${process.pid}.${Date.now()}`);
  io.writeFileSync(tmp, buf, { mode: 0o755 });
  io.renameSync(tmp, file);
  return { present: true, sha256: got, wrote: true };
}

// GHSA-qv26/c486 structural fix: prepare an unprivileged instance's mount namespace from OUTSIDE,
// before Android's init. The forge creates the container under the STRICT AppArmor profile with PID1 =
// wait-init.sh, which blocks until this op runs. Here -- root, in the HOST's AppArmor context, so NOT
// bound by the instance's strict profile -- we nsenter into the container's mount/pid/cgroup
// namespaces and run the TRUSTED sandbox-prepare.sh (the same mounts the old setup.sh did under the
// weak -setup profile, now done from outside so the instance never needs that weak window). The
// script is the helper's OWN root-owned copy (APPARMOR_DIR), fed on stdin to the in-container pinned
// busybox -- it is NEVER read from the container, where a swapped script would be arbitrary ROOT code.
// Ownership is re-validated here (same check as the proxy): we refuse to nsenter a container that is
// not this forge's, so the forge cannot point us at an arbitrary host PID.
const CONTAINER_NAME_OR_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
// GHSA-vh59 C-01 defense-in-depth: a once-guard keyed by the container's immutable Id + this boot's
// StartedAt (both from the daemon via `docker inspect`, not forge-supplied). sandbox-prepare must run
// exactly once per boot, before Android's init -- a re-invocation after boot is the attack shape (the
// instance overmounts something and tries to get the helper to run it again). The strict profile now
// makes /.redroid-forge immutable so a re-run would only re-exec the trusted bytes, but refusing the
// second call removes the attempt entirely. A restart gives a new StartedAt, so a real re-prepare is
// still allowed. In-memory is authoritative here (root process); a helper restart resets it, which is
// safe because the AppArmor immutability -- not this guard -- is the actual barrier.
const PREPARED = new Set();
async function sandboxPrepare(req, deps = {}) {
  const io = deps.fs || fs;
  const run = deps.run || execFileAsync;
  const runFds = deps.runFds || spawnStdinFds;
  const cid = req && req.containerId;
  if (typeof cid !== 'string' || !CONTAINER_NAME_OR_ID_RE.test(cid)) {
    throw Object.assign(new Error(`invalid containerId ${JSON.stringify(cid)}`), { code: 'SANDBOX_BAD_REQUEST' });
  }
  let info;
  try { info = JSON.parse(await run('docker', ['inspect', cid])); }
  catch (e) { throw Object.assign(new Error(`cannot inspect ${cid}: ${e.message}`), { code: 'SANDBOX_BAD_REQUEST' }); }
  const c = Array.isArray(info) ? info[0] : info;
  if (!c) throw Object.assign(new Error(`container ${cid} not found`), { code: 'SANDBOX_BAD_REQUEST' });
  const labels = (c.Config && c.Config.Labels) || {};
  const name = c.Name || '';
  if (!dockerProxyPolicy.ownershipOk({ labels, name }, ownOptsFrom(deps))) {
    throw Object.assign(new Error(`refusing sandbox-prepare: ${cid} is not owned by this forge`), { code: 'SANDBOX_BAD_REQUEST' });
  }
  const pid = c.State && c.State.Pid;
  if (!c.State || !c.State.Running || !Number.isInteger(pid) || pid <= 1) {
    throw Object.assign(new Error(`container ${cid} is not running (pid ${JSON.stringify(pid)})`), { code: 'SANDBOX_BAD_REQUEST' });
  }
  // O-02 -- PID-reuse TOCTOU. `docker inspect` gave us State.Pid, but between that read and the nsenter
  // the pid could be freed (PID1 exits) and reused by a host process; entering by `-t <pid>` would then
  // land in the WRONG process's namespaces and run the mount script there as root. Fix: open the
  // instance's namespace fds ONCE now (by /proc/<pid>/ns/*); a held fd refers to that exact ns instance
  // forever, so a later pid reuse cannot redirect us. We then enter via nsenter --mount=/proc/self/fd/3
  // … (the fds inherited into the child), never by pid. Opening by path still races a reuse that happens
  // before this open, so right after we verify (below) that pid <pid> really is this container.
  const fullId = c.Id || cid;
  const openSync = io.openSync ? io.openSync.bind(io) : fs.openSync;
  const closeSync = io.closeSync ? io.closeSync.bind(io) : fs.closeSync;
  // Open incrementally into a pre-declared array so a failure on the 2nd/3rd open still closes the fds
  // already opened (the `finally` below only runs for the main block).
  const nsFds = [];
  try {
    for (const n of ['mnt', 'pid', 'cgroup']) nsFds.push(openSync(`/proc/${pid}/ns/${n}`, 'r'));
  } catch (e) {
    for (const fd of nsFds) { try { closeSync(fd); } catch { /* noop */ } }
    throw Object.assign(new Error(`cannot open namespace fds for ${cid} (pid ${pid}): ${e.message}`), { code: 'SANDBOX_BAD_REQUEST' });
  }
  try {
    // Verify, AFTER pinning the fds, that pid <pid> is this container: the daemon-assigned full Id
    // appears in the pid's cgroup path. A host process that stole the pid is not in the container's
    // cgroup -> refuse. If a reuse happened before the open above, this read sees the wrong cgroup too.
    let cgroup = '';
    try { cgroup = io.readFileSync(`/proc/${pid}/cgroup`, 'utf8'); }
    catch (e) { throw Object.assign(new Error(`cannot read /proc/${pid}/cgroup for ${cid}: ${e.message}`), { code: 'SANDBOX_BAD_REQUEST' }); }
    if (!fullId || !cgroup.includes(fullId)) {
      throw Object.assign(new Error(`refusing sandbox-prepare: pid ${pid} is not in container ${cid}'s cgroup (pid reuse?)`), { code: 'SANDBOX_BAD_REQUEST' });
    }
    // C-01 once-guard: refuse a second prepare for this boot (see PREPARED above).
    const preparedSet = deps.preparedSet || PREPARED;
    const bootKey = `${fullId}:${(c.State && c.State.StartedAt) || ''}`;
    if (preparedSet.has(bootKey)) {
      throw Object.assign(new Error(`refusing sandbox-prepare: ${cid} already prepared this boot`), { code: 'SANDBOX_ALREADY_PREPARED' });
    }
    // The trusted script: the helper's OWN root-owned copy, never the container's bind.
    const scriptPath = path.join(APPARMOR_DIR, instanceSandbox.PREPARE_FILE);
    let script;
    try { script = io.readFileSync(scriptPath, 'utf8'); }
    catch (e) { throw new Error(`sandbox-prepare.sh not readable at ${scriptPath}: ${e.message}`); }
    // Enter via the HELD ns fds (passed as fd 3/4/5 -> /proc/self/fd/3…), not `-t <pid>` -- pid-reuse
    // proof. The script goes to the in-container pinned busybox on stdin.
    const nsArgs = ['--mount=/proc/self/fd/3', '--pid=/proc/self/fd/4', '--cgroup=/proc/self/fd/5', '--', instanceSandbox.C_BUSYBOX, 'sh'];
    try {
      const { stderr } = await runFds('nsenter', nsArgs, script, nsFds);
      preparedSet.add(bootKey);
      return { prepared: true, pid, stderr: (stderr || '').trim().slice(-2000) };
    } catch (e) {
      throw new Error(`sandbox-prepare nsenter failed for ${cid} (pid ${pid}): ${e.message}${e.stderr ? ` -- ${String(e.stderr).trim().slice(-2000)}` : ''}`);
    }
  } finally {
    for (const fd of nsFds) { try { closeSync(fd); } catch { /* noop */ } }
  }
}

const OPS = {
  ping: async () => ({ version: VERSION }),
  'sandbox-prepare': sandboxPrepare,
  'apply-limits': applyLimits,
  'load-apparmor': loadApparmor,
  'fwknopd-ensure': fwknopdEnsure,
  'fw-require-knock': fwRequireKnock,
  'fw-unrequire-knock': fwUnrequireKnock,
  'fw-open-adb': fwOpenAdb,
  'fw-state': fwState,
  'fw-status': fwStatus,
  'fw-detect-foreign': fwDetectForeign,
  'fw-detect-bypassing': fwDetectBypassing,
  'self-update-context': selfUpdateContext,
  'self-update-status': selfUpdateStatus,
  'self-update-start': selfUpdateStart,
  'self-update-running': selfUpdateRunning,
  'forge-republish': forgeRepublish,
  'kmod-ensure': kmodEnsure,
  'kmod-reload': kmodReload,
  'hwsim-list': hwsimList,
  'hwsim-claim': hwsimClaim,
  'hwsim-release': hwsimRelease,
  'hwsim-reset-stale-iface': hwsimResetStaleIface,
  'hwsim-neigh-probe': hwsimNeighProbe,
  'host-sysctl-enforce': hostSysctlEnforce,
  'launcher-fw-open': launcherFwOpen,
  'launcher-fw-close': launcherFwClose,
  'launcher-fw-sweep': launcherFwSweep,
  'binder-check-nodes': binderCheckNodes,
  'binder-ensure-nodes': binderEnsureNodes,
  'binder-ensure-legacy-access': binderEnsureLegacyWorldAccess,
  'instance-health-snapshot': instanceHealthSnapshot,
  'instance-mem-stats': instanceMemStats,
  'instance-mem-pressure': instanceMemPressure,
  'instance-app-memory': instanceAppMemory,
  'video-session-scan': videoSessionScan,
  'instance-kill-helpers': instanceKillHelpers,
  'instance-restart-system-server': instanceRestartSystemServer,
  'instance-isolation-ensure': instanceIsolationEnsure,
  'meminfo-write': meminfoWrite,
  'meminfo-cleanup': meminfoCleanup,
  'sandbox-asset-ensure': sandboxAssetEnsure,
};

async function handle(reqRaw) {
  let req;
  try { req = JSON.parse(reqRaw); } catch { return { ok: false, error: 'malformed JSON request' }; }
  const op = req && req.op;
  if (!Object.prototype.hasOwnProperty.call(OPS, op)) return { ok: false, error: `unknown op ${JSON.stringify(op)}` };
  try {
    const result = await OPS[op](req);
    return { ok: true, ...result };
  } catch (e) {
    if (e instanceof BadRequest || e.code === 'FW_BAD_REQUEST' || e.code === 'SU_BAD_REQUEST' || e.code === 'SU_RUNNING' || e.code === 'KMOD_BAD_REQUEST' || e.code === 'LFW_BAD_REQUEST' || e.code === 'BINDER_BAD_REQUEST' || e.code === 'IH_BAD_REQUEST' || e.code === 'ISO_BAD_REQUEST' || e.code === 'MEMINFO_BAD_REQUEST' || e.code === 'SANDBOX_BAD_REQUEST' || e.code === 'OWNERSHIP_DENIED') return { ok: false, error: e.message };
    log(`op ${op} failed: ${e.message}${e.stderr ? ` -- ${e.stderr}` : ''}`);
    return { ok: false, error: `op failed: ${e.message}` };
  }
}

function startServer({ socketPath = SOCKET_PATH } = {}) {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  const server = net.createServer((conn) => {
    let buf = '';
    conn.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      // eslint-disable-next-line no-cond-assign
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        handle(line).then((resp) => conn.write(`${JSON.stringify(resp)}\n`)).catch(() => {});
      }
    });
    conn.on('error', () => {});
  });
  server.listen(socketPath, () => {
    try { fs.chmodSync(socketPath, 0o660); } catch { /* best effort */ }
    log(`listening on ${socketPath} (version ${VERSION})`);
  });
  return server;
}

// Colon- or comma-separated env list -> array of non-empty entries.
function envList(name) {
  return String(process.env[name] || '').split(/[:,]/).map((s) => s.trim()).filter(Boolean);
}

// Start the Docker filtering proxy iff a listen path is configured. Returns the proxy or null.
function startDockerProxy() {
  const listenPath = process.env.REDROID_FORGE_DOCKER_PROXY_SOCK;
  if (!listenPath) return null;
  // The networks an instance may be attached to: the proxy's own env, else the forge's configured
  // instance network (GHSA-7g32 A-02). bridge/none/default are always fine; any OTHER named network
  // must be on this list.
  const allowedNetworks = envList('REDROID_FORGE_DOCKER_PROXY_NETWORKS');
  const instNet = (process.env.REDROID_FORGE_INSTANCE_NETWORK || '').trim();
  if (!allowedNetworks.length && instNet) allowedNetworks.push(instNet);
  // The seccomp profile the proxy pins SecurityOpt to (GHSA-7g32 A-01). Read from the TRUSTED sandbox
  // assets dir (the same read-only, git-/image-provided backend/assets/instance-sandbox the helper
  // loads the AppArmor profiles from), NOT the runtime-materialised sandbox-assets dir -- that one is
  // forge-writable, so pinning to it would let a compromised forge rewrite both the profile it sends
  // AND the baseline, defeating the pin. The proxy IS the walled posture, so it runs with
  // requireProfilePin=true: if this profile is unreadable the proxy FAILS CLOSED (refuses a custom
  // seccomp/apparmor it cannot verify) rather than degrade to the unconfined denylist (GHSA-9xp8
  // R-01). That stops instance creates until the operator fixes it -- a loud, safe failure.
  // GHSA-qv26/c486 structural fix: instances now enter directly under the STRICT profile (no -setup
  // window), so the proxy pins SecurityOpt apparmor to that. A deployment env override still wins.
  const expectedApparmor = process.env.REDROID_FORGE_INSTANCE_APPARMOR_PROFILE || instanceSandbox.PROFILE_STRICT;
  let expectedSeccomp = null;
  const trustedAssetsDir = process.env.REDROID_FORGE_HELPER_APPARMOR_DIR;
  if (trustedAssetsDir) {
    try { expectedSeccomp = fs.readFileSync(path.join(trustedAssetsDir, instanceSandbox.SECCOMP_FILE), 'utf8'); }
    catch { /* fall through to the error */ }
  }
  if (!expectedSeccomp) {
    log('docker-proxy: ERROR instance seccomp profile not readable -- FAILING CLOSED: a custom SecurityOpt seccomp/apparmor will be refused, so instance creates will fail until REDROID_FORGE_HELPER_APPARMOR_DIR holds the instance assets');
  }
  // GHSA-c486: only the pinned root-owned asset may be bound over the launcher paths (busybox /
  // setup.sh, which PID1 runs before the change_profile). The source is the SAME root-owned asset dir
  // the helper writes busybox/setup.sh into (REDROID_FORGE_HELPER_APPARMOR_DIR). Without this the forge
  // could bind its own-content meminfo file over setup.sh. If the dir is unknown the map is empty and
  // the proxy fails closed on any launcher bind.
  const launcherBindSources = trustedAssetsDir ? {
    [instanceSandbox.C_BUSYBOX]: path.join(trustedAssetsDir, 'busybox'),
    [instanceSandbox.C_WAITINIT]: path.join(trustedAssetsDir, instanceSandbox.WAITINIT_FILE),
  } : {};
  const proxy = createDockerProxy({
    realSocketPath: process.env.REDROID_FORGE_DOCKER_REAL_SOCK || '/var/run/docker.sock',
    listenPath,
    allowedBindPrefixes: envList('REDROID_FORGE_DOCKER_PROXY_BIND_PREFIXES'),
    allowedVolumePrefixes: envList('REDROID_FORGE_DOCKER_PROXY_VOLUME_PREFIXES'),
    ownerId: process.env.REDROID_FORGE_DOCKER_PROXY_OWNER_ID || '',
    // Transition only: container-name prefixes accepted as ownership for containers created before
    // the label existed (e.g. right after an upgrade, until the migrator stamps them).
    allowedNamePrefixes: envList('REDROID_FORGE_DOCKER_PROXY_NAME_PREFIXES'),
    allowedNetworks,
    expectedSeccomp,
    expectedApparmor,
    launcherBindSources,
    requireProfilePin: true, // the proxy is the walled posture: never silently skip the profile pin
    log: (m) => log(`docker-proxy: ${m}`),
  });
  proxy.start()
    .then(() => { try { fs.chmodSync(listenPath, 0o660); } catch { /* best effort */ } })
    .catch((e) => log(`docker-proxy failed to start: ${e.message}`));
  return proxy;
}

module.exports = {
  applyLimits, loadApparmor, handle, startServer, startDockerProxy, envList, VERSION, SANDBOX_ID_RE, CPUSET_RE, APPARMOR_PROFILES,
  meminfoWrite, meminfoCleanup, sandboxAssetEnsure, sandboxPrepare, instanceHealthSnapshot, instanceMemStats, instanceMemPressure, instanceAppMemory, videoSessionScan,
  fwknopdEnsure, fwRequireKnock, fwUnrequireKnock, fwOpenAdb, fwState, fwStatus, fwDetectForeign, fwDetectBypassing,
  helperAdbRange, hostIpv4s,
  hwsimClaim, kmodReload, // GHSA-89hw M-01/M-02 (exported for tests)
};

// GHSA-9xp8 R-02: the out-of-checkout relocation + hardened unit only exist when the helper was
// installed with helper/install-helper.sh (which sets REDROID_FORGE_HELPER_INSTALL_DIR and runs the
// code from a root-owned dir under ProtectSystem=strict). If we are running straight from the forge
// checkout (a .git next to us) or without that env, the code root runs is forge-writable -- say so
// loudly at startup so it is not a silent downgrade.
function warnIfNotHardened() {
  const installed = (process.env.REDROID_FORGE_HELPER_INSTALL_DIR || '').trim();
  let inCheckout = false;
  try { inCheckout = fs.existsSync(path.join(__dirname, '..', '.git')); } catch { /* ignore */ }
  if (!installed || inCheckout) {
    log('WARNING not installed via helper/install-helper.sh'
      + (inCheckout ? ' (running from a git checkout -- the code root runs is forge-writable)' : '')
      + (!installed ? ' (REDROID_FORGE_HELPER_INSTALL_DIR unset -- no out-of-checkout relocation / ProtectSystem)' : '')
      + ' -- the walled-mode hardening (GHSA-7g32 A-03) is NOT in effect; install with install-helper.sh');
  }
}

if (require.main === module) { warnIfNotHardened(); startServer(); startDockerProxy(); }
