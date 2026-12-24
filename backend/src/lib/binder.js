const fs = require('fs');
const { execFileSync } = require('child_process');
const store = require('./store');

const BINDERFS_ROOT = '/dev/binderfs';

// Create ONE binderfs node with the BINDER_CTL_ADD ioctl, LOCALLY. Ports ensureBinderDevice() from
// host-resource-allocator.service.ts; works when the forge container is privileged (today's prod).
// Throws (EPERM) on an UNPRIVILEGED forge -- ensureBinderNodes() catches that and delegates to the
// helper. `name` is a bare binderfs node name built from an integer slot, no injection surface.
function ensureBinderDeviceLocal(name) {
  const devPath = `${BINDERFS_ROOT}/${name}`;
  if (fs.existsSync(devPath)) return;

  const script = [
    'import ctypes, fcntl, os',
    'BINDER_CTL_ADD = (3 << 30) | (0x62 << 8) | (1 << 0) | (264 << 16)',
    'class binderfs_device(ctypes.Structure):',
    '    _fields_ = [("name", ctypes.c_char * 256), ("major", ctypes.c_uint32), ("minor", ctypes.c_uint32)]',
    'dev = binderfs_device()',
    `dev.name = b"${name}"`,
    `fd = os.open("${BINDERFS_ROOT}/binder-control", os.O_RDONLY)`,
    'fcntl.ioctl(fd, BINDER_CTL_ADD, dev)',
    'os.close(fd)',
  ].join('\n');

  execFileSync('python3', ['-c', script]);
  fs.chmodSync(devPath, 0o666);
}

// Ensure the binderfs nodes for a slot exist. #70/#71: a privileged forge creates them itself
// (local ioctl); an UNPRIVILEGED forge cannot do that ioctl, so when the local path fails it
// delegates to the privileged helper (which re-validates each name + slot and does the ioctl on the
// host). Local-first keeps a privileged forge -- including today's prod, which runs with the helper
// deliberately unreachable -- byte-for-byte as before: the helper is only consulted if the local
// ioctl actually fails. Idempotent (existing nodes are skipped on both paths).
async function ensureBinderNodes(names, {
  helper = require('./forgeHelper'), existsSync = fs.existsSync, createLocal = ensureBinderDeviceLocal,
} = {}) {
  const missing = names.filter((n) => !existsSync(`${BINDERFS_ROOT}/${n}`));
  if (!missing.length) return { created: [], delegated: [] };
  try {
    missing.forEach((n) => createLocal(n));
    return { created: missing, delegated: [] };
  } catch (localErr) {
    // Unprivileged forge (or otherwise no local permission): hand the whole missing set to the
    // helper. If the helper is unreachable too, surface that -- an instance cannot boot without it.
    try {
      await helper.binderEnsureNodes(missing);
      return { created: [], delegated: missing };
    } catch (helperErr) {
      throw new Error(`could not create binder nodes ${missing.join(', ')}: local ioctl failed (${localErr.message}) and the privileged helper could not do it either (${helperErr.message})`);
    }
  }
}

// REDROID_FORGE_BINDER_RESERVED="1,2,3,50": slots already used by ANOTHER orchestrator on the same host (e.g. the
// previous dashboard, during the migration). redroid-forge's store only knows its own instances: without this,
// with an empty registry it would pick slot 1 and reuse the binder1 node of a foreign instance, leaving two
// Androids on the same binder.
function reservedSlots(env = process.env) {
  return String(env.REDROID_FORGE_BINDER_RESERVED || '')
    .split(',').map((x) => x.trim()).filter((x) => /^\d+$/.test(x)).map(Number);
}

// Slots: without the coexistence offset with plenum-redroid's jg-dashboard v1 —
// here our own store is the only source of truth, so it is enough to take the
// next free integer. In binderfs mode the nodes are created on demand, so any
// slot >= 1 will do. In legacy mode (see below) only the slots whose three nodes
// already exist on the host will do: the numbered ones (1, 2, ...) are preferred
// and it falls back to slot 0 (/dev/binder, no suffix) if there is no other --
// the case of a host with the module's default `devices=binder,hwbinder,
// vndbinder` (confirmed on n02).
function nextFreeSlot({
  legacy = useLegacyBinder(), exists = hostExistsSync, reserved = reservedSlots(), accessible = hostWorldAccessible, inUse = [],
} = {}) {
  const used = new Set(store.readAll().map((i) => i.binderSlot).filter((s) => s != null));
  for (const r of reserved) used.add(r);
  // Slots that a RUNNING container of the host already has bound, whoever created it (another forge, another
  // orchestrator): two Androids on the same binder nodes make each other's services abort in a loop.
  for (const s of inUse) used.add(s);
  if (!legacy) {
    let slot = 1;
    while (used.has(slot)) slot++;
    return slot;
  }
  const candidates = [];
  for (let n = 1; n <= 32; n++) candidates.push(n);
  candidates.push(0);
  const free = candidates.find((n) => !used.has(n)
    && legacyNodeNames(n).every((name) => exists(`/dev/${name}`)) && restrictedNodes(n, accessible, exists).length === 0);
  if (free === undefined) {
    const restricted = candidates.filter((n) => !used.has(n)).flatMap((n) => restrictedNodes(n, accessible, exists));
    if (restricted.length > 0) {
      throw new Error(
        `binder legacy: the free slots' nodes are not world-accessible (${restricted.slice(0, 3).join(', ')}...) and the helper could not fix them. `
        + 'Android\'s servicemanager runs as a non-root user inside the container, so these need mode 0666; the privileged helper normally chmods them automatically (binder-ensure-legacy-access). '
        + 'If you see this, the #71 helper is unreachable -- start it (see docs/SECURITY-MODEL). As a manual fallback, as root: `chmod 0666 /dev/binder /dev/hwbinder /dev/vndbinder /dev/binder[0-9]* /dev/hwbinder[0-9]* /dev/vndbinder[0-9]*`.',
      );
    }
    throw new Error(
      'binder legacy: there is no free slot with its three nodes in /dev. ' +
      'Extend "options binder_linux devices=..." (see Doctor, `node backend/scripts/binder-devices.js`) and reboot: the module cannot be reloaded.'
    );
  }
  return free;
}

// Kernels without CONFIG_ANDROID_BINDERFS (e.g. jgustavo46, see Doctor): there is
// no binderfs or binder-control, the nodes are created by the binder_linux module
// when it loads, according to its `devices=` parameter (/dev/binderN,
// /dev/hwbinderN, ...). They cannot be created on the fly -- if the requested slot
// is not in `devices=`, that parameter has to be extended and the module reloaded.
// Slot 0 = nodes without a suffix (/dev/binder); slot N>=1 = /dev/binderN.
function legacyNodeNames(slot) {
  const suffix = slot === 0 ? '' : String(slot);
  return [`binder${suffix}`, `hwbinder${suffix}`, `vndbinder${suffix}`];
}

// The value of `options binder_linux devices=...` that creates `slots` slots (0 .. slots-1): slot 0 is
// the nodes without a suffix, the rest are numbered. It is a superset of what Waydroid's package asks for
// (binder,hwbinder,vndbinder + the same with 1 and 2), in the same order. Pure.
function legacyDevicesParam(slots) {
  if (!Number.isInteger(slots) || slots < 1 || slots > 64) throw new Error('slots must be an integer between 1 and 64');
  const names = [];
  for (let n = 0; n < slots; n++) names.push(...legacyNodeNames(n));
  return names.join(',');
}

// A node is only usable if EVERY user can open it for reading and writing (mode 0666): the servicemanager
// of Android runs as a non-root user inside the container, and with a root-only node (the module creates
// them 0600) the instance dies a few seconds after starting (exit 129) -- found out on 10/10/2026 with
// slot 0 of the Polaris. A node that does not exist counts as accessible here: that is reported on its own.
function worldAccessible(p) {
  try { return (fs.statSync(p).mode & 0o006) === 0o006; } catch { return true; }
}

// The legacy /dev/binder* nodes are NOT bind-mounted into this container (unlike /dev/binderfs,
// see docker-compose.yml) -- this privileged container's own devtmpfs auto-populates its OWN
// independent copies of them (same major:minor as the host's, but a different inode, created
// 0600 by default regardless of what the host's copy is chmod'd to). Confirmed live (n02,
// 02/11/2026): `chmod 0666` on the HOST's nodes had zero effect on what this container itself
// saw at the same bare path -- a Doctor check (and nextFreeSlot/binderBinds below) reading the
// bare path here was reporting a healthy host as broken, and could have refused to create an
// instance that the host was actually ready for.
//
// #71 piece 4 (mover 2): these existence/world-access checks on the HOST's legacy binder nodes used
// to read `/proc/1/root/dev/binder*` (needs pid:host). Now the privileged helper reports them
// (helper/binderHost.js) and we cache a snapshot the sync slot logic reads. loadHostNodes() refreshes
// it; it must be awaited before the legacy slot checks (the create/start flow and Doctor do).
// binderfs hosts never take the legacy path, so the snapshot is empty and unused there. The actual
// Docker bind strings binderBinds() returns are still bare host paths, resolved by the Docker daemon.
let hostNodeSnapshot = {}; // "/dev/binderN" -> { exists, worldAccessible }

// Build the full set of legacy node paths the slot logic may check (slots 0..32), ask the helper,
// and cache the answer. No-op in binderfs mode. Tolerates the helper being down (empty snapshot ->
// legacy finds no usable slot and throws a clear error, instead of a wrong answer).
async function loadHostNodes({ helper = require('./forgeHelper'), legacy = useLegacyBinder(), fromProc = hostNodeSnapshotFromProc } = {}) {
  if (!legacy) { hostNodeSnapshot = {}; return; }
  const paths = [];
  for (let n = 0; n <= 32; n++) for (const name of legacyNodeNames(n)) paths.push(`/dev/${name}`);
  try {
    const { nodes = [] } = await helper.binderCheckNodes(paths);
    const map = {};
    for (const e of nodes) map[e.path] = { exists: e.exists, worldAccessible: e.worldAccessible, major: e.major, minor: e.minor };
    hostNodeSnapshot = map;
    // GHSA-89hw L-03: nodes that EXIST but are not world-accessible used to make the slot logic throw
    // and tell the operator to `chmod 0666` by hand -- a one-time, self-masking manual step. Instead,
    // have the helper (root) chmod them now, symmetric with how binderfs nodes are chmod'd on create,
    // and reflect it in the snapshot so the slot logic sees them usable. Missing nodes are NOT created
    // here (they need `devices=` + reboot); those still surface the clear "extend devices=" error.
    const restricted = Object.keys(map).filter((p) => map[p].exists && !map[p].worldAccessible);
    if (restricted.length) {
      try {
        const { chmodded = [] } = await helper.binderEnsureLegacyWorldAccess(restricted);
        for (const p of chmodded) if (map[p]) map[p].worldAccessible = true;
      } catch (e) {
        console.warn(`[binder] could not auto-chmod legacy binder nodes via the helper (${e.code || e.message}) -- they stay as-is; the slot logic will report them`);
      }
    }
  } catch {
    // No helper -- a privileged / "easy mode" forge does not run one (see the README's two deployment
    // modes and docs/SECURITY-MODEL). A privileged forge has pid:host, so the host's REAL legacy
    // binder nodes are readable at /proc/1/root/dev: the pre-#71 mechanism. Fall back to that instead
    // of an empty snapshot -- the empty snapshot made nextFreeSlot throw "no free slot ... extend
    // devices= and reboot" even with a dozen free, world-accessible slots on the host (the Doctor,
    // which stat()s the nodes directly, correctly saw them -- the two disagreed, a confusing wall at
    // Milestone 1). Only the host nodes count: the container's own bare-path /dev copies can lie
    // (0600 devtmpfs copies). An unprivileged forge has no helper AND no pid:host, so /proc/1/root is
    // its own container and this finds nothing -- but an unprivileged forge REQUIRES the helper to
    // function at all, so that path is already a clear "install the helper" case, not a regression.
    hostNodeSnapshot = fromProc(paths);
  }
}

// Build the host legacy-binder snapshot by stat()ing the real host nodes via /proc/1/root/dev (needs
// pid:host -- the privileged compose has it). Existence + world-access only; the device-cgroup major
// falls back to "misc major 10" on its own (binderDeviceRules) when absent, and a privileged instance
// has no device cgroup anyway.
function hostNodeSnapshotFromProc(paths, { root = '/proc/1/root', stat = fs.statSync } = {}) {
  const map = {};
  for (const p of paths) {
    try {
      const st = stat(`${root}${p}`);
      map[p] = { exists: true, worldAccessible: (st.mode & 0o006) === 0o006 };
    } catch { map[p] = { exists: false, worldAccessible: true }; }
  }
  return map;
}

function hostExistsSync(p) { return Boolean(hostNodeSnapshot[p] && hostNodeSnapshot[p].exists); }
function hostWorldAccessible(p) { return hostNodeSnapshot[p] ? hostNodeSnapshot[p].worldAccessible : true; }

// Tests: seed/reset the snapshot without the helper.
function _setHostNodeSnapshotForTests(map) { hostNodeSnapshot = map || {}; }

function restrictedNodes(slot, accessible = hostWorldAccessible, exists = hostExistsSync) {
  return legacyNodeNames(slot).map((n) => `/dev/${n}`).filter((p) => exists(p) && !accessible(p));
}

// The binder slots that a list of Docker binds ("/dev/binder3:/dev/binder", "/dev/binderfs/binder3:/dev/binder", ...) uses.
// Slot 0 is the nodes without a suffix. Pure.
function slotsFromBinds(binds) {
  const slots = new Set();
  for (const b of binds || []) {
    const m = /^\/dev\/(?:binderfs\/)?(?:binder|hwbinder|vndbinder)(\d*):\/dev\/(?:binder|hwbinder|vndbinder)$/.exec(String(b));
    if (m) slots.add(m[1] === '' ? 0 : Number(m[1]));
  }
  return [...slots];
}

// Every container of the host that has a binder bind, running or stopped, whoever created it
// (another redroid-forge on the same host -- dev and prod --, another orchestrator):
// -> Map slot -> [{ id, name, running }].
// Stopped ones count too (1.0.0-beta.9): found live 23/11/2026, prod created an instance on slot 3
// while dev's own instance on slot 3 happened to be stopped; when dev started it again, both
// Androids shared binder3 -- the second one boot-looped ("BINDER_SET_CONTEXT_MGR already set")
// and the first one got a second BOOT_COMPLETED out of nowhere.
async function slotHolders(docker) {
  const out = new Map();
  const list = await docker.listContainers({ all: true });
  for (const c of list) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const info = await docker.getContainer(c.Id).inspect();
      const holder = { id: info.Id, name: String(info.Name || '').replace(/^\//, ''), running: !!(info.State && info.State.Running) };
      for (const s of slotsFromBinds(info.HostConfig && info.HostConfig.Binds)) {
        if (!out.has(s)) out.set(s, []);
        out.get(s).push(holder);
      }
    } catch { /* it went away while we looked */ }
  }
  return out;
}

// The slots any container of the host already claims (running or stopped) -- never to be handed to a
// new instance.
async function slotsInUseOnHost(docker) {
  return [...(await slotHolders(docker)).keys()];
}

// A RUNNING container other than `ownContainerId` that has `slot` bound, or null. Pure.
function runningHolder(holders, slot, ownContainerId) {
  const list = (holders && holders.get(slot)) || [];
  return list.find((h) => h.running && h.id !== ownContainerId) || null;
}

// Before starting an instance: its binder nodes must not be in use by another running Android.
// Throws a 409 naming the one that has them.
async function assertSlotFreeToStart(docker, slot, ownContainerId) {
  // If Docker cannot be listed, this check is skipped: it is a guard, never a reason a start fails.
  const holders = await slotHolders(docker).catch(() => new Map());
  const holder = runningHolder(holders, slot, ownContainerId);
  if (holder) {
    throw Object.assign(new Error(
      `binder slot ${slot} is in use by the running container "${holder.name}" (another redroid-forge or orchestrator on this host): `
      + 'two Androids on the same binder break each other. Stop that one first, or recreate this instance (e.g. change its display) so it gets a free slot.',
    ), { httpStatus: 409 });
  }
}

function useLegacyBinder(exists = fs.existsSync) {
  return !exists(`${BINDERFS_ROOT}/binder-control`);
}

// Returns the Docker binds "/dev/binderfs/binderN:/dev/binder" (and hwbinder/vndbinder)
// for a given slot, creating the devices if needed. In legacy mode the source is
// "/dev/binderN" and it must already exist.
async function binderBinds(slot, { legacy = useLegacyBinder(), exists = hostExistsSync, accessible = hostWorldAccessible, helper, existsSync, createLocal } = {}) {
  const targets = ['/dev/binder', '/dev/hwbinder', '/dev/vndbinder'];
  if (legacy) {
    const names = legacyNodeNames(slot);
    const missing = names.filter((n) => !exists(`/dev/${n}`));
    if (missing.length) {
      throw new Error(
        `binder legacy: /dev/${missing.join(', /dev/')} missing -- the binder_linux module did not create them. ` +
        'Extend "options binder_linux devices=..." (see Doctor, `node backend/scripts/binder-devices.js`) and reboot: the module cannot be reloaded.'
      );
    }
    const restricted = restrictedNodes(slot, accessible, exists);
    if (restricted.length) {
      throw new Error(
        `binder legacy: ${restricted.join(', ')} are not world-accessible (mode 0666 needed): Android's servicemanager runs as a non-root user `
        + 'inside the container and the instance would die a few seconds after starting. The #71 helper normally chmods these automatically '
        + '(binder-ensure-legacy-access); if you see this it is unreachable -- start it (see docs/SECURITY-MODEL).',
      );
    }
    return names.map((n, i) => `/dev/${n}:${targets[i]}`);
  }
  const names = [`binder${slot}`, `hwbinder${slot}`, `vndbinder${slot}`];
  await ensureBinderNodes(names, { helper, existsSync, createLocal });
  return names.map((n, i) => `${BINDERFS_ROOT}/${n}:${targets[i]}`);
}

// #88 -- the device-cgroup rules an UNPRIVILEGED (#70) instance needs so it can actually OPEN its
// bound binder nodes. The node being bind-mounted into the container is not enough: under cgroup v2
// the device filter is a BPF program, and a (type,major,minor) not in the allowlist gives EPERM on
// open -- which is exactly how servicemanager hung forever on a legacy-binder host (issue #88).
//   - binderfs: nodes share the dynamically-allocated binderfs major (238 on the kernels redroid
//     targets), so one wildcard rule covers every slot's minors.
//   - legacy (binder_linux with static devices=): nodes are misc char devices, major 10 (NOT 238),
//     with distinct minors per node. The real major/minor come from the host snapshot the helper
//     fills (loadHostNodes) -- the forge's own /dev is its container's, not the host's, so it cannot
//     stat the host nodes itself. If the snapshot lacks the number (an un-updated helper), fall back
//     to the misc major all-minors so the instance still boots.
// `binds` is the full Binds array; only the binder entries ("/dev/binderN:/dev/binder", ...) are read.
function binderDeviceRules(binds, { legacy = useLegacyBinder(), snapshot = hostNodeSnapshot } = {}) {
  if (!legacy) return ['c 238:* rmw'];
  const rules = new Set();
  for (const b of binds || []) {
    const m = /^(\/dev\/(?:binder|hwbinder|vndbinder)\d*):\/dev\/(?:binder|hwbinder|vndbinder)$/.exec(String(b));
    if (!m) continue;
    const node = snapshot[m[1]];
    if (node && Number.isInteger(node.major)) {
      rules.add(`c ${node.major}:${Number.isInteger(node.minor) ? node.minor : '*'} rmw`);
    } else {
      rules.add('c 10:* rmw'); // helper didn't report the major: legacy binder is misc major 10
    }
  }
  return [...rules];
}

module.exports = {
  nextFreeSlot, slotsFromBinds, slotsInUseOnHost, slotHolders, runningHolder, assertSlotFreeToStart, binderBinds, binderDeviceRules, ensureBinderNodes, useLegacyBinder, reservedSlots, legacyDevicesParam, legacyNodeNames, restrictedNodes, worldAccessible, hostExistsSync, hostWorldAccessible, loadHostNodes, hostNodeSnapshotFromProc, _setHostNodeSnapshotForTests, BINDERFS_ROOT,
};
