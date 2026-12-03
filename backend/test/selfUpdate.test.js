// #33: update / rebuild / recreate the forge from its own UI.
const test = require('node:test');
const assert = require('node:assert/strict');
const su = require('../src/lib/selfUpdate');

test('update is offered only on a release tag; rebuild and recreate always', () => {
  assert.deepEqual(su.allowedActions({ tag: 'v1.0.1', branch: '' }), { update: true, rebuild: true, recreate: true });
  assert.equal(su.allowedActions({ tag: 'v1.1.0-rc.1' }).update, true);
  assert.equal(su.allowedActions({ tag: '', branch: 'main' }).update, false);
  assert.equal(su.allowedActions({ tag: 'my-local-tag' }).update, false);
  assert.equal(su.allowedActions(null).update, false);
});

test('context comes from the compose labels of the forge\'s own container', async () => {
  const ctx = await su.context({
    inspect: async () => ({
      Name: '/redroid-forge-prod', Image: 'sha256:abc', Config: {
        Image: 'redroid-forge-prod-redroid-forge',
        Labels: {
          'com.docker.compose.project': 'redroid-forge-prod',
          'com.docker.compose.project.working_dir': '/home/u/redroid-forge-prod',
          'com.docker.compose.project.config_files': '/home/u/redroid-forge-prod/docker-compose.yml',
          'com.docker.compose.service': 'redroid-forge',
        },
      },
    }),
  });
  assert.equal(ctx.container, 'redroid-forge-prod');
  assert.equal(ctx.workingDir, '/home/u/redroid-forge-prod');
  assert.equal(ctx.imageId, 'sha256:abc');
  assert.equal(await su.context({ inspect: async () => ({ Name: '/x', Config: { Labels: {} } }) }), null);
  assert.equal(await su.context({ inspect: async () => { throw new Error('no'); } }), null);
});

test('the helper: same image by id, checkout and socket at their host paths, host network', () => {
  const ctx = {
    container: 'redroid-forge', imageId: 'sha256:abc', image: 'redroid-forge-redroid-forge', workingDir: '/srv/forge',
    project: 'redroid-forge', configFiles: '/srv/forge/docker-compose.yml', service: 'redroid-forge', port: '8099',
  };
  const spec = su.helperSpec(ctx, { action: 'update', tag: 'v1.1.0', logName: 'x.log' });
  assert.equal(spec.Image, 'sha256:abc');
  assert.equal(spec.name, 'redroid-forge-self-update');
  assert.equal(spec.HostConfig.NetworkMode, 'host');
  assert.deepEqual(spec.HostConfig.Binds, ['/srv/forge:/srv/forge', '/var/run/docker.sock:/var/run/docker.sock']);
  assert.ok(spec.Env.includes('TARGET_TAG=v1.1.0'));
  assert.ok(spec.Env.includes('RESULT=/srv/forge/backend/data/self-update/last.json'));
});

test('start refuses a bad action or a non-release tag before touching Docker', async () => {
  await assert.rejects(su.start({}, { action: 'rm' }), (e) => e.httpStatus === 400);
  await assert.rejects(su.start({}, { action: 'update', tag: 'main; rm -rf /' }), (e) => e.httpStatus === 400);
});

test('demux: Docker log frames -> text', () => {
  const frame = (s) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = 1; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]); };
  assert.equal(su.demux(Buffer.concat([frame('{"a"'), frame(':1}\n')])), '{"a":1}\n');
});
