#!/usr/bin/env node
'use strict';

// gl-nvidia module (stages 3, 4, 5 -- see manifest.json, moduleRunner.js and
// docs/ARCHITECTURE.md): real 3D acceleration on NVIDIA hosts via the GL / virgl / vtest path,
// the maintained successor to venus3d. See backend/src/lib/glNvidiaService.js and
// glNvidiaAccel.js for the real logic -- this file only wires the module contract to them, same
// shape as venus3d/hwenc/nvenc's integrate.js.

const svc = require('../../lib/glNvidiaService');

function prepareCreate() {
  return svc.prepareCreate();
}

// `ctx`: moduleRunner's stage-4 context, `{ display, androidVersion }`.
async function integrate(containerId, ctx = {}) {
  await svc.installFiles(containerId, ctx.androidVersion);
}

async function ensureHostInfraReady() {
  await svc.ensureHostInfraReady();
}

module.exports = { prepareCreate, integrate, ensureHostInfraReady };

if (require.main === module) {
  const containerId = process.argv[2];
  if (!containerId) {
    console.error('Usage: node integrate.js <containerId>');
    process.exit(1);
  }
  integrate(containerId).catch((e) => { console.error(e); process.exit(1); });
}
