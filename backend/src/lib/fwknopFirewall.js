'use strict';

// #71 piece 1 (fwknop split) -- the PURE, no-I/O half of the ADB firewall / port-knock feature,
// shared by the privileged helper (which acts: runs fwknopd + iptables) and by the forge (which
// pre-checks before it even asks). It holds the iptables rule-arg builders, the fwknopd/access
// config rendering, the temporary-rule --comment tag format + parser, and the VALIDATORS the helper
// re-runs on every request so it never trusts the forge: a port must be inside the forge's ADB
// range, a source/host address must be a real host interface, a window must be within a cap. No
// process, no fs, no child_process here -- same split as instanceCgroup.js (pure) vs the helper
// that wires it to real I/O. See docs/design/71-forge-without-root.md.

// ---- constants (identical to the in-forge fwknop.js they come from; see that file's comments) ----

// This project's OWN fwknopd chain, never the library default -- the host may run its own unrelated
// fwknopd (SSH) on the default chain, and sharing it would let one flush the other's rules. This is
// the DEFAULT; a host running more than one redroid-forge gives each helper its OWN chain via
// REDROID_FORGE_HELPER_FWKNOP_CHAIN (see the helper) so two fwknopd never manage the same chain.
// iptables caps a chain name at 28 chars, so a custom name is the WHOLE name (not a suffix).
const CHAIN_NAME = 'REDROID_FORGE_FWKNOP_INPUT';
// A valid iptables chain name: letters/digits/underscore/hyphen, 1..28 chars (XT_EXTENSION_MAXNAMELEN
// - 1). The helper re-validates whatever name it is configured with before it reaches a config file.
const CHAIN_NAME_RE = /^[A-Za-z0-9_-]{1,28}$/;
// Every redroid container exposes ADB on the SAME fixed internal port; the per-instance distinction
// is the container's bridge IP + the original pre-NAT destination, not this port.
const CONTAINER_ADB_PORT = 5555;
// Docker's reserved chain for user rules filtering traffic to published containers -- the only
// chain that actually sees this (DNAT'd, forwarded) traffic; INPUT never does.
const DOCKER_USER_CHAIN = 'DOCKER-USER';
// Tag on every temporary ACCEPT rule, carrying its own expiry so a sweep can self-heal after a
// restart. No spaces, so a naive whitespace split never mis-parses it.
const TEMP_TAG = 'redroid-forge-knock-open';

const DEFAULT_KNOCK_SECONDS = 60;
// fwknopd's own hard ceiling for FW_ACCESS_TIMEOUT (RCHK_MAX_FW_TIMEOUT, 2<<22 s ~97 days); the most
// it will ever accept. Used as the absolute cap the helper enforces on a requested window.
const MAX_FW_TIMEOUT_SECONDS = 2 << 22;

// ---- config rendering ----

// fwknop has no port-RANGE syntax in OPEN_PORTS (its parser strtol's after '/', '-' just fails), so
// the range is enumerated explicitly.
function buildOpenPortsList(start, end) {
  const ports = [];
  for (let p = start; p <= end; p++) ports.push(`tcp/${p}`);
  return ports.join(',');
}

// access.conf: one stanza, SOURCE pinned to 127.0.0.1 (legitimacy is decided by the forge's own
// auth before a knock is ever sent; the knock is only the mechanism). `keys` = { rijndael, hmac }.
function renderAccessConf(keys, { start, end }) {
  return [
    'SOURCE              127.0.0.1',
    `OPEN_PORTS          ${buildOpenPortsList(start, end)}`,
    `KEY_BASE64          ${keys.rijndael}`,
    `HMAC_KEY_BASE64     ${keys.hmac}`,
    `FW_ACCESS_TIMEOUT   ${DEFAULT_KNOCK_SECONDS}`,
    `MAX_FW_TIMEOUT      ${MAX_FW_TIMEOUT_SECONDS}`,
    '',
  ].join('\n');
}

// `pidFile`: this fwknopd's OWN pid file, distinct from the host's default
// (/var/run/fwknop/fwknopd.pid). Without it, a host that already runs fwknopd for something else
// (SSH) makes this one refuse to start ("An instance of fwknopd is already running") -- the pid-file
// check fires before anything else. A dedicated pid file lets the builtin provider coexist. Only
// rendered when given (the builtin provider passes it; tests may omit it).
function renderFwknopdConf({ pidFile, chainName = CHAIN_NAME } = {}) {
  return [
    'PCAP_INTF           lo;',
    'ENABLE_SPA_OVER_HTTP N;',
    `IPT_INPUT_ACCESS    ACCEPT, filter, INPUT, 1, ${chainName}, 1;`,
    ...(pidFile ? [`PID_FILE            ${pidFile};`] : []),
    // Never flush any chain this fwknopd did not create fresh (shared-netns host, see fwknop.js).
    'FLUSH_IPT_AT_INIT   N;',
    'FLUSH_IPT_AT_EXIT   N;',
    '',
  ].join('\n');
}

// The knock providers a forge can choose from (setting knockProvider). 'builtin' = the helper runs
// its own fwknopd; 'none' = no SPA daemon, the iptables gate + forge auth are the whole gate;
// 'external' = a seam for an external knock broker (plenum-fwknop, future). Enforcement (the
// iptables rules) is the helper's job regardless of provider.
const KNOCK_PROVIDERS = ['builtin', 'none', 'external'];

// ---- iptables rule-arg builders (the part after the chain, replayable against -A/-D/-C/-I) ----

function matchArgs(containerIp, hostIp, port) {
  return [
    '-d', containerIp, '-p', 'tcp', '--dport', String(CONTAINER_ADB_PORT),
    '-m', 'conntrack', '--ctorigdst', hostIp, '--ctorigdstport', String(port),
  ];
}
function establishedArgs(containerIp, hostIp, port) {
  return [...matchArgs(containerIp, hostIp, port), '--ctstate', 'ESTABLISHED,RELATED', '-j', 'ACCEPT'];
}
function dropArgs(containerIp, hostIp, port) {
  return [...matchArgs(containerIp, hostIp, port), '-j', 'DROP'];
}
function tempArgs(containerIp, hostIp, port, sourceIp, openUntil) {
  return [
    '-d', containerIp, '-s', sourceIp, '-p', 'tcp', '--dport', String(CONTAINER_ADB_PORT),
    '-m', 'conntrack', '--ctorigdst', hostIp, '--ctorigdstport', String(port),
    '-m', 'comment', '--comment', `${TEMP_TAG}:${hostIp}:${port}:${openUntil}`,
    '-j', 'ACCEPT',
  ];
}

// Parse one `iptables -S DOCKER-USER` line into a temp-rule descriptor, or null if it is not one of
// ours. tokens[0] is '-A', tokens[1] the chain -- the rest replays exactly against a '-D'.
function parseTempRuleLine(rawLine) {
  const tokens = rawLine.trim().split(/\s+/);
  const ci = tokens.indexOf('--comment');
  if (ci === -1) return null;
  const comment = tokens[ci + 1];
  if (!comment || !comment.startsWith(`${TEMP_TAG}:`)) return null;
  const [, hostIp, port, openUntilStr] = comment.split(':');
  const si = tokens.indexOf('-s');
  const sourceIp = si === -1 ? undefined : tokens[si + 1].replace(/\/(32|128)$/, '');
  return { hostIp, port: Number(port), sourceIp, openUntil: Number(openUntilStr), ruleArgs: tokens.slice(2) };
}

// ---- validators (the re-check surface: the helper runs these on every request, never trusting
// the forge's claim). Each throws an Error with .code = 'FW_BAD_REQUEST' on a bad value. ----

// Dotted-quad only (knocks/guards are IPv4; conntrack args above are IPv4). Rejects anything else so
// a crafted value can never slip into an iptables arg list.
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

function fwError(message) {
  const e = new Error(message);
  e.code = 'FW_BAD_REQUEST';
  return e;
}

function assertIpv4(value, name) {
  if (typeof value !== 'string' || !IPV4_RE.test(value)) throw fwError(`"${name}" must be an IPv4 address (got ${JSON.stringify(value)})`);
  return value;
}

// The port the forge wants gated/opened must be inside the forge's own ADB range -- the helper is
// handed the authoritative {start, end} (see the helper wiring; it does NOT take the forge's word
// for an arbitrary port). An integer strictly within [start, end].
function assertAdbPort(port, { start, end }) {
  if (!Number.isInteger(port) || port < start || port > end) {
    throw fwError(`"port" must be an integer in the forge's ADB range ${start}-${end} (got ${JSON.stringify(port)})`);
  }
  return port;
}

// The gated/host-facing address must be one of THIS host's own interface addresses -- the helper
// enumerates them itself (os.networkInterfaces) and passes the set here, so the forge cannot name an
// address that is not really on the machine.
function assertHostIp(ip, hostIps) {
  assertIpv4(ip, 'hostIp');
  if (!hostIps.includes(ip)) throw fwError(`"hostIp" ${ip} is not one of this host's interface addresses`);
  return ip;
}

// A requested window: a positive integer number of seconds, capped at fwknopd's own ceiling.
function assertSeconds(seconds, cap = MAX_FW_TIMEOUT_SECONDS) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > cap) {
    throw fwError(`"seconds" must be an integer from 1 to ${cap} (got ${JSON.stringify(seconds)})`);
  }
  return seconds;
}

// A per-helper fwknopd chain name (REDROID_FORGE_HELPER_FWKNOP_CHAIN). The helper re-validates it
// before it is ever rendered into a config file, so a bad env value fails loudly, never silently
// produces a malformed fwknopd.conf.
function assertChainName(name) {
  if (typeof name !== 'string' || !CHAIN_NAME_RE.test(name)) {
    throw fwError(`chain name must match ${CHAIN_NAME_RE} (<=28 chars; got ${JSON.stringify(name)})`);
  }
  return name;
}

module.exports = {
  CHAIN_NAME, CHAIN_NAME_RE, CONTAINER_ADB_PORT, DOCKER_USER_CHAIN, TEMP_TAG,
  DEFAULT_KNOCK_SECONDS, MAX_FW_TIMEOUT_SECONDS, KNOCK_PROVIDERS,
  buildOpenPortsList, renderAccessConf, renderFwknopdConf,
  matchArgs, establishedArgs, dropArgs, tempArgs, parseTempRuleLine,
  IPV4_RE, fwError, assertIpv4, assertAdbPort, assertHostIp, assertSeconds, assertChainName,
};
