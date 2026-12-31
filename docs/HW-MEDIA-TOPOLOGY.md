# Hardware media & 3D: project topology (design note)

Status: accepted (2026-12-30). Scope: `redroid-forge` + the two satellite projects
`redroid-hwenc` and `redroid-nvidia`. Drives the 1.7.x line ("1.7.0 gold").

## The problem it fixes

The satellite projects were split by **vendor** ("the AMD/Intel one" = `redroid-hwenc`,
"the NVIDIA one" = `redroid-nvidia`). That boundary is wrong, and it leaves a hole:

- If you have an AMD/Intel host you download `redroid-hwenc` and get everything (VA-API
  encode **and** decode).
- If you have an NVIDIA host you download `redroid-nvidia` and get NVENC + 3D, but **no
  video decode** — even though hardware decode *does* work on NVIDIA.

The hole is not an accident of packaging; it comes from treating decode as an AMD/Intel
thing. It is not.

## The fact that decides the design

Hardware **decode** is a *single, vendor-neutral* guest component: the Codec2 **VA-API**
media component built by `redroid-hwenc`. The same `.so` decodes on AMD (radeonsi), Intel
(iHD) **and** NVIDIA (`nvidia-vaapi-driver` → NVDEC, `VAEntrypointVLD`). What differs
between hosts is only the VA-API **driver installed on the host**, not the guest artifact.

Encode is different: it genuinely bifurcates.

- VA-API encode (`hwenc`) exists on AMD/Intel only (`VAEntrypointEncSlice` via
  radeonsi/iHD). It is produced by the **same Codec2 build** as decode.
- NVIDIA has no VA-API encode; its encoder is **NVENC**, a separate component shipped by
  `redroid-nvidia`.

3D:

- AMD/Intel need nothing special (stock image host mode).
- NVIDIA needs the special stack: `gl-nvidia` (GL/virgl over vtest).
  `venus3d` (Vulkan) is the older path, deprecated.

|            | decode                                   | encode                     | 3D                         |
|------------|------------------------------------------|----------------------------|----------------------------|
| AMD/Intel  | Codec2 VA-API (`redroid-hwenc`)          | Codec2 VA-API (`redroid-hwenc`) | stock host mode       |
| NVIDIA     | **same** Codec2 VA-API + nvidia-vaapi-driver | NVENC (`redroid-nvidia`) | `gl-nvidia` (`redroid-nvidia`) |

The real seam is **VA-API media vs NVIDIA-native**, not "AMD/Intel vs NVIDIA" and not pure
capability. (A pure capability split — `hwdec`/`hwenc`/`host-3d` repos — breaks on two
points: encode+decode come from one Codec2 build, so splitting them duplicates the AOSP
build; and NVENC does not belong under an "hwenc" (VA-API) repo.)

## Decisions

### 1. `redroid-hwenc` is the single source of the VA-API Codec2 media component

It builds one component that does **both** encode and decode. It is **vendor-neutral**: its
decode output is a universal prerequisite (every host that wants hardware decode needs it),
its encode output applies to AMD/Intel. Its README is repositioned to say this; it is no
longer "the AMD/Intel project". (A hard repository rename is optional and deferred — the
prod forge pins `redroid-hwenc-artifacts-*` paths; a rename must not break them.)

### 2. `redroid-nvidia` ships only NVIDIA-native pieces, and *imports* decode at release

`redroid-nvidia` = NVENC encode + `gl-nvidia` (and the deprecated `venus3d`). It does **not** re-implement or
fork decode. To stop shipping an incomplete bundle to NVIDIA users, its **release imports
the decode artifact from `redroid-hwenc`** (the single source) and ships it alongside its
own pieces, labelled for decode. This is an automated pull at release time from the one
source of truth — not a manual copy, not a second build. The dependency is documented.

### 3. The forge exposes decode as one module with a vendor-adaptive label

There is one decode module. The forge already knows the host GPU vendor
(`hwAccel.detectGpuVendor`, surfaced per module in `routes/modules.js withStatus`). The
module's display name is chosen by that vendor:

- NVIDIA host → **"nvdec — Hardware video decode (NVDEC, NVIDIA)"**
- AMD/Intel host → **"hwdec — Hardware video decode (VA-API)"**

One module underneath; the user sees the intuitive pair **nvenc + nvdec** on NVIDIA and
**hwenc + hwdec** on AMD/Intel. Encode stays two modules (`hwenc` VA-API, `nvenc` NVENC),
because encode is genuinely two implementations.

### 4. Neutral artifact env var, with back-compat alias

`REDROID_HWENC_ARTIFACTS_DIR` is renamed to `REDROID_CODEC2_ARTIFACTS_DIR` (it feeds both
`hwenc` and `hwdec` — it was never encode-only). The old name stays as a fallback so
existing deployments (prod) keep working. Error and Doctor copy stop implying that the
"VA-API daemon is AMD/Intel-only" limitation (which is about **encode**) says anything
about decode.

## Why not the alternatives

- **"redroid-nvidia copies hwdec by hand"**: couples the repos and duplicates the artifact
  with manual sync debt. Decision 2 keeps the automated-import idea but ties it to the one
  source and to release, not hand-copying.
- **"tear everything down into hwdec/hwenc/host-3d repos"**: see the two breakages above
  (shared Codec2 build; NVENC has no home under "hwenc").
- **"a separate `nvdec` module that duplicates `hwdec`"**: decode is one mechanism across
  vendors; a duplicate module implies a difference that does not exist. Decision 3 gives the
  same clarity with a label, not a fork.

## Rollout

- Forge (this repo, 1.7.x line): decisions 3 and 4. Shipped in the `1.7.x` releases.
- `redroid-hwenc`: decision 1 (README reposition).
- `redroid-nvidia`: decision 2 (release import + docs).
