'use strict';

// Room for video sessions (#54): connecting with scrcpy must not push the instance's apps out of
// memory.
//
// A video session runs inside the instance (the scrcpy server is a full Java VM, plus its clean-up
// helper and the encoder's buffers), so its memory counted against the limit the user chose, as if
// the apps were using it. In an instance close to its limit, connecting made Android's low-memory
// killer close the game the user had connected to look at.
//
// How:
//   - the container's limit is the chosen memory PLUS this headroom, always. Docker's limit is a
//     ceiling, not a reservation: the host gives nothing up while it is unused, and the room is
//     already there the moment a session starts (no race with the detection);
//   - Android keeps seeing the chosen memory as its total. While a session is open (videoSessions.js
//     detects it), the memory Android sees as free gets the headroom added, so the session does not
//     come out of what the apps use. When it ends, the headroom is hidden again.
//   - with no session, page cache can now grow past the chosen memory (the kernel only reclaims at
//     the container's limit); the part of it above the chosen memory still counts as free, exactly
//     what the old, lower limit would have made the kernel drop. So nothing changes for the apps.
//
// The headroom is one setting for every instance (settings.videoSessionMemoryMb, default 384 MB);
// 0 turns it off.

const settings = require('./settings');

const DEFAULT_MB = 384;
const MAX_MB = 4096;

function headroomMb() {
  const v = settings.get().videoSessionMemoryMb;
  return Number.isInteger(v) && v >= 0 && v <= MAX_MB ? v : DEFAULT_MB;
}

// The container's memory limit for an instance whose chosen memory is `memoryMb` (null = no limit).
function containerLimitMb(memoryMb, extra = headroomMb()) {
  return memoryMb ? memoryMb + extra : null;
}

// Pure: the free memory Android sees, in kB. `effLimit` is what the apps may use right now: the
// chosen memory, plus the headroom while a session is open. Usage above it can only stay there
// as page cache the kernel would have reclaimed at that limit, so that part counts as free too.
function freeKb({ totalKb, currentKb, inactiveFileKb, activeFileKb, extraKb = 0 }) {
  const effLimit = totalKb + extraKb;
  const overshoot = Math.max(0, currentKb - effLimit);
  return effLimit - currentKb + inactiveFileKb + Math.min(overshoot, activeFileKb);
}

// Instances with a video session open right now (kept up to date by the session tracker).
const open = new Set();
function setOpen(instanceId, isOpen) {
  if (isOpen) open.add(instanceId); else open.delete(instanceId);
}
function hasOpen(instanceId) { return open.has(instanceId); }

module.exports = { headroomMb, containerLimitMb, freeKb, setOpen, hasOpen, DEFAULT_MB, MAX_MB };
