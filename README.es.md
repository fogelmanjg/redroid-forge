# redroid-forge

[![version](https://img.shields.io/github/v/release/fogelmanjg/redroid-forge?label=version)](https://github.com/fogelmanjg/redroid-forge/releases)
[![support](https://img.shields.io/badge/support-Android_15_(official)-brightgreen)](docs/KNOWN-COMBINATIONS.es.md)

**Idiomas:** [English](README.md) | Español

> El idioma oficial de este proyecto es el **inglés**. Este archivo se ofrece por comodidad y
> puede no estar perfectamente actualizado o traducido — ante cualquier duda, [README.md](README.md)
> (inglés) es la fuente de verdad.

App standalone (frontend + backend en un solo contenedor) para manejar instancias
[redroid](https://github.com/remote-android/redroid-doc) en cualquier PC que solo tenga Docker,
sin depender de ninguna otra infraestructura.

> **¿Recién llegás?** redroid-forge tiene muchas capas — aceleración por hardware, acceso remoto,
> OIDC, scrcpy, sandbox sin privilegios. Una instancia básica funcionando es rápido; dominar todas
> las capas es una maratón, no un sprint. Levantalas de a una, en orden, con
> [`docs/getting-started-milestones.es.md`](docs/getting-started-milestones.es.md) — así siempre
> sabés a qué capa echarle la culpa cuando algo falla.

> Reemplaza a `redroid-manager` y a las partes de redroid de `jg-dashboard` y `plenum-redroid`, ya retiradas.
> Sus módulos de hardware vienen de dos proyectos hermanos, los dos activos:
> [redroid-hwenc](https://github.com/fogelmanjg/redroid-hwenc) (video en AMD e Intel, decode en todas las marcas) y
> [redroid-nvidia](https://github.com/fogelmanjg/redroid-nvidia) (3D y video en NVIDIA). Para el panorama completo:
> - [`docs/REQUIREMENTS.es.md`](docs/REQUIREMENTS.es.md): qué hace y por qué.
> - [`docs/ARCHITECTURE.es.md`](docs/ARCHITECTURE.es.md): cómo encajan las piezas (imagen base,
>   módulos, y en qué momento del ciclo de vida de una instancia actúa cada uno).
> - [`docs/MODULE-AUTHORING.es.md`](docs/MODULE-AUTHORING.es.md): cómo escribir un módulo (nativo,
>   propio o de usuario, el schema del manifiesto, el contrato de las 7 etapas).
> - [`docs/MODULE-ARTIFACTS.es.md`](docs/MODULE-ARTIFACTS.es.md): los archivos buildeados con AOSP que
>   necesitan algunos módulos opcionales (hwenc, wifi, venus3d, nvenc, GApps, traducción ARM) y cómo proveerlos.
> - [`docs/ROADMAP.md`](docs/ROADMAP.md): cómo se llegó hasta acá, fase por fase (solo en inglés).
> - [`CHANGELOG.md`](CHANGELOG.md): qué cambió en cada release, y la política de versionado (solo en
>   inglés).
> - [`docs/UPSTREAM.md`](docs/UPSTREAM.md): los arreglos ofrecidos al propio redroid (solo en inglés).
>
> Lo que sigue está en los issues marcados [After 1.0](https://github.com/fogelmanjg/redroid-forge/milestone/1).
> Cómo proponer un cambio está en [`CONTRIBUTING.md`](CONTRIBUTING.md) (solo en inglés).

## Qué versión instalar

redroid-forge tiene dos caminos. **Hoy, instalá la 1.7.0-rc.5.** Cuando la 2.0.0 esté lista, se va a recomendar esa.

| | **1.7: privilegiada** | **2.0: walled (aislada)** |
|---|---|---|
| **Estado** | ✅ Candidata a versión final, en prueba. Se espera que la rc.5 sea la 1.7.0 | 🚧 En desarrollo (beta) |
| **Instalación** | Fácil: Docker y un comando | Más compleja: hay más para preparar en el host |
| **Seguridad** | La forge y sus instancias corren privilegiadas: quien tome control de una puede llegar a root en tu máquina | Pensada para que una instancia no pueda llegar a root en tu máquina |
| **3D y video en NVIDIA** | ✅ 3D, encode y decode | Todavía no: va a llegar desde la 1.7 |
| **Sirve para** | Tu propia máquina, con apps en las que confiás | Todo lo demás, cuando esté lista |

```bash
git clone https://github.com/fogelmanjg/redroid-forge.git
cd redroid-forge
git checkout v1.7.0-rc.5
cp .env.example .env   # revisá que PORT esté libre en esta máquina
docker compose up -d --build
```

Después abrí `http://localhost:8080`. Para WiFi falso, video por hardware o NVIDIA, corré antes `scripts/setup-modules.sh`:
lo explica [el README de la 1.7](https://github.com/fogelmanjg/redroid-forge/blob/v1.7.0-rc.5/README.md#optional-modules-fake-wifi-hardware-video-and-3d) (en inglés).

Una forge no maneja los dos tipos de instancia, y no hay actualización directa entre la 1.7 y la 2.0, ni desde la 1.6 o
anteriores. [La guía de migración](https://github.com/fogelmanjg/redroid-forge/blob/v1.7.0-rc.5/docs/MIGRATING.es.md) dice qué es compatible y cómo mover tus instancias con un backup.

## Capturas de pantalla

![Un recorrido de 30 segundos: la vista Completo, las vistas previas en vivo, el visor expandido con SuperTuxKart corriendo en la GPU del host y el diálogo de nueva instancia](docs/screenshots/demo.gif)

*El recorrido de arriba usa tres juegos libres de F-Droid: Mindustry, Shattered Pixel Dungeon y SuperTuxKart.*

▶ **Video (1:21):** [las mismas instancias en un monitor, una notebook, una tablet y un teléfono a la vez](https://youtu.be/KOlhYerwk9w).

<img src="docs/screenshots/complete-view.png" width="270" alt="Pestaña Instancias, vista Completo"> <img src="docs/screenshots/viewers.png" width="270" alt="Pestaña Instancias, vista Visores"> <img src="docs/screenshots/new-instance.png" width="270" alt="Diálogo de nueva instancia">

Más en [`docs/SCREENSHOTS.es.md`](docs/SCREENSHOTS.es.md): las tres vistas de Instancias, los
paneles de cada instancia (Configurar, Recursos, port-knocking), los módulos, todo lo de
Configuración, y qué ve cada rol (admin, operador, viewer).

## Features

Qué hace hoy, y qué sigue pendiente. "Oficial" vs. "comunidad" abajo es la distinción de tier de
soporte propia del proyecto (ver [`docs/KNOWN-COMBINATIONS.es.md`](docs/KNOWN-COMBINATIONS.es.md)):
oficial significa validado con evidencia en hardware real, no una garantía.

| | Estado | |
|---|---|---|
| **Ciclo de vida de instancias** | ✅ | Crear/arrancar/parar/reiniciar/borrar desde una UI web. Resize de CPU/RAM en vivo (sin restart), y Android mismo ve la nueva cantidad de CPU y el nuevo límite de RAM. Cambios de resolución/DPI/FPS/modo GPU recrean el contenedor pero conservan sus datos. |
| **Recuperación de crashes de Android** | ✅ | Cuando Android se reinicia solo dentro de una instancia (un crash de `system_server`, por ejemplo por un anuncio en video), el forge guarda sus logs y reinicia la instancia completa, así vuelven el WiFi y todo lo que se configura al arrancar. Como mucho 3 veces por hora. |
| **Arreglos de bugs conocidos de redroid** | ✅ | Aplicados a la copia de la imagen de cada instancia, nunca a la imagen en sí: el crash de gralloc con formatos de 10 bits, el video (YV12) que tiraba Android en AMD, y Android viendo las CPU, la RAM y la presión de memoria del host en vez de las del contenedor. Cada uno se ofrece de vuelta a redroid, ver [`docs/UPSTREAM.md`](docs/UPSTREAM.md) (solo en inglés). |
| **Encode de video por hardware** | ✅ AMD · Intel | VA-API, validado en hardware real Polaris/Vega/Iris Xe. "Cada instancia usa en hardware todo lo que ofrece la GPU del host" — nada escondido detrás de un tier fijo de capacidad. |
| **Decode de video por hardware** | ✅ AMD · Intel | H.264/HEVC/VP9/VP8 según lo que realmente soporte la GPU del host (Doctor muestra cuáles). **No recomendado en AMD Polaris al mismo tiempo que hwenc** — inestabilidad de driver conocida cuando corren los dos juntos (ver `docs/ROADMAP.md` Fase 2); encode solo no se ve afectado. |
| | ✅ NVIDIA en la 1.7 · 🚧 en la 2.0 | En la 1.7: 3D (`gl-nvidia`), encode (NVENC) y decode (NVDEC), todo en la misma instancia, probado en una GTX 1050 Ti y una RTX 4060. Esta rama todavía tiene el módulo 3D anterior (`venus3d`), que no es confiable en la RTX 4060. |
| **Base de combinaciones conocidas** | ✅ | Base firmada, versionada, anti-rollback de qué combinaciones imagen+módulo están realmente validadas. Se chequea sola, se muestra por instancia, nunca bloquea — una combinación no validada igual corre, solo queda marcada "comunidad". |
| **Módulos opcionales, con consentimiento** | ✅ | Google Apps/Play Store, traducción ARM (apps arm64 en x86), Aurora Store, WiFi falso, device profile spoofing, modo GPU — cada uno detrás de un diálogo de contrato explícito la primera vez que se usa, nunca habilitado en silencio. |
| | 📝 planeado | Magisk (el manifest existe, falta la integración real). |
| **Watchdogs definidos por el usuario** | ✅ piloto | Scripts periódicos por instancia (pause/resume/status desde la UI, sin cron para editar a mano) — CIFI (la lógica de reconexión de un juego puntual) ya portado y corriendo como primer caso; el mecanismo es genérico para sumar más. |
| **Backup y restore** | ✅ | Backup/restore de toda la instancia (tar.gz vía un contenedor descartable) en segundo plano con progreso, opcionalmente deteniendo la instancia para una copia consistente, retención por instancia, reset opcional del Android ID, un aviso (nunca un bloqueo) al restaurar sobre una instancia con módulos/versión de GApps distinta. |
| **Control de acceso** | ✅ | Tres roles (admin/operator/viewer) con ownership por instancia. Pluggable: `none` (default, sin fricción), `local` (cuentas propias), `oidc` (cualquier cantidad de identity providers a la vez — Keycloak, Google, otra federación, ... — roles asignados acá, nunca leídos del proveedor), `both` (local y OIDC en la misma pantalla de login). Una cuenta local también puede entrarse por una identidad OIDC vinculada (opt-in, probado logueándose de ambos lados a la vez — nunca por matchear un email declarado). Un asistente crea el primer admin en caliente desde modo `none`, y un guard de auto-bloqueo evita que `local`/`both` se conviertan en una puerta cerrada para siempre. Un usuario que no es admin vincula su propio login SSO desde **Configuración → Mi cuenta**. Cambiar de modo y agregar/editar/borrar proveedores OIDC se puede hacer en caliente desde **Configuración → Identidades** — sin editar `.env` — aunque sigue haciendo falta reiniciar para que tome efecto, misma regla que cualquier otra configuración de esta app. |
| **Control de exposición de red** | ✅ | La app y cada instancia bindean a `127.0.0.1` solamente, por defecto — redroid en sí no tiene ningún control de acceso propio. Se puede optar por cualquier interfaz específica (o todas) por instancia y para la app en sí, desde la UI; las interfaces internas de Docker/contenedores (`docker0`, `br-*`, `veth*`, ...) quedan filtradas de ese selector por defecto, con override de admin. |
| **Doctor** | ✅ | Diagnóstico del host con el comando exacto para arreglar lo que falta — solo diagnostica, nunca ejecuta nada solo. Un admin ve todos los chequeos; cualquier otro usuario ve solo los de sus propias instancias, más un aviso de "consultá a tu administrador" cuando falla un chequeo del host. |
| **Visualización de pantalla** | ✅ | Visor web embebido, en la propia pestaña Instancias — cliente propio del protocolo scrcpy-server, sin visor de terceros embebido. Una vista previa chica y persistente por instancia, y una vista expandida opcional a pantalla completa con video (H.264)/audio (Opus)/input reales. Además: un botón 📲 que abre una instancia en el scrcpy real de escritorio a través de un pequeño lanzador local (Linux, ver [`docs/HOWTO.es.md`](docs/HOWTO.es.md)), scripts de conexión scrcpy (`connect.sh`/`connect.ps1`), y un puerto para ver desde un dispositivo Android mismo. |
| **Port knocking** | ✅ | Gate SPA (`fwknop`) por instancia y por interfaz para el puerto ADB/scrcpy, encima de los controles de red de arriba -- se abre desde la UI por una sesión ya autenticada, nunca por el dispositivo que se conecta. |

## Casos de uso

**Jugar un juego Android en Linux, con aceleración real de GPU.** Crear una instancia con
`gpuMode: host` y GApps habilitado, instalar el juego desde Play Store, conectarse con scrcpy
(ver ["Ver la pantalla desde otra PC"](#ver-la-pantalla-desde-otra-pc-scrcpy--ej-una-tv-con-una-notebook-vieja)
más abajo) y jugar — la misma GPU del host que correría un emulador Android nativo maneja el
render real, no un fallback por software.

**Revivir una tablet o celular viejo como cliente liviano.** El dispositivo en sí casi no hace
nada: solo necesita una app con scrcpy (ver [ScrcpyForAndroid](https://github.com/Miuzarte/ScrcpyForAndroid)
más abajo) y un camino de red hasta el puerto ADB de la instancia. La instancia — y todo lo que
necesita para andar bien — vive en la PC que realmente tenga el CPU/GPU para eso, así que
hardware demasiado débil para correr Android moderno él mismo sigue siendo de sobra para solo
mostrarlo.

**Conectar a una TV, con una notebook vieja como "consola".** Misma idea, pensada para el living:
la notebook solo corre un cliente scrcpy (mucho más liviano que correr Android localmente), la
instancia real corre en un servidor con recursos de verdad, y la TV solo muestra lo que esa
notebook manda por HDMI. Ver los scripts de conexión más abajo para que esto sea un lanzamiento de
un solo comando en vez de tipear el par `adb connect`/`scrcpy` a mano cada vez.

**Montar una granja para testeo o automatización.** Todo acá pasa por una API HTTP plana
(`GET`/`POST /api/instances`, …) — levantar y tirar abajo instancias desde un script, correr el
mismo APK en varias versiones de Android, o manejar una instancia sin humano de por medio (nadie
abriendo nunca una ventana de scrcpy) para un job de CI o un bot. El mecanismo de **watchdog
definido por el usuario** (CIFI hoy) está pensado justo para esto: un chequeo/acción periódico por
instancia sin cron para editar a mano por host, y el mismo mecanismo de **backup/restore** que
protege los datos de guardado de una instancia personal también sirve para sacarle una foto a un
entorno de test conocido-bueno y restaurarlo entre corridas.

## ⚠️ Imágenes con GApps: registrar el Android ID dentro de las 48hs

Las imágenes con Google Apps (`hasGapps: true` en el catálogo) reciben un Android ID (GSF) de
Google apenas bootean. **Si ese ID no se registra a mano en
[google.com/android/uncertified](https://www.google.com/android/uncertified) dentro de las 48hs
del primer boot, Google bloquea el acceso a GApps en esa instancia** — es un dispositivo no
certificado (redroid), y ese registro es la forma de evitar el bloqueo. No es algo que
el código pueda hacer solo, es un paso humano.

La app ayuda a que no se pase por alto:
- La pestaña **Instancias** muestra el Android ID de cada instancia con GApps, y mientras está
  pendiente, una línea de aviso resaltada con un link directo para registrarlo y un botón "Ya lo registré".
- **Configuración → Doctor** lista como pendiente (⚠️, y ❌ si ya venció el plazo) cualquier instancia con
  GApps sin registrar.

## Módulos de terceros / no libres: contrato antes de activarlos

Todo lo que no es 100% software libre (GApps, Magisk) o depende de una elección del host
(WiFi falso, device profile, modo GPU) se declara con un **manifest** versionado (un
`manifest.json` por módulo bajo `backend/src/modules/`) en vez de tener su propia lógica de
habilitación. El backend nunca crea ni arranca una instancia que requiera un módulo sin una
aceptación vigente de su manifest — si falta, responde `428` con el contrato pendiente, el
frontend lo muestra (mismo diálogo genérico para todos, `frontend/contracts.js`), y solo tras
aceptarlo se reintenta. Ver **Módulos** en la UI y la sección 5 de
[`docs/REQUIREMENTS.es.md`](docs/REQUIREMENTS.es.md) para el detalle completo (incluye
`compatibleCon`: un módulo no se ofrece si la imagen elegida no lo soporta).

## Requisitos del host

- Docker instalado y el daemon corriendo.
- Kernel con soporte de `binder`, provisto de una de dos formas según el kernel del host:
  - **binderfs** (estándar en kernels de Ubuntu recientes): montable en `/dev/binderfs`. Nada más que hacer.
  - **binder legacy** (ej. Debian, que no compila `CONFIG_ANDROID_BINDERFS`): el módulo `binder_linux`
    crea nodos estáticos `/dev/binder*` según su opción `devices=`. Requiere **preparación del host por
    única vez**: suficientes slots para las instancias que quieras correr a la vez, y los nodos accesibles
    para todos (`0666`) para que el servicemanager no-root de adentro del contenedor pueda abrirlos. Corré
    `node backend/scripts/binder-devices.js <N>` — imprime la línea exacta de `modprobe.d`, el oneshot de
    `chmod 0666` y lo demás. El módulo no se puede recargar, así que aplicarlo exige un **reboot**. El check
    "binder device nodes" del Doctor muestra cuántos slots hay disponibles y marca los nodos solo-root.
- Si vas a usar imágenes con WiFi falso (`needsHwsimWifi`): módulo `mac80211_hwsim` cargable.
- Si querés aceleración de GPU (`gpuMode=host`): drivers de GPU instalados en el host.
- Algunos módulos opcionales necesitan archivos extra que no vienen con el repo (video por hardware,
  overlays de WiFi falso, GApps, traducción ARM) — ver [`docs/MODULE-ARTIFACTS.es.md`](docs/MODULE-ARTIFACTS.es.md).
  Ninguno hace falta para bootear una instancia común.

Más allá de la preparación de binder de arriba (solo hosts legacy), el modo **fácil / privilegiado** no
necesita nada más en el host: el contenedor de `redroid-forge` corre `--privileged --pid=host --network=host`
y hace todo desde ahí. El modo **endurecido** necesita además el helper privilegiado (y Node en el host para
él) — ver [Seguridad](#seguridad-leé-esto-antes-de-instalar) abajo y
[`docs/SECURITY-MODEL.es.md`](docs/SECURITY-MODEL.es.md).

## Seguridad: leé esto antes de instalar

redroid-forge corre en uno de dos modos (ver [Levantar la app](#levantar-la-app) más abajo):

- **Fácil / privilegiado — el arranque rápido.** El forge tiene el socket crudo de Docker y corre
  privilegiado, así que es **equivalente a root sobre el host**, y lo mismo cada instancia de
  Android. No necesita nada extra en el host, y es **inseguro por diseño**: está bien para una
  máquina local, de un solo usuario, de confianza, donde estás aprendiendo; no para otra cosa (ver
  *Cuándo el modo fácil es seguro* más abajo).
- **Endurecido — el compose por defecto.** El forge **no** es privilegiado y **no** recibe el socket
  crudo; habla con Docker a través de un proxy filtrante que sirve un pequeño ayudante privilegiado
  ([`helper/README.md`](helper/README.md)), y las instancias pueden correr sin privilegios. Acá es
  donde querés terminar.

De cualquier modo:

- **un admin de redroid-forge puede convertirse en root de la máquina** (del todo en el modo fácil,
  mucho más acotado en el endurecido), así que dale admin solo a quien le darías root;
- **ADB en redroid no tiene autenticación**, así que quien llegue al puerto ADB de una instancia
  también;
- por eso, **por defecto, la interfaz web y todos los puertos ADB escuchan solo en `127.0.0.1`**,
  el login está apagado hasta que lo activás, y exponer cualquier cosa a tu LAN, VPN o Internet es
  una decisión explícita, interfaz por interfaz (con port knocking opcional para ADB);
- los scripts y las herramientas usan **tokens de API**, de solo lectura por defecto y revocables;
  lo viejo, "las conexiones desde el propio host son admin sin login", viene apagado en las
  instalaciones nuevas, y en las anteriores a la 1.1.0 el Doctor avisa hasta que lo apagás.

### Cuándo el modo fácil es seguro — y cuándo no

El modo fácil / privilegiado es equivalente a root: cualquier cosa que llegue al forge — un usuario
de la UI, una llamada a la API, o un bug en el forge o en una app dentro de una instancia — puede en
principio tomar el host. Que eso importe depende por completo de quién y qué puede llegar:

- **Razonable** en una máquina de un solo usuario que controlás, con el bind por defecto solo a
  loopback, mientras experimentás con apps en las que confiás. El radio de daño sos vos.
- **Peligroso** en cuanto pasa cualquiera de estas: exponés la UI o un puerto ADB más allá de
  `127.0.0.1` (LAN, VPN, Internet), sobre todo con el login todavía apagado; el host es compartido
  con otra gente o corre otras cargas que te importan; o corrés apps no confiables dentro de las
  instancias.

**Usá el modo fácil solo para arrancar, y pasá al endurecido ni bien entiendas el sistema** — sin
falta antes de exponer el forge a alguien que no seas vos. El endurecimiento es el
[Hito 6](docs/getting-started-milestones.es.md) de la guía de arranque.

No hay telemetría; las pocas descargas salientes están listadas y verificadas. El panorama completo
— cada permiso y por qué, qué cambia en el host, qué descarga, dónde guarda los secretos, los
puntos débiles conocidos y cómo desinstalarlo por completo — está en
**[docs/SECURITY-MODEL.es.md](docs/SECURITY-MODEL.es.md)**. Para reportar un problema, ver
[SECURITY.md](SECURITY.md).

## Llevar la imagen redroid a esta PC

La mayoría de las imágenes del catálogo (incluida la default, `redroid/redroid:15.0.0-latest`) son
públicas en Docker Hub — el camino más simple, y el que cubre a casi todos, es directamente:

```bash
docker pull redroid/redroid:15.0.0-latest
```

(Configuración → Doctor hace este chequeo sola y muestra el comando exacto si falta — no hace falta
bajarla a mano antes de arrancar la app, esto es solo referencia.)

Solo si la imagen que necesitás es privada/propia, o esta PC no tiene internet, traerla a mano en
su lugar. Si se armó en otra máquina:

```bash
docker save <imagen> | gzip > imagen.tar.gz
# copiar el archivo a esta PC, después:
gunzip -c imagen.tar.gz | docker load
```

O, si está pusheada a un registry propio:

```bash
docker pull <tu-registry>/<imagen>
```

El catálogo de imágenes conocidas vive en [`backend/images.json`](backend/images.json) —
agregar ahí cualquier imagen nueva (id, tag Docker, label, `gpuMode`, `needsHwsimWifi`).

## Levantar la app

**Estos pasos son de la 2.0, que está en beta.** Para usar redroid-forge hoy, instalá la 1.7 como muestra
[Qué versión instalar](#qué-versión-instalar).

```bash
git clone https://github.com/fogelmanjg/redroid-forge.git
cd redroid-forge
cp .env.example .env   # revisá que PORT esté libre en este host, ver los comentarios del archivo
```

> **Nota:** `main` es la rama de desarrollo activa — **no** es una rama protegida ni gateada (sin
> review ni CI obligatorios), y puede estar por delante de la última release. El clone de arriba
> sigue `main`, es decir lo más nuevo (y posiblemente crudo). Para una instalación estable, usá un
> tag de release (`git checkout <tag>`, ver [Releases](https://github.com/fogelmanjg/redroid-forge/releases)).

Después levantá el forge en **uno de dos modos** — ver [Seguridad](#seguridad-leé-esto-antes-de-instalar)
para el trade-off, y elegí el fácil si recién estás arrancando:

**Fácil / privilegiado — el arranque rápido** (inseguro por diseño; usalo para aprender y después salí de él):

```bash
docker compose -f docker-compose.yml -f docker-compose.prod-privileged.yml up -d --build
```

No hay nada que configurar en el host más que Docker; el forge corre privilegiado con el socket
crudo de Docker. Equivalente a root, así que dejalo para una máquina local, de un solo usuario, de
confianza.

**Endurecido — el default, donde querés terminar:**

```bash
docker compose up -d --build
```

El default seguro: el forge no es privilegiado y habla con Docker a través de un proxy filtrante que
sirve un pequeño ayudante privilegiado, que instalás una vez por host — ver
[`helper/README.md`](helper/README.md). Hasta que el ayudante corra, el check "Docker access" del
Doctor falla (`ECONNREFUSED` en `docker-proxy.sock`) y no se puede crear ninguna instancia. Es el
mismo ayudante que necesitan las instancias sin privilegios, así que va de la mano con el
[Hito 6](docs/getting-started-milestones.es.md).

¿Recién llegás? Seguí [`docs/getting-started-milestones.es.md`](docs/getting-started-milestones.es.md):
te arranca en el modo fácil y deja el endurecimiento para el final, a propósito.

La UI queda en `http://localhost:8080` por defecto (o el `PORT` que pongas) — el forge la publica
solo en el loopback del host. Entrar a **Configuración → Doctor** primero: te dice exactamente qué
falta en este host y el comando para resolverlo antes de crear la primera instancia.

¿Vas a correr una segunda instancia en un host que ya tiene una (por ejemplo un despliegue
descartable/de prueba al lado de uno estable)? Cloná en un directorio con otro nombre en vez del
`redroid-forge` por defecto (`git clone https://github.com/fogelmanjg/redroid-forge.git
mi-segundo-forge`) — sintaxis común de `git clone`, nada específico de este proyecto. Cada
checkout es totalmente independiente (su propio `docker-compose.yml`, `.env`, `backend/data/`) —
solo falta setear `CONTAINER_NAME` en el `.env` del segundo (por ejemplo
`CONTAINER_NAME=redroid-forge-prod`), ya que el nombre del contenedor por defecto es el mismo
`redroid-forge` en cualquier checkout y dos contenedores no pueden compartir un nombre.

## Visualización de pantalla: el visor web embebido

No hace falta instalar nada del lado de quien mira — se abre la pestaña Instancias en un
navegador. Dos modos, reusando el mismo modelo de permisos del resto de la app (`view` para
mirar, `start-stop` para mandar input):

- **"Vista previa en vivo"**: una vista previa chica y persistente por instancia (capturas
  periódicas, no video real — está pensada para estar siempre encendida, no para ser fluida). En la
  vista **Completo** cada instancia tiene su propio botón 👁; la vista **Visores** muestra a la vez
  todas las instancias en ejecución, todas del mismo tamaño sea cual sea su resolución, en una banda
  de retrato y otra de paisaje (según lo que hay en pantalla ahora — un juego en paisaje sobre una
  instancia retrato va con las paisaje).
- **"Vista expandida"**: un modo opcional a pantalla completa con video real tipo streaming (H.264,
  decodificado con `VideoDecoder`) y audio (Opus, `AudioDecoder`), más input (click/tap, un campo
  de texto oculto para tipear, y una barra de navegación para back/home/recientes/volumen).
  Se abre con el botón ⛶ de cada instancia, en las vistas Completo y Visores.

Los dos manejan el `scrcpy-server` real que este proyecto empuja y lanza en la propia instancia —
cliente propio del protocolo (`backend/src/lib/scrcpy/`), no un visor de terceros embebido. Ver
la Fase 11 de [`docs/ROADMAP.md`](docs/ROADMAP.md) (solo en inglés) para el diseño completo y
[`CHANGELOG.md`](CHANGELOG.md) (de la `0.9.0` en adelante) para qué salió en cada versión.

## Ver la pantalla desde otra PC (scrcpy) — ej. una TV con una notebook vieja

Para un cliente de escritorio en vez del navegador (más liviano en una notebook vieja usada solo
como pantalla, o para scriptear), o desde otro dispositivo Android. En un escritorio Linux, lo más
simple es el botón **📲** con el lanzador local instalado (ver
["Abrir una instancia en scrcpy en tu computadora"](docs/HOWTO.es.md#abrir-una-instancia-en-scrcpy-en-tu-computadora));
el resto de esta sección es la forma manual:

Repo de scrcpy: https://github.com/Genymobile/scrcpy

Cada instancia expone su puerto ADB en el host (`adbPort` en la respuesta de
`GET /api/instances`; la UI muestra `host:puerto` debajo del nombre de cada instancia, con un clic
se copia). La parte del host es **Configuración → General → dirección ADB para clientes** si está
cargada, si no el nombre o la IP con que abriste la página. Desde cualquier otra máquina en la red
que tenga scrcpy y `adb`:

```bash
adb connect <ip-del-server>:<adbPort>
scrcpy -s <ip-del-server>:<adbPort>
```

Esto sirve para el caso de reusar una notebook vieja + TV como "cliente" liviano: la notebook
solo corre `scrcpy` (mucho menos exigente que correr Android localmente), mientras la
instancia real corre en un servidor con más recursos. Si la notebook es vieja y su distro trae
una versión desactualizada de `scrcpy` en los repos (Debian, por ejemplo, solo tiene una versión
vieja en `backports`), bajar el binario oficial más nuevo desde
[GitHub Releases](https://github.com/Genymobile/scrcpy/releases) suele ser más simple que
compilarlo — ojo que la versión de `scrcpy-server` tiene que coincidir exacto con la del
cliente `scrcpy`.

### Desde un celular/tablet Android en vez de una PC

Si el cliente que tenés a mano es un dispositivo Android (no una PC/notebook), existe un puerto
de scrcpy que corre como app Android: **ScrcpyForAndroid**
(https://github.com/Miuzarte/ScrcpyForAndroid). Conceptualmente es lo mismo: la app se conecta
por red al puerto ADB de la instancia (`<ip-del-server>:<adbPort>`) y decodifica el video ahí,
sin necesitar una PC de por medio.

### Un script de conexión, en vez de tipear el comando de arriba cada vez

`scripts/connect.sh` (Linux/macOS) y `scripts/connect.ps1` (Windows PowerShell) leen
`GET /api/instances` solos, muestran un menú con las instancias corriendo (o los dispositivos USB
de esta PC), recuerdan tu última elección, y lanzan `scrcpy` ya con los flags de arriba aplicados:

```bash
scripts/connect.sh                                          # default http://localhost:8080
REDROID_FORGE_URL=http://<ip-del-server>:8080 scripts/connect.sh  # redroid-forge en otra PC
```

```powershell
powershell -File scripts\connect.ps1
```

El script de conexión más un cliente de scrcpy no agrega ninguna dependencia propia del lado de
redroid-forge (sin Caddy, sin reverse proxy, sin stack de auth además del que ya tiene la app) —
eso no quiere decir que sean incompatibles, poner un reverse proxy o una capa de auth delante de
redroid-forge es decisión tuya, redroid-forge simplemente no te lo configura ni gestiona. Si
preferís un cliente interactivo más prolijo (además de, o en vez de, estos scripts), mirá
[**scrcpy-manager**](https://git.liaima.dev/liaima/scrcpy-manager) (una interfaz de terminal con
mouse, perfiles de conexión guardados, y varias sesiones de scrcpy en vivo a la vez) — un proyecto
aparte que no empaquetamos, pero una de sus ideas (recuperar un puerto ADB fijo tras reiniciar el
dispositivo) está reflejada en estos scripts.

¿Primera vez que te choca un problema de scrcpy (sin audio, video entrecortado, bitrate mal)? Ver
[`docs/SCRCPY-TIPS.es.md`](docs/SCRCPY-TIPS.es.md) — los problemas que de verdad aparecen, más los
atajos que vale la pena conocer, sin el manual completo.

## Estructura

```
backend/src/server.js    Express, sirve /api/* y el frontend estático
backend/src/lib/          dockerRuntime, binder, hwsimWifi, androidIdentity, doctor, store,
                           portAllocator, moduleManifests, moduleAcceptance, moduleGate, hwAccel,
                           knownDb*, permissions, userStore, session, oidc, auth, accountLinks,
                           roleAssignments, quotas, networkInterfaceFilter, settings
backend/src/routes/       instances, doctor, images, modules, db, settings, backups, network, auth,
                           viewer (vista previa en vivo), viewerExpanded (vista expandida, Fase 11)
backend/src/lib/scrcpy/   cliente propio del protocolo scrcpy-server (Fase 11): protocol.js (formato
                           del protocolo), pushServer.js/launchServer.js (empuja y lanza el jar real),
                           forward.js, los sockets de video/audio/control, viewerSession.js (une
                           todo), opusTranscoder.js (PCM→Opus, ningún build trae encoder Opus real —
                           ver docs/ROADMAP.md Fase 11)
backend/src/modules/      manifests/*.json (contrato de cada módulo, sección 5 de REQUIREMENTS.md)
                           + una carpeta por módulo real (hwenc/, hwdec/, gapps/,
                           arm-translation/, wifi-interno/, redroid-gralloc-fix/, cifi/):
                           script de integración, no solo manifest
backend/native/           vaapi-daemon — daemon host de los módulos hwenc/hwdec (ver docs/ARCHITECTURE.es.md)
backend/db/               semilla incluida de la base de combinaciones conocidas + claves de firma de confianza
backend/images.json       catálogo de imágenes redroid disponibles
backend/data/             estado persistente (instances.json, settings.json, users.json, ...)
backend/test/             tests (node --test, sin dependencias nuevas)
android/                  componentes Codec2 (encoder y decoders por hardware) y sus herramientas de prueba
frontend/                 frontend vanilla (sin build step); contracts.js = modal de contrato genérico,
                           authUi.js = gate de login + oculta/deshabilita UI por capacidad (Fase 7),
                           viewer.js/viewerExpanded.js = los dos modos de visor embebido (Fase 11),
                           instanceFilter.js/viewersLayout.js = el filtro de Instancias y el
                           acomodo de Visores, scrcpyLauncher.js = la prueba/activación del 📲
launcher/linux/           el lanzador local de scrcpy (maneja los links scrcpy-redroid://), servido
                          por la app en /launcher/linux/ para instalarlo en un escritorio
scripts/                 connect.sh / connect.ps1 -- scripts de conexión scrcpy para el usuario final
                          (no confundir con backend/scripts/, que es tooling dev/admin)
docs/                     REQUIREMENTS (qué y por qué), ARCHITECTURE (cómo encajan las
                          piezas), MODULE-AUTHORING (cómo escribir un módulo),
                          KNOWN-COMBINATIONS, ROADMAP (en qué orden), SCRCPY-TIPS
                          (troubleshooting del lado cliente), TROUBLESHOOTING (problemas de la
                          app), HOWTO (recetas), SCREENSHOTS (la galería) y UPSTREAM (arreglos
                          ofrecidos a redroid)
CHANGELOG.md              releases etiquetados, política de versionado (solo en inglés, igual que ROADMAP)
CONTRIBUTING.md           cómo proponer un cambio, qué se está mergeando, checklist de bugs/módulos (solo en inglés)
.github/ISSUE_TEMPLATE/   formularios de bug report / feature request
```

## Créditos y atribución

Este proyecto es un frontend/manager sobre lo que otros proyectos ya construyeron — no un
reemplazo ni una competencia. Reconocimiento explícito:

- **[redroid](https://github.com/remote-android/redroid-doc)** (remote-android) — el propio
  Android-en-Docker sobre el que corre todo esto. Licencia Apache License 2.0 (módulos de
  kernel bajo GPL v2).
- **[scrcpy](https://github.com/Genymobile/scrcpy)** (Genymobile) — Apache License 2.0. La vista
  expandida del visor web embebido empuja y lanza el binario real de `scrcpy-server` de ese
  proyecto en cada instancia — descargado y verificado por `sha256` desde su release oficial de
  GitHub en el momento de armar la imagen (ver `Dockerfile`, versión fijada), no forkeado ni
  copiado. `backend/src/lib/scrcpy/protocol.js` es un cliente propio del protocolo real de ese
  servidor, escrito contra su fuente pública.
- La lógica de `binder.js` y `hwsimWifi.js` está portada de `plenum-redroid`
  (`host-resource-allocator.service.ts` y `fake-wifi-networking.service.ts`), simplificada: sin
  los supuestos de convivencia con `jg-dashboard v1` (offset de puertos fijo, fallback de hwsim
  deshabilitado) que no aplican en un deploy de un solo propósito como este.

## Licencia

Apache License 2.0 — ver [`LICENSE`](LICENSE).
