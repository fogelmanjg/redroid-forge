'use strict';

// #71 piece 2 -- the Docker filtering proxy (I/O side). It owns the real /var/run/docker.sock and
// exposes a RESTRICTED unix socket that the forge's dockerode points at instead. Every request is
// run past the pure policy (dockerProxyPolicy.js) before any byte reaches the real daemon:
//   - endpoint not on the allowlist            -> 403, nothing forwarded
//   - POST /containers/create                  -> body parsed + validated, ownership label forced
//   - an id-keyed op (start/stop/exec/logs/...) -> the target must be forge-OWNED, else 403
// so a bug or a hostile admin in the forge can neither create a container that re-grants host root
// (docker socket / arbitrary host mounts) nor touch any container the forge did not itself create.
//
// Why raw sockets and not http.Server: Docker streams (exec/attach/logs-follow) and "hijacks" the
// connection for bidirectional I/O, which http.Server does not model cleanly. We parse only the
// request HEAD, decide, then splice the connection bytes both ways -- uniform for plain calls,
// chunked streams and hijacks alike. And we force `Connection: close` on every forwarded request so
// a keep-alive connection cannot smuggle a second, unchecked request after the first (dockerode
// reuses sockets): one client connection carries exactly one policed request.

const net = require('net');
const http = require('http');
const fs = require('fs');
const path = require('path');
const policy = require('../backend/src/lib/dockerProxyPolicy');

const CRLF = '\r\n';
const HEAD_END = '\r\n\r\n';

function httpError(code, message) {
  const body = JSON.stringify({ message });
  return [
    `HTTP/1.1 ${code} ${code === 403 ? 'Forbidden' : 'Bad Request'}`,
    'Content-Type: application/json',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Connection: close',
    '', body,
  ].join(CRLF);
}

// Parse the request head: first line + headers. Returns { method, url, httpVersion, headers (lower
// -cased keys -> raw value), rawLines }.
function parseHead(headText) {
  const lines = headText.split(CRLF);
  const [method, url, httpVersion] = lines[0].split(' ');
  const headers = {};
  for (const line of lines.slice(1)) {
    if (!line) continue;
    const i = line.indexOf(':');
    if (i < 0) continue;
    headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { method, url, httpVersion: httpVersion || 'HTTP/1.1', headers };
}

// Rebuild the request head, forcing Connection: close, dropping keep-alive, and applying any header
// overrides (e.g. a new Content-Length when the body was rewritten).
function buildHead({ method, url, httpVersion, headers }, overrides = {}) {
  const merged = { ...headers };
  delete merged['keep-alive'];
  delete merged.connection;
  if (overrides['content-length'] != null) merged['content-length'] = String(overrides['content-length']);
  const lines = [`${method} ${url} ${httpVersion}`];
  for (const [k, v] of Object.entries(merged)) lines.push(`${titleCase(k)}: ${v}`);
  lines.push('Connection: close');
  lines.push('', '');
  return lines.join(CRLF);
}

function titleCase(h) {
  return h.split('-').map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p)).join('-');
}

// GHSA-38p6 O-02: the pure policy refuses a textual `..`, but it cannot stat the host -- a symlink
// under a forge-WRITABLE allowed BIND prefix (e.g. backend/data/sandbox-assets/evil -> /etc) would
// pass the string check yet Docker resolves it host-side to the target. Resolve every bind host
// source here and require the REAL path to still sit under an allowed bind prefix. Sources that do
// not exist yet are resolved via their nearest existing ancestor. Returns an error string or null.
//
// Devices (`HostConfig.Devices[].PathOnHost`) are deliberately NOT checked here: they are validated
// against the policy's own DEVICE prefixes (not allowedBindPrefixes) and every allowed device path
// lives under /dev, which udev/the kernel own -- the forge cannot plant a symlink there. Checking
// them against the bind prefixes would wrongly reject legit devices like /dev/loop-control.
function bindSymlinkEscape(body, allowedBindPrefixes) {
  const host = (body && typeof body === 'object' && body.HostConfig) || {};
  const sources = [];
  for (const b of host.Binds || []) { const s = policy.bindHostSource(b); if (s) sources.push(s); }
  for (const src of sources) {
    // Resolve the nearest EXISTING ancestor with realpath (follows every symlink in the real part of
    // the path) and re-attach the not-yet-existing tail (components that cannot be symlinks because
    // they do not exist). A source with no symlinks resolves to its own literal path -- safe, Docker
    // just creates the dirs; only a real symlink in the chain resolves elsewhere and can escape.
    const tail = [];
    let cur = src;
    let real;
    for (;;) {
      try { real = tail.length ? path.join(fs.realpathSync(cur), ...tail) : fs.realpathSync(cur); break; }
      catch (e) {
        if (e.code !== 'ENOENT') return `bind source ${JSON.stringify(src)} could not be resolved on the host (${e.code})`;
        const parent = path.dirname(cur);
        if (parent === cur) { real = src; break; } // reached the root (always exists); use the literal
        tail.unshift(path.basename(cur));
        cur = parent;
      }
    }
    if (!allowedBindPrefixes.some((p) => policy.pathUnderPrefix(real, p))) {
      return `bind source ${JSON.stringify(src)} resolves to ${JSON.stringify(real)} -- outside every allowed prefix (symlink escape)`;
    }
  }
  return null;
}

function createDockerProxy({
  realSocketPath = '/var/run/docker.sock',
  listenPath,
  allowedBindPrefixes = [],
  allowedVolumePrefixes = [],
  ownerId = '',
  allowedNamePrefixes = [],
  allowedNetworks = [],
  expectedSeccomp = null,
  expectedApparmor = null,
  requireProfilePin = false,
  launcherBindSources = {},
  log = () => {},
} = {}) {
  // A plain, non-streaming GET against the real daemon, for ownership lookups. Resolves parsed JSON
  // or null (404/parse failure).
  function getJson(reqPath) {
    return new Promise((resolve) => {
      const req = http.request({ socketPath: realSocketPath, path: reqPath, method: 'GET' }, (res) => {
        let buf = '';
        res.on('data', (d) => { buf += d; });
        res.on('end', () => { try { resolve(res.statusCode === 200 ? JSON.parse(buf) : null); } catch { resolve(null); } });
      });
      req.on('error', () => resolve(null));
      req.end();
    });
  }

  // GHSA-89hw L-03: does this host path exist as a binder CHARACTER DEVICE right now? Lets the pure
  // policy allow a binder node added after install (a later `devices=` extension + reboot) without a
  // helper reinstall, and never widens past actual binder nodes -- the name shape is re-checked here
  // too, and a non-device file (or a missing path) is refused.
  function binderNodeExists(src) {
    if (!policy.BINDER_NODE_RE.test(src)) return false;
    try { return fs.statSync(src).isCharacterDevice(); } catch { return false; }
  }

  async function inspectContainer(id) {
    const j = await getJson(`/containers/${id}/json`);
    if (!j) return null;
    return { labels: (j.Config && j.Config.Labels) || {}, name: j.Name };
  }

  const ownOpts = { ownerId, namePrefixes: allowedNamePrefixes };

  // Resolve whether the op's target is forge-owned. Returns { ok, reason }.
  async function checkOwnership(kind, id) {
    if (kind === 'container') {
      const info = await inspectContainer(id);
      // A container that does not exist is not a security concern: let the request through so the
      // daemon answers 404. Blocking it as 403 would break the forge's "inspect; create if absent"
      // pattern (e.g. hwAccel ensuring its VA-API sidecar).
      if (!info) return { ok: true, reason: 'container not found -- daemon will answer' };
      return { ok: policy.ownershipOk(info, ownOpts), reason: 'container is not owned by this forge' };
    }
    if (kind === 'exec') {
      const ex = await getJson(`/exec/${id}/json`);
      const cid = ex && ex.ContainerID;
      if (!cid) return { ok: true, reason: 'exec not found -- daemon will answer' };
      const info = await inspectContainer(cid);
      if (!info) return { ok: true, reason: 'exec target not found -- daemon will answer' };
      return { ok: policy.ownershipOk(info, ownOpts), reason: 'exec target is not owned by this forge' };
    }
    if (kind === 'volume') {
      // Volumes are scoped by name prefix: an instance's /data volume is auto-created by the
      // container-create (so it carries no label of ours), but its name always sits under the
      // forge's volume-name prefix.
      const ok = allowedVolumePrefixes.some((p) => id === p || id.startsWith(p));
      return { ok, reason: `volume ${id} is not under an allowed name prefix` };
    }
    return { ok: false, reason: `unknown ownership kind ${kind}` };
  }

  // Read from the client socket until the full body (Content-Length bytes after the head) is in
  // hand. `already` is whatever we read past the head delimiter. Resolves the body Buffer.
  function readBody(client, already, contentLength) {
    return new Promise((resolve, reject) => {
      let buf = already;
      if (buf.length >= contentLength) { resolve(buf.slice(0, contentLength)); return; }
      client.resume(); // was paused after the head; we need the rest of the body now
      const onData = (d) => {
        buf = Buffer.concat([buf, d]);
        if (buf.length >= contentLength) { cleanup(); resolve(buf.slice(0, contentLength)); }
      };
      const onEnd = () => { cleanup(); reject(new Error('client closed before body complete')); };
      const cleanup = () => { client.off('data', onData); client.off('end', onEnd); client.off('error', onEnd); };
      client.on('data', onData); client.on('end', onEnd); client.on('error', onEnd);
    });
  }

  // Open the upstream connection, write the (possibly rewritten) head + body, then splice both
  // directions raw. This single path serves plain calls, chunked streams and hijacks.
  function forward(client, head, bodyOrLeftover, { streamClientBody }) {
    const upstream = net.connect(realSocketPath);
    upstream.on('error', () => { try { client.destroy(); } catch { /* noop */ } });
    client.on('error', () => { try { upstream.destroy(); } catch { /* noop */ } });
    upstream.on('connect', () => {
      upstream.write(head);
      if (bodyOrLeftover && bodyOrLeftover.length) upstream.write(bodyOrLeftover);
      if (streamClientBody) { client.resume(); client.pipe(upstream, { end: true }); } // more body / hijack stdin
      upstream.pipe(client, { end: true }); // response, and the raw hijack stream
    });
  }

  function deny(client, code, message) {
    try { client.write(httpError(code, message)); client.end(); } catch { /* noop */ }
  }

  async function onConnection(client) {
    client.setNoDelay(true);
    let buf = Buffer.alloc(0);
    const onData = async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf(HEAD_END);
      if (end < 0) {
        if (buf.length > 64 * 1024) { client.off('data', onData); deny(client, 400, 'request head too large'); }
        return;
      }
      client.off('data', onData); // head complete -- stop accumulating here
      client.pause(); // no reader during the async ownership lookup -- do not lose body bytes
      const headText = buf.slice(0, end).toString('utf8');
      const leftover = buf.slice(end + HEAD_END.length);
      let parsed;
      try { parsed = parseHead(headText); } catch { deny(client, 400, 'malformed request'); return; }

      // Identity marker: a safe, side-effect-free probe so Doctor can tell it is really talking to
      // the proxy (the raw docker socket 404s this path). Answered here, never forwarded.
      const { segments } = policy.parseRequest(parsed.method, parsed.url);
      if (parsed.method === 'GET' && segments.length === 1 && segments[0] === 'redroid-forge-proxy') {
        const body = JSON.stringify({ proxy: true, name: 'redroid-forge-docker-proxy' });
        try { client.write([`HTTP/1.1 200 OK`, 'Content-Type: application/json', `Content-Length: ${Buffer.byteLength(body)}`, 'Connection: close', '', body].join(CRLF)); client.end(); } catch { /* noop */ }
        return;
      }

      const verdict = policy.decide(parsed.method, parsed.url);
      if (!verdict.allow) {
        log(`DENY ${parsed.method} ${parsed.url} -- ${verdict.reason}`);
        deny(client, 403, verdict.reason);
        return;
      }

      if (verdict.ownership) {
        const own = await checkOwnership(verdict.ownership, verdict.classified.id);
        if (!own.ok) {
          log(`DENY ${parsed.method} ${parsed.url} -- ${own.reason}`);
          deny(client, 403, own.reason);
          return;
        }
      }

      if (verdict.validateCreate) {
        const len = Number(parsed.headers['content-length'] || 0);
        let raw;
        try { raw = await readBody(client, leftover, len); } catch { deny(client, 400, 'incomplete body'); return; }
        let body;
        try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { deny(client, 400, 'create body is not JSON'); return; }
        const result = policy.validateCreateSpec(body, { allowedBindPrefixes, ownerId, allowedNetworks, expectedSeccomp, expectedApparmor, requireProfilePin, launcherBindSources, binderNodeExists });
        if (!result.ok) {
          log(`DENY ${parsed.method} ${parsed.url} -- ${result.errors.join('; ')}`);
          deny(client, 403, result.errors.join('; '));
          return;
        }
        const esc = bindSymlinkEscape(result.body, allowedBindPrefixes);
        if (esc) {
          log(`DENY ${parsed.method} ${parsed.url} -- ${esc}`);
          deny(client, 403, esc);
          return;
        }
        const newBody = Buffer.from(JSON.stringify(result.body));
        const head = buildHead(parsed, { 'content-length': newBody.length });
        log(`ALLOW ${parsed.method} ${parsed.url} (create, validated)`);
        forward(client, head, newBody, { streamClientBody: false });
        return;
      }

      if (verdict.validateExec) {
        const len = Number(parsed.headers['content-length'] || 0);
        let raw;
        try { raw = await readBody(client, leftover, len); } catch { deny(client, 400, 'incomplete body'); return; }
        let body;
        try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch { deny(client, 400, 'exec body is not JSON'); return; }
        const result = policy.validateExecSpec(body);
        if (!result.ok) {
          log(`DENY ${parsed.method} ${parsed.url} -- ${result.errors.join('; ')}`);
          deny(client, 403, result.errors.join('; '));
          return;
        }
        // Forward a RE-SERIALIZED body (like create), never the original bytes: validateExecSpec has
        // refused case-colliding keys, so the daemon parses exactly what was checked -- no lexical
        // gap between this check and Docker's Go decoder.
        const newBody = Buffer.from(JSON.stringify(result.body));
        const head = buildHead(parsed, { 'content-length': newBody.length });
        log(`ALLOW ${parsed.method} ${parsed.url} (exec, validated)`);
        forward(client, head, newBody, { streamClientBody: false });
        return;
      }

      // Everything else: forward the head as-is (Connection: close forced) plus whatever body
      // bytes we already read, then splice. Streamed bodies (putArchive) and hijacks ride the pipe.
      log(`ALLOW ${parsed.method} ${parsed.url}${verdict.ownership ? ' (owned)' : ''}`);
      forward(client, buildHead(parsed), leftover, { streamClientBody: true });
    };
    client.on('data', onData);
    client.on('error', () => { /* client gone -- handled by forward's wiring */ });
  }

  const server = net.createServer(onConnection);

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        // Clear a stale socket left by a previous run (same as the helper's JSON socket does),
        // otherwise listen() fails with EADDRINUSE on the leftover file.
        try { fs.mkdirSync(path.dirname(listenPath), { recursive: true }); } catch { /* exists */ }
        try { if (fs.existsSync(listenPath)) fs.unlinkSync(listenPath); } catch { /* best effort */ }
        server.once('error', reject);
        server.listen(listenPath, () => { log(`docker-proxy listening on ${listenPath} -> ${realSocketPath}`); resolve(); });
      });
    },
    stop() { return new Promise((resolve) => server.close(() => resolve())); },
  };
}

module.exports = { createDockerProxy, parseHead, buildHead, bindSymlinkEscape };
