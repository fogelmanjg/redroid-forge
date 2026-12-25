const path = require('path');
const Docker = require('dockerode');
const { buildSingleFileTar } = require('./tarFile');
const dockerProxyPolicy = require('./dockerProxyPolicy');

// A pure adapter over dockerode — it ports container-runtime.service.ts from
// plenum-redroid, without the rest of its dependencies.
// #71 piece 2: in production this points at the filtering proxy's restricted socket, not the raw
// docker socket -- so the forge cannot create arbitrary containers or touch ones it does not own.
// Defaults to the raw socket for backward compat (and dev until the proxy is proven); compose sets
// REDROID_FORGE_DOCKER_SOCK to the proxy socket to turn the restriction on.
const docker = new Docker({ socketPath: process.env.REDROID_FORGE_DOCKER_SOCK || '/var/run/docker.sock' });

// #71 piece 2: which forge owns the containers it creates (dev vs prod on the same host). Optional;
// unset -> no owner id on the labels (single-forge host, backward compatible). The proxy enforces
// the match when both sides are configured.
function forgeOwner() { return process.env.REDROID_FORGE_ID || undefined; }

// #1.6.9 (instance isolation): the dedicated Docker network the hardened forge puts instances on.
// It is created with inter-container communication disabled (compose: enable_icc=false) so a
// malicious app inside one instance cannot reach another instance's ADB -- or the forge API -- over
// the shared docker0 bridge (the old default). The forge keeps a FIXED IP on this network and the
// privileged helper is the ONE thing allowed to open the forge->instance path through it; everything
// else within the bridge is dropped. The forge does NOT (and by dockerProxyPolicy cannot) manage
// networks itself: this network is provisioned by compose and the firewall by the helper.
//
// Empty/unset -> legacy behavior: instances land on the default bridge. That is the privileged /
// non-migrated path, where the forge is root-equivalent by design and host isolation is not claimed
// anyway (docs/SECURITY-MODEL.md), so there is nothing to isolate instances FROM.
function instanceNetwork(env = process.env) {
  const n = (env.REDROID_FORGE_INSTANCE_NETWORK || '').trim();
  return n || null;
}

async function listLocalImageTags() {
  const images = await docker.listImages();
  const tags = new Set();
  for (const img of images) {
    for (const t of img.RepoTags || []) tags.add(t);
  }
  return tags;
}

// Redroid needs direct access to /dev/binder* (mounted via binds) and, for
// gpuMode=host, to the rest of the host's GPU devices — plenum-redroid solves
// this with Privileged:true instead of listing /dev/dri by hand (see
// instance-orchestrator.service.ts:170), and the same criterion is kept here.
// The container's memory limit: the chosen memory plus the video-session headroom (#54).
function limitBytes(memoryMb) {
  return require('./videoMemory').containerLimitMb(memoryMb) * 1024 * 1024;
}
// Docker's MemorySwap is memory + swap: the limit plus the swap the instance may use (#39, 0 = none).
function memorySwapBytes(memoryMb, swapMb) {
  return limitBytes(memoryMb) + (swapMb || 0) * 1024 * 1024;
}

async function create({
  name, image, cmd, binds, adbPort, memoryMb, swapMb, cpusetCpus, cpus, pidsLimit, bindHosts = ['127.0.0.1'],
  // #70: when set, build an UNPRIVILEGED container instead. `instanceId` names the parent cgroup
  // slice that holds the real limits (instanceCgroup.js sets them after start, NOT here -- a scope
  // limit could be raised from inside); `loopRules`/`renderNode`/`payloadDir` come from the caller
  // while it holds the boot-queue token (loopReservation.js, payloadAssembly.js).
  unprivileged = false, instanceId, loopRules = [], renderNode, payloadDir = null,
}) {
  // Localhost-only by default (docs/ROADMAP.md Phase 6) -- redroid itself has no access control,
  // so whatever can reach this port owns the instance. One entry per host interface the caller
  // opted into; Docker supports binding the same container port to several host interfaces.
  const PortBindings = { '5555/tcp': bindHosts.map((HostIp) => ({ HostIp, HostPort: String(adbPort) })) };

  // Fork-storm containment net (instanceCgroup.DEFAULT_PIDS_LIMIT): applied to EVERY instance,
  // unlike the opt-in limits above. Docker's PidsLimit uses -1 for "no ceiling", which is what
  // pidsLimit === 0 (explicit opt-out) means. Privileged instances carry it on their own
  // HostConfig (below); unprivileged ones get it on the parent slice via instanceCgroup instead.
  const resolvedPids = require('./instanceCgroup').resolvePidsLimit(pidsLimit);
  const pidsHostConfig = resolvedPids === 0 ? -1 : resolvedPids;

  let createConfig;
  if (unprivileged) {
    // eslint-disable-next-line global-require
    const sandbox = require('./instanceSandbox');
    // eslint-disable-next-line global-require
    const binder = require('./binder');
    // Make sure the sandbox's bind sources (setup.sh + a static busybox) exist on the host at the
    // configured host paths before we reference them -- a no-op on a forge run directly on the host.
    await sandbox.ensureHostAssets();
    // #88: the device-cgroup rules must match the REAL binder major of the bound nodes -- binderfs
    // (238) or legacy misc (10). Derived from `binds` (which already carries the binder binds) +
    // the host snapshot the helper filled (loadHostNodes ran in the create flow before this).
    const binderRules = binder.binderDeviceRules(binds);
    createConfig = {
      name,
      Image: image,
      Entrypoint: sandbox.entrypoint(),
      Cmd: sandbox.wrapCmd(cmd),
      Labels: dockerProxyPolicy.ownerLabels('instance', { owner: forgeOwner() }),
      HostConfig: {
        ...sandbox.hostConfig({ instanceId, loopRules, renderNode, binderRules }),
        Binds: [...binds, ...sandbox.assetBinds({ payloadDir })],
        PortBindings,
        // #1.6.9: isolate this instance onto the dedicated, inter-container-isolated network when the
        // host is configured for it (see instanceNetwork()). Unset -> default bridge (legacy).
        ...(instanceNetwork() ? { NetworkMode: instanceNetwork() } : {}),
        // NO Memory/MemorySwap/CpusetCpus here: those go on the parent slice (above this
        // instance's cgroup namespace), which the instance cannot reach -- see instanceCgroup.js.
      },
      ExposedPorts: { '5555/tcp': {} },
    };
  } else {
    createConfig = {
      name,
      Image: image,
      Cmd: cmd,
      Labels: dockerProxyPolicy.ownerLabels('instance', { owner: forgeOwner() }),
      HostConfig: {
        Privileged: true,
        Binds: binds,
        PortBindings,
        // #1.6.9: same isolated-network attach as the unprivileged branch when configured. A
        // privileged instance is root-equivalent anyway, but isolating it still blocks the
        // instance->instance and instance->forge-API bridge paths when the host opts in.
        ...(instanceNetwork() ? { NetworkMode: instanceNetwork() } : {}),
        RestartPolicy: { Name: 'unless-stopped' },
        // MemorySwap == Memory (not left to Docker's own default, and not -1/unlimited): a cap
        // with unlimited swap behind it is not really a hard cap -- Android can keep growing
        // past it by swapping instead of ever triggering the cgroup OOM kill, which defeats the
        // point (see updateResources' comment for the Update API's own version of this).
        // #54: plus the video-session headroom (lib/videoMemory.js); Android still sees memoryMb.
        // #39: plus the swap the user chose for the instance, if any (a bounded amount, never -1).
        ...(memoryMb ? { Memory: limitBytes(memoryMb), MemorySwap: memorySwapBytes(memoryMb, swapMb) } : {}),
        ...(cpusetCpus ? { CpusetCpus: cpusetCpus } : {}),
        // #81: a real CPU quota (cores), separate from the cpuset's "which cores".
        ...(cpus ? { NanoCpus: Math.round(cpus * 1e9) } : {}),
        // The fork-storm containment net (see `resolvedPids` above). Always set, not opt-in.
        PidsLimit: pidsHostConfig,
      },
      ExposedPorts: { '5555/tcp': {} },
    };
  }
  const container = await docker.createContainer(createConfig);
  return container.id;
}

// Live update of an already-running (or stopped) container's resource limits -- unlike width/
// height/dpi/fps (RECREATE_FIELDS-style in jg-dashboard, since those are kernel cmdline
// arguments baked in at create time), Docker's own Update API supports changing Memory/
// CpusetCpus on a container that already exists, no stop/recreate needed.
// #39: `swapMb` is the instance's swap (0 = none); give it whenever memoryMb is given, since
// MemorySwap is always rewritten together with Memory.
async function updateResources(containerId, {
  memoryMb, swapMb, cpusetCpus, cpus, pidsLimit,
}) {
  const update = {};
  if (memoryMb) {
    update.Memory = limitBytes(memoryMb);
    // Docker's Update API rejects a new Memory limit on its own if the container's current
    // MemorySwap would end up smaller than it (found for real: a container created with no
    // limit at all gets a 409 "Memory limit should be smaller than already set memoryswap
    // limit" otherwise) -- MemorySwap == Memory means no swap beyond the hard limit, not "no
    // swap at all" (that would be MemorySwap == -1, unlimited, the opposite of what a memory
    // cap is for). Same value both places is also what create() effectively gets by default
    // from Docker when only Memory is given at creation time -- update() just does not infer
    // it the way create() does.
    update.MemorySwap = memorySwapBytes(memoryMb, swapMb);
  }
  if (cpusetCpus) update.CpusetCpus = cpusetCpus;
  // #81: NanoCpus is a real CPU quota (cores * 1e9), applicable live by the Update API -- a cpuset
  // only pins WHICH cores, this caps HOW MUCH. For an unprivileged (#70) instance this is written on
  // the parent slice by the helper instead (see instanceCgroup), same as Memory/CpusetCpus.
  if (cpus) update.NanoCpus = Math.round(cpus * 1e9);
  // Live override of the fork-storm net. Only when explicitly given (the default is applied at
  // create time, so an update that does not mention it leaves the ceiling untouched). -1 = no
  // ceiling, which is pidsLimit === 0's meaning. For an unprivileged (#70) instance this is
  // written on the parent slice by the helper instead, like Memory/CpusetCpus (see instanceCgroup).
  if (pidsLimit !== undefined && pidsLimit !== null) update.PidsLimit = pidsLimit === 0 ? -1 : pidsLimit;
  if (Object.keys(update).length === 0) return;
  await docker.getContainer(containerId).update(update);
}

// Starts this app asks Docker for, so lib/externalStartWatcher.js can tell them apart from a
// start that came from outside the app (`docker start` by hand, Docker's own restart policy
// after a crash or a host reboot). containerId (full or short) -> time it was requested.
const expectedStarts = new Map();
const EXPECTED_START_TTL_MS = 30000; // the event follows the call within a second or two
function expectStart(containerId) {
  if (containerId) expectedStarts.set(String(containerId), Date.now());
}
// True (and forgotten) if this app asked for a start of this container in the last 30 s.
function consumeExpectedStart(containerId) {
  const now = Date.now();
  for (const [id, at] of expectedStarts) {
    if (now - at > EXPECTED_START_TTL_MS) { expectedStarts.delete(id); continue; }
    if (id === containerId || containerId.startsWith(id) || id.startsWith(containerId)) {
      expectedStarts.delete(id);
      return true;
    }
  }
  return false;
}

// GHSA-qv26/c486 structural fix: an unprivileged instance's PID1 is wait-init.sh, which runs under the
// strict profile and BLOCKS until the privileged helper prepares its mount namespace from outside
// (nsenter + sandbox-prepare.sh). After a real start we detect the sandbox by its strict AppArmor
// SecurityOpt (self-consistent with instanceSandbox.securityOpt -- no separate flag that could drift)
// and drive the prepare. Privileged instances have no such profile, so they are skipped. A prepare
// failure is a real error: the waiter would otherwise time out (60 s) and the container exit -- we
// surface it to the caller instead of leaving a container stuck at the waiter.
async function maybePrepareSandbox(containerId) {
  // eslint-disable-next-line global-require
  const instanceSandbox = require('./instanceSandbox');
  // eslint-disable-next-line global-require
  const forgeHelper = require('./forgeHelper');
  let info;
  try { info = await docker.getContainer(containerId).inspect(); }
  catch { return; } // cannot inspect -> let the normal boot/watchdog path surface any problem
  const secopt = (info && info.HostConfig && info.HostConfig.SecurityOpt) || [];
  if (!secopt.includes(`apparmor=${instanceSandbox.PROFILE_STRICT}`)) return; // not an unprivileged sandbox
  await forgeHelper.sandboxPrepare(containerId);
}

async function start(containerId) {
  expectStart(containerId);
  let started = false;
  try {
    await docker.getContainer(containerId).start();
    started = true;
  } catch (e) {
    // Either way no 'start' event will follow, so the expectation must not linger: a leftover
    // one would make the watcher ignore a real external start within its TTL (found live,
    // 21/11/2026: an API start while the container was still stopping got a 304, and a
    // `docker start` by hand right after was taken for the app's own).
    expectedStarts.delete(String(containerId));
    if (e.statusCode !== 304) throw e; // 304 = it was already running
    // 304: already running -> the sandbox was prepared on its real start; nothing to do here.
  }
  // Only on a start we actually performed: re-preparing a running sandbox would stack mounts.
  if (started) await maybePrepareSandbox(containerId);
}

// graceSeconds: Docker's own SIGTERM-then-SIGKILL window (its default is 10 s).
async function stop(containerId, { graceSeconds } = {}) {
  await docker.getContainer(containerId).stop(graceSeconds != null ? { t: graceSeconds } : {}).catch((e) => {
    if (e.statusCode !== 304) throw e;
  });
}

// #80: restarting a WEDGED instance (container Up but Android hung -- SIGTERM ignored) makes the
// daemon SIGKILL it and can report a leftover/zombie process, yet the restart itself succeeds: the
// container comes back up. That transient teardown noise must NOT surface as an error -- on a wedged
// instance a clean recovery is exactly what the user wants to see. So: if restart() throws but the
// container ends up running (or a follow-up start brings it up), treat it as a forced-but-successful
// restart; only a container that genuinely fails to come back is a real error. Takes a container
// object (like readLogs) so the end-state logic is unit-testable without a real daemon.
async function restartContainer(container, { onForced } = {}) {
  try {
    await container.restart();
    return { forced: false };
  } catch (e) {
    // The restart threw. Did the container come back up anyway?
    let running = false;
    try {
      const info = await container.inspect();
      running = !!(info && info.State && info.State.Running);
    } catch { /* inspect failed too -> fall through to the start attempt / real error */ }
    if (!running) {
      // The stop half may have succeeded and the start half not -- try to start it once.
      try { await container.start(); running = true; }
      catch (startErr) { if (startErr.statusCode === 304) running = true; /* else: genuinely down */ }
    }
    if (!running) throw e; // it really failed to come back -- a real error
    if (onForced) { try { onForced(e); } catch { /* best effort */ } }
    return { forced: true, reason: e.message };
  }
}

async function restart(containerId) {
  expectStart(containerId);
  try {
    return await restartContainer(docker.getContainer(containerId), {
      onForced: (e) => console.warn(
        `[dockerRuntime] forced restart of ${containerId} (Android unresponsive); the container is back up. ` +
        `Transient teardown error ignored: ${e.message}`),
    });
  } catch (e) {
    expectedStarts.delete(String(containerId));
    throw e;
  }
}

// Unlike anything touching HostConfig (binds, resources at creation, ...), the container's
// own --name is just a label Docker lets you change on a live object -- works running or
// stopped, no recreate, no downtime.
async function rename(containerId, newName) {
  await docker.getContainer(containerId).rename({ name: newName });
}

async function remove(containerId, { force = false } = {}) {
  const c = docker.getContainer(containerId);
  if (force) await c.stop().catch(() => {});
  await c.remove({ force, v: true });
}

// `docker rm -v` only deletes anonymous volumes — the named ones (like those this
// manager uses, one per instance) have to be deleted separately.
async function removeVolume(name) {
  await docker.getVolume(name).remove().catch((e) => {
    if (e.statusCode !== 404) throw e;
  });
}

async function inspect(containerId) {
  return docker.getContainer(containerId).inspect();
}

// Is this instance's container running right now? Asks the Docker socket (the filtering proxy in the
// walled posture), so it works in BOTH postures -- unlike a cgroup-existence probe, which a walled
// forge cannot do (no host cgroup tree). False on any error (container never created, or gone).
async function isRunning(containerId) {
  if (!containerId) return false;
  try { return (await inspect(containerId)).State.Status === 'running'; }
  catch { return false; }
}

// The real host path backing a named volume (what `docker volume inspect` shows as
// Mountpoint) -- instances use a Docker-managed named volume for /data, not a bind mount
// to a path redroid-forge picks, so this is the only way to answer "where does my data
// actually live" for someone used to choosing a folder themselves. Returns null if the
// volume does not exist (e.g. the instance was never started, or got removed) instead
// of throwing.
async function inspectVolume(name) {
  try {
    return await docker.getVolume(name).inspect();
  } catch (e) {
    if (e.statusCode === 404) return null;
    throw e;
  }
}

// Identifies an image the same way the known-combinations database does: by its
// RepoDigest (`sha256:...`), never by tag (tags move; a digest does not). An image
// pulled/built without any RepoDigest (e.g. a local `docker load`) returns null --
// it can never match a base in the database, which is the correct outcome.
async function getImageDigest(imageRef) {
  const info = await docker.getImage(imageRef).inspect();
  const repoDigest = (info.RepoDigests || [])[0];
  if (!repoDigest) return null;
  const at = repoDigest.lastIndexOf('@');
  return at >= 0 ? repoDigest.slice(at + 1) : null;
}

async function getPid(containerId) {
  const info = await inspect(containerId);
  return String(info.State.Pid);
}

// The IP the forge uses to reach an instance's in-container ADB (adbTarget.js, REDROID_FORGE_ADB_
// VIA_BRIDGE). #1.6.9: an instance may now live on the dedicated isolated network instead of the
// default `bridge`, so read that one first; fall back to `bridge` (legacy / non-migrated hosts) and
// then to whatever single network the container is on. The name is historical ("bridge IP") -- it
// is the container's own network-scoped IP, whichever bridge that is.
// Pure IP picker (testable without a live daemon): given a container's NetworkSettings.Networks map
// and the configured isolated network name, return the IP the forge should dial. Prefer the isolated
// network, then `bridge` (legacy), then any single attached network.
function pickInstanceIp(networks = {}, preferredNet = null) {
  if (preferredNet && networks[preferredNet]?.IPAddress) return networks[preferredNet].IPAddress;
  if (networks.bridge?.IPAddress) return networks.bridge.IPAddress;
  for (const n of Object.values(networks)) if (n?.IPAddress) return n.IPAddress;
  return undefined;
}

async function getBridgeIp(containerId) {
  const info = await inspect(containerId);
  return pickInstanceIp(info.NetworkSettings?.Networks || {}, instanceNetwork());
}

// Default exec environment: a bare `docker exec` does NOT inherit the PATH an Android
// container's own init sets up for its boot (that's internal to Android's own process
// tree) -- it gets a generic Linux PATH that doesn't include /system/bin or /system/xbin,
// so even common calls like `su`/`ip`/`getprop` fail with "executable file not found in
// $PATH" despite the binaries being right there. Found for real running this against a
// live instance (see docs/ROADMAP.md Phase 3) -- not a hypothetical.
const ANDROID_EXEC_ENV = ['PATH=/system/bin:/system/xbin:/vendor/bin:/vendor/xbin:/sbin:/bin'];

// Equivalent to `docker exec <containerId> <cmd>` but through dockerode instead
// of shelling out to the docker CLI. It rejects if the command ends with an exit
// code != 0, just like the CLI.
async function exec(containerId, cmd, timeoutMs = 15000) {
  const e = await docker.getContainer(containerId).exec({
    Cmd: cmd,
    Env: ANDROID_EXEC_ENV,
    AttachStdout: true,
    AttachStderr: true,
  });
  const stream = await e.start({ hijack: true, stdin: false });
  const out = await new Promise((resolve, reject) => {
    let buf = '';
    const timer = setTimeout(() => reject(new Error(`exec timeout after ${timeoutMs}ms`)), timeoutMs);
    stream.on('data', (chunk) => { buf += chunk.toString('utf-8'); });
    stream.on('end', () => { clearTimeout(timer); resolve(buf); });
    stream.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  const { ExitCode } = await e.inspect();
  if (ExitCode !== 0) {
    throw Object.assign(new Error(`exec "${cmd.join(' ')}" exited with code ${ExitCode}: ${out}`), { exitCode: ExitCode, output: out });
  }
  return out;
}

async function ensureImage(image) {
  const found = await docker.listImages({ filters: { reference: [image] } });
  if (found.length > 0) return;
  await new Promise((resolve, reject) => {
    docker.pull(image, (err, stream) => {
      if (err) return reject(err);
      docker.modem.followProgress(stream, (err2) => (err2 ? reject(err2) : resolve()));
    });
  });
}

// Reads ALL the output of a container that already finished, as text. It is read as a
// stream (follow: true) on purpose: the non-streaming `container.logs()` goes through
// docker-modem, which JSON-parses the body when it looks like JSON, so an output such as
// 3607632867885909819 came back as the NUMBER 3607632867885909500 (precision lost) and
// {"a":1} as the object "[object Object]". A stream is never parsed.
// The content of ONE file of a container, running or stopped (the Docker archive API: the same one `docker cp` uses).
async function readFile(containerId, filePath) {
  const stream = await docker.getContainer(containerId).getArchive({ path: filePath });
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  const file = require('./tarFile').firstFileFromTar(Buffer.concat(chunks));
  if (!file) throw new Error(`${filePath} is not a regular file of ${containerId}`);
  return file;
}

// The write-direction counterpart of readFile: puts ONE file into a container, running or
// stopped, at an exact path -- `docker cp`'s own mechanism (putArchive), same as readFile uses
// getArchive. Needed by scrcpy/pushServer.js to push scrcpy-server.jar without shelling out to
// `adb push` (lighter, and this project's existing convention for reaching into a container --
// see androidExec.js's own docker-exec-not-adb choice).
async function writeFile(containerId, destPath, data, { mode } = {}) {
  const tar = buildSingleFileTar(path.basename(destPath), data, mode);
  await docker.getContainer(containerId).putArchive(tar, { path: path.dirname(destPath) });
}

async function readLogs(container) {
  const stream = await container.logs({ stdout: true, stderr: true, follow: true });
  const chunks = [];
  await new Promise((resolve, reject) => {
    stream.on('data', (d) => chunks.push(Buffer.isBuffer(d) ? d : Buffer.from(String(d))));
    stream.on('end', resolve);
    stream.on('error', reject);
  });
  return Buffer.concat(chunks).toString('utf-8');
}

// Runs a single-use container until it finishes and returns its stdout --
// equivalent to `docker run --rm ...` but through dockerode. Tty:true avoids the
// multiplexed binary framing that container.logs() brings for separate
// stdout/stderr, which does not need to be distinguished here.
async function runEphemeral(image, cmd, binds, timeoutMs = 30000) {
  await ensureImage(image);
  const container = await docker.createContainer({
    Image: image,
    Cmd: cmd,
    Tty: true,
    Labels: dockerProxyPolicy.ownerLabels('ephemeral', { owner: forgeOwner() }),
    HostConfig: { Binds: binds, AutoRemove: false },
  });
  try {
    await container.start();
    const wait = await Promise.race([
      container.wait(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('runEphemeral timeout')), timeoutMs)),
    ]);
    const out = await readLogs(container);
    // androidIdentity's one caller never hit this (it already wraps every call in its own
    // try/catch and ignores the reason) -- made strict here because backup.js needs to tell
    // a failed tar/restore apart from one that silently did nothing.
    if (wait.StatusCode !== 0) {
      throw Object.assign(new Error(`${cmd.join(' ')} exited with code ${wait.StatusCode}: ${out}`), { exitCode: wait.StatusCode, output: out });
    }
    return out;
  } finally {
    await container.remove({ force: true }).catch(() => {});
  }
}

module.exports = {
  docker, listLocalImageTags, create, start, stop, restart, restartContainer, remove, removeVolume, rename,
  inspect, isRunning, inspectVolume, getImageDigest, getPid, getBridgeIp, exec, runEphemeral,
  readLogs, readFile, writeFile, updateResources, expectStart, consumeExpectedStart,
  instanceNetwork, pickInstanceIp,
};
