const manifests = require('./moduleManifests');
const acceptance = require('./moduleAcceptance');
const hwAccel = require('./hwAccel');

// Which modules an image of the catalog is BOUND to, from the same flags that
// backend/images.json already has (hasGapps/needsHwsimWifi/needsGrallocFix) plus hasMagisk. There is no
// separate "modules per image" list: it is derived from the metadata the catalog declares.
//
// hwenc/hwdec are NOT here, they are per-instance options: `hwEncCapable` says "this image has
// the Codec2 VA-API integration available at all" (the same underlying service backs both --
// see codec2Service.js), each is still its own opt-in module with its own contract/acceptance
// (see defaultModuleIdsForImage and requiredModuleIds).
function requiredModuleIdsForImage(img) {
  const ids = [];
  if (img.hasGapps) ids.push('gapps');
  if (img.hasMagisk) ids.push('magisk');
  if (img.needsHwsimWifi) ids.push('wifi-interno');
  // The gralloc crash this patches only happens in host GPU mode (its own manifest: "host GPU
  // mode on AMD... Intel", compatibleCon.gpuMode: ["host"]) -- guest mode never hits that code
  // path at all, so it is not merely "incompatible" there, it is simply not needed. `img.gpuMode`
  // here is already the EFFECTIVE one (see resolveImageAndGate/revalidateModulesIfImageKnown in
  // routes/instances.js), not necessarily the catalog's own declared default.
  if (img.needsGrallocFix && img.gpuMode === 'host') ids.push('redroid-gralloc-fix');
  return ids;
}

// Optional modules an instance gets when the request does not choose (`modules` omitted):
// the hardware acceleration if the image supports it. hwenc needs real GPU access (its own
// manifest: compatibleCon.gpuMode: ["host"], there is no such thing as software-rendered
// hardware video encode) -- now that images default to gpuMode=guest (see images.json), it
// can only be a sensible DEFAULT when the effective mode is already host; requesting it
// explicitly against a guest instance still goes through moduleGate.check like any other
// explicit choice, and still gets correctly rejected there.
function defaultModuleIdsForImage(img) {
  return img.hwEncCapable && img.gpuMode === 'host' ? ['hwenc'] : [];
}

// Modules that the user can choose PER INSTANCE when creating it (POST /api/instances
// {"modules": ["gapps", "hwenc", "arm-translation"]}). Anything else in that list is rejected: the request body must
// not be able to switch on modules that are not meant to be optional (device-profile has its own
// flow). wifi-interno is both: an image can still force it (needsHwsimWifi, see
// requiredModuleIdsForImage above) for apps that do not work at all without it, but any OTHER
// image can also have it opted into per instance (e.g. to test a WiFi-dependent app on an image
// that does not declare it by default) -- same dual pattern as gapps/hasGapps.
const OPTIONAL_PER_INSTANCE = ['gapps', 'hwenc', 'hwdec', 'nvenc', 'venus3d', 'gl-nvidia', 'arm-translation', 'cifi', 'wifi-interno', 'wifi-interno-virtwifi', 'aurora-store'];

// The modules of an instance: what the image is bound to, plus the optional ones.
//  - `requested` omitted (undefined/null): the image's defaults (hwenc if it supports it).
//  - `requested` an array: EXACTLY those optional modules -- an instance can opt out of hwenc by
//    not listing it. It comes from the HTTP body: validated here. Throws Error with httpStatus 400.
function requiredModuleIds(img, requested) {
  const ids = requiredModuleIdsForImage(img);
  if (requested === undefined || requested === null) {
    for (const id of defaultModuleIdsForImage(img)) if (!ids.includes(id)) ids.push(id);
    return ids;
  }
  if (!Array.isArray(requested) || requested.some((m) => typeof m !== 'string')) {
    throw Object.assign(new Error('"modules" must be an array of module ids'), { httpStatus: 400 });
  }
  for (const id of requested) {
    if (!OPTIONAL_PER_INSTANCE.includes(id)) {
      throw Object.assign(
        new Error(`module "${id}" cannot be requested per instance (allowed: ${OPTIONAL_PER_INSTANCE.join(', ')})`),
        { httpStatus: 400 },
      );
    }
    // venus3d and gl-nvidia (real 3D rendering) share this same single per-image capability flag
    // rather than getting their own in images.json, which only ever lists one image today -- a
    // second flag for a catalog of one would be a premature split; revisit if a second image's
    // hardware acceleration support genuinely diverges from its video encode/decode support.
    if ((id === 'hwenc' || id === 'hwdec' || id === 'nvenc' || id === 'venus3d' || id === 'gl-nvidia') && !img.hwEncCapable) {
      throw Object.assign(new Error(`image "${img.id}" does not support hardware video acceleration (${id})`), { httpStatus: 400 });
    }
    if (!ids.includes(id)) ids.push(id);
  }
  // #10: redroid-gralloc-fix patches gralloc.gbm.so (the Mesa/GBM gralloc). A real-3D-on-NVIDIA
  // module (venus3d or gl-nvidia) switches the guest to ro.hardware.gralloc=cros (minigbm) and
  // ships its own gralloc, so gralloc.gbm.so is never loaded -- the fix is then inert at best and
  // was observed to risk texture corruption at worst (QA on node 48, 26/12). Drop it when either
  // 3D module is active, regardless of needsGrallocFix. (Generalizes a one-off diagnostic patch;
  // the render path, not the image flag, is what decides whether the GBM gralloc fix applies.)
  if (ids.includes('venus3d') || ids.includes('gl-nvidia')) {
    const gi = ids.indexOf('redroid-gralloc-fix');
    if (gi !== -1) ids.splice(gi, 1);
  }
  return ids;
}

// Single source of truth for "this image can be created/started as configured":
// no module it requires may be incompatible with it (compatibleCon) or lack a
// current acceptance of its manifest. It is called both when creating and when
// (re)starting an instance -- so, if a manifest goes up a version after the
// instance was created, it also blocks its next start, not only the creation.
//
// Async because `compatibleCon.hostGpuVendor` (hwenc) is an attribute of the
// host's HARDWARE, not of the image -- unlike androidVersion/gpuMode (which
// moduleManifests.incompatibilityReason already resolves without anything
// async, comparing only against `img`), this needs to ask
// hwAccel.detectGpuVendor() (it spawns `lspci`). Before this, no module was
// ever checked against the real vendor: hwenc could be "accepted" and start
// the VA-API daemon (AMD/Intel-only) on an NVIDIA host without anything
// blocking it.
// `requested`: the modules asked for per instance (see requiredModuleIds()); on start/restart
// the ones persisted on the instance are passed, so its contract is revalidated too.
async function check(img, requested) {
  const requiredIds = requiredModuleIds(img, requested);
  const pendingManifests = [];
  // It is detected at most once per call, and only if some required module
  // really declares hostGpuVendor -- for an image without hardware modules
  // (most of them) this triggers no lspci.
  let hostGpuVendor;

  for (const id of requiredIds) {
    const manifest = manifests.get(id);
    if (!manifest) {
      return {
        ok: false,
        httpStatus: 500,
        error: `Image "${img.id}" requires module "${id}" but its manifest does not exist.`,
      };
    }

    const reason = manifests.incompatibilityReason(manifest, img);
    if (reason) {
      return {
        ok: false,
        httpStatus: 409,
        error: `Image "${img.id}" cannot be used: ${reason}`,
      };
    }

    const needs = (manifest.compatibleCon.requiereModulos || []).filter((dep) => !requiredIds.includes(dep));
    if (needs.length > 0) {
      return {
        ok: false,
        httpStatus: 409,
        error: `Module "${manifest.nombre}" needs ${needs.map((d) => `"${d}"`).join(', ')} on the same instance.`,
      };
    }

    // #10: the opposite of requiereModulos -- modules that CANNOT share an instance with this one.
    // gl-nvidia and venus3d are mutually exclusive: both drive gpuMode=host and both bind the host
    // daemon socket onto the same guest path (/vendor/venus.sock), so enabling both would collide.
    // Declared one-sided (only on gl-nvidia's manifest) -- the check fires whenever both are in the
    // required set regardless of which declares it, so venus3d's own contract needs no bump.
    const conflicts = (manifest.compatibleCon.conflictaCon || []).filter((other) => requiredIds.includes(other));
    if (conflicts.length > 0) {
      return {
        ok: false,
        httpStatus: 409,
        error: `Module "${manifest.nombre}" cannot be used together with ${conflicts.map((d) => `"${d}"`).join(', ')} on the same instance.`,
      };
    }

    if (manifest.compatibleCon.hostGpuVendor) {
      if (hostGpuVendor === undefined) hostGpuVendor = await hwAccel.detectGpuVendor();
      if (!manifest.compatibleCon.hostGpuVendor.includes(hostGpuVendor)) {
        return {
          ok: false,
          httpStatus: 409,
          error: `Module "${manifest.nombre}" cannot be used: this host has a "${hostGpuVendor}" GPU`
            + ` (compatible with: ${manifest.compatibleCon.hostGpuVendor.join(', ')}).`,
        };
      }
    }

    if (!acceptance.isAccepted(id, manifest.version)) {
      pendingManifests.push(manifest);
    }
  }

  if (pendingManifests.length > 0) {
    return {
      ok: false,
      httpStatus: 428,
      error: 'The contract of one or more modules has to be read and accepted before continuing.',
      modules: pendingManifests,
    };
  }

  return { ok: true };
}

module.exports = {
  check, requiredModuleIdsForImage, defaultModuleIdsForImage, requiredModuleIds, OPTIONAL_PER_INSTANCE,
};
