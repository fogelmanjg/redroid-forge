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

### A. Build de código abierto — los compilás vos (`esTerceroNoLibre: false`)

Builds propios derivados de AOSP (Apache-2.0 + nuestros parches). Por ahora los compilás vos desde
el repo fuente y le indicás a redroid-forge dónde quedaron.

| Módulo | De dónde sale | Cómo proveerlo |
|---|---|---|
| `hwenc` / `hwdec` | [`redroid-hwenc`](https://github.com/fogelmanjg/redroid-hwenc) — libs Codec2 VA-API del guest. Ver [`backend/src/modules/hwenc/README.md`](../backend/src/modules/hwenc/README.md). | Env `REDROID_HWENC_ARTIFACTS_DIR` (sin default). Los dos módulos comparten esta misma carpeta. |
| `venus3d` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) — driver guest Mesa/minigbm parcheado. Ver [`backend/src/modules/venus3d/README.md`](../backend/src/modules/venus3d/README.md). | Env `REDROID_VENUS3D_ARTIFACTS_DIR` (sin default). |
| `nvenc` | [`redroid-nvidia`](https://github.com/fogelmanjg/redroid-nvidia) — servicio Codec2 NVENC. Ver [`backend/src/modules/nvenc/README.md`](../backend/src/modules/nvenc/README.md). | Env `REDROID_NVENC_ARTIFACTS_DIR` (sin default). |
| `wifi-interno` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) — overlay del HAL, buildeado desde un árbol AOSP con `Wifi.patch` + `Connectivity.patch` + `frameworks-base.patch`. | Path default `backend/data/hwsim-wifi-overlay/`. |
| `wifi-interno-virtwifi` | [`redroid-wifi-patches`](https://github.com/fogelmanjg/redroid-wifi-patches) — overlay basado en `virt_wifi`. | Path default `backend/data/virtwifi-overlay/`. |

**End-state (planeado):** un build futuro de redroid-forge va a bajar *releases pre-compilados y
pineados* de estos artifacts dentro de la imagen de forma automática — el mismo patrón de pin en
build-time que ya usa para el daemon VA-API (`REDROID_HWENC_VERSION`/`REDROID_HWENC_COMMIT`). Eso
depende de que los repos fuente publiquen releases versionados de los artifacts primero; hasta
entonces, compilá-los-vos como arriba.

### B. Propietarios — traé los tuyos (`esTerceroNoLibre: true`)

**No** los podemos redistribuir. Descargalos o extraelos vos.

| Módulo | Qué | Cómo proveerlo |
|---|---|---|
| `gapps` | Google Apps / Play Store | Una distribución de GApps que coincida con la versión de Android de la imagen y `x86_64`. Path default `backend/data/gapps/`. La licencia de Google nos prohíbe empaquetarlos. |
| `arm-translation` | Librerías de traducción arm64→x86 (`ndk_translation` / houdini) | Extraé de una imagen/SDK oficial — ver [`backend/scripts/sdk-extract.js`](../backend/scripts/sdk-extract.js). Path default `backend/data/arm-translation/`. |

## Cómo proveerlos

Dos formas, según si el módulo tiene path default:

- **Path default bajo `backend/data/`** (`wifi-interno`, `wifi-interno-virtwifi`, `gapps`,
  `arm-translation`): dejá los archivos en el path de la tabla. `backend/data` ya está
  bind-montado en el forge, así que toma efecto **en vivo — sin reinicio**.
- **Env var, sin default** (`hwenc`/`hwdec`, `venus3d`, `nvenc`): seteá la variable en tu `.env`
  a un path del host. El compose se la pasa al forge **y** bind-monta ese path de solo lectura.
  **Recreá el forge** (`docker compose … up -d`) para que la nueva env y el mount tomen efecto.

El Doctor y el diálogo de Nueva instancia te dicen, por imagen y módulo, cuáles están presentes y
cuáles faltan antes de crear la instancia.
