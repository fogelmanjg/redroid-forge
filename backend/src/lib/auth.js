'use strict';

// Express-facing orchestration for the pluggable auth backend (docs/ROADMAP.md Phase 7):
// which mode is active, who the current request's user is, and the two gating middlewares
// every protected route uses. The actual login mechanics live in userStore.js (local) and
// oidc.js (oidc); this module only turns "a valid session cookie" into `req.user`.

const session = require('./session');
const userStore = require('./userStore');
const roleAssignments = require('./roleAssignments');
const oidc = require('./oidc');
const settings = require('./settings');
const apiTokens = require('./apiTokens');
const loopbackTrust = require('./loopbackTrust');

// "both" (26/10/2026): local accounts and OIDC providers accepted at the same login screen at
// once -- e.g. an admin who wants a password-based account for themselves (no IdP dependency to
// go down) while everyone else logs in through a real identity provider. Session cookies from
// either path are identical (see setSessionCookie/attachUser below) -- "both" changes nothing
// about how a session is verified, only which of the two login routes answer instead of 404,
// and which rows the merged identities table (routes/auth.js's GET /identities) can contain.
const VALID_MODES = ['none', 'local', 'oidc', 'both'];

// Live-manageable mode (Identities panel, 30/10/2026): settings.json's `authMode` wins once an
// admin has ever set it through PUT /api/auth/mode, same precedence as appBindHosts vs
// REDROID_FORGE_BIND_HOST (settings.js's own comment). REDROID_FORGE_AUTH stays the bootstrap
// default for a fresh install, and the only way to ever reach "oidc" alone -- see routes/auth.js's
// PUT /mode, which deliberately never writes that one value, so it is only reachable by hand-
// editing this env var (see the PR/commit that added the mode-switch UI for why).
const CONFIGURED_AUTH_MODE = settings.get().authMode;
const RAW_AUTH_MODE = (CONFIGURED_AUTH_MODE !== null && CONFIGURED_AUTH_MODE !== undefined)
  ? CONFIGURED_AUTH_MODE
  : (process.env.REDROID_FORGE_AUTH || 'none');
if (!VALID_MODES.includes(RAW_AUTH_MODE)) {
  throw new Error(`REDROID_FORGE_AUTH must be one of: ${VALID_MODES.join(', ')} (got "${JSON.stringify(RAW_AUTH_MODE)}")`);
}

// Self-lockout guard (26/10/2026) -- "local"/"both" with REDROID_FORGE_AUTH set but nobody who
// could ever log in (no local user yet, and REDROID_FORGE_LOCAL_ADMIN_USER/_PASSWORD not set
// either, so userStore.ensureBootstrapAdmin will also no-op) used to mean a permanently locked
// login screen: the Identities setup wizard (routes/auth.js's /setup/* routes, app.js's
// renderSetupWizard) only shows itself while AUTH_MODE is "none", so there would be no way back
// in at all without editing data/users.json by hand. Downgrading to the mode that is actually
// reachable, computed once here (same "restart to apply a config change" rule as every other
// env var in this app -- see oidc.js's own comment on why that is fine), turns that dead end
// back into exactly the normal "none -> wizard -> set the real mode -> restart" flow: running
// unprotected for one more boot is no worse than the "none" default this app already shipped
// with for its first several months, and it self-heals the instant someone restarts again.
// `usersFile` is only ever passed by test/auth.lockout.test.js, to check this against an
// isolated temp file instead of the real backend/data/users.json -- every real call site
// (including the require-time check right below) omits it and gets userStore's own default.
function localPathOpen(usersFile) {
  if (userStore.listUsers(usersFile).length > 0) return true;
  return !!(process.env.REDROID_FORGE_LOCAL_ADMIN_USER && process.env.REDROID_FORGE_LOCAL_ADMIN_PASSWORD);
}
// OIDC never locks itself out the same way -- a "log in with X" button is always clickable
// regardless of whether anyone has been approved yet (see oidc.js's module comment and
// roleAssignments.js's BOOTSTRAP_ADMIN_ID: the documented recovery is "log in once, find your
// own id in the JSON file, set that env var, log in again"), so "both" with zero local users is
// NOT a lockout as long as at least one provider is configured: the OIDC half of the login
// screen still works, and once someone is an OIDC admin they can create a local account from the
// (non-wizard, admin-only) Identities panel -- LOCAL_ENABLED stays true for exactly that, "both"
// is only downgraded when NEITHER half has any way in at all.
function oidcPathOpen() {
  return oidc.listProviders().length > 0;
}

// Resolve the mode the app will actually run under. There are exactly three ways to end up at the
// "none" (no-login, every-request-is-admin) state, and ALL of them are first-boot states, never a
// steady-state production config:
//   1. the bootstrap default -- nothing configured anywhere (settings.authMode unset AND
//      REDROID_FORGE_AUTH unset), which is RAW_AUTH_MODE's `|| 'none'` fallback;
//   2. "local" configured but no local account exists yet and no bootstrap admin env vars either;
//   3. "both" configured but neither a local account nor an OIDC provider is usable yet.
// (2) and (3) are self-heal downgrades: "local"/"both" with no way in would otherwise be a
// permanent lockout, since the Identities setup wizard only shows itself under "none". This keeps
// those two downgrade CONDITIONS exactly as the app always had them; what changed (H-04a) is that
// the single loud banner below now fires for ALL THREE -- the plain bootstrap default used to reach
// the always-admin path silently, which read like an insecure default even though settings.authMode
// wins in any configured install. Resolving once at require time is the same "restart to apply a
// config change" rule as every other env var here (see oidc.js's comment on why that is fine).
function resolveActiveMode(raw) {
  if (raw === 'local' && !localPathOpen()) {
    return { mode: 'none', reason: 'REDROID_FORGE_AUTH=local but no local account exists yet and REDROID_FORGE_LOCAL_ADMIN_USER/_PASSWORD are not set' };
  }
  if (raw === 'both' && !localPathOpen() && !oidcPathOpen()) {
    return { mode: 'none', reason: 'REDROID_FORGE_AUTH=both but neither a local account nor an OIDC provider is usable yet' };
  }
  if (raw === 'none') {
    const explicit = (CONFIGURED_AUTH_MODE !== null && CONFIGURED_AUTH_MODE !== undefined) || !!process.env.REDROID_FORGE_AUTH;
    return { mode: 'none', reason: explicit ? 'auth mode is set to "none"' : 'no auth mode is configured yet (fresh-install default)' };
  }
  return { mode: raw, reason: null };
}
const { mode: AUTH_MODE, reason: NONE_REASON } = resolveActiveMode(RAW_AUTH_MODE);

// One unmistakable banner whenever the app ends up unauthenticated, so "no login" can never be a
// quiet surprise. "none" means EVERY request is a full admin with no login -- only ever meant as a
// first-boot setup state. Doctor's "authentication" check surfaces the same thing in the UI, and it
// self-heals: choose a real mode in the Identities wizard and restart.
if (AUTH_MODE === 'none') {
  console.warn(
    'redroid-forge: \u26a0 RUNNING WITH NO AUTHENTICATION -- every request has full admin access, no '
    + `login required (${NONE_REASON}). This is a first-boot setup state only: open the Identities `
    + 'setup wizard, create an admin and choose a real auth mode, then restart. The forge keeps '
    + 'running unprotected until you do.',
  );
}

const LOCAL_ENABLED = AUTH_MODE === 'local' || AUTH_MODE === 'both';
const OIDC_ENABLED = AUTH_MODE === 'oidc' || AUTH_MODE === 'both';

// The "zero auth, any user sees/does everything" default -- every request acts as this single
// always-admin user, identical to this app's behavior before auth existed at all. No cookie
// parsing, no login routes even need to be reachable in this mode.
const NONE_MODE_USER = { id: null, role: 'admin', username: null };

// No cookie-parser dependency -- reading req.headers.cookie by hand is a few lines, and this
// project already prefers a built-in over a new package for something this small (see
// userStore.js's scrypt-over-bcrypt reasoning). Writing cookies uses Express's own res.cookie(),
// which needs no extra middleware either.
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return undefined;
}

// Whoever can already reach this app from THIS SAME HOST has more power than the API grants
// anyway (read data/*.json directly, manage Docker, ...) -- same baseline trust this app always
// had before Phase 7's auth even existed, just narrowed to loopback instead of applying to every
// request. Added 28/10/2026 so a local tool (e.g. this host's own scrcpy-redroid.sh, which SSHes
// in and reads the API over localhost) can work in "local"/"oidc"/"both" mode without needing
// credentials of its own. `req.ip` is the raw socket address, never a spoofable header (this app
// never sets `trust proxy`), so this cannot be faked by anything that is not actually loopback.
const LOOPBACK_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

// Real incident, 08/11/2026: a loopback-sourced connection is no longer unique to a trusted local
// tool once a reverse proxy on THIS SAME HOST is pointed at this app's own loopback address too
// (Caddy, via plenum-caddy's manual-routes, dialing 127.0.0.1 -- see docs/ROADMAP.md's Phase 9
// notes and settings.js's appBindHosts) -- that proxied connection looks, at the TCP level,
// exactly like scrcpy-redroid.sh's own direct curl, so every visitor arriving through such a
// route was silently getting NONE_MODE_USER instead of ever being asked to log in, regardless of
// AUTH_MODE. Caddy's reverse_proxy adds its own `X-Forwarded-For` to every request it relays --
// its mere PRESENCE (never its value, which stays untrusted for identity, same reasoning as ever)
// is what distinguishes "this loopback connection is relaying somebody else's traffic" from "this
// loopback connection IS the request, from a tool running on this host" -- not spoofable by
// anything outside this host either, for the same reason LOOPBACK_ADDRESSES itself is not: nothing
// not already on this host can dial 127.0.0.1 to attach that header here in the first place.
function isLoopbackDirect(req) {
  // `req.ip` is an Express-ism (only set on an Express Request); a raw http.IncomingMessage --
  // what an 'upgrade' handler gets, see resolveUser's own comment below -- has no such field,
  // only the underlying socket's address. Falling back to that covers both callers with the
  // same logic instead of needing two.
  const ip = req.ip || req.socket?.remoteAddress;
  return LOOPBACK_ADDRESSES.has(ip) && !req.headers['x-forwarded-for'];
}

// #58 (1.1.0): the loopback trust above is now legacy and optional (loopbackTrust.js): off on new
// installs, kept on for existing ones until the admin turns it off. API tokens replace it.
function isTrustedLocalTool(req) {
  return isLoopbackDirect(req) && loopbackTrust.enabled();
}

// #58: `Authorization: Bearer rft_...` -> the account that owns the token, with its CURRENT role
// (so a demoted or deleted account takes its tokens with it), marked `viaToken`. A read-only token
// never opens a WebSocket (the viewer can send input); write methods are refused in attachUser.
function tokenUser(req, plain) {
  const tok = apiTokens.verify(plain);
  if (!tok) return undefined;
  if (tok.readOnly && req.headers.upgrade) return undefined;
  let account = null;
  const local = userStore.findById(tok.ownerId);
  if (local) {
    account = { id: local.id, role: local.role, username: local.username };
  } else {
    const a = roleAssignments.findByExternalId(tok.ownerId);
    if (a && a.role) account = { id: a.externalId, role: a.role, username: a.username };
  }
  if (!account || !account.role) return undefined;
  return { ...account, viaToken: { id: tok.id, name: tok.name, readOnly: tok.readOnly } };
}

// -> the resolved user, or undefined if nobody is logged in (never throws; same "not logged in
// is an expected case" posture as session.verify itself). Factored out of attachUser so the WS
// upgrade handshake (routes/viewer.js) can resolve a user from a raw http.IncomingMessage the
// exact same way an Express request does -- an 'upgrade' event never goes through Express
// middleware at all, so attachUser itself never runs for it; duplicating this logic instead of
// sharing it would be exactly the kind of two-places-to-keep-in-sync this project avoids
// elsewhere (see dockerRuntime.js's writeFile comment on mirroring readFile's own mechanism).
// 1.0.0-beta.8: the cookie only proves WHO (and when it was issued); the role and whether the
// account still exists are read from the stores on every request. Before, the role travelled in
// the cookie for its 7 days: deleting an account, lowering its role or changing its password left
// its open sessions working as before, and a stolen cookie could not be cut off. An account's
// `sessionsValidAfter` (set by a password change or "log out everywhere") rejects older cookies.
// Local accounts first (also the ones logged in through a linked OIDC identity, whose cookie
// carries the local id), then OIDC identities with an assigned role.
function currentAccount(payload) {
  let account = null;
  const local = userStore.findById(payload.uid);
  if (local) {
    account = { id: local.id, role: local.role, username: local.username, validAfter: local.sessionsValidAfter || 0 };
  } else {
    const a = roleAssignments.findByExternalId(payload.uid);
    if (a && a.role) account = { id: a.externalId, role: a.role, username: a.username, validAfter: a.sessionsValidAfter || 0 };
  }
  if (!account || payload.iat < account.validAfter) return undefined;
  return { id: account.id, role: account.role, username: account.username };
}

function resolveUser(req) {
  if (AUTH_MODE === 'none') return NONE_MODE_USER;
  // An explicit token always decides: a bad or expired one is "not logged in", never a fallback
  // to the loopback trust or to a cookie sent along with it.
  const bearer = apiTokens.readBearer(req);
  if (bearer !== undefined) return tokenUser(req, bearer);
  if (isTrustedLocalTool(req)) return NONE_MODE_USER;
  const payload = session.verify(readCookie(req, session.COOKIE_NAME));
  return payload ? currentAccount(payload) : undefined;
}

// Sets req.user from the session cookie (local/oidc), the fixed bypass user (none), or the same
// bypass user for a genuinely local loopback request regardless of mode. Runs on every request,
// including unauthenticated ones -- it never itself rejects a request, that is requireAuth/
// requireCapability's job, so that e.g. GET /api/auth/me can answer "not logged in" instead of
// 401ing before the frontend even gets to render a login screen.
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function attachUser(req, res, next) {
  req.user = resolveUser(req);
  if (req.user && req.user.viaToken && req.user.viaToken.readOnly && !SAFE_METHODS.has(req.method)) {
    return res.status(403).json({ error: `API token "${req.user.viaToken.name}" is read-only` });
  }
  next();
}

// Caddy (or any TLS-terminating reverse proxy in front of this app -- the duckdns domains,
// Plenum's federation iframe embed) connects to this app over plain HTTP but forwards the
// original scheme in X-Forwarded-Proto. Read directly off the header rather than Express's
// trust-proxy/req.secure machinery -- same reasoning as isTrustedLocalTool above not trusting
// X-Forwarded-For for identity: this header is only ever used here to pick cookie attributes,
// never to decide who a request is from, so there is nothing to spoof into.
function isHttpsRequest(req) {
  return req.headers['x-forwarded-proto'] === 'https';
}

function setSessionCookie(req, res, user) {
  const cookie = session.sign({ uid: user.id, role: user.role, username: user.username });
  // Real incident, 14/11/2026: embedded inside Plenum's dashboard (redroid-forge.fogelmanjg-
  // plenum.duckdns.org in an iframe under dashboard.fogelmanjg-lab.duckdns.org), the login POST
  // is same-origin to this app but cross-SITE relative to the top-level page, so a SameSite=Lax
  // cookie got set but was never sent back on the next request -- login "succeeded" and then
  // immediately re-prompted, forever. SameSite=None requires Secure (browsers drop the cookie
  // otherwise), so the two always change together here; plain-HTTP access (direct, or over an
  // SSH tunnel, no X-Forwarded-Proto at all) keeps the original Lax/non-secure behavior, since
  // a Secure cookie would never be sent back over that connection either.
  const https = isHttpsRequest(req);
  res.cookie(session.COOKIE_NAME, cookie, {
    httpOnly: true, sameSite: https ? 'none' : 'lax', secure: https, maxAge: session.SESSION_TTL_MS,
  });
}

function clearSessionCookie(req, res) {
  res.clearCookie(session.COOKIE_NAME, { sameSite: isHttpsRequest(req) ? 'none' : 'lax', secure: isHttpsRequest(req) });
}

// Blocks a request with no logged-in user. A no-op in "none" mode -- req.user is always set.
function requireAuth(req, res, next) {
  if (AUTH_MODE === 'none') return next();
  if (!req.user) return res.status(401).json({ error: 'Not logged in' });
  next();
}

module.exports = {
  AUTH_MODE, LOCAL_ENABLED, OIDC_ENABLED, VALID_MODES, attachUser, resolveUser, requireAuth, setSessionCookie, clearSessionCookie, readCookie,
  localPathOpen, oidcPathOpen,
};
