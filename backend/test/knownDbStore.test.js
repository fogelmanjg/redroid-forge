const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const knownDb = require('../src/lib/knownDb');
const knownDbStore = require('../src/lib/knownDbStore');
const snapshot = require('../db/snapshot.json');

const clone = (o) => JSON.parse(JSON.stringify(o));

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'knowndb-'));
}
function setup({ cache } = {}) {
  const dir = tmpDir();
  const snapshotPath = path.join(dir, 'snapshot.json');
  const cachePath = path.join(dir, 'db', 'database.json');
  fs.writeFileSync(snapshotPath, JSON.stringify(snapshot));
  if (cache !== undefined) {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, typeof cache === 'string' ? cache : JSON.stringify(cache));
  }
  return { snapshotPath, cachePath };
}

test('no cache: uses the snapshot', () => {
  const r = knownDbStore.loadCurrent(setup());
  assert.strictEqual(r.source, 'snapshot');
  assert.strictEqual(r.db.serial, snapshot.serial);
  assert.deepStrictEqual(r.warnings, []);
});

test('cache with a higher serial: the updated one wins', () => {
  const nueva = { ...clone(snapshot), serial: snapshot.serial + 1, minForgeVersion: '0.1.0' };
  const r = knownDbStore.loadCurrent(setup({ cache: nueva }));
  assert.strictEqual(r.source, 'actualizada');
  assert.strictEqual(r.db.serial, snapshot.serial + 1);
});

test('cache older than the snapshot (new release): the snapshot wins, with a warning', () => {
  const vieja = { ...clone(snapshot), serial: snapshot.serial - 1 };
  const r = knownDbStore.loadCurrent(setup({ cache: vieja }));
  assert.strictEqual(r.source, 'snapshot');
});

test('corrupt or invalid cache: it is ignored with a warning, it does not bring anything down', () => {
  for (const cache of ['{not json', { ...clone(snapshot), bases: 'x' }]) {
    const r = knownDbStore.loadCurrent(setup({ cache }));
    assert.strictEqual(r.source, 'snapshot');
    assert.match(r.warnings[0], /the downloaded database is ignored/);
  }
});

test('cache that requires a newer forge: it is ignored with a warning', () => {
  const exigente = { ...clone(snapshot), serial: snapshot.serial + 1, minForgeVersion: '99.0.0' };
  const r = knownDbStore.loadCurrent(setup({ cache: exigente }));
  assert.strictEqual(r.source, 'snapshot');
  assert.match(r.warnings[0], /requires redroid-forge/);
});

test('broken snapshot: the error propagates (it is a broken release)', () => {
  const dir = tmpDir();
  const snapshotPath = path.join(dir, 's.json');
  fs.writeFileSync(snapshotPath, '{}');
  assert.throws(() => knownDbStore.loadCurrent({ snapshotPath, cachePath: path.join(dir, 'x.json') }), /Invalid database/);
});

test('summarize: counts bases, packages, combinations and official ones', () => {
  const s = knownDbStore.summarize(knownDbStore.loadCurrent(setup()));
  assert.deepStrictEqual(s.counts, {
    bases: snapshot.bases.length,
    paquetes: snapshot.paquetes.length,
    combinaciones: snapshot.combinaciones.length,
    oficiales: snapshot.combinaciones.filter((c) => c.soporte === 'oficial').length,
  });
});

test('validate: malformed checks are rejected', () => {
  const db = clone(snapshot);
  db.combinaciones.find((c) => c.id === 'redroid15-hwenc').validaciones[0].chequeos = [{ id: 'x', resultado: 'maybe' }, { resultado: 'ok' }];
  assert.throws(() => knownDb.validateDatabase(db), (e) => /invalid result/.test(e.message) && /without "id"/.test(e.message));
});

// #55: verdicts come from the GPU family (from the host's PCI id) and GPU mode, and a subset of a
// validated combination is validated too.
const RENOIR = '1002:1638'; // Ryzen 7 5700G (Cezanne): family "renoir"
const POLARIS = '1002:67df'; // RX 480: family "polaris10"
const TGL = '8086:9a49'; // Iris Xe: family "tgl"
const comboOf = (id) => snapshot.combinaciones.find((c) => c.id === id);
const inputOf = (c, extra = {}) => ({ baseDigest: snapshot.bases[0].digest, gappsId: c.gapps, modulos: { ...c.modulos }, ...extra });

test('real snapshot: hwenc 4 is "oficial" in host mode on polaris10 and tgl, not on renoir, nor in guest mode', () => {
  const input = inputOf(comboOf('redroid15-hwenc'), { gpuMode: 'host' });
  for (const pci of [POLARIS, TGL]) assert.strictEqual(knownDb.resolve(snapshot, { ...input, hostGpuPci: pci }).nivel, 'oficial', pci);
  assert.strictEqual(knownDb.resolve(snapshot, { ...input, hostGpuPci: RENOIR }).nivel, 'comunidad');
  assert.strictEqual(knownDb.resolve(snapshot, { ...input, gpuMode: 'guest', hostGpuPci: POLARIS }).nivel, 'comunidad');
});

test('real snapshot: a GPU in no family gets nothing official in host mode, and says why', () => {
  const r = knownDb.resolve(snapshot, { ...inputOf(comboOf('redroid15-hwenc'), { gpuMode: 'host' }), hostGpuPci: '10de:1c82' });
  assert.strictEqual(r.nivel, 'comunidad');
  assert.match(r.motivos.join(' '), /not in any GPU family/);
});

test('real snapshot: the production combinations, and their subsets, are "oficial" on renoir in host mode', () => {
  // antimater: every module this host supports (serial 15)
  const full = comboOf('redroid15-gapps-hwenc-hwdec-armtranslation-aurorastore-wifiinterno');
  const exact = knownDb.resolve(snapshot, { ...inputOf(full), gpuMode: 'host', hostGpuPci: RENOIR });
  assert.strictEqual(exact.nivel, 'oficial');
  assert.strictEqual(exact.cobertura.exacta, true);
  assert.strictEqual(exact.cobertura.familia, 'renoir');
  // cifi (no hwdec, no wifi-interno): its own entry was pruned as covered by the full one
  assert.strictEqual(comboOf('redroid15-gapps-hwenc-armtranslation-aurorastore'), undefined);
  const cifi = { gapps: full.gapps, modulos: { ...full.modulos } };
  delete cifi.modulos.hwdec;
  delete cifi.modulos['wifi-interno'];
  const cifiR = knownDb.resolve(snapshot, { ...inputOf(cifi), gpuMode: 'host', hostGpuPci: RENOIR });
  assert.strictEqual(cifiR.nivel, 'oficial');
  assert.deepStrictEqual(cifiR.cobertura.faltan.sort(), ['hwdec', 'wifi-interno']);
  // pvz2 without arm-translation: a subset of retrato-foto's combination
  const pvz = comboOf('redroid15-gapps-hwenc-armtranslation-wifiinterno');
  const mods = { ...pvz.modulos };
  delete mods['arm-translation'];
  const sub = knownDb.resolve(snapshot, { ...inputOf(pvz), modulos: mods, gpuMode: 'host', hostGpuPci: RENOIR });
  assert.strictEqual(sub.nivel, 'oficial');
  assert.deepStrictEqual(sub.cobertura.faltan, ['arm-translation']);
  // hwenc 10 alone: covered (its own entry was pruned as redundant)
  const hw = knownDb.resolve(snapshot, { baseDigest: snapshot.bases[0].digest, modulos: { hwenc: cifi.modulos.hwenc }, gpuMode: 'host', hostGpuPci: RENOIR });
  assert.strictEqual(hw.nivel, 'oficial');
  assert.strictEqual(hw.cobertura.faltan.filter((m) => m === 'gapps').length, 1); // package + module, named once
});

test('real snapshot: GApps 2 is "oficial" on polaris10 in both modes; in guest mode the GPU family does not matter; an unknown package has no support', () => {
  const combo = comboOf('redroid15-gapps');
  const input = inputOf(combo);
  assert.strictEqual(knownDb.resolve(snapshot, { ...input, gpuMode: 'host', hostGpuPci: POLARIS }).nivel, 'oficial');
  assert.strictEqual(knownDb.resolve(snapshot, { ...input, gpuMode: 'host', hostGpuPci: TGL }).nivel, 'comunidad');
  assert.strictEqual(knownDb.resolve(snapshot, { ...input, gpuMode: 'guest', hostGpuPci: TGL }).nivel, 'oficial');
  assert.strictEqual(knownDb.resolve(snapshot, { ...input, gappsId: 'mi-paquete', gpuMode: 'host', hostGpuPci: POLARIS }).nivel, 'sin-soporte');
  // the package's sha256 is the digest of its files (the same rule the validator enforces)
  const pkg = snapshot.paquetes.find((p) => p.id === combo.gapps);
  assert.strictEqual(require('../src/lib/fileBundle').bundleDigest(pkg.archivos), pkg.sha256);
});

test('real snapshot: every ok validation carries reproducible checks', () => {
  for (const c of snapshot.combinaciones) {
    for (const v of c.validaciones.filter((x) => x.resultado === 'ok')) {
      assert.ok(Array.isArray(v.chequeos) && v.chequeos.length > 0, `${c.id}/${v.hardware.vendor} without checks`);
    }
  }
});

// The GitHub query is injected (never the network in tests). 1.0.0-beta.4: the Doctor checks for a
// newer database when it runs, and flags it so the tab can show an Update button.
test('doctor.checkKnownDb: ok on the real snapshot when no newer database is published', async () => {
  const r = await require('../src/lib/doctor').checkKnownDb({ runCheck: async () => ({ ok: true, disponible: false }) });
  assert.strictEqual(r.status, 'ok');
  assert.match(r.detail, /serial/);
  assert.strictEqual(r.updateAvailable, undefined);
});

test('doctor.checkKnownDb: a newer published database -> warn, updateAvailable + remoteSerial', async () => {
  const r = await require('../src/lib/doctor').checkKnownDb({ runCheck: async () => ({ ok: true, disponible: true, serialRemoto: 999 }) });
  assert.strictEqual(r.status, 'warn');
  assert.strictEqual(r.updateAvailable, true);
  assert.strictEqual(r.remoteSerial, 999);
  assert.match(r.detail, /serial 999/);
});

// The route tests run WITHOUT trusted keys (an empty file) so that none of them
// touches the network, even though the real build ships the maintainer's key.
const NO_KEYS = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nokeys-')), 'keys.json');
fs.writeFileSync(NO_KEYS, JSON.stringify({ keys: [] }));
process.env.REDROID_FORGE_DB_TRUSTED_KEYS_FILE = NO_KEYS;

// Same reasoning, for the SAME real-host-state problem: a dev machine that has actually run
// this app for real (not just its tests) has its own data/db/database.json, updated in place by
// knownDbUpdate.js whenever a newer serial gets fetched -- a real file, not a fixture, that would
// otherwise silently outrank the committed db/snapshot.json these route tests assert exact
// numbers against. Pointed at a path that is never written, so loadCurrent() always falls back
// to the snapshot alone here, same as a brand new install with no cache yet.
process.env.REDROID_FORGE_DB_CACHE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nodbcache-')), 'database.json');

// `user`: what auth.attachUser would have set. POST /check and /update are admin only since
// 1.0.0-beta.4, so the existing tests run as an admin; a test below covers the 403.
async function withServer(fn, { user = { id: 'admin', role: 'admin' } } = {}) {
  const app = express();
  app.use((req, res, next) => { req.user = user; next(); });
  app.use('/api/db', require('../src/routes/db'));
  const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { server.close(); }
}

test('GET /api/db: summary', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/api/db`);
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.strictEqual(j.serial, snapshot.serial);
    assert.strictEqual(j.source, 'snapshot');
    assert.strictEqual(j.counts.combinaciones, snapshot.combinaciones.length);
  });
});

test('GET /api/db/combinaciones: list with the resolved base', async () => {
  await withServer(async (base) => {
    const j = await (await fetch(`${base}/api/db/combinaciones`)).json();
    const hwenc = j.combinaciones.find((c) => c.id === 'redroid15-hwenc');
    assert.ok(hwenc, 'redroid15-hwenc is listed');
    assert.strictEqual(hwenc.baseInfo.id, 'redroid-15-2025-06-27');
    assert.strictEqual(hwenc.validaciones.length, 2);
    assert.ok(j.combinaciones.some((c) => c.id === 'redroid15-gapps'), 'redroid15-gapps is listed');
  });
});

test('POST /api/db/update without trusted keys: 412 and a clear message', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/api/db/update`, { method: 'POST' });
    assert.strictEqual(r.status, 412);
    const j = await r.json();
    assert.strictEqual(j.code, 'sin-claves');
  });
});

test('POST /api/db/check without keys: 502 and it makes no connection', async () => {
  await withServer(async (base) => {
    const r = await fetch(`${base}/api/db/check`, { method: 'POST' });
    assert.strictEqual(r.status, 502);
    assert.match((await r.json()).motivo, /no trusted keys/);
  });
});

test('GET /api/db includes the update state', async () => {
  await withServer(async (base) => {
    const j = await (await fetch(`${base}/api/db`)).json();
    assert.strictEqual(j.actualizacion.clavesDeConfianza, 0);
    assert.strictEqual(j.actualizacion.chequeoAutomatico, true);
    assert.match(j.actualizacion.urlBase, /redroid-forge-db/);
  });
});

test('POST /api/db/update and /check: admin only (403 for a non-admin user)', async () => {
  await withServer(async (base) => {
    for (const path of ['/api/db/update', '/api/db/check']) {
      const r = await fetch(`${base}${path}`, { method: 'POST' });
      assert.strictEqual(r.status, 403, path);
    }
  }, { user: { id: 'u1', role: 'operator' } });
});
