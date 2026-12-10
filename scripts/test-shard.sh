#!/bin/sh
# T767: run one shard of the suite (SHARD=i/N). Same flags as `npm test`; kimi-web runs on its own in the last shard.
set -e
: "${SHARD:?set SHARD=i/N}"
export AGENTMBX_DEV=1
# Functional hook tests assert what a hook says, not how fast a loaded CI runner starts node: keep the supervisor's production
# deadline (4 s) out of their way. Tests of the deadline itself pass their own MBX_HOOK_DEADLINE_MS.
export MBX_HOOK_DEADLINE_MS="${MBX_HOOK_DEADLINE_MS:-60000}"
node --test --test-concurrency=1 --test-timeout=240000 --test-force-exit --test-shard="$SHARD" $(ls test/*.test.ts | grep -v 'test/kimi-web\.test\.ts')
if [ "${SHARD%/*}" = "${SHARD#*/}" ]; then node --test --test-concurrency=1 --test-timeout=240000 test/kimi-web.test.ts; fi
