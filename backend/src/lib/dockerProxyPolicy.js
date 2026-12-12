'use strict';

// #71 piece 2 -- the PURE policy for the Docker filtering proxy. No I/O: just the label scheme the
// forge stamps and the proxy checks, plus (grown in later sub-steps) the Engine-API endpoint
// allowlist, the create-spec validators, and the ownership-scoping rules. Shared by BOTH the forge
// (to stamp its containers and pre-shape requests) and helper/dockerProxy.js (to act), exactly the
// way fwknopFirewall.js is shared between the forge and the fwknop helper runtime.
//
// Why a label is the anchor: nothing distinguishes a forge-made container from any other on the
// host today. Once every container the forge creates carries OWNER_LABEL, the proxy can refuse any
// id-keyed op (start/stop/exec/logs/remove/...) whose target does not bear it -- so a compromised
// forge cannot reach prod's services, the dashboard, or the other forge. ROLE_LABEL is advisory
// (which kind of forge container it is), already used by vaapiSidecar.js.

const OWNER_LABEL = 'redroid-forge.owned';
const ROLE_LABEL = 'redroid-forge.role';

// The roles the forge stamps. 'vaapi-daemon' matches vaapiSidecar.js's existing ROLE so the proxy
// sees one consistent scheme.
const ROLES = Object.freeze(['instance', 'ephemeral', 'self-update', 'vaapi-daemon']);

// The label set to put on every container the forge creates. `role` is one of ROLES. `extra` lets a
// caller keep its own labels (e.g. vaapiSidecar's fingerprint/owner/socket) alongside the ownership
// markers -- those are merged, never dropped.
function ownerLabels(role, extra = {}) {
  if (!ROLES.includes(role)) throw new Error(`unknown redroid-forge container role: ${JSON.stringify(role)}`);
  return { [OWNER_LABEL]: '1', [ROLE_LABEL]: role, ...extra };
}

// True if a container's own Labels map (from an inspect, or a create body) marks it forge-owned.
function isOwned(labels) {
  return Boolean(labels && labels[OWNER_LABEL] === '1');
}

module.exports = {
  OWNER_LABEL, ROLE_LABEL, ROLES, ownerLabels, isOwned,
};
