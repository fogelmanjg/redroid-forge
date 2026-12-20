const express = require('express');
const os = require('os');
const settings = require('../lib/settings');
const permissions = require('../lib/permissions');
const declaredIfaces = require('../lib/declaredInterfaces');
const { isVisible, isNoisyByDefault } = require('../lib/networkInterfaceFilter');

const router = express.Router();

// Every real (non-link-local) address of every host interface, in Node's own raw shape --
// shared by both routes below, filtered differently by each.
function rawAddresses() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 'IPv6') continue;
      // Link-local IPv6 (fe80::...) is rarely useful to expose a TCP port on and needs a zone
      // index to even dial -- left out to keep the list to addresses worth offering.
      if (a.family === 'IPv6' && a.address.startsWith('fe80:')) continue;
      out.push({ iface: name, address: a.address, family: a.family, internal: !!a.internal });
    }
  }
  return out;
}

// The host interfaces GET /interfaces serves (the instance Configure "Network" picker for an ADB
// port, and the Settings "App network" picker for appBindHosts). Two sources, in #71 precedence:
//
//   * DECLARED (lib/declaredInterfaces) is authoritative WHENEVER it is set -- the only usable
//     source on a bridge-network (unprivileged) forge, where os.networkInterfaces() below sees only
//     the container's own interfaces, and a deliberate menu on a host-net one. The heuristic filter
//     / networkInterfaceOverrides only ever apply to DISCOVERED interfaces, so they are not
//     consulted in this branch. A declared entry's cosmetic `label` becomes the `iface` the UI
//     shows; `family` is inferred from the address; `internal` is always false (the UI drops
//     127.0.0.1/internal, and localhost is implicit anyway).
//   * DISCOVERED (os.networkInterfaces) is the fallback when nothing is declared -- today's
//     behaviour, meaningful under `network_mode: host` (shared netns, no extra privilege). Filtered
//     to the interfaces networkInterfaceFilter.js (+ any admin override) considers worth offering;
//     a host with many containers has a docker0/br-*/veth* for each, none worth binding an ADB port.
//
// Pure/injectable so it is unit-testable without a real os or HTTP.
function interfacesFor(s, { rawAddresses: raw = rawAddresses, resolveDeclared = declaredIfaces.resolve } = {}) {
  const declared = resolveDeclared(s);
  if (declared !== null) {
    return declared.map((e) => ({
      iface: e.label || e.address,
      address: e.address,
      family: e.address.includes(':') ? 'IPv6' : 'IPv4',
      internal: false,
      declared: true,
    }));
  }
  return raw().filter((a) => isVisible(a.iface, s.networkInterfaceOverrides));
}

router.get('/interfaces', (req, res) => {
  res.json(interfacesFor(settings.get()));
});

// The UNFILTERED list, deduped by interface name, each annotated with whether the heuristic
// would show it and whether it currently does (heuristic as possibly overridden) -- what the
// Settings "Network interfaces" panel renders so an admin can correct the heuristic's default,
// not what the per-instance picker above uses.
router.get('/interfaces/all', (req, res) => {
  // Admin only (1.0.0-beta.11): it feeds the admin Settings panel and lists every host interface.
  if (!permissions.canManageSettings(req.user)) return res.status(403).json({ error: 'Admin only' });
  const overrides = settings.get().networkInterfaceOverrides;
  const byIface = new Map();
  for (const a of rawAddresses()) {
    if (!byIface.has(a.iface)) byIface.set(a.iface, { iface: a.iface, addresses: [], internal: a.internal });
    byIface.get(a.iface).addresses.push(a.address);
  }
  res.json([...byIface.values()].map((entry) => ({
    ...entry,
    heuristicVisible: !isNoisyByDefault(entry.iface),
    visible: isVisible(entry.iface, overrides),
  })));
});

module.exports = router;
module.exports.interfacesFor = interfacesFor;
