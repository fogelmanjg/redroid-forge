# Qué versión usar y cómo pasarse

**Idiomas:** [English](MIGRATING.md) | Español

redroid-forge tiene dos líneas. Cada una maneja un solo tipo de instancia:

| Línea | Instancias | Cuándo elegirla |
|---|---|---|
| **1.7.x** | Solo privilegiadas | Querés la instalación simple, o 3D en NVIDIA. La máquina es tuya y confiás en lo que corre: una instancia tiene acceso equivalente a root en el host. |
| **2.0.x** | Solo walled (sin privilegios) | Querés instancias aisladas del host. Necesita un helper instalado como servicio del sistema. |

**Mezclar los dos tipos en una misma forge no está soportado.** Si necesitás los dos, instalá dos forges,
cada una en su carpeta, con sus datos y sus puertos.

## No hay actualización directa

Pasar de 1.0-1.6 a 1.7 o 2.0, o entre 1.7 y 2.0, es una migración: instalás la forge nueva al lado de la
vieja y movés cada instancia con un backup. Desde la 1.7, *Chequear actualizaciones* solo
ofrece versiones de la línea que ya tenés. Si una forge 1.6 o anterior te ofrece la 1.7 o la 2.0, no actualices
desde ahí: seguí esta guía.

| Tenés | A 1.7 | A 2.0 |
|---|---|---|
| Instancia privilegiada (cualquier 1.x) | Backup y restaurar | Backup y restaurar |
| Instancia unprivileged (1.3-1.6) | Backup y restaurar | Backup y restaurar |
| Instancia walled (2.0) | Backup y restaurar | - |
| Forge con los dos tipos | Dos forges | Dos forges |

- **Se conserva:** todo lo que hay dentro de Android: apps, cuentas, archivos, ajustes.
- **Se configura de nuevo:** módulos, límites, pantalla, red y puertos ADB, usuarios, tokens de API.
- **No se puede:** restaurar en otra versión de Android.

## Paso a paso

El ejemplo parte de una forge 1.5 con los dos tipos de instancia.

1. **Decidí a dónde va cada instancia**: 1.7 o 2.0.

2. **Hacé el backup de cada una en la forge vieja.** Primero detenela, después *Backup*. Desde ahí dejala
   apagada. Los archivos quedan en `backend/data/backups`, salvo que hayas cambiado la carpeta.

3. **Instalá la forge nueva en otra carpeta.** En su `.env` poné valores que la vieja no use:

   ```bash
   git clone https://github.com/fogelmanjg/redroid-forge.git redroid-forge-17
   cd redroid-forge-17
   git checkout <tag>          # un tag v1.7.x o v2.0.x
   cp .env.example .env
   ```

   ```
   PORT=8090
   CONTAINER_NAME=redroid-forge-17
   ADB_PORT_START=5600
   ADB_PORT_END=5640
   ```

   Levantala como indica el README de esa versión.

4. **Copiá los backups, cada uno con su `.json`.** Sin ese archivo la forge nueva no puede saber si el backup
   corresponde a la instancia.

   ```bash
   sudo mkdir -p backend/data/backups
   sudo cp ../redroid-forge/backend/data/backups/<archivo>.tar.gz* backend/data/backups/
   ```

5. **Creá la instancia** con la misma imagen de Android y los mismos módulos. En la misma máquina necesita
   un nombre distinto al de la vieja. Cambiar el modo 3D no es problema.

6. **Detenela y restaurá** el backup desde su menú. Después prendela y revisá que esté todo.

7. **Borrá la vieja** recién entonces. No prendas las dos a la vez: comparten la misma identidad de Google.

### Backups en la 2.0.0-beta.2

En las versiones 1.6.10 a 2.0.0-beta.2 con el helper instalado por `install-helper.sh`, el backup y la
restauración fallan con `is not under an allowed prefix`. Hasta que se corrija, agregá la carpeta al servicio
del helper (`/etc/systemd/system/redroid-forge-helper.service`), al final de la línea que empieza con
`Environment=REDROID_FORGE_DOCKER_PROXY_BIND_PREFIXES=`:

```
,/ruta/a/redroid-forge/backend/data/backups
```

```bash
sudo systemctl daemon-reload
sudo systemctl restart redroid-forge-helper
```

Volver a correr `install-helper.sh` borra el cambio.

## Si ya instalaste la 1.7 encima de una forge vieja

Las instancias privilegiadas siguen andando. Las unprivileged figuran como **No soportada acá**: se pueden
detener, respaldar y borrar, no arrancar ni modificar. Sus datos están intactos: seguí los pasos de arriba
desde el backup.

## Qué se probó

31/12/2026, Debian 13, Android 15, con un juego instalado, un archivo y un ajuste del sistema como datos de
control:

| Desde | Hacia | Resultado |
|---|---|---|
| 1.5.0, privilegiada, 3D por software | 1.7, 3D de NVIDIA | Todo está |
| 1.5.0, privilegiada | 2.0.0-beta.2, walled | Todo está, con la carpeta agregada como arriba |
| 2.0.0-beta.2, walled | 1.7, privilegiada | Todo está |
| 1.5.0 con los dos tipos | 1.7 instalada encima | La privilegiada anda, la unprivileged queda bloqueada |

También se pasó una instancia con GApps de la 2.0.0-beta.1 a la 1.7: llegaron la app, sus datos y la cuenta de
Google. Su archivo se hizo a mano desde el volumen, no con el botón de backup.

Sin probar: un backup hecho en una instancia unprivileged de 1.3-1.6.
