'use strict';

// #70 -- builds the Docker create config for an UNPRIVILEGED instance: the opposite of
// `Privileged: true`. Everything the instance is allowed is named explicitly, and the enforced
// resource ceiling lives on a parent slice above the instance's cgroup namespace (set by
// instanceCgroup.js after start), so the instance cannot raise its own limits.
//
// The AppArmor profiles (redroid-forge-instance-setup / redroid-forge-instance) must already be
// loaded in the host kernel (loaded via the #71 helper); here they are referenced by name. The
// seccomp profile is a JSON file whose CONTENT is inlined into SecurityOpt -- the Docker daemon
// does not read a client-side path the way the `docker` CLI does.
//
// Assets live in backend/assets/instance-sandbox/ and are bind-mounted read-only into the
// container under /.redroid-forge/; a static busybox is the entrypoint and runs setup.sh, which
// fakes everything host-global on tmpfs and then execs Android's init under the strict profile.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const forgeHelper = require('./forgeHelper');

// GHSA-pwxr: in the walled posture the sandbox bind sources (busybox + setup.sh) must live in a
// root-owned dir, not the old forge-writable sandbox-assets (a writable bind source is a TOCTOU-able
// symlink escape). When set, ensureHostAssets ships them from the forge's own image to the helper,
// which writes them root-owned next to the AppArmor/seccomp assets. Off = the direct on-host path.
const ASSETS_VIA_HELPER = /^(1|true|yes)$/i.test(process.env.REDROID_FORGE_SANDBOX_ASSETS_VIA_HELPER || '');

const ASSET_DIR = process.env.REDROID_FORGE_SANDBOX_ASSET_DIR
  || path.join(__dirname, '..', '..', 'assets', 'instance-sandbox');
// Where the SAME assets live on the HOST. When the forge runs in a container its code path
// (ASSET_DIR, e.g. /app/backend/...) is NOT a valid Docker bind source -- the daemon resolves bind
// sources on the host. The seccomp JSON is read in-container (readFileSync, ASSET_DIR); setup.sh is
// BIND-mounted, so its source must be the host path. Same split meminfoFix.js relies on. Defaults
// to ASSET_DIR (forge run directly on the host, where the two coincide). When it DIFFERS (the forge
// runs containerised), ensureHostAssets() MATERIALISES setup.sh + busybox into it from the image --
// see docker-compose.yml, which points this at a bind-mounted host==container writable dir.
const ASSET_DIR_HOST = process.env.REDROID_FORGE_SANDBOX_ASSET_DIR_HOST || ASSET_DIR;
// The static busybox used as the sandbox pre-init. On a forge running directly on the host this is
// the host's own /usr/bin/busybox. Containerised, the image's /bin/busybox is musl-DYNAMIC (Alpine)
// and CANNOT run inside an Android instance -- so the image ships busybox-static and the forge
// materialises it to a host==container path (set here by docker-compose.yml).
const BUSYBOX_HOST = process.env.REDROID_FORGE_BUSYBOX || '/usr/bin/busybox';
// The image's static busybox, copied from when materialising (Alpine's busybox-static package).
const BUSYBOX_IMAGE_SRC = process.env.REDROID_FORGE_BUSYBOX_IMAGE_SRC || '/bin/busybox.static';

// Capabilities added back after dropping ALL. Two groups, kept as one sorted constant so a Doctor
// check / test can assert nothing silently crept in:
//   1. Docker's DEFAULT runtime set -- the baseline Android's init itself needs and which
//      `CapDrop:[ALL]` would otherwise remove. CONFIRMED (#70, 11/12): without CHOWN, init's
//      StartPropertyService lchown of /dev/socket/property_service_for_system fails EPERM ->
//      InitFatalReboot; SETGID (setgroups), SETUID, FOWNER, MKNOD are needed the same way.
//   2. The extras redroid/Android needs ON TOP of that baseline (SYS_ADMIN for its own mounts,
//      SYS_PTRACE, NET_ADMIN, etc.). PERFMON is deliberately NOT here (see the design doc).
// Deliberately still dropped (not in either group): PERFMON, SYS_MODULE, SYS_RAWIO, SYS_BOOT,
// SYS_TIME, SYS_PACCT, MAC_ADMIN/OVERRIDE, BPF, CHECKPOINT_RESTORE, LINUX_IMMUTABLE, SYS_TTY_CONFIG.
const CAPS = [
  // group 1: Docker default baseline
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD',
  'NET_BIND_SERVICE', 'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
  // group 2: redroid/Android extras
  'AUDIT_CONTROL', 'BLOCK_SUSPEND', 'DAC_READ_SEARCH', 'IPC_LOCK', 'NET_ADMIN', 'SYSLOG',
  'SYS_ADMIN', 'SYS_NICE', 'SYS_PTRACE', 'SYS_RESOURCE', 'WAKE_ALARM',
];

const PROFILE_SETUP = 'redroid-forge-instance-setup';
const PROFILE_STRICT = 'redroid-forge-instance';
const SECCOMP_FILE = 'redroid-forge-instance.seccomp.json';
const SETUP_FILE = 'setup.sh';

// In-container asset paths (must match setup.sh's own `$RF` and shebang).
const RF = '/.redroid-forge';
const C_BUSYBOX = `${RF}/busybox`;
const C_SETUP = `${RF}/setup.sh`;
const C_PAYLOAD = `${RF}/payload`;

// Boot args redroid needs to pick the real GPU composer (without them ro.hardware=unknown and it
// falls back to framebuffer -- cost ~1 h in the experiment to find).
const REQUIRED_BOOT_ARGS = ['qemu=1', 'androidboot.hardware=redroid'];

function sliceName(instanceId) {
  // systemd slice naming: no dots inside the unit name. instanceId is hex, safe as-is.
  return `redroid-forge-${instanceId}.slice`;
}

function securityOpt({ assetDir = ASSET_DIR } = {}) {
  const seccomp = fs.readFileSync(path.join(assetDir, SECCOMP_FILE), 'utf8');
  // AppArmor: the container ENTERS under the setup profile; setup.sh switches to the strict one
  // for Android via /proc/self/attr/.../exec. seccomp: inline JSON content, not a path.
  return [`seccomp=${seccomp}`, `apparmor=${PROFILE_SETUP}`];
}

// The sandbox-specific HostConfig fields, to merge over the base create config. `loopRules` comes
// from loopReservation.reserve(); `renderNode` is the host render node (host GPU mode); the binder
// nodes come from the caller as Binds, and `binderRules` are the matching device-cgroup rules
// (binder.binderDeviceRules) -- binderfs is 'c 238:* rmw', legacy binder is the real misc major
// (#88). Default keeps the binderfs rule so a caller that omits it behaves as before.
function hostConfig({
  instanceId, loopRules = [], renderNode = '/dev/dri/renderD128', assetDir = ASSET_DIR,
  extraDevices = [], extraDeviceRules = [], binderRules = ['c 238:* rmw'],
}) {
  const devices = [
    { PathOnHost: '/dev/loop-control', PathInContainer: '/dev/loop-control', CgroupPermissions: 'rwm' },
    { PathOnHost: renderNode, PathInContainer: renderNode, CgroupPermissions: 'rwm' },
    { PathOnHost: '/dev/dma_heap/system', PathInContainer: '/dev/dma_heap/system', CgroupPermissions: 'rwm' },
    // redroid's init logs its whole boot to /dev/kmsg; a privileged container has the host's. Give
    // it explicitly (char 1:11) so init behaves as it does privileged and the boot is visible in
    // the host ring buffer.
    { PathOnHost: '/dev/kmsg', PathInContainer: '/dev/kmsg', CgroupPermissions: 'rwm' },
    ...extraDevices,
  ];
  return {
    Privileged: false,
    CapDrop: ['ALL'],
    CapAdd: [...CAPS],
    SecurityOpt: securityOpt({ assetDir }),
    CgroupnsMode: 'private',
    CgroupParent: sliceName(instanceId),
    // The forge owns every (re)start through bootQueue.js -- Docker must not restart on its own
    // (it would relaunch with a stale loop range and all at once on host boot).
    RestartPolicy: { Name: 'no' },
    Devices: devices,
    // binder nodes (binderfs major 238, or legacy misc major -- #88) + the reserved loop minors.
    DeviceCgroupRules: [...binderRules, ...loopRules, ...extraDeviceRules],
  };
}

// Entrypoint + Cmd that run setup.sh (which execs /init with these boot args). REQUIRED_BOOT_ARGS
// are prepended if absent.
function entrypoint() { return [C_BUSYBOX]; }
function wrapCmd(bootArgs = []) {
  const missing = REQUIRED_BOOT_ARGS.filter((a) => !bootArgs.includes(a));
  return ['sh', C_SETUP, ...missing, ...bootArgs];
}

// Copy src -> dest only when dest is missing or stale (size differs, or src is newer). Atomic
// (write to a temp beside dest, then rename). Returns true if it copied.
function copyIfStale(src, dest, mode = 0o755) {
  const s = fs.statSync(src); // throws if src is absent -- caller decides whether that is fatal
  let d = null;
  try { d = fs.statSync(dest); } catch { /* missing -> copy */ }
  if (d && d.size === s.size && d.mtimeMs >= s.mtimeMs) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  fs.copyFileSync(src, tmp);
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, dest);
  return true;
}

// Materialise the sandbox's bind sources into ASSET_DIR_HOST when the forge runs containerised
// (ASSET_DIR_HOST differs from the baked ASSET_DIR). setup.sh comes from the baked image asset (the
// source of truth, so there is no host-checkout version skew); busybox from the image's static copy
// (BUSYBOX_IMAGE_SRC) since the image's own /bin/busybox is musl-dynamic and unusable inside an
// Android instance. No-op on a forge run directly on the host (the paths coincide; the admin's own
// /usr/bin/busybox is used as-is). Idempotent and cheap -- called before every unprivileged create.
async function ensureHostAssets({
  assetDir = ASSET_DIR, assetDirHost = ASSET_DIR_HOST,
  busybox = BUSYBOX_HOST, busyboxSrc = BUSYBOX_IMAGE_SRC,
  viaHelper = ASSETS_VIA_HELPER, helper = forgeHelper, hash = null,
} = {}) {
  if (viaHelper) {
    // GHSA-pwxr: send each asset from the forge's OWN image to the helper, which holds it root-owned.
    // setup.sh is sent from the baked image too (its source of truth -- no host-checkout skew), not
    // trusted from whatever the install copied. Idempotent: probe the helper's current sha256 first
    // and only upload the bytes when they differ.
    const sha = hash || ((b) => crypto.createHash('sha256').update(b).digest('hex'));
    const items = [['busybox', busyboxSrc], [SETUP_FILE, path.join(assetDir, SETUP_FILE)]];
    for (const [name, src] of items) {
      let buf;
      try { buf = fs.readFileSync(src); }
      catch (e) { if (name === 'busybox') throw e; continue; } // busybox is required; fail loudly if missing
      const sha256 = sha(buf);
      const probe = await helper.sandboxAssetEnsure(name, sha256).catch(() => null);
      if (!probe || !probe.present) await helper.sandboxAssetEnsure(name, sha256, buf.toString('base64'));
    }
    return;
  }
  if (assetDirHost === assetDir) return; // forge on host: sources coincide, nothing to materialise
  copyIfStale(path.join(assetDir, SETUP_FILE), path.join(assetDirHost, SETUP_FILE), 0o755);
  // Leave a host-provided busybox (the on-host default) untouched; only materialise into a path we own.
  if (busybox !== '/usr/bin/busybox' && busybox !== '/bin/busybox') {
    try {
      copyIfStale(busyboxSrc, busybox, 0o755);
    } catch (e) {
      // No static busybox in the image (e.g. a forge-on-host run that still set ASSET_DIR_HOST):
      // leave whatever is already at `busybox`; a missing one surfaces as a clear Docker bind error.
    }
  }
}

// Read-only binds for the assets. Sources are HOST paths (the daemon resolves bind sources on the
// host, not in the forge's own container): busybox and setup.sh from the host asset dir, and
// `payloadDir` (already a host path from payloadAssembly) for the assembled /system payload, or
// null when the instance has no payload modules (then no overlay runs). Call ensureHostAssets()
// first (dockerRuntime.create does) so these sources exist on the host.
function assetBinds({ assetDirHost = ASSET_DIR_HOST, payloadDir = null } = {}) {
  const binds = [
    `${BUSYBOX_HOST}:${C_BUSYBOX}:ro`,
    `${path.join(assetDirHost, SETUP_FILE)}:${C_SETUP}:ro`,
  ];
  if (payloadDir) binds.push(`${payloadDir}:${C_PAYLOAD}:ro`);
  return binds;
}

module.exports = {
  CAPS, PROFILE_SETUP, PROFILE_STRICT, SECCOMP_FILE, REQUIRED_BOOT_ARGS,
  ASSET_DIR, ASSET_DIR_HOST, BUSYBOX_HOST, BUSYBOX_IMAGE_SRC,
  sliceName, securityOpt, hostConfig, entrypoint, wrapCmd, assetBinds,
  copyIfStale, ensureHostAssets,
};
