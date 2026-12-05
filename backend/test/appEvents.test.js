// #49: crashes and unexpected closures, from Android's exit-info and dropbox.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ev = require('../src/lib/appEvents');

const EXIT_INFO = `ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)
  package: com.ea.game.pvz2_row
    Historical Process Exit for uid=10120
        ApplicationExitInfo #0:
          timestamp=2026-12-05 13:20:00.500 pid=4321 realUid=10120 packageUid=10120 definingUid=10120 user=0
          process=com.ea.game.pvz2_row reason=3 (LOW MEMORY) subreason=0 (UNKNOWN) status=0
          importance=100 pss=0.00 rss=1500MB description=lmk state=empty trace=null
        ApplicationExitInfo #1:
          timestamp=2026-12-05 13:10:00.000 pid=4000 realUid=10120 packageUid=10120 definingUid=10120 user=0
          process=com.ea.game.pvz2_row reason=4 (APP CRASH(EXCEPTION)) subreason=0 (UNKNOWN) status=0
          importance=100 pss=0.00 rss=900MB description=crash state=empty trace=null
  package: com.android.providers.contacts
    Historical Process Exit for uid=10010
        ApplicationExitInfo #0:
          timestamp=2026-12-05 13:17:50.110 pid=1374 realUid=10010 packageUid=10010 definingUid=10010 user=0
          process=android.process.acore reason=10 (USER REQUESTED) subreason=24 (KILL BACKGROUND) status=0
          importance=400 pss=0.00 rss=0.00 description=kill all background state=empty trace=null
  package: com.android.vending
    Historical Process Exit for uid=10047
        ApplicationExitInfo #0:
          timestamp=2026-12-05 13:21:00.000 pid=5000 realUid=10047 packageUid=10047 definingUid=10047 user=0
          process=com.android.vending:background reason=3 (LOW MEMORY) subreason=0 (UNKNOWN) status=0
          importance=400 pss=0.00 rss=80MB description=lmk state=empty trace=null
`;
const DROPBOX = `Drop box contents: 3 entries
Searching for: data_app_crash

========================================
2026-12-05 13:10:00 data_app_crash (text, 300 bytes)
Process: com.ea.game.pvz2_row
java.lang.IllegalStateException: boom
========================================
2026-12-05 11:00:00 data_app_crash (text, 300 bytes)
Process: com.other.app
java.lang.Error: other
`;

test('exit-info is parsed, and only the closures that are not routine become events', () => {
  const exits = ev.parseExitInfo(EXIT_INFO);
  assert.equal(exits.length, 4);
  assert.deepEqual(exits[0], {
    package: 'com.ea.game.pvz2_row', at: Date.parse('2026-12-05T13:20:00.500Z'), pid: 4321, process: 'com.ea.game.pvz2_row',
    reason: 3, reasonName: 'LOW MEMORY', subreason: 'UNKNOWN', importance: 100, pssMb: 0, rssMb: 1500, description: 'lmk',
  });
  assert.equal(exits[1].reasonName, 'APP CRASH(EXCEPTION)'); // a parenthesis inside the reason itself
  assert.equal(exits[2].subreason, 'KILL BACKGROUND');
  const events = ev.toEvents(exits, { userApps: new Set(['com.ea.game.pvz2_row']) });
  assert.deepEqual(events.map((e) => [e.type, e.process, e.was, e.userApp]), [
    ['low-memory', 'com.ea.game.pvz2_row', 'foreground', true],
    ['crash', 'com.ea.game.pvz2_row', 'foreground', true],
    ['low-memory', 'com.android.vending:background', 'cached', false],
  ]); // the "user requested" kill is routine and left out
  assert.equal(events[0].memoryMb, 1500);
  assert.equal(events[2].app, 'com.android.vending');
});

test('dropbox entries are matched to the event by process and time', () => {
  const entries = ev.parseDropbox(DROPBOX);
  assert.equal(entries.length, 2);
  const [crash] = ev.toEvents(ev.parseExitInfo(EXIT_INFO)).filter((e) => e.type === 'crash');
  assert.match(ev.matchDropbox(entries, crash).text, /IllegalStateException: boom/);
  assert.equal(ev.matchDropbox(entries, { ...crash, at: crash.at + 3600 * 1000 }), null);
});

test('collect keeps what is new once, saves the crash text, and lists with filters', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ev-'));
  try {
    const now = Date.parse('2026-12-05T14:00:00Z');
    const exec = async (cid, argv) => {
      const cmd = argv.join(' ');
      if (cmd === 'dumpsys activity exit-info') return EXIT_INFO;
      if (cmd === 'pm list packages -3') return 'package:com.ea.game.pvz2_row\n';
      if (cmd === 'dumpsys dropbox --print data_app_crash') return DROPBOX;
      return '';
    };
    const inst = { id: 'i1', name: 'pvz2', containerId: 'c' };
    const fresh = await ev.collect(inst, { exec, dir, now });
    assert.equal(fresh.length, 3);
    assert.equal((await ev.collect(inst, { exec, dir, now })).length, 0, 'nothing new the second time');
    const crash = fresh.find((e) => e.type === 'crash');
    assert.equal(crash.hasText, true);
    assert.match(fs.readFileSync(ev.textFile('i1', crash.id, { dir }), 'utf8'), /boom/);
    assert.equal(fs.statSync(ev.textFile('i1', crash.id, { dir })).mode & 0o777, 0o600);
    const all = ev.list([inst], {}, { dir, crashDir: dir });
    assert.deepEqual(all.map((e) => e.type), ['low-memory', 'low-memory', 'crash']); // newest first
    assert.equal(all[0].instanceName, 'pvz2');
    assert.equal(ev.list([inst], { userOnly: true }, { dir, crashDir: dir }).length, 2);
    assert.equal(ev.list([inst], { inUseOnly: true }, { dir, crashDir: dir }).length, 2);
    assert.equal(ev.list([inst], { types: ['crash'] }, { dir, crashDir: dir }).length, 1);
    assert.equal(ev.list([inst], { app: 'VENDING' }, { dir, crashDir: dir }).length, 1);
    assert.equal(ev.list([inst], { since: Date.parse('2026-12-05T13:15:00Z') }, { dir, crashDir: dir }).length, 2);
    assert.equal(ev.textFile('i1', '../../etc/passwd', { dir }), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('Android restarts kept by crashLogs show up as events', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-'));
  try {
    fs.mkdirSync(path.join(dir, 'i1', '2026-11-26T13-43-01Z'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'i1', '2026-11-26T13-43-01Z', 'logcat.txt.gz'), 'x');
    const [e] = ev.restartEvents('i1', { crashDir: dir });
    assert.equal(e.type, 'android-restart');
    assert.equal(e.at, Date.parse('2026-11-26T13:43:01Z'));
    assert.deepEqual(e.files, ['logcat.txt.gz']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('retention: newest first, a cap and an age limit', () => {
  const now = 1e12;
  const events = [{ at: now - 1 }, { at: now - ev.KEEP_MS - 1 }, { at: now - 2 }];
  assert.deepEqual(ev.selectToKeep(events, { now }).map((e) => e.at), [now - 1, now - 2]);
  assert.equal(ev.selectToKeep(events, { now, keepLast: 1 }).length, 1);
});
