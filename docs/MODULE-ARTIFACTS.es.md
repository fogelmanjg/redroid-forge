# Artifacts de módulos (archivos que necesitan algunos módulos opcionales)

Algunos módulos **opcionales** inyectan archivos en la instancia que **no están en este repositorio
y no los produce el `docker build`**: son binarios Android/bionic que necesitan el toolchain
completo de AOSP para compilarse, o blobs propietarios de terceros que no tenemos permiso de
redistribuir. Un clon limpio no los tiene.

Un módulo que necesita uno de estos se niega a actuar sobre la instancia y lo avisa, apuntando acá.
**Ninguno hace falta para crear ni bootear una instancia** — para un primer arranque, dejá estos
módulos sin tildar en el diálogo de Nueva instancia y la instancia bootea con la imagen tal cual.
Agregalos cuando tengas los archivos.

> El **daemon** de encode VA-API (el proceso del lado host) es otra cosa: *sí* se buildea dentro de
> la imagen en cada `docker build`, desde un tag pineado de
> [`redroid-hwenc`](https://github.com/fogelmanjg/redroid-hwenc). Esta página es sobre los artifacts
> del **lado guest** que se copian al `/vendor` (o `/system`) de cada instancia — esos no se pueden
> compilar en un `docker build` (necesitan el toolchain de AOSP), por eso se proveen aparte.

## Los dos tipos

El campo `esTerceroNoLibre` del manifest de cada módulo dice de qué tipo es.

### A. Build de código abierto — auto-descarga al aceptar el contrato (`esTerceroNoLibre: false`)

Builds propios derivados de AOSP (Apache-2.0 + nuestros parches). redroid-forge **los descarga solo**
(verificando checksum contra un release pineado) **la primera vez que aceptás el contrato del
módulo** al crear una instancia — se cachean bajo `backend/data/`. No se baja nada de un módulo que
no activaste. También podés compilarlos vos y apuntar la env del módulo a tu build: si la env está
seteada, esa carpeta se usa tal cual y nunca se auto-descarga ni se pisa (el compose la bind-monta de
solo lectura).

| Módulo | Fuente (release pineado) | Override por env |
|---|---|---|
| `hwenc` / `hwdec` | [`redroid-hwenc`](https://github.com/fogelmanjg/redroid-hwenc) `v0.4.0` — libs Codec2 VA-API del guest. Ver [`backend/src/modules/hwenc/README.md`](../backend/src/modules/hwenc/README.md). | `REDROID_HWENC_ARTIFACTS_DIR` (los dos módulos la comparten) |
| `venus3d` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) `v1.0.0` — driver guest Mesa/minigbm parcheado (Android 15; Android 11 es compilá-lo-vos). Ver [`backend/src/modules/venus3d/README.md`](../backend/src/modules/venus3d/README.md). | `REDROID_VENUS3D_ARTIFACTS_DIR` |
| `nvenc` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) `v1.1.0` — servicio Codec2 NVENC. Ver [`backend/src/modules/nvenc/README.md`](../backend/src/modules/nvenc/README.md). | `REDROID_NVENC_ARTIFACTS_DIR` |
| `wifi-interno` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) `v0.1.0` (overlay hwsim, estable) — buildeado desde un árbol AOSP con `Wifi.patch` + `Connectivity.patch` + `frameworks-base.patch`. | `REDROID_FORGE_HWSIM_OVERLAY_DIR` |
| `wifi-interno-virtwifi` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) `v0.1.0` (overlay virtwifi, **experimental**) — basado en `virt_wifi`. | `REDROID_FORGE_VIRTWIFI_OVERLAY_DIR` |

La descarga se gatilla con el contrato **a propósito**: hornearlos en la imagen en `docker build`
sería empaquetarlos sin consentimiento. (El *daemon* de encode VA-API es distinto — es infra del
host, no un módulo con contrato, así que ese *sí* se buildea en la imagen desde un tag pineado de
`redroid-hwenc`.)

### B. Propietarios — traé los tuyos (`esTerceroNoLibre: true`)

**No** los podemos redistribuir. Descargalos o extraelos vos.

| Módulo | Qué | Cómo proveerlo |
|---|---|---|
| `gapps` | Google Apps / Play Store | Una distribución de GApps que coincida con la versión de Android de la imagen y `x86_64`. Path default `backend/data/gapps/`. La licencia de Google nos prohíbe empaquetarlos. |
| `arm-translation` | Librerías de traducción arm64→x86 (`ndk_translation` / houdini) | Extraé de una imagen/SDK oficial — ver [`backend/scripts/sdk-extract.js`](../backend/scripts/sdk-extract.js). Path default `backend/data/arm-translation/`. |

## Cómo proveerlos

- **Auto-descarga al aceptar** (módulos de la sección A): pasa solo cuando aceptás el contrato del
  módulo al crear una instancia — no tenés que hacer nada. Se verifica por checksum, se cachea bajo
  `backend/data/` y se reusa entre instancias.
- **Tu propio build** (módulos de la sección A): seteá la env del módulo en tu `.env` a un path del
  host y **recreá el forge** (`docker compose … up -d`) para que la nueva env y el bind-mount de solo
  lectura tomen efecto. Esa carpeta se usa tal cual.
- **Traé los tuyos** (sección B — `gapps`, `arm-translation`, nunca se auto-descargan): dejá los
  archivos en el path default bajo `backend/data/`. Ya está bind-montado, así que toma efecto **en
  vivo — sin reinicio**.

El Doctor y el diálogo de Nueva instancia te dicen, por imagen y módulo, cuáles están presentes y
cuáles faltan antes de crear la instancia.
