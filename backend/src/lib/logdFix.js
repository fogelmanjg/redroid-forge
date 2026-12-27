'use strict';

// Walled/unprivileged logd fix -- logd fails to start in the sandbox, which leaves logcat empty
// (observability black hole: it blinds every in-guest diagnostic, e.g. the venus3d display bring-up).
//
// Root cause (diagnosed on a GTX 1050 Ti, 2026-12-26) has TWO halves, both because the unprivileged
// container's capability allow-list deliberately omits CAP_SYSLOG (it is exactly what the
// kmsg-info-leak hardening keeps out: with it a guest could read the HOST kernel ring buffer):
//
//   1. init cannot spawn logd at all. /system/etc/init/logd.rc starts logd with
//      `capabilities SYSLOG AUDIT_CONTROL`; init's cap_set_proc() for that fails
//      ("cannot set capabilities for logd") and logd aborts (exit status 6) before it even runs.
//
//   2. even once init can spawn it, logd's OWN startup enables its kernel-log reader (klogd) by
//      default, so its DropPrivs() raises CAP_SYSLOG into its effective set and opens /proc/kmsg --
//      both denied in the sandbox -> "cap_set_proc() failed" / "Failed to open /proc/kmsg" -> SIGABRT.
//      logd persists its decision into the read-only prop ro.logd.kernel, so the very first (crashing)
//      logd pins it to "true" and every restart inherits it. The only way to steer klogd off is to set
//      ro.logd.kernel=false BEFORE logd starts -- logd starts in `on init` (init.rc: "start logd
//      before any other services"), so `on early-init` is early enough.
//
// Both fixes are guest-side edits to logd.rc, with NO new container capability, so the kmsg
// info-leak protection stays fully intact. logd then runs with AUDIT_CONTROL alone and simply does
// not read the kernel log (which a container does not need, and still could not: /dev/kmsg is
// cgroup read-denied).
//
// Runs in the same stage-4 window as cpuFix/meminfoFix (after create(), before start(), while the
// /system overlay is writable), for unprivileged instances only (a privileged container keeps all
// caps, so its logd starts unpatched). Idempotent and re-applied on every (re)create.

const path = require('path');
const os = require('os');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const LOGD_RC_PATH = '/system/etc/init/logd.rc';
// The exact capabilities line AOSP ships for the logd service. We strip SYSLOG, leaving
// AUDIT_CONTROL. We match the full "SYSLOG AUDIT_CONTROL" token so the separate logd-auditctl
// service (whose line is already just "capabilities AUDIT_CONTROL") is never touched.
const WITH_SYSLOG = 'capabilities SYSLOG AUDIT_CONTROL';
const WITHOUT_SYSLOG = 'capabilities AUDIT_CONTROL';

// Appended to logd.rc to turn klogd off before logd starts. The marker (first line) is also the
// idempotency check -- if it is already there, the block is not appended again.
const KLOGD_OFF_MARKER = '# redroid-forge walled logd fix: disable kernel-log reader (no CAP_SYSLOG in sandbox)';
const KLOGD_OFF_BLOCK = `
${KLOGD_OFF_MARKER}
on early-init
    setprop ro.logd.kernel false
    setprop logd.kernel false
`;

function log(msg) { console.log(`[logdFix] ${msg}`); }

// Patch logd.rc inside `containerId` so (1) its logd service does not request CAP_SYSLOG and (2) its
// kernel-log reader is disabled before it starts. Throws if the file is not shaped like logd's init
// rc (fail loudly rather than silently boot without logcat).
async function patch(containerId) {
  const tmpPath = path.join(os.tmpdir(), `logdfix-${String(containerId).slice(0, 12)}-logd.rc`);
  try {
    await execFileAsync('docker', ['cp', `${containerId}:${LOGD_RC_PATH}`, tmpPath]);
    const original = fs.readFileSync(tmpPath, 'utf-8');

    if (!/^service logd\b/m.test(original)) {
      throw new Error(`${LOGD_RC_PATH} does not look like logd's init rc (no "service logd" line) -- refusing to touch it`);
    }

    let patched = original;
    if (patched.includes(WITH_SYSLOG)) {
      patched = patched.split(WITH_SYSLOG).join(WITHOUT_SYSLOG);
    }
    if (!patched.includes(KLOGD_OFF_MARKER)) {
      patched = `${patched.replace(/\s*$/, '')}\n${KLOGD_OFF_BLOCK}`;
    }

    if (patched === original) {
      log(`logd.rc already fixed in ${containerId} (no-op)`);
      return;
    }
    fs.writeFileSync(tmpPath, patched);
    await execFileAsync('docker', ['cp', tmpPath, `${containerId}:${LOGD_RC_PATH}`]);
    log(`applied walled logd fix to logd.rc in ${containerId} (dropped SYSLOG cap + klogd off)`);
  } finally {
    fs.promises.unlink(tmpPath).catch(() => {});
  }
}

module.exports = { patch, LOGD_RC_PATH };
