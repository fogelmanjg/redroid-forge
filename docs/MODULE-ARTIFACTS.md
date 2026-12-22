# Module artifacts (files some optional modules need)

Some **optional** modules inject files into an instance that are **not in this repository and
are not produced by `docker build`**: they are Android/bionic binaries that need the full AOSP
toolchain to build, or proprietary third-party blobs we are not allowed to redistribute. A fresh
clone does not have them.

A module that needs one of these refuses to act on an instance and says so, pointing here.
**None of them is required to create or boot an instance** — for a first run, leave these modules
unchecked in the New instance dialog and the instance boots on the stock image. Add them once you
have the files.

> The VA-API encode **daemon** (the host-side process) is a different thing: it *is* built into the
> image on every `docker build`, from a pinned [`redroid-hwenc`](https://github.com/fogelmanjg/redroid-hwenc)
> tag. What this page is about is the **guest-side** artifacts that get copied into each instance's
> `/vendor` (or `/system`) — those cannot be compiled in a `docker build` (they need the AOSP
> toolchain), which is why they are provided separately.

## The two kinds

Each module manifest's `esTerceroNoLibre` field says which kind it is.

### A. Built from open source — auto-downloaded on consent (`esTerceroNoLibre: false`)

Our own AOSP-derived builds (Apache-2.0 + our patches). redroid-forge **downloads these
automatically** (checksum-verified against a pinned release) **the first time you accept the
module's contract** when creating an instance — cached under `backend/data/`. Nothing is downloaded
for a module you did not opt into. You can also build them yourself and point the module's env var at
your build: when the env var is set, that directory is used as-is and never auto-downloaded or
overwritten (the compose file bind-mounts it read-only).

| Module | Source (pinned release) | env override |
|---|---|---|
| `hwenc` / `hwdec` | [`redroid-hwenc`](https://github.com/fogelmanjg/redroid-hwenc) `v0.4.0` — Codec2 VA-API guest libs. See [`backend/src/modules/hwenc/README.md`](../backend/src/modules/hwenc/README.md). | `REDROID_HWENC_ARTIFACTS_DIR` (both modules share it) |
| `venus3d` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) `v1.0.0` — patched Mesa/minigbm guest driver (Android 15; Android 11 is build-your-own). See [`backend/src/modules/venus3d/README.md`](../backend/src/modules/venus3d/README.md). | `REDROID_VENUS3D_ARTIFACTS_DIR` |
| `nvenc` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) `v1.1.0` — NVENC Codec2 service. See [`backend/src/modules/nvenc/README.md`](../backend/src/modules/nvenc/README.md). | `REDROID_NVENC_ARTIFACTS_DIR` |
| `wifi-interno` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) `v0.1.0` (hwsim overlay, stable) — built from an AOSP tree with `Wifi.patch` + `Connectivity.patch` + `frameworks-base.patch`. | `REDROID_FORGE_HWSIM_OVERLAY_DIR` |
| `wifi-interno-virtwifi` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) `v0.1.0` (virtwifi overlay, **experimental**) — `virt_wifi`-backed. | `REDROID_FORGE_VIRTWIFI_OVERLAY_DIR` |

The download is gated on the contract **on purpose**: baking these into the image at `docker build`
would bundle them without consent. (The VA-API encode *daemon* is different — it is host infra, not a
module with a contract, so it *is* built into the image from a pinned `redroid-hwenc` tag.)

### B. Proprietary — bring your own (`esTerceroNoLibre: true`)

We **cannot** redistribute these. Download or extract them yourself.

| Module | What | How to provide |
|---|---|---|
| `gapps` | Google Apps / Play Store | A GApps distribution matching the image's Android version and `x86_64`. Default path `backend/data/gapps/`. Google's license forbids us bundling them. |
| `arm-translation` | arm64→x86 translation libraries (`ndk_translation` / houdini) | Extract from an official image/SDK — see [`backend/scripts/sdk-extract.js`](../backend/scripts/sdk-extract.js). Default path `backend/data/arm-translation/`. |

## How to provide them

- **Auto-download on consent** (section A modules): happens by itself when you accept the module's
  contract while creating an instance — you do not have to do anything. It is checksum-verified,
  cached under `backend/data/`, and reused across instances.
- **Your own build** (section A modules): set the module's env var in your `.env` to a host path,
  then **recreate the forge** (`docker compose … up -d`) so the new env and read-only bind mount take
  effect. That directory is then used as-is and never auto-downloaded or overwritten.
- **Bring your own** (section B — `gapps`, `arm-translation`, never auto-downloaded): drop the files
  at the default path under `backend/data/`. It is already bind-mounted into the forge, so it takes
  effect **live — no restart**.

The Doctor and the New instance dialog tell you, per image and module, which of these are present
and which are missing before you create an instance.
