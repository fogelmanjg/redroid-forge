// #33: the self-update helper script (src/lib/selfUpdate.sh) against a real git checkout, with
// docker, curl and setpriv replaced by stubs. Above all: local changes are never lost, whatever fails.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'src', 'lib', 'selfUpdate.sh');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-selfupdate-'));
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const sh = (cmd, cwd) => execFileSync('sh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// stubs + an origin with tags v1.0.0 (A=1) and v1.1.0 (A=2), cfg.json the same in both
const BIN = path.join(ROOT, 'bin');
fs.mkdirSync(BIN);
fs.writeFileSync(path.join(BIN, 'docker'), `#!/bin/sh
echo "docker $*" >> "$STUB_DIR/stub.log"
case "$*" in
  *" build"*) [ "\${FAIL_BUILD:-0}" = 1 ] && exit 1 ;;
  *"--force-recreate"*) touch "$STUB_DIR/rolled" ;;
esac
exit 0
`);
fs.writeFileSync(path.join(BIN, 'curl'), `#!/bin/sh
case "\${HEALTH:-ok}" in ok) exit 0;; fail) exit 7;; fail-then-ok) [ -f "$STUB_DIR/rolled" ] && exit 0 || exit 7;; esac
`);
fs.writeFileSync(path.join(BIN, 'setpriv'), '#!/bin/sh\nwhile [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n');
fs.writeFileSync(path.join(BIN, 'sleep'), '#!/bin/sh\nexit 0\n');
// #73: delegate to the real git for everything, except intercept `verify-tag` (controlled by
// VERIFY_OK) so the signature check can be exercised without a real GPG key in the test.
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
fs.writeFileSync(path.join(BIN, 'git'), `#!/bin/sh
for a in "$@"; do [ "$a" = verify-tag ] && { [ "\${VERIFY_OK:-1}" = 1 ] && exit 0 || exit 1; }; done
exec ${REAL_GIT} "$@"
`);
fs.writeFileSync(path.join(BIN, 'gpg'), '#!/bin/sh\nexit 0\n'); // import always "succeeds" in tests
const PUBKEY = path.join(ROOT, 'release.pub');
fs.writeFileSync(PUBKEY, 'dummy-armored-key\n');
for (const f of fs.readdirSync(BIN)) fs.chmodSync(path.join(BIN, f), 0o755);
sh('git init -q --bare origin.git && git clone -q origin.git work 2>/dev/null', ROOT);
const WORK = path.join(ROOT, 'work');
sh(`git config user.email t@t && git config user.name t && echo 1 > A && echo '{"x":1}' > cfg.json && git add . \
  && git commit -qm one && git tag v1.0.0 && echo 2 > A && git commit -qam two && git tag v1.1.0 \
  && git push -q origin HEAD:main --tags 2>/dev/null`, WORK);

let n = 0;
function run(action, tag, { env = {}, local } = {}) {
  const dir = path.join(ROOT, `case${++n}`);
  fs.mkdirSync(dir);
  const co = path.join(dir, 'co');
  sh(`git clone -q ${path.join(ROOT, 'origin.git')} co 2>/dev/null && git -C co checkout -q v1.0.0`, dir);
  if (local) fs.writeFileSync(path.join(co, local[0]), local[1]);
  execFileSync('sh', [SCRIPT], {
    cwd: co,
    env: {
      // #73: signed-update defaults (a configured key + a passing verify); a case overrides via `env`.
      ...process.env, RELEASE_PUBKEY: PUBKEY, VERIFY_OK: '1', ...env,
      PATH: `${BIN}:${process.env.PATH}`, STUB_DIR: dir, ACTION: action, TARGET_TAG: tag || '',
      WD: co, PROJECT: 'p', CONFIG_FILES: path.join(co, 'dc.yml'), SERVICE: 's', CONTAINER: 'c', IMAGE: 'img', PORT: '1',
      HEALTH_SECONDS: '4', LOG: path.join(dir, 'su', 'run.log'), RESULT: path.join(dir, 'su', 'last.json'),
    },
    stdio: 'ignore',
  });
  const git = (a) => sh(`git ${a}`, co).trim();
  let headTag = '';
  try { headTag = git('describe --tags --exact-match'); } catch { /* not on a tag */ }
  return {
    result: JSON.parse(fs.readFileSync(path.join(dir, 'su', 'last.json'), 'utf8')),
    headTag,
    A: fs.readFileSync(path.join(co, 'A'), 'utf8').trim(),
    cfg: fs.readFileSync(path.join(co, 'cfg.json'), 'utf8').trim(),
    stashes: git('stash list'),
    stub: fs.existsSync(path.join(dir, 'stub.log')) ? fs.readFileSync(path.join(dir, 'stub.log'), 'utf8') : '',
  };
}
const LOCAL = ['cfg.json', '{"x":9}'];

test('update: moves to the tag and keeps local changes on top', () => {
  const r = run('update', 'v1.1.0', { local: LOCAL });
  assert.equal(r.result.status, 'ok');
  assert.equal(r.headTag, 'v1.1.0');
  assert.equal(r.A, '2');
  assert.equal(r.cfg, '{"x":9}');
  assert.equal(r.stashes, '');
});

test('update with a failed build: back on the old tag, local changes kept, forge not touched', () => {
  const r = run('update', 'v1.1.0', { local: LOCAL, env: { FAIL_BUILD: '1' } });
  assert.equal(r.result.status, 'failed');
  assert.equal(r.headTag, 'v1.0.0');
  assert.equal(r.cfg, '{"x":9}');
  assert.doesNotMatch(r.stub, / up /);
});

test('update whose forge does not answer: rolled back (image and checkout), local changes kept', () => {
  const r = run('update', 'v1.1.0', { local: LOCAL, env: { HEALTH: 'fail-then-ok' } });
  assert.equal(r.result.status, 'rolled-back');
  assert.equal(r.headTag, 'v1.0.0');
  assert.equal(r.cfg, '{"x":9}');
  assert.match(r.stub, /image tag img:rollback img/);
});

test('local changes that conflict with the tag: nothing changes', () => {
  const r = run('update', 'v1.1.0', { local: ['A', '5'] });
  assert.equal(r.result.status, 'failed');
  assert.match(r.result.message, /conflict/);
  assert.equal(r.headTag, 'v1.0.0');
  assert.equal(r.A, '5');
  assert.equal(r.stashes, '');
});

test('a tag that does not exist: nothing changes', () => {
  const r = run('update', 'v7.7.7');
  assert.equal(r.result.status, 'failed');
  assert.equal(r.headTag, 'v1.0.0');
});

test('#73: a tag not signed by a known key is refused, checkout untouched', () => {
  const r = run('update', 'v1.1.0', { local: LOCAL, env: { VERIFY_OK: '0' } });
  assert.equal(r.result.status, 'failed');
  assert.match(r.result.message, /not signed by a known key/);
  assert.equal(r.headTag, 'v1.0.0'); // never moved off the old tag
  assert.equal(r.A, '1');
  assert.equal(r.cfg, '{"x":9}'); // local change intact
  assert.equal(r.stashes, '');
});

test('#73: with no release key configured, an update is refused (rebuild/recreate unaffected)', () => {
  const r = run('update', 'v1.1.0', { env: { RELEASE_PUBKEY: '' } });
  assert.equal(r.result.status, 'failed');
  assert.match(r.result.message, /no release signing key/);
  assert.equal(r.headTag, 'v1.0.0');
});

test('rebuild and recreate keep the checkout as it is', () => {
  for (const action of ['rebuild', 'recreate']) {
    const r = run(action, '', { local: LOCAL });
    assert.equal(r.result.status, 'ok', action);
    assert.equal(r.headTag, 'v1.0.0');
    assert.equal(r.cfg, '{"x":9}');
  }
  assert.match(run('recreate').stub, /--force-recreate/);
});
