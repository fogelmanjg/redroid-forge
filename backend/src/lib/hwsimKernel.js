'use strict';

// #71 piece 3 -- the PURE half of the fake-WiFi kernel/netns work: no I/O, just the allowlist of
// what may be loaded, the validators the helper re-runs on every request, and the `iw dev` parser.
// Shared by the forge (to pre-shape a request) and the helper (to act + re-validate), the same way
// fwknopFirewall.js / dockerProxyPolicy.js are. The security line it draws: the helper only ever
// touches the two KNOWN fake-radio modules and mac80211_hwsim phys -- never real hardware, never an
// arbitrary module or `.ko` a caller names.

// The only kernel modules the helper will (re)load. `mac80211_hwsim` is loaded via modprobe with a
// radios= param; `virt_wifi` is insmod'd from the helper's OWN configured .ko path (the forge never
// names a path -- it just asks for "virt_wifi").
const KMOD_ALLOWLIST = Object.freeze(['mac80211_hwsim', 'virt_wifi']);
const MAX_RADIOS = 100; // mac80211_hwsim radios= -- a sane ceiling; the forge default is 20

const PHY_RE = /^phy\d+$/;

function kmodError(message) { const e = new Error(message); e.code = 'KMOD_BAD_REQUEST'; return e; }

function assertKmodName(name) {
  if (!KMOD_ALLOWLIST.includes(name)) throw kmodError(`kernel module ${JSON.stringify(name)} is not on the allowlist (${KMOD_ALLOWLIST.join(', ')})`);
  return name;
}

function assertRadios(n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > MAX_RADIOS) throw kmodError(`radios must be an integer in 1..${MAX_RADIOS} (got ${JSON.stringify(n)})`);
  return v;
}

// A phy name as `iw` prints it -- never a path, never an option.
function assertPhy(phy) {
  if (typeof phy !== 'string' || !PHY_RE.test(phy)) throw kmodError(`invalid phy name ${JSON.stringify(phy)}`);
  return phy;
}

// A live-process pid the caller wants a radio moved into. Shape-checked here (a positive integer);
// the helper additionally checks it is a mac80211_hwsim phy and that the pid exists.
function assertPid(pid) {
  const v = Number(pid);
  if (!Number.isInteger(v) || v < 1) throw kmodError(`invalid pid ${JSON.stringify(pid)}`);
  return v;
}

// `iw dev` output -> [{ phy, iface }]. A phy line ("phy#3") followed by its "Interface <name>".
function parsePhyIfacePairs(iwDevOutput) {
  const pairs = [];
  let currentPhy = null;
  for (const line of String(iwDevOutput || '').split('\n')) {
    const phyMatch = line.match(/^phy#(\d+)/);
    if (phyMatch) { currentPhy = `phy${phyMatch[1]}`; continue; }
    const ifaceMatch = line.match(/^\s*Interface (\S+)/);
    if (ifaceMatch && currentPhy) { pairs.push({ phy: currentPhy, iface: ifaceMatch[1] }); currentPhy = null; }
  }
  return pairs;
}

module.exports = {
  KMOD_ALLOWLIST, MAX_RADIOS, PHY_RE,
  kmodError, assertKmodName, assertRadios, assertPhy, assertPid, parsePhyIfacePairs,
};
