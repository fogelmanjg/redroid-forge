'use strict';

// Per-instance scrcpy profile for the 📲 local launcher (#34).
//
// What the 📲 link asks the local launcher to open scrcpy with, for this instance: size, codec,
// bitrate, fps and audio. Every field is optional (null = scrcpy's own default, as before), and
// `mode` says whether the 📲 opens right away ("direct") or shows the profile first to adjust it for
// that one time ("adjust").
//
// The same limits are enforced again by the launcher itself (launcher/linux/scrcpy-redroid-launcher):
// the link is something any web page could fire, so the launcher never trusts it either.

const CODECS = ['h264', 'h265', 'av1'];
const MODES = ['direct', 'adjust'];
const LIMITS = {
  maxSize: [100, 16384], // pixels, the longer side
  bitRateKbps: [100, 200000],
  maxFps: [1, 240],
};

const EMPTY = Object.freeze({ mode: 'direct', maxSize: null, videoCodec: null, bitRateKbps: null, maxFps: null, audio: true });

function badRequest(message) {
  const e = new Error(message);
  e.httpStatus = 400;
  return e;
}

function intOrNull(v, name) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  const [min, max] = LIMITS[name];
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${name} must be an integer from ${min} to ${max}, or empty`);
  return n;
}

// -> a clean profile, or throws (httpStatus 400). Unknown fields are dropped.
function normalize(input) {
  const p = input && typeof input === 'object' ? input : {};
  const mode = p.mode === undefined || p.mode === null ? 'direct' : p.mode;
  if (!MODES.includes(mode)) throw badRequest(`mode must be one of ${MODES.join(', ')}`);
  const videoCodec = p.videoCodec === undefined || p.videoCodec === null || p.videoCodec === '' ? null : p.videoCodec;
  if (videoCodec !== null && !CODECS.includes(videoCodec)) throw badRequest(`videoCodec must be one of ${CODECS.join(', ')}, or empty`);
  if (p.audio !== undefined && typeof p.audio !== 'boolean') throw badRequest('audio must be true or false');
  return {
    mode,
    maxSize: intOrNull(p.maxSize, 'maxSize'),
    videoCodec,
    bitRateKbps: intOrNull(p.bitRateKbps, 'bitRateKbps'),
    maxFps: intOrNull(p.maxFps, 'maxFps'),
    audio: p.audio !== false,
  };
}

// The stored profile of an instance, or the empty one.
function of(instance) {
  try { return instance && instance.scrcpyProfile ? normalize(instance.scrcpyProfile) : { ...EMPTY }; } catch { return { ...EMPTY }; }
}

module.exports = { normalize, of, EMPTY, CODECS, MODES, LIMITS };
