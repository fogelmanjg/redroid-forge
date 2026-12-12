'use strict';

// GET /api/instances/:id/viewer (WebSocket upgrade) -- milestone 2 of the web viewer work (see
// docs/ROADMAP.md, Phase 11): streams one instance's screen to a
// browser "live preview" (frontend/viewer.js). An 'upgrade' event never goes through Express
// middleware at all, so this replicates auth.attachUser/requireAuth by hand (auth.resolveUser,
// factored out of attachUser for exactly this) instead of being able to reuse the
// routes/instances.js pattern of a plain Express handler.
//
// Capability: `view` -- any role, per the plan's own decided access model (viewing the screen is
// not the same gate as start-stop/configure). Input (Hito 3) will check `start-stop` instead,
// on the control messages themselves, not here.
//
// Periodic PNG captures (screenshotCapture.js), NOT the scrcpy video pipeline -- changed
// 15/11/2026, after the hwenc validation above found the shared VA-API daemon's encode path
// fails intermittently under host-wide concurrent load (the exact same max_size that worked 3
// times in a row failed 3 times in a row minutes later, with other instances' own encode
// activity interleaved in the daemon's log throughout) -- a crash that kills the whole
// scrcpy-server process, not just that one connection. `adb exec-out screencap` never touches
// MediaCodec/VA-API, so it cannot hit that bug by construction, and the live preview never needed
// smoothness or real video to begin with (decided explicitly, 15/11/2026: "no necesito
// fluidez"). The real scrcpy pipeline (viewerSession.js, launchServer.js's bitRate/maxFps knobs)
// is untouched -- Hito 4 (expanded viewer/pantalla completa, which DOES need real video+audio) is a
// different call into that same code, not a mode flag added here.

const store = require('../lib/store');
const permissions = require('../lib/permissions');
const auth = require('../lib/auth');
const originCheck = require('../lib/originCheck');
const httpListeners = require('../lib/httpListeners');
const wsServer = require('../lib/wsServer');
const captureHub = require('../lib/captureHub');
const runtime = require('../lib/dockerRuntime');
const { instanceAdbTarget } = require('../lib/adbTarget');
const CAPTURE_INTERVAL_MS = 1500; // "no necesito fluidez" -- a couple of seconds between frames
// is the explicit target, not a compromise.

const PATH_RE = /^\/api\/instances\/([^/]+)\/viewer(?:\?.*)?$/;

function rejectUpgrade(socket, status, message) {
  const statusText = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict' }[status] || 'Error';
  try {
    socket.write(`HTTP/1.1 ${status} ${statusText}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${message || statusText}`);
  } catch (e) { /* socket may already be unusable -- destroy() below is what actually matters */ }
  socket.destroy();
}

// 1.0.0-rc.5: a live preview is only opened against a RUNNING container. Before, a page with the
// preview toggled on for a stopped instance (antimater, on prod) reopened the WS on every list
// refresh; each one cost 3 failed `adb screencap` ("device not found") before the hub gave up, so
// prod's log got one error every ~1.5 s, all day, for an instance that was simply off.
async function isContainerRunning(instance, inspect = runtime.inspect) {
  if (!instance || !instance.containerId) return false;
  try {
    const info = await inspect(instance.containerId);
    return Boolean(info && info.State && info.State.Status === 'running');
  } catch {
    return false; // no such container: not running either
  }
}

async function handleUpgrade(req, socket, head) {
  // Every upgrade handler this project registers (httpListeners.onUpgrade -- each one its own
  // independent 'upgrade' listener on the same http.Server, ALL of which fire for every upgrade
  // request, not just the first match) gets a look at every path. The `startsWith` check alone is
  // not a real "is this mine" test -- found live (routes/viewerExpanded.js's own Paso A
  // validation, 15/11/2026): it let this handler 404-and-destroy a sibling route's socket
  // (/viewer/full) just for sharing the /api/instances/ prefix, before that other handler ever
  // got a turn. A non-match now just falls through silently (Node's default hang/eventual
  // timeout), same posture already taken for a path outside /api/instances/ entirely -- fixing
  // "almost looks like mine" to behave the same as "not mine at all", not a new behavior.
  const match = PATH_RE.exec(req.url);
  if (!match) return;
  const instanceId = match[1];

  // 1.0.0-beta.7: a browser sends Origin on every WebSocket handshake; another site's page must not
  // be able to open this with the visitor's cookie (lib/originCheck.js).
  if (!originCheck.isAllowedOrigin(req)) { rejectUpgrade(socket, 403, 'Cross-site WebSocket refused'); return; }
  const user = auth.resolveUser(req);
  if (!user) { rejectUpgrade(socket, 401, 'Not logged in'); return; }

  const instance = store.get(instanceId);
  try {
    permissions.assertCan(user, 'view', instance);
  } catch (e) {
    rejectUpgrade(socket, e.httpStatus || 500, e.message);
    return;
  }
  if (!(await isContainerRunning(instance))) { rejectUpgrade(socket, 409, 'Instance is not running'); return; }

  const ws = wsServer.acceptUpgrade(req, socket, head);
  if (!ws) return; // acceptUpgrade already answered (not a real WS handshake) and destroyed it

  // Initial capture size: an optional ?size= query param (frontend/viewer.js's wsUrl()), falling
  // back to the unconfigured default for the "completo" tab's own 👁 toggle, which never sets
  // one. `new URL` over a manual query-string split because req.url for an upgrade request is
  // still just "path?query", same shape a normal request would have.
  const initialSize = new URL(req.url, 'http://internal').searchParams.get('size');

  // One shared capture loop per instance (lib/captureHub.js, 21/11/2026), not one per WS: this
  // connection just subscribes to it at its own size. The "3 failures in a row -> give up" rule
  // that used to live here now lives in the hub, which tells every subscriber at once.
  // #71 piece 4: 127.0.0.1:<adbPort> today, or <bridge IP>:5555 once network: host is dropped.
  const adbTarget = await instanceAdbTarget(instance);
  const session = captureHub.subscribe(instanceId, {
    host: adbTarget.host,
    adbPort: adbTarget.port,
    intervalMs: CAPTURE_INTERVAL_MS,
    size: initialSize,
    onFrame: (jpeg) => ws.send(jpeg),
    onGiveUp: () => ws.close(1011, 'Upstream capture failing'),
  });

  // Live resize (15/11/2026, "la proxima actualizacion viene el tamaño nuevo") -- a lone TEXT
  // control message, `{"size": <number>}`, from frontend/viewer.js's Viewer.setSize(). Anything
  // malformed (not JSON, not that shape, or a BINARY frame -- this connection never receives one
  // from the client, but a stray frame should not crash the session) is just ignored: this is a
  // best-effort knob, not something worth tearing the connection down over.
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    try {
      const msg = JSON.parse(data.toString('utf-8'));
      if (msg && typeof msg.size === 'number') session.setSize(msg.size);
    } catch (e) { /* ignore -- see comment above */ }
  });

  ws.on('close', () => session.unsubscribe());
  // WsConnection is an EventEmitter -- 'error' with no listener at all is one of the handful of
  // events Node itself special-cases to THROW instead of silently dropping, which an abrupt
  // client disconnect (no clean WS close handshake, just the TCP connection dying -- confirmed
  // live, Hito 2 validation: EPIPE writing a video packet to a client that vanished) hits via the
  // underlying socket's own 'error' event. 'close' always follows a dead socket regardless, which
  // is what actually tears the session down -- there is nothing more to do here than not crash.
  ws.on('error', () => {});
}

function registerUpgrade() {
  httpListeners.onUpgrade(handleUpgrade);
}

module.exports = { registerUpgrade, isContainerRunning };
