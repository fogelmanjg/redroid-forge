'use strict';

// #71 piece 4 (mover 1) -- the PURE half of the "Test local scrcpy" firewall rule. The launcher
// test opens a temporary ACCEPT on the host INPUT chain for its test port, from a fixed set of
// private/CGNAT source ranges, tagged with a fixed comment. Before #71 scrcpyLauncherTest.js ran
// iptables itself (needs network:host + privileged); now the forge delegates to the helper, and
// this module holds the no-I/O bits both sides share: the rule shape, the fixed comment/chain, the
// validators the helper re-runs, and the leftover-rule parser. Same split as fwknopFirewall.js.

const CHAIN = 'INPUT';
const FW_COMMENT = 'redroid-forge-launcher-test';
const CIDR_RE = /^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/;

function lfError(message) { const e = new Error(message); e.code = 'LFW_BAD_REQUEST'; return e; }

// The port must be a TCP port and, when the helper is configured with its own launcher-test port,
// exactly that one -- so a compromised forge cannot have the helper open an arbitrary INPUT port.
function assertPort(port, allowedPort) {
  const v = Number(port);
  if (!Number.isInteger(v) || v < 1 || v > 65535) throw lfError(`invalid launcher-test port ${JSON.stringify(port)}`);
  if (allowedPort != null && v !== Number(allowedPort)) throw lfError(`port ${v} is not the helper's configured launcher-test port ${allowedPort}`);
  return v;
}

function assertCidr(cidr) {
  if (typeof cidr !== 'string' || !CIDR_RE.test(cidr)) throw lfError(`invalid source CIDR ${JSON.stringify(cidr)}`);
  return cidr;
}

// The iptables rule args for one source range. Chain + comment + ACCEPT are fixed here, never taken
// from the caller.
function ruleArgs(port, source) {
  return [CHAIN, '-s', source, '-p', 'tcp', '--dport', String(port), '-m', 'comment', '--comment', FW_COMMENT, '-j', 'ACCEPT'];
}

// From `iptables -S INPUT`, the delete-args for every rule carrying our comment (whatever its source
// range -- a previous version/config may have used others), so a leftover from a crashed test goes.
function parseLeftoverRuleArgs(iptablesSOutput) {
  const out = [];
  for (const line of String(iptablesSOutput || '').split('\n')) {
    if (!line.startsWith(`-A ${CHAIN} `) || !line.includes(FW_COMMENT)) continue;
    out.push(line.slice('-A '.length).split(' ').filter(Boolean));
  }
  return out;
}

module.exports = { CHAIN, FW_COMMENT, CIDR_RE, lfError, assertPort, assertCidr, ruleArgs, parseLeftoverRuleArgs };
