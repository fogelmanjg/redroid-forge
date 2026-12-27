'use strict';

// #70 -- builds the Docker create config for an UNPRIVILEGED instance: the opposite of
// `Privileged: true`. Everything the instance is allowed is named explicitly, and the enforced
// resource ceiling lives on a parent slice above the instance's cgroup namespace (set by
// instanceCgroup.js after start), so the instance cannot raise its own limits.
//
// The strict AppArmor profile (redroid-forge-instance) must already be loaded in the host kernel
// (via the #71 helper); here it is referenced by name. The seccomp profile is a JSON file whose
// CONTENT is inlined into SecurityOpt -- the Docker daemon does not read a client-side path the way
// the `docker` CLI does.
//
// GHSA-qv26/c486 STRUCTURAL FIX: the instance enters DIRECTLY under the strict profile from its first
// instruction -- there is no weak `-setup` window. PID1 is a static busybox running wait-init.sh,
// which does NO mounts; it waits for the privileged helper to prepare the mount namespace from OUTSIDE
// (sandbox-prepare.sh, nsenter'd in -- everything host-global faked on tmpfs) and then execs Android's
// init. So SYS_ADMIN (mandatory for apexd's ext4 loop mounts) is always confined by the strict profile,
// regardless of what PID1 the forge picks. busybox + wait-init.sh are bind-mounted read-only under
// /.redroid-forge/; sandbox-prepare.sh is NEVER bound in (the helper runs its own root-owned copy).
// The old setup.sh (which did the mounts in-container under the weak -setup profile) is retired.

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
  // group 2: redroid/Android extras.
  // GHSA-89hw L-04: CAP_SYSLOG is intentionally NOT here, EVEN THOUGH we re-map /dev/kmsg (see
  // hostConfig). android-15's first-stage init opens /dev/kmsg O_WRONLY in InitKernelLogging() and
  // dies without the node, so the node must exist -- but WRITING to it needs only the node, not the
  // cap. CAP_SYSLOG (with the klogctl/syslog() syscall already seccomp-denied) governs READING the
  // host's kernel ring buffer -- the actual L-04 leak. With the cap dropped AND kernel.dmesg_restrict=1
  // on the host, a read of /dev/kmsg from the instance gets EPERM, so re-mapping the node restores the
  // boot without re-opening the host-log read path.
  'AUDIT_CONTROL', 'BLOCK_SUSPEND', 'DAC_READ_SEARCH', 'IPC_LOCK', 'NET_ADMIN',
  'SYS_ADMIN', 'SYS_NICE', 'SYS_PTRACE', 'SYS_RESOURCE', 'WAKE_ALARM',
];

const PROFILE_STRICT = 'redroid-forge-instance';
const SECCOMP_FILE = 'redroid-forge-instance.seccomp.json';
// GHSA-qv26/c486 structural fix: the instance no longer runs the old setup.sh under the weak
// `-setup` profile. PID1 is wait-init.sh, which does NO mounts and runs under the STRICT profile
// from its first instruction; the privileged helper prepares the mount namespace from OUTSIDE
// (sandbox-prepare.sh via nsenter) before init. wait-init.sh is bind-mounted in (it is PID1);
// sandbox-prepare.sh is NEVER bound into the container (the helper runs its own trusted copy via
// stdin) -- if the forge could swap it, it would be arbitrary ROOT code via nsenter, worse than an
// instance escape. setup.sh is kept on disk for the legacy/privileged reference but unused here.
const WAITINIT_FILE = 'wait-init.sh';
const PREPARE_FILE = 'sandbox-prepare.sh';

// In-container asset paths (must match wait-init.sh's own `$RF` and shebang).
const RF = '/.redroid-forge';
const C_BUSYBOX = `${RF}/busybox`;
const C_WAITINIT = `${RF}/wait-init.sh`;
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
  // GHSA-qv26/c486 structural fix: the container ENTERS directly under the STRICT profile -- there is
  // no weak `-setup` window any more. PID1 (wait-init.sh) does no mounts; the helper prepares the
  // mount namespace from outside before init. The strict profile denies mount proc / remount /proc/sys
  // / sysrq / core_pattern, so it no longer matters what PID1 the forge runs. seccomp: inline JSON.
  return [`seccomp=${seccomp}`, `apparmor=${PROFILE_STRICT}`];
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
    // GHSA-89hw L-04: /dev/kmsg (char 1:11) is NOT namespaced -- it is the GLOBAL host kernel log, so
    // READING it leaks host device names, network events and OTHER instances' activity (their AppArmor
    // denials, runc ops): the cross-boundary info leak L-04 closes. BUT android-15's first-stage init
    // opens it O_WRONLY in InitKernelLogging() and dies early without the node (android-11 tolerates it),
    // so we must map it -- the "it boots without kmsg" assumption was false for android-15. The fix:
    // map it WRITE+MKNOD only ('wm', no 'r'), so the instance can WRITE its boot log but the device
    // cgroup denies even opening it for READ -- a hard barrier that does not depend on the host's
    // kernel.dmesg_restrict. Combined with CAP_SYSLOG staying dropped and the seccomp syslog() deny,
    // the instance has no path to READ the host kernel log. (Writing into the host ring buffer is the
    // same best-effort noise a privileged container makes; the leak was always about reading.)
    { PathOnHost: '/dev/kmsg', PathInContainer: '/dev/kmsg', CgroupPermissions: 'wm' },
    // /dev/fuse (char 10:229): Android 15's emulated external storage (/storage/emulated) is a FUSE
    // mount vold/the sdcard daemon raise at runtime. A privileged instance gets the node for free;
    // walled did not pass it, so the FUSE mount failed -> /storage/emulated unmountable -> apps cannot
    // write their data dirs and Google Play reports "no space". SYS_ADMIN (needed for the mount) is
    // already in CAPS and the strict AppArmor profile already allows the mount (only proc/sys are
    // denied). Docker adds the matching `c 10:229 rwm` device-cgroup rule from this entry (major 10 is
    // in the proxy's allowed majors); the proxy also allows the node path (DEVICE_ALLOW_EXACT).
    { PathOnHost: '/dev/fuse', PathInContainer: '/dev/fuse', CgroupPermissions: 'rwm' },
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

// Entrypoint + Cmd that run wait-init.sh: PID1 waits for the helper's sandbox-prepare done-signal,
// then execs /init with these boot args. REQUIRED_BOOT_ARGS are prepended if absent.
function entrypoint() { return [C_BUSYBOX]; }
function wrapCmd(bootArgs = []) {
  const missing = REQUIRED_BOOT_ARGS.filter((a) => !bootArgs.includes(a));
  return ['sh', C_WAITINIT, ...missing, ...bootArgs];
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
    // GHSA-qv26/c486 structural fix: ship wait-init.sh (PID1, bound into the container) AND
    // sandbox-prepare.sh (helper-run via nsenter, NEVER bound) root-owned to the helper. Both are
    // security-critical: wait-init is PID1 under the strict profile, sandbox-prepare is ROOT code the
    // helper runs. busybox stays. setup.sh is retired from the walled path.
    const items = [
      ['busybox', busyboxSrc],
      [WAITINIT_FILE, path.join(assetDir, WAITINIT_FILE)],
      [PREPARE_FILE, path.join(assetDir, PREPARE_FILE)],
    ];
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
  copyIfStale(path.join(assetDir, WAITINIT_FILE), path.join(assetDirHost, WAITINIT_FILE), 0o755);
  copyIfStale(path.join(assetDir, PREPARE_FILE), path.join(assetDirHost, PREPARE_FILE), 0o755);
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
    `${path.join(assetDirHost, WAITINIT_FILE)}:${C_WAITINIT}:ro`,
  ];
  // NOTE: sandbox-prepare.sh is deliberately NOT bound into the container. The helper runs its own
  // root-owned trusted copy (fed via stdin to the in-container pinned busybox through nsenter), so a
  // compromised forge cannot swap it -- it would otherwise be arbitrary ROOT code run via nsenter.
  if (payloadDir) binds.push(`${payloadDir}:${C_PAYLOAD}:ro`);
  return binds;
}

module.exports = {
  CAPS, PROFILE_STRICT, SECCOMP_FILE, REQUIRED_BOOT_ARGS,
  WAITINIT_FILE, PREPARE_FILE, C_BUSYBOX, C_WAITINIT, C_PAYLOAD,
  ASSET_DIR, ASSET_DIR_HOST, BUSYBOX_HOST, BUSYBOX_IMAGE_SRC,
  sliceName, securityOpt, hostConfig, entrypoint, wrapCmd, assetBinds,
  copyIfStale, ensureHostAssets,
};
