const crypto = require('crypto');
const fileBundle = require('./fileBundle');

// Pure core of the known-combinations database (design in
// docs/KNOWN-COMBINATIONS.md). No disk or network I/O: it receives documents
// already read, so it can be tested without Docker. Loading/updating/caching
// are in other modules (see section 7 of the doc).

// Schema 2 (#55): GPU families (`familias`), and every validation records its GPU family and GPU
// mode; a combination lists only the modules the user chooses (never the ones the forge applies on
// its own, such as redroid-gralloc-fix), and a subset of a validated combination counts as validated.
const SUPPORTED_SCHEMA = 2;
const GPU_MODES = ['host', 'guest'];
const PCI_RE = /^[0-9a-f]{4}:[0-9a-f]{4}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const isStr = (v) => typeof v === 'string' && v.trim().length > 0;

// Hand-written validation (the same criterion as moduleManifests.js: few fields,
// no JSON Schema dependency). It collects ALL the errors before failing.
function validateDatabase(db) {
  const errors = [];
  if (!db || typeof db !== 'object') throw new Error('Invalid database: not an object');
  if (db.schemaVersion !== SUPPORTED_SCHEMA) {
    errors.push(`schemaVersion ${db.schemaVersion} not supported (expected ${SUPPORTED_SCHEMA})`);
  }
  if (!Number.isInteger(db.serial) || db.serial < 1) errors.push('"serial" must be an integer >= 1');
  if (!isStr(db.generatedAt)) errors.push('missing "generatedAt"');
  if (!isStr(db.minForgeVersion)) errors.push('missing "minForgeVersion"');
  for (const k of ['bases', 'paquetes', 'combinaciones', 'familias']) {
    if (!Array.isArray(db[k])) errors.push(`"${k}" must be an array`);
  }
  if (errors.length) throw new Error(`Invalid database: ${errors.join('; ')}`);

  const ids = (arr, label) => {
    const seen = new Set();
    for (const e of arr) {
      if (!isStr(e.id)) errors.push(`${label}: entry without "id"`);
      else if (seen.has(e.id)) errors.push(`${label}: duplicate id "${e.id}"`);
      else seen.add(e.id);
    }
    return seen;
  };
  const baseIds = ids(db.bases, 'bases');
  const pkgIds = ids(db.paquetes, 'paquetes');
  ids(db.combinaciones, 'combinaciones');
  const famIds = ids(db.familias, 'familias');
  const pciSeen = new Map();
  for (const f of db.familias) {
    if (!isStr(f.vendor)) errors.push(`family "${f.id}": missing "vendor"`);
    if (!Array.isArray(f.pci) || f.pci.length === 0) errors.push(`family "${f.id}": "pci" must be a non-empty list of "vvvv:dddd" ids`);
    for (const id of f.pci || []) {
      if (!PCI_RE.test(id)) errors.push(`family "${f.id}": PCI id "${id}" must be "vvvv:dddd" (lowercase hex)`);
      else if (pciSeen.has(id)) errors.push(`PCI id "${id}" is in two families ("${pciSeen.get(id)}" and "${f.id}")`);
      else pciSeen.set(id, f.id);
    }
  }

  for (const b of db.bases) {
    if (!DIGEST_RE.test(b.digest || '')) errors.push(`base "${b.id}": "digest" must be sha256:<64 hex>`);
    if (!Number.isInteger(b.androidVersion)) errors.push(`base "${b.id}": "androidVersion" must be an integer`);
    if (!['vigente', 'reemplazada', 'retirada'].includes(b.estado)) {
      errors.push(`base "${b.id}": invalid "estado"`);
    }
  }
  for (const p of db.paquetes) {
    // 'arm-translation' was missing here since that module's own matching logic
    // (bundle.choosePackage, fileBundle.js's RULES) was built generic/parameterized
    // by tipo from the start -- this one list was just never updated to match,
    // silently forcing every arm-translation setup into "local, unsupported"
    // regardless of whether the database actually vouches for it.
    if (!['gapps', 'magisk', 'arm-translation'].includes(p.tipo)) errors.push(`package "${p.id}": invalid "tipo"`);
    if (!SHA256_RE.test(p.sha256 || '')) errors.push(`package "${p.id}": "sha256" is mandatory (64 hex)`);
    if (!isStr(p.origen)) errors.push(`package "${p.id}": missing "origen"`);
    // A package defined by FILES (GApps from the Android SDK image): "sha256" is the digest of
    // the whole set (fileBundle.bundleDigest), so it cannot disagree with the listed files.
    if (p.archivos !== undefined) {
      // Second bug found alongside the missing 'tipo' above: this never looked up the rules
      // for THIS package's own tipo -- every package, regardless of tipo, was validated
      // against RULES.gapps (fileBundle.validateFiles's default parameter), which silently
      // rejected any arm-translation package's files (they live under system/, gapps' rules
      // only allow product/system_ext) before "invalid tipo" was even the only problem.
      const problems = fileBundle.validateFiles(p.archivos, fileBundle.RULES[p.tipo]);
      for (const pr of problems) errors.push(`package "${p.id}": archivos: ${pr}`);
      if (problems.length === 0 && fileBundle.bundleDigest(p.archivos) !== p.sha256) {
        errors.push(`package "${p.id}": "sha256" is not the digest of its "archivos"`);
      }
    }
  }
  const pkgType = new Map(db.paquetes.map((p) => [p.id, p.tipo]));
  for (const c of db.combinaciones) {
    if (!baseIds.has(c.base)) errors.push(`combination "${c.id}": base "${c.base}" does not exist`);
    for (const [campo, tipo] of [['gapps', 'gapps'], ['magisk', 'magisk']]) {
      if (c[campo] == null) continue;
      if (!pkgIds.has(c[campo])) errors.push(`combination "${c.id}": ${campo} package "${c[campo]}" does not exist`);
      else if (pkgType.get(c[campo]) !== tipo) errors.push(`combination "${c.id}": "${c[campo]}" is not of type ${tipo}`);
    }
    if (!c.modulos || typeof c.modulos !== 'object') errors.push(`combination "${c.id}": missing "modulos"`);
    if (!['oficial', 'comunidad'].includes(c.soporte)) errors.push(`combination "${c.id}": invalid "soporte"`);
    const vals = Array.isArray(c.validaciones) ? c.validaciones : [];
    if (c.soporte === 'oficial' && !vals.some((v) => v.resultado === 'ok')) {
      errors.push(`combination "${c.id}": "oficial" requires at least one validation with result "ok"`);
    }
    for (const v of vals) {
      if (!v.hardware || !isStr(v.hardware.vendor)) errors.push(`combination "${c.id}": validation without hardware.vendor`);
      else if (!famIds.has(v.hardware.familia)) errors.push(`combination "${c.id}": validation with an unknown hardware.familia "${v.hardware.familia}"`);
      // null = not recorded (older validations): kept as history, never counts for a verdict.
      if (v.gpuMode !== null && !GPU_MODES.includes(v.gpuMode)) errors.push(`combination "${c.id}": validation "gpuMode" must be host, guest or null`);
      if (!['ok', 'parcial', 'falla'].includes(v.resultado)) errors.push(`combination "${c.id}": invalid validation result`);
      // Reproducible checks (docs/KNOWN-COMBINATIONS.md 1.1): optional for
      // now, but if present they must have a valid id and result.
      if (v.chequeos !== undefined) {
        if (!Array.isArray(v.chequeos)) errors.push(`combination "${c.id}": "chequeos" must be an array`);
        else {
          for (const ch of v.chequeos) {
            if (!isStr(ch.id)) errors.push(`combination "${c.id}": check without "id"`);
            if (!['ok', 'falla', 'omitido'].includes(ch.resultado)) errors.push(`combination "${c.id}": check "${ch.id}" with an invalid result`);
          }
        }
      }
    }
  }
  if (errors.length) throw new Error(`Base invalida: ${errors.join('; ')}`);
  return db;
}

// Compares "a.b.c" versions (numeric only).
function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

// Chooses among several candidate databases (the release's snapshot, the
// downloaded cache) the one with the highest serial. A tie -> the first (the snapshot).
function pickNewest(...dbs) {
  return dbs.filter(Boolean).reduce((best, d) => (best && best.serial >= d.serial ? best : d), null);
}

// Extra checks that only apply to a DOWNLOADED database (not to the snapshot that
// comes inside the release): that redroid-forge understands it and that it is not
// a rollback. Returns { ok, motivo }.
function checkUpdateAcceptable(candidate, current, forgeVersion) {
  try {
    validateDatabase(candidate);
  } catch (e) {
    return { ok: false, motivo: e.message };
  }
  if (compareVersions(candidate.minForgeVersion, forgeVersion) > 0) {
    return { ok: false, motivo: `the database requires redroid-forge >= ${candidate.minForgeVersion} (installed: ${forgeVersion})` };
  }
  if (current && candidate.serial <= current.serial) {
    return { ok: false, motivo: `serial ${candidate.serial} is not greater than the current one (${current.serial})` };
  }
  return { ok: true };
}

// ed25519 signature over the EXACT BYTES of the downloaded database.json (not
// over the re-serialized JSON). `publicKeysPem`: a list, so keys can be rotated.
function verifySignature(dataBuf, signatureBase64, publicKeysPem) {
  let sig;
  try {
    sig = Buffer.from(signatureBase64, 'base64');
  } catch {
    return false;
  }
  return publicKeysPem.some((pem) => {
    try {
      return crypto.verify(null, dataBuf, crypto.createPublicKey(pem), sig);
    } catch {
      return false;
    }
  });
}

// The GPU family of a PCI id ("1002:1638"), from the database's own list -> family or null.
function familyOfPci(db, pciId) {
  if (!pciId) return null;
  const id = String(pciId).toLowerCase();
  return (db.familias || []).find((f) => (f.pci || []).includes(id)) || null;
}

// A validation counts for this host when it is "ok", has the same GPU mode, and -- in host mode,
// where the GPU does the rendering -- the same GPU family. In guest mode Android renders in
// software, so the GPU family does not take part.
function validationApplies(v, { gpuMode, familia }) {
  if (v.resultado !== 'ok' || !v.gpuMode || v.gpuMode !== gpuMode) return false;
  if (gpuMode === 'guest') return true;
  return Boolean(familia) && v.hardware && v.hardware.familia === familia;
}
function failureApplies(v, { gpuMode, familia }) {
  if (v.resultado !== 'falla' || v.gpuMode !== gpuMode) return false;
  return gpuMode === 'guest' || (v.hardware && v.hardware.familia === familia);
}

// The pieces of a request or a combination: packages and modules, as "kind:id" -> version.
function piecesOf(x) {
  const out = new Map();
  if (x.gapps) out.set(`gapps:${x.gapps}`, true);
  if (x.magisk) out.set(`magisk:${x.magisk}`, true);
  for (const [id, ver] of Object.entries(x.modulos || {})) out.set(`mod:${id}`, ver);
  return out;
}
// Every piece of `a` is in `b`, with the same version.
function isSubset(a, b) {
  for (const [k, v] of a) if (!b.has(k) || b.get(k) !== v) return false;
  return true;
}
// Names of the pieces `b` has and `a` lacks ("gapps" once, even though it is both a package and a module).
function missingFrom(a, b) {
  const out = new Set();
  for (const k of b.keys()) if (!a.has(k)) out.add(k.startsWith('mod:') ? k.slice(4) : k.split(':')[0]);
  return [...out];
}

// What an "official" verdict rests on, for the UI: the combination, and what this instance lacks.
function coverage(db, combo, base, ctx, missing) {
  const fam = (db.familias || []).find((f) => f.id === ctx.familia);
  return {
    combinacion: combo.id,
    androidVersion: base.androidVersion,
    gpuMode: ctx.gpuMode,
    familia: ctx.gpuMode === 'host' ? ctx.familia : null,
    familiaNombre: ctx.gpuMode === 'host' && fam ? fam.nombre : null,
    gapps: combo.gapps || null,
    magisk: combo.magisk || null,
    modulos: Object.keys(combo.modulos || {}),
    exacta: missing.length === 0,
    faltan: missing,
  };
}

// Support verdict for an instance (docs/KNOWN-COMBINATIONS.md section 3). Pure.
// input: { baseDigest, gappsId, magiskId, modulos: {id: version} (only the modules the user chose),
//          gpuMode: 'host'|'guest', hostGpuPci: 'vvvv:dddd' }
// -> { nivel, combinacion, motivos, cobertura? }
function resolve(db, input) {
  const { baseDigest, gappsId = null, magiskId = null, modulos = {}, appModulos = {}, gpuMode = null, hostGpuPci = null } = input;
  const motivos = [];
  const base = db.bases.find((b) => b.digest === baseDigest);
  if (!base || base.estado === 'retirada') {
    motivos.push(base ? `the base image was withdrawn from the database (${base.id})` : 'base image not recognized (unknown digest or image without a RepoDigest)');
  }
  for (const [id, tipo] of [[gappsId, 'GApps'], [magiskId, 'Magisk']]) {
    if (id && !db.paquetes.some((p) => p.id === id)) motivos.push(`${tipo} package not recognized: ${id}`);
  }
  if (motivos.length) return { nivel: 'sin-soporte', combinacion: null, motivos };

  const fam = familyOfPci(db, hostGpuPci);
  const ctx = { gpuMode, familia: fam ? fam.id : null };
  const where = gpuMode === 'host'
    ? (fam ? `${fam.id}, host GPU mode` : `this GPU${hostGpuPci ? ` (${hostGpuPci})` : ''}, host GPU mode`)
    : `${gpuMode || 'unknown'} GPU mode`;
  if (gpuMode === 'host' && !fam) {
    motivos.push(`this host's GPU${hostGpuPci ? ` (PCI ${hostGpuPci})` : ''} is not in any GPU family of the database, so nothing is validated for it in host GPU mode`);
  }

  const want = piecesOf({ gapps: gappsId, magisk: magiskId, modulos });
  const sameBase = db.combinaciones.filter((c) => c.base === base.id);

  // #74: app-only modules (manifest soloApp) are not part of the combination signature above, but
  // to KEEP a validated verdict each one must still be validated as a piece on its own hardware --
  // some validated combination here must contain that exact module+version. Any that are not drop
  // a would-be validated verdict down to "comunidad", naming them.
  const appWant = piecesOf({ modulos: appModulos });
  const appUnvalidated = [...appWant]
    .filter(([k, v]) => !sameBase.some((c) => { const have = piecesOf(c); return have.get(k) === v && (c.validaciones || []).some((x) => validationApplies(x, ctx)); }))
    .map(([k]) => k.slice(4));
  const appGate = (good) => (appUnvalidated.length === 0 ? good
    : { nivel: 'comunidad', combinacion: good.combinacion, motivos: [`app module(s) without a validation of their own on ${where}: ${appUnvalidated.join(', ')}`] });

  // A failure recorded for exactly this combination, on this hardware, wins over any coverage.
  const failed = sameBase.find((c) => {
    const have = piecesOf(c);
    return have.size === want.size && isSubset(want, have) && (c.validaciones || []).some((v) => failureApplies(v, ctx));
  });
  if (failed) {
    return { nivel: 'comunidad', combinacion: failed.id, motivos: [`this exact combination is recorded as failing on ${where} (${failed.id})`] };
  }

  // Validated combinations that contain this one (equal, or with more modules), on this hardware:
  // the exact one first, then the smallest.
  const covering = sameBase
    .map((c) => ({ c, have: piecesOf(c) }))
    .filter(({ c, have }) => isSubset(want, have) && (c.validaciones || []).some((v) => validationApplies(v, ctx)))
    .sort((a, b) => a.have.size - b.have.size);
  if (covering.length > 0 && want.size > 0) {
    const { c, have } = covering.find(({ c: x }) => x.soporte === 'oficial') || covering[0];
    const missing = missingFrom(want, have);
    if (c.soporte !== 'oficial') {
      return { nivel: 'comunidad', combinacion: c.id, motivos: ['known combination without a complete validation'] };
    }
    if (base.estado === 'reemplazada') {
      return { nivel: 'comunidad', combinacion: c.id, motivos: ['there is a newer validated base image'] };
    }
    return appGate({ nivel: 'oficial', combinacion: c.id, motivos: [], cobertura: coverage(db, c, base, ctx, missing) });
  }

  // No validated combination contains it: is every piece validated somewhere on this hardware?
  if (want.size > 0) {
    const pieceOk = [...want].every(([k, v]) => sameBase.some((c) => {
      const have = piecesOf(c);
      return have.has(k) && have.get(k) === v && (c.validaciones || []).some((x) => validationApplies(x, ctx));
    }));
    if (pieceOk) {
      return appGate({
        nivel: 'piezas-validadas',
        combinacion: null,
        motivos: [`every piece has its own "ok" validation on ${where}, but no validated combination contains all of them`],
      });
    }
  }
  if (motivos.length === 0) motivos.push(`no validated combination on ${where} contains this one`);
  return { nivel: 'comunidad', combinacion: null, motivos };
}

// Validations a larger combination already covers (#55): same base, every piece of the smaller one
// in the larger one at the same version, and an "ok" validation of the larger one on the same GPU
// family and mode. A combination with known problems, or with a failing validation, is never
// flagged. -> [{ combinacion, validacion (index), cubiertaPor }]
function redundantValidations(db) {
  const out = [];
  for (const small of db.combinaciones) {
    if ((small.problemasConocidos || []).length > 0) continue;
    if ((small.validaciones || []).some((v) => v.resultado === 'falla')) continue;
    const want = piecesOf(small);
    (small.validaciones || []).forEach((v, idx) => {
      if (v.resultado !== 'ok' || !v.gpuMode) return;
      const ctx = { gpuMode: v.gpuMode, familia: v.hardware && v.hardware.familia };
      const big = db.combinaciones.find((c) => {
        if (c === small || c.base !== small.base || c.soporte !== 'oficial') return false;
        const have = piecesOf(c);
        return have.size > want.size && isSubset(want, have) && (c.validaciones || []).some((x) => validationApplies(x, ctx));
      });
      if (big) out.push({ combinacion: small.id, validacion: idx, cubiertaPor: big.id });
    });
  }
  return out;
}

module.exports = {
  SUPPORTED_SCHEMA, validateDatabase, compareVersions, pickNewest,
  checkUpdateAcceptable, verifySignature, resolve, familyOfPci, redundantValidations, GPU_MODES,
};
