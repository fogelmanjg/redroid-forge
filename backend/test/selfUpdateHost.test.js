'use strict';

// #71 piece 2 -- the helper-side self-update runtime: re-derive context from Docker, re-validate,
// and spawn selfUpdate.sh on the host, all with injected execFile/spawn (no real Docker/checkout).
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSelfUpdateHost } = require('../../helper/selfUpdateHost');

const INSPECT = JSON.stringify([{
  Name: '/redroid-forge', Image: 'sha256:abc',
  Config: {
    Image: 'redroid-forge-redroid-forge',
    Labels: {
      'com.docker.compose.project': 'redroid-forge',
      'com.docker.compose.project.working_dir': '/srv/forge',
      'com.docker.compose.project.config_files': '/srv/forge/docker-compose.yml',
      'com.docker.compose.service': 'redroid-forge',
    },
  },
}]);

function fakeExec(outByFile = {}) {
  const calls = [];
  const execFile = (file, args, opts, cb) => {
    calls.push({ file, args, env: opts && opts.env });
    const out = typeof outByFile[file] === 'function' ? outByFile[file](args) : outByFile[file];
    if (out instanceof Error) return cb(out);
    return cb(null, out == null ? '' : out, '');
  };
  return { execFile, calls };
}

test('context re-derives the compose fields from docker inspect', async () => {
  const { execFile } = fakeExec({ docker: INSPECT });
  const rt = createSelfUpdateHost({ execFile });
  const ctx = await rt.context({ container: 'redroid-forge' });
  assert.equal(ctx.workingDir, '/srv/forge');
  assert.equal(ctx.project, 'redroid-forge');
  assert.equal(ctx.imageId, 'sha256:abc');
});

test('context returns null for a non-compose container or an inspect failure', async () => {
  const noLabels = JSON.stringify([{ Name: '/x', Config: { Labels: {} } }]);
  assert.equal(await createSelfUpdateHost({ execFile: fakeExec({ docker: noLabels }).execFile }).context({ container: 'x' }), null);
  assert.equal(await createSelfUpdateHost({ execFile: fakeExec({ docker: new Error('no such container') }).execFile }).context({ container: 'x' }), null);
});

test('context rejects a container name that is not a plain docker name', async () => {
  const rt = createSelfUpdateHost({ execFile: fakeExec({ docker: INSPECT }).execFile });
  await assert.rejects(rt.context({ container: 'a; rm -rf /' }), (e) => e.code === 'SU_BAD_REQUEST');
});

test('status runs the script with ACTION=status and parses its JSON', async () => {
  const { execFile, calls } = fakeExec({
    docker: INSPECT,
    sh: () => '{"tag":"v1.2.0","branch":"","head":"abc","dirty":""}',
  });
  const rt = createSelfUpdateHost({ execFile });
  const st = await rt.status({ container: 'redroid-forge', port: '8099' });
  assert.equal(st.tag, 'v1.2.0');
  const sh = calls.find((c) => c.file === 'sh');
  assert.equal(sh.env.ACTION, 'status');
  assert.equal(sh.env.WD, '/srv/forge');
});

test('start validates action, tag, port and log name', async () => {
  const rt = createSelfUpdateHost({ execFile: fakeExec({ docker: INSPECT }).execFile, spawn: () => ({ on() {}, unref() {} }) });
  await assert.rejects(rt.start({ container: 'redroid-forge', action: 'rm', logName: 'x.log' }), (e) => e.code === 'SU_BAD_REQUEST');
  await assert.rejects(rt.start({ container: 'redroid-forge', action: 'update', tag: 'nope', logName: 'x.log' }), (e) => e.code === 'SU_BAD_REQUEST');
  await assert.rejects(rt.start({ container: 'redroid-forge', action: 'recreate', logName: '../escape' }), (e) => e.code === 'SU_BAD_REQUEST');
  await assert.rejects(rt.start({ container: 'redroid-forge', action: 'recreate', port: 'abc', logName: 'x.log' }), (e) => e.code === 'SU_BAD_REQUEST');
});

test('start spawns the script detached and refuses a second concurrent run', async () => {
  const spawned = [];
  const child = { on() {}, unref() {} };
  const spawn = (file, args, opts) => { spawned.push({ file, args, env: opts.env, detached: opts.detached }); return child; };
  const rt = createSelfUpdateHost({ execFile: fakeExec({ docker: INSPECT }).execFile, spawn, fs: { mkdirSync() {} } });
  const r = await rt.start({ container: 'redroid-forge', action: 'recreate', port: '8099', logName: '2026-recreate.log' });
  assert.equal(r.started, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].detached, true);
  assert.equal(spawned[0].env.ACTION, 'recreate');
  assert.ok(spawned[0].args[0].endsWith('/backend/src/lib/selfUpdate.sh'));
  // a second start while the first is still "running" (child never exited) is refused
  await assert.rejects(rt.start({ container: 'redroid-forge', action: 'rebuild', logName: 'y.log' }), (e) => e.code === 'SU_RUNNING');
});
