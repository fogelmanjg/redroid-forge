'use strict';

// #71 piece 4 (mover 1) -- host side of the "Test local scrcpy" firewall. The only place that runs
// iptables on the INPUT chain for the launcher-test port. Allowlisted: it only ever touches rules
// carrying launcherFirewall.FW_COMMENT, for the helper's own configured launcher-test port, with
// validated source CIDRs. Injected exec for tests.

const lf = require('../backend/src/lib/launcherFirewall');

function createLauncherFirewall({ exec, allowedPort } = {}) {
  const run = exec || require('child_process').execFile;
  const port0 = allowedPort != null ? allowedPort : (process.env.REDROID_FORGE_HELPER_LAUNCHER_PORT || 15599);

  function execFileAsync(file, args) {
    return new Promise((resolve, reject) => {
      run(file, args, (err, stdout, stderr) => {
        if (err) { err.stderr = stderr; return reject(err); }
        resolve(String(stdout || ''));
      });
    });
  }

  function validate(port, sources) {
    const p = lf.assertPort(port, port0);
    const srcs = (Array.isArray(sources) ? sources : []).map((s) => lf.assertCidr(s));
    if (srcs.length === 0) throw lf.lfError('no source CIDRs given');
    return { p, srcs };
  }

  // Idempotent ACCEPT per source (check-then-append).
  async function open({ port, sources }) {
    const { p, srcs } = validate(port, sources);
    for (const src of srcs) {
      // eslint-disable-next-line no-await-in-loop
      await execFileAsync('iptables', ['-C', ...lf.ruleArgs(p, src)]).catch(async () => {
        await execFileAsync('iptables', ['-A', ...lf.ruleArgs(p, src)]);
      });
    }
    return { open: true, port: p };
  }

  async function close({ port, sources }) {
    const { p, srcs } = validate(port, sources);
    for (const src of srcs) {
      // eslint-disable-next-line no-await-in-loop
      await execFileAsync('iptables', ['-D', ...lf.ruleArgs(p, src)]).catch(() => {});
    }
    return { closed: true };
  }

  // Remove any leftover rule carrying our comment (a crashed previous test), whatever its source.
  async function sweep() {
    let out;
    try { out = await execFileAsync('iptables', ['-S', lf.CHAIN]); } catch { return { removed: 0 }; }
    const rules = lf.parseLeftoverRuleArgs(out);
    for (const args of rules) {
      // eslint-disable-next-line no-await-in-loop
      await execFileAsync('iptables', ['-D', ...args]).catch(() => {});
    }
    return { removed: rules.length };
  }

  return { open, close, sweep };
}

module.exports = { createLauncherFirewall };
