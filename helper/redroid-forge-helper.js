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
const path = require('path');
const { execFile } = require('child_process');
// Pure functions only (slicePath, limitValues) -- same code the forge and its tests use, so the
// slice path and the cgroup-v2 values can never drift between the two sides.
const instanceCgroup = require('../backend/src/lib/instanceCgroup');

const VERSION = 1;
const SOCKET_PATH = process.env.REDROID_FORGE_HELPER_SOCK || '/run/redroid-forge/helper.sock';
// Where the two instance AppArmor profiles live on the host. Install copies them next to the
// helper; dev points this at the repo's assets dir.
const APPARMOR_DIR = process.env.REDROID_FORGE_HELPER_APPARMOR_DIR
  || path.join(__dirname, '..', 'backend', 'assets', 'instance-sandbox');

// --- validation (every request is re-checked here, the caller is never trusted) ---
const SANDBOX_ID_RE = /^[0-9a-f]{6,32}$/;           // hex, no dashes (instanceCgroup.slicePath relies on it)
const CPUSET_RE = /^[0-9]+(-[0-9]+)?(,[0-9]+(-[0-9]+)?)*$/;
const MEMORY_MB_MAX = 131072;                        // 128 GiB ceiling -- a sane upper bound, not a policy
const APPARMOR_PROFILES = ['redroid-forge-instance-setup', 'redroid-forge-instance'];
const APPARMOR_FILES = { // profile name -> the ONLY file this helper will load it from
  'redroid-forge-instance': 'redroid-forge-instance.apparmor',
  'redroid-forge-instance-setup': 'redroid-forge-instance.apparmor', // both profiles live in one file
};

function log(msg) { process.stdout.write(`[redroid-forge-helper] ${msg}\n`); }

class BadRequest extends Error {}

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
  // instanceCgroup owns the slice path + the cgroup-v2 values (same code the forge/tests use);
  // this writer adds the numeric-value guard and does the real write, as root, on the host.
  const write = async (abs, value) => {
    if (!abs.endsWith('cpuset.cpus')) assertNumericCgroupValue(value, abs);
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

const OPS = {
  ping: async () => ({ version: VERSION }),
  'apply-limits': applyLimits,
  'load-apparmor': loadApparmor,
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
    if (e instanceof BadRequest) return { ok: false, error: e.message };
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

module.exports = { applyLimits, loadApparmor, handle, startServer, VERSION, SANDBOX_ID_RE, CPUSET_RE, APPARMOR_PROFILES };

if (require.main === module) startServer();
