'use strict';

// #71 piece 4 -- HOST side of forge-republish: translate appBindHosts into Docker `ports:` the
// generated override adds, then recreate via the self-update path. See helper/forgeRepublishHost.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createForgeRepublishHost, publishEntries, overrideYaml, OVERRIDE_NAME,
} = require('../../helper/forgeRepublishHost');

test('publishEntries: concrete host IPs -> "IP:PORT:PORT", loopback skipped (base pins it)', () => {
  assert.deepEqual(
    publishEntries(['127.0.0.1', '192.168.1.50', '100.73.0.50'], 8100),
    ['192.168.1.50:8100:8100', '100.73.0.50:8100:8100'],
  );
});

test('publishEntries: 0.0.0.0 and :: are refused (collide with the pinned loopback publish)', () => {
  assert.throws(() => publishEntries(['0.0.0.0'], 8100), /0\.0\.0\.0 cannot be published/);
  assert.throws(() => publishEntries(['::'], 8100), /cannot be published/);
});

test('publishEntries: IPv6 host_ip is bracketed', () => {
  assert.deepEqual(publishEntries(['2001:db8::1'], 8100), ['[2001:db8::1]:8100:8100']);
});

test('publishEntries: dedupes, trims, empty-after-filter -> []', () => {
  assert.deepEqual(publishEntries([' 10.0.0.1 ', '10.0.0.1'], 8100), ['10.0.0.1:8100:8100']);
  assert.deepEqual(publishEntries(['127.0.0.1', ''], 8100), []);
  assert.deepEqual(publishEntries([], 8100), []);
});

test('publishEntries: bad port / bad host / non-array are rejected', () => {
  assert.throws(() => publishEntries(['10.0.0.1'], 0), /invalid port/);
  assert.throws(() => publishEntries(['10.0.0.1'], 70000), /invalid port/);
  assert.throws(() => publishEntries(['not-an-ip'], 8100), /invalid publish host/);
  assert.throws(() => publishEntries('10.0.0.1', 8100), /must be an array/);
});

test('publishEntries: multiple ports (UI + launcher test #94) -> every host x every port, deduped', () => {
  assert.deepEqual(
    publishEntries(['192.168.1.50', '100.73.0.50'], [8100, 15599]),
    ['192.168.1.50:8100:8100', '192.168.1.50:15599:15599', '100.73.0.50:8100:8100', '100.73.0.50:15599:15599'],
  );
  // a bare number still works (back-compat), and duplicate ports collapse
  assert.deepEqual(publishEntries(['10.0.0.1'], 8100), ['10.0.0.1:8100:8100']);
  assert.deepEqual(publishEntries(['10.0.0.1'], [8100, 8100]), ['10.0.0.1:8100:8100']);
});

test('publishEntries: a bad port anywhere in the list is rejected', () => {
  assert.throws(() => publishEntries(['10.0.0.1'], [8100, 0]), /invalid port/);
  assert.throws(() => publishEntries(['10.0.0.1'], []), /at least one port/);
});

test('overrideYaml: lists the extra ports under the service; empty -> "ports: []"', () => {
  const y = overrideYaml('redroid-forge', ['192.168.1.50:8100:8100']);
  assert.match(y, /^ {2}redroid-forge:$/m);
  assert.match(y, /^ {4}ports:$/m);
  assert.match(y, /^ {6}- "192\.168\.1\.50:8100:8100"$/m);
  assert.match(overrideYaml('redroid-forge', []), /^ {4}ports: \[\]$/m);
});

function fakeDeps(ctx) {
  const writes = [];
  const starts = [];
  const selfUpdate = {
    context: async () => ctx,
    start: async (args) => { starts.push(args); return { started: true, action: args.action }; },
  };
  const fs = { mkdirSync: () => {}, writeFileSync: (f, c) => writes.push({ f, c }) };
  return { selfUpdate, fs, writes, starts };
}

test('republish: writes the override under the self-update dir and recreates with it appended', async () => {
  const ctx = { workingDir: '/srv/forge', service: 'redroid-forge', configFiles: '/srv/forge/docker-compose.yml' };
  const { selfUpdate, fs, writes, starts } = fakeDeps(ctx);
  const rt = createForgeRepublishHost({ fs, selfUpdate });
  const r = await rt.republish({ container: 'redroid-forge', port: 8100, publishHosts: ['192.168.1.50', '127.0.0.1'] });

  assert.equal(writes.length, 1);
  // GHSA-89hw bugfix: the override lives under the already-writable, gitignored self-update data dir
  // (in the unit ReadWritePaths), not <checkout>/helper/state which ProtectHome left read-only.
  assert.equal(writes[0].f, `/srv/forge/backend/data/self-update/${OVERRIDE_NAME}`);
  assert.match(writes[0].c, /192\.168\.1\.50:8100:8100/);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].action, 'recreate');
  assert.equal(starts[0].port, 8100);
  assert.deepEqual(starts[0].extraConfigFiles, [`/srv/forge/backend/data/self-update/${OVERRIDE_NAME}`]);
  assert.deepEqual(r.publish, ['192.168.1.50:8100:8100']);
});

test('republish: extraPorts (the launcher test port #94) ride every appBindHost; health check still uses the UI port', async () => {
  const ctx = { workingDir: '/srv/forge', service: 'redroid-forge', configFiles: '/srv/forge/docker-compose.yml' };
  const { selfUpdate, fs, writes, starts } = fakeDeps(ctx);
  const rt = createForgeRepublishHost({ fs, selfUpdate });
  const r = await rt.republish({ container: 'redroid-forge', port: 8100, extraPorts: [15599], publishHosts: ['192.168.1.50'] });
  assert.deepEqual(r.publish, ['192.168.1.50:8100:8100', '192.168.1.50:15599:15599']);
  assert.match(writes[0].c, /192\.168\.1\.50:15599:15599/);
  assert.equal(starts[0].port, 8100, 'self-update health check still targets the UI port only');
});

test('republish: a non-compose container is refused before writing anything', async () => {
  const { selfUpdate, fs, writes } = fakeDeps(null);
  const rt = createForgeRepublishHost({ fs, selfUpdate });
  await assert.rejects(rt.republish({ container: 'x', port: 8100, publishHosts: [] }), /not a compose container/);
  assert.equal(writes.length, 0);
});

test('republish: an invalid publish target is rejected before recreating', async () => {
  const ctx = { workingDir: '/srv/forge', service: 'redroid-forge', configFiles: '/srv/forge/docker-compose.yml' };
  const { selfUpdate, fs, starts } = fakeDeps(ctx);
  const rt = createForgeRepublishHost({ fs, selfUpdate });
  await assert.rejects(rt.republish({ container: 'x', port: 8100, publishHosts: ['0.0.0.0'] }), /cannot be published/);
  assert.equal(starts.length, 0);
});

test('createForgeRepublishHost: needs a selfUpdate runtime', () => {
  assert.throws(() => createForgeRepublishHost({}), /needs a selfUpdate runtime/);
});
