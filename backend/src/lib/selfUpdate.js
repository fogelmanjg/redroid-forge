'use strict';

// Update, rebuild or recreate redroid-forge from its own UI (#33).
//
// The forge cannot replace the container it runs in, so it starts a one-shot helper container that
// does the work (selfUpdate.sh): the forge's own image, the checkout and the Docker socket mounted at
// their host paths, host network (to check that the new forge answers on its port). Where the
// checkout is, which compose files and project, comes from the labels Docker Compose put on this
// app's own container -- nothing to configure.
//
// "update" is offered only when the checkout sits exactly on a release tag (how a production
// install is kept); a checkout that follows a branch (development) only gets "rebuild" and
// "recreate", so it is never taken off its branch.

const fs = require('fs');
const path = require('path');
const Docker = require('dockerode');

const docker = new Docker();
const SELF = process.env.REDROID_FORGE_SELF_CONTAINER || 'redroid-forge';
const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'self-update');
const SCRIPT = '/app/backend/src/lib/selfUpdate.sh';
const ACTIONS = ['update', 'rebuild', 'recreate'];
const TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

function httpError(status, message) {
  const e = new Error(message);
  e.httpStatus = status;
  return e;
}

// Where this forge comes from, read off its own container. -> null when it is not a compose
// container (then the UI says it cannot do this).
async function context({ inspect = (name) => docker.getContainer(name).inspect() } = {}) {
  let info;
  try { info = await inspect(SELF); } catch { return null; }
  const l = info.Config.Labels || {};
  const wd = l['com.docker.compose.project.working_dir'];
  if (!wd || !l['com.docker.compose.project']) return null;
  return {
    container: info.Name.replace(/^\//, ''),
    imageId: info.Image,
    image: info.Config.Image,
    workingDir: wd,
    project: l['com.docker.compose.project'],
    configFiles: l['com.docker.compose.project.config_files'] || path.join(wd, 'docker-compose.yml'),
    service: l['com.docker.compose.service'],
    port: process.env.PORT || '8080',
  };
}

function helperName(ctx) { return `${ctx.container}-self-update`; }

async function isRunning(ctx) {
  try {
    const i = await docker.getContainer(helperName(ctx)).inspect();
    return i.State.Running;
  } catch { return false; }
}

function helperSpec(ctx, { action, tag = '', logName }) {
  const hostData = path.join(ctx.workingDir, 'backend', 'data', 'self-update');
  return {
    name: helperName(ctx),
    Image: ctx.imageId,
    Entrypoint: ['sh', SCRIPT],
    Cmd: [],
    WorkingDir: ctx.workingDir,
    Labels: { 'redroid-forge.self-update': ctx.container },
    Env: [
      `ACTION=${action}`, `TARGET_TAG=${tag}`, `WD=${ctx.workingDir}`, `PROJECT=${ctx.project}`,
      `CONFIG_FILES=${ctx.configFiles}`, `SERVICE=${ctx.service}`, `CONTAINER=${ctx.container}`,
      `IMAGE=${ctx.image}`, `PORT=${ctx.port}`,
      `LOG=${hostData}/${logName}`, `RESULT=${hostData}/last.json`,
    ],
    HostConfig: {
      NetworkMode: 'host',
      AutoRemove: true,
      Binds: [`${ctx.workingDir}:${ctx.workingDir}`, '/var/run/docker.sock:/var/run/docker.sock'],
    },
  };
}

// The checkout's state (tag or branch, local changes), from a short helper run.
async function status(ctx) {
  const spec = helperSpec(ctx, { action: 'status', logName: 'status.log' });
  spec.name = `${helperName(ctx)}-status`;
  spec.HostConfig.AutoRemove = false;
  try { await docker.getContainer(spec.name).remove({ force: true }); } catch { /* none */ }
  const c = await docker.createContainer(spec);
  try {
    await c.start();
    await c.wait();
    const raw = await c.logs({ stdout: true, stderr: false });
    const text = demux(raw).trim().split('\n').pop();
    return JSON.parse(text);
  } finally {
    try { await c.remove({ force: true }); } catch { /* gone */ }
  }
}

// Docker's multiplexed log stream (8-byte frame headers) -> text.
function demux(buf) {
  if (!Buffer.isBuffer(buf)) return String(buf || '');
  let out = '';
  let i = 0;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i + 4);
    out += buf.slice(i + 8, i + 8 + len).toString('utf8');
    i += 8 + len;
  }
  return out || buf.toString('utf8');
}

function lastResult(dir = DATA_DIR) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'last.json'), 'utf8')); } catch { return null; }
}

function lastLog(dir = DATA_DIR) {
  const r = lastResult(dir);
  const name = r && r.log;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^\d.*\.log$/.test(f)).sort(); } catch { /* none */ }
  const file = name || files[files.length - 1];
  if (!file) return '';
  try { return fs.readFileSync(path.join(dir, path.basename(file)), 'utf8').slice(-20000); } catch { return ''; }
}

// Pure: which actions a checkout allows.
function allowedActions(st) {
  return { update: Boolean(st && st.tag && TAG_RE.test(st.tag)), rebuild: true, recreate: true };
}

// #66: an update to a release older than the newest version that already used this data -> the reason,
// or null. That version does not know what the newer ones stored (see dataVersion.js).
function olderThanData(tag, { dv = require('./dataVersion') } = {}) {
  const target = String(tag || '').replace(/^v/, '');
  const newest = (dv.read() || {}).newest || dv.CURRENT;
  // eslint-disable-next-line global-require
  if (require('./knownDb').compareVersions(target, newest) >= 0) return null;
  return `${tag} is older than redroid-forge ${newest}, which already used this data. It does not know what `
    + `came after it: settings and fields added later are not shown or applied, and can be lost if that `
    + 'version rewrites the record that holds them. '
    + 'To go back anyway, confirm it (allowOlder).';
}

// Another line (1.7 -> 2.0) handles another kind of instance: that is a migration, not an update.
function differentLine(tag, installed = require('./versionCheck').getInstalledVersion()) {
  // eslint-disable-next-line global-require
  if (require('./versionCheck').sameLine(tag, installed)) return null;
  return `${tag} is another line of redroid-forge, not an update of ${installed}: install it separately and move the instances (docs/MIGRATING.md).`;
}

async function start(ctx, { action, tag, allowOlder = false }) {
  if (!ACTIONS.includes(action)) throw httpError(400, `action must be one of ${ACTIONS.join(', ')}`);
  if (action === 'update' && !TAG_RE.test(String(tag || ''))) throw httpError(400, 'update needs a release tag such as v1.2.3');
  if (await isRunning(ctx)) throw httpError(409, 'An update, rebuild or recreate is already running');
  if (action === 'update') {
    const st = await status(ctx);
    if (!allowedActions(st).update) {
      throw httpError(409, `The checkout is not on a release tag (${st.branch ? `branch ${st.branch}` : st.head}): update it by hand, or use rebuild`);
    }
    const otherLine = differentLine(tag);
    if (otherLine) throw httpError(409, otherLine);
    const older = olderThanData(tag);
    if (older && allowOlder !== true) throw httpError(409, older);
  }
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const logName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${action}.log`;
  try { fs.unlinkSync(path.join(DATA_DIR, 'last.json')); } catch { /* none */ }
  fs.writeFileSync(path.join(DATA_DIR, 'running.json'), JSON.stringify({ action, tag: tag || null, log: logName, startedAt: new Date().toISOString() }));
  const c = await docker.createContainer(helperSpec(ctx, { action, tag, logName }));
  await c.start();
  return { started: true, action, tag: tag || null, log: logName };
}

// What the UI shows: where the forge comes from, what it may do, and how the last run went.
async function overview() {
  const ctx = await context();
  if (!ctx) return { available: false, reason: 'This forge was not started with Docker Compose, so it cannot rebuild itself.' };
  let st = null;
  let statusError = null;
  try { st = await status(ctx); } catch (e) { statusError = e.message; }
  const running = await isRunning(ctx);
  let pending = null;
  try { pending = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'running.json'), 'utf8')); } catch { /* none */ }
  const last = lastResult();
  // Instances with a video session open right now (lib/videoSessions.js tracker): the confirmation
  // names them, since a new VA-API daemon would cut them.
  const store = require('./store');
  const videoMemory = require('./videoMemory');
  const openSessions = store.readAll().filter((i) => videoMemory.hasOpen(i.id)).map((i) => i.name);
  return {
    openSessions,
    available: true,
    workingDir: ctx.workingDir,
    checkout: st,
    statusError,
    actions: allowedActions(st),
    running,
    pending: running ? pending : null,
    last: last ? { ...last, log: lastLog() } : null,
  };
}

module.exports = {
  differentLine, olderThanData, context, status, start, overview, allowedActions, helperSpec, demux, lastResult, TAG_RE, ACTIONS };
