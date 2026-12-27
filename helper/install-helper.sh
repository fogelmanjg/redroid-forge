#!/usr/bin/env bash
# redroid-forge privileged helper installer (#71 / GHSA-7g32 A-03).
#
# Installs the helper to a ROOT-OWNED location OUTSIDE the forge's writable checkout, so a compromised
# forge (or a malicious instance) cannot rewrite the code the root helper runs. The helper stays part
# of this repo (it imports the forge's own pure policy modules, so the two can never disagree on what
# is allowed); this script just copies the pieces it needs -- helper/ + backend/src/lib/ +
# backend/assets/instance-sandbox/ (no npm deps, only Node builtins) -- into INSTALL_DIR and installs
# a hardened systemd unit that runs from there.
#
# It is re-run on every update (idempotent): the forge's self-update git-pulls the checkout, then this
# re-copies the trusted code and restarts the unit, so the running helper never lags the forge's
# policy. The copy source is the git checkout (root/operator-written in the hardened posture, never
# forge-writable), so copying from it is trusted.
#
# Usage (as root):
#   REDROID_FORGE_PROXY_OWNER_ID=dev \
#   NODE_BIN=/home/jgustavo/.nvm/versions/node/v20.20.2/bin/node \
#     helper/install-helper.sh
#
# Env knobs (all optional except where noted; sensible defaults for a single dev forge):
#   SRC_DIR          the checkout to copy FROM          (default: this script's repo root)
#   INSTALL_DIR      root-owned install target          (default: /opt/redroid-forge-helper)
#   UNIT_NAME        systemd unit file name             (default: redroid-forge-helper.service)
#   NODE_BIN         absolute node path                 (default: `command -v node`)
#   REDROID_FORGE_PROXY_OWNER_ID   forge owner id (dev/prod)          (default: dev)
#   REDROID_FORGE_INSTANCE_NETWORK the forge's instance network name  (default: redroid-forge-net)
#   VAAPI_DIR        the VA-API helper socket dir under /dev          (default: /dev/vaapi-helper)
#   BIND_DATA_DIR    the forge data dir holding per-instance binds    (default: SRC_DIR/backend/data)
#   HELPER_ADB_RANGE / HELPER_FWKNOP_CHAIN   multi-forge knobs (optional; omitted if unset)
#   NO_RESTART=1     install the files + unit but do not restart (for staged rollouts)
set -euo pipefail

die() { echo "install-helper: $*" >&2; exit 1; }
[ "$(id -u)" = "0" ] || die "run as root (sudo)"

SRC_DIR="${SRC_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
INSTALL_DIR="${INSTALL_DIR:-/opt/redroid-forge-helper}"
UNIT_NAME="${UNIT_NAME:-redroid-forge-helper.service}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
OWNER_ID="${REDROID_FORGE_PROXY_OWNER_ID:-dev}"
INSTANCE_NETWORK="${REDROID_FORGE_INSTANCE_NETWORK:-redroid-forge-net}"
VAAPI_DIR="${VAAPI_DIR:-/dev/vaapi-helper}"
BIND_DATA_DIR="${BIND_DATA_DIR:-$SRC_DIR/backend/data}"
# GHSA-pwxr: the per-instance meminfo file is bind-mounted RW into instances, so its dir MUST be
# root-owned (not forge-writable) or a compromised forge could plant a symlink there and win a
# TOCTOU against Docker's mount-time re-resolution. Under RuntimeDirectory=redroid-forge (tmpfs,
# root-owned); the helper writes it, the forge only names the path in the bind.
MEMINFO_DIR="${MEMINFO_DIR:-/run/redroid-forge/meminfo}"
# GHSA-89hw G-01: per-instance /system overlay payloads (gapps, arm-translation, ...) are assembled by
# the forge under this root and bind-mounted :ro into the instance at the same host path, so the proxy
# must allow binds under it or walled create 403s ("not under an allowed prefix") -- which made the two
# flagship BYO modules uninstallable in walled mode. Must MATCH docker-compose.yml's REDROID_FORGE_PAYLOAD_ROOT
# (default ${PWD}/backend/data/payloads == $BIND_DATA_DIR/payloads). Unlike meminfo this dir IS forge-
# writable, but allowing it does not reintroduce the GHSA-pwxr TOCTOU: the helper's dockerProxy
# bindSymlinkEscape realpath-resolves every bind source and re-checks it is still under an allowed
# prefix, so a planted symlink (payloads/x -> /etc) resolves outside the allowlist and is refused.
PAYLOAD_ROOT="${REDROID_FORGE_PAYLOAD_ROOT:-$BIND_DATA_DIR/payloads}"

[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "NODE_BIN is not an executable node path (got '$NODE_BIN'); set NODE_BIN="
[ -f "$SRC_DIR/helper/redroid-forge-helper.js" ] || die "SRC_DIR '$SRC_DIR' is not a redroid-forge checkout"
[ -f "$SRC_DIR/backend/assets/instance-sandbox/redroid-forge-instance.seccomp.json" ] || die "instance sandbox assets missing under SRC_DIR"

# The only host paths a legitimate instance binds (GHSA-7g32 A-03/A-04): binder nodes, the VA-API
# socket dir, the sandbox assets, and the root-owned meminfo dir. Deliberately NOT /dev (too broad)
# and NOT the checkout root (its helper/ + backend/src/ are the code the root helper runs).
# GHSA-pwxr: both the meminfo dir and the sandbox-assets dir are now ROOT-OWNED (not the old
# forge-writable backend/data subdirs -- a writable bind source is a TOCTOU-able symlink escape).
# sandbox assets live in the helper's own install dir (wait-init.sh + sandbox-prepare.sh copied here, busybox uploaded by the
# forge from its image via the sandbox-asset-ensure op); meminfo is MEMINFO_DIR under RuntimeDirectory.
# Binder bind sources (GHSA-h4xf L-02): binderfs hosts bind nodes under /dev/binderfs/ (one dir prefix
# covers every slot). Legacy-binder hosts (e.g. Debian: binder_linux devices=binder,hwbinder,vndbinder --
# see backend/src/lib/binder.js, which supports and documents this) bind /dev/binder{,N}, /dev/hwbinder{,N},
# /dev/vndbinder{,N} directly under /dev. The proxy matches prefixes at a path boundary (a===prefix ||
# a startsWith prefix+'/'), so a family prefix like /dev/binder does NOT cover /dev/binder1 -- and /dev is
# too broad. So on a legacy host we ENUMERATE the actual binder nodes present and allow each exactly.
# Detect legacy the same way binder.js does (no binderfs control node). Override with BINDER_BIND_PREFIXES.
BINDER_BIND_PREFIXES="${BINDER_BIND_PREFIXES:-}"
if [ -z "$BINDER_BIND_PREFIXES" ]; then
  if [ -e /dev/binderfs/binder-control ]; then
    BINDER_BIND_PREFIXES="/dev/binderfs/"
  else
    # legacy binder: add each existing node exactly (never a broad /dev). A later `devices=` extension
    # needs a reboot anyway; re-run this installer afterwards to pick up the new nodes.
    for _n in /dev/binder /dev/hwbinder /dev/vndbinder /dev/binder[0-9]* /dev/hwbinder[0-9]* /dev/vndbinder[0-9]*; do
      [ -e "$_n" ] && BINDER_BIND_PREFIXES="${BINDER_BIND_PREFIXES:+$BINDER_BIND_PREFIXES,}$_n"
    done
    [ -n "$BINDER_BIND_PREFIXES" ] || echo "install-helper: WARNING no binder nodes found (/dev/binder*, /dev/binderfs) -- unprivileged instance creation will 403 until binder is set up (see backend/scripts/binder-devices.js)" >&2
  fi
fi
BIND_PREFIXES="${BINDER_BIND_PREFIXES},${VAAPI_DIR},${INSTALL_DIR}/backend/assets/instance-sandbox,${MEMINFO_DIR},${PAYLOAD_ROOT}"

echo "install-helper: SRC_DIR=$SRC_DIR -> INSTALL_DIR=$INSTALL_DIR (unit=$UNIT_NAME, owner=$OWNER_ID)"

# 1. Copy the trusted code atomically: build a staging dir, then swap it in. Preserve the helper/ +
#    backend/ layout so the helper's `require('../backend/src/lib/..')` resolves inside INSTALL_DIR.
STAGE="${INSTALL_DIR}.new.$$"
rm -rf "$STAGE"
mkdir -p "$STAGE/helper" "$STAGE/backend/src/lib" "$STAGE/backend/assets"
cp -a "$SRC_DIR/helper/." "$STAGE/helper/"
cp -a "$SRC_DIR/backend/src/lib/." "$STAGE/backend/src/lib/"
cp -a "$SRC_DIR/backend/assets/instance-sandbox" "$STAGE/backend/assets/"
# the helper's writable state dir travels with the install (under INSTALL_DIR, which is in the unit
# ReadWritePaths): used by the fwknop daemon (helper/state/fwknop). The forge-republish ports-override
# lives under backend/data/self-update instead (also writable; see helper/forgeRepublishHost.js).
mkdir -p "$STAGE/helper/state"
# never ship the installer's own copy of test material or node_modules (there are none, but be safe).
rm -rf "$STAGE/helper/"*.test.js "$STAGE/backend/src/lib/"*.test.js 2>/dev/null || true
# GHSA-pwxr: the forge-uploaded busybox (sandbox-asset-ensure) lives in the install dir, NOT the
# checkout, so a plain code refresh would drop it until the next instance create re-uploads it -- and
# a restart of an EXISTING instance in between would fail on the now-missing :ro bind source. Carry it
# across the swap. If the pinned busybox later changes, the next create's hash probe re-uploads it.
if [ -f "$INSTALL_DIR/backend/assets/instance-sandbox/busybox" ]; then
  cp -a "$INSTALL_DIR/backend/assets/instance-sandbox/busybox" "$STAGE/backend/assets/instance-sandbox/busybox"
fi
chown -R root:root "$STAGE"
find "$STAGE" -type d -exec chmod 0755 {} +
find "$STAGE" -type f -exec chmod 0644 {} +
# the static busybox must stay executable (the instance entrypoint runs it); the blanket 0644 above
# would strip +x.
[ -f "$STAGE/backend/assets/instance-sandbox/busybox" ] && chmod 0755 "$STAGE/backend/assets/instance-sandbox/busybox"
chmod 0700 "$STAGE/helper/state"

if [ -d "$INSTALL_DIR" ]; then rm -rf "${INSTALL_DIR}.old"; mv "$INSTALL_DIR" "${INSTALL_DIR}.old"; fi
mv "$STAGE" "$INSTALL_DIR"
rm -rf "${INSTALL_DIR}.old"
echo "install-helper: code installed at $INSTALL_DIR (root-owned, read-only to the forge)"

# 2. Generate the hardened unit. ProtectSystem=strict makes the whole fs read-only except the few
#    ReadWritePaths; INSTALL_DIR is writable only so this same script (run by the self-updater) can
#    refresh the code -- the FORGE cannot reach it (root-owned, not mounted into the forge container).
APPARMOR_DIR="$INSTALL_DIR/backend/assets/instance-sandbox"
SELF_UPDATE_DIR="$BIND_DATA_DIR/self-update"
UNIT_PATH="/etc/systemd/system/$UNIT_NAME"

# L-01 (GHSA-3ch8): with ProtectSystem=strict, systemd refuses to start the unit if any ReadWritePaths
# target is missing -- and on a fresh checkout backend/data/ holds only .gitkeep, so self-update/ does not
# exist and the helper crash-loops (status=226/NAMESPACE). Create it now. It is SHARED (the forge writes
# running.json and reads the logs; the helper writes the .log), so give it the forge data dir's owner, not
# root -- otherwise the forge cannot write running.json.
mkdir -p "$SELF_UPDATE_DIR"
chown --reference="$BIND_DATA_DIR" "$SELF_UPDATE_DIR" 2>/dev/null || true

extra_env=""
[ -n "${HELPER_ADB_RANGE:-}" ]   && extra_env+="Environment=REDROID_FORGE_HELPER_ADB_RANGE=${HELPER_ADB_RANGE}"$'\n'
[ -n "${HELPER_FWKNOP_CHAIN:-}" ] && extra_env+="Environment=REDROID_FORGE_HELPER_FWKNOP_CHAIN=${HELPER_FWKNOP_CHAIN}"$'\n'

if [ -f "$UNIT_PATH" ]; then cp -a "$UNIT_PATH" "${UNIT_PATH}.bak-$(date +%Y%m%d-%H%M%S)"; fi

cat > "$UNIT_PATH" <<UNIT
# redroid-forge privileged helper (#71). GENERATED by helper/install-helper.sh -- edit that, re-run.
# Runs from a ROOT-OWNED copy outside the forge checkout (GHSA-7g32 A-03), hardened with
# ProtectSystem=strict. See helper/README.md.
[Unit]
Description=redroid-forge privileged helper ($OWNER_ID) -- cgroup/apparmor/health + Docker filtering proxy
Documentation=https://github.com/fogelmanjg/redroid-forge/blob/main/helper/README.md
After=local-fs.target docker.service
Wants=docker.service

[Service]
Type=simple
Environment=REDROID_FORGE_HELPER_SOCK=/run/redroid-forge/helper.sock
Environment=REDROID_FORGE_HELPER_APPARMOR_DIR=$APPARMOR_DIR
Environment=REDROID_FORGE_DOCKER_PROXY_SOCK=/run/redroid-forge/docker-proxy.sock
Environment=REDROID_FORGE_DOCKER_REAL_SOCK=/var/run/docker.sock
Environment=REDROID_FORGE_DOCKER_PROXY_OWNER_ID=$OWNER_ID
Environment=REDROID_FORGE_DOCKER_PROXY_NAME_PREFIXES=redroid-,redroid-forge-
Environment=REDROID_FORGE_DOCKER_PROXY_BIND_PREFIXES=$BIND_PREFIXES
Environment=REDROID_FORGE_DOCKER_PROXY_VOLUME_PREFIXES=redroid-forge-
Environment=REDROID_FORGE_DOCKER_PROXY_NETWORKS=$INSTANCE_NETWORK
Environment=REDROID_FORGE_INSTANCE_NETWORK=$INSTANCE_NETWORK
# GHSA-pwxr: where the helper writes each instance's meminfo (root-owned; the forge's
# REDROID_FORGE_MEMINFO_FIX_DIR must point at the SAME host path for the bind to resolve).
Environment=REDROID_FORGE_HELPER_MEMINFO_DIR=$MEMINFO_DIR
# Lets selfUpdate.sh find and re-run this installer after a git pull (self-describing .install-env).
Environment=REDROID_FORGE_HELPER_INSTALL_DIR=$INSTALL_DIR
Environment=REDROID_FORGE_HELPER_UNIT=$UNIT_NAME
${extra_env}ExecStart=$NODE_BIN $INSTALL_DIR/helper/redroid-forge-helper.js
Restart=on-failure
RestartSec=2
User=root
RuntimeDirectory=redroid-forge
RuntimeDirectoryMode=0750
RuntimeDirectoryPreserve=yes
NoNewPrivileges=true
PrivateNetwork=false
ProtectSystem=strict
ProtectHome=read-only
# Writable: the helper's own state (ports override), the forge's self-update log dir, and INSTALL_DIR
# itself so the self-updater can refresh the code. ProtectControlGroups=false keeps /sys/fs/cgroup
# writable (the slice-ceiling op needs it). apparmor_parser writes securityfs under /sys, unaffected.
ReadWritePaths=$INSTALL_DIR $SELF_UPDATE_DIR
ProtectControlGroups=false
RestrictAddressFamilies=AF_UNIX AF_NETLINK

[Install]
WantedBy=multi-user.target
UNIT

echo "install-helper: unit written to $UNIT_PATH"
echo "install-helper:   BIND_PREFIXES=$BIND_PREFIXES"

# C-01 (GHSA-xf7j): make the SECURE walled config what following the docs produces. The walled forge
# is "install the helper, then `docker compose up`"; with the *_VIA_HELPER flags unset, docker-compose.yml
# writes and binds the forge-writable backend/data/{meminfo-fix,sandbox-assets} -- reopening the v1.6.12
# bind-source TOCTOU (GHSA-pwxr). Merge the walled vars into the forge's .env (idempotent, inside a
# managed block that is rewritten each run) so a plain `docker compose up` reads the root-owned paths.
# Point them at the helper's root-owned dirs; *_MOUNT=/dev/null drops the forge-writable mounts.
FORGE_ENV="${FORGE_ENV:-$SRC_DIR/.env}"
if [ -f "$SRC_DIR/docker-compose.yml" ] && [ "${SKIP_ENV_MERGE:-}" != "1" ]; then
  BEGIN="# >>> redroid-forge walled (managed by install-helper.sh -- edit install-helper.sh, re-run) >>>"
  END="# <<< redroid-forge walled <<<"
  touch "$FORGE_ENV"
  tmp_env="$(mktemp)"
  awk -v b="$BEGIN" -v e="$END" '$0==b{skip=1} skip&&$0==e{skip=0;next} !skip{print}' "$FORGE_ENV" > "$tmp_env"
  # hwenc VA-API render node: a walled forge is containerised with NO /dev/dri bind, so the VA-API
  # sidecar must be TOLD the host render node via REDROID_FORGE_DRM_NODE or hwenc silently will not
  # boot (seen 27/12). This installer runs as root ON THE HOST, so it can see /dev/dri -- auto-detect
  # it when the user has not set it themselves (anywhere in .env, so an explicit value outside the
  # managed block is respected) and there is EXACTLY ONE render node (unambiguous; multi-GPU is left
  # for the user, matching the single-GPU assumption in unprivilegedLifecycle.js).
  drm_node_line=""
  if ! grep -q '^[[:space:]]*REDROID_FORGE_DRM_NODE=' "$tmp_env"; then
    _drm_nodes="$(ls -1 /dev/dri/renderD* 2>/dev/null)"
    _drm_count="$(printf '%s\n' "$_drm_nodes" | grep -c .)"
    if [ "$_drm_count" = "1" ]; then
      drm_node_line="REDROID_FORGE_DRM_NODE=$_drm_nodes"
      echo "install-helper: auto-set $drm_node_line (hwenc VA-API host render node)"
    elif [ "$_drm_count" -gt 1 ]; then
      echo "install-helper: $_drm_count render nodes found ($(printf '%s' "$_drm_nodes" | tr '\n' ' ')) -- set REDROID_FORGE_DRM_NODE in .env to pick one for hwenc" >&2
    fi
  fi
  {
    cat "$tmp_env"
    echo "$BEGIN"
    echo "REDROID_FORGE_MEMINFO_VIA_HELPER=1"
    echo "REDROID_FORGE_SANDBOX_ASSETS_VIA_HELPER=1"
    echo "REDROID_FORGE_MEMINFO_FIX_DIR=$MEMINFO_DIR"
    echo "REDROID_FORGE_MEMINFO_MOUNT=/dev/null"
    echo "REDROID_FORGE_SANDBOX_ASSET_DIR_HOST=$APPARMOR_DIR"
    echo "REDROID_FORGE_SANDBOX_ASSET_MOUNT=/dev/null"
    echo "REDROID_FORGE_BUSYBOX=$APPARMOR_DIR/busybox"
    [ -n "$drm_node_line" ] && echo "$drm_node_line"
    echo "$END"
  } > "$FORGE_ENV"
  rm -f "$tmp_env"
  OWNER="$(stat -c '%U:%G' "$SRC_DIR" 2>/dev/null || echo root:root)"
  chown "$OWNER" "$FORGE_ENV" 2>/dev/null || true
  chmod 0600 "$FORGE_ENV"
  echo "install-helper: walled env merged into $FORGE_ENV (secure-by-default: docker compose up reads the root-owned paths)"
else
  echo "install-helper: no docker-compose.yml in SRC_DIR (or SKIP_ENV_MERGE=1) -- set the walled *_VIA_HELPER vars yourself" >&2
fi

# Self-describing reinstall params, so the forge's self-update can re-run THIS installer identically
# after a git pull (helper/selfUpdate.sh refresh_helper), refreshing the trusted code + restarting.
cat > "$INSTALL_DIR/.install-env" <<ENV
SRC_DIR='$SRC_DIR'
INSTALL_DIR='$INSTALL_DIR'
UNIT_NAME='$UNIT_NAME'
NODE_BIN='$NODE_BIN'
REDROID_FORGE_PROXY_OWNER_ID='$OWNER_ID'
REDROID_FORGE_INSTANCE_NETWORK='$INSTANCE_NETWORK'
VAAPI_DIR='$VAAPI_DIR'
BIND_DATA_DIR='$BIND_DATA_DIR'
MEMINFO_DIR='$MEMINFO_DIR'
HELPER_ADB_RANGE='${HELPER_ADB_RANGE:-}'
HELPER_FWKNOP_CHAIN='${HELPER_FWKNOP_CHAIN:-}'
ENV
chmod 0600 "$INSTALL_DIR/.install-env"

systemctl daemon-reload
if [ "${NO_RESTART:-}" = "1" ]; then
  echo "install-helper: NO_RESTART=1 -- not restarting; run: systemctl restart $UNIT_NAME"
  exit 0
fi
systemctl enable "$UNIT_NAME" >/dev/null 2>&1 || true
systemctl restart "$UNIT_NAME"
sleep 1
if systemctl is-active --quiet "$UNIT_NAME"; then
  echo "install-helper: $UNIT_NAME is active"
else
  echo "install-helper: WARNING $UNIT_NAME is not active -- check: journalctl -u $UNIT_NAME -n50" >&2
  exit 1
fi
