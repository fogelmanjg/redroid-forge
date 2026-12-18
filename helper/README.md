# redroid-forge privileged helper (#71)

The forge's own container is meant to **stop being root-equivalent** on the host (see
[`SECURITY.md`](../SECURITY.md) and issue #71). The root operations it genuinely needs are split
out into small, separate pieces that accept only a **closed** list of operations and validate every
one again on their side. This is that piece for the two root operations an **unprivileged instance**
(#70) needs the host for:

| op | what it does |
|----|--------------|
| `apply-limits` | writes the real `memory.max` / `memory.swap.max` / `cpuset.cpus` on an instance's parent cgroup slice (`redroid-forge-<hex>.slice`), which lives above the instance's own cgroup namespace so it cannot be raised from inside. The forge's container sees `/sys/fs/cgroup` read-only; this helper, on the host, writes it. |
| `load-apparmor` | `apparmor_parser -r` on the two instance profiles, so a container can be created referencing them by name. |
| `ping` | liveness / protocol version (used by Doctor). |

It listens on a unix socket (`/run/redroid-forge/helper.sock`, root-owned, `0660`). It imports only
the **pure** path/value helpers from the forge's `instanceCgroup` (no network, no Docker, no backend
state) and **re-validates every field itself** — it never trusts the caller. The slice name must be
`redroid-forge-<hex>`, the limits must be in range, and only the two fixed AppArmor profiles are ever
loaded. Nothing else is accepted.

## Install

`redroid-forge-helper.service` is a **template**. Before copying it, set the three deployment-specific
values it documents at the top:

- **`<REPO>`** — the absolute path to this checkout on the host (the two `/opt/redroid-forge` paths in
  the unit). The helper and the forge share the same checkout.
- **node** — `ExecStart` needs an absolute node path. Distro node is `/usr/bin/node`; an nvm install
  is e.g. `/home/<user>/.nvm/versions/node/<ver>/bin/node` (`command -v node`).
- **`ProtectHome`** — if the checkout lives **under `/home`** (dev checkouts usually do),
  `ProtectHome=true` would hide it and the helper would fail to start. The template ships
  `ProtectHome=read-only` + a `ReadWritePaths` for `helper/state` (the only dir the helper writes
  under the repo). Point `ReadWritePaths` at `<REPO>/helper/state`.

```sh
# Node must be installed on the host; the helper and the forge share this repo.
sudo cp helper/redroid-forge-helper.service /etc/systemd/system/
# ...edit the copy's <REPO>/node/ReadWritePaths values...
sudo systemctl daemon-reload
sudo systemctl enable --now redroid-forge-helper
systemctl status redroid-forge-helper      # should be "listening on /run/redroid-forge/helper.sock"
```

Without the unit the helper does not start at boot; after a host reboot the socket is unserved until
it is started. Installing this unit is a required step of the 1.4.0 → prod rollout (issue #84): prod
on the unprivileged + helper model depends on the helper for `apply-limits`, the #81 health snapshot,
AppArmor loading and the per-instance CPU quota.

The forge container reaches the socket through a bind of its directory
(`/run/redroid-forge:/run/redroid-forge`, already in `docker-compose.yml`). No socket → the forge
degrades gracefully: unprivileged instances still boot, but **without** their enforced slice cap, and
Doctor's "Privileged helper" check turns `warn` (or `fail` if an unprivileged instance exists).

## Run by hand (dev)

```sh
REDROID_FORGE_HELPER_APPARMOR_DIR=$PWD/backend/assets/instance-sandbox \
  sudo -E node helper/redroid-forge-helper.js
```

## Environment

| var | default | meaning |
|-----|---------|---------|
| `REDROID_FORGE_HELPER_SOCK` | `/run/redroid-forge/helper.sock` | socket path (must match the forge's `REDROID_FORGE_HELPER_SOCK` and the bind mount). |
| `REDROID_FORGE_HELPER_APPARMOR_DIR` | `<repo>/backend/assets/instance-sandbox` | where the two instance AppArmor profiles live on the host. |
| `REDROID_FORGE_RELEASE_PUBKEY` | *(unset)* | #73: path to an armored GPG public key the self-update tag must be signed by. Unset → UI updates are refused (updating by hand from the checkout still works); `rebuild`/`recreate` are unaffected. |

## Not in scope here

Creating/removing containers, touching any slice whose name is not `redroid-forge-<hex>`, any
AppArmor profile other than the two fixed ones, or any path the caller names directly. The other
root operations #71 splits out (the Docker filter, the fwknop/firewall piece, kernel modules /
netns) are separate pieces.
