'use strict';

// Legacy "loopback is admin" trust (#58), now a setting on its way out.
//
// Until 1.1.0, any request from 127.0.0.1/::1 without X-Forwarded-For was an admin with no login,
// so that local tools could use the API without credentials. Its trap: a reverse proxy on the same
// host that does not add X-Forwarded-For (nginx with a bare proxy_pass) made every visitor an
// admin, and every local user of the host was one too. API tokens (apiTokens.js) replace it.
//
// Transition, so that no existing setup breaks:
//   - a NEW install starts with it off;
//   - an install that already existed keeps it on, and the Doctor warns until it is turned off
//     (Identities -> API tokens, or REDROID_FORGE_TRUST_LOOPBACK=0);
//   - REDROID_FORGE_TRUST_LOOPBACK=1/0 in .env always wins over the stored setting.
// It goes away entirely in 2.0.0.

const fs = require('fs');
const path = require('path');
const settings = require('./settings');

const DATA_DIR = path.join(__dirname, '..', '..', 'data');

function envOverride(env = process.env) {
  const v = env.REDROID_FORGE_TRUST_LOOPBACK;
  if (v === '1' || v === 'true') return true;
  if (v === '0' || v === 'false') return false;
  return null;
}

// Read on every loopback request (cheap: settings.json is tiny), so turning it off from the UI
// takes effect at once, with no restart.
function enabled(env = process.env) {
  const forced = envOverride(env);
  if (forced !== null) return forced;
  return settings.get().trustLoopback === true;
}

function source(env = process.env) {
  return envOverride(env) !== null ? 'env' : 'settings';
}

// An install "already existed" if it has any state a previous version would have written.
function looksLikeExistingInstall(dir = DATA_DIR) {
  for (const f of ['instances.json', 'users.json', 'role-assignments.json', 'module-acceptances.json']) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf-8'));
      if (Array.isArray(v) && v.length > 0) return true;
    } catch { /* missing or unreadable: not evidence either way */ }
  }
  const s = settings.get();
  return s.authMode !== null && s.authMode !== undefined;
}

// Startup: decides the stored default once, if it was never decided. -> the stored value.
function initDefault({ existing = looksLikeExistingInstall } = {}) {
  const current = settings.get().trustLoopback;
  if (current === true || current === false) return current;
  const value = existing() === true;
  settings.update({ trustLoopback: value });
  return value;
}

function set(value) {
  settings.update({ trustLoopback: value === true });
}

module.exports = { enabled, source, initDefault, set, looksLikeExistingInstall, envOverride };
