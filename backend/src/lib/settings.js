const path = require('path');
const { readJsonObject, writeJsonObject } = require('./jsonFileStore');

const DEFAULT_SETTINGS_FILE = path.join(__dirname, '..', '..', 'data', 'settings.json');

// Test-only override (same escape-hatch idiom as every other path/env knob in this app).
// auth.js and oidc.js now read settings.get()/.update() at require time and on every request
// respectively, with no explicit `file` argument -- without this, that would hit THIS HOST's
// real backend/data/settings.json, the exact file this project's own live redroid-forge
// instance (docker-compose bind-mounts ./backend/data into the running container) writes real
// authMode/oidcProviders changes into. Read fresh on every call, not cached at module load, so
// a test can set/unset it per-call with no require-cache dance.
function settingsFile() {
  return process.env.REDROID_FORGE_SETTINGS_FILE || DEFAULT_SETTINGS_FILE;
}

// First (and for now only) global setting: where instance backups land by default.
// REDROID_FORGE_BACKUPS_DIR (see docker-compose.yml) is a real HOST path, bound at the
// same path inside this container too -- backup.js needs that to be true because it
// bind-mounts this same directory into throwaway sibling containers via the Docker
// socket, which resolves paths against the host, not against this process's own
// filesystem view. The fallback (no Docker/tests) is just a plain local folder.
const DEFAULTS = {
  backupDir: process.env.REDROID_FORGE_BACKUPS_DIR || path.join(__dirname, '..', '..', 'data', 'backups'),
  // Per-interface exceptions to networkInterfaceFilter.js's default heuristic (docs/ROADMAP.md
  // Phase 6) -- {[ifaceName]: boolean}. Empty by default: a fresh install gets the heuristic's
  // own judgment with nothing to configure; an admin only needs this once a specific interface
  // on their own host is mis-classified either way.
  networkInterfaceOverrides: {},
  // 1.0.0-beta.8: after each new backup of an instance, keep only its newest N backups (0 = keep
  // every one, as before). Only that instance's own backups (by id), never pre-beta.8 ones.
  backupKeepPerInstance: 0,
  // #54: memory added on top of every instance's limit for video sessions (lib/videoMemory.js).
  // 0 = off. Android keeps seeing the chosen limit; this only counts while a session is open.
  videoSessionMemoryMb: 384,
  // Which addresses THIS APP's own server listens on, IN ADDITION to 127.0.0.1 (not any
  // instance's) -- same shape as an instance's own bindHosts, except localhost is implicit and
  // can never be left out (see routes/settings.js), since nothing else can reach this app at all
  // once it is not even listening on loopback (real incident, 28/10/2026: this host's own
  // scrcpy-redroid.sh script SSHes in and reaches for localhost, which stopped working the moment
  // this was a single address pinned to the Tailscale interface only). Empty means "nothing beyond
  // localhost, unless REDROID_FORGE_BIND_HOST says otherwise" (see server.js's own comment on why
  // that env var only wins before this has ever been set through the UI, and why either way it
  // needs a restart to actually take effect).
  appBindHosts: [],
  // prod->unprivileged ("declare, don't discover", #71): the DECLARED host interfaces this forge may
  // expose its UI on / bind instance ADB ports to, as [{address,label}]. null = never set through
  // the UI -> fall back to REDROID_FORGE_DECLARED_INTERFACES, and if that is unset too,
  // routes/network.js discovers via os.networkInterfaces() (only meaningful under network_mode:host).
  // Once set through the UI (even to []) that wins -- same precedence as authMode/encodeBackend. The
  // exposed set (appBindHosts) must be a subset of these when declared. See lib/declaredInterfaces.js.
  declaredInterfaces: null,
  // Shared ceiling across every "operator" at once (docs/ROADMAP.md Phase 7, 25/10/2026) -- the
  // other half of src/lib/quotas.js's quota model, which also supports a per-operator limit
  // (that one keyed by user id, so it lives in its own store, not here). null = unlimited, same
  // as every other optional field in this file.
  operatorPoolMaxVcpus: null,
  operatorPoolMaxMemoryMb: null,
  // Auth mode + OIDC provider management, moved into the UI (Identities panel, 30/10/2026) --
  // null means "never touched through the UI", in which case auth.js/oidc.js fall back to
  // REDROID_FORGE_AUTH/REDROID_FORGE_OIDC_PROVIDERS, same precedence rule as appBindHosts vs
  // REDROID_FORGE_BIND_HOST above. Once set (even to "none" or []), the UI-chosen value wins --
  // both still need a restart to actually apply (see auth.js's own comment on why the restart
  // itself is never automated from inside this app).
  authMode: null,
  oidcProviders: null,
  // Encode backend for the shared VA-API daemon (hwAccel.js's REDROID_FORGE_ENCODE_BACKEND,
  // daemon.c's hand-rolled bitstream vs libavcodec's h264_vaapi) -- same null-means-"never
  // touched through the UI" precedence as authMode/appBindHosts above: null falls back to
  // REDROID_FORGE_ENCODE_BACKEND / 'legacy', and once set through the UI (even to 'legacy'
  // explicitly) that wins. Unlike authMode, this one does NOT need a full app restart to apply --
  // hwAccel.js already supervises the native daemon as a child process it can stop/relaunch, so
  // routes/settings.js does that itself right after persisting the change. It is a HOST-wide
  // setting: one VA-API daemon serves every instance on this host, there is no per-instance
  // backend (see docs comment in the plan this shipped from, 07/11/2026).
  encodeBackend: null,
  // ADB port range handed out to new instances (portAllocator.js) and knock-opened by fwknop.js
  // -- same null-means-"never touched through the UI" precedence as encodeBackend above: null
  // falls back to ADB_PORT_START/ADB_PORT_END (or 5555/5595), and once set through the UI that
  // wins. Unlike encodeBackend, this needs TWO independent consumers to pick up a change live:
  // portAllocator.js reads settings.get() fresh on every call already (no supervisor to
  // restart), but fwknop.js's access.conf is a FILE, regenerated and reloaded explicitly by
  // routes/settings.js right after this is saved (fwknop.restart()) -- see that route's comment.
  adbPortStart: null,
  adbPortEnd: null,
  // The host name/IP clients should use to reach the instances' ADB ports (1.0.0-beta.7): shown in
  // each instance's address, used by the local-scrcpy links and their test. null = the host name the
  // page was opened with (location.hostname), the old behaviour -- right whenever that name reaches
  // ADB too, wrong when the page goes through a name ADB cannot (a public domain behind a reverse
  // proxy, while ADB is only on the LAN/VPN address). Falls back to REDROID_FORGE_ADB_HOST.
  adbHost: null,
  // #58: legacy "loopback is admin" trust -- null until decided at startup (loopbackTrust.js).
  trustLoopback: null,
  // #59: legacy "any site may frame the UI" -- null until decided at startup (frameAncestors.js).
  frameAnyOrigin: null,
  // #70: the forge-wide default sandbox for instances left at mode 'default'. Same null-means-
  // "never touched through the UI" precedence as the fields above: null falls back to
  // REDROID_FORGE_DEFAULT_UNPRIVILEGED (off/privileged if unset), and once an admin sets it in the
  // UI (even to false) that wins. true = default to the unprivileged sandbox, false = privileged.
  // Read fresh on every (re)start by unprivilegedLifecycle.globalDefaultUnprivileged(), so flipping
  // it migrates every 'default' instance on its next boot -- no app restart needed.
  defaultUnprivileged: null,
  // #71: which knock provider the privileged helper runs for ADB port-knocking. Same null-means-
  // "never touched through the UI" precedence: null falls back to REDROID_FORGE_KNOCK_PROVIDER /
  // 'builtin'. 'builtin' = the helper runs its own fwknopd; 'none' = iptables gate + forge auth
  // only (no SPA daemon); 'external' = a seam for an external knock broker (plenum-fwknop, future).
  // On a host that already runs fwknopd for something else (SSH), Doctor recommends 'none' (or
  // plenum-fwknop) instead of a colliding builtin -- see doctor.js checkFwknop.
  knockProvider: null,
  // #81: the forge-wide default escalation level for the instance health watchdog. An instance with
  // no watchdogLevel of its own inherits this. 'alert' (detect + alert, never act) is the
  // conservative default the operator chose; 'semi'/'full' opt into acting and are normally set per
  // instance, not globally. See lib/instanceHealthWatch.js (LEVELS).
  watchdogLevel: 'alert',
  // #129 follow-up: the host-side memory guard (walled only; lib/memoryGuard.js). Restores the
  // per-instance graceful degradation the in-container lmkd lost when walled instances stopped
  // binding their own cgroup pressure (that broke lmkd under nsdelegate -> black screen). Read fresh
  // each tick. enabled:false turns it off -- containment then falls back to the kernel cgroup-OOM on
  // the memory.max cap alone (still per-instance, just not graceful). usageHi = cap ratio that
  // triggers; psiHi = cgroup memory.pressure some-avg10 that triggers; minAdj = oom-score floor for a
  // victim (900 = cached apps only, never foreground/system).
  memoryGuard: { enabled: true, usageHi: 0.92, psiHi: 15, minAdj: 900, cooldownMs: 4000, intervalMs: 2000 },
};

function get(file = settingsFile()) {
  const raw = readJsonObject(file);
  // Migration (28/10/2026): appBindHost (a single string) -> appBindHosts (an array, localhost
  // implicit) -- transparent so an install already past first boot does not silently lose
  // whatever address it had chosen the moment this field is read with the old name still on
  // disk (caught on this very host before it shipped: the UI became loopback-only on upgrade).
  if (raw && 'appBindHost' in raw && !('appBindHosts' in raw)) {
    const { appBindHost, ...rest } = raw;
    rest.appBindHosts = appBindHost && appBindHost !== '127.0.0.1' ? [appBindHost] : [];
    return { ...DEFAULTS, ...rest };
  }
  return { ...DEFAULTS, ...raw };
}

function update(partial, file = settingsFile()) {
  const next = { ...get(file), ...partial };
  writeJsonObject(file, next);
  return next;
}

// #72: the backup folder can no longer be an arbitrary host path typed in the UI (the forge mounts
// it WRITABLE into a helper container, so an arbitrary path = write anywhere on the host). It must
// be one the forge owns (the default, under its own data dir) or one from a short list fixed OUTSIDE
// the UI, in REDROID_FORGE_BACKUP_DIRS (colon- or comma-separated absolute host paths). The UI only
// chooses among these; it cannot type a path.
function allowedBackupDirs() {
  const extra = String(process.env.REDROID_FORGE_BACKUP_DIRS || '')
    .split(/[:,]/).map((s) => s.trim()).filter(Boolean);
  return [...new Set([DEFAULTS.backupDir, ...extra].map((d) => path.resolve(d)))];
}

function isAllowedBackupDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  try { return allowedBackupDirs().includes(path.resolve(dir)); } catch { return false; }
}

// The dir backups actually read/write: the stored one if it is still allowed, else the forge-owned
// default. Neutralises a value stored before #72 (or an env list that changed) without losing data
// access -- it just stops honouring a path that is no longer on the allowlist.
function effectiveBackupDir(s = get()) {
  const d = s && s.backupDir;
  return isAllowedBackupDir(d) ? path.resolve(d) : path.resolve(DEFAULTS.backupDir);
}

module.exports = { get, update, DEFAULTS, allowedBackupDirs, isAllowedBackupDir, effectiveBackupDir };
