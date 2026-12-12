#!/bin/bash
# #71 piece 2 -- stamp the Docker ownership label on every instance whose container predates it.
#
# Docker labels are immutable, so the forge RE-CREATES each such instance's container (preserving
# its /data volume) to add the label. Running instances are briefly rebooted; stopped ones are left
# stopped. Safe to run more than once -- already-labelled instances are skipped. This is the same
# action as the "Finalise ownership labels" button in the forge UI (Settings); the heavy lifting is
# done by the forge, this script just calls its API and prints the report.
#
# Requires: curl, jq.
#
# Env vars:
#   REDROID_FORGE_URL     Base URL of the forge API. Default: http://localhost:8080
#   REDROID_FORGE_TOKEN   API token (admin). Optional if the API trusts loopback; required otherwise.

set -uo pipefail

REDROID_FORGE_URL="${REDROID_FORGE_URL:-http://localhost:8080}"
AUTH=()
[ -n "${REDROID_FORGE_TOKEN:-}" ] && AUTH=(-H "Authorization: Bearer ${REDROID_FORGE_TOKEN}")

echo "Migrating ownership labels via ${REDROID_FORGE_URL} ..." >&2
resp="$(curl -fsS "${AUTH[@]}" -X POST "${REDROID_FORGE_URL}/api/instances/migrate-ownership")" || {
  echo "Request failed. Is the forge up, and do you need REDROID_FORGE_TOKEN (admin)?" >&2
  exit 1
}

echo "$resp" | jq -r '
  "Migrated: \(.migrated | length)   Skipped: \(.skipped | length)   Errors: \(.errors | length)",
  (.migrated[]? | "  migrated  \(.name)\(if .wasRunning then " (rebooted)" else " (left stopped)" end)"),
  (.skipped[]?  | "  skipped   \(.name) -- \(.reason)"),
  (.errors[]?   | "  ERROR     \(.name) -- \(.error)")
'

errs="$(echo "$resp" | jq '.errors | length')"
[ "$errs" = "0" ]
