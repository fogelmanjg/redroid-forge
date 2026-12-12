'use strict';

// #71 piece 4 (mover 4, networking) -- how the FORGE reaches an instance's ADB.
//
// With `network_mode: host` (today) the forge shares the host's network, so it connects to the
// instance's HOST-PUBLISHED adbPort on 127.0.0.1. Once step 4 drops `network: host`, the forge sits
// on a docker bridge and can no longer reach host loopback -- but it CAN reach the instance
// container's own bridge IP on the in-container ADB port (5555), provided the forge is attached to
// the same network. This resolver is the single place that decides which, behind a flag so the
// switch is one env var at the flip, not a code change:
//
//   REDROID_FORGE_ADB_VIA_BRIDGE=1  -> { host: <container bridge IP>, port: 5555 }   (post-step-4)
//   unset/0                         -> { host: '127.0.0.1', port: instance.adbPort } (today)
//
// Only the forge's OWN connections to instance ADB go through here (live preview capture, the
// scrcpy video session, screenshots). The user-facing published adbPort and scripts/connect.sh are
// unaffected -- those are reached from outside the forge.

const CONTAINER_ADB_PORT = 5555;

function adbViaBridge(env = process.env) {
  return env.REDROID_FORGE_ADB_VIA_BRIDGE === '1';
}

async function instanceAdbTarget(instance, { runtime = require('./dockerRuntime'), viaBridge = adbViaBridge() } = {}) {
  if (viaBridge) {
    const ip = await runtime.getBridgeIp(instance.containerId);
    if (!ip) {
      const e = new Error(`could not resolve the bridge IP of "${instance.name || instance.id}" to reach its ADB`);
      e.httpStatus = 503;
      throw e;
    }
    return { host: ip, port: CONTAINER_ADB_PORT };
  }
  return { host: '127.0.0.1', port: instance.adbPort };
}

module.exports = { instanceAdbTarget, adbViaBridge, CONTAINER_ADB_PORT };
