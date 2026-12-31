#!/usr/bin/env bash
# Downloads what the optional modules need on this host and points .env at it.
#
#   scripts/setup-modules.sh wifi      fake WiFi (wifi-interno)
#   scripts/setup-modules.sh hwenc     video encode/decode on AMD and Intel (hwenc, hwdec)
#   scripts/setup-modules.sh nvidia    3D, video encode and decode on NVIDIA (gl-nvidia, nvenc, nvdec)
#   scripts/setup-modules.sh check     only says what is installed
#
# Several can be given at once. Running it again only does what is missing. Every download has a
# fixed version and is verified. Modules stay off: each one still asks for its contract in the UI.
#
# "nvidia" also installs three system services that use the graphics card, for which it asks for
# sudo. --no-services skips them.
set -euo pipefail

# --- Pinned versions. Change the URL and the checksum together. ---
GH=${SETUP_GH:-https://github.com/fogelmanjg}
# name | .env variable | version folder | URL | sha256
ARTIFACTS="
wifi|REDROID_FORGE_HWSIM_OVERLAY_DIR|v0.1.0|$GH/redroid-wifi-patches/releases/download/v0.1.0/redroid-wifi-hwsim-overlay-v0.1.0.tar.gz|789d64bd67f57681f82f2f620f3d02bd0581a057a132224aeacd0d0081997102
codec2|REDROID_CODEC2_ARTIFACTS_DIR|v0.4.0|$GH/redroid-hwenc/releases/download/v0.4.0/redroid-hwenc-vaapi-artifacts-v0.4.0.tar.gz|02aa0fb032e3593db2142931164cd43f5b96254075f37d0cbc277918121aef74
gl-nvidia|REDROID_GL_NVIDIA_ARTIFACTS_DIR|v1.2.1|$GH/redroid-nvidia/releases/download/v1.2.1/redroid-gl-nvidia-artifacts-v1.2.1.tar.gz|74ca8b7d3c063be9700246eb83c1fde2ac9a51ea0ee6573f3c0d6eaf26f34306
nvenc|REDROID_NVENC_ARTIFACTS_DIR|v1.2.2|$GH/redroid-nvidia/releases/download/v1.2.2/redroid-nvenc-artifacts-v1.2.2.tar.gz|7e64a05cb4643f1a109e747df35514bafdfce6c2f3a11e6612c347975fcc03e1
"
NVIDIA_TAG=v1.2.2
NVIDIA_COMMIT=bff585a3880244c1a42fb583d7d0f6cf752b1d41

REPO=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
ENV_FILE=${SETUP_ENV_FILE:-$REPO/.env}
DEST=${SETUP_DEST:-$REPO/artifacts}
SERVICES=/opt/redroid-nvidia
SUDO=${SUDO-sudo}; [ "$(id -u)" != 0 ] || SUDO=
env_changed=0
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

say() { echo "setup: $*"; }
die() { echo "setup: $*" >&2; exit 1; }
need() { local t; for t in "$@"; do command -v "$t" >/dev/null || die "\"$t\" is not installed"; done; }
row() { grep "^$1|" <<<"$ARTIFACTS"; }

env_get() { [ -f "$ENV_FILE" ] && sed -n "s/^$1=//p" "$ENV_FILE" | tail -1 || true; }
env_set() { # keeps the file's owner and permissions: it can hold passwords
  local old; old=$(env_get "$1")
  [ "$old" != "$2" ] || return 0
  if [ ! -f "$ENV_FILE" ]; then cp "$REPO/.env.example" "$ENV_FILE"; say "created $ENV_FILE"; fi
  grep -v "^$1=" "$ENV_FILE" > "$TMP/env" || true
  [ -z "$(tail -c1 "$TMP/env")" ] || echo >> "$TMP/env"
  echo "$1=$2" >> "$TMP/env"
  cat "$TMP/env" > "$ENV_FILE"
  env_changed=1
  say "$1=$2${old:+   (was $old)}"
}

install_artifact() {
  local name var version url sum dir; IFS='|' read -r name var version url sum <<<"$(row "$1")"
  # One folder per version, never changed once in place: going back is pointing .env at the old one.
  dir=$DEST/$name/$version
  if [ "$(cat "$dir/.sha256" 2>/dev/null)" = "$sum" ]; then
    say "$name $version: already here"
  else
    say "$name $version: downloading"
    curl -fsSL --retry 3 -o "$TMP/$name.tgz" "$url" || die "could not download $url"
    echo "$sum  $TMP/$name.tgz" | sha256sum -c --quiet - >/dev/null 2>&1 || die "$name: the download does not match its checksum, nothing installed"
    mkdir -p "$DEST/$name"; rm -rf "$dir.partial"; mkdir "$dir.partial"
    tar -xzf "$TMP/$name.tgz" --no-same-owner -C "$dir.partial"
    chmod 755 "$dir.partial"
    echo "$sum" > "$dir.partial/.sha256"
    [ ! -e "$dir" ] || die "$dir exists but was not installed by this script: move it away and run this again"
    mv "$dir.partial" "$dir"
  fi
  env_set "$var" "$dir"
}

# $1 = service, $2 = folder under $SERVICES, $3 = what is installed (compared with last time)
service_current() {
  [ "$(cat "$SERVICES/$2/INSTALLED" 2>/dev/null)" = "$3" ] && systemctl is-active -q "$1"
}
mark_service() { echo "$2" | $SUDO tee "$SERVICES/$1/INSTALLED" >/dev/null; }

install_nvidia_services() {
  need git make gcc systemctl
  local src=$REPO/backend/native/nvenc-daemon nvenc_id gl_id=$NVIDIA_COMMIT nv=$TMP/redroid-nvidia
  nvenc_id=$(cd "$src" && cat Makefile ./*.c ./*.h nvenc-daemon.service.example | sha256sum | cut -c1-16)
  if service_current gl-nvidia-daemon gl-daemon "$gl_id" && service_current vaapi-daemon vaapi-daemon "$gl_id" \
    && service_current nvenc-daemon nvenc-daemon "$nvenc_id"; then say "services: up to date"; return; fi

  # Restarting a service cuts it off from the instances using it.
  if command -v docker >/dev/null \
    && [ -n "$(running_instances)" ]; then
    die "stop the running instances first (their graphics depend on these services), then run this again"
  fi

  if ! service_current nvenc-daemon nvenc-daemon "$nvenc_id"; then
    say "service nvenc-daemon: building and installing"
    mkdir "$TMP/nvenc"; cp "$src"/Makefile "$src"/*.c "$src"/*.h "$TMP/nvenc/"
    make -s -C "$TMP/nvenc"
    $SUDO install -D -m 755 "$TMP/nvenc/nvenc_scm_daemon" "$SERVICES/nvenc-daemon/nvenc_scm_daemon.new"
    $SUDO mv "$SERVICES/nvenc-daemon/nvenc_scm_daemon.new" "$SERVICES/nvenc-daemon/nvenc_scm_daemon"
    $SUDO install -m 644 "$src/nvenc-daemon.service.example" /etc/systemd/system/nvenc-daemon.service
    $SUDO systemctl daemon-reload; $SUDO systemctl enable -q nvenc-daemon; $SUDO systemctl restart nvenc-daemon
    mark_service nvenc-daemon "$nvenc_id"
  fi

  if ! service_current gl-nvidia-daemon gl-daemon "$gl_id" || ! service_current vaapi-daemon vaapi-daemon "$gl_id"; then
    git clone -q --depth 1 --branch "$NVIDIA_TAG" "$GH/redroid-nvidia.git" "$nv" 2>/dev/null || die "could not get redroid-nvidia $NVIDIA_TAG"
    [ "$(git -C "$nv" rev-parse HEAD)" = "$NVIDIA_COMMIT" ] || die "redroid-nvidia $NVIDIA_TAG is not the expected commit, nothing installed"
    local s
    for s in gl-daemon:gl-nvidia-daemon vaapi-daemon:vaapi-daemon; do
      service_current "${s#*:}" "${s%:*}" "$gl_id" && continue
      say "service ${s#*:}: installing"
      $SUDO bash "$nv/host/${s%:*}/install.sh" > "$TMP/log" 2>&1 || { tail -15 "$TMP/log" >&2; die "${s#*:} could not be installed"; }
      # Its installer starts it, but does not restart one that was already running.
      [ "${s%:*}" != vaapi-daemon ] || $SUDO systemctl restart vaapi-daemon
      mark_service "${s%:*}" "$gl_id"
    done
  fi
  for s in gl-nvidia-daemon nvenc-daemon vaapi-daemon; do
    systemctl is-active -q "$s" || die "$s is not running: see journalctl -u $s"
  done
  # Running is not ready yet: the decode one takes a second to open its socket, and an instance started
  # before that fails.
  local i sock
  for sock in /dev/nvenc-helper/virgl-gl.sock /dev/nvenc-helper/nvenc-scm.sock /dev/vaapi-helper/socket; do
    for i in $(seq 20); do ss -xlH 2>/dev/null | grep -q " $sock " && break; sleep 0.5; done
  done
  say "services: running"
}

# Containers with one of the services' socket folders inside, other than the app itself.
running_instances() {
  local id
  for id in $(docker ps -q 2>/dev/null); do
    docker inspect -f '{{.Name}} {{range .Mounts}}{{.Source}}>{{.Destination}} {{end}}' "$id"
  done | grep -E '/dev/(nvenc|vaapi)-helper' | grep -v '/var/run/docker.sock\|docker-proxy.sock' | cut -d' ' -f1 || true
}

check() {
  local line name var version url sum cur bad=0
  while IFS='|' read -r name var version url sum; do
    [ -n "$name" ] || continue
    cur=$(env_get "$var")
    if [ -z "$cur" ]; then echo "  -  $name: not set up"
    elif [ "$(cat "$cur/.sha256" 2>/dev/null)" = "$sum" ]; then echo "  ok $name $version"
    elif [ ! -d "$cur" ]; then echo "  !! $name: $cur does not exist"; bad=1
    else echo "  !! $name: $cur is not the version this forge expects ($version)"; bad=1; fi
  done <<<"$ARTIFACTS"
  if command -v nvidia-smi >/dev/null; then
    for line in gl-nvidia-daemon nvenc-daemon vaapi-daemon; do
      if systemctl is-active -q "$line"; then echo "  ok service $line"; else echo "  -  service $line: not running"; fi
    done
  fi
  return $bad
}

services=1 groups=()
for a in "$@"; do
  case $a in
    nvidia) groups=(nvidia "${groups[@]}") ;; # first: it is the one that can refuse
    wifi|hwenc) groups+=("$a") ;;
    check) check; exit ;;
    --no-services) services=0 ;;
    -h|--help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit ;;
    *) die "unknown option \"$a\" (see --help)" ;;
  esac
done
[ ${#groups[@]} -gt 0 ] || { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

need curl tar sha256sum
for g in "${groups[@]}"; do
  case $g in
    wifi) install_artifact wifi ;;
    hwenc) install_artifact codec2 ;;
    nvidia)
      nvidia-smi -L >/dev/null 2>&1 || die "no working NVIDIA driver on this host (nvidia-smi fails)"
      # Services first: if they cannot be installed, the forge keeps its current configuration.
      [ $services = 0 ] || install_nvidia_services
      install_artifact gl-nvidia; install_artifact nvenc; install_artifact codec2
      [ -n "$(ls "$SERVICES"/vaapi-daemon/dri/nvidia_drv_video.so /usr/lib*/dri/nvidia_drv_video.so /usr/lib/*/dri/nvidia_drv_video.so 2>/dev/null)" ] \
        || say "note: the video decode driver could not be built; install the nvidia-vaapi-driver package"
      ;;
  esac
done

if [ $env_changed = 1 ]; then say "done. Apply it with: cd $REPO && docker compose up -d --build"
else say "done, nothing to change in .env"; fi
