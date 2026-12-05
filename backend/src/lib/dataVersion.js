'use strict';

// #66: which redroid-forge version has used this backend/data. Each version can add fields an older one
// does not know (1.1.0 added an instance's swap, API tokens, video sessions...). Going back to an older
// version is allowed, but that version ignores those fields without saying so: it neither shows nor
// applies them, and they can be lost if it rewrites the record that holds them. This file remembers the newest version
// that ran on this data, so an older one can say what is going on (Doctor), and the self-update can
// warn before it moves to an older release.

const path = require('path');
const { readJsonObject, writeJsonObject } = require('./jsonFileStore');
const { compareVersions } = require('./knownDb');

const FILE = path.join(__dirname, '..', '..', 'data', 'forge-version.json');
const CURRENT = require('../../package.json').version;

function read(file = FILE) {
  const o = readJsonObject(file);
  return typeof o.newest === 'string' ? o : null;
}

// At startup: remember this version when it is the newest one so far. An older version never lowers it.
function record({ file = FILE, current = CURRENT, now = () => new Date().toISOString() } = {}) {
  const prev = read(file);
  if (prev && compareVersions(prev.newest, current) >= 0) return prev;
  const next = { newest: current, since: now() };
  writeJsonObject(file, next);
  return next;
}

// -> null, or the newer version that already used this data.
function newerThanCurrent({ file = FILE, current = CURRENT } = {}) {
  const prev = read(file);
  return prev && compareVersions(prev.newest, current) > 0 ? prev.newest : null;
}

module.exports = { FILE, CURRENT, read, record, newerThanCurrent };
