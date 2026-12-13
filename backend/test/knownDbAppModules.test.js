'use strict';

// #74: a module that only installs an app (soloApp, passed in `appModulos`) is NOT part of a
// combination's signature -- adding it must not drop a validated verdict -- but it must still be
// validated as a piece on its own to KEEP that verdict.
const test = require('node:test');
const assert = require('node:assert/strict');
const knownDb = require('../src/lib/knownDb');

const DB = {
  bases: [{ id: 'b1', digest: 'sha256:aaa', androidVersion: 15, estado: 'activa' }],
  paquetes: [],
  familias: [],
  combinaciones: [
    // a validated combination with a SYSTEM module (part of the signature)
    { id: 'combo-sys', base: 'b1', modulos: { 'wifi-interno': 1 }, soporte: 'oficial', validaciones: [{ resultado: 'ok', gpuMode: 'guest' }] },
    // a combination that validates aurora-store (v2) as a piece
    { id: 'combo-aurora', base: 'b1', modulos: { 'aurora-store': 2 }, soporte: 'oficial', validaciones: [{ resultado: 'ok', gpuMode: 'guest' }] },
  ],
};
const BASE = { baseDigest: 'sha256:aaa', gpuMode: 'guest' };

test('adding an app-only module to a validated combo keeps the verdict (piece is validated)', () => {
  const r = knownDb.resolve(DB, { ...BASE, modulos: { 'wifi-interno': 1 }, appModulos: { 'aurora-store': 2 } });
  assert.equal(r.nivel, 'oficial');
  assert.equal(r.combinacion, 'combo-sys');
});

test('an app-only module WITHOUT its own validation drops the verdict and names it', () => {
  // aurora-store v99 is not validated by any combination
  const r = knownDb.resolve(DB, { ...BASE, modulos: { 'wifi-interno': 1 }, appModulos: { 'aurora-store': 99 } });
  assert.equal(r.nivel, 'comunidad');
  assert.match(r.motivos.join(' '), /aurora-store/);
});

test('the same app-only module in `modulos` (old behaviour) would NOT be covered -- shows the fix', () => {
  // wifi-interno + aurora-store together are not a validated combination -> not official
  const r = knownDb.resolve(DB, { ...BASE, modulos: { 'wifi-interno': 1, 'aurora-store': 2 } });
  assert.notEqual(r.nivel, 'oficial');
});

test('no app-only modules: unchanged behaviour', () => {
  const r = knownDb.resolve(DB, { ...BASE, modulos: { 'wifi-interno': 1 } });
  assert.equal(r.nivel, 'oficial');
  assert.equal(r.combinacion, 'combo-sys');
});
