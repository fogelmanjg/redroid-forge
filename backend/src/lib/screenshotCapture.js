'use strict';

// Live preview capture loop (15/11/2026) -- replaces the scrcpy video pipeline for the live preview
// specifically, after finding the shared hwenc daemon's VA-API encode path fails intermittently
// under host-wide concurrent load (confirmed live: the exact same max_size that worked 3 times
// in a row failed 3 times in a row minutes later, with other instances' own encode activity
// interleaved in the daemon's log throughout) -- a crash that kills the WHOLE scrcpy-server
// process, not just degrades that one connection. `adb exec-out screencap` never touches
// MediaCodec/VA-API at all, so it cannot hit that bug by construction. Also simply cheaper end to
// end, which matters since the live preview was explicitly scoped to not need smoothness: no
// scrcpy-server process running on the device, no adb forward, no WebCodecs decoder in the
// browser -- just one PNG every couple of seconds. The real scrcpy pipeline (viewerSession.js)
// is untouched and still what Hito 4 (expanded viewer/pantalla completa) will use -- this file is only
// ever reached from the live preview's own default path.

const { spawn } = require('child_process');
const sharp = require('sharp');
const { ensureConnected } = require('./scrcpy/forward');

// `exec-out`, not `adb shell` -- `adb shell` multiplexes stdout through a text-oriented protocol
// that mangles arbitrary binary bytes (CRLF translation, among other things); `exec-out` is ADB's
// own binary-safe raw-passthrough mode, built for exactly this (PNG/image data).
//
// `ensureConnected` first (reused from scrcpy/forward.js, not duplicated -- same project
// convention as dockerRuntime.writeFile mirroring readFile) -- `adb -s host:port` does NOT
// auto-dial an address it has never seen; it only matches an EXACT serial already in its device
// list. Found the hard way updating prod to this feature (15/11/2026): prod's instance had only
// ever been `adb connect`-ed as `localhost:<port>` (scripts/connect.sh's own default host
// string), so `-s 127.0.0.1:<port>` failed with "device not found" even though the exact same
// TCP endpoint was already reachable under that other alias -- adb treats "localhost" and
// "127.0.0.1" as two different devices, string-for-string, no IP normalization. Desa only ever
// worked by accident: some earlier manual testing this session happened to `adb connect` it
// under "127.0.0.1" first. Idempotent against an already-connected target (adb's own behavior,
// confirmed in forward.js's own comment), so calling it every tick is cheap and self-healing
// (e.g. the device transiently drops off the adb server's list) rather than a one-time setup
// step that can't recover from that.
// #81: a healthy screencap returns in well under a second. A WEDGED instance (Android hung, a
// system_server binder thread stuck) can leave `adb exec-out screencap` blocked with no 'close'
// event -- forever. Without a timeout this Promise never settles and the adb client lingers (seen
// live: one hung 3+ hours from the host). With one open viewer per WebSocket (captureHub), each
// hung child is one more leak, and the still-running client keeps a doomed binder transaction
// alive. So every screencap gets a hard timeout that SIGKILLs the client and rejects, letting the
// loop recover instead of stalling. Cleaning the DEVICE-side stuck process is the watchdog's job
// (same issue); this just stops the host side from piling up. Split out so the spawn/timeout/kill
// logic is unit-testable with a fake spawn, without a real adb or device.
const SCREENCAP_TIMEOUT_MS = 15000;

function runScreencap(spawnFn, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawnFn('adb', args);
    const chunks = [];
    let stderr = '';
    let settled = false;
    const finish = (fn, arg) => { if (settled) return; settled = true; clearTimeout(timer); fn(arg); };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(reject, new Error(`screencap timed out after ${timeoutMs}ms -- instance unresponsive; adb client killed`));
    }, timeoutMs);
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => { stderr += c.toString('utf-8'); });
    child.on('error', (e) => finish(reject, e));
    child.on('close', (code) => {
      if (code !== 0) { finish(reject, new Error(`screencap exited ${code}: ${stderr.trim()}`)); return; }
      const png = Buffer.concat(chunks);
      if (png.length === 0) { finish(reject, new Error('screencap produced no data')); return; }
      finish(resolve, png);
    });
  });
}

async function captureScreenshot(host, adbPort, { timeoutMs = SCREENCAP_TIMEOUT_MS } = {}) {
  await ensureConnected(host, adbPort);
  return runScreencap(spawn, ['-s', `${host}:${adbPort}`, 'exec-out', 'screencap', '-p'], timeoutMs);
}

// `screencap` itself has no scale-down option -- it always returns the device's full native
// resolution (confirmed live, 15/11/2026: ~238KB per frame on a 720x1280 instance, more bandwidth
// than the scrcpy video pipeline this replaced). So decided explicitly (15/11/2026, "achicar...
// alta perdida, para que ocupe el menor ancho de banda posible"): shrink it ourselves after
// capture, down to the shorter side at a target size, and re-encode as heavily-lossy JPEG rather
// than keep the lossless PNG. `fit: 'outside'` with a square target box is sharp's way of pinning
// the SHORTER output side to that number regardless of portrait vs landscape (it scales to the
// smallest size that still covers an NxN box, preserving aspect -- for a 720x1280 input and N=80
// that is width=80, height~142, never the other way around).
//
// The target size is a PER-CONNECTION parameter now, not a fixed constant -- the "visores" grid
// view (frontend) wants a configurable, live-adjustable preview size (15/11/2026: "podemos eso
// pasarlo como parametro y dejarlos agrandar un poco... y la proxima actualizacion viene el
// tamaño nuevo"), and stretching a still-80px image with CSS just looks blurry past its native
// size -- the fix is to actually capture bigger, not to fake it client-side. Clamped here
// (not just on the frontend slider) because this value arrives over the WS from the browser
// (routes/viewer.js's resize control message) and must never be trusted as-is: an oversized
// value would mean sharp doing real, repeated work resizing a full-resolution screencap to a huge
// target every ~1.5s, for every open viewer.
const PREVIEW_DEFAULT_SIZE = 160; // unchanged from before this became configurable -- the
// "completo" tab's per-row 👁 toggle never sends a size, so it keeps today's look exactly.
const PREVIEW_MIN_SIZE = 60;
// 1080 since 1.0.0-beta.7 (was 480): the "Viewers" grid now uses the whole window, and with 1-2 per
// row a column is far wider than 480px, which was stretched up and looked blurry. 1080 = the short
// side of a typical device screen, beyond which there is nothing more to show. The grid asks for its
// real column width (frontend effectiveViewersSize), so small previews stay small and cheap.
const PREVIEW_MAX_SIZE = 1080;
const PREVIEW_JPEG_QUALITY = 20; // 1-100; low on purpose -- size over fidelity was the explicit ask

function clampSize(size) {
  const n = Number(size);
  if (!Number.isFinite(n)) return PREVIEW_DEFAULT_SIZE;
  return Math.min(PREVIEW_MAX_SIZE, Math.max(PREVIEW_MIN_SIZE, Math.round(n)));
}

function shrinkForPreview(pngBuffer, shortSide) {
  const size = clampSize(shortSide);
  return sharp(pngBuffer)
    .resize(size, size, { fit: 'outside' })
    .jpeg({ quality: PREVIEW_JPEG_QUALITY })
    .toBuffer();
}

// Captures immediately, then every intervalMs, until stop() is called. A single failed capture
// (one ADB hiccup, or a shrink failure on a truncated/corrupt capture) does not end the loop --
// the caller's onError just hears about it and decides whether repeated failures warrant closing
// the WS; the next tick is scheduled regardless.
//
// Returns { stop, setSize } rather than a bare stop function now -- setSize lets the caller
// change the capture size of an ALREADY-RUNNING loop (routes/viewer.js wires it to an incoming
// WS resize message). It only affects whichever tick has not started capturing yet -- a resize
// that arrives mid-capture takes effect on the one after, never retroactively.
function startLoop(host, adbPort, intervalMs, initialSize, onFrame, onError) {
  let stopped = false;
  let timer = null;
  let size = clampSize(initialSize);

  async function tick() {
    if (stopped) return;
    try {
      const png = await captureScreenshot(host, adbPort);
      const jpeg = await shrinkForPreview(png, size);
      if (!stopped) onFrame(jpeg);
    } catch (e) {
      if (!stopped && onError) onError(e);
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  }

  tick();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
    setSize(next) {
      size = clampSize(next);
    },
  };
}

module.exports = { captureScreenshot, runScreencap, shrinkForPreview, startLoop, clampSize, PREVIEW_DEFAULT_SIZE, SCREENCAP_TIMEOUT_MS };
