#!/usr/bin/env bash
# Fails if any workflow uses an action not pinned to a full commit SHA, a privileged
# trigger, or blanket write permissions.
set -euo pipefail
dir="${1:-.github/workflows}"
status=0
while IFS= read -r line; do
  ref="${line#*uses:}"; ref="${ref%%#*}"; ref="$(echo "$ref" | tr -d '[:space:]"'"'")"
  [[ "$ref" == ./* ]] && continue
  if ! [[ "$ref" =~ @[0-9a-f]{40}$ ]]; then echo "Unpinned action: $ref"; status=1; fi
done < <(grep -rhE '^\s*-?\s*uses:' "$dir")
if grep -rqE '^\s*(pull_request_target|workflow_run)\s*:' "$dir"; then echo "Privileged trigger found"; status=1; fi
if grep -rqE 'permissions:\s*write-all' "$dir"; then echo "write-all permissions found"; status=1; fi
[ "$status" -eq 0 ] && echo "workflows ok"
exit "$status"
