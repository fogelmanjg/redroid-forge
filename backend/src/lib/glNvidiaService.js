'use strict';

// Guest-side machinery for the "gl-nvidia" module (real 3D acceleration on NVIDIA hosts via the
// GL / virgl / vtest path -- see backend/src/modules/gl-nvidia/README.md and redroid-nvidia's
// docs/GL-NVIDIA.md). This is the maintained successor to venus3dService.js: it has the exact
// same shape and reuses most of the same guest-side plumbing (gralloc replacement, the legacy
// allocator@2.0 service, libdrm, the Android-15 split-build gralloc extras, the boot flag). The
// differences from the Venus path are three, and only three:
//   1. the guest driver files: the Mesa virgl GL driver (libEGL_mesa / libGLESv2_mesa /
//      libGLESv1_CM_mesa + libgallium_dri.so), NOT the Venus Vulkan ICD + ANGLE;
//   2. the properties: mesa.gallium.driver=virpipe + Skia GL RenderEngine + egl=mesa, NOT
//      Venus/Vulkan/ANGLE/VN_DEBUG;
//   3. the host daemon socket: glNvidiaAccel.js's virgl-gl.sock, NOT venus.sock.
// Where a comment below says "same as venus3d", the reasoning is documented in full in
// venus3dService.js and is not repeated here.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const glNvidiaAccel = require('./glNvidiaAccel');

const execFileAsync = promisify(execFile);

// Same reasoning as REDROID_VENUS3D_ARTIFACTS_DIR: no hardcoded fallback, a clear "not
// configured" error instead of a path that only ever existed on one machine. The folder holds the
// built guest GL driver (see the module README / redroid-nvidia's patches/mesa-gl build recipe).
const ARTIFACTS_DIR = process.env.REDROID_GL_NVIDIA_ARTIFACTS_DIR || null;

// Same split convention as venus3dService.js's artifactsBaseDir(): a per-Android-major subfolder
// under ARTIFACTS_DIR rather than a second env var. Android 15 keeps the flat layout (the only
// version validated so far). android11 is reserved/additive (the Venus port did Android 11; the
// GL path has NOT been validated there yet -- see the manifest's compatibleCon).
function artifactsBaseDir(androidVersion) {
  return androidVersion === 11 ? path.join(ARTIFACTS_DIR, 'android11') : ARTIFACTS_DIR;
}

// Pure data: relative path under the resolved artifacts base dir -> relative path under the
// instance's /vendor. The GL path's guest driver, shared between Android versions (only the SOURCE
// build differs). libEGL_mesa/libGLESv2_mesa/libGLESv1_CM_mesa are the Android Mesa EGL/GLES
// implementation; libgallium_dri.so is the megadriver that carries the virgl Gallium driver
// (selected at runtime by mesa.gallium.driver=virpipe). libdrm.so is shipped for the same reason
// venus3d/nvenc ship it: the standalone meson+NDK cross-build links it dynamically and the stock
// image ships no unversioned /vendor/lib*/libdrm.so.
const FILES_COMMON = [
  ['lib64/libEGL_mesa.so', 'lib64/egl/libEGL_mesa.so'],
  ['lib/libEGL_mesa.so', 'lib/egl/libEGL_mesa.so'],
  ['lib64/libGLESv2_mesa.so', 'lib64/egl/libGLESv2_mesa.so'],
  ['lib/libGLESv2_mesa.so', 'lib/egl/libGLESv2_mesa.so'],
  ['lib64/libGLESv1_CM_mesa.so', 'lib64/egl/libGLESv1_CM_mesa.so'],
  ['lib/libGLESv1_CM_mesa.so', 'lib/egl/libGLESv1_CM_mesa.so'],
  ['lib64/libgallium_dri.so', 'lib64/libgallium_dri.so'],
  ['lib/libgallium_dri.so', 'lib/libgallium_dri.so'],
  // The megadriver must ALSO land where Mesa's DRI loader actually searches: /vendor/lib*/dri/.
  // The stock image ships every <driver>_dri.so in that dir as a symlink -> libgallium_dri.so
  // (i.e. dri/libgallium_dri.so), so overwriting dri/libgallium_dri.so with our build makes the
  // loader resolve *our* gallium (which carries the virgl vtest winsys the stock one omits) for
  // the virpipe driver. Without this the loader finds the stock gallium (no virgl) and the guest
  // never reaches the host daemon. The root copy above is kept too, matching the validated
  // instance on node 48 (root file + dri symlink -> it); shipping the file in both places is the
  // docker-cp-friendly equivalent of that symlink (stage 4 has no `docker exec` to make links).
  ['lib64/libgallium_dri.so', 'lib64/dri/libgallium_dri.so'],
  ['lib/libgallium_dri.so', 'lib/dri/libgallium_dri.so'],
  ['lib64/libdrm.so', 'lib64/libdrm.so'],
  ['lib/libdrm.so', 'lib/libdrm.so'],
];

// Android 15 only -- exactly as venus3dService.js's FILES_ANDROID15_ONLY: the gralloc replaced by
// installGrallocCros() below is that tree's split build (the thin HAL shim dlopen()s
// libminigbm_gralloc.so, which in turn links libdmabufheap.so). Neither applies to the Android 11
// tree (no such split there). Same gralloc as venus3d -- the GL and Venus paths share minigbm's
// nvidia_venus.c for buffer allocation.
const FILES_ANDROID15_ONLY = [
  ['lib64/libminigbm_gralloc.so', 'lib64/libminigbm_gralloc.so'],
  ['lib/libminigbm_gralloc.so', 'lib/libminigbm_gralloc.so'],
  ['lib64/libdmabufheap.so', 'lib64/libdmabufheap.so'],
  ['lib/libdmabufheap.so', 'lib/libdmabufheap.so'],
];

const FILES_15 = [...FILES_COMMON, ...FILES_ANDROID15_ONLY];
const FILES_11 = FILES_COMMON;
const FILES = FILES_15;

function filesFor(androidVersion) {
  return androidVersion === 11 ? FILES_11 : FILES_15;
}

function log(msg) { console.log(`[glNvidiaService] ${msg}`); }

async function copyIntoContainer(containerId, srcPath, destRelPath) {
  if (!fs.existsSync(srcPath)) {
    throw new Error(`Artifact ${srcPath} is missing -- is REDROID_GL_NVIDIA_ARTIFACTS_DIR (${ARTIFACTS_DIR}) the right one?`);
  }
  const tmpPath = path.join(os.tmpdir(), `gl-nvidia-${containerId.slice(0, 12)}-${path.basename(destRelPath)}`);
  fs.copyFileSync(srcPath, tmpPath);
  await execFileAsync('chown', ['root:root', tmpPath]);
  await execFileAsync('chmod', ['0644', tmpPath]);
  // No mkdir needed: /vendor/lib64/egl, /vendor/lib/egl and /vendor/lib64 already exist in the
  // stock image. Container is only created, not started, at stage 4 (the one window /vendor is
  // writable), so `docker exec` is not an option here.
  await execFileAsync('docker', ['cp', tmpPath, `${containerId}:/vendor/${destRelPath}`]);
  fs.unlinkSync(tmpPath);
}

async function installFiles(containerId, androidVersion) {
  if (!ARTIFACTS_DIR) {
    throw new Error('REDROID_GL_NVIDIA_ARTIFACTS_DIR is not set -- the gl-nvidia module needs a local folder with the '
      + 'built Mesa virgl guest driver (see backend/src/modules/gl-nvidia/README.md and redroid-nvidia patches/mesa-gl), '
      + 'and there is no default to fall back to.');
  }
  const base = artifactsBaseDir(androidVersion);
  const files = filesFor(androidVersion);
  log(`injecting ${files.length} files into ${containerId} (androidVersion=${androidVersion}, base=${base})...`);
  for (const [srcRel, destRel] of files) {
    await copyIntoContainer(containerId, path.join(base, srcRel), destRel);
  }
  await installGrallocCros(containerId, androidVersion);
  await patchGpuConfigSh(containerId);
  await patchSurfaceflingerRc(containerId);
  await patchLegacyGrallocRc(containerId);
  await installGlProps(containerId);
}

// Identical to venus3dService.js's installGrallocCros(): replace the stock
// /vendor/lib(64)/hw/gralloc.cros.so with the minigbm build that statically links (A11) or
// dlopen()s (A15) the NVIDIA backend, keeping the original as .orig. The GL path uses the same
// gralloc as the Venus path. See venus3dService.js for the full why.
const GRALLOC_CROS_PATHS = [
  ['lib64/hw/gralloc.cros.so', 'lib64/hw/gralloc.minigbm.so'],
  ['lib/hw/gralloc.cros.so', 'lib/hw/gralloc.minigbm.so'],
];

async function installGrallocCros(containerId, androidVersion) {
  const base = artifactsBaseDir(androidVersion);
  for (const [crosRel] of GRALLOC_CROS_PATHS) {
    const backupTmp = path.join(os.tmpdir(), `gl-nvidia-${containerId.slice(0, 12)}-${path.basename(crosRel)}.orig`);
    await execFileAsync('docker', ['cp', `${containerId}:/vendor/${crosRel}`, backupTmp]);
    await execFileAsync('docker', ['cp', backupTmp, `${containerId}:/vendor/${crosRel}.orig`]);
    fs.unlinkSync(backupTmp);
  }
  for (const [crosRel, patchedRel] of GRALLOC_CROS_PATHS) {
    await copyIntoContainer(containerId, path.join(base, patchedRel), crosRel);
  }
}

const GL_PROPS_RC_SOURCE = path.join(__dirname, '..', 'modules', 'gl-nvidia', 'gl-nvidia-props.rc');

// The GL counterpart of venus3dService.js's installVtestSocketProp(): a standalone trigger .rc
// that sets the Mesa virgl properties (mesa.gallium.driver=virpipe, mesa.vtest.socket.name, the
// no-kms-swrast guards, the Skia GL RenderEngine backend) at early-boot. The properties reach
// every process equally -- surfaceflinger, the gralloc allocator service, and every zygote-forked
// app drawing through HWUI -- which a per-service `setenv` or an init-level `export` cannot. See
// the .rc file and redroid-nvidia's docs/GL-NVIDIA.md.
async function installGlProps(containerId) {
  await copyIntoContainer(containerId, GL_PROPS_RC_SOURCE, 'etc/init/gl-nvidia-props.rc');
}

const LEGACY_GRALLOC_RC_PATH = '/vendor/etc/init/android.hardware.graphics.allocator@2.0-service.rc';

// Same gap as venus3dService.js's patchLegacyGrallocRc(): the stock image's legacy HIDL 2.0
// Allocator service is the ONLY IAllocator implementation it ships, and SurfaceFlinger's own
// GraphicBufferAllocator needs it to WORK (deleting it aborts SurfaceFlinger). It shares the same
// minigbm/vtest code this module's gralloc uses, so it also needs VTEST_SOCKET_NAME; `disabled`
// stops init's class-start from retriggering it every few seconds. The ONE difference from
// venus3d: no `setenv VN_DEBUG vtest` -- that flag only switches Mesa's VENUS renderer onto vtest;
// the GL path's transport is selected by mesa.gallium.driver=virpipe + mesa.vtest.socket.name
// instead, so VN_DEBUG is pure Venus noise here.
async function patchLegacyGrallocRc(containerId) {
  const tmpPath = path.join(os.tmpdir(), `gl-nvidia-${containerId.slice(0, 12)}-allocator2.0.rc`);
  await execFileAsync('docker', ['cp', `${containerId}:${LEGACY_GRALLOC_RC_PATH}`, tmpPath]);
  const original = fs.readFileSync(tmpPath, 'utf-8');
  let patched = original.replace(/\n\s*onrestart restart surfaceflinger\n/, '\n');
  patched = patched.replace(
    /(\n\s*capabilities SYS_NICE\n)/,
    '$1    setenv VTEST_SOCKET_NAME /vendor/venus.sock\n    disabled\n',
  );
  if (patched === original) {
    throw new Error(`${tmpPath} (copied from ${LEGACY_GRALLOC_RC_PATH}) did not match the expected shape -- was the image's own script changed?`);
  }
  fs.writeFileSync(tmpPath, patched);
  await execFileAsync('chown', ['root:root', tmpPath]);
  await execFileAsync('chmod', ['0644', tmpPath]);
  await execFileAsync('docker', ['cp', tmpPath, `${containerId}:${LEGACY_GRALLOC_RC_PATH}`]);
  fs.unlinkSync(tmpPath);
}

const GPU_CONFIG_SH_PATH = '/vendor/bin/gpu_config.sh';

// The GL counterpart of venus3dService.js's patchGpuConfigSh(). Same load-bearing gap: the stock
// gpu_config.sh has no "nvidia-drm" branch in setup_vulkan() and gpu_setup_host() unconditionally
// sets ro.hardware.gralloc=gbm (Mesa's native GBM gralloc, which fails against NVIDIA). This adds
// an nvidia-drm case that selects the GL path instead of the Venus path:
//   - ro.hardware.egl=mesa (libEGL_mesa, the Mesa virgl GL driver -- NOT ANGLE, which venus3d uses)
//   - debug.renderengine.backend=skiaglthreaded (SurfaceFlinger RenderEngine on the Skia GL
//     backend -- NOT skiavkthreaded; the GL path, not Vulkan, is what this module accelerates)
//   - ro.hardware.gralloc=cros (the minigbm backend installGrallocCros() replaces)
//   - ro.hardware.vulkan=virtio and service.sf.present_timestamp=false are carried over as-is from
//     the validated instance (harmless; the present_timestamp pre-seed is the Android-11 deadlock
//     guard venus3dService.js documents -- kept for parity even though A15 is the validated target)
// Then it makes gpu_setup_host()'s own gralloc line conditional so it does not clobber cros back to
// gbm (setup_vulkan runs before gpu_setup_host). egl is left at the stock default "mesa" -- which
// is exactly what the GL path wants, so no conditional is needed for it.
async function patchGpuConfigSh(containerId) {
  const tmpPath = path.join(os.tmpdir(), `gl-nvidia-${containerId.slice(0, 12)}-gpu_config.sh`);
  await execFileAsync('docker', ['cp', `${containerId}:${GPU_CONFIG_SH_PATH}`, tmpPath]);
  const original = fs.readFileSync(tmpPath, 'utf-8');
  let patched = original.replace(
    /(\n\s*panfrost\)\n\s*setprop ro\.hardware\.vulkan panfrost\n\s*;;\n)/,
    '$1        nvidia-drm|nvidia)\n' // redroid-15 can report either name, depending on the host
      + '            setprop ro.hardware.vulkan virtio\n'
      + '            setprop ro.hardware.gralloc cros\n'
      + '            setprop ro.hardware.egl mesa\n'
      + '            setprop debug.renderengine.backend skiaglthreaded\n'
      + '            setprop service.sf.present_timestamp false\n'
      + '            ;;\n',
  );
  patched = patched.replace(
    /(gpu_setup_host\(\) \{\n\s*echo "use GPU host mode"\n\n)\s*setprop ro\.hardware\.egl mesa\n\s*setprop ro\.hardware\.gralloc gbm\n/,
    '$1    setprop ro.hardware.egl mesa\n'
      + '    [ "$(getprop ro.hardware.gralloc)" = "cros" ] || setprop ro.hardware.gralloc gbm\n',
  );
  if (patched === original) {
    throw new Error(`${tmpPath} (copied from ${GPU_CONFIG_SH_PATH}) did not match the expected shape -- was the image's own script changed?`);
  }
  fs.writeFileSync(tmpPath, patched);
  await execFileAsync('chown', ['root:root', tmpPath]);
  await execFileAsync('chmod', ['0755', tmpPath]);
  await execFileAsync('docker', ['cp', tmpPath, `${containerId}:${GPU_CONFIG_SH_PATH}`]);
  fs.unlinkSync(tmpPath);
}

// Stage 3: this module's own daemon socket bind, plus the boot flag the validated image booted
// with (same as venus3d -- carried over as-is).
function prepareCreate() {
  return {
    binds: [glNvidiaAccel.daemonBind()],
    cmd: ['androidboot.redroid_gpu_node=/dev/dri/renderD128'],
  };
}

async function ensureHostInfraReady() {
  await glNvidiaAccel.ensureHostInfraReady();
}

const SURFACEFLINGER_RC_PATH = '/system/etc/init/surfaceflinger.rc';

// Same mechanism as venus3dService.js's patchSurfaceflingerRc(): a narrowly-scoped
// `setenv VTEST_SOCKET_NAME` inside surfaceflinger's own service block, the well-documented way to
// get an env var into that one service's forked process (a global init-level `export` never
// landed; see venus3dAccel.js). The ONE difference from venus3d: no `setenv VN_DEBUG vtest` -- the
// GL path's vtest transport is selected by mesa.gallium.driver=virpipe + mesa.vtest.socket.name
// (installGlProps above), not by Mesa's Venus VN_DEBUG flag.
async function patchSurfaceflingerRc(containerId) {
  const tmpPath = path.join(os.tmpdir(), `gl-nvidia-${containerId.slice(0, 12)}-surfaceflinger.rc`);
  await execFileAsync('docker', ['cp', `${containerId}:${SURFACEFLINGER_RC_PATH}`, tmpPath]);
  const original = fs.readFileSync(tmpPath, 'utf-8');
  const patched = original.replace(
    /(\n\s*task_profiles HighPerformance\n)/,
    '$1    setenv VTEST_SOCKET_NAME /vendor/venus.sock\n',
  );
  if (patched === original) {
    throw new Error(`${tmpPath} (copied from ${SURFACEFLINGER_RC_PATH}) did not match the expected shape -- was the image's own script changed?`);
  }
  fs.writeFileSync(tmpPath, patched);
  await execFileAsync('chown', ['root:root', tmpPath]);
  await execFileAsync('chmod', ['0644', tmpPath]);
  await execFileAsync('docker', ['cp', tmpPath, `${containerId}:${SURFACEFLINGER_RC_PATH}`]);
  fs.unlinkSync(tmpPath);
}

module.exports = {
  ARTIFACTS_DIR, FILES, FILES_15, FILES_11, filesFor, artifactsBaseDir,
  installFiles, prepareCreate, ensureHostInfraReady,
};
