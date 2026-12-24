'use strict';

// Pure, dependency-free helpers shared by the forge (meminfoFix.js) and the privileged helper
// (helper/redroid-forge-helper.js). GHSA-pwxr: the meminfo file is bind-mounted into instances, so
// its directory must NOT be forge-writable (a writable bind source lets a compromised forge plant a
// symlink and win a TOCTOU race against Docker's mount-time re-resolution). The forge therefore no
// longer writes the file itself in walled mode: it renders the bytes (needs its own state --
// videoMemory sessions, the instance's cgroup) and hands them to the helper, which writes them in a
// root-owned directory. Both sides import THIS module so the volume-name check and the layout agree
// in lockstep (same reasoning as dockerProxyPolicy / instanceIsolation being shared pure libs).

// A Docker volume name as the forge derives it (store.js): a leading alphanumeric then
// alphanumerics / underscore / dot / dash. Deliberately strict -- no '/', no '..', no leading dot --
// so a (hypothetically compromised) forge cannot steer the helper's write outside its own meminfo
// root via the volume name. The forge's own names always satisfy this; the helper re-checks anyway.
const VOLUME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isSafeVolumeName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 128
    && VOLUME_RE.test(name) && !name.includes('..');
}

// Throwing guard for the helper side; `code` matches the helper's BadRequest convention.
function assertSafeVolumeName(name) {
  if (!isSafeVolumeName(name)) {
    throw Object.assign(new Error(`invalid meminfo volume name ${JSON.stringify(name)}`), { code: 'MEMINFO_BAD_REQUEST' });
  }
  return name;
}

// The meminfo file's path relative to the meminfo root dir -- one subdir per volume so cleanup is a
// single rmdir and two volumes never share a file. Keyed by volumeName (immutable), never the
// renamable instance name (see meminfoFix.js's own comment on why).
function relPath(volumeName) {
  return `${volumeName}/meminfo`;
}

// Render the fields Android's low-memory path actually reads. Clamped so the snapshot stays
// internally consistent (free+cached <= total) even mid-update. #39: swap fields (0/0 without swap).
function render({ totalKb, freeKb, cachedKb, swapTotalKb = 0, swapFreeKb = 0 }) {
  const t = Math.max(0, Math.round(totalKb));
  const st = Math.max(0, Math.round(swapTotalKb));
  const sf = Math.max(0, Math.min(st, Math.round(swapFreeKb)));
  const f = Math.max(0, Math.min(t, Math.round(freeKb)));
  const c = Math.max(0, Math.min(t - f, Math.round(cachedKb)));
  const avail = f + c;
  const line = (label, kb) => `${label}:`.padEnd(16) + `${kb} kB\n`;
  return (
    line('MemTotal', t)
    + line('MemFree', f)
    + line('MemAvailable', avail)
    + line('Buffers', 0)
    + line('Cached', c)
    + line('SwapCached', 0)
    + line('SwapTotal', st)
    + line('SwapFree', sf)
    + line('Dirty', 0)
    + line('Shmem', 0)
    + line('Slab', 0)
    + line('VmallocTotal', t)
  );
}

// Max bytes the helper will accept for one meminfo write -- render() produces well under 1 KiB; this
// is a sanity ceiling so a bogus request cannot make the helper write an arbitrarily large file.
const MAX_CONTENT_BYTES = 4096;

module.exports = { VOLUME_RE, isSafeVolumeName, assertSafeVolumeName, relPath, render, MAX_CONTENT_BYTES };
