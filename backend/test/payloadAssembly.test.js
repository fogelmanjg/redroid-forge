// #70 (L2) payloadAssembly: it stages the big /system module payloads into a per-instance
// directory (for the unprivileged overlay) instead of `docker cp` into the container. These tests
// use pure fixtures -- no Docker, no redroid, no 300 MB of real gapps/arm data -- a fake module
// that just calls the injected `copy`, exactly as the real modules' own test seam does.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const payloadAssembly = require('../src/lib/payloadAssembly');

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('stageCopy mirrors a dir\'s contents into <payloadDir><destAbs>', async () => {
  const src = tmp('rf-src-');
  const payload = tmp('rf-pl-');
  fs.mkdirSync(path.join(src, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(src, 'libndk.so'), 'A');
  fs.writeFileSync(path.join(src, 'sub', 'b.so'), 'B');

  await payloadAssembly.stageCopy(payload)(src, '/system/lib64');

  // The CONTENTS of src land under payloadDir/system/lib64, not src itself (like docker cp src/.).
  assert.equal(fs.readFileSync(path.join(payload, 'system/lib64/libndk.so'), 'utf8'), 'A');
  assert.equal(fs.readFileSync(path.join(payload, 'system/lib64/sub/b.so'), 'utf8'), 'B');
  assert.ok(!fs.existsSync(path.join(payload, 'system/lib64', path.basename(src))));
});

test('assemble runs only payload modules, mirrors their copies, reports partitions', async () => {
  const payload = tmp('rf-pl-');
  const armSrc = tmp('rf-arm-');
  fs.writeFileSync(path.join(armSrc, 'libndk_translation.so'), 'x');

  const calls = [];
  const fakeModules = {
    // a payload producer: it only uses the injected copy, like arm-translation/gapps do
    'arm-translation': () => async (containerId, ctx, { copy }) => {
      calls.push(['arm', containerId, ctx.androidVersion]);
      await copy(armSrc, '/system/lib64');
    },
  };

  const res = await payloadAssembly.assemble(
    ['arm-translation', 'wifi-interno', 'hwenc'], // non-payload ids must be ignored
    payload,
    { androidVersion: 15 },
    { modules: fakeModules },
  );

  assert.deepEqual(res.modules, ['arm-translation']);
  assert.deepEqual(res.partitions, ['system']);
  assert.deepEqual(calls, [['arm', null, 15]]); // containerId null, ctx passed through
  assert.equal(fs.readFileSync(path.join(payload, 'system/lib64/libndk_translation.so'), 'utf8'), 'x');
});

test('assemble with no payload modules produces nothing', async () => {
  const payload = tmp('rf-pl-');
  const res = await payloadAssembly.assemble(['wifi-interno'], payload, {}, { modules: {} });
  assert.deepEqual(res.modules, []);
  assert.deepEqual(res.partitions, []);
});

test('hasPayload reflects whether any id is a payload module', () => {
  const modules = { gapps: () => () => {} };
  assert.equal(payloadAssembly.hasPayload(['gapps', 'wifi-interno'], { modules }), true);
  assert.equal(payloadAssembly.hasPayload(['wifi-interno'], { modules }), false);
  assert.equal(payloadAssembly.hasPayload([], { modules }), false);
  assert.equal(payloadAssembly.hasPayload(undefined, { modules }), false);
});

test('the real PAYLOAD_MODULES are exactly arm-translation and gapps (narrow by design)', () => {
  assert.deepEqual(Object.keys(payloadAssembly.PAYLOAD_MODULES).sort(), ['arm-translation', 'gapps']);
});
