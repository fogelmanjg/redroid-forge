'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { createMemoryGuard, parseOomPriorities, selectVictim } = require('../src/lib/memoryGuard');

// A realistic `dumpsys activity oom` slice: a persistent proc (system, adj -900), a service
// (adj 500), and two cached apps (adj 945 / 955, one empty). The adj is the `cur=` on the oom: line
// (not curRaw=, not the state line's cur=PER).
const OOM = `
  Process OOM control (4 total, non-act at 1, non-svc at 1):
    PERS #39: sys    F/ /PER  LCMNFUAT  t: 0 4309:system/1000 (fixed)
        oom: max=-900 curRaw=-900 setRaw=-900 cur=-900 set=-900
        state: cur=PER  set=PER  lastRss=0.00
        cached=false empty=false hasAboveClient=false
    Proc #20: svc    B/ /SVC  LCMN     t: 0 5001:com.example.svc/u0a44 (service)
        oom: max=500 curRaw=500 setRaw=500 cur=500 set=500
        state: cur=SVC  set=SVC  lastRss=120.00
        cached=false empty=false hasAboveClient=false
    Proc #7: cch    B/ /CRE  LCMN     t: 0 6002:com.example.cached/u0a51
        oom: max=955 curRaw=955 setRaw=955 cur=945 set=945
        state: cur=CEM  set=CEM  lastRss=80.00
        cached=true empty=false hasAboveClient=false
    Proc #2: cch+   B/ /CEM  LCMN     t: 0 6050:com.example.empty/u0a60 (cch-empty)
        oom: max=985 curRaw=985 setRaw=985 cur=955 set=955
        state: cur=CEM  set=CEM  lastRss=40.00
        cached=true empty=true hasAboveClient=false
`;

test('parseOomPriorities: gpid/pkg/uid/adj/cached/empty from the oom: and cached= lines', () => {
  const procs = parseOomPriorities(OOM);
  assert.strictEqual(procs.length, 4);
  const sys = procs.find((p) => p.pkg === 'system');
  assert.deepStrictEqual({ gpid: sys.gpid, adj: sys.adj, cached: sys.cached }, { gpid: 4309, adj: -900, cached: false });
  const cached = procs.find((p) => p.pkg === 'com.example.cached');
  assert.deepStrictEqual({ adj: cached.adj, cached: cached.cached, empty: cached.empty }, { adj: 945, cached: true, empty: false });
  const empty = procs.find((p) => p.pkg === 'com.example.empty');
  assert.deepStrictEqual({ adj: empty.adj, cached: empty.cached, empty: empty.empty }, { adj: 955, cached: true, empty: true });
});

test('parseOomPriorities: empty/garbage input -> []', () => {
  assert.deepStrictEqual(parseOomPriorities(''), []);
  assert.deepStrictEqual(parseOomPriorities('no processes here\n'), []);
});

test('selectVictim: picks the highest adj at/above the floor; system/service excluded by the floor', () => {
  const procs = parseOomPriorities(OOM);
  const v = selectVictim(procs, 900);
  assert.strictEqual(v.pkg, 'com.example.empty'); // adj 955, and empty beats cached on the tie
  assert.strictEqual(v.adj, 955);
});

test('selectVictim: floor above every candidate -> null (nothing killable)', () => {
  assert.strictEqual(selectVictim(parseOomPriorities(OOM), 1000), null);
  assert.strictEqual(selectVictim([], 900), null);
});

// --- the watcher ---------------------------------------------------------
function harness(over = {}) {
  const log = [];
  const killed = [];
  const recorded = [];
  let t = 1000000;
  const cfg = { enabled: true, usageHi: 0.92, psiHi: 15, minAdj: 900, cooldownMs: 4000, intervalMs: 2000 };
  const g = createMemoryGuard({
    listRunning: async () => [{ id: 'i1', name: 'one', containerId: 'c1' }],
    pressure: async () => ({ currentBytes: 3.9e9, limitBytes: 4.29e9, pressureSome10: 2 }), // ratio ~0.91 by default
    priorities: async () => OOM,
    kill: async (_inst, pkg) => { killed.push(pkg); },
    getConfig: () => cfg,
    onAction: (_inst, info) => recorded.push(info),
    log: (m) => log.push(m),
    now: () => t,
    ...over,
  });
  return { g, log, killed, recorded, cfg, advance: (ms) => { t += ms; } };
}

test('guard: under the cap ratio -> kills the most-expendable cached app', async () => {
  const h = harness({ pressure: async () => ({ currentBytes: 4.0e9, limitBytes: 4.29e9, pressureSome10: 1 }) }); // ratio ~0.93
  await h.g.tick();
  assert.deepStrictEqual(h.killed, ['com.example.empty']);
  assert.strictEqual(h.recorded.length, 1);
  assert.strictEqual(h.recorded[0].pkg, 'com.example.empty');
});

test('guard: high PSI stall triggers even when the ratio is low', async () => {
  const h = harness({ pressure: async () => ({ currentBytes: 1e9, limitBytes: 4.29e9, pressureSome10: 40 }) }); // ratio ~0.23, psi 40
  await h.g.tick();
  assert.deepStrictEqual(h.killed, ['com.example.empty']);
});

test('guard: calm instance (low ratio, low PSI) -> no kill', async () => {
  const h = harness({ pressure: async () => ({ currentBytes: 1e9, limitBytes: 4.29e9, pressureSome10: 1 }) });
  await h.g.tick();
  assert.deepStrictEqual(h.killed, []);
});

test('guard: cooldown blocks a second kill until it elapses', async () => {
  const h = harness({ pressure: async () => ({ currentBytes: 4.0e9, limitBytes: 4.29e9, pressureSome10: 1 }) });
  await h.g.tick();
  await h.g.tick(); // still within cooldownMs -> no second kill
  assert.deepStrictEqual(h.killed, ['com.example.empty']);
  h.advance(5000); // past the 4000ms cooldown
  await h.g.tick();
  assert.deepStrictEqual(h.killed, ['com.example.empty', 'com.example.empty']);
});

test('guard: disabled -> never reads pressure or kills', async () => {
  let read = 0;
  const h = harness({ pressure: async () => { read++; return { currentBytes: 4.0e9, limitBytes: 4.29e9, pressureSome10: 99 }; } });
  h.cfg.enabled = false;
  await h.g.tick();
  assert.strictEqual(read, 0);
  assert.deepStrictEqual(h.killed, []);
});

test('guard: no cap known (limitBytes null) -> skip, no kill (kernel OOM is the backstop)', async () => {
  const h = harness({ pressure: async () => ({ currentBytes: 9e9, limitBytes: null, pressureSome10: 99 }) });
  await h.g.tick();
  assert.deepStrictEqual(h.killed, []);
});

test('guard: under pressure but nothing killable -> logs, no kill', async () => {
  const h = harness({
    pressure: async () => ({ currentBytes: 4.0e9, limitBytes: 4.29e9, pressureSome10: 1 }),
    priorities: async () => OOM,
    getConfig: () => ({ enabled: true, usageHi: 0.92, psiHi: 15, minAdj: 1000, cooldownMs: 4000, intervalMs: 2000 }),
  });
  await h.g.tick();
  assert.deepStrictEqual(h.killed, []);
  assert.ok(h.log.some((m) => /nothing killable/.test(m)));
});

test('guard: pressure read failure (null) -> skip the tick, no throw', async () => {
  const h = harness({ pressure: async () => null });
  await assert.doesNotReject(h.g.tick());
  assert.deepStrictEqual(h.killed, []);
});

test('guard: dumpsys failure -> logged, no kill, no throw', async () => {
  const h = harness({
    pressure: async () => ({ currentBytes: 4.0e9, limitBytes: 4.29e9, pressureSome10: 1 }),
    priorities: async () => { throw new Error('exec timeout'); },
  });
  await assert.doesNotReject(h.g.tick());
  assert.deepStrictEqual(h.killed, []);
  assert.ok(h.log.some((m) => /dumpsys/.test(m)));
});

test('guard: forgets the cooldown of an instance that is gone', async () => {
  let running = [{ id: 'i1', name: 'one', containerId: 'c1' }];
  const h = harness({
    listRunning: async () => running,
    pressure: async () => ({ currentBytes: 4.0e9, limitBytes: 4.29e9, pressureSome10: 1 }),
  });
  await h.g.tick();
  assert.ok(h.g._lastKill.has('i1'));
  running = [];
  await h.g.tick();
  assert.ok(!h.g._lastKill.has('i1')); // pruned
});
