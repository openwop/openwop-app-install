#!/usr/bin/env bash
# The merge train's version allocator hook (ADR 1199; this repo's, ADR 1252 D3).
# merge-train.sh runs it after each car merges into the train, and
# check-pack-version-bump.mjs reads its `scope`. The allocator is
# scripts/lib/train-allocate-versions.mjs.
exec node "$(dirname "${BASH_SOURCE[0]}")/lib/train-allocate-versions.mjs" "$@"
