'use strict';

// Wires knownDb.resolve() (docs/KNOWN-COMBINATIONS.md section 3) to a real instance:
// turns "this instance" into the plain { baseDigest, gappsId, magiskId, modulos, gpuMode,
// hostGpuPci } input that resolve() expects, using exactly the data the instance
// was actually created with -- not the image's defaults.

const path = require('path');
const fs = require('fs');
const runtime = require('./dockerRuntime');
const knownDbStore = require('./knownDbStore');
const knownDb = require('./knownDb');
const moduleManifests = require('./moduleManifests');
const hwAccel = require('./hwAccel');

const GAPPS_DIR = process.env.REDROID_FORGE_GAPPS_DIR
  || path.join(__dirname, '..', '..', 'data', 'gapps');

// Same package.json the gapps module itself reads (src/modules/gapps/integrate.js) --
// only its declared id, no re-verification of file hashes here: this is a read-only
// status check, not an integration step.
function localGappsId(dir = GAPPS_DIR) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf-8'));
    return pkg.id || null;
  } catch {
    return null;
  }
}

// redroid-forge has no Magisk module (yet) -- always null until one exists.
function localMagiskId() {
  return null;
}

// User modules (manifest's `esModuloDeUsuario: true` -- see moduleManifests.js's own comment)
// are left out of the known-combinations signature entirely: they are written for one
// person's own instance, not reviewed or cataloged by the project, so they have no business
// fragmenting the match -- an instance should be able to land on the exact same validated
// combination as another regardless of which user module someone bolted onto it afterwards.
//
// #55: so are the modules the forge applies on its own (redroid-gralloc-fix, in every host-mode
// instance on AMD/Intel): they follow from the base and the GPU mode, which the combination already
// has, so only the modules a user can choose per instance (moduleGate.OPTIONAL_PER_INSTANCE) count.
// #74: a module that only installs an app (manifest `soloApp: true`, e.g. aurora-store) never
// changes Android, so it is NOT part of a combination's signature -- adding it to a validated
// instance must not drop the verdict. It goes into `appModulos` instead, which resolve() validates
// as a piece on its own. -> { modulos, appModulos }, both {id: version}.
function modulesWithVersions(moduleIds) {
  const { OPTIONAL_PER_INSTANCE } = require('./moduleGate');
  const modulos = {};
  const appModulos = {};
  for (const id of moduleIds) {
    if (!OPTIONAL_PER_INSTANCE.includes(id)) continue;
    const manifest = moduleManifests.get(id);
    if (manifest && manifest.esModuloDeUsuario) continue;
    const version = manifest ? manifest.version : null;
    if (manifest && manifest.soloApp) appModulos[id] = version;
    else modulos[id] = version;
  }
  return { modulos, appModulos };
}

function buildInput(instance, { baseDigest, hostGpuPci }) {
  const { modulos, appModulos } = modulesWithVersions(instance.requiredModuleIds || []);
  return {
    baseDigest,
    gappsId: instance.hasGapps ? localGappsId() : null,
    magiskId: localMagiskId(),
    modulos,
    appModulos,
    gpuMode: instance.gpuMode || 'guest',
    hostGpuPci,
  };
}

// Pure (no I/O): resolve() given an already-fetched db/baseDigest/hostGpuVendor. Split
// out of resolveForInstance so attachSupport() below can reuse one db load, one GPU
// detection (it spawns lspci, and its result is cached) and one digest lookup per distinct image across an
// entire instance list, instead of repeating all three per instance.
function resolveOne(instance, ctx) {
  return knownDb.resolve(ctx.db, buildInput(instance, ctx));
}

// -> the same shape as knownDb.resolve(): { nivel, combinacion, motivos }, plus the
// resolved input itself (useful for the UI/debugging to show WHY). Does its own I/O --
// for a single instance looked up on its own (GET /api/instances/:id/soporte).
// The host's GPU does not change while the forge runs: detected once (lspci), then reused -- the
// instance list asks for it every few seconds.
let gpuPciPromise = null;
function gpuPci() {
  if (!gpuPciPromise) gpuPciPromise = hwAccel.detectGpuPci().catch(() => null);
  return gpuPciPromise;
}

async function resolveForInstance(instance) {
  const { db } = knownDbStore.loadCurrent();
  const [baseDigest, hostGpuPci] = await Promise.all([
    runtime.getImageDigest(instance.dockerImage).catch(() => null),
    gpuPci(),
  ]);
  const ctx = { db, baseDigest, hostGpuPci };
  return { ...resolveOne(instance, ctx), input: buildInput(instance, ctx) };
}

// Attaches `soporte: {nivel, combinacion, motivos}` to every instance of a list, e.g. the
// real payload of GET /api/instances (refreshed every few seconds by the frontend while
// that tab is open -- see app.js) -- one db load, one GPU vendor detection and one digest
// lookup per DISTINCT dockerImage across the whole list, not per instance.
async function attachSupport(instances) {
  const { db } = knownDbStore.loadCurrent();
  const hostGpuPci = await gpuPci();
  const images = [...new Set(instances.map((i) => i.dockerImage))];
  const digestPairs = await Promise.all(
    images.map(async (image) => [image, await runtime.getImageDigest(image).catch(() => null)]),
  );
  const digestByImage = new Map(digestPairs);
  return instances.map((instance) => ({
    ...instance,
    soporte: resolveOne(instance, { db, hostGpuPci, baseDigest: digestByImage.get(instance.dockerImage) }),
  }));
}

module.exports = {
  resolveForInstance, attachSupport, localGappsId, localMagiskId, modulesWithVersions, buildInput,
  resetGpuCache: () => { gpuPciPromise = null; },
};
