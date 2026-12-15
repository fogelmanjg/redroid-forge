'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { createVideoDecoderManager, buildAvcCodecString } = require('../../frontend/videoDecoderManager');

// #82: with hardware decoding on, isConfigSupported lies (says yes), the hardware decoder then
// rejects the real stream asynchronously via the error callback and closes itself. The old code
// only logged it, so every later frame threw and the viewer was black. These tests drive the
// state machine with a fake VideoDecoder: configure succeeds, the HARDWARE decoder fails on its
// first decode (as WebCodecs does), and the manager must fall back to software and replay.

const SC = [0, 0, 0, 1]; // Annex B start code
const CONFIG = new Uint8Array([...SC, 0x67, 0x42, 0xC0, 0x29, 0xAA]); // SPS (type 7), profile 42 C0 level 29
const KEY = new Uint8Array([...SC, 0x65, 0x11, 0x22]);                 // IDR (type 5)
const DELTA = new Uint8Array([...SC, 0x41, 0x33]);                     // non-IDR (type 1)

// A fake decoder. A hardware config (hardwareAcceleration !== 'prefer-software') rejects on its
// first decode, calling the error callback and closing itself -- exactly the real failure. With
// alwaysFail, every decoder rejects (even the software fallback) to exercise the "nothing works"
// path.
function makeFakeDecoders({ alwaysFail = false } = {}) {
  const created = [];
  function makeDecoder({ output, error }) {
    const d = {
      output, error, decodes: [], closed: false, config: null, hw: null,
      configure(cfg) { d.config = cfg; d.hw = cfg.hardwareAcceleration || null; },
      decode(chunk) {
        if (d.closed) { const e = new Error('Decoder must be configured first'); throw e; }
        d.decodes.push(chunk);
        const shouldFail = alwaysFail || d.hw !== 'prefer-software';
        if (shouldFail && !d.rejected) {
          d.rejected = true;
          d.closed = true; // WebCodecs closes the decoder on error
          const e = new Error('The given encoding is not supported.');
          e.name = 'NotSupportedError';
          d.error(e);
        } else if (!shouldFail) {
          output({ displayWidth: 600, displayHeight: 1000, close() {} });
        }
      },
      close() { d.closed = true; },
    };
    created.push(d);
    return d;
  }
  return { created, makeDecoder };
}

function managerWith(extra = {}) {
  const { created, makeDecoder } = makeFakeDecoders();
  const errors = [];
  const warns = [];
  const frames = [];
  const mgr = createVideoDecoderManager({
    makeDecoder,
    makeChunk: (o) => o,
    onFrame: (f) => frames.push(f),
    error: (...a) => errors.push(a),
    warn: (...a) => warns.push(a),
    ...extra,
  });
  return { mgr, created, errors, warns, frames };
}

test('buildAvcCodecString reads the real profile/level off the SPS', () => {
  assert.strictEqual(buildAvcCodecString(CONFIG), 'avc1.42C029');
  assert.strictEqual(buildAvcCodecString(new Uint8Array([1, 2])), 'avc1.42C029'); // no SPS -> fallback
});

test('happy path (software decoder): configures from the SPS and decodes', () => {
  const { mgr, created } = managerWith({ hardwareAcceleration: 'prefer-software' });
  created.splice(0); // nothing yet
  mgr.handlePacket(false, true, 0, CONFIG); // config packet
  mgr.handlePacket(true, false, 100, KEY);  // keyframe
  assert.strictEqual(created.length, 1);
  assert.strictEqual(created[0].config.codec, 'avc1.42C029');
  assert.strictEqual(created[0].config.avc.format, 'annexb');
  assert.strictEqual(created[0].decodes.length, 1);
  assert.strictEqual(created[0].decodes[0].type, 'key');
});

test('hardware decode error -> falls back to software and replays the last keyframe', () => {
  const { mgr, created, warns } = managerWith(); // no preference -> hardware first
  mgr.handlePacket(false, true, 0, CONFIG);
  mgr.handlePacket(true, false, 100, KEY); // configures hardware, decode triggers the async error

  assert.strictEqual(created.length, 2, 'a second (software) decoder was created');
  const hw = created[0];
  const sw = created[1];
  assert.strictEqual(hw.hw, null, 'first decoder was the browser-default (hardware) one');
  assert.strictEqual(sw.hw, 'prefer-software', 'fallback decoder prefers software');
  assert.strictEqual(hw.closed, true, 'the failed hardware decoder was torn down');
  assert.strictEqual(sw.decodes.length, 1, 'the keyframe was replayed into the software decoder');
  assert.strictEqual(sw.decodes[0].type, 'key');
  assert.ok(warns.some((w) => /software/.test(w.join(' '))));
  assert.strictEqual(mgr._state().fellBackToSoftware, true);
  assert.strictEqual(mgr._state().dead, false, 'alive again on the software decoder');
});

test('nothing works (software fallback also fails): logged once, stays dead, no per-frame spam', () => {
  const { makeDecoder } = makeFakeDecoders({ alwaysFail: true });
  const errors = [];
  const mgr = createVideoDecoderManager({
    makeDecoder, makeChunk: (o) => o, onFrame: () => {},
    error: (...a) => errors.push(a), warn: () => {},
  });
  mgr.handlePacket(false, true, 0, CONFIG);
  mgr.handlePacket(true, false, 1, KEY); // hardware fails -> software fallback also fails
  const afterFirst = errors.length;
  mgr.handlePacket(false, false, 2, DELTA);
  mgr.handlePacket(false, false, 3, DELTA);
  assert.strictEqual(afterFirst, 1, 'the decode error was logged exactly once');
  assert.strictEqual(errors.length, afterFirst, 'no new error per subsequent frame');
  assert.strictEqual(mgr._state().dead, true, 'stays dead once software also fails');
  assert.strictEqual(mgr._state().fellBackToSoftware, true, 'no infinite rebuild loop');
});

test('config packet after configured (rotation) tears down and keeps software mode', () => {
  const { mgr, created } = managerWith();
  mgr.handlePacket(false, true, 0, CONFIG);
  mgr.handlePacket(true, false, 1, KEY); // hardware fails -> software (created[1])
  assert.strictEqual(mgr._state().fellBackToSoftware, true);

  // A fresh config packet (stream restarted at a new size).
  mgr.handlePacket(false, true, 2, CONFIG);
  assert.strictEqual(created[1].closed, true, 'the software decoder was torn down on reconfigure');
  mgr.handlePacket(true, false, 3, KEY);
  const latest = created[created.length - 1];
  assert.strictEqual(latest.hw, 'prefer-software', 'software mode stays sticky across reconfigures');
  assert.strictEqual(mgr._state().configured, true);
});

test('close() tears the decoder down', () => {
  const { mgr, created } = managerWith({ hardwareAcceleration: 'prefer-software' });
  mgr.handlePacket(false, true, 0, CONFIG);
  mgr.handlePacket(true, false, 1, KEY);
  mgr.close();
  assert.strictEqual(created[created.length - 1].closed, true);
});
