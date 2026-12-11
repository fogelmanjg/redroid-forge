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
