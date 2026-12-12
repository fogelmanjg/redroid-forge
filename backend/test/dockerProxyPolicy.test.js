'use strict';

// #71 piece 2 -- the pure Docker-proxy policy. Step 1 covers the ownership label scheme the forge
// stamps and the proxy checks; later steps add the endpoint allowlist + create-spec validators here.
const test = require('node:test');
const assert = require('node:assert/strict');
const policy = require('../src/lib/dockerProxyPolicy');

test('ownerLabels stamps the owned marker + role, and merges extras without dropping them', () => {
  assert.deepEqual(policy.ownerLabels('instance'), {
    'redroid-forge.owned': '1',
    'redroid-forge.role': 'instance',
  });
  const withExtra = policy.ownerLabels('vaapi-daemon', { 'redroid-forge.vaapi.owner': 'abc' });
  assert.equal(withExtra['redroid-forge.owned'], '1');
  assert.equal(withExtra['redroid-forge.role'], 'vaapi-daemon');
  assert.equal(withExtra['redroid-forge.vaapi.owner'], 'abc');
});

test('ownerLabels rejects an unknown role (typo explodes, does not mislabel)', () => {
  assert.throws(() => policy.ownerLabels('privileged'), /unknown redroid-forge container role/);
});

test('isOwned is true only for the exact owned marker', () => {
  assert.equal(policy.isOwned({ 'redroid-forge.owned': '1' }), true);
  assert.equal(policy.isOwned({ 'redroid-forge.role': 'instance' }), false); // role alone is not ownership
  assert.equal(policy.isOwned({ 'redroid-forge.owned': 'yes' }), false); // only '1' counts
  assert.equal(policy.isOwned({}), false);
  assert.equal(policy.isOwned(null), false);
  assert.equal(policy.isOwned(undefined), false);
});

test('every role the forge stamps is allowed by ownerLabels', () => {
  for (const role of policy.ROLES) {
    assert.equal(policy.ownerLabels(role)['redroid-forge.role'], role);
  }
});
