// Coverage of instanceParams.parseResources (CPU/RAM limits, see dockerRuntime.create/
// updateResources and routes/instances.js). Pure, no Docker/child_process involved.
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseResources, parseGpuMode, parseBindHosts, DEFAULT_BIND_HOSTS, countCpus, parseKnockRequiredHosts,
  parseAdbPort,
} = require('../src/lib/instanceParams');

test('#81 parseResources: cpus (CPU quota, cores) accepts a number or decimal string in range', () => {
  assert.deepEqual(parseResources({ cpus: 2 }), { cpus: 2 });
  assert.deepEqual(parseResources({ cpus: '0.5' }), { cpus: 0.5 });
  assert.deepEqual(parseResources({ cpus: 1.25 }), { cpus: 1.25 });
  assert.deepEqual(parseResources({ cpus: '' }), {}); // blank = not given
});

test('#81 parseResources: cpus rejects out-of-range / malformed', () => {
  assert.throws(() => parseResources({ cpus: 0 }), /cpus.*between/);
  assert.throws(() => parseResources({ cpus: 0.05 }), /cpus.*between/);
  assert.throws(() => parseResources({ cpus: 100 }), /cpus.*between/);
  assert.throws(() => parseResources({ cpus: '2; rm' }), /cpus.*between/);
});

test('parseResources: empty body -> no limit at all, same behavior as before this existed', () => {
  assert.deepEqual(parseResources({}), {});
  assert.deepEqual(parseResources(), {});
});

test('parseResources: memoryMb accepts an integer or a digit-only string within bounds', () => {
  assert.deepEqual(parseResources({ memoryMb: 4096 }), { memoryMb: 4096 });
  assert.deepEqual(parseResources({ memoryMb: '2048' }), { memoryMb: 2048 });
});

test('parseResources: memoryMb rejects out-of-bounds, non-integer and non-numeric values', () => {
  assert.throws(() => parseResources({ memoryMb: 64 }), /memoryMb.*between/);
  assert.throws(() => parseResources({ memoryMb: 999999 }), /memoryMb.*between/);
  assert.throws(() => parseResources({ memoryMb: 4096.5 }), /memoryMb/);
  assert.throws(() => parseResources({ memoryMb: '4096 androidboot.x=1' }), /memoryMb/);
  assert.throws(() => parseResources({ memoryMb: 'not-a-number' }), /memoryMb/);
});

test('parseResources: cpusetCpus accepts digits/commas/hyphens, rejects anything else', () => {
  assert.deepEqual(parseResources({ cpusetCpus: '0,1,8,9' }), { cpusetCpus: '0,1,8,9' });
  assert.deepEqual(parseResources({ cpusetCpus: '0-3' }), { cpusetCpus: '0-3' });
  assert.throws(() => parseResources({ cpusetCpus: '0,1; rm -rf /' }), /cpusetCpus/);
  assert.throws(() => parseResources({ cpusetCpus: 5 }), /cpusetCpus/);
});

test('parseResources: both given at once', () => {
  assert.deepEqual(
    parseResources({ memoryMb: 4096, cpusetCpus: '0,1,8,9' }),
    { memoryMb: 4096, cpusetCpus: '0,1,8,9' },
  );
});

test('parseGpuMode: omitted/empty -> {} (the image\'s own default applies, same as before this existed)', () => {
  assert.deepEqual(parseGpuMode({}), {});
  assert.deepEqual(parseGpuMode(), {});
  assert.deepEqual(parseGpuMode({ gpuMode: '' }), {});
});

test('parseGpuMode: accepts exactly "host" or "guest"', () => {
  assert.deepEqual(parseGpuMode({ gpuMode: 'host' }), { gpuMode: 'host' });
  assert.deepEqual(parseGpuMode({ gpuMode: 'guest' }), { gpuMode: 'guest' });
});

test('parseGpuMode: rejects anything else (including a boot-cmdline injection attempt)', () => {
  assert.throws(() => parseGpuMode({ gpuMode: 'soft' }), /gpuMode/);
  assert.throws(() => parseGpuMode({ gpuMode: 'host androidboot.x=1' }), /gpuMode/);
  assert.throws(() => parseGpuMode({ gpuMode: 5 }), /gpuMode/);
});

test('parseBindHosts: omitted -> the fallback (DEFAULT_BIND_HOSTS at creation, same safe default)', () => {
  assert.deepEqual(parseBindHosts({}), DEFAULT_BIND_HOSTS);
  assert.deepEqual(parseBindHosts(), DEFAULT_BIND_HOSTS);
  assert.deepEqual(parseBindHosts({}, ['127.0.0.1', '100.73.0.50']), ['127.0.0.1', '100.73.0.50']);
});

test('parseBindHosts: accepts a non-empty array of IPv4/IPv6-looking addresses', () => {
  assert.deepEqual(parseBindHosts({ bindHosts: ['127.0.0.1'] }), ['127.0.0.1']);
  assert.deepEqual(
    parseBindHosts({ bindHosts: ['127.0.0.1', '100.73.0.50'] }),
    ['127.0.0.1', '100.73.0.50'],
  );
  assert.deepEqual(parseBindHosts({ bindHosts: ['::1'] }), ['::1']);
});

test('parseBindHosts: 0.0.0.0 (or ::) collapses the list to itself alone -- confirmed live that binding both is broken, not additive', () => {
  assert.deepEqual(parseBindHosts({ bindHosts: ['127.0.0.1', '0.0.0.0'] }), ['0.0.0.0']);
  assert.deepEqual(parseBindHosts({ bindHosts: ['100.73.0.50', '0.0.0.0', '127.0.0.1'] }), ['0.0.0.0']);
  assert.deepEqual(parseBindHosts({ bindHosts: ['::1', '::'] }), ['::']);
});

test('parseBindHosts: rejects an empty array, a non-array, and non-IP-shaped entries', () => {
  assert.throws(() => parseBindHosts({ bindHosts: [] }), /bindHosts/);
  assert.throws(() => parseBindHosts({ bindHosts: '127.0.0.1' }), /bindHosts/);
  assert.throws(() => parseBindHosts({ bindHosts: [5] }), /bindHosts/);
  assert.throws(() => parseBindHosts({ bindHosts: ['not an address'] }), /bindHosts/);
  assert.throws(() => parseBindHosts({ bindHosts: ['127.0.0.1; rm -rf /'] }), /bindHosts/);
});

test('countCpus: empty/falsy -> 0', () => {
  assert.equal(countCpus(''), 0);
  assert.equal(countCpus(null), 0);
  assert.equal(countCpus(undefined), 0);
});

test('countCpus: a flat comma list counts each distinct core once', () => {
  assert.equal(countCpus('4'), 1);
  assert.equal(countCpus('4,13'), 2);
  assert.equal(countCpus('4,13,4'), 2); // a repeated core is not double-counted
});

test('countCpus: a range expands to every core in it, inclusive', () => {
  assert.equal(countCpus('4-7'), 4);
  assert.equal(countCpus('4-7,13'), 5);
  assert.equal(countCpus('0-1,4-7,13'), 7);
});

test('countCpus: overlapping and adjacent ranges count each core once', () => {
  assert.equal(countCpus('0-3,2-5'), 6); // overlap -> 0..5
  assert.equal(countCpus('0-3,4-7'), 8); // adjacent -> 0..7
  assert.equal(countCpus('5-7,0-1'), 5); // out of order
  assert.equal(countCpus('2-2'), 1);
});

test('GHSA-89hw L-08: countCpus does NOT enumerate -- a huge range is counted arithmetically, not spun', () => {
  // The whole point: a billions-wide range must return instantly (interval math), never build a
  // multi-billion-element Set. If this ever regresses to enumeration the test run hangs / OOMs.
  const t = process.hrtime.bigint();
  assert.equal(countCpus('0-2000000000'), 2000000001);
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  assert.ok(ms < 50, `countCpus should be ~instant, took ${ms}ms`);
});

test('GHSA-89hw L-08: parseResources bounds cpusetCpus magnitude (no DoS via a giant range)', () => {
  assert.throws(() => parseResources({ cpusetCpus: '0-2000000000' }), /core index must be/);
  assert.throws(() => parseResources({ cpusetCpus: `0-${'9'.repeat(60)}` }), /core index must be/);
  assert.throws(() => parseResources({ cpusetCpus: '5000' }), /core index must be/);
  assert.throws(() => parseResources({ cpusetCpus: '3-0' }), /backwards/);
  assert.deepEqual(parseResources({ cpusetCpus: '0-4095' }), { cpusetCpus: '0-4095' }); // ceiling is allowed
});

test('GHSA-89hw L-07: defaultMemoryMb = max(3GB, 25% host), clamped to MEMORY_MB_LIMITS', () => {
  const { defaultMemoryMb } = require('../src/lib/instanceParams');
  assert.equal(defaultMemoryMb(8000), 3072); // 25% = 2000 < 3GB floor
  assert.equal(defaultMemoryMb(32000), 8000); // 25% = 8000 > floor
  assert.equal(defaultMemoryMb(400000), 65536); // 25% = 100000 -> clamped to max
  assert.equal(defaultMemoryMb(0), 3072); // host unknown -> floor
  assert.equal(defaultMemoryMb(undefined), 3072);
});

test('GHSA-89hw L-07: defaultCpus leaves 2 cores for the host, clamped, null on a tiny host', () => {
  const { defaultCpus } = require('../src/lib/instanceParams');
  assert.equal(defaultCpus(16), 14);
  assert.equal(defaultCpus(100), 64); // clamped to the cpus ceiling
  assert.equal(defaultCpus(2), null); // too small to throttle
  assert.equal(defaultCpus(1), null);
  assert.equal(defaultCpus(0), null);
});

test('GHSA-89hw L-07: resolveResourceDefaults fills only what the operator did not choose', () => {
  const { resolveResourceDefaults } = require('../src/lib/instanceParams');
  const host = { hostMb: 32000, hostCpus: 16 };
  assert.deepEqual(resolveResourceDefaults({}, host), { memoryMb: 8000, cpus: 14 });
  assert.deepEqual(resolveResourceDefaults({ memoryMb: 4096 }, host), { memoryMb: 4096, cpus: 14 });
  assert.deepEqual(resolveResourceDefaults({ memoryMb: 4096, cpus: 2 }, host), { memoryMb: 4096, cpus: 2 });
  // tiny host: memory still floors to 3 GB, CPU left unthrottled
  assert.deepEqual(resolveResourceDefaults({}, { hostMb: 4000, hostCpus: 2 }), { memoryMb: 3072 });
});

test('GHSA-89hw L-06: assertNetworkExposureAllowed allows loopback-only regardless of auth', () => {
  const { assertNetworkExposureAllowed } = require('../src/lib/instanceParams');
  assert.doesNotThrow(() => assertNetworkExposureAllowed(['127.0.0.1'], { authMode: 'none', userCount: 0 }));
  assert.doesNotThrow(() => assertNetworkExposureAllowed(['::1'], { authMode: 'none', userCount: 0 }));
  assert.doesNotThrow(() => assertNetworkExposureAllowed(['127.0.0.1', '::1'], { authMode: 'none', userCount: 0 }));
});

test('GHSA-89hw L-06: a non-loopback bind is refused under auth=none', () => {
  const { assertNetworkExposureAllowed } = require('../src/lib/instanceParams');
  assert.throws(() => assertNetworkExposureAllowed(['100.73.0.22'], { authMode: 'none', userCount: 5 }), /authentication is off/);
  assert.throws(() => assertNetworkExposureAllowed(['0.0.0.0'], { authMode: 'none', userCount: 5 }), /authentication is off/);
});

test('GHSA-89hw L-06: a non-loopback bind needs at least one account even with auth on', () => {
  const { assertNetworkExposureAllowed } = require('../src/lib/instanceParams');
  assert.throws(() => assertNetworkExposureAllowed(['100.73.0.22'], { authMode: 'local', userCount: 0 }), /at least one user account/);
  assert.doesNotThrow(() => assertNetworkExposureAllowed(['100.73.0.22'], { authMode: 'local', userCount: 1 }));
  assert.doesNotThrow(() => assertNetworkExposureAllowed(['100.73.0.22', '127.0.0.1'], { authMode: 'both', userCount: 2 }));
});

test('parseKnockRequiredHosts: omitted -> the fallback (nothing gated, same as before this existed)', () => {
  assert.deepEqual(parseKnockRequiredHosts({}, ['127.0.0.1', '100.73.0.50']), []);
  assert.deepEqual(parseKnockRequiredHosts({}, ['127.0.0.1', '100.73.0.50'], ['100.73.0.50']), ['100.73.0.50']);
});

test('parseKnockRequiredHosts: accepts a subset of this instance\'s own bindHosts', () => {
  const bindHosts = ['127.0.0.1', '100.73.0.50', '203.0.113.9'];
  assert.deepEqual(
    parseKnockRequiredHosts({ knockRequiredHosts: ['100.73.0.50'] }, bindHosts),
    ['100.73.0.50'],
  );
  assert.deepEqual(
    parseKnockRequiredHosts({ knockRequiredHosts: ['100.73.0.50', '203.0.113.9'] }, bindHosts).sort(),
    ['100.73.0.50', '203.0.113.9'],
  );
  assert.deepEqual(parseKnockRequiredHosts({ knockRequiredHosts: [] }, bindHosts), []);
});

test('parseKnockRequiredHosts: rejects an address this instance is not bound to, and dedupes', () => {
  const bindHosts = ['127.0.0.1', '100.73.0.50'];
  assert.throws(() => parseKnockRequiredHosts({ knockRequiredHosts: ['203.0.113.9'] }, bindHosts), /not bound to/);
  assert.throws(() => parseKnockRequiredHosts({ knockRequiredHosts: [5] }, bindHosts), /not bound to/);
  assert.deepEqual(
    parseKnockRequiredHosts({ knockRequiredHosts: ['100.73.0.50', '100.73.0.50'] }, bindHosts),
    ['100.73.0.50'],
  );
});

test('parseKnockRequiredHosts: never allows localhost or the wildcard, even if somehow bound', () => {
  assert.throws(
    () => parseKnockRequiredHosts({ knockRequiredHosts: ['127.0.0.1'] }, ['127.0.0.1']),
    /localhost and the wildcard/,
  );
  assert.throws(
    () => parseKnockRequiredHosts({ knockRequiredHosts: ['0.0.0.0'] }, ['0.0.0.0']),
    /localhost and the wildcard/,
  );
  assert.throws(
    () => parseKnockRequiredHosts({ knockRequiredHosts: ['::1'] }, ['::1']),
    /localhost and the wildcard/,
  );
  assert.throws(
    () => parseKnockRequiredHosts({ knockRequiredHosts: ['::'] }, ['::']),
    /localhost and the wildcard/,
  );
});

test('parseAdbPort: omitted -> the fallback (undefined at creation = auto-allocate, the instance\'s own current port when editing)', () => {
  assert.equal(parseAdbPort({}), undefined);
  assert.equal(parseAdbPort({}, 5800), 5800);
  assert.equal(parseAdbPort({ adbPort: '' }, 5800), 5800);
});

test('parseAdbPort: accepts an integer or a digit-only string within 1-65535', () => {
  assert.equal(parseAdbPort({ adbPort: 5800 }), 5800);
  assert.equal(parseAdbPort({ adbPort: '5800' }), 5800);
});

test('parseAdbPort: rejects out-of-range, non-integer and malformed values', () => {
  assert.throws(() => parseAdbPort({ adbPort: 0 }), /between 1 and 65535/);
  assert.throws(() => parseAdbPort({ adbPort: 65536 }), /between 1 and 65535/);
  assert.throws(() => parseAdbPort({ adbPort: 1.5 }), /between 1 and 65535/);
  assert.throws(() => parseAdbPort({ adbPort: 'abc' }), /between 1 and 65535/);
  assert.throws(() => parseAdbPort({ adbPort: '5555 extra' }), /between 1 and 65535/);
});

test('GHSA-89hw L-07 overcommit: hostMemoryHeadroomMb = max(2GB, 10% host)', () => {
  const ip = require('../src/lib/instanceParams');
  assert.equal(ip.hostMemoryHeadroomMb(16384), 2048);   // 10% = 1638 < 2048 -> floor is 2GB
  assert.equal(ip.hostMemoryHeadroomMb(62155), 6215);   // 10% = 6215 > 2048
  assert.equal(ip.hostMemoryHeadroomMb(0), 2048);        // unknown host -> still the 2GB floor
});

test('GHSA-89hw L-07 overcommit: assertWithinHostMemory rejects a sum over host RAM minus headroom', () => {
  const ip = require('../src/lib/instanceParams');
  // 16GB host, headroom 2GB -> budget 14GB. 10GB running + a second 10GB = 20GB > 14GB -> reject.
  assert.throws(
    () => ip.assertWithinHostMemory({ runningMemoryMb: 10240, newMemoryMb: 10240, hostMb: 16384 }),
    (e) => e.httpStatus === 409 && /Not enough host memory/.test(e.message),
  );
  // One 10GB instance on a 16GB host fits (10GB <= 14GB budget).
  assert.doesNotThrow(() => ip.assertWithinHostMemory({ runningMemoryMb: 0, newMemoryMb: 10240, hostMb: 16384 }));
  // Exactly at the budget is allowed; one MB over is not.
  assert.doesNotThrow(() => ip.assertWithinHostMemory({ runningMemoryMb: 4096, newMemoryMb: 10240, hostMb: 16384 }));
  assert.throws(() => ip.assertWithinHostMemory({ runningMemoryMb: 4097, newMemoryMb: 10240, hostMb: 16384 }), /Not enough host memory/);
});

test('GHSA-89hw L-07 overcommit: assertWithinHostMemory fails open on an unknown host total', () => {
  const ip = require('../src/lib/instanceParams');
  // hostMb 0/undefined -> never block (a bad os.totalmem() read must not wall off every start).
  assert.doesNotThrow(() => ip.assertWithinHostMemory({ runningMemoryMb: 999999, newMemoryMb: 999999, hostMb: 0 }));
  assert.doesNotThrow(() => ip.assertWithinHostMemory({ runningMemoryMb: 999999, newMemoryMb: 999999 }));
});
