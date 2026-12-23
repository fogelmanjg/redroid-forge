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

function createInstanceIsolation({ exec } = {}) {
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
    const { bridge, forgeIp } = iso.parseNetworkInspect(out, selfContainer);

    // Dedicated chain, created once then rebuilt from scratch every call (idempotent, no stacking).
    await iptablesSafe(['-N', iso.CHAIN]);
    await execFileAsync('iptables', ['-F', iso.CHAIN]);
    for (const rule of iso.chainRuleArgs(forgeIp)) {
      // eslint-disable-next-line no-await-in-loop
      await execFileAsync('iptables', ['-A', ...rule]);
    }

    // Hook it at the TOP of FORWARD so it precedes Docker's own enable_icc=false DROP for this
    // bridge. Remove our previous hook first (avoid duplicates / stale bridge name after a rename),
    // then insert fresh at position 1.
    const hook = iso.forwardHookArgs(bridge);
    // Our hook may exist under this bridge or (after a rename) an old one; delete any that match our
    // comment on the FORWARD chain, whatever the bridge, then add the current one.
    await removeForwardHooks();
    await execFileAsync('iptables', ['-I', 'FORWARD', '1', ...hook.slice(1)]);

    return { ensured: true, bridge, forgeIp };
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
