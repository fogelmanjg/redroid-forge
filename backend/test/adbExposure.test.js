'use strict';

// #75: an instance's ADB exposure beyond localhost, split by whether each interface requires a knock.
const test = require('node:test');
const assert = require('node:assert/strict');
const instanceParams = require('../src/lib/instanceParams');

test('exposedInterfaces: localhost-only has nothing exposed', () => {
  assert.deepEqual(instanceParams.exposedInterfaces({ bindHosts: ['127.0.0.1'] }), { withoutKnock: [], withKnock: [], knockable: [] });
  assert.deepEqual(instanceParams.exposedInterfaces({}), { withoutKnock: [], withKnock: [], knockable: [] }); // default bind is localhost
});

test('exposedInterfaces: a non-local interface with no knock is withoutKnock + knockable', () => {
  const r = instanceParams.exposedInterfaces({ bindHosts: ['127.0.0.1', '192.168.1.50'], knockRequiredHosts: [] });
  assert.deepEqual(r.withoutKnock, ['192.168.1.50']);
  assert.deepEqual(r.withKnock, []);
  assert.deepEqual(r.knockable, ['192.168.1.50']);
});

test('exposedInterfaces: a knock-required interface is calm (withKnock)', () => {
  const r = instanceParams.exposedInterfaces({ bindHosts: ['127.0.0.1', '192.168.1.50'], knockRequiredHosts: ['192.168.1.50'] });
  assert.deepEqual(r.withoutKnock, []);
  assert.deepEqual(r.withKnock, ['192.168.1.50']);
});

test('exposedInterfaces: the wildcard is exposed-without-knock but NOT knockable (cannot be gated)', () => {
  const r = instanceParams.exposedInterfaces({ bindHosts: ['0.0.0.0'], knockRequiredHosts: [] });
  assert.deepEqual(r.withoutKnock, ['0.0.0.0']);
  assert.deepEqual(r.knockable, []);
});

test('exposedInterfaces: mixed -- one knocked, one not', () => {
  const r = instanceParams.exposedInterfaces({ bindHosts: ['127.0.0.1', '10.0.0.5', '100.73.0.9'], knockRequiredHosts: ['10.0.0.5'] });
  assert.deepEqual(r.withKnock, ['10.0.0.5']);
  assert.deepEqual(r.withoutKnock, ['100.73.0.9']);
  assert.deepEqual(r.knockable, ['100.73.0.9']);
});

// #75: the Doctor check that lists instances exposed without a knock + a one-click require-knock.
const doctor = require('../src/lib/doctor');

test('checkAdbExposedWithoutKnock: ok when nothing is exposed without a knock', () => {
  const list = () => [
    { id: 'a', name: 'local', bindHosts: ['127.0.0.1'] },
    { id: 'b', name: 'gated', bindHosts: ['127.0.0.1', '10.0.0.5'], knockRequiredHosts: ['10.0.0.5'] },
  ];
  const [r] = doctor.checkAdbExposedWithoutKnock({ list });
  assert.equal(r.status, 'ok');
});

test('checkAdbExposedWithoutKnock: fails + offers a require-knock action per knockable instance', () => {
  const list = () => [
    { id: 'x', name: 'exposed', bindHosts: ['127.0.0.1', '192.168.1.50'], knockRequiredHosts: [] },
    { id: 'y', name: 'wild', bindHosts: ['0.0.0.0'], knockRequiredHosts: [] }, // listed, but not knockable
  ];
  const [r] = doctor.checkAdbExposedWithoutKnock({ list });
  assert.equal(r.status, 'fail');
  assert.match(r.detail, /exposed/);
  assert.match(r.detail, /wild/);
  assert.match(r.detail, /root on the host/);
  // one action, for the knockable instance only (the wildcard one cannot be gated)
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0].method, 'PUT');
  assert.match(r.actions[0].path, /\/instances\/x\/knock-hosts/);
  assert.deepEqual(r.actions[0].body.knockRequiredHosts, ['192.168.1.50']);
});

test('checkAdbExposedWithoutKnock: the require-knock action keeps interfaces already knocked', () => {
  const list = () => [{ id: 'z', name: 'z', bindHosts: ['127.0.0.1', '10.0.0.5', '10.0.0.6'], knockRequiredHosts: ['10.0.0.5'] }];
  const [r] = doctor.checkAdbExposedWithoutKnock({ list });
  assert.equal(r.status, 'fail'); // 10.0.0.6 is exposed without a knock
  assert.deepEqual(r.actions[0].body.knockRequiredHosts.sort(), ['10.0.0.5', '10.0.0.6']);
});
