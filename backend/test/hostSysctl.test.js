// Host kernel settings that Android overwrites when a privileged instance boots: the host's own
// values (its sysctl configuration, else the defaults) are put back.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const hs = require('../src/lib/hostSysctl');

function fakeHost({ osId = 'ubuntu', files = {}, proc = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-sysctl-'));
  const root = path.join(dir, 'root');
  const procSys = path.join(dir, 'proc-sys');
  const w = (p, s) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  w(path.join(root, 'etc/os-release'), `NAME="X"\nID=${osId}\n`);
  for (const [f, s] of Object.entries(files)) w(path.join(root, f), s);
  for (const [k, v] of Object.entries(proc)) w(path.join(procSys, ...k.split('.')), `${v}\n`);
  const read = (k) => fs.readFileSync(path.join(procSys, ...k.split('.')), 'utf8').trim();
  return { dir, root, procSys, read };
}

test('the host configuration wins over the defaults, in systemd order (/etc masks /usr/lib, by name)', () => {
  const h = fakeHost({
    files: {
      'usr/lib/sysctl.d/50-pid-max.conf': 'kernel.pid_max = 4194304\n',
      'usr/lib/sysctl.d/10-x.conf': 'kernel.sysrq = 1\n',
      'etc/sysctl.d/10-x.conf': '# comment\nkernel.sysrq = 176\n-kernel/kptr_restrict = 1\nnet.*.foo = 1\n',
      'etc/sysctl.conf': 'vm.dirty_background_ratio = 5\n',
    },
  });
  const e = hs.expected({ root: h.root });
  assert.strictEqual(e['kernel.sysrq'], '176', '/etc/sysctl.d/10-x.conf masks /usr/lib/sysctl.d/10-x.conf');
  assert.strictEqual(e['kernel.kptr_restrict'], '1', 'slashes and the "-" prefix are understood');
  assert.strictEqual(e['kernel.pid_max'], '4194304');
  assert.strictEqual(e['vm.dirty_background_ratio'], '5', 'sysctl.conf comes last');
  assert.strictEqual(e['kernel.perf_event_paranoid'], '4', 'Ubuntu default');
  assert.strictEqual(e['kernel.modprobe'], '/sbin/modprobe');
});

test('keys with no configuration and no safe default are left alone; Debian has its own perf default', () => {
  const h = fakeHost({ osId: 'debian' });
  const e = hs.expected({ root: h.root });
  assert.ok(!('kernel.pid_max' in e) && !('kernel.sysrq' in e));
  assert.strictEqual(e['kernel.perf_event_paranoid'], '3');
});

test('what Android changed is put back; what is right, or missing from this kernel, is not touched', () => {
  const h = fakeHost({
    files: { 'etc/sysctl.d/10-magic-sysrq.conf': 'kernel.sysrq = 176\n' },
    proc: {
      'kernel.modprobe': '', 'kernel.perf_event_paranoid': '-1', 'kernel.unprivileged_bpf_disabled': '0',
      'kernel.panic_on_oops': '1', 'kernel.sysrq': '0', 'vm.overcommit_memory': '0',
    },
  });
  const dry = hs.enforce({ root: h.root, procSys: h.procSys, dryRun: true });
  assert.strictEqual(dry.changed.length, 5);
  assert.strictEqual(h.read('kernel.modprobe'), '', 'a dry run writes nothing');
  const r = hs.enforce({ root: h.root, procSys: h.procSys });
  assert.deepStrictEqual(r.changed.map((c) => c.key).sort(), ['kernel.modprobe', 'kernel.panic_on_oops', 'kernel.perf_event_paranoid', 'kernel.sysrq', 'kernel.unprivileged_bpf_disabled']);
  assert.strictEqual(h.read('kernel.modprobe'), '/sbin/modprobe');
  assert.strictEqual(h.read('kernel.unprivileged_bpf_disabled'), '2');
  assert.strictEqual(h.read('kernel.sysrq'), '176');
  assert.deepStrictEqual(hs.enforce({ root: h.root, procSys: h.procSys }).changed, [], 'second pass: nothing to do');
});

test('Doctor: reports what was put back, a failure, and the differences when the guard is off', async () => {
  const st = { restored: [{ key: 'kernel.modprobe', from: '', to: '/sbin/modprobe', at: 'T' }], failed: [] };
  const on = await hs.check({ isEnabled: true, st });
  assert.strictEqual(on.status, 'ok');
  assert.match(on.detail, /kernel\.modprobe "" -> "\/sbin\/modprobe"/);
  const bad = await hs.check({ isEnabled: true, st: { restored: [], failed: [{ key: 'kernel.unprivileged_bpf_disabled', error: 'EPERM' }] } });
  assert.strictEqual(bad.status, 'warn');
  // current() may now be async (it reads the host via the helper) -- the default awaits it; an
  // injected sync function still works through await.
  const off = await hs.check({ isEnabled: false, current: () => ({ changed: [{ key: 'kernel.panic_on_oops', from: '1', to: '0' }] }) });
  assert.strictEqual(off.status, 'warn');
  assert.match(off.detail, /panic_on_oops/);
  assert.strictEqual((await hs.check({ isEnabled: false, current: async () => ({ changed: [] }) })).status, 'ok');
});

test('runOnce delegates the enforce to the helper and records what was put back', async () => {
  const helper = { hostSysctlEnforce: async () => ({ ok: true, changed: [{ key: 'kernel.modprobe', from: '', to: '/sbin/modprobe' }], failed: [] }) };
  const logs = [];
  const r = await hs.runOnce({ log: { warn: (m) => logs.push(m) }, helper });
  assert.strictEqual(r.changed.length, 1);
  assert.ok(hs.state.restored.some((c) => c.key === 'kernel.modprobe'));
});

test('runOnce tolerates the helper being down', async () => {
  const helper = { hostSysctlEnforce: async () => { const e = new Error('helper down'); e.code = 'HELPER_UNAVAILABLE'; throw e; } };
  const logs = [];
  const r = await hs.runOnce({ log: { warn: (m) => logs.push(m) }, helper });
  assert.deepStrictEqual(r, { changed: [], failed: [] });
  assert.ok(logs.some((m) => /helper/.test(m)));
});
