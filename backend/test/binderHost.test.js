'use strict';

// #71 piece 4 (mover 2) -- the helper-side binder node reader, injected fs.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBinderHost } = require('../../helper/binderHost');

function fsWith(nodes) {
  // nodes: { "/dev/binder3": 0o20666, ... }; absent paths throw ENOENT.
  return {
    statSync: (p) => { if (!(p in nodes)) { const e = new Error('ENOENT'); throw e; } return { mode: nodes[p] }; },
  };
}

test('check reports existence and world-accessibility per node', () => {
  const rt = createBinderHost({ fs: fsWith({ '/dev/binder3': 0o20666, '/dev/binder4': 0o20600 }) });
  const { nodes } = rt.check({ paths: ['/dev/binder3', '/dev/binder4', '/dev/binder5'] });
  assert.deepEqual(nodes, [
    { path: '/dev/binder3', exists: true, worldAccessible: true },
    { path: '/dev/binder4', exists: true, worldAccessible: false },
    { path: '/dev/binder5', exists: false, worldAccessible: true }, // missing -> accessible, reported by exists
  ]);
});

test('check refuses a path that is not a binder device node', () => {
  const rt = createBinderHost({ fs: fsWith({}) });
  for (const bad of ['/etc/passwd', '/dev/sda', '/dev/binder3; rm', '../dev/binder']) {
    assert.throws(() => rt.check({ paths: [bad] }), (e) => e.code === 'BINDER_BAD_REQUEST', bad);
  }
});

test('check accepts the three node families with and without a numeric suffix', () => {
  const rt = createBinderHost({ fs: fsWith({ '/dev/binder': 0o20666, '/dev/hwbinder2': 0o20666, '/dev/vndbinder10': 0o20600 }) });
  const { nodes } = rt.check({ paths: ['/dev/binder', '/dev/hwbinder2', '/dev/vndbinder10'] });
  assert.equal(nodes.length, 3);
  assert.equal(nodes[2].worldAccessible, false);
});
