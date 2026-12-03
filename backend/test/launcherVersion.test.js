// #67: the launcher version the page expects is the one this forge ships, and the launcher reads the
// link's `launcher=` (the version it needs).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'launcher', 'linux', 'scrcpy-redroid-launcher');

test('the page and the launcher script agree on the current launcher version', () => {
  const script = Number(fs.readFileSync(SCRIPT, 'utf8').match(/^LAUNCHER_VERSION=(\d+)$/m)[1]);
  const page = Number(fs.readFileSync(path.join(ROOT, 'frontend', 'scrcpyLauncher.js'), 'utf8').match(/CURRENT_LAUNCHER_VERSION = (\d+)/)[1]);
  assert.equal(page, script);
});

test('parse_profile reads launcher=<N> and still applies the options it knows', () => {
  // Source only the functions (everything before the link handling) and call parse_profile.
  const src = fs.readFileSync(SCRIPT, 'utf8');
  const funcs = src.slice(src.indexOf('# %XX decoding'), src.indexOf('valid_target()'));
  const out = execFileSync('bash', ['-c', `log() { :; }\n${funcs}\nparse_profile 'max-size=800&launcher=9&bogus=1'\necho "$PROFILE_NEEDS|\${PROFILE_ARGS[*]}"`], { encoding: 'utf8' });
  assert.equal(out.trim(), '9|--max-size=800');
});
