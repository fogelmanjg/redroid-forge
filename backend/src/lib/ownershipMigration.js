'use strict';

// #71 piece 2 -- the ownership-label migrator. Docker labels are immutable, so a container created
// before the label existed cannot be relabelled in place: it has to be RE-CREATED. This recreates
// each instance whose live container is not yet owned-by-label for this forge (preserving its /data
// volume), which stamps the label via the normal create path. Pure orchestration with injected
// deps so it is testable and so the route can supply the real recreate/stop from the instance
// runtime; it never reimplements the container spec.
//
// name-compat (the proxy accepting the forge's container names during the transition) is what lets
// the recreate's "remove the old container" step through the proxy while that old container is
// still unlabelled -- see dockerProxyPolicy.ownershipOk.

const policy = require('./dockerProxyPolicy');

async function migrate({ instances, inspect, recreate, stop, ownerId = '', log = () => {} }) {
  const report = { migrated: [], skipped: [], errors: [] };
  for (const inst of instances) {
    if (!inst.containerId) {
      report.skipped.push({ id: inst.id, name: inst.name, reason: 'no live container (its next create stamps the label)' });
      continue;
    }
    let info;
    try { info = await inspect(inst.containerId); } catch { report.skipped.push({ id: inst.id, name: inst.name, reason: 'container no longer exists' }); continue; }
    const labels = (info && info.Config && info.Config.Labels) || {};
    if (!policy.needsOwnershipLabel(labels, ownerId)) {
      report.skipped.push({ id: inst.id, name: inst.name, reason: 'already labelled' });
      continue;
    }
    const wasRunning = !!(info && info.State && info.State.Running);
    try {
      log(`migrating ${inst.name} (${inst.id}): recreating to stamp the ownership label`);
      const updated = await recreate(inst); // recreate boots the instance (fresh labelled container)
      if (!wasRunning) await stop(updated || inst); // it was stopped before -- leave it stopped
      report.migrated.push({ id: inst.id, name: inst.name, wasRunning });
    } catch (e) {
      report.errors.push({ id: inst.id, name: inst.name, error: e.message });
    }
  }
  return report;
}

module.exports = { migrate };
