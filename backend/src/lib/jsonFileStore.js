const fs = require('fs');
const path = require('path');

// Primitives shared by store.js (instances) and moduleAcceptance.js (module
// acceptances) -- the same pattern ("read with a fallback to [] if it does not
// exist or is corrupt" + atomic write via tmp+rename) that used to live
// duplicated byte for byte in both files.
//
// 1.0.1: every file written here is owner-only (0600). Some of them hold secrets -- the session
// signing key, local password hashes, OIDC client secrets in settings.json -- and with the
// process umask they used to land world-readable on the host (backend/data is a bind mount), so
// any other local user could read them, forge an admin cookie and, through the Docker socket,
// become root. Non-secret stores get the same mode: nothing outside this app reads them, and one
// rule for all is harder to get wrong than a list of "sensitive" files. See docs/SECURITY-MODEL.md.
const FILE_MODE = 0o600;

function ensureDirFor(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

// tmp + rename, created 0600. The explicit chmod covers a leftover .tmp from a crash, which
// writeFileSync's `mode` would not touch (it only applies when the file is created).
function writePrivate(filePath, content) {
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, content, { mode: FILE_MODE });
  fs.chmodSync(tmp, FILE_MODE);
  fs.renameSync(tmp, filePath);
}

// Startup pass for installs that predate 1.0.1: the data directory becomes owner-only (0700) and
// every JSON file directly in it 0600. Best effort -- a failure is reported, never fatal (e.g. a
// read-only bind mount in a test setup). Returns the list of paths it changed.
function tightenDataDir(dir) {
  const changed = [];
  const fix = (p, mode) => {
    try {
      if ((fs.statSync(p).mode & 0o777) !== mode) { fs.chmodSync(p, mode); changed.push(p); }
    } catch (e) {
      console.warn(`[data] could not restrict permissions of ${p}: ${e.message}`);
    }
  };
  if (!fs.existsSync(dir)) return changed;
  fix(dir, 0o700);
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.json') || name.endsWith('.json.tmp')) fix(path.join(dir, name), FILE_MODE);
  }
  return changed;
}

function readJsonArray(filePath) {
  ensureDirFor(filePath);
  if (!fs.existsSync(filePath)) return [];
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return [];
  }
}

// Atomic write (tmp + rename) so as not to leave the file corrupt if the
// process dies in the middle of a write.
function writeJsonArray(filePath, data) {
  ensureDirFor(filePath);
  writePrivate(filePath, JSON.stringify(data, null, 2));
}

// Same pattern as readJsonArray/writeJsonArray, for a single JSON object instead of an
// array -- used by settings.js, which has no "list of records" shape to it.
function readJsonObject(filePath) {
  ensureDirFor(filePath);
  if (!fs.existsSync(filePath)) return {};
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return {};
  }
}

function writeJsonObject(filePath, data) {
  ensureDirFor(filePath);
  writePrivate(filePath, JSON.stringify(data, null, 2));
}

module.exports = { readJsonArray, writeJsonArray, readJsonObject, writeJsonObject, tightenDataDir, FILE_MODE };
