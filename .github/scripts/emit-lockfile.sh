#!/usr/bin/env bash
# Prints a generated lockfile to the job log for human review and fails the job.
# CI never commits: the author decodes it, reviews it and commits it to the PR branch.
set -euo pipefail
file="$1"
echo "::error::$file is missing or out of date. Review the generated file below and commit it to this PR branch."
echo "LOCKFILE-SHA256 $file $(sha256sum "$file" | cut -d' ' -f1)"
echo "LOCKFILE-BEGIN $file"
gzip -9c "$file" | base64 -w 0
echo
echo "LOCKFILE-END $file"
exit 1
