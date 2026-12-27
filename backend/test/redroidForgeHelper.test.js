// #71 helper daemon: the CLOSED, self-validating op surface (apply-limits / load-apparmor / ping).
const test = require('node:test');
const assert = require('node:assert/strict');
const helper = require('../../helper/redroid-forge-helper');
const videoMemory = require('../src/lib/videoMemory');
const dockerProxyPolicy = require('../src/lib/dockerProxyPolicy');

test('handle rejects an unknown op without throwing', async () => {
  const resp = await helper.handle(JSON.stringify({ op: 'rm-rf' }));
  assert.equal(resp.ok, false);
  assert.match(resp.error, /unknown op/);
});

test('handle rejects malformed JSON', async () => {
  const resp = await helper.handle('{not json');
  assert.equal(resp.ok, false);
  assert.match(resp.error, /malformed/);
});

test('apply-limits refuses a non-hex / dashed sandboxId (no write happens)', async () => {
  const writes = [];
  await assert.rejects(
    helper.applyLimits({ sandboxId: 'abc-123' }, { writeFile: (p, v) => { writes.push([p, v]); } }),
    /sandboxId/,
  );
  assert.equal(writes.length, 0);
});

test('apply-limits refuses an out-of-range memoryMb', async () => {
  await assert.rejects(helper.applyLimits({ sandboxId: 'deadbeef', memoryMb: 5 }, { writeFile: async () => {} }), /memoryMb/);
  await assert.rejects(helper.applyLimits({ sandboxId: 'deadbeef', memoryMb: 999999 }, { writeFile: async () => {} }), /memoryMb/);
});

test('apply-limits refuses a bad cpuset string', async () => {
  await assert.rejects(helper.applyLimits({ sandboxId: 'deadbeef', cpusetCpus: '0; rm' }, { writeFile: async () => {} }), /cpusetCpus/);
});

test('apply-limits writes the right cgroup-v2 files on the right slice', async () => {
  const writes = {};
  const res = await helper.applyLimits(
    { sandboxId: 'cab6963b', memoryMb: 4096, swapMb: 0, cpusetCpus: '4,5' },
    { writeFile: async (p, v) => { writes[p] = v; } },
  );
  const base = '/sys/fs/cgroup/redroid.slice/redroid-forge.slice/redroid-forge-cab6963b.slice';
  assert.equal(res.ok === undefined ? res.slicePath : res.slicePath, base);
  assert.equal(writes[`${base}/memory.max`], String(videoMemory.containerLimitMb(4096) * 1024 * 1024));
  assert.equal(writes[`${base}/memory.swap.max`], '0');
  assert.equal(writes[`${base}/cpuset.cpus`], '4,5');
});

test('#81 apply-limits writes cpu.max from cpus, and validates its shape', async () => {
  const writes = {};
  const res = await helper.applyLimits(
    { sandboxId: 'cab6963b', cpus: 2 },
    { writeFile: async (p, v) => { writes[p] = v; } },
  );
  assert.equal(writes[`${res.slicePath}/cpu.max`], '200000 100000');
});

test('#81 apply-limits rejects an out-of-range cpus', async () => {
  await assert.rejects(helper.applyLimits({ sandboxId: 'cab6963b', cpus: 0 }, { writeFile: async () => {} }), /cpus/);
  await assert.rejects(helper.applyLimits({ sandboxId: 'cab6963b', cpus: 999 }, { writeFile: async () => {} }), /cpus/);
  await assert.rejects(helper.applyLimits({ sandboxId: 'cab6963b', cpus: '2' }, { writeFile: async () => {} }), /cpus/); // must be a number, not a string
});

test('load-apparmor runs apparmor_parser -r on the profile file and reports the strict profile', async () => {
  const calls = [];
  const res = await helper.loadApparmor({}, { run: async (file, args) => { calls.push([file, args]); } });
  assert.deepEqual(res.loaded, helper.APPARMOR_PROFILES);
  // since 1.6.16 there is a single profile (the retired -setup profile is gone)
  assert.deepEqual(res.loaded, ['redroid-forge-instance']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'apparmor_parser');
  assert.ok(calls[0][1].includes('-r'));
  assert.ok(calls[0][1].some((a) => a.endsWith('redroid-forge-instance.apparmor')));
});

test('ping returns the version', async () => {
  const resp = await helper.handle(JSON.stringify({ op: 'ping' }));
  assert.equal(resp.ok, true);
  assert.equal(resp.version, helper.VERSION);
});

// --- #71 firewall ops: re-validation surface + dispatch (runtime injected, no real iptables) ---

function fakeFwRuntime() {
  const calls = [];
  return {
    calls,
    ensureDaemon: async (range) => { calls.push(['ensureDaemon', range]); return { running: true }; },
    requireKnock: async (...a) => { calls.push(['requireKnock', ...a]); },
    unrequireKnock: async (...a) => { calls.push(['unrequireKnock', ...a]); },
    openAdb: async (c, h, p, s, secs) => { calls.push(['openAdb', c, h, p, s, secs]); return { open: true, sourceIp: s, openUntil: 123 }; },
    getState: (h, p) => { calls.push(['getState', h, p]); return { open: false }; },
    detectForeign: async () => { calls.push(['detectForeign']); return ['foreign-line']; },
    detectBypassing: async (c) => { calls.push(['detectBypassing', c]); return ['bypass-line']; },
  };
}

test('fw-require-knock: valid target reaches the runtime; 127.0.0.1 is a real host IP', async () => {
  const rt = fakeFwRuntime();
  await helper.fwRequireKnock({ containerIp: '172.18.0.9', hostIp: '127.0.0.1', port: 5560 }, { runtime: rt });
  assert.deepEqual(rt.calls[0], ['requireKnock', '172.18.0.9', '127.0.0.1', 5560]);
});

test('fw ops reject a port outside the helper ADB range (never the forge\'s word)', async () => {
  const rt = fakeFwRuntime();
  await assert.rejects(helper.fwRequireKnock({ containerIp: '172.18.0.9', hostIp: '127.0.0.1', port: 22 }, { runtime: rt }),
    (e) => e.code === 'FW_BAD_REQUEST');
  assert.equal(rt.calls.length, 0); // nothing reached the runtime
});

test('fw ops reject a hostIp that is not a real interface address', async () => {
  const rt = fakeFwRuntime();
  await assert.rejects(helper.fwRequireKnock({ containerIp: '172.18.0.9', hostIp: '203.0.113.7', port: 5560 }, { runtime: rt }),
    (e) => e.code === 'FW_BAD_REQUEST');
  assert.equal(rt.calls.length, 0);
});

test('fw-open-adb validates sourceIp + seconds and forwards them', async () => {
  const rt = fakeFwRuntime();
  const r = await helper.fwOpenAdb({ containerIp: '172.18.0.9', hostIp: '127.0.0.1', port: 5560, sourceIp: '10.0.0.5', seconds: 90 }, { runtime: rt });
  assert.deepEqual(rt.calls[0], ['openAdb', '172.18.0.9', '127.0.0.1', 5560, '10.0.0.5', 90]);
  assert.equal(r.state.open, true);
  await assert.rejects(helper.fwOpenAdb({ containerIp: '172.18.0.9', hostIp: '127.0.0.1', port: 5560, sourceIp: 'nope', seconds: 90 }, { runtime: rt }),
    (e) => e.code === 'FW_BAD_REQUEST');
});

test('fwknopd-ensure clamps the requested range to the helper allowed range', async () => {
  const rt = fakeFwRuntime();
  const r = await helper.fwknopdEnsure({ start: 1, end: 70000 }, { runtime: rt }); // absurd range
  const allowed = helper.helperAdbRange();
  assert.deepEqual(r.range, allowed); // clamped to intersection
  assert.deepEqual(rt.calls[0], ['ensureDaemon', allowed]);
});

test('fwknopd-ensure warns on a PARTIAL clamp but not on an in-range request', async () => {
  const allowed = helper.helperAdbRange(); // 5555-5595 by default
  // forge range extends past the helper's end -> partial clamp -> loud warning naming the gap.
  let msgs = [];
  const rt1 = fakeFwRuntime();
  await helper.fwknopdEnsure({ start: allowed.start, end: allowed.end + 110 }, { runtime: rt1, log: (m) => msgs.push(m) });
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /NOT gated|REDROID_FORGE_HELPER_ADB_RANGE/);
  // fully inside the allowed range -> no warning.
  msgs = [];
  const rt2 = fakeFwRuntime();
  await helper.fwknopdEnsure({ start: allowed.start + 1, end: allowed.end - 1 }, { runtime: rt2, log: (m) => msgs.push(m) });
  assert.equal(msgs.length, 0);
});

test('fw detectors forward through the runtime', async () => {
  const rt = fakeFwRuntime();
  assert.deepEqual((await helper.fwDetectForeign({}, { runtime: rt })).foreign, ['foreign-line']);
  assert.deepEqual((await helper.fwDetectBypassing({ containerIp: '172.18.0.9' }, { runtime: rt })).bypassing, ['bypass-line']);
});

test('handle maps a firewall FW_BAD_REQUEST to a clean bad-request reply (uses the real singleton, bad value rejected before any iptables)', async () => {
  const resp = await helper.handle(JSON.stringify({ op: 'fw-require-knock', containerIp: '172.18.0.9', hostIp: '127.0.0.1', port: 22 }));
  assert.equal(resp.ok, false);
  assert.match(resp.error, /ADB range/);
});

test('helperAdbRange defaults to 5555-5595', () => {
  const prev = process.env.REDROID_FORGE_HELPER_ADB_RANGE;
  try {
    delete process.env.REDROID_FORGE_HELPER_ADB_RANGE;
    assert.deepEqual(helper.helperAdbRange(), { start: 5555, end: 5595 });
    process.env.REDROID_FORGE_HELPER_ADB_RANGE = '6000-6010';
    assert.deepEqual(helper.helperAdbRange(), { start: 6000, end: 6010 });
  } finally {
    if (prev === undefined) delete process.env.REDROID_FORGE_HELPER_ADB_RANGE; else process.env.REDROID_FORGE_HELPER_ADB_RANGE = prev;
  }
});

// GHSA-pwxr: the helper writes the instance meminfo file (the forge no longer can -- its dir is
// root-owned) so a compromised forge cannot plant a symlink in the bind source and win a TOCTOU.
// The helper re-validates the volume name (never trusts the caller) and writes atomically.
test('meminfo-write refuses a volume name that could escape the dir (no fs op happens)', async () => {
  for (const bad of ['../etc', 'a/b', '', '.hidden', 'PathOnHo\u017ft', 'x'.repeat(200)]) {
    const calls = [];
    const mockFs = { mkdirSync: () => calls.push('m'), writeFileSync: () => calls.push('w'), renameSync: () => calls.push('r') };
    await assert.rejects(helper.meminfoWrite({ volumeName: bad, content: 'x' }, { fs: mockFs }), /invalid meminfo volume/);
    assert.deepEqual(calls, []);
  }
});

test('meminfo-write refuses non-string or oversized content', async () => {
  const mockFs = { mkdirSync() {}, writeFileSync() {}, renameSync() {} };
  await assert.rejects(helper.meminfoWrite({ volumeName: 'redroid-forge-x', content: 123 }, { fs: mockFs }), /invalid meminfo content/);
  await assert.rejects(helper.meminfoWrite({ volumeName: 'redroid-forge-x', content: 'a'.repeat(5000) }, { fs: mockFs }), /invalid meminfo content/);
});

test('meminfo-write writes the final file IN PLACE (open w/o O_TRUNC, write, ftruncate -- no rename, no empty window)', async () => {
  const ops = [];
  let stored = null;
  const mockFs = {
    constants: { O_WRONLY: 1, O_CREAT: 64 },
    mkdirSync: (p) => ops.push(['mkdir', p]),
    openSync: (p, flags) => { ops.push(['open', p, flags]); return 7; },
    writeSync: (fd, buf, off, len, pos) => { ops.push(['write', fd, len, pos]); stored = buf.toString('utf8'); return len; },
    ftruncateSync: (fd, len) => ops.push(['ftruncate', fd, len]),
    closeSync: (fd) => ops.push(['close', fd]),
    renameSync: (a, b) => ops.push(['rename', a, b]),
    writeFileSync: (p) => ops.push(['writeFileSync', p]), // the O_TRUNC path -- must NOT be used
  };
  const res = await helper.meminfoWrite({ volumeName: 'redroid-forge-cap', content: 'MemTotal: 1 kB\n' }, { fs: mockFs });
  assert.match(res.path, /\/redroid-forge-cap\/meminfo$/);
  const kinds = ops.map((o) => o[0]);
  assert.deepEqual(kinds, ['mkdir', 'open', 'write', 'ftruncate', 'close']);
  const open = ops.find((o) => o[0] === 'open');
  assert.match(open[1], /\/redroid-forge-cap\/meminfo$/); // opens the FINAL file directly (same inode)
  assert.equal(open[2] & mockFs.constants.O_WRONLY ? true : false, true); // no O_TRUNC
  assert.equal(stored, 'MemTotal: 1 kB\n');
  const ftrunc = ops.find((o) => o[0] === 'ftruncate');
  assert.equal(ftrunc[2], Buffer.byteLength('MemTotal: 1 kB\n')); // trim any stale tail to the new length
  assert.ok(!ops.some((o) => o[0] === 'rename'), 'no rename -- the inode must stay put for the bind');
  assert.ok(!ops.some((o) => o[0] === 'writeFileSync'), 'no O_TRUNC write -- it would blank the file for a concurrent reader');
});

test('video-session-scan returns the host-side scan SCOPED to owned containers (R-02)', async () => {
  const mine = 'a'.repeat(64);
  const theirs = 'b'.repeat(64);
  const servers = [
    { key: '9:7', pid: 9, containerId: mine, startedMs: 1, scid: null },
    { key: '8:6', pid: 8, containerId: theirs, startedMs: 2, scid: null }, // another forge/host container
  ];
  const res = await helper.videoSessionScan({}, { scan: () => servers, ownedIds: new Set([mine]) });
  assert.deepEqual(res, { servers: [servers[0]] }); // the non-owned session is filtered out host-side
});

test('instance-mem-stats / instance-app-memory: owned container -> read on the canonical id (R-02)', async () => {
  const id = 'c'.repeat(64);
  const inspected = JSON.stringify([{ Id: id, Name: '/redroid-x', Config: { Labels: dockerProxyPolicy.ownerLabels('instance', { owner: 'dev' }) } }]);
  const run = async (f, a) => { assert.equal(f, 'docker'); assert.equal(a[0], 'inspect'); return inspected; };
  let memId = null; let appId = null;
  const m = await helper.instanceMemStats({ container: id }, { ownerId: 'dev', run, runtime: { memStats: async (cid) => { memId = cid; return { currentBytes: 1 }; } } });
  assert.equal(memId, id); // canonical id from inspect, so the scope check can tie to it
  assert.deepEqual(m, { stats: { currentBytes: 1 } });
  const a = await helper.instanceAppMemory({ container: id }, { ownerId: 'dev', run, runtime: { collect: async (cid) => { appId = cid; return { running: true }; } } });
  assert.equal(appId, id);
  assert.deepEqual(a, { running: true });
});

test('instance-mem-stats / instance-app-memory: a container this forge does NOT own is refused (R-02)', async () => {
  const id = 'd'.repeat(64);
  const inspected = JSON.stringify([{ Id: id, Name: '/other', Config: { Labels: dockerProxyPolicy.ownerLabels('instance', { owner: 'other-forge' }) } }]);
  const deps = {
    ownerId: 'dev',
    run: async () => inspected,
    runtime: { memStats: async () => { throw new Error('must not read a non-owned container'); }, collect: async () => { throw new Error('must not read a non-owned container'); } },
  };
  await assert.rejects(helper.instanceMemStats({ container: id }, deps), /not owned by this forge/);
  await assert.rejects(helper.instanceAppMemory({ container: id }, deps), /not owned by this forge/);
  // and surfaced as a clean 4xx (OWNERSHIP_DENIED) by handle(), not a generic "op failed"
  const resp = await helper.handle(JSON.stringify({ op: 'instance-app-memory', container: id }));
  assert.equal(resp.ok, false);
});

test('instance-mem-pressure: owned container -> memPressure on the canonical id (R-02)', async () => {
  const id = 'c'.repeat(64);
  const inspected = JSON.stringify([{ Id: id, Name: '/redroid-x', Config: { Labels: dockerProxyPolicy.ownerLabels('instance', { owner: 'dev' }) } }]);
  const run = async (f, a) => { assert.equal(f, 'docker'); assert.equal(a[0], 'inspect'); return inspected; };
  let seen = null;
  const r = await helper.instanceMemPressure({ container: id }, {
    ownerId: 'dev', run,
    runtime: { memPressure: async (cid) => { seen = cid; return { currentBytes: 2, limitBytes: 4, pressureSome10: 3, pressureFull10: 1 }; } },
  });
  assert.equal(seen, id); // canonical id from inspect
  assert.deepEqual(r, { pressure: { currentBytes: 2, limitBytes: 4, pressureSome10: 3, pressureFull10: 1 } });
});

test('instance-mem-pressure: a container this forge does NOT own is refused (R-02)', async () => {
  const id = 'd'.repeat(64);
  const inspected = JSON.stringify([{ Id: id, Name: '/other', Config: { Labels: dockerProxyPolicy.ownerLabels('instance', { owner: 'other-forge' }) } }]);
  await assert.rejects(helper.instanceMemPressure({ container: id }, {
    ownerId: 'dev', run: async () => inspected,
    runtime: { memPressure: async () => { throw new Error('must not read a non-owned container'); } },
  }), /not owned by this forge/);
});

test('instance-health-snapshot: owned-only on the canonical id (pre-existing R-02 gap, closed in the same pass)', async () => {
  const id = 'e'.repeat(64);
  const owned = JSON.stringify([{ Id: id, Name: '/redroid-y', Config: { Labels: dockerProxyPolicy.ownerLabels('instance', { owner: 'dev' }) } }]);
  let snapId = null;
  const ok = await helper.instanceHealthSnapshot({ container: id, adbPort: 5700 }, {
    ownerId: 'dev', run: async () => owned, runtime: { snapshot: async ({ containerId }) => { snapId = containerId; return { mem: { oomKills: 0 } }; } },
  });
  assert.equal(snapId, id);
  assert.deepEqual(ok, { snapshot: { mem: { oomKills: 0 } } });
  const other = JSON.stringify([{ Id: id, Name: '/x', Config: { Labels: dockerProxyPolicy.ownerLabels('instance', { owner: 'other-forge' }) } }]);
  await assert.rejects(
    helper.instanceHealthSnapshot({ container: id }, { ownerId: 'dev', run: async () => other, runtime: { snapshot: async () => { throw new Error('must not read a non-owned container'); } } }),
    /not owned by this forge/,
  );
});

test('meminfo-cleanup refuses an unsafe name, else removes the vol dir', async () => {
  await assert.rejects(helper.meminfoCleanup({ volumeName: '../../etc' }, { fs: { rmSync() {} } }), /invalid meminfo volume/);
  const rm = [];
  await helper.meminfoCleanup({ volumeName: 'redroid-forge-cap' }, { fs: { rmSync: (p) => rm.push(p) } });
  assert.match(rm[0], /\/redroid-forge-cap$/);
});

// GHSA-pwxr + GHSA-xf7j R-01: the helper holds the sandbox's static busybox root-owned (the forge
// ships it from its image), and accepts ONLY content whose sha256 is the pinned one -- a compromised
// forge cannot inject a setup.sh/busybox that keeps CAP_SYS_ADMIN under the weak -setup profile.
const PIN_FILE = '/pins.json';
function pinnedFs(extra = {}) {
  const crypto = require('crypto');
  const content = Buffer.from('BUSYBOXBYTES');
  const pin = crypto.createHash('sha256').update(content).digest('hex');
  const base = {
    readFileSync(p) {
      if (p === PIN_FILE) return JSON.stringify({ busybox: pin, 'setup.sh': 'aa' });
      const e = new Error('nf'); e.code = 'ENOENT'; throw e;
    },
    mkdirSync() {}, writeFileSync() {}, renameSync() {},
  };
  return { content, pin, fs: { ...base, ...extra } };
}

test('sandbox-asset-ensure rejects an unknown name and an un-pinned hash', async () => {
  const { pin, fs: fsm } = pinnedFs();
  await assert.rejects(helper.sandboxAssetEnsure({ name: '../x', sha256: 'a' }, { fs: fsm, pinFile: PIN_FILE }), /unknown sandbox asset/);
  // a hash that is not the pinned one is refused even with matching content (R-01: no arbitrary bytes)
  await assert.rejects(
    helper.sandboxAssetEnsure({ name: 'busybox', sha256: 'deadbeef', contentB64: Buffer.from('x').toString('base64') }, { fs: fsm, pinFile: PIN_FILE }),
    /not the pinned/,
  );
  // even when the forge CLAIMS the pinned hash, mismatched content is rejected
  await assert.rejects(
    helper.sandboxAssetEnsure({ name: 'busybox', sha256: pin, contentB64: Buffer.from('EVIL').toString('base64') }, { fs: fsm, pinFile: PIN_FILE }),
    /does not match its pinned/,
  );
});

test('sandbox-asset-ensure probes absent, then writes the pinned content atomically (tmp+rename)', async () => {
  const ops = [];
  let stored = null;
  const { content, pin, fs: fsm } = pinnedFs({
    readFileSync(p) {
      if (p === PIN_FILE) return JSON.stringify({ busybox: pin, 'setup.sh': 'aa' });
      if (stored === null) { const e = new Error('nf'); e.code = 'ENOENT'; throw e; }
      return stored;
    },
    mkdirSync() { ops.push(['mkdir']); },
    writeFileSync(p, v) { ops.push(['write', p]); stored = v; },
    renameSync(a, b) { ops.push(['rename', b]); },
  });
  function pin2() { return require('crypto').createHash('sha256').update(content).digest('hex'); }
  const sha = pin2();
  const probe = await helper.sandboxAssetEnsure({ name: 'busybox', sha256: sha }, { fs: fsm, pinFile: PIN_FILE });
  assert.equal(probe.present, false);
  const up = await helper.sandboxAssetEnsure({ name: 'busybox', sha256: sha, contentB64: content.toString('base64') }, { fs: fsm, pinFile: PIN_FILE });
  assert.equal(up.wrote, true);
  assert.ok(ops.some((o) => o[0] === 'write' && /\.busybox\.tmp\./.test(o[1])));
  assert.ok(ops.some((o) => o[0] === 'rename' && /\/busybox$/.test(o[1])));
});

// GHSA-qv26/c486 structural fix: the sandbox-prepare op nsenters into an instance's namespaces and
// runs the TRUSTED sandbox-prepare.sh (helper's own copy, via stdin) as root. It MUST re-validate
// ownership before nsentering (or the forge could point it at an arbitrary host PID), and must feed
// its own script, never the container's.
const OWNED = { Id: 'abc123def4567890', State: { Running: true, Pid: 4242, StartedAt: '2026-12-24T17:00:00Z' }, Config: { Labels: { 'redroid-forge.owned': '1' } }, Name: '/redroid-x' };
function prepareDeps(inspectJson, { scriptBytes = '#!/bin/sh\necho prep\n', cgroup, preparedSet } = {}) {
  const calls = { run: [], fds: [], opened: [], closed: [] };
  const id = (inspectJson && typeof inspectJson === 'object') ? inspectJson.Id : undefined;
  // O-02: the helper reads /proc/<pid>/cgroup and requires the container's full Id in it. Default to a
  // cgroup that contains the Id (happy path); a test can override `cgroup` to simulate pid reuse.
  const cgroupContent = cgroup != null ? cgroup : `0::/system.slice/docker-${id || 'x'}.scope\n`;
  let nextFd = 100;
  return {
    calls,
    deps: {
      ownerId: '', namePrefixes: [], preparedSet,
      fs: {
        readFileSync: (p) => (String(p).includes('/cgroup') ? cgroupContent : scriptBytes),
        // O-02: the helper opens the instance's ns fds once and enters via /proc/self/fd/N.
        openSync: (p) => { const fd = nextFd++; calls.opened.push([p, fd]); return fd; },
        closeSync: (fd) => { calls.closed.push(fd); },
      },
      run: async (file, args) => { calls.run.push([file, ...args]); return typeof inspectJson === 'string' ? inspectJson : JSON.stringify(inspectJson); },
      runFds: async (file, args, input, fds) => { calls.fds.push({ file, args, input, fds }); return { stdout: '', stderr: '' }; },
    },
  };
}

test('sandbox-prepare refuses an invalid containerId (no docker/nsenter call)', async () => {
  const { deps, calls } = prepareDeps(OWNED);
  await assert.rejects(helper.sandboxPrepare({ containerId: 'bad id with spaces' }, deps), /invalid containerId/);
  await assert.rejects(helper.sandboxPrepare({ containerId: '../etc' }, deps), /invalid containerId/);
  assert.deepEqual(calls.run, []);
  assert.deepEqual(calls.fds, []);
});

test('sandbox-prepare refuses a container that is not owned by this forge (no nsenter)', async () => {
  const notOwned = { State: { Running: true, Pid: 5 }, Config: { Labels: {} }, Name: '/someone-else' };
  const { deps, calls } = prepareDeps(notOwned);
  await assert.rejects(helper.sandboxPrepare({ containerId: 'redroid-x' }, deps), /not owned by this forge/);
  assert.equal(calls.fds.length, 0, 'must not nsenter a non-owned container');
});

test('sandbox-prepare refuses a container with a mismatched owner id (no nsenter)', async () => {
  const otherOwner = { State: { Running: true, Pid: 5 }, Config: { Labels: { 'redroid-forge.owned': '1', 'redroid-forge.owner': 'other' } }, Name: '/redroid-x' };
  const { deps, calls } = prepareDeps(otherOwner);
  await assert.rejects(helper.sandboxPrepare({ containerId: 'redroid-x' }, { ...deps, ownerId: 'mine' }), /not owned by this forge/);
  assert.equal(calls.fds.length, 0);
});

test('sandbox-prepare refuses a container that is not running (no nsenter)', async () => {
  const stopped = { State: { Running: false, Pid: 0 }, Config: { Labels: { 'redroid-forge.owned': '1' } }, Name: '/redroid-x' };
  const { deps, calls } = prepareDeps(stopped);
  await assert.rejects(helper.sandboxPrepare({ containerId: 'redroid-x' }, deps), /not running/);
  assert.equal(calls.fds.length, 0);
});

test('sandbox-prepare nsenters the instance ns and feeds the TRUSTED script to the in-container busybox', async () => {
  const { deps, calls } = prepareDeps(OWNED, { scriptBytes: 'TRUSTED-PREPARE-SCRIPT' });
  const r = await helper.sandboxPrepare({ containerId: 'redroid-x' }, deps);
  assert.equal(r.prepared, true);
  assert.equal(r.pid, 4242);
  // ownership was checked via a single docker inspect
  assert.deepEqual(calls.run[0], ['docker', 'inspect', 'redroid-x']);
  // O-02: it opened the three ns fds of pid 4242 (held, so pid reuse cannot redirect the entry)...
  assert.deepEqual(calls.opened.map((o) => o[0]), ['/proc/4242/ns/mnt', '/proc/4242/ns/pid', '/proc/4242/ns/cgroup']);
  const openedFds = calls.opened.map((o) => o[1]);
  // exactly one nsenter, entering via the HELD fds (/proc/self/fd/3…), not `-t <pid>`
  assert.equal(calls.fds.length, 1);
  const { file, args, input, fds } = calls.fds[0];
  assert.equal(file, 'nsenter');
  assert.deepEqual(args, ['--mount=/proc/self/fd/3', '--pid=/proc/self/fd/4', '--cgroup=/proc/self/fd/5', '--', '/.redroid-forge/busybox', 'sh']);
  assert.deepEqual(fds, openedFds, 'the held ns fds are passed to the child for /proc/self/fd/3..5');
  // the script fed on stdin is the helper's OWN trusted copy, not anything from the container
  assert.equal(input, 'TRUSTED-PREPARE-SCRIPT');
  // the fds are closed afterwards (finally)
  assert.deepEqual(calls.closed.sort(), openedFds.slice().sort());
});

test('sandbox-prepare refuses when the pid is not in the container cgroup (O-02 pid reuse, no nsenter)', async () => {
  // docker inspect says pid 4242, but /proc/4242/cgroup belongs to some other (host) process now.
  const { deps, calls } = prepareDeps(OWNED, { cgroup: '0::/system.slice/sshd.service\n' });
  await assert.rejects(helper.sandboxPrepare({ containerId: 'redroid-x' }, deps), /not in container .* cgroup \(pid reuse\?\)/);
  assert.equal(calls.fds.length, 0, 'must not nsenter when the pid no longer belongs to the container');
});

test('sandbox-prepare is a once-guard per boot: a second prepare is refused without re-nsentering (C-01)', async () => {
  const set = new Set();
  const { deps, calls } = prepareDeps(OWNED, { preparedSet: set });
  const r1 = await helper.sandboxPrepare({ containerId: 'redroid-x' }, deps);
  assert.equal(r1.prepared, true);
  assert.equal(calls.fds.length, 1);
  // second call, same boot (same Id + StartedAt) -> refused, no second nsenter
  await assert.rejects(helper.sandboxPrepare({ containerId: 'redroid-x' }, deps), /already prepared this boot/);
  assert.equal(calls.fds.length, 1, 'the re-invocation must not run the in-container binary again');
});

test('sandbox-prepare allows a real re-prepare after a restart (new StartedAt)', async () => {
  const set = new Set();
  const { deps } = prepareDeps(OWNED, { preparedSet: set });
  await helper.sandboxPrepare({ containerId: 'redroid-x' }, deps);
  // same container Id, but a new boot (restart) -> new StartedAt -> allowed again
  const rebooted = { ...OWNED, State: { ...OWNED.State, StartedAt: '2026-12-24T18:30:00Z' } };
  const { deps: deps2, calls: calls2 } = prepareDeps(rebooted, { preparedSet: set });
  const r2 = await helper.sandboxPrepare({ containerId: 'redroid-x' }, deps2);
  assert.equal(r2.prepared, true);
  assert.equal(calls2.fds.length, 1, 'a genuine re-prepare after restart must proceed');
});

// --- GHSA-89hw M-01 / M-02: hwsim ownership guards in the TCB -----------------------------------

const HEX64 = (c) => c.repeat(64);
function inspectJson(id, { owned = true, running = true, pid = 4242 } = {}) {
  return JSON.stringify([{
    Id: id, State: { Running: running, Pid: pid },
    Config: { Labels: owned ? { 'redroid-forge.owned': '1' } : {} },
    Name: owned ? '/redroid-x' : '/someone-else',
  }]);
}

test('M-01: hwsim-claim refuses a pid that is not a forge-owned instance init', async () => {
  const ownedId = HEX64('a');
  const foreignId = HEX64('b');
  const claims = [];
  const runtime = { claimPhy: async (a) => { claims.push(a); return { moved: a.phy, pid: a.pid }; } };
  const run = async (file, args) => (file === 'docker' && args[0] === 'inspect'
    ? inspectJson(args[1], { owned: args[1] === ownedId, pid: 4242 })
    : '');
  // owned instance init -> claim proceeds
  const fsOwned = { readFileSync: () => `0::/system.slice/docker-${ownedId}.scope\n` };
  await helper.hwsimClaim({ phy: 'phy5', pid: 4242 }, { fs: fsOwned, run, runtime, ownerId: '', namePrefixes: [] });
  assert.equal(claims.length, 1);
  // a pid in a container this forge does NOT own -> refused, claimPhy never called
  const fsForeign = { readFileSync: () => `0::/system.slice/docker-${foreignId}.scope\n` };
  await assert.rejects(
    helper.hwsimClaim({ phy: 'phy5', pid: 4242 }, { fs: fsForeign, run, runtime, ownerId: '', namePrefixes: [] }),
    /not owned by this forge/,
  );
  assert.equal(claims.length, 1, 'claimPhy must not run for a non-owned pid');
  // a pid not inside any container -> refused
  const fsHost = { readFileSync: () => '0::/init.scope\n' };
  await assert.rejects(
    helper.hwsimClaim({ phy: 'phy5', pid: 4242 }, { fs: fsHost, run, runtime, ownerId: '', namePrefixes: [] }),
    /not inside a docker container/,
  );
});

test('M-01: hwsim-claim refuses when the pid is not the container init (State.Pid mismatch / reuse)', async () => {
  const ownedId = HEX64('a');
  const runtime = { claimPhy: async () => { throw new Error('should not be reached'); } };
  const run = async (file, args) => (file === 'docker' && args[0] === 'inspect' ? inspectJson(args[1], { owned: true, pid: 9999 }) : '');
  const fs = { readFileSync: () => `0::/system.slice/docker-${ownedId}.scope\n` };
  await assert.rejects(
    helper.hwsimClaim({ phy: 'phy5', pid: 4242 }, { fs, run, runtime, ownerId: '', namePrefixes: [] }),
    /not the running init/,
  );
});

test('M-01 regression (#129/40a52be): hwsim-claim accepts the pid as a numeric string', async () => {
  // dockerRuntime.getPid() returns String(State.Pid) and it crosses the socket as JSON, so the helper
  // receives the pid as a string. The guard must coerce it (Number) -- a bare Number.isInteger("..")
  // is false and broke wifi-interno in walled mode (the privileged path already coerces via assertPid).
  const ownedId = HEX64('a');
  const claims = [];
  const runtime = { claimPhy: async (a) => { claims.push(a); return { moved: a.phy, pid: a.pid }; } };
  const run = async (file, args) => (file === 'docker' && args[0] === 'inspect' ? inspectJson(args[1], { owned: true, pid: 3251870 }) : '');
  const fsOwned = { readFileSync: () => `0::/system.slice/docker-${ownedId}.scope\n` };
  await helper.hwsimClaim({ phy: 'phy20', pid: '3251870' }, { fs: fsOwned, run, runtime, ownerId: '', namePrefixes: [] });
  assert.equal(claims.length, 1, 'a numeric-string pid that matches State.Pid must be accepted');
  // a non-numeric string is still rejected (Number(..) -> NaN)
  await assert.rejects(
    helper.hwsimClaim({ phy: 'phy20', pid: 'not-a-pid' }, { fs: fsOwned, run, runtime, ownerId: '', namePrefixes: [] }),
    /invalid pid/,
  );
  assert.equal(claims.length, 1, 'claimPhy must not run for a bad pid');
});

test('M-02: kmod-reload refuses while an owned instance still holds a wifi phy; allows otherwise', async () => {
  const ownedId = HEX64('c');
  const run = async (file, args) => {
    if (file === 'docker' && args[0] === 'ps') return `${ownedId}\n`;
    if (file === 'docker' && args[0] === 'inspect') return inspectJson(args[1], { owned: true, pid: 777 });
    return '';
  };
  const holding = { pidHasPhy: async () => true, reloadModule: async () => ({ reloaded: true }) };
  await assert.rejects(
    helper.kmodReload({ name: 'mac80211_hwsim' }, { run, runtime: holding, ownerId: '', namePrefixes: [] }),
    /still using a fake-WiFi radio/,
  );
  const free = { pidHasPhy: async () => false, reloadModule: async () => ({ reloaded: true, radios: 20 }) };
  const r = await helper.kmodReload({ name: 'mac80211_hwsim' }, { run, runtime: free, ownerId: '', namePrefixes: [] });
  assert.equal(r.reloaded, true);
});

test('M-02: kmod-reload does not block a non-owned instance that holds a phy', async () => {
  const foreignId = HEX64('d');
  const run = async (file, args) => {
    if (file === 'docker' && args[0] === 'ps') return `${foreignId}\n`;
    if (file === 'docker' && args[0] === 'inspect') return inspectJson(args[1], { owned: false, pid: 55 });
    return '';
  };
  const rt = { pidHasPhy: async () => true, reloadModule: async () => ({ reloaded: true }) };
  const r = await helper.kmodReload({ name: 'mac80211_hwsim' }, { run, runtime: rt, ownerId: 'mine', namePrefixes: [] });
  assert.equal(r.reloaded, true, 'another forge\'s instance must not block our reload');
});
