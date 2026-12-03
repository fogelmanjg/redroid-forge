// #34: per-instance scrcpy profile.
const test = require('node:test');
const assert = require('node:assert/strict');
const sp = require('../src/lib/scrcpyProfile');

test('empty input -> the default profile (direct, scrcpy defaults, audio on)', () => {
  assert.deepEqual(sp.normalize({}), { mode: 'direct', maxSize: null, videoCodec: null, bitRateKbps: null, maxFps: null, audio: true });
  assert.deepEqual(sp.normalize(null), sp.normalize({}));
});

test('valid values are kept; empty strings mean "default"; unknown fields are dropped', () => {
  const p = sp.normalize({ mode: 'adjust', maxSize: 1600, videoCodec: 'h265', bitRateKbps: 4000, maxFps: 30, audio: false, extra: '--x' });
  assert.deepEqual(p, { mode: 'adjust', maxSize: 1600, videoCodec: 'h265', bitRateKbps: 4000, maxFps: 30, audio: false });
  assert.equal(sp.normalize({ maxSize: '', videoCodec: '' }).maxSize, null);
});

test('out-of-range or wrong-type values are refused with 400', () => {
  for (const bad of [
    { mode: 'auto' }, { videoCodec: 'vp9' }, { maxSize: 50 }, { maxSize: 1.5 }, { bitRateKbps: 999999999 },
    { maxFps: 0 }, { maxFps: '30; rm -rf' }, { audio: 'no' },
  ]) {
    assert.throws(() => sp.normalize(bad), (e) => e.httpStatus === 400, JSON.stringify(bad));
  }
});

test('of(): an instance without a profile, or with a broken one, gets the default', () => {
  assert.equal(sp.of({}).mode, 'direct');
  assert.equal(sp.of({ scrcpyProfile: { maxFps: 9999 } }).maxFps, null);
  assert.equal(sp.of({ scrcpyProfile: { maxFps: 60 } }).maxFps, 60);
});
