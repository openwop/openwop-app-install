#!/usr/bin/env bash
# ADR 1237 E2, candidate A — try to build a V8 start-up snapshot of the backend.
# Run from backend/typescript. The bundle must live inside the package tree:
# module-scope code walks up from __filename to find the repo's schemas/.
set -euo pipefail
mkdir -p .proofline && echo '*' > .proofline/.gitignore
printf "import { createApp } from './index.ts';\n(globalThis as any).__createApp = createApp;\n" > src/__proofline_snapentry.ts
entry="$PWD/src/__proofline_snapentry.ts"; trap 'rm -f "$entry"' EXIT
node test/proofline/snapshotBundle.mjs src/__proofline_snapentry.ts .proofline/snap.cjs
cd .proofline
rm -f snap.blob
OPENWOP_PACK_DIR=$(mktemp -d) OPENWOP_STORAGE_DSN=memory:// \
  node --stack-trace-limit=60 --snapshot-blob snap.blob --build-snapshot snap.cjs > build.log 2>&1 || true
if [ -s snap.blob ]; then echo "snapshot built: $(wc -c < snap.blob) bytes"; exit 0; fi
echo "snapshot NOT built; first error and the src/ frames under it:"
grep -v '"level"' build.log | grep -m1 -A60 -E '^[A-Za-z]*Error' | grep -v 'node:internal' | head -12
exit 1
