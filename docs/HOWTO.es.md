# Cómo se hace esto — tareas comunes, paso a paso

**Idiomas:** [English](HOWTO.md) | Español

Recetas cortas y orientadas a la tarea, para cosas que alguien preguntó "¿cómo hago esto?". Mismo
espíritu que `TROUBLESHOOTING.md`: esto crece a partir de preguntas reales, no es una lista
especulativa escrita de una sentada — abrí un issue si la tarea que buscás todavía no está acá.

## Abrir una instancia en scrcpy en tu computadora

El botón **📲** de una instancia encendida la abre en la app de escritorio real de
[scrcpy](https://github.com/Genymobile/scrcpy) en la computadora desde la que estás navegando —
ventana nativa, con tu propia configuración de scrcpy. Una página web no puede ejecutar programas por
sí sola, así que hace falta instalar una vez el pequeño **lanzador local** en esa computadora; es el
que atiende los links `scrcpy-redroid://` que usa el botón. Por ahora solo Linux.

1. **Instalá scrcpy y adb** en tu computadora (Debian/Ubuntu:
   `sudo apt install scrcpy adb desktop-file-utils xdg-utils`). `desktop-file-utils` importa: sin él
   algunos navegadores no ven el manejador aunque esté registrado.
2. **Instalá el lanzador**, con tu usuario normal (sin root). redroid-forge sirve su propia copia; el
   diálogo de **Configuración → scrcpy local** muestra estas líneas con la dirección de tu forge ya puesta:

   ```
   mkdir -p ~/redroid-forge-launcher && cd ~/redroid-forge-launcher
   curl -fsSLO http://<tu-forge>/launcher/linux/scrcpy-redroid-launcher \
        -O http://<tu-forge>/launcher/linux/install.sh -O http://<tu-forge>/launcher/linux/config.example
   bash install.sh
   ```

   (Los mismos archivos están en el repositorio, en `launcher/linux/`.)
3. En redroid-forge, andá a **Configuración → scrcpy local**, apretá **▶ Probar scrcpy local** y después **Probar**. La
   primera vez el navegador pregunta si abrir el link con "redroid-forge scrcpy launcher": aceptá, y
   tildá "siempre" si lo ofrece. La prueba es real, no una suposición: el forge abre un dispositivo
   ADB falso y temporal en su host, el lanzador se conecta con tu adb y responde, y recién ahí se
   activa la función.
4. Queda **activado en este navegador** (el botón dice "scrcpy local ● activado") y cada instancia
   encendida muestra **📲**. La preferencia vive en el navegador: se prueba una vez por navegador o
   computadora. Volvé a apretar el mismo botón en Configuración → scrcpy local para desactivarlo, o
   para probar de nuevo si cambiaste algo.

**Tus propias opciones de scrcpy** van en `~/.config/redroid-forge-launcher/config` (lo crea el
instalador): por ejemplo `SCRCPY_ARGS=(--hwdec=disabled)` para forzar decodificación por software, o
`ALLOWED_HOSTS=(...)` para aceptar solo links a tus forges. El lanzador nunca toma opciones libres de
scrcpy/adb de un link: un link dice qué `host:puerto` abrir y, como mucho, el perfil de scrcpy de la
instancia (abajo), como unas pocas opciones fijas que revisa una por una.

**Un perfil de scrcpy por instancia** (lanzador versión 4 o posterior): en el menú ⚙ de la instancia,
**Perfil de scrcpy** define el tamaño, el codec de video, el bitrate, los fps y el audio con los que la
abre el 📲. **Abrir directo** lo usa tal cual; **Mostrar esto antes** lo abre precargado para cambiarlo
esa vez (por ejemplo menos bitrate con una red lenta) y, si querés, guardarlo. Los `SCRCPY_ARGS` de tu
config se siguen aplicando y ganan. Un lanzador anterior abre scrcpy sin el perfil, y la página lo
avisa: instalalo de nuevo con los mismos tres comandos de arriba y volvé a correr la prueba (la página
conoce la versión del lanzador solo por la prueba). El diálogo del lanzador también avisa cuando el
lanzador que se probó en ese navegador es más viejo que el que trae la forja, y desde la versión 5 el
propio lanzador avisa cuando un link necesita un lanzador más nuevo.

**Si la prueba falla:**

- No pasó nada (ni una notificación): el lanzador no está instalado, o el navegador no lo dejó abrir.
  Revisá que `xdg-mime query default x-scheme-handler/scrcpy-redroid` devuelva
  `scrcpy-redroid-launcher.desktop`, y que el navegador no haya recordado un "no abrir nunca".
- Una notificación dice que adb no llegó al host: la computadora no tiene camino de red al host del
  forge en el puerto de prueba (por defecto TCP **15599**, `REDROID_FORGE_LAUNCHER_TEST_PORT`). El
  forge abre ese puerto (y, si tiene acceso a iptables, una regla temporal de firewall) solo mientras
  dura la prueba, y cierra las dos cosas enseguida. Una VPN, un router o un firewall entre vos y el
  host igual pueden bloquearlo — y entonces también bloquearían los puertos ADB de las instancias.
- **Dos forjas en un mismo host:** el puerto de prueba se publica al host, así que una segunda forja
  en la misma máquina necesita su propio `REDROID_FORGE_LAUNCHER_TEST_PORT` — uno más de sus ajustes
  por forja, como su id, el rango ADB, los rangos del ayudante y el directorio VA-API. Las dos
  defaultean a **15599**, así que sin un valor distinto el contenedor de la segunda forja no arranca
  con el "port is already allocated" de Docker.
- El lanzador anota todo lo que hace en `~/.cache/redroid-forge-launcher/launcher.log`.

Desinstalar: `bash install.sh --uninstall` (y desactivá la función en el navegador — no puede darse
cuenta sola).

## Actualizar, reconstruir o recrear redroid-forge

**Configuración → Este redroid-forge** (solo admin) lo hace sin tocar el host. Un contenedor ayudante
de un solo uso, que arranca desde la propia imagen de la forja con el checkout y el socket de Docker,
hace el trabajo mientras la forja se reinicia; las instancias siguen corriendo.

- **Actualizar a vX.Y.Z** aparece después de que **Buscar un release nuevo** encuentra uno, y solo si
  el checkout está en un tag de release (como se mantiene una instalación de producción). Un checkout
  que sigue una rama nunca se saca de ella: ese se actualiza con git.
- **Reconstruir** compila de nuevo el mismo checkout (por ejemplo después de cambiar
  `REDROID_HWENC_VERSION` y `REDROID_HWENC_COMMIT` en el `.env`). **Recrear** reinicia el contenedor
  con la misma imagen, en segundos.
- Los cambios locales en archivos versionados se guardan aparte y se vuelven a aplicar sobre el release
  nuevo; si chocan con él, no se cambia nada. Un build fallido deja la forja que corre intacta. Si la
  forja nueva no responde en dos minutos, vuelve sola al release y la imagen anteriores.
- El resultado y su log quedan en **Configuración → Este redroid-forge** (y en
  `backend/data/self-update/`).

**Desde la línea de comandos**, para cuando la forja misma no responde (en la carpeta del checkout):

```
docker compose up -d --force-recreate      # recrear
docker compose up -d --build               # reconstruir
git fetch --tags && git stash && git checkout vX.Y.Z && git stash pop && docker compose up -d --build   # actualizar
```

## Controlar una instancia desde la vista expandida (pantalla completa)

La **vista expandida** (⛶) da control completo de la instancia desde el navegador:

- **Mouse:** el botón izquierdo toca y arrastra, como un dedo; la **rueda** desplaza; el **botón
  derecho** es Atrás y el **del medio** Inicio (como en scrcpy).
- **Teclado:** hacé clic una vez en la imagen para que la vista tenga el foco y escribí. Pasan todas las
  teclas, Enter, Backspace, flechas, Tab y F incluidas, con Shift, Ctrl y Alt (los juegos las leen como
  teclas apretadas). **Ctrl+V** pega en el dispositivo el portapapeles de tu computadora. **Esc** cierra
  la vista.
- **Pantallas táctiles** (tablet, celular): varios dedos a la vez, para pellizcar, rotar y gestos con
  varios dedos. **⌨** abre el teclado en pantalla del propio dispositivo para escribir texto.

Necesita un navegador con WebCodecs: Chrome, Edge, Safari o Firefox de escritorio. **Firefox para
Android** no puede mostrar el video (la vista lo avisa); en ese dispositivo usá scrcpy.

## Fijar una instancia a cores de CPU específicos (y leer bien el selector)

Abrí el panel **Recursos** de la instancia. La grilla de cores de CPU pone una columna por cada
core *físico* y una fila por cada *hilo* — en un host con SMT/Hyper-Threading (por ejemplo un AMD
5700G), el core lógico `N` y el `N + (total de cores / 2)` son dos hilos del **mismo** core físico
y comparten parte de su circuitería (en la convención de este host, el core `0` se empareja con el
`8`, el `7` con el `15`, y así). La grilla los pone en la misma columna, uno arriba del otro,
justamente para que eso se vea de un vistazo en vez de tener que contarlo.

En la práctica: fijar una instancia a, por ejemplo, los cores `0` y `8` **no** le da el margen de
dos cores independientes — le da los dos hilos de un mismo core físico, que comparten capacidad.
Si querés que dos instancias realmente no compitan por la misma circuitería, elegí cores de
columnas distintas en la grilla, no solo números distintos.

## Darle swap a una instancia

Por defecto una instancia no tiene swap: cuando llega a su límite de RAM, Android cierra apps. En el
panel **Recursos** de la instancia, **Swap** le permite usar una cantidad acotada del swap del host
además de ese límite (0 = nada). Necesita un límite de RAM, y se aplica en caliente, para subirlo o
bajarlo.

- Es el swap **del host**, compartido con todo lo que corre ahí, no una zram propia por instancia. Si
  el host no tiene, la instancia no recibe nada (Doctor lo avisa).
- Evita que Android cierre apps cuando le falta un poco. No hace nada más rápido: lo que cae al swap
  tarda en volver, así que un juego puede tener tirones. Sirve más para instancias que mantienen apps
  en segundo plano que para una en la que jugás.
- Android lo ve (`SwapTotal` / `SwapFree` en su `/proc/meminfo`).

## Ver qué se cayó o se cerró en una instancia

**Eventos** (al lado de Instancias) lista los crashes y cierres inesperados de todas las instancias: una
app que falló, una que dejó de responder, una que Android cerró para liberar memoria o mató, y Android
reiniciándose dentro de la instancia. Se leen de los registros del propio Android cada dos minutos, así
que no se pierde nada aunque la instancia siga corriendo, y se guardan 30 días. **Eventos** en el menú de
una instancia abre la página filtrada por ella.

- **Estaba** dice qué era la app para vos en ese momento: *en pantalla* es la que estabas usando, *en
  caché* es Android recortando algo que no usabas (normal, y casi nunca vale la pena preocuparse).
- Filtros: instancia, tipo, parte del nombre de la app, período, solo apps que instalaste, y solo apps
  que estaban en pantalla o en uso. Los dos últimos juntos responden "¿se me cerró el juego?".
- **texto guardado** descarga lo que Android registró de un crash o un ANR; un reinicio de Android ofrece
  los logs que guardó la forja.

Los cierres hechos a propósito (por vos, por **Apps en memoria**, o por una instancia dedicada a una app)
no se listan.

## Ver qué apps usan la memoria de una instancia

Cuando a Android le falta memoria, cierra apps para hacer lugar, a veces la que estás usando, mientras
un navegador o un juego que dejaste hace rato siguen cargados. **Apps en memoria**, en el menú de una
instancia encendida, muestra qué está cargado y te deja actuar:

- **La memoria real de cada app** (las páginas compartidas, repartidas entre las apps que las
  comparten) y su **estado**: en pantalla, en uso (música, el teclado), trabajo en segundo plano, o
  solo en caché. Pasando el mouse sobre una app se ven sus procesos. Se lee desde el host, sin pedirle
  a Android un informe de memoria: ese informe solo puede hacer que una instancia cerca de su límite
  se pase.
- **Cerrar** una app que instalaste y que no está en pantalla. Libera su memoria hasta que la vuelvas
  a abrir.
- **Segundo plano**: destildalo y Android frena esa app poco después de que sale de la pantalla, y no
  arranca sola.
- **Apps en caché que guarda Android**: un teléfono guarda unas 32; redroid viene con 1024, así que en
  la práctica toda app abierta desde el arranque queda cargada. Un número más bajo (16 o 24) cierra
  antes las apps en caché, antes de que la que estás usando corra riesgo. Las instancias nuevas arrancan
  en 16; para las anteriores, Doctor ofrece ponerles 16.
- **Instancia dedicada a** una app, para una instancia que corre un solo juego: mientras está en
  pantalla, cada minuto se cierra lo que quedó en caché (un ad suele abrir el Play Store, un navegador o
  la app de Google, que después quedan cargados), y Android guarda como mucho 4 apps en caché. El juego
  y lo que está en uso nunca se tocan.

Las apps del sistema (el launcher, el teclado, los servicios de Play) se muestran pero no se tocan:
cerrarlas o restringirlas rompe la instancia en vez de liberar memoria. Las elecciones de segundo
plano y el límite de caché se mantienen al reiniciar.
