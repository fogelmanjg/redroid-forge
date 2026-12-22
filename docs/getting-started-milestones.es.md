# Primeros pasos: hitos

**Idiomas:** [English](getting-started-milestones.md) | Español

> El idioma oficial de este proyecto es el **inglés**. Este archivo se ofrece por comodidad y puede
> no estar perfectamente actualizado o traducido — ante cualquier duda,
> [getting-started-milestones.md](getting-started-milestones.md) (inglés) es la fuente de verdad.

redroid-forge apila varias capas independientes: una instancia de Android que bootea, aceleración
por hardware, scrcpy, acceso remoto, login por OIDC y sandbox sin privilegios (rootless). Tener
**una instancia andando** es rápido — minutos. Levantar **todas** las capas es una maratón, no un
sprint.

El error típico del recién llegado es prender todo de una — hardware *y* red *y* OIDC *y* scrcpy *y*
sin privilegios — chocar una pared, y no tener forma de saber **qué** capa falló. Esta guía es el
antídoto.

> **La regla de oro: sumá una capa a la vez, verificala, y recién ahí seguí. Nunca apiles dos capas
> nuevas en el mismo paso.** Cuando algo se rompa, vas a saber exactamente a qué capa echarle la
> culpa, porque todo lo de abajo ya funcionaba.

Los hitos van del setup más indulgente al más estricto. Empezá permisivo (privilegiado, local, sin
auth) y apretá un eje por paso. Cada hito asume que los anteriores pasan.

---

## Hito 1 — Una instancia que bootea (la base)

**Meta:** crear una sola instancia y ver a Android llegar al launcher en el live preview.

**Armado:** corré el forge en el **modo fácil / privilegiado** — el arranque rápido que no necesita
nada en el host más que Docker (`docker compose -f docker-compose.yml -f docker-compose.prod-privileged.yml up -d --build`;
ver [el README](../README.es.md#levantar-la-app), [`REQUIREMENTS.es.md`](REQUIREMENTS.es.md) y
[`HOWTO.es.md`](HOWTO.es.md)). Es equivalente a root e inseguro por diseño — está bien para una
máquina local de confianza mientras aprendés; lo endurecés en el Hito 6. (El compose por defecto solo
ya es el modo endurecido y necesita un ayudante, así que no arranques por ahí.) Después creá **una**
instancia desde una imagen validada (ver [`KNOWN-COMBINATIONS.es.md`](KNOWN-COMBINATIONS.es.md)),
**privilegiada** (el modo más indulgente; el default privilegiado/no-privilegiado está en Settings —
dejá sin privilegios para el Hito 6). Sin módulos, sin GPU mode, sin OIDC. Entrá a la UI por
**localhost**.

**Verificar:** la instancia bootea al launcher en el live preview y el Doctor está verde en lo básico.

**Si se rompe acá** es la base host/Docker/imagen — ninguna capa de abajo. Arreglá esto antes de
sumar nada.

---

## Hito 2 — Aceleración por hardware (GPU)

**Meta:** la instancia rendea en la GPU del host y (opcional) codifica/decodifica video en hardware.

**Armado:** pasá la instancia a `gpuMode: host` (en NVIDIA además necesita el módulo `venus3d` solo
para bootear). Agregá `hwenc`/`hwdec` solo si querés video por hardware. Fijate qué soporta tu GPU
en el Doctor y en [`KNOWN-COMBINATIONS.es.md`](KNOWN-COMBINATIONS.es.md).

**Verificar:** una app 3D corre fluida; el Doctor muestra el encode/decode que da tu GPU.

**Si se rompe acá** — pantalla negra, congelada o corrupta — es la capa GPU/driver/mode, no la base
(que el Hito 1 ya probó). Ojo con AMD Polaris: hwenc + hwdec a la vez es inestable conocido (ver
[`ROADMAP.md`](ROADMAP.md)); encode solo anda bien.

---

## Hito 3 — scrcpy / el visor expandido

**Meta:** abrir una instancia en scrcpy (o el visor expandido en el navegador).

**Armado:** usá primero el **Probar scrcpy local** del launcher. Si entrás al forge por algo que no
sea `localhost`, además necesitás `adbHost` seteado (ver Hito 4). Tips en
[`SCRCPY-TIPS.es.md`](SCRCPY-TIPS.es.md).

**Verificar:** el test pasa y scrcpy muestra la pantalla en vivo.

**Si se rompe acá** es el camino scrcpy/adb — puertos, `adbHost` — **no** el display, que el Hito 2
ya probó mostrando imagen en el live preview.

---

## Hito 4 — Acceso remoto / red

**Meta:** llegar al forge (y a scrcpy) desde otra máquina.

**Armado:** seteá los `bindHosts` de la instancia y exponé el forge por Tailscale y/o un reverse
proxy (Caddy) con dominio. **Gotcha clave:** un reverse proxy normalmente reenvía solo HTTP — **no**
transporta el puerto adb/scrcpy (TCP crudo). Así que detrás de un proxy, seteá `adbHost` a una
dirección que los clientes alcancen directo por TCP (p. ej. la IP de Tailscale del host), no el
dominio proxeado.

**En un forge bridge/endurecido (Hito 6)**, los bind hosts del propio app **no** toman efecto al
guardar — aplicálos con el botón **"Aplicar y reiniciar el forge"** (un republish que recrea el
contenedor con los puertos publicados nuevos). En modo host-net, en cambio, se aplican al guardar.

**Verificar:** abrí la UI, y después scrcpy, desde una segunda máquina.

**Si se rompe acá** es red/exposición (bind hosts, proxy, `adbHost`), no la app — que los Hitos 1–3
ya probaron en local.

---

## Hito 5 — OIDC / autenticación

**Meta:** entrar con tu proveedor de identidad (Keycloak, etc.) en vez del acceso local/none-mode.

**Armado:** configurá OIDC según [`SECURITY-MODEL.es.md`](SECURITY-MODEL.es.md). La **base de
redirect tiene que coincidir con el origen desde el que entran los usuarios** — el login no va a
ofrecer OIDC desde un origen que no sea la base de redirect configurada.

**Verificar:** logueá de punta a punta desde el origen exacto (dominio/IP) que van a usar tus
usuarios.

**Si se rompe acá** es auth / origen-de-redirect, no el acceso — que el Hito 4 ya probó.

---

## Hito 6 — Endurecimiento: instancias sin privilegios y un forge sin privilegios (al final, a propósito)

**Meta:** correr instancias en el sandbox endurecido, rootless, y sacarle al forge su propia
equivalencia-a-root — lo opuesto del modo fácil en el que arrancaste.

**Armado:** solo cuando todo lo de arriba ande en privilegiado. Dos cambios ligados, ambos apoyados
en el mismo pequeño ayudante privilegiado:
- **Endurecer el forge:** dejá de superponer `docker-compose.prod-privileged.yml` y corré el compose
  por defecto solo (`docker compose up -d`). Ahora el forge es sin privilegios y habla con Docker a
  través de un proxy filtrante — así que primero instalás el ayudante ([`helper/README.md`](../helper/README.md));
  hasta que corra, el check "Docker access" del Doctor falla.
- **Instancias sin privilegios:** cambiá el default privilegiado/no-privilegiado en Settings. El
  mismo ayudante aplica sus límites de cgroup y carga sus perfiles de AppArmor.

Contexto en [`design/70-unprivileged-instances.md`](design/70-unprivileged-instances.md) y
[`design/71-forge-without-root.md`](design/71-forge-without-root.md).

**Por qué último:** el modo privilegiado le da al contenedor "confío en todo". Esa manta satisface
en silencio decenas de contratos implícitos entre Android, el kernel del host, los cgroups y la GPU.
Sin privilegios saca la manta, así que cada uno de esos contratos ahora tiene que cumplirse de
verdad. Eso es una ventaja — el sandbox te audita el setup — pero significa que acá puede aparecer un
problema que antes estaba tapado. Como ya probaste cada capa de abajo en privilegiado, si algo se
rompe al pasar a sin-privilegios sabés que es **este** paso, no uno de los cinco de abajo.

**Si se rompe acá** es la interacción sandbox / kernel-del-host / cgroups. Acá el entorno del host
importa (versión del kernel, cómo está montado cgroup v2). Ver [`TROUBLESHOOTING.es.md`](TROUBLESHOOTING.es.md)
y los docs de diseño de arriba.

---

¿Perdido? Trabajá **hacia abajo**: el hito más bajo que falla es donde está el problema. Todo lo de
arriba es irrelevante hasta que ese esté verde. Más ayuda en [`TROUBLESHOOTING.es.md`](TROUBLESHOOTING.es.md).
