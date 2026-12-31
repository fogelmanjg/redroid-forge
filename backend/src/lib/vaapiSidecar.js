'use strict';

// The shared VA-API daemon in its OWN container (#44, after 1.0.0).
//
// Why: the daemon used to be a child process of the app container. Recreating that container
// (any update or rebuild) killed it, the hardware encoder inside Android lost its socket, and
// every open scrcpy session dropped. Two forges on one host that share the default socket path
// (no REDROID_FORGE_VAAPI_DIR of their own) also share the daemon, so one forge's update could
// cut the other's sessions too.
//
// Now the app creates a long-lived sibling container, through the Docker socket, from its own
// image: it runs only the daemon, with `restart: unless-stopped` (Docker relaunches it if it
// crashes, replacing the in-process supervision), and it is NOT tied to the app container's
// lifecycle. On every start the app compares a fingerprint of the daemon (binary + the libraries
// it was built against + the env it reads) with the label of the running container: same
// fingerprint -> it is reused and open sessions survive the update; different -> it is
// recreated, which is the one case where sessions still drop, because the daemon really changed.
//
// Requires REDROID_FORGE_SELF_CONTAINER (set in docker-compose.yml) to find the app's own image.
// Without it (tests, running the backend outside Docker, old compose files) hwAccel.js keeps the
// previous in-process daemon.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const LABEL_ROLE = 'redroid-forge.role';
const LABEL_FINGERPRINT = 'redroid-forge.vaapi.fingerprint';
const LABEL_OWNER = 'redroid-forge.vaapi.owner';
const LABEL_SOCKET = 'redroid-forge.vaapi.socket';
const ROLE = 'vaapi-daemon';

// Env the daemon reads (redroid-hwenc's tier5-vaapi-daemon: every getenv() in it). Only these are
// passed to its container, and they are part of the fingerprint: changing one in .env recreates it.
const DAEMON_ENV_RE = /^(REDROID_FORGE_(ENCODE_|HWDEC_|DRM_NODE$)|REDROID_VAAPI_|LIBVA_)/;

function daemonEnv(env, overrides = {}) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (DAEMON_ENV_RE.test(k) && v !== undefined) out[k] = String(v);
  for (const [k, v] of Object.entries(overrides)) if (v !== undefined && v !== null) out[k] = String(v);
  return out;
}

// One container per socket path: the default path gets the plain name; a forge with its own
// REDROID_FORGE_VAAPI_DIR (scenario runner) gets its own container too.
function containerNameFor(vaapiRoot) {
  if (vaapiRoot === '/dev/vaapi-helper') return 'redroid-forge-vaapi';
  return `redroid-forge-vaapi-${crypto.createHash('sha256').update(vaapiRoot).digest('hex').slice(0, 8)}`;
}

// Bumped whenever the container's own shape changes (devices, privileges, mounts), so that an
// existing daemon container is replaced once by the new shape even though the daemon itself did
// not change. 2 = GPU render nodes only instead of privileged (#61).
const CONTAINER_SPEC_VERSION = 2;

// Hash of the daemon binary, of the FFmpeg/libva libraries next to it, of its env and of the
// container shape. NOT the app image id: that changes on every rebuild, and reusing the daemon
// across rebuilds is the point.
function fingerprint({ binPath, libPaths = [], env, nvidia = false, readFile = fs.readFileSync, spec = CONTAINER_SPEC_VERSION }) {
  const h = crypto.createHash('sha256');
  h.update(`spec${spec}\0`);
  // The NVIDIA runtime changes the container's config (runtime + injected libs/devices), so a
  // sidecar created without it must not be "reused" once this host wants it, and vice versa.
  h.update(`nvidia${nvidia ? 1 : 0}\0`);
  h.update(readFile(binPath));
  for (const p of [...libPaths].sort()) {
    h.update(`\0${path.basename(p)}\0`);
    try { h.update(readFile(p)); } catch { h.update('missing'); }
  }
  for (const k of Object.keys(env).sort()) h.update(`\0${k}=${env[k]}`);
  return h.digest('hex').slice(0, 32);
}

// The shared libraries the daemon was built against and that come from this project's own build
// (the LGPL FFmpeg stage); Alpine's own libva/mesa are left out on purpose (an Alpine package bump
// alone should not cut sessions).
function daemonLibPaths(dir = '/usr/lib', readdir = fs.readdirSync) {
  try {
    return readdir(dir).filter((f) => /^lib(avcodec|avutil)\.so/.test(f)).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

// The GPU device nodes the daemon gets (#61): every DRM render node of the host, plus the node
// REDROID_FORGE_DRM_NODE points to if it is set and lives elsewhere. Nothing else of the host.
function gpuDevices(env = process.env, readdir = fs.readdirSync, dir = '/dev/dri') {
  let nodes = [];
  try {
    nodes = readdir(dir).filter((f) => /^renderD\d+$/.test(f)).map((f) => path.join(dir, f));
  } catch { /* no /dev/dri: the daemon will report it cannot open the GPU */ }
  const forced = env.REDROID_FORGE_DRM_NODE;
  if (forced && !nodes.includes(forced)) nodes.push(forced);
  return nodes.sort();
}

// Pure decision (tested): what to do with the daemon container given what is on the host now.
//   container: null, or { running, fingerprint, owner } from its labels/state
//   socketAnswers: someone listens on the socket path right now
//   mine: this app's fingerprint; me: this app's container name
// Returns 'reuse' | 'adopt' | 'replace' | 'create' | 'adopt-legacy'.
function decide({ container, socketAnswers, mine, me }) {
  if (!container) {
    // A daemon without a container of its own: an older forge's in-process one. Adopted, never
    // replaced (unlinking its socket would leave it running but unreachable) -- same rule as before.
    return socketAnswers ? 'adopt-legacy' : 'create';
  }
  if (!container.running) return 'replace';
  if (container.fingerprint === mine) return 'reuse';
  // Running a different daemon: replace it only if this forge created it (an update of this
  // forge). Another forge's (e.g. prod while this is dev) is adopted, never replaced from here.
  return container.owner === me ? 'replace' : 'adopt';
}

function describe(info) {
  if (!info) return null;
  const labels = (info.Config && info.Config.Labels) || {};
  return {
    id: info.Id,
    running: Boolean(info.State && info.State.Running),
    pid: (info.State && info.State.Pid) || null,
    startedAt: (info.State && info.State.StartedAt) || null,
    fingerprint: labels[LABEL_FINGERPRINT] || null,
    owner: labels[LABEL_OWNER] || null,
  };
}

function createSidecar(docker) {
  async function inspectByName(name) {
    try {
      return describe(await docker.getContainer(name).inspect());
    } catch (e) {
      if (e.statusCode === 404) return null;
      throw e;
    }
  }

  async function selfImage(selfName) {
    const info = await docker.getContainer(selfName).inspect();
    return info.Image;
  }

  // Stops (waiting for it to really exit: two VA-API encode sessions open at once can hang some
  // GPUs, see hwAccel.restartDaemonWithCurrentSettings) and removes it.
  async function remove(name) {
    const c = docker.getContainer(name);
    try { await c.stop({ t: 5 }); } catch (e) { if (e.statusCode !== 304 && e.statusCode !== 404) throw e; }
    try { await c.remove({ force: true }); } catch (e) { if (e.statusCode !== 404) throw e; }
  }

  async function create({ name, image, binPath, vaapiRoot, socketPath, env, fp, owner, devices = [], nvidia = false }) {
    // NVIDIA hardware decode goes through nvidia-vaapi-driver, which needs the /dev/nvidia* nodes AND
    // the host's NVIDIA userspace (libcuda/libnvcuvid, exact driver version). Those are injected by
    // the NVIDIA Container Runtime, not by the plain render-node device the AMD/Intel path uses.
    // Only reached on an NVIDIA host where that runtime exists (the caller checks hasRuntime first).
    // Still not Privileged / no-new-privileges: the runtime adds exactly the GPU access it needs.
    const nvidiaEnv = nvidia
      ? { NVIDIA_VISIBLE_DEVICES: 'all', NVIDIA_DRIVER_CAPABILITIES: 'video,compute,utility' }
      : {};
    const c = await docker.createContainer({
      name,
      Image: image,
      Entrypoint: [binPath],
      Cmd: [],
      Env: Object.entries({ ...env, ...nvidiaEnv, REDROID_FORGE_VAAPI_SOCKET: socketPath }).map(([k, v]) => `${k}=${v}`),
      Labels: {
        [LABEL_ROLE]: ROLE,
        [LABEL_FINGERPRINT]: fp,
        [LABEL_OWNER]: owner,
        [LABEL_SOCKET]: socketPath,
      },
      HostConfig: {
        // Only the GPU render nodes (#61): the daemon opens a render node and nothing else of the
        // host. No privileges, no capabilities beyond Docker's defaults. On NVIDIA the Container
        // Runtime adds the /dev/nvidia* nodes and the driver libs on top of this.
        Privileged: false,
        ...(nvidia ? { Runtime: 'nvidia' } : {}),
        Devices: devices.map((d) => ({ PathOnHost: d, PathInContainer: d, CgroupPermissions: 'rw' })),
        SecurityOpt: ['no-new-privileges:true'],
        Binds: [`${vaapiRoot}:${vaapiRoot}`],
        NetworkMode: 'none',
        RestartPolicy: { Name: 'unless-stopped' },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      },
    });
    await c.start();
    return c.id;
  }

  // Is a named Docker runtime (e.g. 'nvidia') registered on this host? Used to tell an NVIDIA host
  // that can do VA-API decode from one that is missing nvidia-container-toolkit, so the failure is a
  // clear message instead of an opaque createContainer error.
  async function hasRuntime(name) {
    try {
      const info = await docker.info();
      return Boolean(info && info.Runtimes && info.Runtimes[name]);
    } catch {
      return false;
    }
  }

  // Follows the daemon's output into the app's own log (forge.log), as when it was a child.
  async function followLogs(name, onLine, sinceSec) {
    const c = docker.getContainer(name);
    const stream = await c.logs({ stdout: true, stderr: true, follow: true, since: sinceSec });
    const { PassThrough } = require('stream');
    const out = new PassThrough();
    const err = new PassThrough();
    docker.modem.demuxStream(stream, out, err);
    const lines = (s, isErr) => s.on('data', (d) => {
      for (const l of d.toString().split('\n')) if (l.trim()) onLine(l.trim(), isErr);
    });
    lines(out, false);
    lines(err, true);
    return stream;
  }

  return { inspectByName, selfImage, remove, create, followLogs, hasRuntime };
}

module.exports = {
  createSidecar, decide, fingerprint, daemonEnv, daemonLibPaths, containerNameFor, describe, gpuDevices,
  CONTAINER_SPEC_VERSION,
  LABEL_FINGERPRINT, LABEL_OWNER, LABEL_ROLE, LABEL_SOCKET, ROLE,
};
