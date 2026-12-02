'use strict';

// Which sites may show this UI inside a frame (#59, clickjacking).
//
// Until 1.1.0 the UI sent no framing policy at all, so any site could embed it in an invisible
// iframe and trick a logged-in admin into clicking through it. Now:
//   - REDROID_FORGE_FRAME_ANCESTORS in .env says it explicitly, and always wins:
//       "self"                    -> only this app itself;
//       "https://a.example ..."   -> this app plus those origins (comma or space separated;
//                                    "https://*.example.org" covers its subdomains);
//       "*"                       -> any site (the old behavior, on purpose).
//   - Without it, a NEW install allows only itself; an install that already existed keeps the
//     old "any site" behavior so an existing dashboard embed does not break, and the Doctor warns
//     until the variable is set. Same transition as the legacy loopback trust (loopbackTrust.js).

const settings = require('./settings');
const { looksLikeExistingInstall } = require('./loopbackTrust');

const ORIGIN_RE = /^https?:\/\/(\*\.)?[a-z0-9.-]+(:\d{1,5})?$/i;

// -> { mode: 'any'|'self'|'list', origins: [...], invalid: [...] } or null when the env is unset.
function parseEnv(env = process.env) {
  const raw = String(env.REDROID_FORGE_FRAME_ANCESTORS || '').trim();
  if (!raw) return null;
  const parts = raw.split(/[\s,]+/).map((s) => s.replace(/\/+$/, '')).filter(Boolean);
  if (parts.length === 1 && parts[0] === '*') return { mode: 'any', origins: [], invalid: [] };
  const origins = [];
  const invalid = [];
  for (const p of parts) {
    if (p === 'self' || p === "'self'") continue;
    if (ORIGIN_RE.test(p)) origins.push(p.toLowerCase());
    else invalid.push(p);
  }
  return { mode: origins.length ? 'list' : 'self', origins, invalid };
}

// The effective policy. `source`: 'env', or 'settings' (the stored transition default).
function policy(env = process.env) {
  const fromEnv = parseEnv(env);
  if (fromEnv) return { ...fromEnv, source: 'env' };
  const legacyAny = settings.get().frameAnyOrigin === true;
  return { mode: legacyAny ? 'any' : 'self', origins: [], invalid: [], source: 'settings' };
}

// -> the headers to send for a policy ({} for "any site").
function headersFor(p) {
  if (p.mode === 'any') return {};
  const csp = `frame-ancestors 'self'${p.origins.map((o) => ` ${o}`).join('')}`;
  // X-Frame-Options cannot list origins; it only backs up the "self only" case for old browsers.
  return p.mode === 'self'
    ? { 'Content-Security-Policy': csp, 'X-Frame-Options': 'SAMEORIGIN' }
    : { 'Content-Security-Policy': csp };
}

// Express middleware. The policy is computed once: both its inputs (.env and the transition
// default decided at startup) only change with a restart.
function middleware(env = process.env) {
  const headers = headersFor(policy(env));
  return (req, res, next) => {
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
    next();
  };
}

// Startup: decides the stored default once, if it was never decided. -> the stored value.
function initDefault({ existing = looksLikeExistingInstall } = {}) {
  const current = settings.get().frameAnyOrigin;
  if (current === true || current === false) return current;
  const value = existing() === true;
  settings.update({ frameAnyOrigin: value });
  return value;
}

module.exports = { parseEnv, policy, headersFor, middleware, initDefault };
