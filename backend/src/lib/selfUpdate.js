'use strict';

// Update, rebuild or recreate redroid-forge from its own UI (#33).
//
// The forge cannot replace the container it runs in. It used to start a one-shot helper CONTAINER
// with the Docker socket bind-mounted in to do the work -- i.e. it handed a child full host root.
// #71 piece 2 removes that: the orchestration is brokered by the privileged helper PROCESS on the
// host (helper/selfUpdateHost.js), which survives the forge being recreated, re-derives the compose
// context from Docker itself, re-validates action/tag, and runs the unchanged selfUpdate.sh. This
// module is now a thin client over that broker + the pure "what may this checkout do" logic and the
// result/log readers (the script writes them into the forge's own data dir).
//
// "update" is offered only when the checkout sits exactly on a release tag (how a production install
// is kept); a checkout that follows a branch (development) only gets "rebuild" and "recreate".

const fs = require('fs');
const path = require('path');
const forgeHelper = require('./forgeHelper');

const SELF = process.env.REDROID_FORGE_SELF_CONTAINER || 'redroid-forge';
const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'self-update');
const ACTIONS = ['update', 'rebuild', 'recreate'];
const TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;

function selfPort() { return process.env.PORT || '8080'; }

function httpError(status, message) {
  const e = new Error(message);
  e.httpStatus = status;
  return e;
}

// Where this forge comes from, re-derived by the helper off the forge's own container's compose
// labels. -> null when it is not a compose container (then the UI says it cannot do this). Throws
// if the helper is unreachable (overview/route surface that as its own message).
async function context({ helper = forgeHelper } = {}) {
  const reply = await helper.selfUpdateContext(SELF);
  const ctx = reply && reply.context;
  if (!ctx) return null;
  return { ...ctx, port: selfPort() };
}

async function status(ctx, { helper = forgeHelper } = {}) {
  const reply = await helper.selfUpdateStatus({ container: ctx.container, port: ctx.port });
  return reply.status;
}

async function isRunning({ helper = forgeHelper } = {}) {
  try { return (await helper.selfUpdateRunning()).running === true; } catch { return false; }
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

async function start(ctx, { action, tag, allowOlder = false, helper = forgeHelper, dataDir = DATA_DIR } = {}) {
  if (!ACTIONS.includes(action)) throw httpError(400, `action must be one of ${ACTIONS.join(', ')}`);
  if (action === 'update' && !TAG_RE.test(String(tag || ''))) throw httpError(400, 'update needs a release tag such as v1.2.3');
  if (await isRunning({ helper })) throw httpError(409, 'An update, rebuild or recreate is already running');
  if (action === 'update') {
    const st = await status(ctx, { helper });
    if (!allowedActions(st).update) {
      throw httpError(409, `The checkout is not on a release tag (${st && st.branch ? `branch ${st.branch}` : st && st.head}): update it by hand, or use rebuild`);
    }
    const older = olderThanData(tag);
    if (older && allowOlder !== true) throw httpError(409, older);
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const logName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${action}.log`;
  try { fs.unlinkSync(path.join(dataDir, 'last.json')); } catch { /* none */ }
  fs.writeFileSync(path.join(dataDir, 'running.json'), JSON.stringify({ action, tag: tag || null, log: logName, startedAt: new Date().toISOString() }));
  try {
    await helper.selfUpdateStart({ container: ctx.container, action, tag, port: ctx.port, logName });
  } catch (e) {
    throw httpError(e.code === 'HELPER_UNAVAILABLE' ? 503 : 409, `could not start the update: ${e.message}`);
  }
  return { started: true, action, tag: tag || null, log: logName };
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

// What the UI shows: where the forge comes from, what it may do, and how the last run went.
async function overview() {
  let ctx;
  try {
    ctx = await context();
  } catch (e) {
    return { available: false, reason: `The privileged helper that performs self-update is not reachable: ${e.message}` };
  }
  if (!ctx) return { available: false, reason: 'This forge was not started with Docker Compose, so it cannot rebuild itself.' };
  let st = null;
  let statusError = null;
  try { st = await status(ctx); } catch (e) { statusError = e.message; }
  const running = await isRunning();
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
  olderThanData, context, status, isRunning, start, overview, allowedActions, lastResult, lastLog, TAG_RE, ACTIONS,
};
