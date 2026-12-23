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
//   2. -s <forge fixed IP> -> ACCEPT   (the forge may open connections to any instance)
//   3. everything else     -> DROP     (instance<->instance, instance->forge-initiated)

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

// The ordered contents of the chain itself (one delete/append arg list each). forgeIp is the only
// caller-influenced value and it is validated as a bare IPv4.
function chainRuleArgs(forgeIp) {
  assertIpv4(forgeIp);
  const tag = ['-m', 'comment', '--comment', FW_COMMENT];
  return [
    [CHAIN, '-m', 'conntrack', '--ctstate', 'ESTABLISHED,RELATED', ...tag, '-j', 'ACCEPT'],
    [CHAIN, '-s', forgeIp, ...tag, '-j', 'ACCEPT'],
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
  return { bridge: assertBridgeIface(bridge), forgeIp: assertIpv4(forgeIp) };
}

module.exports = {
  CHAIN, FW_COMMENT, NETWORK_NAME_RE, IFACE_RE,
  isoError, assertNetworkName, assertBridgeIface, assertIpv4,
  forwardHookArgs, chainRuleArgs, parseNetworkInspect,
};
