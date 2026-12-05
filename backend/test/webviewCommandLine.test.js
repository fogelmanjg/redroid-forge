// #65: the old WebView command line is removed only when it is exactly the one this project wrote.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const wcl = require('../src/lib/webviewCommandLine');

// Runs the real shell script against a temporary file standing in for /data/local/tmp/...
function runAgainst(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcl-'));
  const f = path.join(dir, 'webview-command-line');
  if (content !== null) fs.writeFileSync(f, `${content}\n`);
  const out = execFileSync('sh', ['-c', wcl.removeLegacyScript().replace(wcl.PATH, f)]).toString();
  const left = fs.existsSync(f);
  fs.rmSync(dir, { recursive: true, force: true });
  return { out, left };
}

test('removes the file when it holds exactly the legacy line', () => {
  assert.deepEqual(runAgainst(wcl.LEGACY_LINE), { out: 'removed\n', left: false });
});

test('leaves a command line someone wrote by hand', () => {
  assert.deepEqual(runAgainst('_ --enable-logging'), { out: '', left: true });
  assert.deepEqual(runAgainst(`${wcl.LEGACY_LINE} --enable-logging`), { out: '', left: true });
});

test('no file is fine and is not an error', () => {
  assert.deepEqual(runAgainst(null), { out: '', left: false });
});

test('removeLegacy reports whether it removed something', async () => {
  const yes = async () => ({ stdout: 'removed\n' });
  const no = async () => ({ stdout: '' });
  assert.equal(await wcl.removeLegacy('cid', { exec: yes, delayMs: 1 }), true);
  assert.equal(await wcl.removeLegacy('cid', { exec: no, delayMs: 1 }), false);
});
