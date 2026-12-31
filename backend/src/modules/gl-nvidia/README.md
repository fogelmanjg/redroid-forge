# gl-nvidia module

Real 3D acceleration on NVIDIA hosts via the **GL / virgl / vtest** path — the maintained
successor to the `venus3d` (Venus/Vulkan) module. On NVIDIA, `gpuMode=host` cannot boot natively
(Mesa's GBM has no driver-table entry for NVIDIA's proprietary stack), so this module routes the
guest's **OpenGL** (Mesa's `virgl` Gallium driver, `mesa.gallium.driver=virpipe`) over a unix
socket to a host-side `virgl_test_server` that renders on the real NVIDIA driver.

Validated end to end, together with `nvenc` and `hwdec`, on an **RTX 4060** and a **GTX 1050 Ti** (Debian 13,
Android 15, 31/12/2026): clean 3D in real games, where `venus3d` stalled on RTX-4060 driver-level bugs. The architecture, the black-screen root
cause and the "sampler-shadow" fix (fix B) are documented in
[`redroid-nvidia/docs/GL-NVIDIA.md`](https://github.com/fogelmanjg/redroid-nvidia).

## Pieces

- **Host daemon** — the patched `virgl_test_server` (dma-buf import + fix B). Runs on the host as
  its own systemd unit; see `backend/native/gl-nvidia-daemon/README.md`. `glNvidiaAccel.js` only
  connects to its socket.
- **Guest driver** — the built Mesa `virgl` GL driver, injected into the instance's `/vendor` at
  stage 4 by `glNvidiaService.js`. Set `REDROID_FORGE`'s `REDROID_GL_NVIDIA_ARTIFACTS_DIR` to the
  folder that holds the built `.so` files (there is no default, same policy as the other hardware
  modules). Build recipe: `redroid-nvidia/patches/mesa-gl/`.

### Guest artifacts expected under `REDROID_GL_NVIDIA_ARTIFACTS_DIR`

Both ABIs (`lib64/` and `lib/`):

- `libEGL_mesa.so`, `libGLESv2_mesa.so`, `libGLESv1_CM_mesa.so` — the Android Mesa EGL/GLES impl
- `libgallium_dri.so` — the megadriver carrying the `virgl` Gallium driver
- `libdrm.so` — dependency not shipped unversioned by the stock image
- `gralloc.minigbm.so` — the minigbm build with the NVIDIA backend (replaces the stock
  `hw/gralloc.cros.so`, keeping a `.orig`)
- **Android 15 only:** `libminigbm_gralloc.so`, `libdmabufheap.so`

(An `android11/` subfolder under the artifacts dir is reserved for a future Android-11 build — the
GL path has only been validated on Android 15 so far; see the manifest's `compatibleCon`.)

## What it changes in the guest (`glNvidiaService.js`)

- Injects the files above into `/vendor`; replaces `hw/gralloc.cros.so` with the minigbm build.
- Patches `/vendor/bin/gpu_config.sh` with an `nvidia-drm` case: `ro.hardware.egl=mesa`,
  `ro.hardware.gralloc=cros`, `debug.renderengine.backend=skiaglthreaded` (SurfaceFlinger's
  RenderEngine on the Skia **GL** backend, not Vulkan), and makes `gpu_setup_host`'s gralloc line
  conditional so it does not clobber `cros` back to `gbm`.
- Installs `/vendor/etc/init/gl-nvidia-props.rc` (`on early-boot`): `mesa.gallium.driver=virpipe`,
  `mesa.vtest.socket.name=/vendor/venus.sock`, the `no-kms-swrast` guards, the Skia GL backend.
- Adds `setenv VTEST_SOCKET_NAME /vendor/venus.sock` to `surfaceflinger.rc` and the legacy
  `graphics.allocator@2.0` service `.rc` (the same shared minigbm/vtest consumers `venus3d` patches)
  — **no** `VN_DEBUG` (that is Venus-only).
- `prepareCreate` (stage 3) binds the daemon socket (`virgl-gl.sock` → `/vendor/venus.sock`) and
  adds `androidboot.redroid_gpu_node=/dev/dri/renderD128`.

Most of this is intentionally identical to `venus3dService.js` (gralloc replacement, the allocator
service, `libdrm`, the Android-15 split-build extras) — the GL and Venus paths share minigbm's
`nvidia_venus.c` for buffer allocation. The differences are only the guest driver files, the
properties, and the socket.

## Mutual exclusion with venus3d

`gl-nvidia` and `venus3d` both drive `gpuMode=host` and bind the daemon socket onto the same guest
path (`/vendor/venus.sock`), so they cannot share an instance. `gl-nvidia`'s manifest declares
`compatibleCon.conflictaCon: ["venus3d"]`; `moduleGate.check` rejects the pair (409). In the
create/configure UI only `gl-nvidia` is offered; `venus3d` remains requestable via the API and is
preserved on any instance that already has it.

## Performance (not correctness)

Fix B costs ~2 CPU copies per shadowed buffer per frame (upload + a blocking `glReadPixels`
copyback). Bounded per instance; the blocking copyback serializes GPU→CPU, so the aggregate cost
across many instances on one GPU/daemon is the real scaling ceiling. Improvement ladder
(dirty-skip, async PBO, guest-tiled, all-in-GPU) in `redroid-nvidia/docs/GL-NVIDIA.md`.
