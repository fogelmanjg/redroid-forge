const express = require('express');
const manifests = require('../lib/moduleManifests');
const acceptance = require('../lib/moduleAcceptance');
const catalog = require('../../images.json');
const hwAccel = require('../lib/hwAccel');
const permissions = require('../lib/permissions');
const store = require('../lib/store');

const router = express.Router();

// The same manifest is used both to list the module catalog and for the
// frontend to render the generic contract modal (section 5) -- here the
// acceptance state is added and, if asked for a specific image (?imageId=),
// whether it is compatible with it (compatibleCon).
async function withStatus(manifest, imageId, hostGpuVendor) {
  const latest = acceptance.latestFor(manifest.id);
  const out = {
    ...manifest,
    accepted: acceptance.isAccepted(manifest.id, manifest.version),
    acceptedVersion: latest ? latest.version : null,
    acceptedAt: latest ? latest.acceptedAt : null,
  };

  let img;
  if (imageId) {
    img = catalog.find((i) => i.id === imageId);
    if (img) {
      out.compatible = manifests.isCompatible(manifest, img);
      out.incompatibilityReason = out.compatible ? null : manifests.incompatibilityReason(manifest, img);
    } else {
      out.compatible = null;
      out.incompatibilityReason = `Unknown image: ${imageId}`;
    }
  }

  // compatibleCon.hostGpuVendor is an attribute of the HOST's hardware, not of the image: it is
  // reported separately so the UI can disable the option instead of letting a create fail with a 409.
  const vendors = manifest.compatibleCon && manifest.compatibleCon.hostGpuVendor;
  if (vendors) {
    out.hostGpuVendor = hostGpuVendor || null;
    out.hostCompatible = !!hostGpuVendor && vendors.includes(hostGpuVendor);
    out.hostIncompatibilityReason = out.hostCompatible
      ? null
      : `this host has a "${hostGpuVendor || 'undetected'}" GPU (compatible with: ${vendors.join(', ')})`;
  }

  // Vendor-adaptive label (see docs/HW-MEDIA-TOPOLOGY.md): one module, named for the host it
  // runs on. hwdec is a single VA-API Codec2 decode module, but on NVIDIA it goes through NVDEC
  // (nvidia-vaapi-driver), so it reads as "nvdec" there -- the intuitive counterpart of nvenc --
  // and as "hwdec (VA-API)" on AMD/Intel. The module id, contract and gate are unchanged; only the
  // display name/i18n shown for this host are swapped. Driven by the manifest's labelByVendor, so
  // it stays data, not a hardcoded module-id special case here.
  const vendorLabel = manifest.labelByVendor && hostGpuVendor ? manifest.labelByVendor[hostGpuVendor] : null;
  if (vendorLabel) {
    if (vendorLabel.nombre) out.nombre = vendorLabel.nombre;
    if (vendorLabel.descripcion) out.descripcion = vendorLabel.descripcion;
    if (vendorLabel.i18n) {
      out.i18n = { ...(out.i18n || {}) };
      for (const [lang, fields] of Object.entries(vendorLabel.i18n)) {
        out.i18n[lang] = { ...(out.i18n[lang] || {}), ...fields };
      }
    }
  }

  // hwenc-specific: which encode backend is actually active on the shared VA-API daemon, and
  // whether it is a combination this project found risky on this host's own GPU (see
  // hwAccel.encodeBackendRisk's own comment -- symmetric: ffmpeg on Polaris, legacy on Intel).
  // Shown here rather than only in Settings because the create-instance dialog already fetches
  // this exact endpoint for the hwenc option (frontend/app.js's updateEncodeSelect), and that is
  // the moment someone is actually deciding whether to turn hwenc on, not just reading a status
  // page. Only computed when the host is otherwise compatible -- no point warning about a
  // backend choice on a GPU that cannot do hwenc at all.
  if (manifest.id === 'hwenc' && out.hostCompatible) {
    out.encodeBackend = hwAccel.effectiveEncodeBackend();
    const risk = await hwAccel.encodeBackendRisk(hostGpuVendor, out.encodeBackend);
    out.encodeBackendWarning = risk ? risk.reason : null;
  }

  return out;
}

// lspci is only run if some manifest declares hostGpuVendor (it spawns a process).
async function detectHostVendorIfNeeded(list) {
  if (!list.some((m) => m.compatibleCon && m.compatibleCon.hostGpuVendor)) return null;
  try { return await hwAccel.detectGpuVendor(); } catch { return null; }
}

router.get('/', async (req, res) => {
  const list = manifests.list();
  const vendor = await detectHostVendorIfNeeded(list);
  res.json(await Promise.all(list.map((m) => withStatus(m, req.query.imageId, vendor))));
});

// GApps does not download anything: the user provides the files (see the module's manifest).
// This lets the UI say, BEFORE creating the instance and asking to accept the contract,
// whether the folder is ready -- it verifies the sha256 of every file, which is exactly what
// the module does when it injects. Declared before '/:id' so that "gapps" is not an id.
router.get('/gapps/status', async (req, res) => {
  const gapps = require('../modules/gapps/integrate');
  try {
    const { pkg, source } = await gapps.resolveAndVerify();
    res.json({
      ok: true, source, packageId: pkg.id || null, files: pkg.archivos.length, supported: source === 'db',
    });
  } catch (e) {
    res.json({ ok: false, message: e.message });
  }
});

// Same for the ARM translation (the files come from the same SDK system image).
router.get('/arm-translation/status', async (req, res) => {
  const arm = require('../modules/arm-translation/integrate');
  try {
    const { pkg, source } = await arm.resolveAndVerify();
    res.json({
      ok: true, source, packageId: pkg.id || null, files: pkg.archivos.length, supported: source === 'db',
    });
  } catch (e) {
    res.json({ ok: false, message: e.message });
  }
});

router.get('/:id', async (req, res) => {
  const manifest = manifests.get(req.params.id);
  if (!manifest) return res.status(404).json({ error: `Unknown module: ${req.params.id}` });
  res.json(await withStatus(manifest, req.query.imageId, await detectHostVendorIfNeeded([manifest])));
});

router.post('/:id/accept', (req, res) => {
  const manifest = manifests.get(req.params.id);
  if (!manifest) return res.status(404).json({ error: `Unknown module: ${req.params.id}` });

  const { version, instanceId } = req.body || {};
  // 1.0.0-beta.7: who accepted is the logged-in user, never a field of the request (it used to take
  // `userId` from the body and record "local" when absent -- i.e. always, with the real UI), and
  // accepting needs the right to create or configure instances: a viewer-only account cannot
  // consent on anyone's behalf.
  const instance = instanceId ? store.get(instanceId) : null;
  if (instanceId && !instance) return res.status(404).json({ error: `Unknown instance: ${instanceId}` });
  if (!(permissions.can(req.user, 'create') || permissions.can(req.user, 'configure', instance || undefined))) {
    return res.status(403).json({ error: 'Not allowed: accepting a module contract needs the "create" or "configure" permission' });
  }
  // Only the manifest's current version can be accepted -- it prevents an old
  // frontend (with an outdated cached manifest) from recording an acceptance
  // that no longer corresponds to the current contract.
  if (version !== manifest.version) {
    return res.status(409).json({
      error: `The submitted version (${version}) does not match the current version of manifest "${manifest.id}" (${manifest.version}). Read the contract again.`,
    });
  }

  const entry = acceptance.record({
    moduleId: manifest.id,
    version,
    userId: req.user?.username || req.user?.id || 'unknown',
    instanceId: instance ? instance.id : null,
    instanceName: instance ? instance.name : null,
  });
  res.status(201).json(entry);
});

module.exports = router;
