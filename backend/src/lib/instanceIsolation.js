'use strict';

// #1.6.9 -- the PURE half of instance isolation (no I/O). The hardened forge and its instances share
// a dedicated bridge created with inter-container communication OFF (docker-compose.yml, enable_icc
// =false), which by itself fails CLOSED: nothing on that bridge can reach anything else on it. This
// module holds the rule shape the privileged helper installs to open the ONE path that must work --
// the forge reaching each instance's ADB -- while everything else stays dropped. So a malicious app
// inside one instance cannot reach another instance's ADB, or the forge's own API, across the bridge
// (GHSA-qvwg: the old shared-docker0 default let it). Same pure/host split as launcherFirewall.js /
// fwknopFirewall.js; the host side (helper/instanceIsolationHost.js) re-runs every validator here.
//
// The rules live in a dedicated chain hooked from FORWARD for traffic that STAYS within the bridge
// (`-i <br> -o <br>`), so instance->internet (NAT, `-o` the host uplink) is never touched:
//   1. ESTABLISHED,RELATED -> ACCEPT   (replies to a forge-initiated connection flow back)
//   2. the forge's traffic -> ACCEPT   (the forge may open connections to any instance)
//   3. everything else     -> DROP     (instance<->instance, instance->forge-initiated)
//
// Rule 2 must identify "the forge" by something an instance cannot forge. An instance has NET_ADMIN
// (Android needs it), so it can SPOOF both its source IP and its MAC -- matching `-s <forge IP>`
// alone (the pre-GHSA-7g32 rule) let a malicious app set src=forge-IP and reach its neighbours. The
// one thing it cannot forge is which bridge PORT its frames physically enter on: its veth is plugged
// into its own port, not the forge's. So rule 2 matches `-m physdev --physdev-in <forge veth>` (plus
// -s as a readable belt-and-braces). The forge's host-side veth name is dynamic (Docker renames it
// on every recreate), so the host side resolves it each ensure (see forgeVethFromLinks). If it
// cannot be resolved we fall back to the -s rule and log loudly -- availability over the spoof-gap.

const CHAIN = 'REDROID_FORGE_ISO';
const FW_COMMENT = 'redroid-forge-instance-isolation';

const NETWORK_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
// A Linux network interface name is at most 15 chars.
const IFACE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/;

function isoError(message) { const e = new Error(message); e.code = 'ISO_BAD_REQUEST'; return e; }

function assertNetworkName(name) {
  if (typeof name !== 'string' || !NETWORK_NAME_RE.test(name)) {
    throw isoError(`invalid instance network name ${JSON.stringify(name)}`);
  }
  return name;
}

function assertBridgeIface(iface) {
  if (typeof iface !== 'string' || !IFACE_RE.test(iface)) {
    throw isoError(`invalid bridge interface ${JSON.stringify(iface)}`);
  }
  return iface;
}

function assertIpv4(ip) {
  if (typeof ip !== 'string') throw isoError(`invalid forge IP ${JSON.stringify(ip)}`);
  const parts = ip.split('.');
  const ok = parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) >= 0 && Number(p) <= 255);
  if (!ok) throw isoError(`invalid forge IP ${JSON.stringify(ip)}`);
  return ip;
}

// The FORWARD-chain jump that routes intra-bridge traffic into our chain. Fixed comment so the host
// side can find and replace exactly this rule, never anything else.
function forwardHookArgs(bridge) {
  assertBridgeIface(bridge);
  return ['FORWARD', '-i', bridge, '-o', bridge, '-m', 'comment', '--comment', FW_COMMENT, '-j', CHAIN];
}

// The ordered contents of the chain itself (one delete/append arg list each). forgeIp is validated
// as a bare IPv4; forgeVeth, when given, is validated as an interface name and makes rule 2 match the
// bridge port the frame entered on (unspoofable) as well as the source IP. When forgeVeth is null
// (resolution failed) rule 2 falls back to the source-IP-only match (the pre-GHSA-7g32 behaviour).
function chainRuleArgs(forgeIp, forgeVeth = null) {
  assertIpv4(forgeIp);
  const tag = ['-m', 'comment', '--comment', FW_COMMENT];
  const forgeAccept = forgeVeth == null
    ? [CHAIN, '-s', forgeIp, ...tag, '-j', 'ACCEPT']
    : [CHAIN, '-s', forgeIp, '-m', 'physdev', '--physdev-in', assertBridgeIface(forgeVeth), ...tag, '-j', 'ACCEPT'];
  return [
    [CHAIN, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', ...tag, '-j', 'ACCEPT'],
    forgeAccept,
    [CHAIN, ...tag, '-j', 'DROP'],
  ];
}

// From `docker network inspect <name>` output (a JSON array), pull the stable bridge interface name
// and the forge container's own IPv4 on that network. Throws (ISO_BAD_REQUEST) if the network, its
// fixed bridge name, or the forge's endpoint is missing -- the helper must not install half a rule
// set against a guess.
function parseNetworkInspect(jsonText, selfContainer) {
  if (typeof selfContainer !== 'string' || !selfContainer) throw isoError('missing self container name');
  let arr;
  try { arr = JSON.parse(jsonText); } catch { throw isoError('could not parse docker network inspect output'); }
  const net = Array.isArray(arr) ? arr[0] : arr;
  if (!net || typeof net !== 'object') throw isoError('instance network not found');
  const bridge = net.Options && net.Options['com.docker.network.bridge.name'];
  if (!bridge) throw isoError('instance network has no fixed bridge name (com.docker.network.bridge.name)');
  const containers = net.Containers || {};
  let endpoint = null;
  for (const c of Object.values(containers)) {
    if (c && c.Name === selfContainer) { endpoint = c; break; }
  }
  if (!endpoint) throw isoError(`the forge container ${JSON.stringify(selfContainer)} is not attached to the instance network yet`);
  const raw = String(endpoint.IPv4Address || '');
  const forgeIp = raw.split('/')[0];
  if (!forgeIp) throw isoError('the forge has no IPv4 on the instance network');
  const forgeMac = String(endpoint.MacAddress || '').toLowerCase() || null;
  return { bridge: assertBridgeIface(bridge), forgeIp: assertIpv4(forgeIp), forgeMac };
}

const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

// Parse `ip -o link` output into [{ ifindex, name, peerIfindex, mac, master }]. A veth line looks
// like `7: vethABC@if2: <...> master br-x ... link/ether 02:42:... brd ...`; inside a container the
// container end shows `2: eth0@if7: ...` where @if7 is the HOST-side peer's ifindex.
function parseLinks(text) {
  const links = [];
  for (const line of String(text == null ? '' : text).split('\n')) {
    const head = line.match(/^\s*(\d+):\s*([^:@\s]+)(?:@(\S+))?:/);
    if (!head) continue;
    const peer = (head[3] || '').match(/^if(\d+)$/);
    const mac = (line.match(/link\/ether\s+([0-9a-fA-F:]{17})/) || [])[1];
    const master = (line.match(/\bmaster\s+(\S+)/) || [])[1];
    links.push({
      ifindex: Number(head[1]),
      name: head[2],
      peerIfindex: peer ? Number(peer[1]) : null,
      mac: mac ? mac.toLowerCase() : null,
      master: master || null,
    });
  }
  return links;
}

// Resolve the forge's HOST-side veth name from the forge container's `ip -o link` (containerLinks)
// and the host's `ip -o link` (hostLinks): find the container interface whose MAC is the forge's
// endpoint MAC (that is the one on the instance network, even if the forge has several), take its
// peer ifindex, and find the host interface with that ifindex. Verified to be enslaved to the
// expected bridge. Throws ISO_BAD_REQUEST on any gap -- the caller then falls back to the -s rule.
function forgeVethFromLinks(containerLinks, hostLinks, forgeMac, bridge) {
  const mac = String(forgeMac == null ? '' : forgeMac).toLowerCase();
  if (!MAC_RE.test(mac)) throw isoError(`invalid forge MAC ${JSON.stringify(forgeMac)}`);
  const cIface = parseLinks(containerLinks).find((l) => l.mac === mac);
  if (!cIface || cIface.peerIfindex == null) {
    throw isoError('could not find the forge interface on the instance network by MAC');
  }
  const host = parseLinks(hostLinks).find((l) => l.ifindex === cIface.peerIfindex);
  if (!host) throw isoError(`host veth with ifindex ${cIface.peerIfindex} not found`);
  if (bridge && host.master && host.master !== bridge) {
    throw isoError(`resolved veth ${host.name} is enslaved to ${host.master}, not the instance bridge ${bridge}`);
  }
  return assertBridgeIface(host.name);
}

module.exports = {
  CHAIN, FW_COMMENT, NETWORK_NAME_RE, IFACE_RE,
  isoError, assertNetworkName, assertBridgeIface, assertIpv4,
  forwardHookArgs, chainRuleArgs, parseNetworkInspect,
  parseLinks, forgeVethFromLinks, MAC_RE,
};
