'use strict';

// Is this forge running behind the #71 filtering proxy -- the "wall"? This is DERIVED, never
// configured: we ASK the Docker socket whether it is the proxy (GET /redroid-forge-proxy, an
// endpoint only the proxy answers), so the forge cannot lie to itself about its own posture and a
// compromised forge cannot flip the answer by writing a setting. Probed once at startup and cached;
// the result cannot change without a redeploy onto the other socket.
//
// When walled, the forge is the UNPRIVILEGED posture: unprivilegedLifecycle forces unprivileged and
// refuses a privileged pin (so the forge never asks for what the wall would reject, and tells the
// operator how to switch -- see feedback on the forge-mode design). The wall ITSELF lives in the
// proxy (dockerProxyPolicy.validateCreateSpec), so this flag only shapes the forge's own
// defaults/UX: a wrong or missing probe is never a security hole, since the proxy still refuses a
// privileged create regardless of what the forge believes.

const http = require('http');

let cached = null; // null = not probed yet; boolean once known.

// The Docker socket this forge talks to -- the proxy socket in the hardened deployment, the raw
// socket otherwise. Only a unix socket can be the filtering proxy; a tcp DOCKER_HOST is never it.
function sockPath(env = process.env) {
  const sock = env.REDROID_FORGE_DOCKER_SOCK || '';
  if (sock) return sock;
  const host = env.DOCKER_HOST || '';
  if (host.startsWith('unix://')) return host.slice('unix://'.length);
  return '/var/run/docker.sock';
}

// One probe: true only if the socket answers the proxy's own marker endpoint with { proxy: true }.
// Any error, timeout, non-200 or non-proxy body -> false (treat as not-walled; the proxy, if there
// really is one, still enforces the wall independently).
function probeOnce({ socketPath = sockPath(), request = http.request, timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let req;
    try {
      req = request({ socketPath, path: '/redroid-forge-proxy', method: 'GET', timeout: timeoutMs }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try { finish(res.statusCode === 200 && JSON.parse(body).proxy === true); } catch { finish(false); }
        });
      });
    } catch { finish(false); return; }
    req.on('error', () => finish(false));
    req.on('timeout', () => { try { req.destroy(); } catch { /* noop */ } finish(false); });
    req.end();
  });
}

// Probe and cache. Called once at startup; safe to call again (re-probes).
async function detect(opts) {
  cached = await probeOnce(opts);
  return cached;
}

// Sync: has the probe confirmed the proxy? Default false until detect() resolves (a create in that
// tiny window just gets the proxy's own 403 if it asked for privileged -- never an opening).
function isWalled() { return cached === true; }

function _setForTests(v) { cached = v; }

module.exports = { detect, isWalled, probeOnce, sockPath, _setForTests };
