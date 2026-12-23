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
// proxy's config. Owned when the label marks it owned AND (no owner id is enforced, or the id
// matches, or the container predates owner ids) -- or, transitionally, when the name matches.
function ownershipOk({ labels, name } = {}, { ownerId, namePrefixes = [] } = {}) {
  const ownedByLabel = isOwned(labels)
    && (!ownerId || !labels[OWNER_ID_LABEL] || labels[OWNER_ID_LABEL] === ownerId);
  return ownedByLabel || nameOwned(name, namePrefixes);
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
      if (c.action === 'create') return { allow: true, ownership: null, validateCreate: false, classified: c };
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

// Validate a `POST /containers/create` body. `allowedBindPrefixes` are host-path prefixes a bind
// source may live under (the forge data dir, asset dir, /dev, ...) -- supplied by the proxy from
// its env, deployment-specific. Returns { ok, errors, body } where body has the ownership label
// forced on (the forge cannot create an unlabelled container to dodge scoping). The check is
// deliberately coarse for a privileged instance (Privileged:true is legitimate for an instance);
// the one thing never allowed is a bind that re-grants host root (the docker socket) or escapes the
// allowed prefixes.
function validateCreateSpec(body, { allowedBindPrefixes = [], ownerId = '' } = {}) {
  const errors = [];
  const spec = body && typeof body === 'object' ? body : {};
  const host = spec.HostConfig && typeof spec.HostConfig === 'object' ? spec.HostConfig : {};

  const checkHostSource = (src, where) => {
    if (src == null) return;
    if (DENIED_BIND_SOURCES.includes(src)) {
      errors.push(`${where} mounts ${JSON.stringify(src)} -- the docker socket is never allowed (it re-grants host root)`);
      return;
    }
    if (!allowedBindPrefixes.some((p) => pathUnderPrefix(src, p))) {
      errors.push(`${where} host path ${JSON.stringify(src)} is not under an allowed prefix`);
    }
  };

  for (const bind of host.Binds || []) {
    checkHostSource(bindHostSource(bind), 'Binds');
  }
  for (const mnt of host.Mounts || []) {
    if (mnt && mnt.Type === 'bind') checkHostSource(mnt.Source, 'Mounts');
  }

  // Force the ownership label (and, when the proxy is configured with an id, the owner id) on. We
  // keep any labels the forge set (role, vaapi extras) but never trust it to have set the ownership
  // markers itself -- the proxy is the authority on ownership.
  const forced = { [OWNER_LABEL]: '1' };
  if (ownerId) forced[OWNER_ID_LABEL] = String(ownerId);
  const labeledBody = { ...spec, Labels: { ...(spec.Labels || {}), ...forced } };

  return { ok: errors.length === 0, errors, body: labeledBody };
}

// Validate a `POST /containers/{id}/exec` body. The one thing never allowed: Privileged:true -- a
// privileged exec runs with ALL capabilities regardless of the container's CapDrop, so it would
// escape an unprivileged instance's sandbox. The same stance as validateCreateSpec's Privileged
// check; the rest of an exec body (Cmd, Env, Tty, User inside the container, ...) is forwarded
// unchanged. Returns { ok, errors } -- no body rewrite, so the proxy forwards the original bytes.
function validateExecSpec(body) {
  const spec = body && typeof body === 'object' ? body : {};
  const errors = [];
  if (spec.Privileged) {
    errors.push('a privileged exec is not allowed: it would run with all capabilities, escaping the instance sandbox');
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  OWNER_LABEL, ROLE_LABEL, OWNER_ID_LABEL, ROLES, ownerLabels, isOwned,
  nameOwned, ownershipOk, needsOwnershipLabel,
  DENIED_BIND_SOURCES,
  parseRequest, classify, decide,
  bindHostSource, pathUnderPrefix, validateCreateSpec, validateExecSpec,
  CONTAINER_OWNED_ACTIONS, EXEC_OWNED_ACTIONS,
};
