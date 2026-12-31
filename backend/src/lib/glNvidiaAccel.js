'use strict';

const fs = require('fs');
const net = require('net');

// Host-side counterpart of the "gl-nvidia" module (real 3D acceleration on NVIDIA hosts via the
// GL / virgl / vtest path -- see backend/src/modules/gl-nvidia/README.md and redroid-nvidia's
// docs/GL-NVIDIA.md). Shape mirrors venus3dAccel.js exactly -- the ONLY differences are the host
// socket filename (this module's daemon speaks the GL/vtest protocol, not Venus) and the daemon
// this file expects behind it. Like venus3dAccel/nvencAccel, this backend never spawns the
// daemon: the virgl_test_server links against the real NVIDIA userspace GL driver, which this
// backend's Alpine/musl image cannot be relied on to dlopen(). It runs as its own systemd unit on
// the host; this file only ever CONNECTS to its socket.
//
// Reuses nvenc's own host directory (REDROID_FORGE_NVENC_DIR, default /dev/nvenc-helper) rather
// than introducing a third one -- the same directory already holds nvenc's SCM socket and
// venus3d's venus.sock; this module's virgl-gl.sock sits alongside them. Each is bind-mounted into
// the guest at its own fixed path (see daemonBind() below).
const GL_ROOT = process.env.REDROID_FORGE_NVENC_DIR || '/dev/nvenc-helper';
const SOCKET_FILENAME = 'virgl-gl.sock';
const HOST_SOCKET_PATH = `${GL_ROOT}/${SOCKET_FILENAME}`;

// The guest-side path is the same /vendor/venus.sock venus3d uses -- not because this is Venus,
// but because the guest socket destination is dictated by the same two facts venus3dAccel.js
// documents: (1) a single-file bind under /dev or /tmp does NOT survive Android's init remounting
// both as fresh tmpfs during boot, so the socket must be bound under /vendor (the real vendor
// partition Docker backs, not remounted); (2) the guest's Mesa reads the socket location from the
// `mesa.vtest.socket.name` property (set by this module's prop .rc) / the VTEST_SOCKET_NAME env,
// both pointed at this same fixed path. Keeping the guest path identical to venus3d's also means
// the two 3D modes are mutually exclusive by construction (both want /vendor/venus.sock), which is
// correct: a guest runs the GL path OR the Venus path, never both.
const GUEST_SOCKET_PATH = '/vendor/venus.sock';

function socketAnswers(socketPath = HOST_SOCKET_PATH, timeoutMs = 1000) {
  return new Promise((resolve) => {
    if (!fs.existsSync(socketPath)) { resolve(false); return; }
    const c = net.connect(socketPath);
    const done = (ok) => { c.destroy(); resolve(ok); };
    c.setTimeout(timeoutMs, () => done(false));
    c.on('connect', () => done(true));
    c.on('error', () => done(false));
  });
}

// Stage 5 (moduleRunner.js): never starts a process of its own, same reasoning as
// venus3dAccel/nvencAccel -- a clear, actionable error instead of letting instance creation
// proceed with no real GL renderer behind it (a vague boot-time crash later, in the guest).
async function ensureHostInfraReady() {
  if (await socketAnswers()) return;
  throw new Error(
    `No GL/virgl_test_server daemon answers at ${HOST_SOCKET_PATH}. Install it as a systemd `
    + 'service (see backend/native/gl-nvidia-daemon/README.md) and start it on the HOST, not '
    + 'inside this container. It must run with --multi-clients --use-egl-surfaceless and '
    + `--socket-path ${HOST_SOCKET_PATH}.`,
  );
}

// Docker bind "<virgl-gl.sock on the host>:/vendor/venus.sock" -- a single-file bind (not a
// directory, unlike nvencAccel's own daemonBind()), since the guest-side path is fixed.
function daemonBind() {
  return `${HOST_SOCKET_PATH}:${GUEST_SOCKET_PATH}`;
}

module.exports = {
  GL_ROOT, HOST_SOCKET_PATH, GUEST_SOCKET_PATH, socketAnswers, ensureHostInfraReady, daemonBind,
};
