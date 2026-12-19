#!/usr/bin/env bash
# test-whitelabel-docs-lane-tsv.sh — the white-label zip's copy of
# scripts/docs-lane-opaque.tsv names only test files the zip ships.
#
# Why: the build strips backend/typescript/test/steward/, and the tsv listed a
# file there, so every adopter's docs-lane self-test went red on sync (KickTodo
# #192, train 192-r4, 2026-12-11). Builds the real zip from HEAD (offline:
# git archive + zip, no npm), then checks:
#   1. every tsv row with a path names a member of the zip;
#   2. rows for files the zip DOES ship are all kept (nothing over-dropped);
#   3. the comment header survives.
# Witness: with the filter block removed from build-whitelabel-zip.sh, case 1 is
# red, naming test/steward/adr-status-not-stale.test.ts.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TSV="scripts/docs-lane-opaque.tsv"
PREFIX="openwop-demo-app/"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { echo "  ✓ $1"; pass=$((pass + 1)); }
bad() { echo "  ✗ $1"; fail=$((fail + 1)); }

echo "▶ white-label zip: docs-lane-opaque.tsv names only shipped files"
OUT_DIR="$TMP/out" bash "$ROOT/scripts/build-whitelabel-zip.sh" > "$TMP/build.log" 2>&1 || {
  # An adopter's repo tracks adopter-owned files, and the builder refuses to make
  # the upstream zip from one (ADR 1031). `npm run ci` runs this test there too, so
  # that refusal is a skip, not a red. Any other build failure is still a failure.
  if grep -q 'openwop-app tracks files under an adopter-owned path' "$TMP/build.log"; then
    echo "  ↷ skipped: this repo tracks adopter-owned files, so it is a fork and ships no upstream zip"; exit 0
  fi
  echo "  build-whitelabel-zip.sh failed:"; tail -20 "$TMP/build.log"; exit 1; }
ZIP="$TMP/out/openwop-demo-app.zip"
unzip -Z1 "$ZIP" > "$TMP/members"
if ! grep -qxF "${PREFIX}${TSV}" "$TMP/members"; then
  bad "the zip ships $TSV"; echo "== whitelabel-docs-lane-tsv: $pass passed, $fail failed =="; exit 1
fi
unzip -p "$ZIP" "${PREFIX}${TSV}" > "$TMP/shipped.tsv"

missing="$(awk -F'\t' '$0 !~ /^#/ && $1 ~ /\// { print $1 }' "$TMP/shipped.tsv" | while IFS= read -r f; do
  grep -qxF "${PREFIX}${f}" "$TMP/members" || echo "$f"; done)"
[ -z "$missing" ] && ok "every row names a file the zip ships" || bad "rows name files the zip does not ship: $missing"

overdropped="$(awk -F'\t' '$0 !~ /^#/ && $1 ~ /\// { print $1 }' "$ROOT/$TSV" | while IFS= read -r f; do
  grep -qxF "${PREFIX}${f}" "$TMP/members" || continue
  grep -qF "$(printf '%s\t' "$f")" "$TMP/shipped.tsv" || echo "$f"; done)"
[ -z "$overdropped" ] && ok "every row for a shipped file is kept" || bad "rows dropped for shipped files: $overdropped"

[ "$(head -1 "$ROOT/$TSV")" = "$(head -1 "$TMP/shipped.tsv")" ] && ok "the comment header survives" || bad "the comment header changed"

echo "== whitelabel-docs-lane-tsv: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
