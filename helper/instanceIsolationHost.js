'use strict';

// #1.6.9 -- host side of instance isolation (the only place iptables runs for it). Given the forge's
// instance network name, it reads the network's stable bridge interface and the forge's own fixed IP
// on it (never trusting the caller for either), then installs a small, fully re-asserted rule set:
// within that bridge, ACCEPT the forge's traffic + established replies, DROP everything else. Called
// by the forge (op instance-isolation-ensure) at startup and after each instance create, so Docker
// reordering the FORWARD chain on a topology change is corrected on the next ensure. Pure rule shape
// + validators live in backend/src/lib/instanceIsolation.js; this half is just the I/O. Injected
// exec for tests.

const iso = require('../backend/src/lib/instanceIsolation');

function createInstanceIsolation({ exec, log = () => {} } = {}) {
  const run = exec || require('child_process').execFile;

  function execFileAsync(file, args) {
    return new Promise((resolve, reject) => {
      run(file, args, (err, stdout, stderr) => {
        if (err) { err.stderr = stderr; return reject(err); }
        resolve(String(stdout || ''));
      });
    });
  }

  async function iptablesSafe(args) {
    // check-then-act helpers tolerate the "rule/chain already (not) there" exit codes.
    try { await execFileAsync('iptables', args); return true; } catch { return false; }
  }

  async function ensure({ networkName, selfContainer }) {
    iso.assertNetworkName(networkName);
    if (typeof selfContainer !== 'string' || !selfContainer) throw iso.isoError('missing self container name');

    const out = await execFileAsync('docker', ['network', 'inspect', networkName]);
    const { bridge, forgeIp, forgeMac } = iso.parseNetworkInspect(out, selfContainer);

    // Resolve the forge's host-side veth so rule 2 matches the (unspoofable) bridge port, not just
    // the source IP (GHSA-7g32 M-02). Fail SOFT: if anything about resolution breaks, fall back to
    // the source-IP rule and log loudly -- keeping forge<->instance working beats a hard outage.
    const resolvedVeth = await resolveForgeVeth({ selfContainer, forgeMac, bridge });

    // Dedicated chain, created once then rebuilt from scratch every call (idempotent, no stacking).
    await iptablesSafe(['-N', iso.CHAIN]);
    // Install the chain with the physdev rule; if iptables rejects it (e.g. xt_physdev missing on
    // this host), fall back to the source-IP-only rule rather than leave isolation half-built.
    let forgeVeth = resolvedVeth;
    try {
      await installChain(forgeIp, forgeVeth);
    } catch (e) {
      if (forgeVeth == null) throw e;
      log(`installing the physdev rule failed (${e.message}) -- is xt_physdev available? falling back to the source-IP rule; an instance with NET_ADMIN could spoof it until the next successful ensure`);
      forgeVeth = null;
      await installChain(forgeIp, null);
    }

    // Hook it at the TOP of FORWARD so it precedes Docker's own enable_icc=false DROP for this
    // bridge. Remove our previous hook first (avoid duplicates / stale bridge name after a rename),
    // then insert fresh at position 1.
    const hook = iso.forwardHookArgs(bridge);
    // Our hook may exist under this bridge or (after a rename) an old one; delete any that match our
    // comment on the FORWARD chain, whatever the bridge, then add the current one.
    await removeForwardHooks();
    await execFileAsync('iptables', ['-I', 'FORWARD', '1', ...hook.slice(1)]);

    // `degraded` = the source-IP-only fallback is active (no physdev match), i.e. an instance with
    // NET_ADMIN could spoof the forge IP. Surfaced so the forge/Doctor can flag it (GHSA-9xp8 R-03).
    return { ensured: true, bridge, forgeIp, forgeVeth, degraded: forgeVeth == null };
  }

  // (Re)build the dedicated chain from scratch: flush then append each rule. Throws if iptables
  // rejects a rule (the caller retries without the veth).
  async function installChain(forgeIp, forgeVeth) {
    await execFileAsync('iptables', ['-F', iso.CHAIN]);
    for (const rule of iso.chainRuleArgs(forgeIp, forgeVeth)) {
      // eslint-disable-next-line no-await-in-loop
      await execFileAsync('iptables', ['-A', ...rule]);
    }
  }

  // Best-effort: the forge container's host-side veth on the instance bridge, or null on any failure.
  // Uses nsenter into the forge's netns (the helper is privileged on the host) to read the container
  // interfaces, matches the forge's endpoint MAC, then finds the host veth with the peer ifindex.
  async function resolveForgeVeth({ selfContainer, forgeMac, bridge }) {
    if (!forgeMac) { log('network inspect gave no forge MAC -- rule falls back to source IP only'); return null; }
    try {
      const pid = (await execFileAsync('docker', ['inspect', '-f', '{{.State.Pid}}', selfContainer])).trim();
      if (!/^\d+$/.test(pid) || pid === '0') throw new Error(`bad forge pid ${JSON.stringify(pid)}`);
      const containerLinks = await execFileAsync('nsenter', ['-t', pid, '-n', 'ip', '-o', 'link']);
      const hostLinks = await execFileAsync('ip', ['-o', 'link']);
      const veth = iso.forgeVethFromLinks(containerLinks, hostLinks, forgeMac, bridge);
      return veth;
    } catch (e) {
      log(`could not resolve the forge veth (${e.message}) -- rule falls back to source IP only; an instance with NET_ADMIN could spoof it until the next successful ensure`);
      return null;
    }
  }

  // Delete every FORWARD jump carrying our comment (whatever bridge it names) -- a crashed run or a
  // bridge rename must not leave a stale hook behind.
  async function removeForwardHooks() {
    let dump;
    try { dump = await execFileAsync('iptables', ['-S', 'FORWARD']); } catch { return { removed: 0 }; }
    let removed = 0;
    for (const line of dump.split('\n')) {
      if (!line.startsWith('-A FORWARD ') || !line.includes(iso.FW_COMMENT) || !line.includes(`-j ${iso.CHAIN}`)) continue;
      const args = line.slice('-A '.length).split(' ').filter(Boolean);
      // eslint-disable-next-line no-await-in-loop
      if (await iptablesSafe(['-D', ...args])) removed += 1;
    }
    return { removed };
  }

  // Full teardown (unused in the steady state; for a clean uninstall / migration back to legacy).
  async function clear() {
    await removeForwardHooks();
    await iptablesSafe(['-F', iso.CHAIN]);
    await iptablesSafe(['-X', iso.CHAIN]);
    return { cleared: true };
  }

  return { ensure, clear, removeForwardHooks };
}

module.exports = { createInstanceIsolation };
