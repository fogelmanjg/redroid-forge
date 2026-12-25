# Modelo de seguridad: qué puede hacer redroid-forge en tu máquina

*[Read in English](SECURITY-MODEL.md)*

Esta página está escrita para alguien que no conoce al autor y quiere decidir, antes de instalar,
si confía este software a su máquina. Responde las preguntas que se haría una persona cuidadosa,
incluidas las incómodas. Nada de lo que dice está escondido en otra parte del código.

## La respuesta corta

> **Qué cambió (#71, 2026-12).** Todo lo que está ~~tachado~~ más abajo era el modelo hasta la 1.2.0
> inclusive, y es también lo que obtenés si corrés `redroid` pelado a mano, o si corrés redroid-forge
> en modo legacy (el override `docker-compose.prod-privileged.yml`, para un host cuyas piezas de
> endurecimiento todavía no están instaladas). El texto **sin tachar** al lado es el modelo endurecido
> al que redroid-forge pasa en la 1.3.0. Dejamos la redacción vieja visible a propósito, para que veas
> exactamente qué mejoró.

~~**redroid-forge necesita un acceso equivalente a root sobre el host.** Tratalo como cualquier otra
herramienta que maneja Docker por vos (Portainer, Coolify, CasaOS…): quien sea *admin* en
redroid-forge, o pueda llegar al puerto ADB de una instancia, en la práctica puede convertirse en
root de la máquina. No es un bug que se vaya a arreglar más adelante: es lo que requiere correr
Android en contenedores con acceso a la GPU, binder y reglas de firewall.~~

**redroid-forge ya no necesita acceso equivalente a root para funcionar.** Las operaciones que
genuinamente necesitan root — manejar Docker, iptables, módulos del kernel, namespaces de red,
`sysctl` del host — se sacaron de la forja a un **ayudante privilegiado** chico y separado, que
acepta solo una *lista cerrada* de operaciones y **revalida cada una de su lado**. La forja habla con
Docker a través de un **proxy filtrante** que solo la deja tocar los contenedores que ella creó y
chequea cada pedido de creación contra una **lista blanca**: acepta solo el conjunto acotado de
campos que una instancia Android con sandbox realmente necesita, y rechaza cualquier otra cosa —un
contenedor privilegiado, un namespace del host compartido, una capacidad fuera del set del sandbox,
un socket de Docker o path del host montado, un dispositivo inesperado, un volumen que no creó, o un
`exec` privilegiado en uno en marcha—. Los campos desconocidos se rechazan, no se reenvían, así que
el chequeo falla *cerrado*. Así, un bug en la forja, o un *admin* hostil en la interfaz web, **ya no
puede convertirse trivialmente en root de la máquina**.

Quedan dos salvedades honestas, y preferimos que las sepas:

- **`redroid` pelado (upstream) no tiene nada de esto.** Las propias instrucciones del proyecto
  redroid corren cada contenedor Android con `docker run --privileged` — es decir, acceso total al
  host por contenedor, sin ninguna capa que valide nada. redroid-forge es la capa que permite correr
  esas mismas instancias **sin privilegios** (un sandbox cerrado: capacidades dropeadas, seccomp,
  cgroup de solo lectura, sin dispositivos crudos del host) y que ella misma no retiene root sobre tu
  host. Si lo comparás contra "correr redroid y listo en Docker", esto está estrictamente más
  contenido, no menos.
- **Una forja *privilegiada* sigue siendo poderosa.** Todavía podés elegir correr la forja en su
  despliegue privilegiado (algunas GPUs/imágenes lo necesitan —ver "Qué recibe cada instancia Android"
  más abajo—), y el ADB a una instancia privilegiada sigue siendo en la práctica root sobre ese
  contenedor. La diferencia es que ahora es una decisión deliberada, de toda la forja, tomada en el
  host, no algo que un bug o un admin de la interfaz web pueda activar — y el despliegue por defecto
  es el sandbox.

Lo que lo mantiene seguro es que, **por defecto, nada es accesible desde fuera del propio host**:

- la interfaz web escucha solo en `127.0.0.1`;
- el puerto ADB de cada instancia escucha solo en `127.0.0.1`;
- exponer cualquiera de los dos a una LAN, una VPN o Internet es siempre una decisión explícita
  tuya, interfaz por interfaz;
- en el despliegue endurecido las instancias además están aisladas **entre sí**: la forja y sus
  instancias comparten un bridge dedicado con el tráfico entre contenedores apagado, así que una
  instancia no puede alcanzar el ADB de otra (ni la propia API de la forja) por la red de Docker —
  solo se abre el camino de gestión de la forja hacia cada instancia, que lo abre el ayudante
  privilegiado.

Si solo lo abrís desde el mismo host (o detrás de tu propio proxy inverso con login adelante), el
riesgo adicional es chico. Si lo exponés, activá el login primero (ver más abajo).

## Qué recibe el contenedor de la app, y por qué

Según [`docker-compose.yml`](../docker-compose.yml). Las filas ~~tachadas~~ son lo que el contenedor
recibía hasta la 1.2.0 (y sigue recibiendo en modo legacy / con el override `prod-privileged`); al
lado de cada una está el default endurecido de la 1.3.0.

| Permiso | Para qué lo usa | Qué implica |
|---|---|---|
| ~~`/var/run/docker.sock`~~ → **`/run/redroid-forge/docker-proxy.sock`** | Crear/arrancar/parar/borrar las instancias de Android | ~~**Equivale a root por sí solo**: cualquier cosa que hable con el socket puede montar `/` del host~~ → **No es el socket crudo.** Un proxy filtrante (en el ayudante privilegiado) que solo la deja actuar sobre contenedores propios y chequea cada pedido de creación/exec/volumen contra una lista blanca — acepta solo los campos que una instancia con sandbox necesita y rechaza privilegiado, namespaces del host, capacidades extra, dispositivos del host, un socket de Docker o path del host montado, y cualquier otra cosa (los campos desconocidos fallan cerrado) |
| ~~`privileged: true`~~ → **(sacado)** | ~~binder, módulos del kernel, iptables, GPU~~ → esas tareas ahora las broca el ayudante o se hacen con mounts explícitos y acotados | ~~Todos los dispositivos y capacidades del host~~ → **solo las capacidades por defecto del contenedor** |
| ~~`pid: host`~~ → **(sacado)** | ~~ver/manejar procesos del host~~ → el daemon VA-API y scrcpy se manejan por Docker; `fwknopd`/movidas de netns viven en el ayudante | ~~Puede ver y señalizar cualquier proceso del host~~ → **solo su propio namespace de PID** |
| ~~`network_mode: host`~~ → **`bridge`** | ~~escuchar en interfaces reales, iptables, port knocking~~ → iptables/port-knocking están en el ayudante; la forja llega al ADB de las instancias por la red de contenedores | ~~Comparte la red del host~~ → **su propio namespace de red;** su puerto se publica solo en el loopback del host |
| `/run/redroid-forge` | Llegar al ayudante privilegiado (el broker de todas las operaciones root de arriba) | Un socket unix; el ayudante revalida cada pedido y es el único con acceso root |
| `/lib/modules` (solo lectura) | Para que el ayudante empareje módulos con el kernel en uso | — |
| ~~`/sys/fs/cgroup` (solo lectura)~~ → **(sacado)** | ~~Leer el uso real de memoria de cada instancia~~ → lo lee el ayudante en el host (`instance-mem-stats` / `instance-app-memory` / `video-session-scan`) | ~~Lectura del árbol de cgroups del host~~ → **sin acceso al cgroup del host;** se lo pide al ayudante, que es el dueño |
| `/dev/binderfs` | Dispositivos binder para Android | — |
| `./backend/data` | Todo el estado propio de redroid-forge | Ver "Dónde guarda los secretos" |

El contenedor de la app corre como **root** dentro del contenedor (el Dockerfile no tiene `USER`),
pero ~~con el socket de Docker de por medio, correrlo con otro usuario no cambiaría el resultado~~
**ese root ahora queda confinado al contenedor: sin flag privileged, sin namespace de PID/red del
host y con solo el socket del proxy, root-en-el-contenedor ya no es root-del-host.**

> **Hosts legacy / sin migrar.** Un host cuyo ayudante privilegiado todavía no está instalado y
> verificado corre con `docker-compose.prod-privileged.yml`, que vuelve a poner los cuatro permisos
> ~~tachados~~ exactamente como estaban. Ese modo es idéntico al viejo; todo lo tachado de arriba le
> aplica. La idea es retirarlo host por host a medida que cada uno se migra.

## Qué recibe cada instancia de Android

~~Cada instancia es un contenedor `redroid` arrancado con **`Privileged: true`** (así llega redroid a
`/dev/dri` y a binder; la alternativa, listar dispositivos a mano, falla con muchas GPUs).~~

**Una forja corre en uno de dos modos, y todas sus instancias comparten ese modo** (#70, #116). El
modo es una propiedad del *despliegue*, no un interruptor por instancia, y los dos no se mezclan en
una misma forja:

- **Amurallada / sin privilegios (el despliegue por defecto):** la forja corre detrás del proxy
  filtrante, y cada instancia es `Privileged: false`, con todas las capacidades de Linux dropeadas y
  solo las pocas que Android necesita agregadas de vuelta, un perfil seccomp, un namespace de cgroup
  privado con su techo real de memoria/CPU escrito *por encima* de él (así Android no puede subirse su
  propio límite), y solo los dispositivos puntuales que necesita — no "todos los dispositivos del
  host". Una forja amurallada **no puede** crear una instancia privilegiada ni aunque se lo pidan: la
  forja rechaza el pedido, y el proxy rechazaría el spec de todos modos (la lista blanca de arriba).
  Esto es justo lo que `redroid` upstream **no** da: su setup documentado es `--privileged`.
- **Privilegiada (opt-in, y lo que redroid upstream siempre es):** toda la forja corre en el
  despliegue sin proxy (`docker-compose.prod-privileged.yml`), y sus instancias son privilegiadas —
  sigue disponible para GPUs/imágenes que lo necesitan. El ADB a una es en la práctica root del host.

La forja **deduce** en qué modo está (chequea si está detrás del proxy), así que no se la puede
engañar para que crea que tiene sandbox cuando no lo tiene. Cambiar una forja existente de un modo al
otro recrea todas sus instancias en el nuevo modo. Como el proxy es una pared dura, pasar una forja
amurallada al despliegue privilegiado es una acción deliberada que se toma en el host (redesplegar
sin el proxy) — nunca algo que la interfaz web pueda hacerse a sí misma; la UI le muestra al operador
el comando exacto en su lugar. **Si necesitás las dos posturas en una misma máquina, corré dos forjas
— una amurallada y otra privilegiada.**

Consecuencias que conviene saber:

- **ADB en redroid no tiene autenticación.** Quien pueda conectarse al puerto ADB de una instancia
  obtiene una consola, y `adb root` funciona. En una forja **privilegiada**, **el acceso ADB hay que
  considerarlo acceso root al host**; en una forja **amurallada** el alcance es el sandbox, no el host
  (y las instancias ni siquiera pueden alcanzar el ADB de otra — ver la nota de aislamiento de
  arriba). En cualquier caso el puerto está gateado (ver más abajo).
- Por eso los puertos ADB escuchan en `127.0.0.1` por defecto, y por eso el panel de red de cada
  instancia permite ponerlos detrás de **port knocking** (fwknop) cuando sí los exponés: el puerto
  queda cerrado hasta que un usuario autenticado de la interfaz web lo abre por un tiempo limitado.
- Las apps *dentro* de Android quedan aisladas por Android como siempre. Una app maliciosa no es,
  por sí sola, una salida hacia el host; un atacante con ADB sí.
- **Android escribe parámetros del kernel del host al arrancar una instancia.** Sus scripts de
  inicio escriben `/proc/sys`, y en un contenedor privilegiado ese es el del host (todo lo que no es
  `net.*` es global). Sin protección, arrancar una instancia vuelve a habilitar eBPF sin privilegios
  (`kernel.unprivileged_bpf_disabled`), deja que cualquier usuario perfile el kernel
  (`kernel.perf_event_paranoid`), vacía `kernel.modprobe`, hace que cualquier oops del kernel tire
  abajo todo el host (`kernel.panic_on_oops`) y cambia `vm.overcommit_memory`, `kernel.pid_max` y
  otros. Desde la 1.2.0, redroid-forge los repone cada minuto: para cada parámetro que Android
  escribe, el valor de la configuración sysctl del propio host (`/etc/sysctl.d`,
  `/usr/lib/sysctl.d`..., en el orden de systemd), o si no hay, el valor por defecto del kernel o de
  la distribución; los que no tienen ninguno de los dos no se tocan. El Doctor ("Host kernel settings
  that Android overwrites") muestra qué se repuso. `REDROID_FORGE_HOST_SYSCTL_GUARD=0` lo apaga;
  entonces el Doctor muestra las diferencias, y `sysctl --system` en el host después de arrancar las
  instancias repone lo que tu configuración fija. Es una mitigación: hasta un minuto después de cada
  arranque el host queda con los valores de Android. ~~Las instancias sin privilegios, que eliminan la
  causa, están previstas para la 1.3.0~~ **Entregado en la 1.3.0: una instancia sin privilegios no
  puede escribir el `/proc/sys` del host en absoluto, lo que elimina la causa de raíz (la protección
  de arriba queda como defensa en profundidad para cualquier instancia que todavía se corra
  privilegiada)**
  ([GHSA-wg4h-ph4v-g63v](https://github.com/fogelmanjg/redroid-forge/security/advisories/GHSA-wg4h-ph4v-g63v)).
  Desde la 1.3.0 la protección en sí corre en el ayudante privilegiado, no en la forja — la forja ya
  no escribe `/proc/sys` directamente.

## Qué cambia en el host

Mientras corre, redroid-forge puede — ~~directamente, desde el contenedor privilegiado de la app~~
**en la 1.3.0, solo a través del ayudante privilegiado, que revalida cada pedido y toca únicamente
sus propias cadenas/módulos** —:

- **cargar módulos del kernel:** `binder_linux` (necesario), `mac80211_hwsim` (solo para imágenes
  con WiFi falso), `virt_wifi` (solo si compilás y activás ese módulo experimental) — el ayudante
  carga solo estos, desde una lista blanca, nunca un módulo arbitrario que le nombre quien llama;
- **agregar reglas de iptables:** en la cadena `DOCKER-USER` (para filtrar los puertos ADB por
  interfaz) y en su propia cadena `REDROID_FORGE_FWKNOP_INPUT` (port knocking). Nunca vacía cadenas
  que no creó; si el host ya corre su propio `fwknopd` (por ejemplo para SSH), lo detecta y no lo
  toca;
- **crear contenedores, imágenes y volúmenes de Docker** para las instancias, con sus nombres;
- **crear un contenedor más, `redroid-forge-vaapi`**, con su propia imagen: corre solo el daemon
  de video por hardware compartido, con acceso solo a los nodos de render de la GPU (sin
  privilegios) y sin red. Está separado para que las sesiones de video abiertas sobrevivan a las
  actualizaciones de la app, y por eso mismo sigue corriendo después de `docker compose down` (ver
  "Desinstalarlo por completo");
- **escribir parámetros del kernel del host en `/proc/sys`**, solo para reponer los valores propios
  del host donde Android los cambió (ver arriba); nunca valores elegidos por él;
- **cambiar permisos** (`chmod`) de los archivos que genera para las instancias (meminfo,
  información de CPU, sockets de sus propios daemons de video).

**Trade-off honesto del endurecimiento (#71):** sacar el root de la forja significa que el root ahora
vive en un **ayudante privilegiado que instalás en el host** (`helper/redroid-forge-helper.service`,
una unidad de systemd que corre como root, dueña del proxy filtrante de Docker + los brokers de
iptables/kernel/netns/sysctl). No estamos escondiendo el root; lo estamos **reubicando: de la app web
grande y expuesta a la red, a un proceso chico sin listener de red y con una superficie de
operaciones cerrada y que revalida todo** — muchísima menos superficie de ataque que "toda la forja es
root". La forja sigue funcionando (degradada) si el ayudante no está, y en un host donde no lo
instalaste corrés el modo legacy privilegiado (el override `prod-privileged`). `redroid` pelado no
tiene ningún broker de este tipo.

**Lo que el ayudante deja en el host** (para que nada acá sea una sorpresa): la unidad de systemd en
`/etc/systemd/system` (una por forge); su código instalado en `/opt/redroid-forge-helper` (propiedad de
root, fuera del checkout del forge — `helper/install-helper.sh` lo pone ahí para que un forge
comprometido no pueda reescribir el código que corre root, GHSA-7g32 A-03); el directorio de sockets de
runtime `/run/redroid-forge`; su propio directorio de estado escribible (el override de puertos de
forge-republish, las llaves/config de fwknop); las cadenas de **iptables** que instala (la cadena de
aislamiento de instancias por forge, la cadena de ADB de fwknop, la cadena del launcher); cualquier
**módulo de kernel** que `modprobe`a (p. ej. `mac80211_hwsim`); y el log de self-update bajo el
directorio de datos del forge. El instalador escribe la unidad en `/etc/systemd/system` y corre
`systemctl`, y el self-update del forge re-ejecuta el instalador para refrescar ese código — esos son
los cambios al host que hace el modelo endurecido. Más allá de esto, redroid-forge **no** instala
paquetes, no crea usuarios ni toca sudoers; la página Doctor te muestra el comando exacto cuando falta
algo en el host y nunca corre `apt` por vos. (Dos módulos opcionales, solo para NVIDIA o experimentales,
`nvenc` y `venus3d`, necesitan un daemon auxiliar en el host: el Doctor muestra la unidad de systemd y
los comandos, y los instalás vos, o no.)

## Qué descarga, y de dónde

Al **construir la imagen** (`docker compose up --build`), según el [`Dockerfile`](../Dockerfile):

| Qué | De dónde | Verificación |
|---|---|---|
| Imagen base `node:22-alpine` | Docker Hub | **Fijada por digest** |
| Paquetes de Alpine | Mirrors de Alpine | La versión de Alpine la fija la imagen base; las de los paquetes no (Alpine borra las viejas) |
| Código fuente de FFmpeg 8.0.1 (compilado solo LGPL) | `ffmpeg.org` por HTTPS | **SHA-256 fijado** (tomado de un release con firma GPG verificada) |
| Daemon codificador VA-API | `github.com/fogelmanjg/redroid-hwenc`, en un tag fijo | **Commit verificado** (el build falla si el tag se movió) |
| `scrcpy-server` 5.0.1 | Releases de Genymobile en GitHub | **SHA-256 fijado** |
| Dependencias de npm (`express`, `dockerode`, `openid-client`, `sharp`, `opusscript`) | Registro de npm | `package-lock.json`, instalado con `npm ci` |

Mientras **corre**, solo esto, y solo cuando se usa la función:

| Qué | Cuándo | Verificación |
|---|---|---|
| Imágenes de redroid (`redroid/redroid:*`) | Al crear una instancia con una imagen que no tenés | Docker Hub |
| APK de Aurora Store | Solo si activás el módulo `aurora-store` en una instancia | Versión fija, **SHA-256 fijado**, desde F-Droid |
| Base de combinaciones conocidas | Una vez por día por defecto (se apaga con `REDROID_FORGE_DB_CHECK=0`), desde los releases de `fogelmanjg/redroid-forge-db` | **Firma verificada** antes de leerla; aplicarla es siempre una acción manual |
| Chequeo de la última versión | Solo cuando apretás el botón; nunca automático | Consulta de solo lectura a la API de GitHub |

Los módulos que necesitan archivos de terceros no libres (Google Apps, traducción ARM) **nunca los
descargan**: los aportás vos, se comparan contra una lista de SHA-256, y el módulo solo corre
después de que aceptás un contrato que dice exactamente qué hace.

## ¿Manda datos a algún lado?

No hay telemetría, ni analíticas, ni cuentas en un servidor del autor. Las únicas conexiones
salientes son las de la tabla de arriba. Las dos de GitHub son descargas anónimas con los headers
HTTP por defecto (el chequeo de versión agrega `User-Agent: redroid-forge`, que la API de GitHub
exige); no llevan ningún identificador de tu instalación. GitHub ve tu dirección IP, como en
cualquier descarga.

## Login, y quién puede hacer qué

- **`REDROID_FORGE_AUTH=none` es el valor por defecto.** Sin login, quien llegue a la interfaz web
  puede hacer todo, incluso borrar instancias. Eso es aceptable solo mientras escucha en
  `127.0.0.1`. Correr sin login está pensado solo como estado de arranque inicial, y la forja ahora
  lo hace imposible de pasar por alto: imprime un banner ruidoso al arrancar y el chequeo
  "Authentication" del Doctor lo marca, con un link al asistente de configuración. Elegí un modo real
  antes de exponer la interfaz.
- Antes de exponer la interfaz, pasá a **`local`** (cuentas propias, contraseñas con hash scrypt)
  o a **`oidc`** (Keycloak, Google, cualquier proveedor OIDC), o a los dos.
- Tres roles: **viewer** (ve y usa las instancias que le asignan), **operator** (crea y maneja sus
  propias instancias, dentro de un cupo de CPU y RAM) y **admin**. Solo los admins cambian la
  configuración, los módulos y la exposición de red. Por todo lo anterior, **dale admin solo a
  quien le darías root en esa máquina.**
- Las identidades OIDC nuevas empiezan **sin rol** hasta que un admin les asigna uno.

### Tokens de API para scripts y herramientas

Los scripts y las herramientas usan **tokens de API** (Identidades → Tokens de API), que se mandan
como `Authorization: Bearer <token>`:

- un token **actúa como la cuenta que lo creó**, con el rol *actual* de esa cuenta: bajarle el rol
  a la cuenta o borrarla afecta a sus tokens en el acto;
- los tokens son **de solo lectura por defecto** (solo pedidos de lectura, y sin visor en vivo, que
  puede mandar toques); lectura y escritura es una elección explícita;
- un token se muestra **una sola vez**, al crearlo; solo se guarda un hash;
- los tokens pueden vencer, muestran cuándo se usaron por última vez y se revocan con un clic;
- un token no puede administrar tokens: crearlos, listarlos y revocarlos pide un login de verdad,
  así que un token filtrado no puede crear otros ni esconderse.

Guardá cada token en un archivo que solo pueda leer su usuario (`chmod 600`), nunca dentro del
script.

### Legado: conexiones desde el propio host sin login

Antes de la 1.1.0, cualquier conexión **desde `127.0.0.1` (o `::1`) sin el header
`X-Forwarded-For`** era admin sin login, para que las herramientas locales usaran la API sin
credenciales. Los tokens de API lo reemplazan, y ahora es una opción en retirada (se elimina en la
2.0.0):

- **las instalaciones nuevas arrancan con esto apagado;**
- **las instalaciones anteriores a la 1.1.0 lo mantienen prendido**, para que sus herramientas
  locales sigan andando, y el Doctor muestra un aviso hasta que se apaga (Identidades → Tokens de
  API, o `REDROID_FORGE_TRUST_LOOPBACK=0` en el `.env`, que siempre gana sobre la opción).

Mientras está prendido:

- **cualquier usuario y cualquier proceso del host es admin de redroid-forge** (y por lo tanto, a
  través del socket de Docker, root);
- **un proxy inverso en el mismo host tiene que mandar `X-Forwarded-For`.** Caddy y Traefik lo
  agregan solos; **nginx no**, con un `proxy_pass` simple: agregá
  `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`, o cualquiera que entre por nginx
  es admin sin loguearse.

Para comprobar tu instalación, abrí la interfaz a través del proxy en una ventana privada: con el
login activado, tiene que aparecer la pantalla de login.

### Embeber la interfaz en otro sitio

Solo la propia app puede mostrar la interfaz dentro de un marco, así otro sitio no puede esconderla
en un marco invisible y engañar a un usuario logueado para que haga clic en sus botones
(clickjacking). Para embeberla en tu propio dashboard, poné el origen de ese dashboard en `.env`:

```
REDROID_FORGE_FRAME_ANCESTORS=https://dashboard.example.org
```

Varios orígenes van separados por comas o espacios, `https://*.example.org` cubre los subdominios,
`self` permite solo a la propia app y `*` permite cualquier sitio. Las instalaciones que existían
antes de 1.1.0 siguen permitiendo cualquier sitio hasta que se configure, para no romper un embebido
que ya exista; mientras tanto el Doctor avisa.

## Dónde guarda los secretos

Todo está en `backend/data/` dentro de tu copia del repo:

- `session-secret.json`: la clave que firma las cookies de login;
- `users.json`: las cuentas locales (hashes scrypt, nunca contraseñas en texto plano);
- `settings.json`: la configuración, incluidos los secretos de cliente OIDC si los cargás;
- `api-tokens.json`: los tokens de API (solo su SHA-256, nunca los tokens);
- `fwknop/`: las claves del port knocking (escritas con permisos `0600`).

Desde la 1.0.1 la carpeta `backend/data/` es solo del dueño (`0700`) y cada archivo JSON que
contiene tiene `0600`, así que otros usuarios locales del host no pueden leerlos. Las instalaciones
anteriores a la 1.0.1 se ajustan solas en el próximo arranque. Un efecto secundario: los archivos
son de `root` (el usuario del contenedor), así que para mirarlos desde el host hace falta `sudo`.

## Desinstalarlo por completo

1. Borrá las instancias desde la interfaz: eso elimina cada contenedor y su volumen de datos de
   Android. (Si en cambio borrás los contenedores `redroid-*` a mano, borrá también sus volúmenes
   con `docker volume rm`.)
2. `docker compose down` en la carpeta del repo, y después borrá la carpeta (eso elimina
   `backend/data`, backups incluidos: copialos antes si los querés).
3. `docker rm -f redroid-forge-vaapi` (el contenedor del daemon de video, que sobrevive a la app a
   propósito).
4. Opcional: `docker image rm` de las imágenes de redroid y de la imagen `redroid-forge`.
5. Las reglas de iptables que agregó desaparecen al reiniciar (no se guardan); los módulos del
   kernel que cargó también se descargan al reiniciar.

No queda nada más en el host.

## Reportar un problema de seguridad

Ver [`SECURITY.md`](../SECURITY.md).
