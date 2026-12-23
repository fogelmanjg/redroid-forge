const path = require('path');
const { readJsonArray, writeJsonArray } = require('./jsonFileStore');

const STORE_FILE = path.join(__dirname, '..', '..', 'data', 'instances.json');

// Self-healing migration (docs/ROADMAP.md Phase 7, 25/10/2026): `ownerId` used to be a single
// id, now it is a list (an instance can be shared by several people at once -- "la cuenta tv de
// pvz2, romina y yo" was the motivating example). `createdId` is new entirely (who the quota,
// src/lib/quotas.js, counts against) and never existed before. Rather than a one-shot migration
// script, every read just normalizes whatever shape is on disk and writes it back if it had to
// change -- same posture as settings.js's DEFAULTS merge, never a required manual step.
function normalize(instance) {
  let changed = false;
  if (!Array.isArray(instance.ownerId)) {
    instance.ownerId = instance.ownerId ? [instance.ownerId] : [];
    changed = true;
  }
  if (instance.createdId === undefined) {
    instance.createdId = instance.ownerId[0] || null;
    changed = true;
  }
  // Self-healing backfill (23/12/2026): which FORGE owns this instance (its REDROID_FORGE_ID),
  // distinct from ownerId/createdId (which PEOPLE own it). Instances created before the forge had
  // an id -- or before this field existed -- also carry no owner on their Docker container label
  // (dockerRuntime stamps dockerProxyPolicy.OWNER_ID_LABEL only when REDROID_FORGE_ID is set), so
  // from the host two forges' instances were indistinguishable (the dev/prod mix on one box). A
  // forge only ever reads its OWN instances.json, so any instance here without a forge owner is
  // this forge's: stamp our id. Only fills when missing (never reassigns a set value, so a legit
  // cross-forge move keeps its stamp), and only once we actually have an id -- the Docker label
  // itself self-heals on the instance's next recreate, where create() already stamps it.
  if ((instance.ownerForgeId === undefined || instance.ownerForgeId === null) && process.env.REDROID_FORGE_ID) {
    instance.ownerForgeId = process.env.REDROID_FORGE_ID;
    changed = true;
  }
  return changed;
}

function readAll(file = STORE_FILE) {
  const all = readJsonArray(file);
  let changed = false;
  for (const instance of all) {
    if (normalize(instance)) changed = true;
  }
  if (changed) writeJsonArray(file, all);
  return all;
}

function writeAll(instances, file = STORE_FILE) {
  writeJsonArray(file, instances);
}

function upsert(instance, file = STORE_FILE) {
  const all = readAll(file);
  const idx = all.findIndex((i) => i.id === instance.id);
  if (idx >= 0) all[idx] = instance;
  else all.push(instance);
  writeAll(all, file);
  return instance;
}

function remove(id, file = STORE_FILE) {
  writeAll(readAll(file).filter((i) => i.id !== id), file);
}

function get(id, file = STORE_FILE) {
  return readAll(file).find((i) => i.id === id);
}

module.exports = { readAll, writeAll, upsert, remove, get };
