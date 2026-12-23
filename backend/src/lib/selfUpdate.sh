#!/bin/sh
# redroid-forge self-update helper (#33). Runs in a one-shot container that the forge starts through
# the Docker socket (lib/selfUpdate.js), from the forge's own image, with the checkout and the socket
# mounted at their host paths -- so it keeps working while the forge container is replaced.
#
#   ACTION=status    prints the checkout's state as JSON (tag or branch, local changes)
#   ACTION=update    git fetch + checkout TARGET_TAG, build, recreate, check it answers
#   ACTION=rebuild   build the same checkout again, recreate, check it answers
#   ACTION=recreate  recreate the container from the same image (no build)
#
# Safety: local changes to tracked files are stashed and put back on top of the new tag (a conflict
# aborts with nothing changed). The image in use is kept as <image>:rollback; a failed build leaves the
# running forge untouched, and a forge that does not answer within HEALTH_SECONDS is put back on the
# previous checkout and image. Git runs as the checkout's owner, so no file ends up owned by root.
#
# Inputs (environment): ACTION TARGET_TAG WD PROJECT CONFIG_FILES SERVICE CONTAINER IMAGE PORT [OWNER]
#                       LOG RESULT HEALTH_SECONDS
set -u

HEALTH_SECONDS="${HEALTH_SECONDS:-120}"
OWNER="${OWNER:-$(stat -c %u:%g "$WD")}"   # git runs as whoever owns the checkout
STARTED="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
FROM=""
TO=""

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >>"$LOG"; }

# Git as the owner of the checkout (uid:gid of WD), never as root.
g() {
    setpriv --reuid="${OWNER%:*}" --regid="${OWNER#*:}" --clear-groups \
        env HOME=/tmp GIT_TERMINAL_PROMPT=0 git -c safe.directory='*' -C "$WD" "$@"
}

compose() {
    # shellcheck disable=SC2086
    docker compose -p "$PROJECT" $FILE_ARGS "$@"
}

json_str() { printf '%s' "$1" | tr -d '"\\' | tr '\n\r\t' '   '; }

finish() {   # $1 = ok | failed | rolled-back, $2 = message
    log "RESULT: $1 -- $2"
    printf '{"action":"%s","from":"%s","to":"%s","status":"%s","message":"%s","startedAt":"%s","finishedAt":"%s"}\n' \
        "$ACTION" "$(json_str "$FROM")" "$(json_str "$TO")" "$1" "$(json_str "$2")" "$STARTED" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        >"$RESULT.tmp" && mv "$RESULT.tmp" "$RESULT"
    exit 0
}

where() { g describe --tags --exact-match 2>/dev/null || g rev-parse --short HEAD 2>/dev/null || echo unknown; }

FILE_ARGS=""
OLD_IFS="$IFS"; IFS=','
for f in $CONFIG_FILES; do FILE_ARGS="$FILE_ARGS -f $f"; done
IFS="$OLD_IFS"
cd "$WD" || { echo "no checkout at $WD" >&2; exit 1; }

if [ "$ACTION" = status ]; then
    tag="$(g describe --tags --exact-match 2>/dev/null || true)"
    branch="$(g branch --show-current 2>/dev/null || true)"
    head="$(g rev-parse --short HEAD 2>/dev/null || true)"
    dirty="$(g status --porcelain --untracked-files=no 2>/dev/null | awk '{print $2}' | tr '\n' ' ')"
    printf '{"tag":"%s","branch":"%s","head":"%s","dirty":"%s"}\n' \
        "$(json_str "$tag")" "$(json_str "$branch")" "$(json_str "$head")" "$(json_str "$dirty")"
    exit 0
fi

mkdir -p "$(dirname "$LOG")"
: >"$LOG"
FROM="$(where)"
TO="$FROM"
log "redroid-forge self-update: $ACTION (checkout $WD at $FROM, project $PROJECT)"

PREV_HEAD="$(g rev-parse HEAD)"
STASHED=0

# Back to the checkout as it was, local changes included: if they were already put back on top of
# the new tag, they are kept aside again first (never discarded).
restore_checkout() {
    if [ "$(g rev-parse HEAD)" != "$PREV_HEAD" ]; then
        if ! g diff --quiet || ! g diff --cached --quiet; then
            g stash push -q -m redroid-forge-self-update-rollback >>"$LOG" 2>&1 && STASHED=1
        fi
        g checkout -q "$PREV_HEAD" >>"$LOG" 2>&1
    fi
    if [ "$STASHED" = 1 ]; then g stash pop -q >>"$LOG" 2>&1 || log "could not put the local changes back: they are kept in git stash"; STASHED=0; fi
    log "checkout back at $(where)"
}

# #73: the target tag must be signed by a key we know (RELEASE_PUBKEY, an armored GPG public key).
# A tag that is unsigned or signed by an unknown key is refused -- whoever can push a tag to the
# origin must not get to decide what the forge runs. Updating by hand from a checkout does not go
# through this script, so that path stays possible. Read-only (verify), so it runs as root here, not
# via g()/setpriv. Called only for ACTION=update (rebuild/recreate do not change the checkout).
verify_tag_signed() {
    [ -n "${RELEASE_PUBKEY:-}" ] || finish failed "refusing to update: no release signing key is configured (REDROID_FORGE_RELEASE_PUBKEY). Update by hand from the checkout, or configure the key."
    [ -f "$RELEASE_PUBKEY" ] || finish failed "refusing to update: the release public key ($RELEASE_PUBKEY) was not found."
    VGPG="$(mktemp -d)"
    if ! GNUPGHOME="$VGPG" gpg --batch --quiet --import "$RELEASE_PUBKEY" >>"$LOG" 2>&1; then
        rm -rf "$VGPG"; finish failed "refusing to update: could not import the release public key."
    fi
    if ! GNUPGHOME="$VGPG" git -c safe.directory='*' -C "$WD" verify-tag "$TARGET_TAG" >>"$LOG" 2>&1; then
        rm -rf "$VGPG"
        finish failed "refusing to update: tag $TARGET_TAG is not signed by a known key."
    fi
    rm -rf "$VGPG"
    log "tag $TARGET_TAG: signature verified against the release key"
}

if [ "$ACTION" = update ]; then
    TO="$TARGET_TAG"
    log "fetching tags from $(g remote get-url origin 2>/dev/null)"
    g fetch --tags --quiet origin >>"$LOG" 2>&1 || finish failed "git fetch failed (network, or a remote that needs credentials). Nothing was changed."
    g rev-parse -q --verify "refs/tags/$TARGET_TAG" >/dev/null || finish failed "tag $TARGET_TAG does not exist. Nothing was changed."
    verify_tag_signed
    if ! g diff --quiet || ! g diff --cached --quiet; then
        log "local changes kept aside: $(g status --porcelain --untracked-files=no | awk '{print $2}' | tr '\n' ' ')"
        g stash push -q -m redroid-forge-self-update >>"$LOG" 2>&1 || finish failed "could not keep the local changes aside. Nothing was changed."
        STASHED=1
    fi
    g checkout -q "$TARGET_TAG" >>"$LOG" 2>&1 || { restore_checkout; finish failed "could not check out $TARGET_TAG. Nothing was changed."; }
    if [ "$STASHED" = 1 ]; then
        if g stash pop -q >>"$LOG" 2>&1; then STASHED=0; log "local changes put back on top of $TARGET_TAG"
        else
            g checkout -q -- . 2>>"$LOG"; g reset -q 2>>"$LOG"; g checkout -q -- . 2>>"$LOG"
            restore_checkout
            finish failed "the local changes conflict with $TARGET_TAG. Nothing was changed; merge them by hand."
        fi
    fi
    log "checkout at $TARGET_TAG"
fi

ROLLBACK_IMAGE="${IMAGE%%:*}:rollback"
docker image tag "$IMAGE" "$ROLLBACK_IMAGE" >>"$LOG" 2>&1 && log "current image kept as $ROLLBACK_IMAGE"

if [ "$ACTION" = update ] || [ "$ACTION" = rebuild ]; then
    log "building (this takes a few minutes)"
    if ! compose build >>"$LOG" 2>&1; then
        [ "$ACTION" = update ] && restore_checkout
        finish failed "the build failed: the running forge was not touched. See the log."
    fi
    log "build done"
fi

answers() {   # waits for the forge to answer on its port
    i=0
    while [ "$i" -lt "$HEALTH_SECONDS" ]; do
        if curl -sf -o /dev/null -m 3 "http://127.0.0.1:$PORT/favicon.svg"; then return 0; fi
        sleep 2; i=$((i + 2))
    done
    return 1
}

# After a healthy update, refresh the relocated privileged helper from the freshly pulled checkout
# and restart it detached (GHSA-7g32 A-03: the helper runs root code from a root-owned install dir,
# not the forge-writable checkout; after a git pull its code must be re-copied). Best-effort: the
# forge is already updated and healthy, so a hiccup here must not fail or roll back the update -- it
# is only logged. A no-op unless this deployment installed the helper via helper/install-helper.sh
# (which leaves a self-describing .install-env in the install dir).
refresh_helper() {
    [ -n "${REDROID_FORGE_HELPER_INSTALL_DIR:-}" ] || return 0
    envf="$REDROID_FORGE_HELPER_INSTALL_DIR/.install-env"
    [ -f "$envf" ] || { log "helper refresh skipped: $envf not found"; return 0; }
    # Run install-helper.sh (code copy + unit + restart) in a TRANSIENT unit a few seconds out. Two
    # reasons it must not run inline here: (1) this script is a child of the helper unit, so it
    # inherits ProtectSystem=strict and could not write /etc/systemd or create dirs in /opt; a
    # transient unit started by PID1 is unconfined. (2) the installer restarts the helper, which would
    # kill this in-flight script. Best-effort; the forge update already succeeded.
    if systemd-run --quiet --on-active=3 --unit=redroid-forge-helper-refresh \
        /bin/sh -c ". '$envf'; exec sh \"\$SRC_DIR/helper/install-helper.sh\"" >>"$LOG" 2>&1; then
        log "privileged helper refresh scheduled (install-helper.sh, transient unit, ~3s)"
    else
        log "could not schedule the helper refresh (forge update is fine) -- re-run helper/install-helper.sh by hand"
    fi
}

if [ "$ACTION" = recreate ]; then
    log "recreating the container"
    compose up -d --no-build --force-recreate "$SERVICE" >>"$LOG" 2>&1 || finish failed "docker compose up failed. See the log."
else
    log "starting the new container"
    compose up -d --no-build "$SERVICE" >>"$LOG" 2>&1
fi

if answers; then
    [ "$ACTION" = update ] && refresh_helper
    finish ok "$( [ "$ACTION" = update ] && echo "updated from $FROM to $TO" || echo "$ACTION done at $TO" )"
fi

log "the forge does not answer on port $PORT after ${HEALTH_SECONDS}s: rolling back"
[ "$ACTION" = update ] && restore_checkout
docker image tag "$ROLLBACK_IMAGE" "$IMAGE" >>"$LOG" 2>&1
compose up -d --no-build --force-recreate "$SERVICE" >>"$LOG" 2>&1
if answers; then
    TO="$FROM"
    finish rolled-back "the new forge did not answer; it is back on $FROM. See the log."
fi
finish failed "the forge does not answer even after rolling back to $FROM. Restart it from the command line (docs/HOWTO.md)."
