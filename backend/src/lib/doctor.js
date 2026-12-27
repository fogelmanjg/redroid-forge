const fs = require('fs');
const os = require('os');
const path = require('path');
const binder = require('./binder');
const { execFile } = require('child_process');
const { promisify } = require('util');
const runtime = require('./dockerRuntime');
const store = require('./store');
const instanceParams = require('./instanceParams');
const hwAccel = require('./hwAccel');
const nvencAccel = require('./nvencAccel');
const venus3dAccel = require('./venus3dAccel');
const fwknop = require('./fwknop');
const forgeHelper = require('./forgeHelper');
const unprivilegedLifecycle = require('./unprivilegedLifecycle');
const portAllocator = require('./portAllocator');
const images = require('../../images.json');

const ANDROID_ID_DEADLINE_HOURS = 48;

const execFileAsync = promisify(execFile);

async function checkDockerSocket() {
  try {
    await runtime.docker.ping();
    return { status: 'ok', detail: 'Docker socket responding.' };
  } catch (e) {
    return {
      status: 'fail',
      detail: `Could not talk to the Docker socket: ${e.message}`,
      fix: 'Confirm that /var/run/docker.sock is mounted in the redroid-forge container (see docker-compose.yml) and that the Docker daemon is running on the host.',
    };
  }
}

// #71 piece 2 -- is the forge going through the Docker filtering proxy, or straight at the raw
// socket? The proxy answers a safe identity marker (GET /redroid-forge-proxy) that the raw docker
// socket 404s. If the forge is CONFIGURED for a non-default socket but that socket is not the proxy
// (or is unreachable), that is a fail-closed error: the restriction the deploy asked for is not in
// force.
const RAW_DOCKER_SOCK = '/var/run/docker.sock';
function probeProxyMarker(socketPath) {
  const http = require('http'); // eslint-disable-line global-require
  return new Promise((resolve) => {
    const req = http.request({ socketPath, path: '/redroid-forge-proxy', method: 'GET', timeout: 3000 }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => { try { resolve(res.statusCode === 200 && JSON.parse(b).proxy === true); } catch { resolve(false); } });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.end();
  });
}
async function checkDockerProxy() {
  const sock = process.env.REDROID_FORGE_DOCKER_SOCK || RAW_DOCKER_SOCK;
  if (sock === RAW_DOCKER_SOCK) {
    return {
      status: 'warn',
      detail: 'The forge talks to Docker directly on /var/run/docker.sock -- the #71 filtering proxy is NOT enabled, so the forge (and anyone who takes it over) can create any container and touch any container on the host.',
      fix: 'To enable the restriction: run the privileged helper with REDROID_FORGE_DOCKER_PROXY_SOCK set, and point the forge at it with REDROID_FORGE_DOCKER_SOCK (see docker-compose.yml). Until then this is expected.',
    };
  }
  const isProxy = await probeProxyMarker(sock);
  if (isProxy) {
    return { status: 'ok', detail: `Docker access is going through the #71 filtering proxy (${sock}): only forge-owned containers can be touched and create specs are validated.` };
  }
  return {
    status: 'fail',
    detail: `The forge is configured to use ${sock} for Docker, but that socket is not the filtering proxy (no identity marker) or is unreachable.`,
    fix: 'Check that the privileged helper is running with REDROID_FORGE_DOCKER_PROXY_SOCK pointing at this path, or revert REDROID_FORGE_DOCKER_SOCK to the raw socket.',
  };
}

// Purely informational -- the frontend reads this to build the per-core checkbox grid for
// cpusetCpus (same pattern jg-dashboard's redroid UI already uses) instead of a free-text
// field nobody wants to type "0,1,8,9" into by hand. `pid: host` in docker-compose.yml means
// os.cpus() here already sees the real host core count, not a container-limited view.
function checkCpuCount() {
  const n = os.cpus().length;
  return { status: 'ok', detail: `${n} logical cores (pid: host).`, cores: n };
}

async function checkBinderfs() {
  const ctrlPath = '/dev/binderfs/binder-control';
  if (fs.existsSync(ctrlPath)) {
    return { status: 'ok', label: 'binderfs mounted', detail: `${ctrlPath} present.` };
  }
  // Legacy mode (kernel without CONFIG_ANDROID_BINDERFS): binder_linux creates
  // /dev/binderN according to `devices=`. See binder.js (useLegacyBinder).
  // #71 piece 4: the world-access of the HOST's nodes comes from the helper snapshot now.
  await binder.loadHostNodes();
  const legacySlots = [];
  const restricted = [];
  for (let n = 0; n <= 32; n++) {
    const sfx = n === 0 ? '' : String(n);
    if (['binder', 'hwbinder', 'vndbinder'].every((b) => fs.existsSync(`/dev/${b}${sfx}`))) {
      const bad = binder.restrictedNodes(n);
      if (bad.length) restricted.push(...bad); else legacySlots.push(n);
    }
  }
  if (restricted.length > 0) {
    // GHSA-89hw L-03: loadHostNodes() above asks the helper to chmod 0666 any existing-but-restricted
    // legacy node automatically (binder-ensure-legacy-access). So nodes STILL restricted here mean the
    // auto-fix did not run -- almost always because the #71 helper is unreachable. Be honest about that
    // instead of just telling the operator to chmod by hand (which would re-mask the missing helper).
    return {
      status: 'fail',
      label: 'legacy binder nodes',
      detail: `legacy binder: ${restricted.length} node(s) are not world-accessible (${restricted.slice(0, 3).join(', ')}${restricted.length > 3 ? ', ...' : ''}), so their slots are NOT usable${legacySlots.length ? ` (usable slots: [${legacySlots.join(', ')}])` : ''}. Android's servicemanager runs as a non-root user inside the container: with a root-only node the instance dies a few seconds after starting (exit 129). These nodes need mode 0666 and the privileged helper normally sets it automatically on every boot -- if they are still restricted here, the #71 helper is unreachable.`,
      fix: [
        'Start the #71 privileged helper (it chmods these nodes automatically; see docs/SECURITY-MODEL). The nodes themselves exist -- only their mode is wrong -- so no reboot is needed once the helper runs.',
        'Manual fallback only if you are deliberately not running the helper -- on the HOST, as root (make it permanent, e.g. a oneshot systemd unit after systemd-modules-load.service):',
        '  chmod 0666 /dev/binder /dev/hwbinder /dev/vndbinder /dev/binder[0-9]* /dev/hwbinder[0-9]* /dev/vndbinder[0-9]*',
      ].join('\n'),
    };
  }
  if (legacySlots.length > 0) {
    return {
      status: 'ok',
      label: 'legacy binder nodes',
      detail: `legacy binder (binder_linux with devices=): ${legacySlots.length} slot(s) available [${legacySlots.join(', ')}] (0 = /dev/binder without a suffix). Every instance uses one slot; if you need more simultaneous instances, extend \`devices=\` and REBOOT (the binder module cannot be reloaded) (\`node backend/scripts/binder-devices.js 12\` prints the configuration).${fs.existsSync('/usr/bin/waydroid') ? ' Waydroid is installed on this host and uses slot 0: set REDROID_FORGE_BINDER_RESERVED=0 so redroid-forge never takes it.' : ''}`,
    };
  }
  return {
    status: 'fail',
    detail: `${ctrlPath} does not exist — binderfs is not mounted on the host.`,
    fix: [
      'Two different mechanisms can provide this, depending on the HOST kernel. Check which one',
      'applies BEFORE trying anything, with "grep BINDERFS /boot/config-$(uname -r)" on the HOST',
      '(this container cannot read /boot itself to check for you) — if that prints nothing,',
      'Debian (trixie and earlier) does not build CONFIG_ANDROID_BINDERFS at all: skip straight',
      'to Option 2, Option 1 is guaranteed to fail with "unknown filesystem type \'binder\'".',
      '',
      'Option 1 — modern binderfs (only if CONFIG_ANDROID_BINDERFS is set). Run on the HOST (not',
      'inside the container):',
      '  sudo mkdir -p /dev/binderfs',
      '  sudo mount -t binder binder /dev/binderfs',
      'To make it survive a reboot, add to /etc/fstab:',
      '  binder /dev/binderfs binder nofail 0 0',
      '',
      'Option 2 — legacy binder_linux module (works on every kernel, including Debian). This is',
      'TWO SEPARATE files to create on the HOST (as root), each with ONLY the one line shown —',
      'then a REBOOT: the module cannot be reloaded live, "rmmod binder_linux" fails with',
      '"Device or resource busy" even while nothing is using it, no matter what you try.',
      '',
      '  File 1 — /etc/modprobe.d/binder-redroid.conf (create it, this is its entire content):',
      '    options binder_linux devices=binder,hwbinder,vndbinder,binder1,hwbinder1,vndbinder1',
      '',
      '  File 2 — /etc/modules-load.d/binder-redroid.conf (create it, this is its entire content):',
      '    binder_linux',
      '',
      'The devices= line above only has 2 slots (2 simultaneous instances, ever, until the next',
      'reboot with a longer line). For more, run this INSIDE the container and paste its output',
      'as File 1 instead of the line above:',
      '  docker exec redroid-forge node scripts/binder-devices.js <N>',
    ].join('\n'),
  };
}

function checkExt4Module() {
  // Android's APEXes are ext4 images mounted through a loop device. On a 100%
  // btrfs host the kernel may never have ext4 loaded (it does not even appear in
  // /proc/filesystems) -> mount() fails with ENODEV and the real symptom looks like
  // cascading failures of vold/apexd-bootstrap with misleading messages such as
  // "cannot execv(...): No such file or directory".
  try {
    const filesystems = fs.readFileSync('/proc/filesystems', 'utf-8');
    if (/\bext4\b/.test(filesystems)) {
      return { status: 'ok', detail: 'ext4 module available (listed in /proc/filesystems).' };
    }
    return {
      status: 'fail',
      detail: 'ext4 does not appear in the host\'s /proc/filesystems — Android\'s APEXes (mounted through loop) will fail with ENODEV.',
      fix: [
        'Run on the HOST:',
        '  sudo modprobe ext4',
        '  echo ext4 | sudo tee /etc/modules-load.d/ext4-redroid.conf',
        'Typical symptom if this is missing: Android\'s boot dies within seconds with',
        '"cannot execv" errors in vold/apexd-bootstrap that look like missing binaries',
        'but are really the APEX partition that was never mounted.',
      ].join('\n'),
    };
  } catch (e) {
    return { status: 'warn', detail: `Could not read /proc/filesystems: ${e.message}` };
  }
}

// /dev/loop-control existing is NOT enough: a char device node for it can exist (udev's static
// rules, or a leftover from a previous boot) while the loop driver itself is not loaded -- in
// that state opening it fails with ENODEV and apexd-bootstrap dies within seconds with
// "reboot,bootloader,bootstrap-apexd-failed" (confirmed live, n02, 02/11/2026: /dev/loop-control
// was present, 0 loop devices existed, and a plain `docker run` of the official redroid image
// crashed every time until `modprobe loop`). /sys/module/loop is genuinely host-wide, global
// kernel state -- unlike /dev's char/block device nodes, it is not re-populated independently
// per container's own devtmpfs, so this is reliable from inside any container without needing
// the /proc/1/root trick binder.js uses for /dev itself. A kernel with loop built in (not a
// module) may have no /sys/module/loop entry either, so a real loop0 device also counts.
function checkLoopDevices({ env = process.env, existsSync = fs.existsSync } = {}) {
  // A containerised/unprivileged forge (#71) runs in its own container that does NOT get the host's
  // /dev/loop-control, /dev/loop0 or /sys/module/loop mapped in, so this check cannot see the host's
  // real loop state from inside -- it would read "missing" even on a host where loop is loaded and
  // the instances (created on the host via the Docker API) work fine. Same shape as the GPU check
  // (#112): downgrade a negative to a warning that says it could not be verified from in here,
  // instead of a false FAIL. On bare metal the check is authoritative, so it still fails.
  const containerised = env.REDROID_FORGE_PUBLISH === 'docker' || existsSync('/.dockerenv');
  const negative = (detail, fix) => (containerised
    ? {
      status: 'warn',
      detail: `${detail} This was checked from inside a containerised forge, which does not see the host's /dev or /sys, so it may be a false alarm -- verify on the host with "ls /dev/loop-control /dev/loop0".`,
      fix,
    }
    : { status: 'fail', detail, fix });
  const ctrlPath = '/dev/loop-control';
  if (!existsSync(ctrlPath)) {
    return negative(`${ctrlPath} does not exist.`, 'Run on the HOST: sudo modprobe loop');
  }
  const moduleLoaded = existsSync('/sys/module/loop') || existsSync('/dev/loop0');
  if (!moduleLoaded) {
    return negative(
      `${ctrlPath} exists but the loop driver is not loaded (no /dev/loop0, no /sys/module/loop) -- `
        + 'opening it fails with ENODEV. Typical symptom: an instance boots and dies within seconds, '
        + 'reboot reason "bootstrap-apexd-failed" (apexd-bootstrap could not create loop devices for the APEXes).',
      'Run on the HOST: sudo modprobe loop\n'
        + 'To survive a reboot, add to /etc/modules-load.d/loop-redroid.conf (create it, this is its entire content):\n'
        + '  loop',
    );
  }
  return { status: 'ok', detail: `${ctrlPath} present, loop driver loaded.` };
}

// The ./data bind mount inherits the host's real filesystem — it can be read from
// the container's own /proc/mounts without needing --pid=host for this.
function checkDataVolumeFilesystem() {
  try {
    const mounts = fs.readFileSync('/proc/mounts', 'utf-8').split('\n');
    let best = null;
    for (const line of mounts) {
      const parts = line.split(' ');
      if (parts.length < 3) continue;
      const [, mountPoint, fsType] = parts;
      if ('/app/data'.startsWith(mountPoint) && (!best || mountPoint.length > best.mountPoint.length)) {
        best = { mountPoint, fsType };
      }
    }
    if (best && best.fsType === 'btrfs') {
      return {
        status: 'warn',
        detail: '/app/data lives on btrfs — there is a known gotcha with redroid instances\' data volumes on btrfs.',
        fix: 'Move the ./data bind mount (and the instances\' data volumes) to an ext4 partition/subvolume, or create a dedicated btrfs subvolume without copy-on-write (chattr +C) for that folder before having any data.',
      };
    }
    return { status: 'ok', detail: `/app/data on filesystem ${best ? best.fsType : 'unknown'}.` };
  } catch (e) {
    return { status: 'warn', detail: `Could not determine the filesystem of /app/data: ${e.message}` };
  }
}

async function checkHwsim() {
  const anyNeedsWifi = images.some((i) => i.needsHwsimWifi);
  try {
    await execFileAsync('modinfo', ['mac80211_hwsim']);
    return { status: 'ok', detail: 'mac80211_hwsim module available to load.' };
  } catch (e) {
    return {
      status: anyNeedsWifi ? 'fail' : 'warn',
      detail: `mac80211_hwsim is not available: ${e.message}`,
      fix: [
        'It is only needed if you will use images with fake WiFi (needsHwsimWifi).',
        'Run on the HOST: sudo modprobe mac80211_hwsim radios=6',
        'If it fails, confirm that the host kernel has CONFIG_MAC80211_HWSIM (it comes enabled in the standard Ubuntu kernels).',
      ].join('\n'),
    };
  }
}

// Per-module artifacts (#102+): several optional modules inject guest-side files that are NOT in the
// repo (AOSP/bionic binaries, published as release assets or bring-your-own). They either
// auto-download on first use or are provided via a REDROID_*_DIR override. When they are absent the
// module silently fails to boot (seen 27/12: wifi-interno missing its hwsim overlay -> instance did
// not boot, with no hint). This surfaces that state so it is not a mystery. gapps/arm-translation
// are always bring-your-own (licence) and are not in the managed registry, so they are not listed.
function checkModuleArtifacts({ env = process.env, existsSync = fs.existsSync } = {}) {
  let moduleArtifacts;
  try { moduleArtifacts = require('./moduleArtifacts'); } catch (e) {
    return { status: 'warn', detail: `module-artifacts check could not load: ${e.message}` };
  }
  const pending = []; // not present locally -- will auto-download on first use (needs internet)
  const byoMissing = []; // REDROID_*_DIR set, but that dir has no artifacts
  for (const id of Object.keys(moduleArtifacts.REGISTRY)) {
    let p;
    try { p = moduleArtifacts.plan(id, { env, exists: existsSync }); } catch { continue; }
    if (p.action === 'download') pending.push(id);
    else if (p.action === 'env-provided' && !existsSync(p.dir)) byoMissing.push(`${id} (${p.dir})`);
  }
  if (!pending.length && !byoMissing.length) {
    return { status: 'ok', detail: 'All managed module artifacts are present or point at a valid bring-your-own dir.' };
  }
  const lines = [];
  if (byoMissing.length) lines.push(`Bring-your-own dir set but has no artifacts: ${byoMissing.join(', ')}.`);
  if (pending.length) lines.push(`Not present locally (auto-download from GitHub releases on first use, needs internet): ${pending.join(', ')}.`);
  return {
    status: 'warn',
    detail: lines.join(' '),
    fix: 'If a host is offline or a download fails, the module simply will not boot. Copy the artifacts '
      + 'into backend/data/<module>-artifacts (or the hwsim overlay into backend/data/hwsim-wifi-overlay), '
      + 'or set the module\'s REDROID_*_DIR to your own build. gapps/arm-translation are always '
      + 'bring-your-own and are not listed here. See docs/MODULE-ARTIFACTS.md.',
  };
}

function checkGpu({ env = process.env, existsSync = fs.existsSync, readdirSync = fs.readdirSync } = {}) {
  const dri = '/dev/dri';
  const forced = env.REDROID_FORGE_DRM_NODE;
  if (!existsSync(dri)) {
    // A forge running in its OWN container (bridge/unprivileged publish, #71) sees no /dev/dri even
    // when the HOST has a GPU -- the device simply is not mapped into this container. In that mode
    // the VA-API hwenc sidecar is created on the host via the Docker API, so it reaches the host
    // render node directly; the forge only needs to be TOLD the path, via REDROID_FORGE_DRM_NODE
    // (#91), or hw encode silently stays off (vaapiSidecar.decide() returns 'skip', #109). Found on
    // n02 (23/12/2026): a containerised forge on a host WITH a usable GPU reported "no GPU" and ran
    // without hw encode, and nothing said why. So a containerised forge with no visible /dev/dri
    // must NOT be reported as "this host has no GPU" -- distinguish it from a bare-metal forge,
    // where a missing /dev/dri genuinely does mean no GPU.
    if (forced) {
      return {
        status: 'ok',
        detail: `${dri} is not visible inside this forge's container, but REDROID_FORGE_DRM_NODE=${forced} is set — the VA-API sidecar is created on the host and uses that render node directly.`,
      };
    }
    const containerised = env.REDROID_FORGE_PUBLISH === 'docker' || existsSync('/.dockerenv');
    if (containerised) {
      return {
        status: 'warn',
        detail: `${dri} is not visible from inside this forge's container, so GPU acceleration is off — but this does NOT mean the host has no GPU; the device is just not mapped into the container.`,
        fix: 'If the HOST has a GPU, set REDROID_FORGE_DRM_NODE to its render node (e.g. REDROID_FORGE_DRM_NODE=/dev/dri/renderD128) in .env and restart the forge. The VA-API hwenc sidecar is created on the host via the Docker API, so it reaches that node directly — the forge container itself does not need /dev/dri mapped in. If the host genuinely has no GPU, this warning is expected and can be ignored.',
      };
    }
    return {
      status: 'warn',
      detail: `${dri} does not exist on this host — no GPU acceleration is available.`,
      fix: 'Only relevant for instances with gpuMode=host. Install the corresponding GPU drivers on the host (mesa-utils for Intel/AMD, or NVIDIA\'s proprietary driver) and confirm that nodes appear in /dev/dri.',
    };
  }
  const entries = readdirSync(dri);
  return {
    status: 'ok',
    detail: `${dri} present (${entries.join(', ')}). The real compatibility of gpuMode=host depends on the installed driver — it cannot be confirmed in the abstract, try an instance and check the container's logs.`,
  };
}

async function checkHwAccel() {
  const anyNeedsHwEnc = images.some((i) => i.hwEncCapable);
  const vendor = await hwAccel.detectGpuVendor();

  if (!hwAccel.encodeSupported(vendor)) {
    return {
      status: anyNeedsHwEnc ? 'warn' : 'ok',
      detail: `GPU detected: ${vendor}. hwenc's VA-API daemon (encode) only supports AMD/Intel -- on NVIDIA, use the separate "nvenc" module instead (see the "HW acceleration (nvenc, NVIDIA)" check below). Instances with gpuMode=soft images or without hwEncCapable are not affected.`,
    };
  }

  try {
    await hwAccel.ensureDaemonRunning();
    // Found for real (30/10/2026): a second install (not this project's own dev host) never had
    // this set, defaulting to all-intra (every frame a full IDR) -- fine at a high bitrate, but
    // visibly degraded at the low bitrates this project's typical use (scrcpy over a slow link)
    // actually needs. It was live-misdiagnosed as a colour bug before this env var turned out to
    // be the real cause (see CHANGELOG). Validated so far on AMD only (gop_config_init in
    // daemon.c disables it on Intel's iHD driver unless forced) -- not suggested for other
    // vendors until that is tried too.
    const idrPeriod = Number(process.env.REDROID_FORGE_ENCODE_IDR_PERIOD || '1');
    const idrWarning = vendor === 'amd' && anyNeedsHwEnc && !(idrPeriod > 1)
      ? ' Encoding all-intra (every frame a full IDR) -- fine at a high bitrate, visibly worse at a low one. '
        + 'Set REDROID_FORGE_ENCODE_IDR_PERIOD=120 in .env and restart to enable P-frames (validated on AMD; see docs/ROADMAP.md Phase 2).'
      : null;
    // settings.json's encodeBackend wins once set through the UI, same precedence as
    // effectiveEncodeBackend() uses to actually spawn the daemon (hwAccel.js) -- this reflects
    // what was ASKED for, not necessarily what ended up running: the daemon silently falls back
    // to legacy if ffmpeg_encode_open() fails at startup (see its own stderr log for that case).
    const backendValue = hwAccel.effectiveEncodeBackend();
    const backend = backendValue === 'ffmpeg' ? 'ffmpeg (h264_vaapi, experimental)' : 'legacy';
    const risk = await hwAccel.encodeBackendRisk(vendor, backendValue);
    // Both warnings are independent (one about missing P-frames, the other about the backend
    // choice itself) and can both be true at once -- e.g. AMD Polaris on ffmpeg with no IDR
    // period set. Neither may silently hide the other (an earlier version of this check returned
    // on the IDR warning before ever looking at encodeBackendRisk, dropping the GPU-hang warning
    // exactly on that combination).
    // Build-time only (14/11/2026) -- a dev run outside the Docker image (or an older image
    // built before this existed) never has it set; say so plainly instead of printing "undefined".
    const daemonVersion = process.env.REDROID_FORGE_HWENC_DAEMON_VERSION || 'unknown (not built from the pinned-tag Docker stage)';
    return {
      status: (idrWarning || risk) ? 'warn' : 'ok',
      detail: `${vendor} GPU detected, VA-API daemon (hwenc, redroid-hwenc ${daemonVersion}) running at ${hwAccel.SOCKET_PATH}, encoder backend: ${backend}.`
        + (idrWarning || '') + (risk ? ` ${risk.reason}` : ''),
    };
  } catch (e) {
    return {
      status: 'fail',
      detail: `${vendor} GPU detected but the VA-API daemon could not start: ${e.message}`,
      fix: 'Confirm that the binary is built (backend/native/vaapi-daemon/daemon, built from a pinned redroid-hwenc tag -- see the Dockerfile) and that /dev/dri is accessible from the backend container.',
    };
  }
}

// nvenc's own daemon is NEVER spawned by this backend (see nvencAccel.js's top comment) --
// unlike checkHwAccel above, "fail" here never means "the backend itself could not start it".
// Same path-resolution convention as hwAccel.js's DAEMON_BIN (path.join(__dirname, ...)), so the
// fix below always shows an ExecStart that actually matches THIS install, not a generic example.
const NVENC_DAEMON_BIN = path.join(__dirname, '..', '..', 'native', 'nvenc-daemon', 'nvenc_scm_daemon');
function nvencServiceUnit() {
  return [
    '[Unit]',
    'Description=redroid-forge NVENC encode daemon (nvenc module, NVIDIA hosts only)',
    'After=network.target',
    '',
    '[Service]',
    `ExecStartPre=/bin/mkdir -p ${nvencAccel.NVENC_ROOT}`,
    `ExecStart=${NVENC_DAEMON_BIN} ${nvencAccel.SOCKET_PATH}`,
    'Restart=on-failure',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
}

async function checkNvenc() {
  const vendor = await hwAccel.detectGpuVendor();
  if (vendor !== 'nvidia') {
    return { status: 'ok', detail: `GPU detected: ${vendor}. The nvenc module is NVIDIA-only.` };
  }
  if (await nvencAccel.socketAnswers()) {
    return {
      status: 'ok',
      detail: `NVIDIA GPU detected, nvenc daemon running at ${nvencAccel.SOCKET_PATH}.`,
    };
  }
  const built = fs.existsSync(NVENC_DAEMON_BIN);
  return {
    status: 'warn',
    detail: built
      ? `NVIDIA GPU detected, the nvenc daemon binary is built, but nothing answers at ${nvencAccel.SOCKET_PATH} yet -- only relevant if an instance has the "nvenc" module enabled.`
      : `NVIDIA GPU detected, but the nvenc daemon is not built yet (${NVENC_DAEMON_BIN} does not exist) -- only relevant if an instance has the "nvenc" module enabled.`,
    fix: [
      'Runs on the HOST, not inside this container (this backend cannot spawn it itself -- see backend/native/nvenc-daemon/README.md).',
      ...(built ? [] : ['', 'Build it first:', '  cd backend/native/nvenc-daemon && make']),
      '',
      'Create /etc/systemd/system/nvenc-daemon.service on the HOST with exactly this content',
      '(same as nvenc-daemon.service.example, but with the paths already resolved for this install):',
      nvencServiceUnit(),
      '',
      'Then run:',
      '  sudo systemctl daemon-reload && sudo systemctl enable --now nvenc-daemon',
    ].join('\n'),
  };
}

// Host-side daemon for the venus3d module (real 3D on NVIDIA hosts). Same "never spawned by this
// backend" reasoning as checkNvenc above, but UNLIKE nvenc_scm_daemon this one is not buildable
// from source in this repo at all: it is a patched fork of upstream virglrenderer (see
// backend/native/venus3d-daemon/README.md's "Where the binary comes from" -- proprietary-adjacent,
// build-host-specific, deliberately not committed here, same criterion as
// REDROID_HWENC_ARTIFACTS_DIR/REDROID_NVENC_ARTIFACTS_DIR). So there is no single expected binary
// path the way NVENC_DAEMON_BIN has -- only the CONVENTIONAL one venus3d-daemon.service.example
// uses, which an admin following that example would use but is also free not to.
const VENUS3D_CONVENTIONAL_DIR = '/opt/redroid-forge/venus3d-daemon';
const VENUS3D_BINARIES = ['virgl_test_server', 'virgl_render_server', 'libvirglrenderer.so.1'];
function venus3dServiceUnit(installDir) {
  return [
    '[Unit]',
    'Description=redroid-forge Venus 3D renderer daemon (venus3d module, NVIDIA hosts only)',
    'After=network.target',
    '',
    '[Service]',
    `ExecStartPre=/bin/mkdir -p ${venus3dAccel.VENUS_ROOT}`,
    `WorkingDirectory=${installDir}`,
    `Environment=LD_LIBRARY_PATH=${installDir}`,
    `ExecStart=${installDir}/virgl_test_server --venus --rendernode /dev/dri/renderD128 --socket-path ${venus3dAccel.HOST_SOCKET_PATH}`,
    'Restart=on-failure',
    'RestartSec=2',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
}

async function checkVenus3d() {
  const vendor = await hwAccel.detectGpuVendor();
  if (vendor !== 'nvidia') {
    return { status: 'ok', detail: `GPU detected: ${vendor}. The venus3d module is NVIDIA-only.` };
  }
  if (await venus3dAccel.socketAnswers()) {
    return {
      status: 'ok',
      detail: `NVIDIA GPU detected, venus3d daemon running at ${venus3dAccel.HOST_SOCKET_PATH}.`,
    };
  }
  const present = VENUS3D_BINARIES.every((f) => fs.existsSync(path.join(VENUS3D_CONVENTIONAL_DIR, f)));
  if (present) {
    return {
      status: 'warn',
      detail: `NVIDIA GPU detected, the venus3d daemon binaries are present at ${VENUS3D_CONVENTIONAL_DIR}, but nothing answers at ${venus3dAccel.HOST_SOCKET_PATH} yet -- only relevant if an instance has the "venus3d" module enabled.`,
      fix: [
        'Runs on the HOST, not inside this container (see backend/native/venus3d-daemon/README.md).',
        '',
        'Create /etc/systemd/system/venus3d-daemon.service on the HOST with exactly this content',
        `(same as venus3d-daemon.service.example, paths resolved for ${VENUS3D_CONVENTIONAL_DIR}):`,
        venus3dServiceUnit(VENUS3D_CONVENTIONAL_DIR),
        '',
        'Then run:',
        '  sudo systemctl daemon-reload && sudo systemctl enable --now venus3d-daemon',
      ].join('\n'),
    };
  }
  return {
    status: 'warn',
    detail: `NVIDIA GPU detected, but no venus3d daemon binaries were found at the conventional path (${VENUS3D_CONVENTIONAL_DIR}) -- only relevant if an instance has the "venus3d" module enabled.`,
    fix: [
      'Unlike the nvenc module, this daemon is NOT built from source in this repo: it is a patched',
      "fork of upstream virglrenderer (gitlab.freedesktop.org/virgl/virglrenderer, plus Shiro836/",
      "waydroid-nvidia's vtest patches and this project's own VCMD_ENCODE_RESOURCE addition),",
      'proprietary-adjacent and build-host-specific -- see backend/native/venus3d-daemon/README.md\'s',
      '"Where the binary comes from" for the exact patch list and build recipe',
      '(meson setup build -Dvenus=true -Dunstable-apis=true).',
      '',
      `Provide these 3 files yourself, from a previous build on this or another host: ${VENUS3D_BINARIES.join(', ')}.`,
      `Once you have them, place them together at a path of your choice (e.g. ${VENUS3D_CONVENTIONAL_DIR})`,
      'and create /etc/systemd/system/venus3d-daemon.service on the HOST with this content',
      '(adjust the paths below if you used a different directory):',
      venus3dServiceUnit(VENUS3D_CONVENTIONAL_DIR),
      '',
      'Then run:',
      '  sudo systemctl daemon-reload && sudo systemctl enable --now venus3d-daemon',
    ].join('\n'),
  };
}

// Port-knocking (docs/ROADMAP.md Phase 9). Two independent questions bundled into one check:
// (1) is OUR OWN fwknopd actually alive -- if any instance has an interface marked as
// knock-gated and the daemon is down, that interface is unreachable with no way to open it
// (default-DROP, nothing left to answer the knock), a real "fail", not cosmetic; (2) is there
// a FOREIGN fwknopd on this host (pid: host means this is a real question, not hypothetical --
// see fwknop.js's own CHAIN_NAME comment for the one already found live on this project's own
// development host, an unrelated systemd `fwknop-server.service` protecting SSH). That second
// case is never escalated past 'ok' -- this project's own chain name/no-flush config already
// make it harmless by construction -- but it is surfaced with the ONE instruction that still
// matters if someone edits this project's fwknop.js later: never rename this project's own
// chain to collide with the other service's, and never re-enable FLUSH_IPT_AT_INIT/_EXIT
// without first checking what chain that other fwknopd actually manages.
async function checkFwknop() {
  const anyGated = store.readAll().some((i) => (i.knockRequiredHosts || []).length > 0);
  // #71: the knock provider is chosen (knockProvider setting). Under 'none'/'external' there is no
  // builtin fwknopd on purpose -- the iptables gate + the forge's own login are the whole gate -- so
  // "not running" is EXPECTED there, not a fault. Only 'builtin' expects a running fwknopd.
  const provider = fwknop.knockProvider();
  // fwknopd now runs inside the privileged helper; isRunning() asks it over the socket. Helper
  // unreachable -> treat as not running (what a gated interface would experience); the forge-helper
  // check reports that root cause separately.
  const fwStat = await fwknop.status().catch(() => null);
  const alive = !!(fwStat && fwStat.running);
  // The chain this host's helper actually uses (may be a per-helper override on a multi-forge host).
  const chainName = (fwStat && fwStat.chain) || fwknop.CHAIN_NAME;

  let base;
  if (provider !== 'builtin') {
    base = {
      status: 'ok',
      detail: `ADB port-knock provider is "${provider}": no built-in fwknopd runs by design. Access is gated by the firewall rule (DOCKER-USER) plus the forge's own login; the SPA knock layer is ${provider === 'external' ? 'delegated to an external broker (plenum-fwknop)' : 'off'}.`,
    };
  } else {
    base = alive
      ? { status: 'ok', detail: `fwknopd running (built-in provider), using this project's own chain (${chainName}). The real gate on a knock-required interface is the forge's own login plus a temporary, per-source-IP firewall opening; the SPA "knock" is a best-effort extra layer (defense in depth), not the primary protection -- so an interface stays safe even where no fwknopd is present.` }
      : {
        status: anyGated ? 'fail' : 'warn',
        detail: anyGated
          ? 'The built-in fwknopd is not running, but at least one instance has an interface requiring a knock. The firewall DROP still gates the port, but the knock cannot be sent, so that interface cannot be opened until the built-in fwknopd is back (or switch the knock provider to "none").'
          : 'The built-in fwknopd is not running. No instance currently requires a knock, so nothing is affected yet.',
        fix: 'The built-in fwknopd runs inside the redroid-forge privileged helper (#71). Check the helper is installed and running on the host (helper/redroid-forge-helper.service) and that its socket is reachable, then its logs for the real fwknopd error. Common cause on a host that ALREADY runs fwknopd (e.g. for SSH): a port/binding clash -- in that case set the ADB port-knock provider to "None" in Settings (the firewall gate still protects the port), or later use the plenum-fwknop broker.',
      };
  }

  const foreign = await fwknop.detectForeignFwknopd().catch(() => []);
  if (foreign.length) {
    base.detail += ` Note: this host also runs ${foreign.length} fwknopd process(es) NOT started by redroid-forge (most likely an unrelated port-knock setup, e.g. for SSH).`;
    if (provider === 'builtin') {
      // Scenario 2 (issue #71): a host fwknopd already exists -- guide the admin instead of fighting it.
      if (base.status === 'ok') base.status = 'warn';
      base.fix = `${base.fix ? `${base.fix}\n\n` : ''}This host already runs its own fwknopd, so the recommended setup is NOT the built-in provider. Either: (1) set the ADB port-knock provider to "None" in Settings -- the firewall gate (DOCKER-USER) plus the forge's login still protect every ADB port, you just drop the extra SPA knock; or (2, later) run the optional plenum-fwknop broker to administer knocking for everything on the host and set the provider to "External". The built-in fwknopd uses a dedicated chain (${chainName}) and its own pid file so it does not flush or clash with the other one, but on a host without pcap it still competes for the SPA UDP port -- "None" avoids that entirely.`;
    } else {
      base.detail += ' This is expected and safe with the current provider (no built-in fwknopd runs).';
    }
  }

  // Real incident, 28/10/2026: an instance's traffic is DNAT'd (Docker's own bridge-network
  // port publishing) before it ever reaches INPUT, so this project's guard rules live in
  // DOCKER-USER instead (see fwknop.js's module header) -- an earlier, unrelated ACCEPT already
  // in that chain for the same container/port would shadow them exactly the same way the host's
  // own "ACCEPT * * tailscale0 -> 0.0.0.0/0" rule was first found doing in INPUT. Skips any
  // instance that is not currently running: with no container, there is no bridge IP, and
  // therefore no guard rule yet to be bypassed (applyKnockGuards only installs one once started).
  const bypassNotes = [];
  for (const inst of store.readAll()) {
    const hosts = inst.knockRequiredHosts || [];
    if (hosts.length === 0) continue;
    const containerIp = await runtime.getBridgeIp(inst.containerId).catch(() => undefined);
    if (!containerIp) continue;
    const bypassing = await fwknop.detectBypassingRules(containerIp).catch(() => []);
    if (bypassing.length) {
      bypassNotes.push(`"${inst.name}" (${hosts.join(', ')} on port ${inst.adbPort}) -- already let through by: ${bypassing.join(' | ')}`);
    }
  }
  if (bypassNotes.length) {
    if (base.status === 'ok') base.status = 'warn';
    base.detail += ` Note: the knock requirement has NO ACTUAL EFFECT for ${bypassNotes.length} instance(s) -- an earlier rule in DOCKER-USER already accepts that traffic before this project's own DROP is ever reached: ${bypassNotes.join('; ')}.`;
    base.fix = `${base.fix ? `${base.fix}\n\n` : ''}Either this is intentional (e.g. Tailscale is already a trusted network on this host, so gating its interface adds nothing -- in that case the knock requirement on that host can simply be turned off in Configure), or the earlier rule needs to be narrowed/moved so it stops shadowing this project's own DROP rule.`;
  }

  return base;
}

// #71 privileged helper: the piece that, on the host, applies an unprivileged instance's cgroup
// slice ceiling and loads its AppArmor profiles (the forge's own container cannot -- see
// forgeHelper.js). fail only if an unprivileged instance actually exists, warn otherwise (an
// all-privileged install does not use it yet).
async function checkForgeHelper({ ping = forgeHelper.ping, list = () => store.readAll() } = {}) {
  // Needed if any instance runs as a sandbox NOW, or will resolve to one on its next boot (a
  // 'default' instance under a global that is set to unprivileged) -- either way the helper is what
  // applies its slice ceiling and loads its AppArmor profiles.
  const anyUnprivileged = list().some((i) => unprivilegedLifecycle.isActiveUnprivileged(i) || unprivilegedLifecycle.isUnprivileged(i));
  let version;
  try { ({ version } = await ping()); } catch {
    return {
      status: anyUnprivileged ? 'fail' : 'warn',
      detail: anyUnprivileged
        ? 'The redroid-forge privileged helper is not reachable, but at least one unprivileged instance exists -- its cgroup slice ceiling cannot be (re)applied and its AppArmor profiles cannot be (re)loaded, so a (re)start may boot without an enforced memory/CPU cap.'
        : 'The redroid-forge privileged helper is not reachable. No unprivileged instance exists yet, so nothing is affected; creating one will boot without its enforced slice cap until the helper runs.',
      fix: 'Install and start the helper on the host (helper/redroid-forge-helper.service -- see helper/README.md) and bind-mount its socket directory (/run/redroid-forge) into the forge container.',
    };
  }
  return { status: 'ok', detail: `Helper reachable (protocol v${version}). Unprivileged instances' slice limits + AppArmor profiles go through it.` };
}

// Active video sessions (rewritten 21/11/2026, 1.0.0-beta.4). It used to count established TCP
// connections to each instance's ADB port, which in practice always warned: the host's single
// shared adb server (the one this app itself uses for the live preview, watchdogs, etc.) keeps a
// connection to every instance it has talked to, so it measured "adb knows this instance", not
// "someone is watching it". Now it looks where the answer actually is: the scrcpy-server
// processes running INSIDE each instance, classified by who started them --
//   - this forge's expanded viewer: launched by this backend and still tracked
//     (scrcpy/viewerSession.js's activeServerScids);
//   - left behind: launched the way this backend launches them (`cleanup=false`) but not tracked
//     by it -- a teardown that failed, or another forge on the same host; it may be encoding for
//     nobody. (Not from a backend restart: checked live, restarting the app container ends the
//     `adb shell` that holds the session, and Android ends the server with it.)
//   - external: anything else (desktop scrcpy, a phone/tablet scrcpy app).
// Still a heads-up (warn), never a blocker: what it is for is knowing, before rebuilding or
// recreating this app's container (which briefly drops the hwenc daemon), who would notice.
// Computed when the Doctor tab runs, like every other check.
function classifyScrcpyServers(psOutput, ownScids) {
  const out = { expanded: 0, leftBehind: 0, external: 0 };
  for (const line of String(psOutput || '').split('\n')) {
    if (!/^\s*app_process\b.*com\.genymobile\.scrcpy\.Server/.test(line)) continue;
    const scid = (/\bscid=([0-9a-f]+)/.exec(line) || [])[1];
    if (scid && ownScids.has(scid)) out.expanded++;
    else if (/\bcleanup=false\b/.test(line)) out.leftBehind++;
    else out.external++;
  }
  return out;
}

async function checkActiveVideoSessions({
  list = () => store.readAll(),
  isRunning = async (inst) => (await runtime.inspect(inst.containerId)).State.Status === 'running',
  psScrcpy = (inst) => runtime.exec(inst.containerId, ['sh', '-c', 'ps -A -o ARGS | grep "[c]om.genymobile.scrcpy.Server" || true']),
  ownScids = () => require('./scrcpy/viewerSession').activeServerScids(),
} = {}) {
  const instances = list().filter((i) => i.containerId);
  if (instances.length === 0) return { status: 'ok', detail: 'There are no instances to check.' };
  const own = ownScids();
  const parts = [];
  let leftBehindTotal = 0;
  const leftBehindInst = [];
  for (const inst of instances) {
    let running = false;
    try { running = await isRunning(inst); } catch { running = false; }
    if (!running) continue;
    let ps;
    try { ps = await psScrcpy(inst); } catch (e) { parts.push(`${inst.name}: could not check (${e.message})`); continue; }
    const c = classifyScrcpyServers(ps, own);
    const total = c.expanded + c.leftBehind + c.external;
    if (total === 0) continue;
    const kinds = [];
    if (c.expanded) kinds.push(`${c.expanded} expanded viewer`);
    if (c.external) kinds.push(`${c.external} external scrcpy`);
    if (c.leftBehind) kinds.push(`${c.leftBehind} LEFT BEHIND`);
    leftBehindTotal += c.leftBehind;
    if (c.leftBehind) leftBehindInst.push(inst);
    parts.push(`${inst.name}: ${total} (${kinds.join(', ')})`);
  }
  if (parts.length === 0) return { status: 'ok', detail: 'No instance has a video session (scrcpy) right now.' };
  const result = {
    status: 'warn',
    detail: `Video sessions right now -- ${parts.join('; ')}. Rebuilding or recreating the redroid-forge container `
      + 'briefly drops the hwenc daemon and interrupts them; worth a look before doing it.',
  };
  if (leftBehindTotal > 0) {
    result.detail += ` ${leftBehindTotal} session(s) look like an expanded viewer session this app is not tracking `
      + '(a teardown that failed, or another forge on this host): they may keep encoding for nobody.';
    result.fix = 'If no other forge on this host is showing that instance, restarting the instance ends the left-behind '
      + 'session.';
    result.actions = leftBehindInst.map(action.restart);
  }
  return result;
}

async function checkImagesPresent(deps = {}) {
  const catalog = deps.catalog || images;
  const localTags = deps.localTags || (await runtime.listLocalImageTags());
  return imagesPresentChecks(catalog, localTags);
}

// Report ONLY the catalog images actually in the local Docker. A known image you simply have not
// downloaded is no longer a red "fail" -- on a fresh install that painted the Doctor red for every
// image you were not using and scared newcomers at Milestone 1. The list of known/downloadable
// images with their support level already lives where it belongs (the New instance dialog, backed by
// /api/images, and docs/KNOWN-COMBINATIONS.md), not as Doctor failures. The one case that IS
// actionable -- no image present at all, so no instance can be created -- is a single `warn`, not a
// wall of red.
function imagesPresentChecks(catalog, localTags) {
  const present = catalog.filter((img) => localTags.has(img.dockerImage));
  const checks = present.map((img) => {
    const soporte = img.soporte === 'oficial' ? '✅ official' : '⚠️ community';
    const notaSoporte = img.notaSoporte ? ` ${img.notaSoporte}` : '';
    return {
      id: `image-${img.id}`,
      label: `Image present: ${img.label}`,
      status: 'ok',
      detail: `${img.dockerImage} is in the local Docker. Support: ${soporte}.${notaSoporte}`,
    };
  });
  if (present.length === 0) {
    const def = catalog.find((x) => x.soporte === 'oficial') || catalog[0];
    checks.push({
      id: 'image-none',
      label: 'redroid image downloaded',
      status: 'warn',
      detail: 'No redroid image from the catalog is in the local Docker yet, so you cannot create an '
        + 'instance. The New instance dialog lists the known images and their support level and offers '
        + 'to pull one; or pull it by hand.',
      fix: def ? [
        'Most catalog images are public on Docker Hub -- e.g. the default:',
        `  docker pull ${def.dockerImage}`,
        'Offline or private host? bring it over by hand:',
        `  docker save ${def.dockerImage} | gzip > ${def.id}.tar.gz`,
        '  # copy the file to this PC, then:',
        `  gunzip -c ${def.id}.tar.gz | docker load`,
      ].join('\n') : undefined,
    });
  }
  return checks;
}

// #47: what the Doctor offers to do about a finding, next to it. The frontend draws one button per
// action and translates `label` (an i18n key, with `params`):
//   { kind: 'open', tab }                     -> opens that tab of the UI, where it is done;
//   { kind: 'url', href }                     -> opens an outside page (new tab);
//   { kind: 'call', method, path, confirm? }  -> calls this app's own API (/api + path) and runs
//                                                the Doctor again. The API checks permissions as
//                                                usual: the button is only an offer.
const action = {
  open: (tab, label) => ({ kind: 'open', tab, label }),
  url: (href, label) => ({ kind: 'url', href, label }),
  cachedLimit: (inst, n) => ({
    kind: 'call', method: 'POST', path: `/instances/${encodeURIComponent(inst.id)}/apps/cached-limit`,
    body: { maxCachedApps: n }, label: 'doctor.action.setCachedLimit', params: { name: inst.name, n },
  }),
  restart: (inst) => ({
    kind: 'call', method: 'POST', path: `/instances/${encodeURIComponent(inst.id)}/restart`,
    label: 'doctor.action.restartInstance', params: { name: inst.name }, confirm: 'doctor.action.restartInstanceConfirm',
  }),
  // #75: require a knock on every knock-eligible interface this instance exposes (kept together with
  // whatever it already requires), so its ADB port stays closed until an authenticated user opens it.
  requireKnock: (inst, hosts) => ({
    kind: 'call', method: 'PUT', path: `/instances/${encodeURIComponent(inst.id)}/knock-hosts`,
    body: { knockRequiredHosts: hosts },
    label: 'doctor.action.requireKnock', params: { name: inst.name }, confirm: 'doctor.action.requireKnockConfirm',
  }),
};

// #75: instances whose ADB port is reachable beyond localhost on an interface with NO knock. redroid
// has no access control of its own, and while an instance is privileged, ADB there is root on the
// host -- this is always a strong finding, never silenced. An interface that already requires a knock
// is fine and not listed.
function checkAdbExposedWithoutKnock({ list = () => store.readAll() } = {}) {
  const id = 'adb-exposed-knock';
  const label = 'ADB ports exposed without a knock';
  const rows = [];
  for (const inst of list()) {
    const { withoutKnock, knockable } = instanceParams.exposedInterfaces(inst);
    if (withoutKnock.length) rows.push({ inst, withoutKnock, knockable });
  }
  if (rows.length === 0) {
    return [{ id, label, status: 'ok', detail: 'No instance exposes its ADB port beyond localhost without a knock.' }];
  }
  const detail = `${rows.length} instance(s) publish ADB beyond localhost with no knock: `
    + `${rows.map((r) => `"${r.inst.name}" (${r.withoutKnock.join(', ')})`).join('; ')}. `
    + 'redroid has no access control of its own -- anyone who can reach one of those addresses gets an '
    + 'ADB shell, and while instances are privileged that is root on the host. Require a knock, or bind '
    + 'ADB to localhost only.';
  // One "require a knock" action per instance that has a knock-eligible interface (the wildcard
  // 0.0.0.0 cannot be gated, so such an instance is listed but has no one-click fix).
  const actions = rows
    .filter((r) => r.knockable.length)
    .map((r) => action.requireKnock(r.inst, [...new Set([...(r.inst.knockRequiredHosts || []), ...r.knockable])]));
  return [{ id, label, status: 'fail', detail, ...(actions.length ? { actions } : {}) }];
}

// Google blocks GApps on uncertified instances if their Android ID (GSF) is not
// registered by hand at https://www.google.com/android/uncertified within 48
// hours of the first boot with GApps. This is a human step, not something the
// code can do on its own — this check only prevents it from being overlooked.
function checkAndroidIdRegistration({ list = () => store.readAll() } = {}) {
  const pending = list().filter((i) => i.hasGapps && !i.androidIdRegisteredAt);
  if (pending.length === 0) {
    return [{
      id: 'android-id-registration',
      label: 'Android ID registration (GApps)',
      status: 'ok',
      detail: 'There are no GApps instances pending registration (or you have none with GApps yet).',
    }];
  }

  return pending.map((i) => {
    const hoursSinceCreated = (Date.now() - new Date(i.createdAt).getTime()) / 3_600_000;
    const hoursLeft = Math.round(ANDROID_ID_DEADLINE_HOURS - hoursSinceCreated);
    if (!i.androidId) {
      return {
        id: `android-id-${i.id}`,
        label: `Android ID pending: ${i.name}`,
        status: 'warn',
        detail: `The Android ID of "${i.name}" could not be read yet (GMS may not have finished initializing). It retries by itself in the first minutes after startup; if it still does not show up after that, check it with GET /api/instances/${i.id}/android-id.`,
      };
    }
    return {
      id: `android-id-${i.id}`,
      label: `Android ID not registered: ${i.name}`,
      status: hoursLeft <= 0 ? 'fail' : 'warn',
      detail: hoursLeft <= 0
        ? `"${i.name}" has gone more than ${ANDROID_ID_DEADLINE_HOURS} h without registering its Android ID (${i.androidId}) — Google may already have blocked GApps access on this instance.`
        : `"${i.name}" has Android ID ${i.androidId} unregistered. About ${hoursLeft} h remain before Google blocks GApps on this instance.`,
      fix: [
        `1. Copy the Android ID: ${i.androidId}`,
        '2. Register it at https://www.google.com/android/uncertified',
        `3. Mark it as done: POST /api/instances/${i.id}/android-id/registered (or from the UI)`,
      ].join('\n'),
      actions: [
        action.url('https://www.google.com/android/uncertified', 'doctor.action.openUncertified'),
        {
          kind: 'call', method: 'POST', path: `/instances/${encodeURIComponent(i.id)}/android-id/registered`,
          label: 'doctor.action.markRegistered', params: { name: i.name }, confirm: 'doctor.action.markRegisteredConfirm',
        },
      ],
    };
  });
}

// The known redroid bug that the redroid-gralloc-fix module works around (redroid-doc#930): the file of EVERY instance is
// read, so an instance created before the module existed (or from an image where it did not apply) is not overlooked.
// It is a bug of redroid, not of redroid-forge: the check says so and where it was reported.
async function checkGrallocFix({ readFile = runtime.readFile, vendorOf = hwAccel.detectGpuVendor, list = () => store.readAll() } = {}) {
  const fix = require('../modules/redroid-gralloc-fix/integrate');
  const id = 'redroid-gralloc-fix';
  const label = 'Known redroid bug: gralloc crash on 10-bit formats';
  const vendor = await vendorOf();
  if (!fix.GPU_VENDORS.includes(vendor)) {
    return [{ id, label, status: 'ok', detail: `Host GPU "${vendor}": the bug is known on ${fix.GPU_VENDORS.join('/')} hosts only, nothing to check.` }];
  }
  const instances = list().filter((i) => i.containerId);
  if (instances.length === 0) return [{ id, label, status: 'ok', detail: 'There are no instances to check.' }];

  const buggy = [];
  const buggyInst = [];
  const partial = []; // patched, but Mesa's EGL still offers 10-bit configurations: an app that uses one draws a garbled picture
  const unknown = [];
  const videoMissingInst = [];
  const videoMissing = []; // 1.0.0-rc.5: the YV12 video layout patch, applied on the next start/restart
  const videoUnknown = [];
  let fixed = 0;
  for (const i of instances) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const { status, yv12 } = fix.patchGralloc(await readFile(i.containerId, fix.TARGET));
      if (yv12 === 'patched') { videoMissing.push(i.name); videoMissingInst.push(i); } // "it would be patched" = not applied yet
      else if (yv12 === 'unknown') videoUnknown.push(i.name);
      if (status === 'patched') { buggy.push(i.name); buggyInst.push(i); } // "it would be patched" = it still has the bug
      else if (status === 'already') {
        // eslint-disable-next-line no-await-in-loop
        const hasRc = await readFile(i.containerId, fix.RC_TARGET).then(() => true, () => false);
        if (hasRc) fixed += 1; else partial.push(i.name);
      } else unknown.push(i.name);
    } catch (e) {
      unknown.push(i.name);
    }
  }
  const results = [];
  if (buggy.length === 0) {
    const notes = [];
    if (partial.length) {
      notes.push(`${partial.length} instance(s) (${partial.slice(0, 4).join(', ')}) have only the 2-byte patch: the crash is avoided, but an app that uses a 10-bit EGL configuration (3DMark, some Unity games) draws a garbled picture (green tint, vertical stripes) because Mesa's EGL still offers them. Create the instance again with the redroid-gralloc-fix module, or add /vendor/etc/init/redroid-no-rgb10.rc while it is stopped.`);
    }
    if (unknown.length) {
      notes.push(`${unknown.length} could not be checked or carry another version of the file (${unknown.slice(0, 4).join(', ')}): an app asking for a 10-bit buffer could still restart Android there.`);
    }
    results.push({
      id,
      label,
      status: notes.length ? 'warn' : 'ok',
      detail: `${fixed} instance(s) have the workaround.${notes.length ? ` ${notes.join(' ')}` : ''}`,
    });
  } else results.push({
    id,
    label,
    status: 'warn',
    detail: `${buggy.length} instance(s) still have the redroid bug (${buggy.slice(0, 6).join(', ')}${buggy.length > 6 ? ', ...' : ''}): when an app asks for a 10-bit buffer (RGBA_1010102, P010: Unity 6 games, benchmarks, HDR) the graphics allocator dies with SIGFPE and the whole of Android restarts inside the container. It is a known bug of redroid, reported at https://github.com/remote-android/redroid-doc/issues/930.`,
    fix: 'Restart the instance: the redroid-gralloc-fix module patches its copy of gralloc.gbm.so before every start and restart (accept its current contract first if the Modules page asks for it).',
    actions: buggyInst.slice(0, 6).map(action.restart),
  });

  const videoLabel = 'Known redroid bug: video (YV12) crashes Android or shows stripes';
  const videoNotes = [];
  if (videoMissing.length) {
    videoNotes.push(`${videoMissing.length} instance(s) do not have the video fix yet (${videoMissing.slice(0, 6).join(', ')}${videoMissing.length > 6 ? ', ...' : ''}): a video in an app or an ad can still restart Android there. It is applied on the next restart.`);
  }
  if (videoUnknown.length) {
    videoNotes.push(`${videoUnknown.length} carry a version of the file the video fix does not recognise (${videoUnknown.slice(0, 4).join(', ')}): left as it is.`);
  }
  results.push({
    id: 'redroid-gralloc-fix-video',
    label: videoLabel,
    status: videoNotes.length ? 'warn' : 'ok',
    detail: videoNotes.length ? videoNotes.join(' ') : `All ${instances.length} instance(s) have the video fix.`,
    ...(videoMissing.length ? {
      fix: 'Restart those instances (accept the redroid-gralloc-fix contract on the Modules page first if it asks for it).',
      actions: videoMissingInst.slice(0, 6).map(action.restart),
    } : {}),
  });
  return results;
}

// Known-combinations database (docs/KNOWN-COMBINATIONS.md). Informative: never
// 'fail' because of age -- the app works the same without it, it just knows less
// about which combinations are validated.
// 1.0.0-beta.4: opening the Doctor checks GitHub for a newer database right then (when the
// automatic check is on and this build has trusted keys -- the same conditions as the daily
// check), instead of only reporting the last daily result; when one is published the check
// carries `updateAvailable`/`remoteSerial` and the Doctor tab shows an Update button
// (POST /api/db/update, admin only). Applying stays an explicit action, as designed.
async function checkKnownDb({ runCheck = null, gpuPci = () => hwAccel.detectGpuPci() } = {}) {
  const knownDbStore = require('./knownDbStore');
  const updater = require('./knownDbUpdate');
  try {
    const cur = knownDbStore.loadCurrent();
    const s = knownDbStore.summarize(cur);
    const origen = s.source === 'snapshot' ? 'this version\'s snapshot' : 'downloaded database';
    // #55: host-mode verdicts are per GPU family; say which one this host is, or that it has none.
    const pci = await Promise.resolve().then(gpuPci).catch(() => null);
    const fam = require('./knownDb').familyOfPci(cur.db, pci);
    const gpuLine = fam
      ? ` This host's GPU (${pci}) is in the family "${fam.id}".`
      : ` This host's GPU${pci ? ` (${pci})` : ''} is in no GPU family of the database: in host GPU mode nothing is validated for it yet.`;
    const detail = `Database serial ${s.serial} (${s.generatedAt.slice(0, 10)}, ${origen}): ${s.counts.combinaciones} combination(s), ${s.counts.oficiales} validated by the project.${gpuLine}`;
    let last = updater.getLastCheck();
    if (runCheck) {
      last = await runCheck().catch(() => last); // injected (tests)
    } else if (updater.getConfig().chequeoAutomatico && updater.loadTrustedKeys().length) {
      last = await updater.runCheck().catch(() => last);
    }
    const available = !!(last && last.ok && last.disponible);
    const needsForge = !!(last && last.ok && last.requiereForge);
    const nueva = available ? ` A newer database is published (serial ${last.serialRemoto}): use the Update button.`
      : needsForge ? ` A newer database is published (serial ${last.serialRemoto}), but it needs redroid-forge ${last.requiereForge} or later: it comes with that update.` : '';
    const extra = available ? { updateAvailable: true, remoteSerial: last.serialRemoto } : {};
    if (s.warnings.length) {
      return { status: 'warn', detail: `${detail}${nueva} Warnings: ${s.warnings.join('; ')}`, ...extra };
    }
    return { status: available ? 'warn' : 'ok', detail: `${detail}${nueva}`, ...extra };
  } catch (e) {
    return {
      status: 'warn',
      detail: `Could not load the known-combinations database: ${e.message}. Without it every combination is treated as "no known support".`,
    };
  }
}

// Real incident, server01, 10/11/2026: creating an instance failed with Docker's own 500 "Bind
// for 0.0.0.0:5555 failed: port is already allocated" -- the DEFAULT ADB port range (5555-5595)
// silently overlapped with ports a completely unrelated, non-redroid-forge orchestrator on that
// host (a legacy `jg-redroid-svc-*` container setup) already held. Docker only reports that at
// `docker create` time, mid-creation, with no indication beforehand that the configured range
// was never free to begin with. This check surfaces the same conflict ahead of time, against the
// WHOLE host (portAllocator.listeningPorts() relies on `network_mode: host` to see real host
// sockets, not just this container's own namespace) -- not only this project's other checkouts,
// which is all the README's "second instance" guidance protected against before this. The range
// itself and the `ss` lookup both now live in portAllocator.js, shared with the Settings range
// field and the per-instance port field (routes/settings.js, routes/instances.js) -- this check
// is just one more reader of it, not its own copy.
async function checkAdbPortRange() {
  const { start, end } = portAllocator.range();
  let taken;
  let total;
  try {
    ({ total, taken } = await portAllocator.rangeStatus({ start, end }));
  } catch (e) {
    return {
      status: 'warn',
      detail: `Could not check host ports (ss failed: ${e.message}) -- the ADB port range (${start}-${end}) was not verified against other processes on the host.`,
    };
  }
  if (taken.length === 0) {
    return { status: 'ok', detail: `ADB port range (${start}-${end}): no port already held by something else on the host.` };
  }
  return {
    status: taken.length >= total ? 'fail' : 'warn',
    detail: `ADB port range (${start}-${end}): ${taken.length} of ${total} port(s) are already bound by something else on the host, not one of this project's own instances (e.g. ${taken.slice(0, 6).join(', ')}${taken.length > 6 ? ', ...' : ''}). An instance that lands on one of these fails at docker create with "port is already allocated".`,
    fix: 'Run "ss -ltn" on the host to see everything already listening, then pick a range that avoids it in Settings -- "ADB port range" applies live, no restart needed.',
  };
}

// Locked instances (1.0.0-beta.4): informational, so a lock is never forgotten.
function checkLockedInstances({ list = () => store.readAll() } = {}) {
  const locked = list().filter((i) => i.locked);
  if (locked.length === 0) return { status: 'ok', detail: 'No instance is locked.' };
  return {
    status: 'ok',
    detail: `${locked.length} locked instance(s) (cannot be started, restarted or deleted until unlocked): `
      + locked.map((i) => `${i.name} -- ${i.locked.reason || 'no reason given'} (by ${i.locked.by || '?'}, ${i.locked.at || '?'})`).join('; '),
  };
}

// #69: ids that instances still name as owner or creator but that match no identity -- accounts
// removed before redroid-forge removed them from their instances too. They grant nothing (they
// cannot log in), but they confuse the owners editor and the quotas.
function checkInstanceOwners({ list = () => store.readAll(), isKnown = require('./instanceOwnership').identityExists, authMode = require('./auth').AUTH_MODE } = {}) {
  if (authMode === 'none') return { status: 'ok', detail: 'Login is off (REDROID_FORGE_AUTH=none), so instances have no owners to check.' };
  const found = require('./instanceOwnership').orphans(list(), isKnown);
  if (found.length === 0) return { status: 'ok', detail: 'Every owner and creator of an instance is a known identity.' };
  const names = [...new Set(found.flatMap((o) => o.instances))];
  return {
    status: 'warn',
    detail: `${found.length} removed identit${found.length === 1 ? 'y is' : 'ies are'} still named as owner or creator of: ${names.join(', ')}. `
      + 'They cannot log in, so they grant nothing, but the owners list shows ids that match nobody and quotas count against nobody.',
    fix: 'Remove them from those instances. An instance left with no owner goes to you.',
    actions: [{
      kind: 'call', method: 'POST', path: '/auth/identities/orphans/forget',
      label: 'doctor.action.forgetOrphanOwners', params: { n: found.length }, confirm: 'doctor.action.forgetOrphanOwnersConfirm',
    }],
  };
}

// #58: the legacy "loopback is admin" trust, kept on for installs that predate API tokens. A warning
// (never a failure) until the admin moves local tools to tokens and turns it off.
function checkLoopbackTrust({ authMode = require('./auth').AUTH_MODE, trust = require('./loopbackTrust') } = {}) {
  if (authMode === 'none') {
    return { status: 'ok', detail: 'Login is off (REDROID_FORGE_AUTH=none), so this does not apply.' };
  }
  if (!trust.enabled()) {
    return { status: 'ok', detail: 'Off: requests from this host need a login or an API token like any other.' };
  }
  return {
    status: 'warn',
    detail: 'On (legacy): any request from this host itself (127.0.0.1) without X-Forwarded-For is an admin with no login. '
      + 'Every local user of the host is then an admin, and a reverse proxy on this host that does not send '
      + 'X-Forwarded-For (nginx with a bare proxy_pass) makes every visitor one. It stays on only so that local '
      + 'tools written for older versions keep working; it goes away in 2.0.0.',
    fix: trust.source() === 'env'
      ? '1. Give each local tool its own API token (Identities -> API tokens) and send it as "Authorization: Bearer <token>".\n'
        + '2. Set REDROID_FORGE_TRUST_LOOPBACK=0 in .env (it is set to 1 there now) and restart.'
      : '1. Give each local tool its own API token (Identities -> API tokens) and send it as "Authorization: Bearer <token>".\n'
        + '2. Turn the legacy loopback trust off in Identities -> API tokens.',
    actions: [action.open('identities', 'doctor.action.openIdentities')],
  };
}

// H-04a: surface the no-login state in the UI, not just the startup log. Auth mode "none" means
// every request is a full admin with no login -- fine as a first-boot bootstrap, a standing risk if
// an install is ever left that way. auth.js logs a loud banner for the same state; this makes it
// visible (and self-explaining) wherever Doctor runs.
function checkAuthentication({ authMode = require('./auth').AUTH_MODE } = {}) {
  if (authMode !== 'none') {
    return { status: 'ok', detail: `Login is on (auth mode "${authMode}"): every request needs a session cookie or an API token.` };
  }
  return {
    status: 'warn',
    detail: 'No authentication: every request to this forge has full admin access with no login. '
      + 'This is only meant as a first-boot setup state -- anyone who can reach the app is an admin, '
      + 'and instances have no owners.',
    fix: 'Open the Identities setup wizard, create an admin account and choose a real auth mode '
      + '(local, OIDC, or both), then restart.',
    actions: [action.open('identities', 'doctor.action.openIdentities')],
  };
}

// #59: which sites may embed the UI in a frame.
function checkFrameAncestors({ fa = require('./frameAncestors') } = {}) {
  const p = fa.policy();
  const bad = p.invalid.length
    ? ` Ignored in REDROID_FORGE_FRAME_ANCESTORS (not an origin like https://dashboard.example.org): ${p.invalid.join(', ')}.`
    : '';
  if (p.mode === 'self') {
    return { status: bad ? 'warn' : 'ok', detail: `Only this app itself may show the UI in a frame.${bad}` };
  }
  if (p.mode === 'list') {
    return { status: bad ? 'warn' : 'ok', detail: `This app and ${p.origins.join(', ')} may show the UI in a frame.${bad}` };
  }
  return {
    status: 'warn',
    detail: (p.source === 'env' ? 'REDROID_FORGE_FRAME_ANCESTORS=* lets' : 'On (legacy): this install was set up before 1.1.0, so')
      + ' any website can show this UI inside an invisible frame and trick a logged-in user into clicking'
      + ' buttons in it (clickjacking).',
    fix: 'Set REDROID_FORGE_FRAME_ANCESTORS in .env and restart: "self" if nothing embeds the UI, or the origin of the '
      + 'dashboard that does (e.g. REDROID_FORGE_FRAME_ANCESTORS=https://dashboard.example.org).',
  };
}

// The host's swap in MB (the forge container sees the host's /proc/meminfo), or null if unreadable.
function readHostSwapMb() {
  try {
    const m = require('fs').readFileSync('/proc/meminfo', 'utf8').match(/^SwapTotal:\s+(\d+)/m);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch { return null; }
}

// #54: the memory limits of the running instances, video headroom included, against the host's RAM.
// Limits are ceilings, not reservations, so going over is not an error -- but past the host's RAM,
// instances that all fill up at once make the HOST run out of memory, not just one instance.
async function checkHostMemory({
  instances = () => store.readAll(),
  isRunning = (i) => runtime.isRunning(i.containerId),
  headroomMb = () => require('./videoMemory').headroomMb(),
  hostMb = () => Math.round(require('os').totalmem() / (1024 * 1024)),
  hostSwapMb = readHostSwapMb,
} = {}) {
  const withContainer = instances().filter((i) => i.containerId);
  const liveness = await Promise.all(withContainer.map((i) => Promise.resolve(isRunning(i))));
  const running = withContainer.filter((_, ix) => liveness[ix]);
  const limited = running.filter((i) => i.memoryMb);
  const unlimited = running.length - limited.length;
  const extra = headroomMb();
  const chosen = limited.reduce((n, i) => n + i.memoryMb, 0);
  const total = chosen + extra * limited.length;
  const host = hostMb();
  const noLimit = unlimited ? ` ${unlimited} running instance(s) have no memory limit and are not counted.` : '';
  const sum = `${limited.length} running instance(s) with a limit: ${chosen} MB chosen + ${extra * limited.length} MB `
    + `for video sessions = ${total} MB, on a host with ${host} MB.${noLimit}`;
  // #39: swap given to instances only exists if the host has that much swap.
  const swapChosen = limited.reduce((n, i) => n + (i.swapMb || 0), 0);
  if (swapChosen > 0) {
    const hostSwap = hostSwapMb();
    const swapSum = ` Swap: ${swapChosen} MB given to running instances, host has ${hostSwap} MB.`;
    if (hostSwap !== null && swapChosen > hostSwap) {
      return {
        status: 'warn',
        detail: `${sum}${swapSum} ${hostSwap === 0 ? 'The host has no swap, so the instances get none.' : 'The host has less swap than that, so the instances may not get all of it.'}`,
        fix: 'Add swap on the host (a swap file is enough), or lower the swap of the instances.',
        actions: [action.open('instances', 'doctor.action.openInstances')],
      };
    }
    if (total <= host) return { status: 'ok', detail: `${sum}${swapSum}` };
  }
  if (total <= host) return { status: 'ok', detail: sum };
  return {
    status: 'warn',
    detail: `${sum} If they all fill up at once, the host itself runs out of memory.`,
    fix: 'Lower the memory of some instances, stop the ones not in use, or lower the memory for video sessions in Settings.',
    actions: [action.open('instances', 'doctor.action.openInstances'), action.open('settings', 'doctor.action.openSettings')],
  };
}

// #47: modules that instances use whose current contract nobody has accepted yet (a new install, or
// the module's contract changed in an update). Until it is accepted, the module is not applied:
// creating, starting or recreating such an instance asks for it.
function checkModuleContracts({
  instances = () => store.readAll(),
  requiredFor = (i) => require('../routes/instances').requiredModuleIdsFor(i),
  manifest = (id) => require('./moduleManifests').get(id),
  accepted = (id, version) => require('./moduleAcceptance').isAccepted(id, version),
} = {}) {
  const pending = new Map(); // module id -> instance names
  for (const inst of instances()) {
    for (const id of requiredFor(inst) || []) {
      const m = manifest(id);
      if (!m || accepted(id, m.version)) continue;
      if (!pending.has(id)) pending.set(id, []);
      pending.get(id).push(inst.name);
    }
  }
  if (pending.size === 0) {
    return { status: 'ok', detail: 'Every module your instances use has its current contract accepted.' };
  }
  const list = [...pending].map(([id, names]) => `${id} (${names.slice(0, 4).join(', ')}${names.length > 4 ? ', ...' : ''})`);
  return {
    status: 'warn',
    detail: `${pending.size} module contract(s) wait for acceptance: ${list.join('; ')}. Until then those modules are not `
      + 'applied, and starting or recreating those instances asks for it.',
    fix: 'Read and accept the contract on the Modules page.',
    actions: [action.open('modules', 'doctor.action.openModules')],
  };
}

// #66: the Android side of hwenc/hwdec is copied into an instance at creation (or recreate) and stays there;
// the daemon and the artifacts folder change on their own. An instance whose Android side came from other
// artifacts than this host has today keeps the old one until it is recreated.
function checkHwencAndroidSide({
  list = () => store.readAll(),
  catalog = require('../../images.json'),
  digestOf = (v) => require('./codec2Service').artifactsDigest(v),
} = {}) {
  const withHw = list().filter((i) => (i.requiredModuleIds || []).some((id) => id === 'hwenc' || id === 'hwdec'));
  if (withHw.length === 0) return { status: 'ok', detail: 'No instance uses hwenc or hwdec.' };
  const stale = [];
  const unknown = [];
  for (const inst of withHw) {
    const img = catalog.find((x) => x.id === inst.imageId);
    const now = img ? digestOf(img.androidVersion) : null;
    if (!inst.hwencAndroid || !inst.hwencAndroid.digest) unknown.push(inst.name);
    else if (now && inst.hwencAndroid.digest !== now) stale.push(inst.name);
  }
  const notRecorded = unknown.length
    ? ` Not recorded for ${unknown.join(', ')} (created before redroid-forge 1.2.0): it is recorded at the next recreate.`
    : '';
  if (stale.length === 0) {
    return { status: 'ok', detail: `The instances with hwenc/hwdec have the Android side of today's artifacts.${notRecorded}` };
  }
  return {
    status: 'warn',
    detail: `${stale.join(', ')} ${stale.length === 1 ? 'has' : 'have'} an Android side of hwenc/hwdec from other `
      + 'artifacts than this host has now: the files were copied in when the instance was created, and a restart '
      + `does not replace them. It may not match the video daemon.${notRecorded}`,
    fix: 'Recreate it from the instance\'s Configure panel (saving there recreates the container and keeps its /data): it gets today\'s files.',
  };
}

// #50: instances that keep Android's own cached-apps limit (1024 in redroid; a phone keeps about 32): every app
// opened since the start stays loaded until memory runs out. New instances get 16; older ones are only
// changed when someone presses the button.
function checkCachedAppsLimit({ list = () => store.readAll() } = {}) {
  const n = require('./dedicatedApp').DEFAULT_CACHED_LIMIT;
  const open = list().filter((i) => !Number.isInteger(i.maxCachedApps));
  if (open.length === 0) return { status: 'ok', detail: 'Every instance has a limit on the apps Android keeps cached.' };
  return {
    status: 'warn',
    detail: `${open.map((i) => i.name).join(', ')} ${open.length === 1 ? 'keeps' : 'keep'} Android's own limit on cached apps, `
      + '1024 in redroid: every app opened since the start (the Play Store, a browser an ad opened...) stays loaded until '
      + 'memory runs out and Android has to close something, sometimes the app in use.',
    fix: `Set it to ${n} (a phone keeps about 32), or lower it further in the instance's Apps in memory. It applies right away.`,
    actions: open.map((i) => action.cachedLimit(i, n)),
  };
}

// #66: an older redroid-forge running on data a newer one already used (a downgrade).
function checkDataVersion({ dv = require('./dataVersion') } = {}) {
  const newer = dv.newerThanCurrent();
  if (!newer) return { status: 'ok', detail: `This data has not been used by a newer redroid-forge than this one (${dv.CURRENT}).` };
  return {
    status: 'warn',
    detail: `This data was already used by redroid-forge ${newer}, newer than this ${dv.CURRENT}. What came after `
      + `${dv.CURRENT} is not known here: settings and fields added later are not shown or applied, and can be `
      + 'lost if this version rewrites the record that holds them.',
    fix: `Go back to redroid-forge ${newer} or later. Changing settings or recreating instances on this version can lose what the newer one stored.`,
  };
}

async function runAll() {
  const [
    dockerSocket, dockerProxy, hwsim, imagePresence, hwAccelCheck, nvencCheck, venus3dCheck, grallocFix, fwknopCheck,
    activeAdb, adbPortRange, knownDb, forgeHelperCheck, hostSysctlCheck, binderfsCheck, hostMemoryCheck,
  ] = await Promise.all([
    checkDockerSocket(),
    checkDockerProxy(),
    checkHwsim(),
    checkImagesPresent(),
    checkHwAccel(),
    checkNvenc(),
    checkVenus3d(),
    checkGrallocFix().catch((e) => [{ id: 'redroid-gralloc-fix', label: 'Known redroid bug: gralloc crash on 10-bit formats', status: 'warn', detail: `could not be checked: ${e.message}` }]),
    checkFwknop(),
    checkActiveVideoSessions(),
    checkAdbPortRange(),
    checkKnownDb(),
    checkForgeHelper(),
    require('./hostSysctl').check().catch((e) => ({ status: 'warn', detail: `host-sysctl check failed: ${e.message}` })),
    checkBinderfs().catch((e) => ({ status: 'warn', detail: `binderfs check failed: ${e.message}` })),
    checkHostMemory().catch((e) => ({ status: 'warn', detail: `host-memory check failed: ${e.message}` })),
  ]);

  const checks = [
    { id: 'docker-socket', label: 'Docker socket', ...dockerSocket },
    { id: 'docker-proxy', label: 'Docker access (filtering proxy, #71)', ...dockerProxy },
    { id: 'cpu-count', label: 'Host CPU cores', ...checkCpuCount() },
    { id: 'binderfs', label: 'binder device nodes', ...binderfsCheck },
    { id: 'loop-devices', label: 'Loop devices', ...checkLoopDevices() },
    { id: 'ext4-module', label: 'ext4 module (APEX mounting through loop)', ...checkExt4Module() },
    { id: 'data-fs', label: '/app/data filesystem', ...checkDataVolumeFilesystem() },
    { id: 'hwsim', label: 'mac80211_hwsim (fake WiFi)', ...hwsim },
    { id: 'gpu', label: 'GPU / /dev/dri', ...checkGpu() },
    { id: 'hw-accel', label: 'HW acceleration (hwenc, VA-API)', ...hwAccelCheck },
    { id: 'hw-accel-nvenc', label: 'HW acceleration (nvenc, NVIDIA)', ...nvencCheck },
    { id: 'hw-accel-venus3d', label: 'HW acceleration (venus3d, NVIDIA 3D)', ...venus3dCheck },
    { id: 'known-db', label: 'Known-combinations database', ...knownDb },
    { id: 'fwknop', label: 'Port-knocking (fwknop)', ...fwknopCheck },
    { id: 'forge-helper', label: 'Privileged helper (unprivileged instances)', ...forgeHelperCheck },
    { id: 'active-video-sessions', label: 'Active video sessions (scrcpy)', ...activeAdb },
    { id: 'adb-port-range', label: 'ADB port range availability', ...adbPortRange },
    { id: 'locked-instances', label: 'Locked instances', ...checkLockedInstances() },
    { id: 'host-sysctl', label: 'Host kernel settings that Android overwrites', ...hostSysctlCheck },
    { id: 'authentication', label: 'Authentication', ...checkAuthentication() },
    { id: 'instance-owners', label: 'Instance owners that no longer exist', ...checkInstanceOwners() },
    { id: 'loopback-trust', label: 'Local requests without login (legacy)', ...checkLoopbackTrust() },
    { id: 'frame-ancestors', label: 'Sites allowed to embed the UI', ...checkFrameAncestors() },
    { id: 'host-memory', label: 'Instance memory against the host', ...hostMemoryCheck },
    { id: 'module-contracts', label: 'Module contracts waiting for acceptance', ...checkModuleContracts() },
    { id: 'module-artifacts', label: 'Module artifacts (downloadable / bring-your-own)', ...checkModuleArtifacts() },
    { id: 'data-version', label: 'Data used by a newer redroid-forge', ...checkDataVersion() },
    { id: 'cached-apps-limit', label: 'Cached apps per instance', ...checkCachedAppsLimit() },
    { id: 'hwenc-android-side', label: 'Android side of hwenc/hwdec', ...checkHwencAndroidSide() },
    ...imagePresence,
    ...grallocFix,
    ...checkAndroidIdRegistration(),
    ...checkAdbExposedWithoutKnock(),
  ];

  return checks;
}

// What a non-admin sees (1.0.0-beta.11): only the checks about THEIR OWN instances, plus a yes/no
// "the host has a problem" -- never the host details themselves (hardware, firewall, GPU stack) nor
// anything about other people's instances. Only "fail" counts as a host problem: some host checks
// sit at "warn" by design on a healthy install (fwknop on a host that does not use it), and a
// permanent "ask your admin" nobody can clear would teach people to ignore it.
const INSTANCE_CHECK = /^(active-video-sessions|locked-instances|redroid-gralloc-fix|android-id-)/;

async function runForUser(instances, { all = runAll } = {}) {
  const list = () => instances;
  const [full, video, gralloc] = await Promise.all([
    all(),
    checkActiveVideoSessions({ list }).catch((e) => ({ status: 'warn', detail: `could not be checked: ${e.message}` })),
    checkGrallocFix({ list }).catch((e) => [{ id: 'redroid-gralloc-fix', label: 'Known redroid bug: gralloc crash on 10-bit formats', status: 'warn', detail: `could not be checked: ${e.message}` }]),
  ]);
  const hostProblem = full.some((c) => !INSTANCE_CHECK.test(c.id) && c.status === 'fail');
  return {
    scope: 'user',
    hostProblem,
    checks: [
      { id: 'active-video-sessions', label: 'Active video sessions (scrcpy)', ...video },
      { id: 'locked-instances', label: 'Locked instances', ...checkLockedInstances({ list }) },
      ...gralloc,
      ...checkAndroidIdRegistration({ list }),
    ],
  };
}

module.exports = {
  checkGpu, checkModuleArtifacts,
  checkInstanceOwners, imagesPresentChecks,
  checkLoopbackTrust, checkAuthentication, checkFrameAncestors, checkDataVersion, checkHwencAndroidSide, checkCachedAppsLimit, checkHostMemory, checkModuleContracts, checkAndroidIdRegistration, runAll, runForUser, checkKnownDb, checkGrallocFix, checkActiveVideoSessions, classifyScrcpyServers, checkAdbPortRange, checkLockedInstances, checkAdbExposedWithoutKnock, checkLoopDevices };
