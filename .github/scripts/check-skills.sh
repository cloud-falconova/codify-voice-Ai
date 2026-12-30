#!/usr/bin/env bash
# Workspace skills are third-party content pinned at reviewed upstream commits. Fail if any file was
# added, removed or changed without regenerating the reviewed manifest (.kiro/skills/skills.sha256).
set -euo pipefail
cd "$(dirname "$0")/../../.kiro/skills"
sha256sum --check --quiet --strict skills.sha256
expected=$(cut -d' ' -f3- skills.sha256 | LC_ALL=C sort)
actual=$(find . -type f ! -name skills.sha256 ! -name PROVENANCE.md | LC_ALL=C sort)
if [ "$expected" != "$actual" ]; then
  echo "::error::.kiro/skills contains files that are not in skills.sha256"
  diff <(echo "$expected") <(echo "$actual") || true
  exit 1
fi
echo "workspace skills match the reviewed manifest ($(wc -l < skills.sha256) files)"
