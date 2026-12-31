'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ensureSoftwareCodecs, conflictingC2Instance, addCodecsToXml } = require('../src/lib/codec2Service');
const { encoderNameFor } = require('../src/lib/nvencService');

const EMPTY = 'Supported components:\n\n    NONE\n';
const FULL = 'Supported components:\n\n    name: c2.android.avc.encoder\n';

// A fake instance: `outputs` is what each successive dumpsys answers (an Error is thrown).
function fake(outputs) {
  const restarts = [];
  const exec = async (cmd, args) => {
    if (args.includes('setprop')) { restarts.push(args.slice(-2)); return { stdout: '' }; }
    const out = outputs.length > 1 ? outputs.shift() : outputs[0];
    if (out instanceof Error) throw out;
    return { stdout: out };
  };
  return { exec, restarts, delayMs: 0 };
}

test('software codecs: an empty store restarts media.swcodec and waits until it lists components', async () => {
  const f = fake([EMPTY, new Error("Can't find service"), EMPTY, FULL]);
  assert.equal(await ensureSoftwareCodecs('abc', f), true);
  assert.deepEqual(f.restarts, [['ctl.restart', 'media.swcodec']]);
});

test('software codecs: nothing is restarted when they are already listed (hwdec + nvenc both run this)', async () => {
  const f = fake([FULL]);
  assert.equal(await ensureSoftwareCodecs('abc', f), true);
  assert.deepEqual(f.restarts, []);
});

test('software codecs: never listed is a warning, not a failure', async () => {
  assert.equal(await ensureSoftwareCodecs('abc', fake([EMPTY])), false);
});

test('software codecs: a stopped container stops the wait', async () => {
  await assert.rejects(ensureSoftwareCodecs('abc', fake([new Error('container abc is not running')])));
});

const manifest = (name) => `<manifest><hal format="aidl"><fqname>${name}</fqname></hal></manifest>`;

test('VINTF: hwdec and nvenc on the same instance name is a conflict, on different ones is not', () => {
  const vaapi = manifest('IComponentStore/default');
  assert.equal(conflictingC2Instance([vaapi, manifest('IComponentStore/default')]), 'IComponentStore/default');
  assert.equal(conflictingC2Instance([vaapi, manifest('IComponentStore/default1')]), null);
  assert.equal(conflictingC2Instance([vaapi]), null);
});

test('nvenc: the encoder name follows the artifacts, and is added next to an existing one', () => {
  assert.equal(encoderNameFor(manifest('IComponentStore/default')), 'c2.hardware.encoder.h264');
  const encoderName = encoderNameFor(manifest('IComponentStore/default1'));
  assert.equal(encoderName, 'c2.nvenc.encoder.h264');
  const xml = addCodecsToXml('<Encoders>\n</Encoders>', [], null, { addDecoders: false, encoderName });
  assert.match(xml, /name="c2\.nvenc\.encoder\.h264" type="video\/avc"/);
  assert.equal(addCodecsToXml(xml, [], null, { addDecoders: false, encoderName }), xml);
});
