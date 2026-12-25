// #39: optional swap per instance -- parsing, the memory-limit requirement, what Android sees in
// /proc/meminfo, and Doctor's check against the host's swap.
const test = require('node:test');
const assert = require('node:assert/strict');
const instanceParams = require('../src/lib/instanceParams');
const meminfoFix = require('../src/lib/meminfoFix');
const { checkHostMemory } = require('../src/lib/doctor');

test('swapMb: integer 0..65536, optional', () => {
  assert.deepEqual(instanceParams.parseResources({ memoryMb: 4096, swapMb: 2048 }), { memoryMb: 4096, swapMb: 2048 });
  assert.deepEqual(instanceParams.parseResources({ swapMb: '0' }), { swapMb: 0 });
  assert.deepEqual(instanceParams.parseResources({ swapMb: '' }), {});
  for (const bad of [-1, 65537, 1.5, 'abc', '1e3', true]) {
    assert.throws(() => instanceParams.parseResources({ swapMb: bad }), /swapMb/, String(bad));
  }
});

test('swap needs a memory limit', () => {
  assert.throws(() => instanceParams.assertSwapHasLimit(null, 1024), /memory limit/);
  assert.doesNotThrow(() => instanceParams.assertSwapHasLimit(null, 0));
  assert.doesNotThrow(() => instanceParams.assertSwapHasLimit(4096, 1024));
});

test('meminfo shows the instance swap to Android, and none by default', () => {
  const field = (text, name) => Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, 'm'))[1]);
  const none = meminfoFix.render({ totalKb: 4194304, freeKb: 1000, cachedKb: 0 });
  assert.equal(field(none, 'SwapTotal'), 0);
  assert.equal(field(none, 'SwapFree'), 0);
  const some = meminfoFix.render({ totalKb: 4194304, freeKb: 1000, cachedKb: 0, swapTotalKb: 2097152, swapFreeKb: 1048576 });
  assert.equal(field(some, 'SwapTotal'), 2097152);
  assert.equal(field(some, 'SwapFree'), 1048576);
  const over = meminfoFix.render({ totalKb: 1024, freeKb: 0, cachedKb: 0, swapTotalKb: 100, swapFreeKb: 500 });
  assert.equal(field(over, 'SwapFree'), 100); // never more free than total
});

test('Doctor: swap given to instances against the host swap', async () => {
  const base = { isRunning: () => true, headroomMb: () => 384, hostMb: () => 64000 };
  const inst = (memoryMb, swapMb) => ({ containerId: 'c', memoryMb, swapMb });
  const ok = await checkHostMemory({ ...base, hostSwapMb: () => 8192, instances: () => [inst(4096, 2048), inst(4096, 0)] });
  assert.equal(ok.status, 'ok');
  assert.match(ok.detail, /Swap: 2048 MB/);
  const noSwap = await checkHostMemory({ ...base, hostSwapMb: () => 0, instances: () => [inst(4096, 2048)] });
  assert.equal(noSwap.status, 'warn');
  assert.match(noSwap.detail, /no swap/);
  const short = await checkHostMemory({ ...base, hostSwapMb: () => 1024, instances: () => [inst(4096, 2048)] });
  assert.equal(short.status, 'warn');
  const without = await checkHostMemory({ ...base, hostSwapMb: () => 0, instances: () => [inst(4096, 0)] });
  assert.equal(without.status, 'ok');
  assert.doesNotMatch(without.detail, /Swap/);
});
