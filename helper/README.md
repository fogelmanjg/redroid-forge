# redroid-forge privileged helper (#71)

The forge's own container is meant to **stop being root-equivalent** on the host (see
[`SECURITY.md`](../SECURITY.md) and issue #71): instead of handing the forge host root, every root
operation it needs is a **named, closed, self-validating op** on this helper, which re-checks every
field itself and never trusts the caller. The set is closed, but it is **not small** — a hardened
forge delegates a fair amount of host work here. The op families, and the host facility each touches:

| op family | what it does on the host |
|-----------|--------------------------|
| `apply-limits` | writes `memory.max` / `memory.swap.max` / `cpuset.cpus` / `cpu.max` on an instance's parent cgroup slice (`redroid-forge-<hex>.slice`), above the instance's own cgroup namespace so it cannot be raised from inside. |
| `load-apparmor` | `apparmor_parser -r` on the two fixed instance profiles. |
| `fwknopd-ensure`, `fw-*` | runs the `fwknopd` SPA daemon and manages the forge's own **iptables** firewall chain (knock-gated ADB, foreign/bypass detection). |
| `launcher-fw-*` | opens/closes/sweeps **iptables** rules for the launcher-test port. |
| `instance-isolation-ensure` | installs the per-forge **iptables** chain that isolates instances on the bridge (GHSA-qvwg / GHSA-7g32 M-02). |
| `kmod-ensure`, `kmod-reload` | `modprobe` / reloads kernel modules (e.g. `mac80211_hwsim` for fake-WiFi). |
| `hwsim-*` | moves `mac80211_hwsim` phys between **network namespaces** (`iw`, `ip`) for per-instance fake-WiFi. |
| `binder-*` | checks/creates **binderfs** nodes under `/dev/binderfs`. |
| `host-sysctl-enforce` | applies the host sysctls instances need. |
| `instance-health-snapshot`, `instance-kill-helpers`, `instance-restart-system-server` | reads host cgroup/proc and signals an instance's processes (#81). |
| `self-update-*`, `forge-republish` | runs `selfUpdate.sh` on the host (git pull / rebuild / recreate the forge, republish on new addresses) — the forge must not do this to itself (it would need the Docker socket). |
| Docker filtering proxy | serves `docker-proxy.sock`; forwards only owned, policy-checked requests to the real Docker socket (see below). |
| `ping` | liveness / protocol version (Doctor). |

It listens on a unix socket (`/run/redroid-forge/helper.sock`, root-owned, `0660`). It imports only
the **pure** path/value helpers from the forge's `instanceCgroup` (no network, no Docker, no backend
state) and **re-validates every field itself** — it never trusts the caller. The slice name must be
`redroid-forge-<hex>`, the limits must be in range, and only the two fixed AppArmor profiles are ever
loaded. Nothing else is accepted.

## Install

**Use `helper/install-helper.sh`.** It is the only supported install path, and it is what makes the
walled posture secure by default (GHSA-xf7j). It:

1. copies the helper to a **root-owned dir outside the forge checkout** (`INSTALL_DIR`, default
   `/opt/redroid-forge-helper`) so a compromised forge cannot rewrite the code root runs (GHSA-7g32
   A-03);
2. generates the hardened systemd unit with your deployment values filled in (narrowed
   `BIND_PREFIXES` that contain **no** forge-writable path, the network allowlist, `ProtectSystem=strict`);
3. merges the walled vars into the forge's `.env` (`REDROID_FORGE_*_VIA_HELPER=1`, the root-owned
   meminfo/asset dirs, `*_MOUNT=/dev/null`) so a plain `docker compose up` binds the **root-owned**
   meminfo + sandbox-asset dirs, not the forge-writable `backend/data/*` dirs that reopened the
   v1.6.12 bind-source TOCTOU (GHSA-pwxr).

```sh
# Node must be installed on the host. SRC_DIR is this checkout (the forge's compose dir).
sudo SRC_DIR="$PWD" NODE_BIN="$(command -v node)" bash helper/install-helper.sh
systemctl status redroid-forge-helper      # should be "listening on /run/redroid-forge/helper.sock"
```

Per-deployment knobs are environment variables to the script (see its header): `INSTALL_DIR`,
`REDROID_FORGE_PROXY_OWNER_ID` (dev vs prod), `REDROID_FORGE_INSTANCE_NETWORK`, `VAAPI_DIR`, and for a
**multi-forge host** `HELPER_ADB_RANGE` + `HELPER_FWKNOP_CHAIN`. Re-run the script to update; the
forge's self-updater re-runs it for you after a `git pull` (it records the args in `.install-env`).

> `redroid-forge-helper.service` in this dir is a **read-only reference** of the unit the script
> generates — do **not** `cp` it into `/etc/systemd/system` and run it by hand. A by-hand install
> leaves the helper running from the forge checkout (forge-writable), which loses the A-03 relocation
> **and** makes the meminfo/sandbox-asset dirs forge-writable again, reopening the GHSA-pwxr TOCTOU.

Without the unit the helper does not start at boot; after a host reboot the socket is unserved until
it is started. Installing it is a required step of the 1.4.0 → prod rollout (issue #84): prod on the
unprivileged + helper model depends on the helper for `apply-limits`, the #81 health snapshot,
AppArmor loading and the per-instance CPU quota.

The forge container reaches the socket through a bind of its directory
(`/run/redroid-forge:/run/redroid-forge`, already in `docker-compose.yml`). No socket → the forge
degrades gracefully: unprivileged instances still boot, but **without** their enforced slice cap, and
Doctor's "Privileged helper" check turns `warn` (or `fail` if an unprivileged instance exists).

**Docker proxy (#71 piece 4).** When the forge runs unprivileged it does NOT get the raw Docker
socket; it talks to `docker-proxy.sock`, which the helper also serves (gated by the
`REDROID_FORGE_DOCKER_PROXY_*` env in the unit). Omitting that block leaves the forge unable to reach
Docker at all (ENOENT on `docker-proxy.sock`) — set it whenever the forge is unprivileged.
`RuntimeDirectoryPreserve=yes` in the unit is **required**: without it systemd recreates
`/run/redroid-forge` (new inode) on every helper restart, breaking the forge's bind mount of that dir
until the forge container is itself restarted.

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
| `REDROID_FORGE_HELPER_ADB_RANGE` | `5555-5595` | the ADB port range THIS helper may gate/open. Give each helper on a multi-forge host a distinct, non-overlapping range. |
| `REDROID_FORGE_HELPER_FWKNOP_CHAIN` | `REDROID_FORGE_FWKNOP_INPUT` | this helper's own fwknopd SPA chain (INPUT). Give each helper on a multi-forge host a DISTINCT name so two fwknopd never manage the same chain. Whole name, ≤28 chars (iptables cap). |
| `REDROID_FORGE_RELEASE_PUBKEY` | *(unset)* | #73: path to an armored GPG public key the self-update tag must be signed by. Unset → UI updates are refused (updating by hand from the checkout still works); `rebuild`/`recreate` are unaffected. |
| `REDROID_FORGE_DOCKER_PROXY_SOCK` | *(unset)* | #71 piece 4: path of the filtering Docker proxy socket the helper serves for the forge. Unset → proxy off (only for a legacy fully-privileged forge). |
| `REDROID_FORGE_DOCKER_REAL_SOCK` | `/var/run/docker.sock` | the real Docker socket the proxy forwards owned, policy-checked requests to. |
| `REDROID_FORGE_DOCKER_PROXY_OWNER_ID` | *(unset)* | the forge's owner id (dev/prod); the proxy scopes every op to containers it owns. |
| `REDROID_FORGE_DOCKER_PROXY_NAME_PREFIXES` | *(unset)* | comma-separated container-name prefixes the proxy allows (e.g. `redroid-,redroid-forge-`). |
| `REDROID_FORGE_DOCKER_PROXY_BIND_PREFIXES` | *(empty = deny-all)* | comma-separated host-path prefixes a create may bind (e.g. `/dev,<repo>`). |
| `REDROID_FORGE_DOCKER_PROXY_VOLUME_PREFIXES` | *(unset)* | comma-separated named-volume prefixes the proxy allows (e.g. `redroid-forge-`). |

## Not in scope here

Creating/removing containers, touching any slice whose name is not `redroid-forge-<hex>`, any
AppArmor profile other than the two fixed ones, or any path the caller names directly. The Docker
filter (#71 piece 4) now IS part of this helper (see `dockerProxy.js` and the proxy env above). The
remaining root operations #71 splits out (the fwknop/firewall piece, kernel modules / netns) are
separate pieces.
