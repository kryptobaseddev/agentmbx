#!/usr/bin/env bash
# T908: prints <prev-tag> when this build may reuse that release's signed agentmbx-auth, else nothing.
# macOS remembers "Always Allow" for the owner key per exact helper build (its cdhash, since a self-signed helper has
# no Team ID). Reusing the unchanged, already-signed helper keeps that approval across releases.
#   scripts/reuse-auth-helper.sh v0.5.87
set -euo pipefail
prev="${1:-}"
[[ -n "$prev" ]] && git rev-parse -q --verify "refs/tags/$prev" >/dev/null || exit 0
if git diff --quiet "$prev" HEAD -- macos/Auth scripts/build-macos-app.sh; then echo "$prev"; fi
