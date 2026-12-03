// #55: a module can declare other modules it needs on the same instance; such an instance is refused,
// so that combination never exists.
const test = require('node:test');
const assert = require('node:assert/strict');
const manifests = require('../src/lib/moduleManifests');
const acceptance = require('../src/lib/moduleAcceptance');
const moduleGate = require('../src/lib/moduleGate');

const img = { id: 'img', androidVersion: 15, gpuMode: 'host', hwEncCapable: true };
const manifest = (id, extra = {}) => ({
  id, nombre: id, version: 1, compatibleCon: { androidVersion: [15], gpuMode: ['host', 'guest'], ...extra },
});

// (hwdec needing hwenc is only a fixture here: no real module declares a dependency yet.)
test('moduleGate.check: a module whose required module is missing is refused; with it, it goes through', async (t) => {
  const all = {
    'hwdec': manifest('hwdec', { requiereModulos: ['hwenc'] }),
    hwenc: manifest('hwenc'),
  };
  t.mock.method(manifests, 'get', (id) => all[id]);
  t.mock.method(manifests, 'incompatibilityReason', () => null);
  t.mock.method(acceptance, 'isAccepted', () => true);
  const without = await moduleGate.check(img, ['hwdec']);
  assert.equal(without.ok, false);
  assert.equal(without.httpStatus, 409);
  assert.match(without.error, /needs "hwenc"/);
  assert.deepEqual(await moduleGate.check(img, ['hwdec', 'hwenc']), { ok: true });
});

test('validateManifest: requiereModulos must be a list of module ids', () => {
  const base = {
    id: 'x', nombre: 'x', descripcion: 'x', version: 1, esTerceroNoLibre: false, queToca: ['x'],
    compatibleCon: { androidVersion: [15], gpuMode: ['host'] },
  };
  assert.doesNotThrow(() => manifests.validateManifest({ ...base, compatibleCon: { ...base.compatibleCon, requiereModulos: ['hwenc'] } }, 't'));
  assert.throws(() => manifests.validateManifest({ ...base, compatibleCon: { ...base.compatibleCon, requiereModulos: 'hwenc' } }, 't'), /requiereModulos/);
});
