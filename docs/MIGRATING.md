# Which version to use, and how to move to it

**Languages:** English | [Español](MIGRATING.es.md)

redroid-forge has two lines. Each one handles a single kind of instance:

| Line | Instances | Choose it when |
|---|---|---|
| **1.7.x** | Privileged only | You want the simple setup, or 3D on NVIDIA. The machine is yours and you trust what runs in it: an instance has root-equivalent access to the host. |
| **2.0.x** | Walled (unprivileged) only | You want instances isolated from the host. Needs a helper installed as a system service. |

**Mixing both kinds in one forge is not supported.** If you need both, install two forges, each in its own
folder with its own data and ports.

## There is no direct update

Going from 1.0-1.6 to 1.7 or 2.0, or between 1.7 and 2.0, is a migration: you install the new forge next to
the old one and move each instance with a backup. From 1.7 on, *Check for updates*
only offers versions of the line you already have. If a 1.6 or older forge offers you 1.7 or 2.0, do not
update from there: follow this guide.

| You have | To 1.7 | To 2.0 |
|---|---|---|
| Privileged instance (any 1.x) | Backup and restore | Backup and restore |
| Unprivileged instance (1.3-1.6) | Backup and restore | Backup and restore |
| Walled instance (2.0) | Backup and restore | - |
| Forge with both kinds | Two forges | Two forges |

- **Kept:** everything inside Android: apps, accounts, files, settings.
- **Set up again:** modules, limits, screen, network and ADB ports, users, API tokens.
- **Not possible:** restoring onto a different Android version.

## Step by step

This example has a 1.5 forge with both kinds of instance.

1. **Decide where each instance goes**: 1.7 or 2.0.

2. **Back up each one in the old forge.** Stop it first, then *Backup*. Leave it stopped from here on.
   The files are in `backend/data/backups` unless you changed the folder.

3. **Install the new forge in another folder.** In its `.env` set values the old one does not use:

   ```bash
   git clone https://github.com/fogelmanjg/redroid-forge.git redroid-forge-17
   cd redroid-forge-17
   git checkout <tag>          # a v1.7.x or v2.0.x tag
   cp .env.example .env
   ```

   ```
   PORT=8090
   CONTAINER_NAME=redroid-forge-17
   ADB_PORT_START=5600
   ADB_PORT_END=5640
   ```

   Start it as the README of that version says.

4. **Copy the backups, each with its `.json`.** Without that file the new forge cannot tell whether the
   backup fits the instance.

   ```bash
   sudo mkdir -p backend/data/backups
   sudo cp ../redroid-forge/backend/data/backups/<file>.tar.gz* backend/data/backups/
   ```

5. **Create the instance** with the same Android image and the same modules. On the same machine it needs
   a different name than the old one. Changing the 3D mode is fine.

6. **Stop it and restore** the backup from its menu. Then start it and check that everything is there.

7. **Delete the old one** only after that. Do not run both at the same time: they share the same Google
   identity.

### Backups in 2.0.0-beta.2

In versions from 1.6.10 to 2.0.0-beta.2 with the helper installed by `install-helper.sh`, backup and restore
fail with `is not under an allowed prefix`. Until it is fixed, add the folder to the helper's service
(`/etc/systemd/system/redroid-forge-helper.service`), at the end of the line that starts with
`Environment=REDROID_FORGE_DOCKER_PROXY_BIND_PREFIXES=`:

```
,/path/to/redroid-forge/backend/data/backups
```

```bash
sudo systemctl daemon-reload
sudo systemctl restart redroid-forge-helper
```

Running `install-helper.sh` again removes the change.

## If you already installed 1.7 over an older forge

Privileged instances keep working. Unprivileged ones are listed as **Not supported here**: they can be
stopped, backed up and deleted, not started or changed. Their data is untouched, so follow the steps above
from the backup on.

## What was tested

31/12/2026, Debian 13, Android 15, with a game installed, a file and a system setting as the data to check:

| From | To | Result |
|---|---|---|
| 1.5.0, privileged, software 3D | 1.7, NVIDIA 3D | All there |
| 1.5.0, privileged | 2.0.0-beta.2, walled | All there, with the folder added as above |
| 2.0.0-beta.2, walled | 1.7, privileged | All there |
| 1.5.0 with both kinds | 1.7 installed on top | Privileged one works, unprivileged one blocked |

An instance with GApps was moved from 2.0.0-beta.1 to 1.7: the app, its data and the Google account came along.
Its archive was made by hand from the volume, not with the Backup button.

Not tested: a backup made on a 1.3-1.6 unprivileged instance.
