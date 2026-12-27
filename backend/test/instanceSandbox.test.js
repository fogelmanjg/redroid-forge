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
  // ... and nothing dangerous crept in. SYSLOG stays out even though /dev/kmsg is re-mapped write-only
  // (GHSA-89hw L-04): the cap gates READING the host ring buffer, which the instance must never do.
  for (const cap of ['PERFMON', 'SYS_MODULE', 'SYS_RAWIO', 'SYS_BOOT', 'SYS_TIME', 'BPF', 'SYSLOG']) {
    assert.equal(sandbox.CAPS.includes(cap), false, `unexpected dangerous cap ${cap}`);
  }
  assert.deepEqual([...sandbox.CAPS].sort(), [
    'AUDIT_CONTROL', 'AUDIT_WRITE', 'BLOCK_SUSPEND', 'CHOWN', 'DAC_OVERRIDE', 'DAC_READ_SEARCH',
    'FOWNER', 'FSETID', 'IPC_LOCK', 'KILL', 'MKNOD', 'NET_ADMIN', 'NET_BIND_SERVICE', 'NET_RAW',
    'SETFCAP', 'SETGID', 'SETPCAP', 'SETUID', 'SYS_ADMIN', 'SYS_CHROOT', 'SYS_NICE',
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
  // GHSA-89hw L-04: /dev/kmsg is mapped (android-15 init writes it to boot) but WRITE-ONLY ('wm', no
  // read), so the instance cannot read the host kernel log; CAP_SYSLOG also stays dropped.
  const kmsg = hc.Devices.find((d) => d.PathOnHost === '/dev/kmsg');
  assert.ok(kmsg, '/dev/kmsg must be mapped for android-15 init');
  assert.equal(kmsg.CgroupPermissions, 'wm');
  // /dev/fuse (10:229): android-15 mounts emulated storage over FUSE; walled must pass the node or
  // /storage/emulated is unmountable and apps report "no space". rwm (per-instance, unlike kmsg).
  const fuse = hc.Devices.find((d) => d.PathOnHost === '/dev/fuse');
  assert.ok(fuse, '/dev/fuse must be mapped for android-15 emulated storage');
  assert.equal(fuse.CgroupPermissions, 'rwm');
});

// GHSA-qv26/c486 structural fix: the instance enters DIRECTLY under the STRICT profile (no -setup).
test('securityOpt inlines the seccomp JSON and names the STRICT apparmor profile', () => {
  const opt = sandbox.securityOpt({ assetDir: ASSET_DIR });
  const seccomp = opt.find((o) => o.startsWith('seccomp='));
  const aa = opt.find((o) => o.startsWith('apparmor='));
  assert.equal(aa, 'apparmor=redroid-forge-instance');
  assert.equal(aa, `apparmor=${sandbox.PROFILE_STRICT}`);
  const json = JSON.parse(seccomp.slice('seccomp='.length));
  assert.equal(json.defaultAction, 'SCMP_ACT_ALLOW');
  // the loop/bpf/perf hardening is present
  const flat = JSON.stringify(json);
  assert.ok(flat.includes('perf_event_open'));
});

test('wrapCmd runs wait-init.sh and prepends required boot args only if missing', () => {
  const cmd = sandbox.wrapCmd(['androidboot.redroid_width=600']);
  assert.deepEqual(cmd, ['sh', '/.redroid-forge/wait-init.sh', 'qemu=1', 'androidboot.hardware=redroid', 'androidboot.redroid_width=600']);
  const cmd2 = sandbox.wrapCmd(['qemu=1', 'androidboot.hardware=redroid', 'x=y']);
  assert.deepEqual(cmd2, ['sh', '/.redroid-forge/wait-init.sh', 'qemu=1', 'androidboot.hardware=redroid', 'x=y']);
  assert.deepEqual(sandbox.entrypoint(), ['/.redroid-forge/busybox']);
});

test('assetBinds mounts busybox + wait-init.sh (NOT sandbox-prepare.sh), payload only when present', () => {
  const none = sandbox.assetBinds({ assetDirHost: ASSET_DIR });
  assert.ok(none.some((b) => b.endsWith('/.redroid-forge/wait-init.sh:ro')));
  assert.ok(none.some((b) => b.includes(':/.redroid-forge/busybox:ro')));
  // sandbox-prepare.sh must NEVER be bound into the container (the helper runs its own trusted copy).
  assert.equal(none.some((b) => b.includes('sandbox-prepare')), false);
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

test('ensureHostAssets materialises wait-init.sh + sandbox-prepare.sh + busybox into the host dir when containerised', async () => {
  const baked = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baked-'));
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-host-'));
  const imgBusybox = path.join(baked, 'busybox.static');
  fs.writeFileSync(path.join(baked, 'wait-init.sh'), '#!/bin/sh\nexec /init\n');
  fs.writeFileSync(path.join(baked, 'sandbox-prepare.sh'), '#!/bin/sh\necho prep\n');
  fs.writeFileSync(imgBusybox, 'STATICBUSYBOX');
  const busyboxDest = path.join(hostDir, 'busybox');
  await sandbox.ensureHostAssets({ assetDir: baked, assetDirHost: hostDir, busybox: busyboxDest, busyboxSrc: imgBusybox });
  assert.equal(fs.readFileSync(path.join(hostDir, 'wait-init.sh'), 'utf8'), '#!/bin/sh\nexec /init\n');
  assert.equal(fs.readFileSync(path.join(hostDir, 'sandbox-prepare.sh'), 'utf8'), '#!/bin/sh\necho prep\n');
  assert.equal(fs.readFileSync(busyboxDest, 'utf8'), 'STATICBUSYBOX');
  assert.equal(fs.statSync(busyboxDest).mode & 0o111, 0o111); // executable
  fs.rmSync(baked, { recursive: true, force: true });
  fs.rmSync(hostDir, { recursive: true, force: true });
});

test('ensureHostAssets tolerates a missing image busybox (leaves the scripts done, no throw)', async () => {
  const baked = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baked-'));
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-host-'));
  fs.writeFileSync(path.join(baked, 'wait-init.sh'), 'x');
  fs.writeFileSync(path.join(baked, 'sandbox-prepare.sh'), 'y');
  await sandbox.ensureHostAssets({
    assetDir: baked, assetDirHost: hostDir,
    busybox: path.join(hostDir, 'busybox'), busyboxSrc: path.join(baked, 'does-not-exist'),
  });
  assert.equal(fs.existsSync(path.join(hostDir, 'wait-init.sh')), true);
  assert.equal(fs.existsSync(path.join(hostDir, 'sandbox-prepare.sh')), true);
  assert.equal(fs.existsSync(path.join(hostDir, 'busybox')), false);
  fs.rmSync(baked, { recursive: true, force: true });
  fs.rmSync(hostDir, { recursive: true, force: true });
});

// GHSA-qv26/c486: in the walled posture ensureHostAssets ships busybox + wait-init.sh +
// sandbox-prepare.sh from the forge's image to the helper (root-owned), uploading only when the
// helper's current hash differs.
test('ensureHostAssets viaHelper probes the helper and uploads only the assets whose hash differs', async () => {
  const baked = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-baked-'));
  fs.writeFileSync(path.join(baked, 'wait-init.sh'), 'WAIT');
  fs.writeFileSync(path.join(baked, 'sandbox-prepare.sh'), 'PREP');
  const imgBusybox = path.join(baked, 'busybox.static');
  fs.writeFileSync(imgBusybox, 'BBXBYTES');
  const calls = [];
  const present = new Set(['wait-init.sh']); // the helper already has wait-init.sh; busybox + prepare differ
  const helper = {
    sandboxAssetEnsure: async (name, sha256, contentB64) => {
      calls.push({ name, upload: contentB64 !== undefined });
      if (contentB64 === undefined) return { present: present.has(name), sha256: present.has(name) ? sha256 : null };
      return { present: true, wrote: true };
    },
  };
  await sandbox.ensureHostAssets({ assetDir: baked, busyboxSrc: imgBusybox, viaHelper: true, helper });
  // busybox: probe (absent) + upload; wait-init.sh: probe (present) only; sandbox-prepare.sh: probe + upload
  assert.deepEqual(calls, [
    { name: 'busybox', upload: false }, { name: 'busybox', upload: true },
    { name: 'wait-init.sh', upload: false },
    { name: 'sandbox-prepare.sh', upload: false }, { name: 'sandbox-prepare.sh', upload: true },
  ]);
  fs.rmSync(baked, { recursive: true, force: true });
});

// GHSA-qv26/c486 R-01: the committed wait-init.sh + sandbox-prepare.sh pins must match the repo bytes,
// or a legit create fails closed (the helper refuses the un-pinned asset). Catches a stale pin at
// commit time. sandbox-prepare.sh is the most critical (the helper runs it AS ROOT via nsenter).
test('the committed sandbox-asset pins for wait-init.sh + sandbox-prepare.sh match the repo bytes', () => {
  const crypto = require('crypto');
  const root = path.join(__dirname, '..', '..');
  const pins = JSON.parse(fs.readFileSync(path.join(root, 'helper', 'sandbox-asset-pins.json'), 'utf8'));
  for (const name of ['wait-init.sh', 'sandbox-prepare.sh']) {
    const bytes = fs.readFileSync(path.join(root, 'backend', 'assets', 'instance-sandbox', name));
    assert.equal(
      pins[name], crypto.createHash('sha256').update(bytes).digest('hex'),
      `helper/sandbox-asset-pins.json ${name} pin is stale -- regenerate it from backend/assets/instance-sandbox/${name}`,
    );
  }
});
