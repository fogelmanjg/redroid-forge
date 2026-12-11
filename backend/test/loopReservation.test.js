// #70 loopReservation: which loop minors an unprivileged instance may use.
const test = require('node:test');
const assert = require('node:assert/strict');
const loop = require('../src/lib/loopReservation');

test('firstFree returns the lowest N minors not in use (apexd grabs lowest-free)', () => {
  // 0..251 in use (like the real host where losetup -f was /dev/loop252)
  const inUse = Array.from({ length: 252 }, (_, i) => i);
  const free = loop.firstFree(36, inUse);
  assert.equal(free.length, 36);
  assert.equal(free[0], 252);
  assert.equal(free[35], 287);
});

test('firstFree skips holes in the middle', () => {
  const inUse = [0, 1, 3]; // 2 and 4.. are free
  assert.deepEqual(loop.firstFree(4, inUse), [2, 4, 5, 6]);
});

test('firstFree on an empty host starts at 0', () => {
  assert.deepEqual(loop.firstFree(3, []), [0, 1, 2]);
});

test('deviceRules formats block-major-7 cgroup rules', () => {
  assert.deepEqual(loop.deviceRules([252, 253]), ['b 7:252 rmw', 'b 7:253 rmw']);
});

test('reserve composes the scan, firstFree and deviceRules; apexd grabs a subset', () => {
  const inUse = Array.from({ length: 252 }, (_, i) => i);
  const { minors, rules } = loop.reserve({ count: 48, readInUse: () => inUse });
  assert.equal(minors.length, 48);
  assert.equal(minors[0], 252);
  assert.equal(rules[0], 'b 7:252 rmw');
  // the 36 apexd actually needs are the first 36 of the reserved set -> all allowed
  const apexdGrabs = loop.firstFree(36, inUse);
  assert.ok(apexdGrabs.every((n) => minors.includes(n)), 'every minor apexd grabs is allowed');
});
