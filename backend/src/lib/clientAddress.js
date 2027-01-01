'use strict';

const net = require('net');
const os = require('os');

// The address of the computer that opened the page, used to open the port-knock for it. Behind a
// reverse proxy the connection comes from the proxy, and the computer's address is only in
// X-Forwarded-For -- a header anyone can write, so it is read only when the connection comes from a
// proxy the admin declared (Settings > Network, `trustedProxies`) or from this same host. Never used
// to decide who someone is or what they may do.

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const normalize = (ip) => String(ip || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');

// -> { ip, direct } -- ip is null when it cannot be known; then `proxy` is the undeclared proxy the
// page came through, if that is the reason.
function clientAddress(req, trustedProxies = []) {
  const peer = normalize(req.socket?.remoteAddress);
  const xff = req.headers['x-forwarded-for'];
  const trusted = new Set([...LOOPBACK, ...trustedProxies.map(normalize)]);
  if (!xff) {
    // From this host itself: a local tool, or an SSH tunnel whose other end is unknown.
    return LOOPBACK.has(peer) || !peer ? { ip: null, direct: true } : { ip: peer, direct: true };
  }
  if (!trusted.has(peer)) return { ip: null, direct: false, proxy: peer };
  // Each proxy appends the address it saw: the last one that is not a proxy of ours is the client,
  // and whatever is before it was written by the client.
  const chain = String(xff).split(',').map(normalize);
  let ip = null;
  for (let i = chain.length - 1; i >= 0; i--) {
    if (!net.isIP(chain[i])) { ip = null; break; }
    ip = chain[i];
    if (!trusted.has(ip)) break;
  }
  return { ip: LOOPBACK.has(ip) ? null : ip, direct: false };
}

const inTailscale = (ip) => { const [a, b] = ip.split('.').map(Number); return a === 100 && b >= 64 && b <= 127; };

// Would a connection to `hostIp` (an address of this host) come from `ip`? A computer on two
// networks reaches the page by one and ADB may be on the other: then `ip` is the wrong one.
function sameNetwork(ip, hostIp, interfaces = os.networkInterfaces()) {
  if (!net.isIPv4(ip || '') || !net.isIPv4(hostIp || '')) return false;
  if (inTailscale(ip) && inTailscale(hostIp)) return true;
  const own = Object.values(interfaces).flat().find((i) => i && i.address === hostIp && i.cidr);
  if (!own) return false;
  const list = new net.BlockList();
  list.addSubnet(hostIp, Number(own.cidr.split('/')[1]), 'ipv4');
  return list.check(ip, 'ipv4');
}

// The source address to propose for a knock on `hostIp`, or null when it has to be asked.
function knockSource(req, hostIp, { trustedProxies = [], interfaces } = {}) {
  const found = clientAddress(req, trustedProxies);
  const sameAddress = found.direct && normalize(req.socket?.localAddress) === hostIp;
  const ip = found.ip && (sameAddress || sameNetwork(found.ip, hostIp, interfaces)) ? found.ip : null;
  return { ip, ...(found.proxy ? { undeclaredProxy: found.proxy } : {}) };
}

module.exports = { clientAddress, sameNetwork, knockSource, normalize };
