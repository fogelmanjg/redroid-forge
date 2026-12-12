'use strict';

// #71 piece 2 -- the Docker filtering proxy, end to end against a FAKE docker daemon (a real
// http.Server on a temp unix socket). We drive it through a real client socket and assert that the
// policy is enforced on the wire: denies never reach the daemon, creates are validated + labelled,
// and id-keyed ops need the target to be forge-owned.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDockerProxy } = require('../../helper/dockerProxy');

function tmpSock(name) {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dp-')), name);
}

// A fake daemon: records every request it actually receives, and answers inspects so the proxy can
// resolve ownership. OWNED container is forge-owned; FOREIGN is not; exec E1 belongs to OWNED.
function fakeDaemon(sockPath) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      const json = (obj) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.url === '/containers/OWNED/json') return json({ Name: '/redroid-owned', Config: { Labels: { 'redroid-forge.owned': '1', 'redroid-forge.owner': 'dev' } } });
      if (req.url === '/containers/FOREIGN/json') return json({ Name: '/keycloak', Config: { Labels: {} } });
      if (req.url === '/containers/PROD/json') return json({ Name: '/redroid-prodinst', Config: { Labels: { 'redroid-forge.owned': '1', 'redroid-forge.owner': 'prod' } } });
      if (req.url === '/containers/LEGACY/json') return json({ Name: '/redroid-legacy', Config: { Labels: {} } });
      if (req.url === '/containers/GONE/json') { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"message":"no such container"}'); }
      if (req.url === '/exec/E1/json') return json({ ContainerID: 'OWNED' });
      return json({ ok: true, echo: req.url });
    });
  });
  return new Promise((resolve) => server.listen(sockPath, () => resolve({ server, seen })));
}

// One request through the proxy socket; resolves { status, body }.
function call(sockPath, { method, path: p, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: sockPath, method, path: p, headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {} }, (res) => {
      let b = '';
      res.on('data', (d) => { b += d; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function withProxy(run, cfg = {}) {
  const realSock = tmpSock('docker.sock');
  const proxySock = tmpSock('proxy.sock');
  const { server: daemon, seen } = await fakeDaemon(realSock);
  const proxy = createDockerProxy({
    realSocketPath: realSock,
    listenPath: proxySock,
    allowedBindPrefixes: ['/srv/redroid-forge/data', '/dev'],
    allowedVolumePrefixes: ['redroid-'],
    ...cfg,
  });
  await proxy.start();
  try { await run({ proxySock, seen }); } finally { await proxy.stop(); daemon.close(); }
}

test('read endpoints pass through to the daemon', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'GET', path: '/v1.43/version' });
    assert.equal(r.status, 200);
    assert.ok(seen.some((s) => s.url.endsWith('/version')));
  });
});

test('a denied endpoint is refused and never reaches the daemon', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'POST', path: '/build' });
    assert.equal(r.status, 403);
    assert.equal(seen.filter((s) => s.url === '/build').length, 0);
  });
});

test('create with a docker-socket bind is refused; the daemon never sees it', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const body = JSON.stringify({ HostConfig: { Binds: ['/var/run/docker.sock:/sock'] } });
    const r = await call(proxySock, { method: 'POST', path: '/containers/create', body });
    assert.equal(r.status, 403);
    assert.match(r.body, /docker socket/);
    assert.equal(seen.filter((s) => s.url.includes('/containers/create')).length, 0);
  });
});

test('a valid create is forwarded with the ownership label forced on', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const body = JSON.stringify({ Image: 'redroid', HostConfig: { Binds: ['redroid-data:/data', '/srv/redroid-forge/data/x:/x:ro'] } });
    const r = await call(proxySock, { method: 'POST', path: '/containers/create?name=i1', body });
    assert.equal(r.status, 200);
    const create = seen.find((s) => s.url.includes('/containers/create'));
    assert.ok(create, 'daemon received the create');
    const sent = JSON.parse(create.body);
    assert.equal(sent.Labels['redroid-forge.owned'], '1');
  });
});

test('an id-keyed op on an OWNED container is allowed', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'POST', path: '/containers/OWNED/start' });
    assert.equal(r.status, 200);
    assert.ok(seen.some((s) => s.url === '/containers/OWNED/start'));
  });
});

test('an id-keyed op on a FOREIGN container is refused; the daemon never gets the mutation', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'POST', path: '/containers/FOREIGN/stop' });
    assert.equal(r.status, 403);
    assert.equal(seen.filter((s) => s.url === '/containers/FOREIGN/stop').length, 0);
    // (the proxy DID inspect FOREIGN to make the decision -- that read is expected)
  });
});

test('an op on a non-existent container passes through (daemon answers 404, not a proxy 403)', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    // hwAccel ensures its sidecar by inspecting first; a missing container must not 403, or
    // "create if absent" breaks.
    const r = await call(proxySock, { method: 'POST', path: '/containers/GONE/start' });
    assert.notEqual(r.status, 403);
    assert.ok(seen.some((s) => s.url === '/containers/GONE/start'), 'the op reached the daemon');
  });
});

test('exec start is scoped by resolving the exec to its container', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'POST', path: '/exec/E1/start', body: JSON.stringify({ Detach: false }) });
    assert.equal(r.status, 200);
    assert.ok(seen.some((s) => s.url === '/exec/E1/start'));
  });
});

test('with an owner id: this forge is allowed, the OTHER forge is refused', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    assert.equal((await call(proxySock, { method: 'POST', path: '/containers/OWNED/start' })).status, 200);
    const prod = await call(proxySock, { method: 'POST', path: '/containers/PROD/stop' });
    assert.equal(prod.status, 403);
    assert.equal(seen.filter((s) => s.url === '/containers/PROD/stop').length, 0);
  }, { ownerId: 'dev' });
});

test('name-compat: a legacy forge-named container is accepted during the transition; others are not', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    // LEGACY has no labels but a redroid- name -> accepted (so an upgrade does not 403 it)
    assert.equal((await call(proxySock, { method: 'POST', path: '/containers/LEGACY/start' })).status, 200);
    assert.ok(seen.some((s) => s.url === '/containers/LEGACY/start'));
    // keycloak (FOREIGN) is unlabelled AND not forge-named -> still refused
    assert.equal((await call(proxySock, { method: 'POST', path: '/containers/FOREIGN/stop' })).status, 403);
  }, { ownerId: 'dev', allowedNamePrefixes: ['redroid-'] });
});

test('the identity marker is answered by the proxy and never forwarded', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'GET', path: '/redroid-forge-proxy' });
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.body).proxy, true);
    assert.equal(seen.filter((s) => s.url.includes('redroid-forge-proxy')).length, 0);
  });
});

test('a volume op outside the name prefix is refused', async () => {
  await withProxy(async ({ proxySock, seen }) => {
    const r = await call(proxySock, { method: 'DELETE', path: '/volumes/someone-elses-vol' });
    assert.equal(r.status, 403);
    assert.equal(seen.filter((s) => s.url.includes('someone-elses-vol')).length, 0);
    const ok = await call(proxySock, { method: 'DELETE', path: '/volumes/redroid-data-1' });
    assert.equal(ok.status, 200);
  });
});
