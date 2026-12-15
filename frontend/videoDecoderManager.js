// #82: the H.264 decode state machine for the expanded viewer, pulled out of viewerExpanded.js so
// the error/fallback path is testable from node (backend/test/videoDecoderManager.test.js) with a
// fake VideoDecoder -- same DOM-free split as instanceFilter.js / instanceState.js. The only DOM the
// original decode path touched was drawing a frame to a canvas; that stays in the caller via the
// onFrame callback, so nothing here needs a browser.
//
// The bug this fixes: with hardware video decoding on in the browser, `isConfigSupported` answers
// `true` (even for prefer-software), so the viewer configures a hardware decoder -- but the real
// stream's profile/level is rejected ASYNCHRONOUSLY: WebCodecs calls the `error` callback with
// NotSupportedError and CLOSES the decoder. The old code only console.error'd that, so the decoder
// stayed "configured" while dead: every later frame threw "Decoder must be configured first" (one
// error per frame -> black screen + flooded console), and nothing ever fell back to software.
//
// So `isConfigSupported` is deliberately NOT used as a guard here -- it lies in exactly this case.
// The only truthful signal is the async error callback, and that is what drives the fallback:
//   1. an error marks the decoder dead (decode() is skipped until a fresh configure);
//   2. the first error while still on hardware rebuilds the decoder with
//      hardwareAcceleration:'prefer-software' and replays the last keyframe (scrcpy sends the
//      SPS/PPS config packet only at stream start and after a restart, so waiting for the next IDR
//      could mean waiting forever -- we keep the last self-contained keyframe AU and re-feed it);
//   3. software mode is sticky across later reconfigurations (e.g. a rotation restarts the stream);
//   4. errors are logged once, not per frame.
(function (root) {
  // Finds the first NAL unit of a given type in an Annex B byte stream (start codes 00 00 01 /
  // 00 00 00 01) and returns its payload (NAL header byte included). Used to read the real codec
  // string off the SPS instead of guessing one.
  function findNal(buf, nalType) {
    let i = 0;
    while (i < buf.length - 3) {
      if (buf[i] === 0 && buf[i + 1] === 0 && (buf[i + 2] === 1 || (buf[i + 2] === 0 && buf[i + 3] === 1))) {
        const start = i + (buf[i + 2] === 1 ? 3 : 4);
        let end = buf.length;
        for (let j = start; j < buf.length - 3; j++) {
          if (buf[j] === 0 && buf[j + 1] === 0 && (buf[j + 2] === 1 || (buf[j + 2] === 0 && buf[j + 3] === 1))) { end = j; break; }
        }
        if (start < buf.length && (buf[start] & 0x1f) === nalType) return buf.subarray(start, end);
        i = end;
      } else {
        i += 1;
      }
    }
    return null;
  }

  // avc1.PPCCLL (profile_idc, constraint flags, level_idc -- all hex), read straight off the real
  // SPS this device sent. Falls back to a common Baseline/4.1 string only if no SPS is found at all.
  function buildAvcCodecString(configPayload) {
    const sps = findNal(configPayload, 7);
    if (!sps || sps.length < 4) return 'avc1.42C029';
    const hex = (b) => b.toString(16).padStart(2, '0').toUpperCase();
    return `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`;
  }

  function concat(a, b) {
    if (!a) return b;
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  // deps (all injectable for tests):
  //   makeDecoder({ output, error }) -> a VideoDecoder-like object (configure/decode/close/state)
  //   makeChunk({ type, timestamp, data }) -> an EncodedVideoChunk-like object
  //   onFrame(frame)   -- draw it (caller owns the DOM); the manager closes the frame after
  //   hardwareAcceleration -- initial preference (default: let the browser decide)
  //   log/warn/error   -- default console
  function createVideoDecoderManager(deps = {}) {
    const makeDecoder = deps.makeDecoder || ((cb) => new root.VideoDecoder(cb));
    const makeChunk = deps.makeChunk || ((o) => new root.EncodedVideoChunk(o));
    const onFrame = deps.onFrame || (() => {});
    const warn = deps.warn || ((...a) => console.warn(...a));
    const errorLog = deps.error || ((...a) => console.error(...a));

    let decoder = null;
    let configured = false;
    let dead = false;            // decoder closed/errored -> skip decode() until a fresh configure
    let codec = null;
    let mode = deps.hardwareAcceleration || null; // null = omit (browser default)
    let fellBackToSoftware = false;
    let pendingConfig = null;    // SPS/PPS to prepend to the next frame
    let lastKeyFrameAU = null;   // last self-contained keyframe (config prepended) -- for replay
    let loggedError = false;

    function teardownDecoder() {
      if (decoder) { try { decoder.close(); } catch { /* already closed/errored */ } }
      decoder = null;
      configured = false;
    }

    function onDecoderError(e) {
      dead = true;
      if (!loggedError) { errorLog('ViewerExpanded video decode error:', e); loggedError = true; }
      // First error while still on hardware: rebuild in software and replay the last keyframe.
      if (!fellBackToSoftware) {
        fellBackToSoftware = true;
        mode = 'prefer-software';
        warn('ViewerExpanded: hardware video decode failed, falling back to software.');
        teardownDecoder();
        if (codec) {
          configure(codec);
          if (configured && lastKeyFrameAU) feed(true, 0, lastKeyFrameAU, /* alreadyAssembled */ true);
        }
      }
      // Already software (or no codec yet): leave it dead; no infinite rebuild, no per-frame spam.
    }

    function configure(forCodec) {
      codec = forCodec;
      decoder = makeDecoder({
        output: (frame) => { try { onFrame(frame); } finally { try { frame.close(); } catch { /* best effort */ } } },
        error: onDecoderError,
      });
      const config = { codec, avc: { format: 'annexb' }, optimizeForLatency: true };
      if (mode) config.hardwareAcceleration = mode;
      try {
        decoder.configure(config);
        configured = true;
        dead = false;
      } catch (e) {
        configured = false;
        if (!loggedError) { errorLog('ViewerExpanded: VideoDecoder.configure failed', e); loggedError = true; }
      }
    }

    // A config (SPS/PPS) packet. After the decoder already exists it means the stream restarted with
    // new parameters (a rotation restarts it at the swapped size) -- drop the old decoder and rebuild
    // from this config. Software mode, once entered, stays. The old keyframe is stale -> forget it.
    function handleConfigPacket(payload) {
      if (configured) { teardownDecoder(); lastKeyFrameAU = null; }
      pendingConfig = concat(pendingConfig, payload);
    }

    // A real frame. Prepend any buffered config so the decoder sees one self-contained Annex B
    // access unit, configure on the first one, and decode -- unless the decoder is dead.
    function feed(isKeyFrame, pts, payload, alreadyAssembled) {
      let data = payload;
      if (!alreadyAssembled && pendingConfig) { data = concat(pendingConfig, payload); pendingConfig = null; }
      if (isKeyFrame) lastKeyFrameAU = data; // keep the self-contained keyframe for a fallback replay
      if (!configured) configure(buildAvcCodecString(data));
      if (!configured || dead) return; // configure failed, or decoder closed by an error -> skip
      try {
        decoder.decode(makeChunk({ type: isKeyFrame ? 'key' : 'delta', timestamp: pts, data }));
      } catch (e) {
        // A decode() that throws synchronously ("Decoder must be configured first") means the
        // decoder is closed; mark it dead and let the error path (or next keyframe) recover.
        dead = true;
        if (!loggedError) { errorLog('ViewerExpanded: video decode() threw', e); loggedError = true; }
      }
    }

    function handlePacket(isKeyFrame, isConfig, pts, payload) {
      if (isConfig) { handleConfigPacket(payload); return; }
      feed(isKeyFrame, pts, payload, false);
    }

    function close() { teardownDecoder(); }

    return {
      handlePacket, close,
      // exposed for tests / introspection
      _state: () => ({ configured, dead, mode, fellBackToSoftware, codec, hasKeyFrame: !!lastKeyFrameAU }),
    };
  }

  const api = { createVideoDecoderManager, findNal, buildAvcCodecString };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.VideoDecoderManager = api;
}(typeof window !== 'undefined' ? window : globalThis));
