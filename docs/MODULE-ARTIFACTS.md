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

### A. Built from open source — you build them (`esTerceroNoLibre: false`)

Our own AOSP-derived builds (Apache-2.0 + our patches). For now you build them yourself from the
source repo and point redroid-forge at the result.

| Module | Where it comes from | How to provide |
|---|---|---|
| `hwenc` / `hwdec` | [`redroid-hwenc`](https://github.com/fogelmanjg/redroid-hwenc) — Codec2 VA-API guest libs. See [`backend/src/modules/hwenc/README.md`](../backend/src/modules/hwenc/README.md). | Env `REDROID_HWENC_ARTIFACTS_DIR` (no default). Both modules share this one dir. |
| `venus3d` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) — patched Mesa/minigbm guest driver. See [`backend/src/modules/venus3d/README.md`](../backend/src/modules/venus3d/README.md). | Env `REDROID_VENUS3D_ARTIFACTS_DIR` (no default). |
| `nvenc` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) — NVENC Codec2 service. See [`backend/src/modules/nvenc/README.md`](../backend/src/modules/nvenc/README.md). | Env `REDROID_NVENC_ARTIFACTS_DIR` (no default). |
| `wifi-interno` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) — HAL overlay built from an AOSP tree with `Wifi.patch` + `Connectivity.patch` + `frameworks-base.patch`. | Default path `backend/data/hwsim-wifi-overlay/`. |
| `wifi-interno-virtwifi` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) — `virt_wifi`-backed overlay. | Default path `backend/data/virtwifi-overlay/`. |

**End-state (planned):** a future redroid-forge build will fetch *pinned pre-built releases* of
these artifacts into the image automatically — the same build-time-pin pattern it already uses for
the VA-API daemon (`REDROID_HWENC_VERSION`/`REDROID_HWENC_COMMIT`). That depends on the source repos
publishing versioned artifact releases first; until then, build-your-own as above.

### B. Proprietary — bring your own (`esTerceroNoLibre: true`)

We **cannot** redistribute these. Download or extract them yourself.

| Module | What | How to provide |
|---|---|---|
| `gapps` | Google Apps / Play Store | A GApps distribution matching the image's Android version and `x86_64`. Default path `backend/data/gapps/`. Google's license forbids us bundling them. |
| `arm-translation` | arm64→x86 translation libraries (`ndk_translation` / houdini) | Extract from an official image/SDK — see [`backend/scripts/sdk-extract.js`](../backend/scripts/sdk-extract.js). Default path `backend/data/arm-translation/`. |

## How to provide them

Two ways, depending on whether the module has a default path:

- **Default path under `backend/data/`** (`wifi-interno`, `wifi-interno-virtwifi`, `gapps`,
  `arm-translation`): drop the files at the path shown in the table. `backend/data` is already
  bind-mounted into the forge, so it takes effect **live — no restart**.
- **Env var, no default** (`hwenc`/`hwdec`, `venus3d`, `nvenc`): set the variable in your `.env` to
  a host path. The compose file passes it to the forge **and** bind-mounts that path read-only.
  **Recreate the forge** (`docker compose … up -d`) so the new env and mount take effect.

The Doctor and the New instance dialog tell you, per image and module, which of these are present
and which are missing before you create an instance.
