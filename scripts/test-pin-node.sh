#!/usr/bin/env bash
# Behaviour test for scripts/lib/pin-node.sh: the gate and the train run the Node
# major .nvmrc pins, whatever launchd put first on PATH (2026-11-30, v23 vs 22).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/pin-node.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
fake() { mkdir -p "$1"; printf '#!/bin/sh\ncase "$*" in *process.versions*) echo %s ;; *) echo v%s.0.0 ;; esac\n' "$2" "$2" > "$1/node"; chmod +x "$1/node"; }
fake "$TMP/brew" 23
fake "$TMP/nvm/versions/node/v22.13.1/bin" 22
fake "$TMP/nvm/versions/node/v22.22.3/bin" 22
fake "$TMP/nvm/versions/node/v24.1.0/bin" 24
mkdir -p "$TMP/repo"; echo 22 > "$TMP/repo/.nvmrc"
run() { env PATH="$TMP/brew:/usr/bin:/bin" NVM_DIR="$TMP/nvm" "$@" bash -c ". '$ROOT/scripts/lib/pin-node.sh'; pin_node '$TMP/repo' 2>/dev/null; node -p process.versions.node; command -v node"; }
echo "▶ pin-node"
out="$(run)"; [ "$(echo "$out" | head -1)" = 22 ] && ok "v23 first on PATH, .nvmrc 22 → node 22" || bad "got: $out"
case "$out" in *v22.22.3/bin/node) ok "...the newest nvm v22, not the first";; *) bad "picked: $(echo "$out" | tail -1)";; esac
out="$(run OPENWOP_NODE_PIN=off)"; [ "$(echo "$out" | head -1)" = 23 ] && ok "OPENWOP_NODE_PIN=off leaves PATH alone" || bad "off switch: $out"
rm -rf "$TMP/nvm/versions/node/v22."*
out="$(env PATH="$TMP/brew:/usr/bin:/bin" NVM_DIR="$TMP/nvm" bash -c ". '$ROOT/scripts/lib/pin-node.sh'; pin_node '$TMP/repo'; node -p process.versions.node" 2>&1)"
case "$out" in *WARNING*pins\ 22*23) ok "no nvm v22: warns, names both majors, keeps the gate running";; *) bad "no-install case: $out";; esac
echo 23 > "$TMP/repo/.nvmrc"
out="$(run)"; [ "$(echo "$out" | head -1)" = 23 ] && ok "a matching major is left alone" || bad "match case: $out"
echo; echo "== pin-node: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
