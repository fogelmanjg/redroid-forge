'use strict';

// #71 piece 4 (mover 2) -- the HOST-side binder operations behind the helper.
//
// READ (check): report existence + world-accessibility of the legacy binder device nodes
// (/dev/(binder|hwbinder|vndbinder)N) for the forge's slot assignment. Before #71 the forge peeked
// at `/proc/1/root/dev/binder*` (needs pid:host), because the container's own devtmpfs copies are
// independent (always 0600). Now the helper reports it. Bounded: it only ever stats those paths.
//
// WRITE (ensureNodes): CREATE binderfs device nodes on the host (the BINDER_CTL_ADD ioctl on
// /dev/binderfs/binder-control). The forge does this itself when it is privileged, but an
// UNPRIVILEGED forge (#70/#71) cannot do that ioctl -- it delegates here. The helper re-validates
// every node name (shape) and the slot (against its own allowed range, so a second forge on the host
// cannot be asked to create a node in another forge's slot range), then creates only what is missing.

const NODE_RE = /^\/dev\/(binder|hwbinder|vndbinder)\d*$/;       // legacy /dev node paths (check)
const NODE_NAME_RE = /^(binder|hwbinder|vndbinder)(\d+)$/;        // bare binderfs node names (ensureNodes)
const DEFAULT_BINDERFS_ROOT = '/dev/binderfs';

function binderError(message) { const e = new Error(message); e.code = 'BINDER_BAD_REQUEST'; return e; }

// glibc gnu_dev_major/minor: decode a stat.rdev into (major, minor). Done with BigInt because the
// encoding spreads the fields across >32 bits and JS bitwise ops are 32-bit. Legacy binder nodes are
// static misc char devices (major 10) with minors >255 (e.g. 260), so the full decode is needed, not
// the naive (rdev>>8, rdev&0xff). Reported so the forge can build the right unprivileged
// device-cgroup rule for them (#88) -- the forge's own /dev is its container's, not the host's.
function devMajor(rdev) { const d = BigInt(rdev); return Number(((d >> 31n >> 5n) & 0xfffff000n) | ((d >> 8n) & 0xfffn)); }
function devMinor(rdev) { const d = BigInt(rdev); return Number(((d >> 12n) & 0xffffff00n) | (d & 0xffn)); }

// The BINDER_CTL_ADD ioctl, run as root on the host via python3 (same magic numbers / struct as the
// forge's own in-container path in backend/src/lib/binder.js -- kept identical on purpose). `name`
// is already validated against NODE_NAME_RE, so it is safe to interpolate (no quotes/specials).
function ioctlAddScript(root, name) {
  return [
    'import ctypes, fcntl, os',
    'BINDER_CTL_ADD = (3 << 30) | (0x62 << 8) | (1 << 0) | (264 << 16)',
    'class binderfs_device(ctypes.Structure):',
    '    _fields_ = [("name", ctypes.c_char * 256), ("major", ctypes.c_uint32), ("minor", ctypes.c_uint32)]',
    'dev = binderfs_device()',
    `dev.name = b"${name}"`,
    `fd = os.open("${root}/binder-control", os.O_RDONLY)`,
    'fcntl.ioctl(fd, BINDER_CTL_ADD, dev)',
    'os.close(fd)',
  ].join('\n');
}

function createBinderHost({ fs, execFileSync, binderfsRoot = DEFAULT_BINDERFS_ROOT, slotRange = null } = {}) {
  const fsmod = fs || require('fs');
  const exec = execFileSync || require('child_process').execFileSync;

  function check({ paths } = {}) {
    const list = Array.isArray(paths) ? paths : [];
    const nodes = list.map((p) => {
      if (typeof p !== 'string' || !NODE_RE.test(p)) throw binderError(`not a binder device node: ${JSON.stringify(p)}`);
      try {
        const st = fsmod.statSync(p);
        return {
          path: p, exists: true, worldAccessible: (st.mode & 0o006) === 0o006,
          major: devMajor(st.rdev), minor: devMinor(st.rdev),
        };
      } catch {
        // A node that does not exist counts as accessible (the caller reports "missing" on its own).
        return { path: p, exists: false, worldAccessible: true };
      }
    });
    return { nodes };
  }

  // Create the given binderfs nodes (idempotent: existing ones are reported, not recreated). Each
  // name is re-validated for shape and slot range; the whole request fails (before any creation) if
  // any name is bad, so the forge never gets a half-applied slot.
  function ensureNodes({ names } = {}) {
    const list = Array.isArray(names) ? names : [];
    if (!list.length) throw binderError('"names" must be a non-empty array of binderfs node names');
    const parsed = list.map((name) => {
      const m = NODE_NAME_RE.exec(typeof name === 'string' ? name : '');
      if (!m) throw binderError(`not a binderfs node name: ${JSON.stringify(name)}`);
      const slot = Number(m[2]);
      if (slotRange && (slot < slotRange.start || slot > slotRange.end)) {
        throw binderError(`binder slot ${slot} is outside this helper's allowed range ${slotRange.start}-${slotRange.end}`);
      }
      return { name, slot };
    });
    const created = [];
    const existing = [];
    for (const { name } of parsed) {
      const devPath = `${binderfsRoot}/${name}`;
      if (fsmod.existsSync(devPath)) { existing.push(name); continue; }
      exec('python3', ['-c', ioctlAddScript(binderfsRoot, name)]);
      fsmod.chmodSync(devPath, 0o666); // servicemanager runs as a non-root user inside the container
      created.push(name);
    }
    return { created, existing };
  }

  // WRITE (ensureLegacyWorldAccess) -- GHSA-89hw L-03. chmod 0666 the EXISTING legacy binder nodes
  // (/dev/(binder|hwbinder|vndbinder)N) so the container's non-root servicemanager can open them.
  // Legacy nodes are created by the binder_linux module at load time (its `devices=` parameter), so
  // this ONLY fixes the mode on nodes that exist -- it never creates them (a missing node still needs
  // `devices=` + reboot, reported back as `missing`). This replaces the old self-masking manual
  // `chmod 0666` an operator had to run by hand: symmetric with how binderfs nodes are chmod'd in
  // ensureNodes above. Each path is re-validated for shape before anything is touched, so a bad path
  // fails the whole request with nothing half-applied. Bounded: it only ever chmods those paths.
  function ensureLegacyWorldAccess({ paths } = {}) {
    const list = Array.isArray(paths) ? paths : [];
    if (!list.length) throw binderError('"paths" must be a non-empty array of legacy binder node paths');
    for (const p of list) {
      if (typeof p !== 'string' || !NODE_RE.test(p)) throw binderError(`not a binder device node: ${JSON.stringify(p)}`);
    }
    const chmodded = []; const alreadyOk = []; const missing = [];
    for (const p of list) {
      let st;
      try { st = fsmod.statSync(p); } catch { missing.push(p); continue; }
      if ((st.mode & 0o006) === 0o006) { alreadyOk.push(p); continue; }
      fsmod.chmodSync(p, 0o666);
      chmodded.push(p);
    }
    return { chmodded, alreadyOk, missing };
  }

  return { check, ensureNodes, ensureLegacyWorldAccess };
}

module.exports = { createBinderHost, NODE_RE, NODE_NAME_RE, devMajor, devMinor };
