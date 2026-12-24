// #70 instanceSandbox: the unprivileged Docker create config builder.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const sandbox = require('../src/lib/instanceSandbox');

const ASSET_DIR = path.join(__dirname, '..', 'assets', 'instance-sandbox');

test('CAPS is the exact vetted set: Docker baseline + redroid extras, dangerous ones absent', () => {
  // The Docker default baseline Android's init needs (CHOWN confirmed fatal without it, #70) ...
  for (const cap of ['CHOWN', 'SETGID', 'SETUID', 'FOWNER', 'MKNOD', 'DAC_OVERRIDE', 'SYS_CHROOT']) {
    assert.ok(sandbox.CAPS.includes(cap), `missing baseline cap ${cap}`);
  }
  // ... plus the redroid/Android extras on top ...
  for (const cap of ['SYS_ADMIN', 'SYS_PTRACE', 'NET_ADMIN', 'SYS_RESOURCE']) {
    assert.ok(sandbox.CAPS.includes(cap), `missing extra cap ${cap}`);
  }
  // ... and nothing dangerous crept in.
  for (const cap of ['PERFMON', 'SYS_MODULE', 'SYS_RAWIO', 'SYS_BOOT', 'SYS_TIME', 'BPF']) {
    assert.equal(sandbox.CAPS.includes(cap), false, `unexpected dangerous cap ${cap}`);
  }
  assert.deepEqual([...sandbox.CAPS].sort(), [
    'AUDIT_CONTROL', 'AUDIT_WRITE', 'BLOCK_SUSPEND', 'CHOWN', 'DAC_OVERRIDE', 'DAC_READ_SEARCH',
    'FOWNER', 'FSETID', 'IPC_LOCK', 'KILL', 'MKNOD', 'NET_ADMIN', 'NET_BIND_SERVICE', 'NET_RAW',
    'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYSLOG', 'SYS_ADMIN', 'SYS_CHROOT', 'SYS_NICE',
    'SYS_PTRACE', 'SYS_RESOURCE', 'WAKE_ALARM',
  ]);
});

test('hostConfig is unprivileged, drops ALL, pins the slice and restart policy', () => {
  const hc = sandbox.hostConfig({ instanceId: 'abc123', loopRules: ['b 7:252 rmw', 'b 7:253 rmw'], assetDir: ASSET_DIR });
  assert.equal(hc.Privileged, false);
  assert.deepEqual(hc.CapDrop, ['ALL']);
  assert.ok(hc.CapAdd.includes('SYS_ADMIN') && !hc.CapAdd.includes('PERFMON'));
  assert.equal(hc.CgroupnsMode, 'private');
  assert.equal(hc.CgroupParent, 'redroid-forge-abc123.slice');
  assert.deepEqual(hc.RestartPolicy, { Name: 'no' });
  // binder + the reserved loops
  assert.deepEqual(hc.DeviceCgroupRules, ['c 238:* rmw', 'b 7:252 rmw', 'b 7:253 rmw']);
  // no scope-level resource caps (those go on the slice)
  assert.equal('Memory' in hc, false);
  assert.equal('CpusetCpus' in hc, false);
  const devPaths = hc.Devices.map((d) => d.PathOnHost);
  assert.ok(devPaths.includes('/dev/loop-control'));
  assert.ok(devPaths.includes('/dev/dma_heap/system'));
});

test('securityOpt inlines the seccomp JSON and names the setup apparmor profile', () => {
  const opt = sandbox.securityOpt({ assetDir: ASSET_DIR });
  const seccomp = opt.find((o) => o.startsWith('seccomp='));
  const aa = opt.find((o) => o.startsWith('apparmor='));
  assert.equal(aa, 'apparmor=redroid-forge-instance-setup');
  const json = JSON.parse(seccomp.slice('seccomp='.length));
  assert.equal(json.defaultAction, 'SCMP_ACT_ALLOW');
  // the loop/bpf/perf hardening is present
  const flat = JSON.stringify(json);
  assert.ok(flat.includes('perf_event_open'));
});

test('wrapCmd runs setup.sh and prepends required boot args only if missing', () => {
  const cmd = sandbox.wrapCmd(['androidboot.redroid_width=600']);
  assert.deepEqual(cmd, ['sh', '/.redroid-forge/setup.sh', 'qemu=1', 'androidboot.hardware=redroid', 'androidboot.redroid_width=600']);
  const cmd2 = sandbox.wrapCmd(['qemu=1', 'androidboot.hardware=redroid', 'x=y']);
  assert.deepEqual(cmd2, ['sh', '/.redroid-forge/setup.sh', 'qemu=1', 'androidboot.hardware=redroid', 'x=y']);
  assert.deepEqual(sandbox.entrypoint(), ['/.redroid-forge/busybox']);
});

test('assetBinds mounts busybox + setup.sh, and the payload only when present', () => {
  const none = sandbox.assetBinds({ assetDirHost: ASSET_DIR });
  assert.ok(none.some((b) => b.endsWith('/.redroid-forge/setup.sh:ro')));
  assert.ok(none.some((b) => b.includes(':/.redroid-forge/busybox:ro')));
  assert.equal(none.some((b) => b.includes('/payload')), false);
  const withPl = sandbox.assetBinds({ assetDirHost: ASSET_DIR, payloadDir: '/data/rf/payload/abc' });
  assert.ok(withPl.some((b) => b === '/data/rf/payload/abc:/.redroid-forge/payload:ro'));
});

test('sliceName is a valid per-instance systemd slice', () => {
  assert.equal(sandbox.sliceName('deadbeef'), 'redroid-forge-deadbeef.slice');
});

const fs = require('node:fs');
const os = require('node:os');

test('copyIfStale copies when missing, skips when fresh, re-copies when the source grows/newer', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-sandbox-'));
  const src = path.join(dir, 'src.bin');
  const dest = path.join(dir, 'sub', 'dest.bin');
  fs.writeFileSync(src, 'one');
  // 1) missing dest -> copies, and applies the mode
  assert.equal(sandbox.copyIfStale(src, dest, 0o755), true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'one');
  assert.equal(fs.statSync(dest).mode & 0o777, 0o755);
  // 2) unchanged src -> no copy
  assert.equal(sandbox.copyIfStale(src, dest, 0o755), false);
  // 3) src changed (different size + newer) -> re-copies
  fs.writeFileSync(src, 'three!!');
  const future = Date.now() / 1000 + 10;
  fs.utimesSync(src, future, future);
  assert.equal(sandbox.copyIfStale(src, dest, 0o755), true);
  assert.equal(fs.readFileSync(dest, 'utf8'), 'three!!');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureHostAssets is a no-op when host and baked asset dirs coincide (forge on host)', async () => {
  // Same dir both sides + the on-host busybox default -> nothing is touched / created.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-sandbox-'));
  await sandbox.ensureHostAssets({ assetDir: dir, assetDirHost: dir, busybox: '/usr/bin/busybox' });
  assert.deepEqual(fs.readdirSync(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('ensureHostAssets materialises setup.sh + busybox into the host dir when containerised', async () => {
  const baked = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baked-'));
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-host-'));
  const imgBusybox = path.join(baked, 'busybox.static');
  fs.writeFileSync(path.join(baked, 'setup.sh'), '#!/bin/sh\necho hi\n');
  fs.writeFileSync(imgBusybox, 'STATICBUSYBOX');
  const busyboxDest = path.join(hostDir, 'busybox');
  await sandbox.ensureHostAssets({ assetDir: baked, assetDirHost: hostDir, busybox: busyboxDest, busyboxSrc: imgBusybox });
  assert.equal(fs.readFileSync(path.join(hostDir, 'setup.sh'), 'utf8'), '#!/bin/sh\necho hi\n');
  assert.equal(fs.readFileSync(busyboxDest, 'utf8'), 'STATICBUSYBOX');
  assert.equal(fs.statSync(busyboxDest).mode & 0o111, 0o111); // executable
  fs.rmSync(baked, { recursive: true, force: true });
  fs.rmSync(hostDir, { recursive: true, force: true });
});

test('ensureHostAssets tolerates a missing image busybox (leaves setup.sh done, no throw)', async () => {
  const baked = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baked-'));
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-host-'));
  fs.writeFileSync(path.join(baked, 'setup.sh'), 'x');
  await sandbox.ensureHostAssets({
    assetDir: baked, assetDirHost: hostDir,
    busybox: path.join(hostDir, 'busybox'), busyboxSrc: path.join(baked, 'does-not-exist'),
  });
  assert.equal(fs.existsSync(path.join(hostDir, 'setup.sh')), true);
  assert.equal(fs.existsSync(path.join(hostDir, 'busybox')), false);
  fs.rmSync(baked, { recursive: true, force: true });
  fs.rmSync(hostDir, { recursive: true, force: true });
});

// GHSA-pwxr: in the walled posture ensureHostAssets ships busybox + setup.sh from the forge's image
// to the helper (root-owned), uploading only when the helper's current hash differs.
test('ensureHostAssets viaHelper probes the helper and uploads only the assets whose hash differs', async () => {
  const baked = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baked-'));
  fs.writeFileSync(path.join(baked, 'setup.sh'), 'SETUP');
  const imgBusybox = path.join(baked, 'busybox.static');
  fs.writeFileSync(imgBusybox, 'BBXBYTES');
  const calls = [];
  const helper = {
    sandboxAssetEnsure: async (name, sha256, contentB64) => {
      calls.push({ name, upload: contentB64 !== undefined });
      if (contentB64 === undefined) return { present: name === 'setup.sh', sha256: name === 'setup.sh' ? sha256 : null };
      return { present: true, wrote: true };
    },
  };
  await sandbox.ensureHostAssets({ assetDir: baked, busyboxSrc: imgBusybox, viaHelper: true, helper });
  // busybox: probe (absent) + upload; setup.sh: probe (present) only
  assert.deepEqual(calls, [
    { name: 'busybox', upload: false }, { name: 'busybox', upload: true }, { name: 'setup.sh', upload: false },
  ]);
  fs.rmSync(baked, { recursive: true, force: true });
});

// GHSA-xf7j R-01: the committed setup.sh pin must match the repo bytes, or a legit create fails
// closed (the helper refuses the un-pinned setup.sh). This catches a stale pin at commit time.
test('the committed sandbox-asset pin for setup.sh matches the repo bytes', () => {
  const crypto = require('crypto');
  const root = path.join(__dirname, '..', '..');
  const pins = JSON.parse(fs.readFileSync(path.join(root, 'helper', 'sandbox-asset-pins.json'), 'utf8'));
  const setup = fs.readFileSync(path.join(root, 'backend', 'assets', 'instance-sandbox', 'setup.sh'));
  assert.equal(
    pins['setup.sh'], crypto.createHash('sha256').update(setup).digest('hex'),
    'helper/sandbox-asset-pins.json setup.sh pin is stale -- regenerate it from backend/assets/instance-sandbox/setup.sh',
  );
});
