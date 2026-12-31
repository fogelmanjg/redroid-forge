# gl-nvidia-daemon

The host-side half of the **gl-nvidia** module (real 3D acceleration on NVIDIA hosts via the
GL / virgl / vtest path — the maintained successor to the `venus3d` Venus/Vulkan daemon). It is a
patched `virgl_test_server` (plus the `libvirglrenderer.so.1` it links against) that speaks the
**vtest** protocol to the guest's Mesa **virgl** Gallium driver
(`backend/src/modules/gl-nvidia/README.md`'s own guest artifacts) and renders on NVIDIA's real GL
stack. The guest dials this over a unix socket instead of talking to a real virtio-gpu device
(there is none in this container architecture); this process is the thing that actually calls into
NVIDIA's driver on its behalf.

## Why this is not something this backend spawns itself

Same reasoning as `backend/native/venus3d-daemon/README.md` and `nvenc-daemon/README.md`: this
backend's own image is Alpine/musl, and this daemon links against the real NVIDIA userspace GL
stack (EGL/GL), which a musl process cannot be relied on to load. It runs as its own systemd unit
on the host; `backend/src/lib/glNvidiaAccel.js` only ever connects to its socket
(`ensureHostInfraReady`, not `ensureDaemonRunning`).

## Where the binary comes from

This daemon is **not built from source in this repo**. It is the patched upstream virglrenderer
fork — upstream `virglrenderer` plus:

- the **vtest dma-buf import** extension (`VCMD_RESOURCE_IMPORT_EGLIMAGE`, `VCMD_RESOURCE_ALLOC_GPU`),
  so the host can see the guest's graphics buffers, and
- **fix B ("sampler-shadow")**, which makes NVIDIA render into *and* sample those buffers despite
  its symmetric foreign-LINEAR dma-buf EGLImage limitation (the black-screen root cause).

Both the full build recipe (against virglrenderer `a000871c`, SONAME `libvirglrenderer.so.1.11.0`)
and **validated prebuilt binaries** live in
[`redroid-nvidia/patches/virglrenderer-gl/`](https://github.com/fogelmanjg/redroid-nvidia) — see
its `README.md` and `redroid-nvidia/docs/GL-NVIDIA.md` for the architecture, the root cause, the
fix, and the known performance limits.

Provide two files from there (or from your own build):

- `virgl_test_server`
- `libvirglrenderer.so.1` (i.e. `libvirglrenderer.so.1.11.0`, symlinked/named so the binary's
  `NEEDED libvirglrenderer.so.1` resolves next to it via `LD_LIBRARY_PATH`)

## Install

From a checkout of `redroid-nvidia` on the **host**, as root:

```
host/gl-daemon/install.sh
```

It copies the prebuilt binaries to `/opt/redroid-nvidia/gl-daemon`, checks their libraries, and
enables `gl-nvidia-daemon.service`. The unit starts before Docker on purpose: if an instance starts
while the socket is missing, Docker creates a directory with that name and no `gl-nvidia` instance
can start until it is removed (the unit also removes it). To install by hand, use
`gl-nvidia-daemon.service.example`, the same unit.

The daemon runs with `--multi-clients` (one `fork()` per guest GL connection — the app and
SurfaceFlinger are different forks, each with its own GL context), `--use-egl-surfaceless` (no
display server on the host), `--rendernode /dev/dri/renderD128`, and
`--socket-path <REDROID_FORGE_NVENC_DIR>/virgl-gl.sock` (default `/dev/nvenc-helper/virgl-gl.sock`).
That socket is what `glNvidiaAccel.js` bind-mounts into each instance at `/vendor/venus.sock`.

The doctor page (`HW acceleration (gl-nvidia, NVIDIA 3D)`) surfaces whether the socket answers and,
if not, the exact unit to create.

## Relationship to the venus3d daemon

The two are independent host daemons on different sockets (`virgl-gl.sock` vs `venus.sock`) and can
coexist. A single **instance**, however, uses one or the other, never both (the modules are
mutually exclusive — see `moduleGate.js`). `nvenc_scm_daemon` (hardware H.264 encode) is a separate
sibling again, on its own socket in the same `/dev/nvenc-helper` directory.
