'use strict';

// Which start of each instance's container already got its post-start steps (fake-wifi radios,
// codecs, device profile...). On a host reboot Docker starts the instances a moment before this app
// follows its events, so externalStartWatcher.js never sees those starts; at boot this is what tells
// "kept running across an app restart" (nothing to do) from "started without us" (run the steps).
// Found on a real reboot, 31/12/2026: the instances came back without network or hardware encoder.

const path = require('path');
const fs = require('fs');
const { readJsonObject, writeJsonObject } = require('./jsonFileStore');

const FILE = path.join(__dirname, '..', '..', 'data', 'prepared-starts.json');

// No file yet: first run of a version that keeps this record. Whatever is running was started by
// the previous version, which did prepare it.
function isFirstRun(file = FILE) { return !fs.existsSync(file); }

function record(containerId, startedAt, knownContainerIds, file = FILE) {
  const all = isFirstRun(file) ? {} : readJsonObject(file);
  const next = { [containerId]: startedAt };
  for (const id of knownContainerIds) if (id !== containerId && all[id]) next[id] = all[id];
  writeJsonObject(file, next);
}

function isPrepared(containerId, startedAt, file = FILE) {
  return !isFirstRun(file) && readJsonObject(file)[containerId] === startedAt;
}

module.exports = { isFirstRun, record, isPrepared };
