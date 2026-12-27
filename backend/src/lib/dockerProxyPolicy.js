'use strict';

// #71 piece 2 -- the PURE policy for the Docker filtering proxy. No I/O: the label scheme the forge
// stamps and the proxy checks, the Engine-API endpoint allowlist, the create-spec validators, and
// the ownership-scoping verdict. Shared by BOTH the forge (to stamp its containers) and
// helper/dockerProxy.js (to act on every request), the way fwknopFirewall.js is shared with the
// fwknop helper runtime. The proxy does the I/O (parse the request, inspect the target's labels,
// forward or refuse); every decision about WHETHER something is allowed lives here so it is unit
// testable without a socket and audited in one place.

// ---- ownership label scheme -------------------------------------------------------------------
//
// Nothing distinguishes a forge-made container from any other on the host today. Once every
// container the forge creates carries OWNER_LABEL, the proxy can refuse any id-keyed op whose
// target does not bear it -- so a compromised forge cannot reach prod's services, the dashboard, or
// the other forge. ROLE_LABEL is advisory, already used by vaapiSidecar.js.
const OWNER_LABEL = 'redroid-forge.owned';
const ROLE_LABEL = 'redroid-forge.role';
// Which forge owns it. dev and prod on the same host both name their instance containers
// `redroid-<name>` and both stamp OWNER_LABEL, so the owned marker alone cannot tell one forge's
// containers from the other's. OWNER_ID_LABEL (set from REDROID_FORGE_ID) does: each forge's proxy
// accepts only its own id. Absent on legacy containers (pre-#71) -> tolerated, so an upgrade does
// not 403 everything at once (see ownershipOk + the migrator).
const OWNER_ID_LABEL = 'redroid-forge.owner';
const ROLES = Object.freeze(['instance', 'ephemeral', 'self-update', 'vaapi-daemon']);

// `owner` (optional) is this forge's id; omitted (single-forge host, or not configured) -> no owner
// label, which keeps the old label-only behaviour.
function ownerLabels(role, { owner, ...extra } = {}) {
  if (!ROLES.includes(role)) throw new Error(`unknown redroid-forge container role: ${JSON.stringify(role)}`);
  const labels = { [OWNER_LABEL]: '1', [ROLE_LABEL]: role, ...extra };
  if (owner) labels[OWNER_ID_LABEL] = String(owner);
  return labels;
}

// True if a container/volume's own Labels map marks it forge-owned (ownership marker only).
function isOwned(labels) {
  return Boolean(labels && labels[OWNER_LABEL] === '1');
}

// True if `name` matches one of the forge's container-name prefixes. Used only as a TRANSITION
// signal for containers created before the ownership label existed. Safe as an additional grant:
// the proxy FORCES the owned label on everything it creates, so an unlabelled forge-named container
// can only come from host-level action -- already outside the proxy's threat model.
function nameOwned(name, prefixes = []) {
  const n = String(name || '').replace(/^\//, '');
  return prefixes.some((p) => n === p || n.startsWith(p));
}

// The ownership verdict for an id-keyed op, given the target's inspected { labels, name } and the
// proxy's config. A container that CARRIES the ownership label is judged by that label ALONE: owned
// only if no owner id is enforced, the id matches, or it predates owner ids (an empty id label). The
// name fallback applies ONLY to a container with NO ownership label at all -- a pre-#71 legacy
// container the migrator is about to recreate (ownershipMigration.js relies on exactly that to
// remove the old unlabelled container through the proxy).
//
// Before (GHSA-7g32 C-04): the name fallback was `|| nameOwned(...)`, reached even for a LABELLED
// container owned by ANOTHER forge's id. On a multi-forge host both forges name instances
// `redroid-*`, so a walled forge could act on (e.g. plain-exec = host root) the privileged forge's
// instances. A labelled-but-mismatched owner is now decisive: the name never rescues it.
function ownershipOk({ labels, name } = {}, { ownerId, namePrefixes = [] } = {}) {
  if (isOwned(labels)) {
    return !ownerId || !labels[OWNER_ID_LABEL] || labels[OWNER_ID_LABEL] === ownerId;
  }
  return nameOwned(name, namePrefixes);
}

// Does this container still need the ownership label stamped (the migrator's test)? True when it is
// not yet owned by label for THIS forge -- name-compat does not count here, since the point of the
// migrator is to give it the real label.
function needsOwnershipLabel(labels, ownerId) {
  if (!isOwned(labels)) return true;
  if (ownerId && labels[OWNER_ID_LABEL] !== ownerId) return true;
  return false;
}

// ---- host paths a bind source may never point at --------------------------------------------
// The docker socket is the whole game: a container that mounts it is root on the host again, which
// is exactly what #71 removes. Denied no matter what the allowed prefixes are.
const DENIED_BIND_SOURCES = Object.freeze([
  '/var/run/docker.sock',
  '/run/docker.sock',
]);

// ---- request classification -----------------------------------------------------------------
//
// Strip the optional Engine API version prefix (/v1.43) and any query string, then split. Returns
// { method, segments } where segments is the path split on '/', empty parts removed.
function parseRequest(method, url) {
  const pathOnly = String(url || '').split('?')[0];
  let segments = pathOnly.split('/').filter(Boolean);
  if (segments[0] && /^v\d+(\.\d+)?$/.test(segments[0])) segments = segments.slice(1);
  return { method: String(method || '').toUpperCase(), segments };
}

// Map a request to { kind, action, id } where kind is the resource family. id is the path id when
// the op targets one specific object (used for ownership checks). Unknown shapes get kind 'other'.
function classify(method, url) {
  const { method: m, segments } = parseRequest(method, url);
  const [top, a, b] = segments;

  if (segments.length === 0) return { kind: 'other', action: '', id: null };
  if (top === '_ping') return { kind: 'ping', action: 'ping', id: null };
  if (top === 'version') return { kind: 'version', action: 'version', id: null };
  if (top === 'info') return { kind: 'info', action: 'info', id: null };
  // The Docker event stream (externalStartWatcher follows container start/stop). Read-only.
  if (top === 'events') return { kind: 'events', action: 'events', id: null };

  if (top === 'containers') {
    if (a === 'create') return { kind: 'container', action: 'create', id: null };
    if (a === 'json' || a === undefined) return { kind: 'container', action: 'list', id: null };
    if (a === 'prune') return { kind: 'container', action: 'prune', id: null };
    // /containers/{id}[/sub]
    const id = a;
    if (m === 'DELETE') return { kind: 'container', action: 'remove', id };
    const sub = b || 'inspect'; // GET /containers/{id}/json handled below; bare is uncommon
    const action = b === 'json' ? 'inspect' : sub;
    return { kind: 'container', action, id };
  }

  if (top === 'exec') {
    // /exec/{id}/start|resize|json  -- id is an EXEC id, resolved to its container by the proxy.
    const id = a;
    const action = b || 'inspect';
    return { kind: 'exec', action, id };
  }

  if (top === 'images') {
    if (a === 'create') return { kind: 'image', action: 'pull', id: null };
    if (a === 'json' || a === undefined) return { kind: 'image', action: 'list', id: null };
    // /images/{name}/json etc. -- read-only inspect/history.
    return { kind: 'image', action: b || 'inspect', id: a };
  }

  if (top === 'volumes') {
    if (a === 'create') return { kind: 'volume', action: 'create', id: null };
    if (a === undefined) return { kind: 'volume', action: 'list', id: null };
    if (a === 'prune') return { kind: 'volume', action: 'prune', id: null };
    const id = a;
    if (m === 'DELETE') return { kind: 'volume', action: 'remove', id };
    return { kind: 'volume', action: 'inspect', id };
  }

  if (top === 'networks') {
    if (a === undefined) return { kind: 'network', action: 'list', id: null };
    return { kind: 'network', action: b || 'inspect', id: a };
  }

  return { kind: 'other', action: segments.join('/'), id: null };
}

// Container sub-actions the forge actually uses and that are safe once ownership is proven.
const CONTAINER_OWNED_ACTIONS = new Set([
  'inspect', 'start', 'stop', 'restart', 'kill', 'rename', 'update', 'wait',
  'logs', 'stats', 'archive', 'exec', 'top', 'changes', 'json', 'remove',
]);
const EXEC_OWNED_ACTIONS = new Set(['start', 'resize', 'inspect', 'json']);

// The verdict the proxy acts on:
//   allow: false            -> 403 immediately (reason explains)
//   validateCreate: true    -> parse the body and run validateCreateSpec before forwarding
//   validateExec: true      -> parse the body and run validateExecSpec before forwarding
//   ownership: 'container'|'exec'|'volume' -> resolve the target's owner and refuse if not owned
//   ownership: null         -> forward as-is (read-only / harmless endpoints)
function decide(method, url) {
  const c = classify(method, url);
  const m = String(method || '').toUpperCase();

  switch (c.kind) {
    case 'ping':
    case 'version':
    case 'info':
      return { allow: true, ownership: null, validateCreate: false, classified: c };

    case 'events':
      // Read-only event stream; GET only.
      if (m === 'GET') return { allow: true, ownership: null, validateCreate: false, classified: c };
      return { allow: false, reason: 'only GET /events is allowed', classified: c };

    case 'container':
      if (c.action === 'create') return { allow: true, ownership: null, validateCreate: true, classified: c };
      if (c.action === 'list') return { allow: true, ownership: null, validateCreate: false, classified: c };
      if (c.action === 'prune') return { allow: false, reason: 'containers prune is not allowed (would touch containers the forge does not own)', classified: c };
      // Exec-create (POST /containers/{id}/exec) carries its own body, and an exec with
      // Privileged:true runs with ALL capabilities regardless of the container's CapDrop -- a straight
      // escape from an unprivileged instance's sandbox. Own the container AND validate that body.
      if (c.action === 'exec' && m === 'POST') return { allow: true, ownership: 'container', validateExec: true, validateCreate: false, classified: c };
      if (CONTAINER_OWNED_ACTIONS.has(c.action)) return { allow: true, ownership: 'container', validateCreate: false, classified: c };
      return { allow: false, reason: `container action ${JSON.stringify(c.action)} is not on the allowlist`, classified: c };

    case 'exec':
      if (EXEC_OWNED_ACTIONS.has(c.action)) return { allow: true, ownership: 'exec', validateCreate: false, classified: c };
      return { allow: false, reason: `exec action ${JSON.stringify(c.action)} is not on the allowlist`, classified: c };

    case 'image':
      // Read-only inspect/list always; pull (POST /images/create) is allowed (the forge pulls its
      // own redroid images). Everything else (build, push, tag, remove) is denied.
      if (c.action === 'pull' && m === 'POST') return { allow: true, ownership: null, validateCreate: false, classified: c };
      if (m === 'GET') return { allow: true, ownership: null, validateCreate: false, classified: c };
      return { allow: false, reason: `image action ${JSON.stringify(c.action)} is not allowed`, classified: c };

    case 'volume':
      // Volume CREATE is refused: the forge never creates a volume directly -- the per-instance
      // /data volume is auto-created by the daemon as part of /containers/create (a named-volume
      // bind), and removeVolume/inspectVolume work by name-ownership, not a created label. Allowing
      // it would let a `local` driver with DriverOpts { o: bind, device: /host/path } mount an
      // arbitrary host directory through a named volume -- the one bind-source check cannot see
      // (bindHostSource treats a name as a Docker-managed volume). So: deny, nothing to validate.
      if (c.action === 'create') return { allow: false, reason: 'volume create is not allowed (the forge does not create volumes directly; a bind-backed volume would mount an arbitrary host path)', classified: c };
      if (c.action === 'list') return { allow: true, ownership: null, validateCreate: false, classified: c };
      if (c.action === 'prune') return { allow: false, reason: 'volumes prune is not allowed', classified: c };
      if (c.action === 'inspect' || c.action === 'remove') return { allow: true, ownership: 'volume', validateCreate: false, classified: c };
      return { allow: false, reason: `volume action ${JSON.stringify(c.action)} is not allowed`, classified: c };

    case 'network':
      // Read-only only -- the forge does not manage networks; mutations would let it wire a
      // container onto an arbitrary network.
      if (m === 'GET') return { allow: true, ownership: null, validateCreate: false, classified: c };
      return { allow: false, reason: 'network mutations are not allowed', classified: c };

    default:
      return { allow: false, reason: `endpoint ${m} ${url} is not on the allowlist`, classified: c };
  }
}

// ---- create-spec validation -----------------------------------------------------------------
//
// A bind entry is `source:destination[:mode]`. A source with no leading '/' is a named volume
// (Docker-managed, fine). A source starting with '/' is a HOST path and must sit under one of the
// allowed prefixes -- and never be the docker socket. Returns the source string, or null for a
// named volume.
function bindHostSource(bind) {
  const src = String(bind).split(':')[0];
  if (!src.startsWith('/')) return null; // named volume
  return src;
}

function pathUnderPrefix(p, prefix) {
  const a = p.replace(/\/+$/, '');
  const b = prefix.replace(/\/+$/, '');
  return a === b || a.startsWith(`${b}/`);
}

// ---- Go/JS decoder-divergence guards ---------------------------------------------------------
//
// Docker's server decodes the JSON body with Go's encoding/json: object keys match
// CASE-INSENSITIVELY and, when two keys fold to the same name, the LAST one wins. JS keeps
// distinct-cased keys as separate properties. So a body like
//   Devices: [{ "PathOnHost": "/dev/dri/renderD128", "pathOnHost": "/dev/sda" }]
// validates here (we read `PathOnHost`) but Docker runs `/dev/sda`. Such a collision is never
// something the forge sends -- refuse it, at every depth. This is what lets the proxy forward a
// re-serialized parse safely: once no object has case-colliding keys, "what we checked" and "what
// Docker runs" are the same bytes.
//
// A collision needs the SAME fold the daemon uses. JS `toLowerCase()` does NOT fold the way Go's
// `encoding/json` does (GHSA-38p6): Go uses `unicode.SimpleFold`, so `ſ` (long s, U+017F) folds to
// `s` and `K` (Kelvin, U+212A) to `k` -- `PathOnHoſt` would be the SAME key as `PathOnHost` to Docker
// but a distinct one to `toLowerCase()`, slipping an evil value past the collision check in a nested
// object (which has no key allowlist). Rather than reimplement Go's fold, refuse any key with a
// NON-ASCII character outright: the forge only ever sends ASCII keys (PascalCase, or `5555/tcp` in
// PortBindings), and every JS/Go fold divergence requires a non-ASCII char. That closes the class.
function caseCollisions(value, path = '') {
  const out = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...caseCollisions(v, `${path}[${i}]`)));
  } else if (value && typeof value === 'object') {
    const seen = new Map();
    for (const k of Object.keys(value)) {
      if (/[^\x00-\x7f]/.test(k)) {
        out.push(`${path || '(root)'}: key ${JSON.stringify(k)} has a non-ASCII character (Docker's Unicode case-fold could collide it with an approved key)`);
      }
      const lk = k.toLowerCase();
      if (seen.has(lk)) out.push(`${path || '(root)'}: keys ${JSON.stringify(seen.get(lk))} and ${JSON.stringify(k)} differ only in case`);
      else seen.set(lk, k);
    }
    for (const k of Object.keys(value)) out.push(...caseCollisions(value[k], path ? `${path}.${k}` : k));
  }
  return out;
}

// Case-insensitive truthiness of a field (for a body with NO key allowlist of its own, e.g. the
// exec body -- `{ "privileged": true }` must be caught even though the forge writes `Privileged`).
// Safe to use after caseCollisions() has guaranteed at most one key folds to this name.
function ciTruthy(obj, name) {
  const re = new RegExp(`^${name}$`, 'i');
  for (const k of Object.keys(obj || {})) if (re.test(k) && obj[k]) return true;
  return false;
}

// The forge never sends a host path with a `..` segment; a raw-string prefix check
// (pathUnderPrefix / deviceHostPathAllowed) would otherwise be fooled by `/dev/../etc`. Refuse any
// `..` outright. (Symlink resolution is the helper's job, host-side -- the pure policy cannot stat.)
function pathHasTraversal(p) {
  return String(p == null ? '' : p).split('/').includes('..');
}

// A forge behind the proxy is the UNPRIVILEGED posture -- the wall (see docs/SECURITY-MODEL.md and
// the "forge mode" design): it never asks Docker for a privileged container or a host namespace, and
// only for the specific devices/caps/binds an Android sandbox instance (or the VA-API sidecar, or an
// ephemeral helper) needs. So the create check is an ALLOWLIST, not a denylist. Any top-level or
// HostConfig key the forge does not set is refused -- PidMode, IpcMode, UTSMode, UsernsMode,
// NetworkingConfig, Sysctls, Runtime, GroupAdd, Mounts and the rest die simply by not being listed,
// which is why those escape vectors need no case of their own. The few risky keys the forge DOES set
// are value-checked below. A forge that needs privileged instances runs on the no-proxy raw-socket
// deployment, where this policy is not in the path at all.

// Top-level create keys the forge sends (dockerRuntime, instanceSandbox, vaapiSidecar). `name` is
// usually a query param, harmless in the body too.
const ALLOWED_TOP_KEYS = new Set([
  'name', 'Image', 'Entrypoint', 'Cmd', 'Env', 'Labels', 'HostConfig', 'ExposedPorts', 'Tty',
]);

// HostConfig keys the forge sends. Note: NOT Mounts (the forge only uses Binds -- so a Mounts-based
// bind is refused outright), and NOT PidMode/IpcMode/UTSMode/UsernsMode (never host-shared).
const ALLOWED_HOSTCONFIG_KEYS = new Set([
  'Binds', 'PortBindings',
  'RestartPolicy', 'AutoRemove', 'LogConfig',
  // resource caps -- harmless; the privileged branch sets them, the unprivileged one puts them on
  // the parent slice instead, but accept them either way.
  'Memory', 'MemorySwap', 'CpusetCpus', 'NanoCpus', 'PidsLimit',
  // the sandbox's own hardening knobs -- each value-checked below.
  'Privileged', 'CapDrop', 'CapAdd', 'SecurityOpt', 'CgroupnsMode', 'CgroupParent',
  'Devices', 'DeviceCgroupRules', 'NetworkMode',
]);

// CapAdd allowlist -- kept in sync with instanceSandbox.CAPS (the proxy keeps its own copy rather
// than trust the forge module). A cap here the sandbox does not use is only a wider grant; a cap the
// sandbox uses but missing here would break creation (a test asserts the two match).
const ALLOWED_CAPS = new Set([
  'AUDIT_WRITE', 'CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'KILL', 'MKNOD', 'NET_BIND_SERVICE',
  'NET_RAW', 'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_CHROOT',
  'AUDIT_CONTROL', 'BLOCK_SUSPEND', 'DAC_READ_SEARCH', 'IPC_LOCK', 'NET_ADMIN',
  'SYS_ADMIN', 'SYS_NICE', 'SYS_PTRACE', 'SYS_RESOURCE', 'WAKE_ALARM',
  // GHSA-89hw L-04: CAP_SYSLOG stays removed even though /dev/kmsg is re-mapped (write-only) -- the cap
  // gated READING the host ring buffer (the leak); android-15 init only WRITES kmsg, which needs the node,
  // not the cap. See DEVICE_ALLOW_EXACT and instanceSandbox.js.
]);

// Host device nodes an instance legitimately gets (sandbox: loop-control, render node, dma_heap;
// vaapi: render nodes). Exact paths + dir prefixes; /dev/mem, /dev/sda, ... are refused.
// GHSA-89hw L-04: /dev/kmsg is the global (non-namespaced) host kernel log -- a cross-tenant READ leak.
// It is allowed here because android-15's init needs to WRITE it to boot, but it must be mapped with
// device-cgroup 'wm' (write+mknod, no read) and CAP_SYSLOG dropped, so the instance cannot READ the
// host ring buffer. GHSA-89hw L-09: the proxy (the TCB that constrains a COMPROMISED forge) must
// enforce the write-only part itself, not trust instanceSandbox.js -- a `Devices` entry carries an
// implicit device-cgroup rule (`c 1:11 <perms>`) and `/dev/kmsg` is major 1, which the explicit
// DeviceCgroupRules allowlist (DEFAULT_ALLOWED_DEVICE_MAJORS) already rejects, so a compromised forge
// could only re-open the read via a `Devices:[{PathOnHost:'/dev/kmsg', CgroupPermissions:'rwm'}]`.
// DEVICE_NO_READ pins such paths to a read-less permission string in the Devices loop below, so the
// "no read, independent of the host's dmesg_restrict" barrier lives in the proxy, not only the forge.
// /dev/fuse (char 10:229) is the FUSE control node android-15 needs to mount emulated external
// storage (/storage/emulated). Major 10 is on DEFAULT_ALLOWED_DEVICE_MAJORS and 229 is an exact
// minor, so the implicit `c 10:229 rwm` device-cgroup rule the Devices entry carries is already
// accepted; this allows the node PATH too. No read restriction: unlike /dev/kmsg it is per-instance.
const DEVICE_ALLOW_EXACT = new Set(['/dev/loop-control', '/dev/kmsg', '/dev/fuse']);
const DEVICE_ALLOW_PREFIXES = Object.freeze(['/dev/dri/', '/dev/dma_heap/']);
// Allowed device paths that must never be mapped readable (write/mknod only), enforced on Devices[].
const DEVICE_NO_READ = new Set(['/dev/kmsg']);
// A Devices[] CgroupPermissions string is some subset of r/w/m (Docker's device permission bits).
const DEVICE_PERMS_RE = /^[rwm]{1,3}$/;

// DeviceCgroupRules the forge grants: binderfs (char 238), legacy misc/binder (char 10) and loop
// (block 7). A rule is `<c|b> <major>:<minor> <perms>`; the major must be numeric and on this list,
// so `a ...`, a `*` major and dangerous majors (1=mem, 8=sd, ...) are refused -- the minor may be a
// number or `*`. Configurable because a host's binderfs major can differ from 238.
const DEFAULT_ALLOWED_DEVICE_MAJORS = Object.freeze([7, 10, 238]);
const DEVICE_CGROUP_RULE_RE = /^([cb]) (\d+):(\d+|\*) ([rwm]+)$/;
// A `*` minor is safe only for majors that are a single dedicated class: loop (block 7) and binderfs
// (char 238). Char major 10 is the whole misc class (kvm 10:232, fuse, uinput, vhost, mapper/control)
// -- `c 10:* rwm` + CAP_MKNOD lets an instance mknod and reach any of those (GHSA-9xp8 M-01), so a
// major-10 rule must name an exact minor. Legacy binder on misc (10) therefore needs explicit minors.
const WILDCARD_MINOR_MAJORS = Object.freeze([7, 238]);

// NetworkMode: block only the two modes that break the container boundary -- `host` (shares the
// host's network namespace) and `container:<id>`/`ns:<path>` (joins another's). bridge / none /
// default (Docker's built-ins) are fine. Any OTHER value is a NAMED network: allowed only if it is
// one of the forge's own (`allowedNetworks` -- the #71 isolated instance net, passed by the proxy
// from its env). Before (GHSA-7g32 A-02) any existing network was accepted, so an instance could be
// attached to another stack's network and reach its services; now it can only join the forge's own.
function networkModeAllowed(mode, allowedNetworks = []) {
  const m = String(mode == null ? '' : mode);
  if (m === '' || m === 'bridge' || m === 'none' || m === 'default') return true;
  if (m === 'host') return false;
  if (m.startsWith('container:') || m.startsWith('ns:')) return false;
  return allowedNetworks.includes(m);
}

// A SecurityOpt entry that WEAKENS confinement (turns a profile off). The sandbox only ever sends a
// real seccomp profile, an apparmor profile name and no-new-privileges:true -- never these.
function securityOptWeakens(opt) {
  const s = String(opt).toLowerCase().replace(/\s+/g, '');
  return s === 'seccomp=unconfined' || s === 'seccomp:unconfined'
    || s === 'apparmor=unconfined' || s === 'apparmor:unconfined'
    || s === 'label=disable' || s === 'label:disable'
    || s === 'systempaths=unconfined'
    || s === 'no-new-privileges=false' || s === 'no-new-privileges:false';
}

// Recursively sort object keys so two JSON texts that differ only in key order / whitespace compare
// equal. Used to pin the seccomp profile by VALUE (A-01).
function canonicalJson(v) {
  if (Array.isArray(v)) return v.map(canonicalJson);
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().reduce((o, k) => { o[k] = canonicalJson(v[k]); return o; }, {});
  }
  return v;
}
function seccompEquals(a, b) {
  const sa = String(a).trim();
  const sb = String(b).trim();
  if (sa === sb) return true;
  try { return JSON.stringify(canonicalJson(JSON.parse(sa))) === JSON.stringify(canonicalJson(JSON.parse(sb))); }
  catch { return false; }
}

// A-01: pin SecurityOpt to exactly what the instance sandbox sends when the proxy knows the expected
// profiles. seccomp must be the KNOWN instance profile (by value, not merely "not unconfined" --
// GHSA-7g32 A-01: the old denylist accepted a profile whose own defaultAction was SCMP_ACT_ALLOW),
// apparmor the known profile name, no-new-privileges only true. Any other SecurityOpt (an unknown
// key, a different profile) is refused. Returns an error string or null. Only called when at least
// one expected value is configured; the unconfined denylist (securityOptWeakens) is the floor below.
// `requireProfilePin` (R-01 / GHSA-9xp8): in walled mode the proxy MUST be able to pin the profile.
// If the trusted profile could not be loaded (`expected*` is null), a custom seccomp/apparmor cannot
// be verified -- so we fail CLOSED (refuse it) instead of silently accepting it, rather than let the
// by-value check degrade back to the unconfined denylist. A loud, safe failure the operator fixes.
function securityOptError(opt, { expectedSeccomp = null, expectedApparmor = null, requireProfilePin = false } = {}) {
  const raw = String(opt);
  const eq = raw.indexOf('=');
  const co = raw.indexOf(':');
  const sep = eq === -1 ? co : (co === -1 ? eq : Math.min(eq, co));
  const key = (sep === -1 ? raw : raw.slice(0, sep)).trim().toLowerCase();
  const val = sep === -1 ? '' : raw.slice(sep + 1);
  if (key === 'no-new-privileges') {
    return /^(true|1)$/i.test(val.trim()) ? null : 'SecurityOpt no-new-privileges must be true';
  }
  if (key === 'seccomp') {
    if (expectedSeccomp == null) {
      return requireProfilePin ? 'SecurityOpt seccomp cannot be verified: the expected instance profile is unavailable (failing closed)' : null;
    }
    return seccompEquals(val, expectedSeccomp) ? null : 'SecurityOpt seccomp is not the expected instance profile';
  }
  if (key === 'apparmor') {
    if (expectedApparmor == null) {
      return requireProfilePin ? 'SecurityOpt apparmor cannot be verified: the expected instance profile is unavailable (failing closed)' : null;
    }
    return val.trim() === String(expectedApparmor).trim() ? null : `SecurityOpt apparmor ${JSON.stringify(val.slice(0, 40))} is not the expected profile`;
  }
  return `SecurityOpt ${JSON.stringify(raw.slice(0, 40))} is not allowed`;
}

// A PortBindings HostIp must be a specific address, never "all interfaces" ('', 0.0.0.0, ::).
function portHostIpAllowed(ip) {
  const s = String(ip == null ? '' : ip).trim();
  return !(s === '' || s === '0.0.0.0' || s === '::');
}

function deviceHostPathAllowed(p) {
  const s = String(p == null ? '' : p);
  return DEVICE_ALLOW_EXACT.has(s) || DEVICE_ALLOW_PREFIXES.some((pre) => s.startsWith(pre));
}

function deviceCgroupRuleAllowed(rule, allowedMajors = DEFAULT_ALLOWED_DEVICE_MAJORS) {
  const m = DEVICE_CGROUP_RULE_RE.exec(String(rule || '').trim());
  if (!m) return false;
  const major = Number(m[2]);
  if (!allowedMajors.includes(major)) return false;
  // A `*` minor is only allowed for a single-class major (loop, binderfs); never for misc (10).
  if (m[3] === '*' && !WILDCARD_MINOR_MAJORS.includes(major)) return false;
  return true;
}

// GHSA-89hw L-03 (runtime-derived binder allowlist): the install snapshot (BINDER_BIND_PREFIXES)
// enumerates the binder nodes that existed when the helper was installed, so a later `devices=`
// extension + reboot would add nodes the frozen snapshot does not list -> the proxy would 403 binds
// to them until a helper REINSTALL. Instead, recognise a binder node by its exact NAME shape and let
// the caller confirm it EXISTS as a character device on the host right now. This matches binder.js's
// legacyNodeNames (binder/hwbinder/vndbinder, optional slot number) and the binderfs layout, and is
// just as tight as the enumerated snapshot (a strict anchored regex -- never a broad /dev prefix),
// but it never goes stale. The existence check is injected (this module stays pure / I/O-free).
const BINDER_NODE_RE = /^\/dev\/(binderfs\/)?(hw|vnd)?binder([0-9]+)?$/;

// Validate a `POST /containers/create` body against the allowlist. `allowedBindPrefixes` are
// host-path prefixes a bind source may live under (forge data dir, asset dir, /dev, ...), supplied
// by the proxy from its env; `allowedDeviceMajors` likewise, defaulting to the common set. Returns
// { ok, errors, body } where body has the ownership label forced on (the forge cannot create an
// unlabelled container to dodge scoping). The one thing never negotiable: no privileged container,
// no host namespace, no docker-socket bind -- the wall.
// GHSA-qv26/c486 STRUCTURAL FIX: the instance now enters DIRECTLY under the strict AppArmor profile
// (instanceSandbox.securityOpt -> apparmor=redroid-forge-instance); there is no weak `-setup` window
// and no change_profile. The strict profile denies mount proc / remount /proc/sys / sysrq / kcore /
// core_pattern from the very first instruction, so SYS_ADMIN is neutered regardless of what PID1 runs
// -- the strict profile, not this pin, is the barrier now. This launcher pin is kept as DEFENSE IN
// DEPTH: it forces PID1 to be the sandbox launcher (busybox running wait-init.sh, which waits for the
// helper's prepare then execs init) so the instance boots the intended, pinned PID1 and nothing else;
// combined with the c486 bind-source check below it means the forge can neither choose a different
// PID1 nor bind its own bytes over the launcher. These MUST equal instanceSandbox.entrypoint() and the
// fixed head of wrapCmd() -- a test asserts they stay in step. (sandbox-prepare.sh is NOT a launcher
// path: it is never bound into the container; the helper runs its own root-owned copy via nsenter.)
const SANDBOX_ENTRYPOINT = ['/.redroid-forge/busybox'];
const SANDBOX_CMD_HEAD = ['sh', '/.redroid-forge/wait-init.sh'];
function sandboxLauncherError(spec) {
  const ep = spec.Entrypoint;
  if (!Array.isArray(ep) || ep.length !== SANDBOX_ENTRYPOINT.length
      || SANDBOX_ENTRYPOINT.some((v, i) => ep[i] !== v)) {
    return `Entrypoint ${JSON.stringify(ep)} must be the sandbox launcher ${JSON.stringify(SANDBOX_ENTRYPOINT)} when CAP_SYS_ADMIN is requested (PID1 must run wait-init.sh under the strict AppArmor profile)`;
  }
  const cmd = spec.Cmd;
  if (!Array.isArray(cmd) || cmd.length < SANDBOX_CMD_HEAD.length
      || SANDBOX_CMD_HEAD.some((v, i) => cmd[i] !== v)) {
    return `Cmd ${JSON.stringify(Array.isArray(cmd) ? cmd.slice(0, 3) : cmd)} must begin with ${JSON.stringify(SANDBOX_CMD_HEAD)} when CAP_SYS_ADMIN is requested (PID1 must run wait-init.sh)`;
  }
  return null;
}

// The in-container paths that are PID1 -- the busybox binary and the wait-init.sh script. GHSA-c486: a
// bind onto either of these must come from the pinned root-owned asset, never any path merely "under an
// allowed prefix" (the meminfo dir is root-owned too but its CONTENT is forge-dictated, so binding it
// over wait-init.sh would let the forge choose PID1's bytes). Defense in depth now (the strict profile
// already confines whatever runs), but a cheap, drift-proof guarantee that PID1 is exactly the asset.
const LAUNCHER_PATHS = [SANDBOX_ENTRYPOINT[0], SANDBOX_CMD_HEAD[1]];
function bindDestination(bind) {
  const parts = String(bind).split(':');
  return parts.length >= 2 ? parts[1] : null;
}

function validateCreateSpec(body, { allowedBindPrefixes = [], ownerId = '', allowedDeviceMajors = DEFAULT_ALLOWED_DEVICE_MAJORS, allowedNetworks = [], expectedSeccomp = null, expectedApparmor = null, requireProfilePin = false, launcherBindSources = {}, binderNodeExists = () => false } = {}) {
  const errors = [];
  const spec = body && typeof body === 'object' ? body : {};
  const host = spec.HostConfig && typeof spec.HostConfig === 'object' ? spec.HostConfig : {};

  // Refuse Go/JS decoder-divergence first: with no case-colliding keys anywhere, the top-level and
  // HostConfig allowlists (case-sensitive) fail closed on any miscased key, and the re-serialized
  // body Docker runs is exactly the one checked here. This is what closes the nested-object vector
  // (Devices [{PathOnHost, pathOnHost}]) that the flat allowlists cannot see.
  for (const c of caseCollisions(spec)) errors.push(`create spec has case-colliding keys (Go would pick a different value than this check) -- ${c}`);

  // Key allowlists: an unknown key is the whole point of a wall -- refuse it rather than forward it.
  for (const k of Object.keys(spec)) {
    if (!ALLOWED_TOP_KEYS.has(k)) errors.push(`top-level field ${JSON.stringify(k)} is not on the create allowlist`);
  }
  for (const k of Object.keys(host)) {
    if (!ALLOWED_HOSTCONFIG_KEYS.has(k)) errors.push(`HostConfig field ${JSON.stringify(k)} is not on the create allowlist`);
  }

  // The wall itself.
  if (host.Privileged) {
    errors.push('Privileged is not allowed: this forge runs in unprivileged mode -- privileged instances need the no-proxy deployment');
  }
  if (host.CgroupnsMode != null && !['', 'private'].includes(String(host.CgroupnsMode))) {
    errors.push(`CgroupnsMode ${JSON.stringify(host.CgroupnsMode)} is not allowed`);
  }
  // CgroupParent, when set, is always the instance's own slice (instanceSandbox: redroid-forge-<id>
  // .slice). Pin it to that shape so a compromised forge cannot place the container in an arbitrary
  // existing slice (GHSA-7g32 M-01). An absent/empty value (Docker default) is fine.
  if (host.CgroupParent != null && String(host.CgroupParent) !== ''
      && !/^redroid-forge-[\w.-]+\.slice$/.test(String(host.CgroupParent))) {
    errors.push(`CgroupParent ${JSON.stringify(host.CgroupParent)} is not allowed (must be a redroid-forge-<id>.slice)`);
  }
  if (host.NetworkMode != null && !networkModeAllowed(host.NetworkMode, allowedNetworks)) {
    errors.push(`NetworkMode ${JSON.stringify(host.NetworkMode)} is not allowed (host/container network namespaces are refused)`);
  }

  for (const cap of host.CapAdd || []) {
    if (!ALLOWED_CAPS.has(String(cap))) errors.push(`CapAdd ${JSON.stringify(cap)} is not on the allowlist`);
  }
  // GHSA-qv26/c486 (defense in depth): a SYS_ADMIN instance MUST launch via the sandbox launcher
  // (busybox -> wait-init.sh). The strict profile (pinned via SecurityOpt) already confines whatever
  // runs, so this no longer prevents the escape on its own; it guarantees the instance boots the
  // intended pinned PID1 and, with the c486 bind check, that nothing is bound over it.
  if ((host.CapAdd || []).map(String).includes('SYS_ADMIN')) {
    const e = sandboxLauncherError(spec);
    if (e) errors.push(e);
  }
  for (const opt of host.SecurityOpt || []) {
    if (securityOptWeakens(opt)) {
      errors.push(`SecurityOpt ${JSON.stringify(String(opt).slice(0, 32))} weakens confinement and is not allowed`);
      continue;
    }
    if (expectedSeccomp != null || expectedApparmor != null || requireProfilePin) {
      const e = securityOptError(opt, { expectedSeccomp, expectedApparmor, requireProfilePin });
      if (e) errors.push(e);
    }
  }
  for (const dev of host.Devices || []) {
    const dp = dev && dev.PathOnHost;
    if (pathHasTraversal(dp)) { errors.push(`Devices host path ${JSON.stringify(dp)} contains a ".." segment and is not allowed`); continue; }
    if (!deviceHostPathAllowed(dp)) { errors.push(`Devices host path ${JSON.stringify(dp)} is not on the allowlist`); continue; }
    // GHSA-89hw L-09: a Devices entry carries an implicit device-cgroup rule, so its CgroupPermissions
    // are part of the grant and the proxy must bound them -- not trust the forge to set them safely.
    const perms = String((dev && dev.CgroupPermissions) == null ? 'rwm' : dev.CgroupPermissions);
    if (!DEVICE_PERMS_RE.test(perms)) errors.push(`Devices entry ${JSON.stringify(dp)} has invalid CgroupPermissions ${JSON.stringify(dev && dev.CgroupPermissions)}`);
    else if (DEVICE_NO_READ.has(dp) && perms.includes('r')) errors.push(`Devices entry ${JSON.stringify(dp)} must be write-only (no "r"): ${JSON.stringify(perms)}`);
  }
  for (const rule of host.DeviceCgroupRules || []) {
    if (!deviceCgroupRuleAllowed(rule, allowedDeviceMajors)) errors.push(`DeviceCgroupRules entry ${JSON.stringify(rule)} is not on the allowlist`);
  }
  // PortBindings must name a SPECIFIC host interface. The forge always publishes to a chosen address
  // (127.0.0.1 or a declared LAN/VPN interface), gated by fwknop; '', 0.0.0.0 and :: mean "every
  // interface" and would expose an instance's ADB past that choice (GHSA-7g32 M-01).
  for (const list of Object.values(host.PortBindings || {})) {
    for (const b of list || []) {
      if (!portHostIpAllowed(b && b.HostIp)) {
        errors.push(`PortBindings HostIp ${JSON.stringify(b && b.HostIp)} binds every interface; publish to a specific address (127.0.0.1 or a declared interface)`);
      }
    }
  }

  // Bind sources: the docker socket never, every host path under an allowed prefix (unchanged).
  for (const bind of host.Binds || []) {
    const src = bindHostSource(bind);
    if (src == null) continue; // named volume
    const dest = bindDestination(bind);
    // GHSA-c486: a bind onto a launcher path (busybox / wait-init.sh, which is PID1) must be the pinned
    // root-owned asset -- NOT any source under an allowed prefix. Otherwise the forge binds its own-
    // content meminfo file (root-owned, but forge-dictated bytes) over wait-init.sh and chooses PID1's
    // bytes. Defense in depth now (the strict profile confines PID1 regardless), but a cheap guarantee.
    // Fail closed if the pinned source is not configured.
    if (dest != null && LAUNCHER_PATHS.includes(dest)) {
      const want = launcherBindSources[dest];
      if (!want) {
        errors.push(`Binds onto launcher path ${JSON.stringify(dest)} cannot be verified: no pinned asset source configured -- failing closed`);
      } else if (src !== want) {
        errors.push(`Binds mounts ${JSON.stringify(src)} onto launcher path ${JSON.stringify(dest)}; only the pinned asset ${JSON.stringify(want)} may be mounted there (a forge-content file here would be PID1's bytes)`);
      }
      continue; // launcher binds are fully specified by the pin; skip the generic prefix check
    }
    if (pathHasTraversal(src)) {
      errors.push(`Binds host path ${JSON.stringify(src)} contains a ".." segment and is not allowed`);
    } else if (DENIED_BIND_SOURCES.includes(src)) {
      errors.push(`Binds mounts ${JSON.stringify(src)} -- the docker socket is never allowed (it re-grants host root)`);
    } else if (!allowedBindPrefixes.some((p) => pathUnderPrefix(src, p))
               && !(BINDER_NODE_RE.test(src) && binderNodeExists(src))) {
      // GHSA-89hw L-03: not under a static prefix AND not a binder node that exists on the host now.
      errors.push(`Binds host path ${JSON.stringify(src)} is not under an allowed prefix`);
    }
  }

  // Force the ownership label (and, when the proxy is configured with an id, the owner id) on. We
  // keep any labels the forge set (role, vaapi extras) but never trust it to have set the ownership
  // markers itself -- the proxy is the authority on ownership.
  const forced = { [OWNER_LABEL]: '1' };
  if (ownerId) forced[OWNER_ID_LABEL] = String(ownerId);
  const labeledBody = { ...spec, Labels: { ...(spec.Labels || {}), ...forced } };

  return { ok: errors.length === 0, errors, body: labeledBody };
}

// Validate a `POST /containers/{id}/exec` body. The one thing never allowed: a privileged exec --
// it runs with ALL capabilities regardless of the container's CapDrop, so it would escape an
// unprivileged instance's sandbox. The exec body has no key allowlist (Cmd/Env/Tty/User/... are all
// fine inside the container), so the Privileged check must be CASE-INSENSITIVE -- Docker reads
// `{"privileged":true}` the same as `Privileged` -- and case-colliding keys are refused (a
// `{"Privileged":false,"privileged":true}` trick). Returns { ok, errors, body }: the proxy forwards
// a RE-SERIALIZED body (not the original bytes), so there is no room for a lexical trick between
// what is checked here and what the daemon parses.
function validateExecSpec(body) {
  const spec = body && typeof body === 'object' ? body : {};
  const errors = [];
  for (const c of caseCollisions(spec)) errors.push(`exec body has case-colliding keys (Go would pick a different value than this check) -- ${c}`);
  if (ciTruthy(spec, 'Privileged')) {
    errors.push('a privileged exec is not allowed: it would run with all capabilities, escaping the instance sandbox');
  }
  return { ok: errors.length === 0, errors, body: spec };
}

module.exports = {
  OWNER_LABEL, ROLE_LABEL, OWNER_ID_LABEL, ROLES, ownerLabels, isOwned,
  nameOwned, ownershipOk, needsOwnershipLabel,
  DENIED_BIND_SOURCES,
  parseRequest, classify, decide,
  bindHostSource, pathUnderPrefix, validateCreateSpec, validateExecSpec,
  caseCollisions, ciTruthy, pathHasTraversal, BINDER_NODE_RE,
  CONTAINER_OWNED_ACTIONS, EXEC_OWNED_ACTIONS,
  ALLOWED_TOP_KEYS, ALLOWED_HOSTCONFIG_KEYS, ALLOWED_CAPS, DEFAULT_ALLOWED_DEVICE_MAJORS,
  SANDBOX_ENTRYPOINT, SANDBOX_CMD_HEAD, LAUNCHER_PATHS, sandboxLauncherError, bindDestination,
  networkModeAllowed, securityOptWeakens, securityOptError, seccompEquals, deviceHostPathAllowed, deviceCgroupRuleAllowed, portHostIpAllowed,
};
