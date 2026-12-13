const fs = require('fs');
const path = require('path');

let MODULES_DIR = path.join(__dirname, '..', 'modules');
const VERSION_RE = /^\d+\.\d+\.\d+$/;
let forgeVersion = require('../../package.json').version;
let MANIFESTS_DIR = path.join(MODULES_DIR, 'manifests');

// Schema of the module manifest (section 5 of docs/REQUIREMENTS.md). It is
// validated by hand instead of adding a JSON Schema dependency — there are few
// fields and the project already avoids heavy dependencies by stack decision.
function validateManifest(m, sourceLabel) {
  const errors = [];
  const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;

  if (!isNonEmptyString(m.id)) errors.push('missing "id"');
  if (!isNonEmptyString(m.nombre)) errors.push('missing "nombre"');
  if (!isNonEmptyString(m.descripcion)) errors.push('missing "descripcion"');
  if (typeof m.esTerceroNoLibre !== 'boolean') errors.push('"esTerceroNoLibre" must be a boolean');

  // Optional, default false (own/catalog module). Own vs. user is authorship/trust
  // (MODULE-AUTHORING.md §1), not mechanism -- nothing else in the schema or the runner
  // distinguishes them. This field exists for the one place that DOES need to tell them apart:
  // instanceSupport.js excludes `esModuloDeUsuario` modules from the known-combinations
  // signature (found needed for real, 17/11/2026, cifi: a module written for one person's own
  // instance has no business fragmenting the catalog's combination matching -- every instance
  // that happens to use it would otherwise need its own separate validated entry).
  if ('esModuloDeUsuario' in m && typeof m.esModuloDeUsuario !== 'boolean') {
    errors.push('"esModuloDeUsuario" must be a boolean when present');
  }

  // #74: optional, default false. true = this module only installs a regular app and never changes
  // Android itself (e.g. aurora-store: a plain `pm install`, no /system write). Such a module is NOT
  // part of a known combination's signature -- adding it to a validated instance must not drop its
  // verdict -- it is validated as a piece on its own instead (see instanceSupport.js / knownDb.resolve
  // and docs/KNOWN-COMBINATIONS.md).
  if ('soloApp' in m && typeof m.soloApp !== 'boolean') {
    errors.push('"soloApp" must be a boolean when present');
  }

  // Section 6: a non-free third-party module always declares where it comes
  // from and under which license, for the contract's mandatory disclaimer.
  if (m.esTerceroNoLibre) {
    if (!isNonEmptyString(m.licencia)) errors.push('non-free third-party modules require "licencia"');
    if (!isNonEmptyString(m.origen)) errors.push('non-free third-party modules require "origen"');
  }

  if (!Array.isArray(m.queToca) || m.queToca.length === 0) {
    errors.push('"queToca" must be a non-empty array');
  }

  if (!m.compatibleCon || typeof m.compatibleCon !== 'object') {
    errors.push('missing "compatibleCon"');
  } else {
    if (!Array.isArray(m.compatibleCon.androidVersion) || m.compatibleCon.androidVersion.length === 0) {
      errors.push('"compatibleCon.androidVersion" must be a non-empty array');
    }
    if (!Array.isArray(m.compatibleCon.gpuMode) || m.compatibleCon.gpuMode.length === 0) {
      errors.push('"compatibleCon.gpuMode" must be a non-empty array');
    }
    // #55: other modules this one needs on the same instance (optional). An instance without them
    // cannot be created, so such a combination never exists and never needs a verdict.
    if (m.compatibleCon.requiereModulos !== undefined
      && (!Array.isArray(m.compatibleCon.requiereModulos) || m.compatibleCon.requiereModulos.some((x) => !isNonEmptyString(x)))) {
      errors.push('"compatibleCon.requiereModulos" must be an array of module ids');
    }
    // #10: the opposite of requiereModulos -- modules that cannot share an instance with this one
    // (e.g. gl-nvidia vs venus3d, both driving gpuMode=host onto the same guest socket). Optional.
    if (m.compatibleCon.conflictaCon !== undefined
      && (!Array.isArray(m.compatibleCon.conflictaCon) || m.compatibleCon.conflictaCon.some((x) => !isNonEmptyString(x)))) {
      errors.push('"compatibleCon.conflictaCon" must be an array of module ids');
    }
    // #66: the oldest redroid-forge this manifest works with (optional, "MAJOR.MINOR.PATCH"). A forge
    // older than that still loads it -- an invalid manifest would stop every module from loading --
    // but refuses to use it, saying which version it needs (incompatibilityReason).
    if (m.compatibleCon.minForgeVersion !== undefined
      && !(typeof m.compatibleCon.minForgeVersion === 'string' && VERSION_RE.test(m.compatibleCon.minForgeVersion))) {
      errors.push('"compatibleCon.minForgeVersion" must be a version such as "1.2.0"');
    }
  }

  if (!Number.isInteger(m.version) || m.version < 1) {
    errors.push('"version" must be an integer >= 1');
  }

  // labelByVendor (optional, see docs/HW-MEDIA-TOPOLOGY.md): per-host-GPU-vendor overrides of the
  // display name/i18n, so one module can read as "nvdec" on NVIDIA and "hwdec" on AMD/Intel without
  // being a different module. routes/modules.js applies it; here just shape-check it.
  if (m.labelByVendor !== undefined) {
    if (typeof m.labelByVendor !== 'object' || m.labelByVendor === null || Array.isArray(m.labelByVendor)) {
      errors.push('"labelByVendor" must be an object keyed by GPU vendor');
    } else {
      for (const [vendor, label] of Object.entries(m.labelByVendor)) {
        if (typeof label !== 'object' || label === null) {
          errors.push(`"labelByVendor.${vendor}" must be an object`);
        } else if (label.nombre !== undefined && !isNonEmptyString(label.nombre)) {
          errors.push(`"labelByVendor.${vendor}.nombre" must be a non-empty string`);
        }
      }
    }
  }

  // Stage 7 (see moduleRunner.js) is the periodic-watchdog hook, the only stage
  // that keeps running for the whole life of the instance instead of once at a
  // lifecycle point -- it needs its own interval, there is nothing sensible to
  // default it to.
  if (Array.isArray(m.etapa) && m.etapa.includes(7)) {
    if (!m.schedule || typeof m.schedule !== 'object') {
      errors.push('modules declaring stage 7 require a "schedule" object');
    } else if (!Number.isInteger(m.schedule.intervalMs) || m.schedule.intervalMs < 1000) {
      errors.push('"schedule.intervalMs" must be an integer >= 1000');
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid module manifest (${sourceLabel}): ${errors.join('; ')}`);
  }
}

let cache = null;
// id -> absolute folder that contains that module's manifest.json. Modules with
// execution logic (see moduleRunner.js) need this to resolve their "entry"
// (e.g. "./integrate.js") relative to THEIR OWN folder, not to this file. It is
// not exposed together with the manifest (list()/get()) so as not to leak
// absolute disk paths to whoever consumes those objects (e.g. the frontend,
// via moduleGate.js's 428) -- it is requested separately with moduleDir().
let dirCache = null;

function loadOne(manifestPath, sourceLabel, byId, dirById) {
  const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
  validateManifest(raw, sourceLabel);
  if (byId.has(raw.id)) {
    throw new Error(`Duplicate module manifest: id "${raw.id}" repeated in ${sourceLabel}`);
  }
  byId.set(raw.id, raw);
  dirById.set(raw.id, path.dirname(manifestPath));
}

// Two manifest sources, deliberately not unified in a single folder:
//
// 1. Flat files in MANIFESTS_DIR (gapps.json, magisk.json, etc.) -- the "pure
//    contract" modules of Phase 4, with no execution logic of their own. They
//    stay where they are (instead of being moved to a per-module folder) so as
//    not to create merge conflicts with other work that may be touching those
//    same files in parallel.
// 2. `<MODULES_DIR>/<id>/manifest.json` -- modules with real logic (see
//    backend/src/modules/hwenc/), which already live in their own folder next to
//    their "entry" and other files. The same schema, validated the same way.
//
// "id" uniqueness is validated against both sources together (the same id
// cannot repeat within one source or across both).
function loadAll() {
  if (cache) return cache;
  const byId = new Map();
  const dirById = new Map();

  const flatFiles = fs.readdirSync(MANIFESTS_DIR).filter((f) => f.endsWith('.json'));
  for (const file of flatFiles) {
    loadOne(path.join(MANIFESTS_DIR, file), file, byId, dirById);
  }

  const manifestsDirName = path.basename(MANIFESTS_DIR);
  const moduleDirs = fs.readdirSync(MODULES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== manifestsDirName);
  for (const dir of moduleDirs) {
    const manifestPath = path.join(MODULES_DIR, dir.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue; // not every folder under modules/ is a module (e.g. modules/manifests/ is already excluded above)
    loadOne(manifestPath, path.join(dir.name, 'manifest.json'), byId, dirById);
  }

  cache = byId;
  dirCache = dirById;
  return byId;
}

function list() {
  return Array.from(loadAll().values());
}

function get(id) {
  return loadAll().get(id) || null;
}

// Absolute folder that contains the module's manifest.json (and, if it has one,
// its "entry") -- null if the module does not exist.
function moduleDir(id) {
  loadAll();
  return dirCache.get(id) || null;
}

// `compatibleCon` decides whether a module can be offered/enabled for a given
// image. It reuses the same `androidVersion`/`gpuMode` fields the catalog
// (backend/images.json) has had since Phase 1 for the support tier, instead of
// introducing new compatibility metadata.
function needsNewerForge(manifest) {
  const min = manifest.compatibleCon.minForgeVersion;
  // eslint-disable-next-line global-require
  return Boolean(min) && require('./knownDb').compareVersions(min, forgeVersion) > 0;
}

function isCompatible(manifest, image) {
  if (!manifest || !image) return false;
  return (
    !needsNewerForge(manifest)
    && manifest.compatibleCon.androidVersion.includes(image.androidVersion)
    && manifest.compatibleCon.gpuMode.includes(image.gpuMode)
  );
}

// Explains why it is not compatible (or null if it is), so as not to break
// silently — the same transparency criterion as the rest of the project.
function incompatibilityReason(manifest, image) {
  if (needsNewerForge(manifest)) {
    return `"${manifest.nombre}" needs redroid-forge ${manifest.compatibleCon.minForgeVersion} or later`
      + ` (this one is ${forgeVersion}): update redroid-forge to use it.`;
  }
  if (!manifest.compatibleCon.androidVersion.includes(image.androidVersion)) {
    return `"${manifest.nombre}" is not declared compatible with Android ${image.androidVersion}`
      + ` (compatible with: ${manifest.compatibleCon.androidVersion.join(', ')}).`;
  }
  if (!manifest.compatibleCon.gpuMode.includes(image.gpuMode)) {
    return `"${manifest.nombre}" is not declared compatible with gpuMode="${image.gpuMode}"`
      + ` (compatible with: ${manifest.compatibleCon.gpuMode.join(', ')}).`;
  }
  return null;
}

// Only for tests: the manifests are static files of the repo, not user data, so
// in production the cache never needs to be invalidated.
function _resetCache() { cache = null; dirCache = null; }

// Only for tests: pretend to be another forge version.
function _setForgeVersionForTests(v) { forgeVersion = v; }

// Only for tests: points the discovery at a test `modules/` (with its own
// `manifests/` inside), so modules with a real `entry` (which `require()` a
// file) can be tested without fixtures that touch Docker/child_process.
// Passing null restores the repo's real folder.
function _setModulesRootForTests(dir) {
  MODULES_DIR = dir || path.join(__dirname, '..', 'modules');
  MANIFESTS_DIR = path.join(MODULES_DIR, 'manifests');
  _resetCache();
}

module.exports = {
  needsNewerForge,
  _setForgeVersionForTests,
  // NOTE: MANIFESTS_DIR is not exported -- it becomes mutable with
  // _setModulesRootForTests, and a value taken when the module loads would be
  // stale after a root change. Nothing outside this file consumed it, so it is
  // dropped instead of being exposed as a getter.
  list,
  get,
  moduleDir,
  isCompatible,
  incompatibilityReason,
  validateManifest,
  _resetCache,
  _setModulesRootForTests,
};
