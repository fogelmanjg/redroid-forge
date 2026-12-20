'use strict';

// #71 piece 2 -- self-update, HOST side. Before the proxy, the forge updated itself by starting a
// one-shot container with the docker socket bind-mounted in -- i.e. it handed a child full host
// root, exactly what #71 removes (and the proxy now forbids that bind). So the orchestration moves
// here, to the long-lived root helper PROCESS: it survives the forge container being recreated
// (it is not managed by compose), re-derives the compose context from Docker itself (never trusting
// a path the forge sent), re-validates action/tag, and runs the UNCHANGED selfUpdate.sh on the host.
//
// All I/O is injectable (execFile/spawn/fs) so the validation + wiring are unit-testable without a
// real Docker or a real checkout.

const path = require('path');

const ACTIONS = ['update', 'rebuild', 'recreate'];
const TAG_RE = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/; // a docker name/id, nothing that could be an arg or a path
const PORT_RE = /^\d{1,5}$/;
const LOGNAME_RE = /^[A-Za-z0-9._-]+\.log$/; // no '/', no traversal -- it is joined onto the data dir

function bad(message) { const e = new Error(message); e.code = 'SU_BAD_REQUEST'; return e; }

function createSelfUpdateHost({
  execFile = require('child_process').execFile,
  spawn = require('child_process').spawn,
  fs = require('fs'),
} = {}) {
  let running = false; // one self-update at a time; tracked across this helper process's life

  function execFileAsync(file, args, opts = {}) {
    return new Promise((resolve, reject) => {
      execFile(file, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
        if (err) { err.stderr = stderr; return reject(err); }
        resolve(String(stdout));
      });
    });
  }

  function assertContainer(name) {
    if (!name || !CONTAINER_RE.test(name)) throw bad(`invalid container name ${JSON.stringify(name)}`);
    return name;
  }

  // Re-derive the compose context from the real Docker (the helper has the real socket), the same
  // facts the forge used to read off its own container's labels. Returns ctx or null (not a compose
  // container -> self-update is unavailable).
  async function context({ container }) {
    assertContainer(container);
    let info;
    try {
      const out = await execFileAsync('docker', ['inspect', container]);
      info = JSON.parse(out)[0];
    } catch { return null; }
    if (!info) return null;
    const l = (info.Config && info.Config.Labels) || {};
    const wd = l['com.docker.compose.project.working_dir'];
    if (!wd || !l['com.docker.compose.project']) return null;
    return {
      container: String(info.Name || '').replace(/^\//, '') || container,
      imageId: info.Image,
      image: info.Config.Image,
      workingDir: wd,
      project: l['com.docker.compose.project'],
      configFiles: l['com.docker.compose.project.config_files'] || path.join(wd, 'docker-compose.yml'),
      service: l['com.docker.compose.service'],
    };
  }

  function scriptEnv(ctx, { action, tag = '', port, logName }) {
    const dataDir = path.join(ctx.workingDir, 'backend', 'data', 'self-update');
    return {
      ...process.env,
      ACTION: action,
      TARGET_TAG: tag,
      WD: ctx.workingDir,
      PROJECT: ctx.project,
      CONFIG_FILES: ctx.configFiles,
      SERVICE: ctx.service,
      CONTAINER: ctx.container,
      IMAGE: ctx.image,
      PORT: String(port || ''),
      LOG: logName ? path.join(dataDir, logName) : path.join(dataDir, 'status.log'),
      RESULT: path.join(dataDir, 'last.json'),
      // #73: the armored GPG public key the update tag must be signed by (empty -> UI updates are
      // refused; rebuild/recreate are unaffected). The helper owns this path, not the forge.
      RELEASE_PUBKEY: process.env.REDROID_FORGE_RELEASE_PUBKEY || '',
    };
  }

  function scriptPath(ctx) { return path.join(ctx.workingDir, 'backend', 'src', 'lib', 'selfUpdate.sh'); }

  // ACTION=status: run to completion, return the parsed checkout state.
  async function status({ container, port }) {
    const ctx = await context({ container });
    if (!ctx) return null;
    if (port != null && !PORT_RE.test(String(port))) throw bad('invalid port');
    const out = await execFileAsync('sh', [scriptPath(ctx)], { env: scriptEnv(ctx, { action: 'status', port }) });
    const line = out.trim().split('\n').pop();
    return JSON.parse(line);
  }

  // Start an update/rebuild/recreate, detached: it outlives this request (and recreates the forge
  // container) while the helper process keeps running. One at a time.
  async function start({ container, action, tag, port, logName, extraConfigFiles = [] }) {
    if (!ACTIONS.includes(action)) throw bad(`action must be one of ${ACTIONS.join(', ')}`);
    if (action === 'update' && !TAG_RE.test(String(tag || ''))) throw bad('update needs a release tag such as v1.2.3');
    if (port != null && !PORT_RE.test(String(port))) throw bad('invalid port');
    if (!logName || !LOGNAME_RE.test(logName)) throw bad('invalid log name');
    if (running) { const e = new Error('a self-update is already running'); e.code = 'SU_RUNNING'; throw e; }
    const ctx = await context({ container });
    if (!ctx) throw bad('not a compose container -- cannot self-update');

    // #71 piece 4: extra generated compose file(s) (the ports override from forge-republish)
    // appended to the chain, so their `ports:` merge in AND the container's config_files label
    // captures them -- they then survive later self-updates automatically. These paths are built
    // by the helper itself (never sent by the forge), so no extra validation is needed here.
    const effCtx = extraConfigFiles.length
      ? { ...ctx, configFiles: [ctx.configFiles, ...extraConfigFiles].filter(Boolean).join(',') }
      : ctx;

    const dataDir = path.join(ctx.workingDir, 'backend', 'data', 'self-update');
    try { fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); } catch { /* best effort */ }

    running = true;
    const child = spawn('sh', [scriptPath(ctx)], {
      env: scriptEnv(effCtx, { action, tag, port, logName }),
      detached: true,
      stdio: 'ignore',
    });
    child.on('exit', () => { running = false; });
    child.on('error', () => { running = false; });
    child.unref();
    return { started: true, action, tag: tag || null, log: logName };
  }

  function isRunning() { return { running }; }

  return { context, status, start, isRunning, ACTIONS, TAG_RE };
}

module.exports = { createSelfUpdateHost, ACTIONS, TAG_RE, CONTAINER_RE, LOGNAME_RE };
