#!/usr/bin/env bash
# docs-lane.sh — the docs-only fast lane (ADR 1228): gate ONE prose-only PR on a
# small exact gate and merge it, beside the merge trains instead of inside one.
#
#   scripts/docs-lane.sh <pr>             qualify, gate, merge on green
#   scripts/docs-lane.sh --dry-run <pr>   qualify and select; no gate, no merge
#   scripts/docs-lane.sh --no-merge <pr>  qualify and gate; leave merging to you
#
# WHAT QUALIFIES (scripts/lib/docs-lane.mjs qualify): every path the PR changes —
# both the PR's own diff and its merge onto CURRENT origin/main — is an added or
# modified regular text `.md` under docs/, or the root STATUS.md. Never CLAUDE.md
# or AGENTS.md, never a delete, rename, binary, symlink or anything else.
#
# THE GATE is the PR merged onto current origin/main (never its stale head):
#   1. the gate's static checks, extracted from ci.sh (scripts/lib/docs-lane-static.sh):
#      check-adr-refs — the #6505 red — and every other check-*/gen-* --check;
#   2. exactly the vitest files a doc change can reach, from the Tracegate ledger
#      (scripts/lib/docs-lane.mjs affected): files whose footprint read a changed
#      doc, files the ledger cannot vouch for (no footprint, changed code, an
#      unclassified child process), and the steward lane while a lane is
#      suspended by a Tracegate miss. More than DEFAULT_MAX files (docs-lane.mjs,
#      the one constant; OPENWOP_DOCSLANE_MAX overrides it),
#      or any error, and the PR is the train's (exit 3).
# It runs through the machine's heavy slot (scripts/heavy.sh): --light when it
# runs at most OPENWOP_DOCSLANE_LIGHT_FILES (5) test files that are not
# environment-skipped live files, heavy otherwise. A light job jumps heavy
# waiters but never runs BESIDE the holder; OPENWOP_DOCSLANE_SLOT=none runs it
# beside whatever holds the slot (an operator's call, never the default).
#
# MERGE. Green, origin/main still the base it was gated on, the PR head still the
# gated head: `gh pr merge --merge --match-head-commit <head>`, verified with
# `gh pr view`, then main's tree must be the gated tree. main moved during the
# gate: rebuild on the new main and gate again (OPENWOP_DOCSLANE_RETRIES, 1).
# A merge train whose main moves only by such merges lands without re-gating
# when it can prove the doc paths are outside its tests (merge-train.sh).
#
# EXIT: 0 merged (or the dry-run / no-merge result was green), 1 the PR is red,
# 2 usage, 3 not for this lane (use the train; stdout says why), 4 bare main is
# red the same way (not the PR's fault), 6 merged but main's tree is not the
# gated tree (something landed in between; treat main as ungated).
set -euo pipefail
trap 'exit 130' INT
trap 'exit 143' TERM

DRY=0; MERGE=1; PR=""; GATE_DIR=""; GATE_LIST=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --no-merge) MERGE=0; shift ;;
    --_gate) GATE_DIR="${2:?}"; GATE_LIST="${3:?}"; shift 3 ;;
    -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
    ''|*[!0-9]*) echo "docs-lane: not a PR number: $1" >&2; exit 2 ;;
    *) [ -z "$PR" ] || { echo "docs-lane: one PR at a time" >&2; exit 2; }; PR="$1"; shift ;;
  esac
done

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
say() { printf '\n\033[1m▶ docs-lane: %s\033[0m\n' "$*"; }

# ── the gate itself (run inside the heavy slot) ──────────────────────────────
# --_gate <checkout> <list>: the static block, then each lane's listed files.
if [ -n "$GATE_DIR" ]; then
  if [ -n "${OPENWOP_DOCSLANE_GATE_CMD:-}" ]; then   # self-test seam
    exec bash -c "$OPENWOP_DOCSLANE_GATE_CMD" _ "$GATE_DIR" "$GATE_LIST"
  fi
  bash "$ROOT/scripts/lib/docs-lane-static.sh" "$GATE_DIR"
  for lane in backend frontend; do
    case "$lane" in backend) d=backend/typescript ;; frontend) d=frontend/react ;; esac
    files=()
    while IFS=$'\t' read -r l f; do [ "$l" = "$lane" ] && files+=("${f#"$d"/}"); done < "$GATE_LIST"
    [ "${#files[@]}" -gt 0 ] || continue
    printf '\n\033[1m▶ docs-lane: %s vitest, %s file(s)\033[0m\n' "$lane" "${#files[@]}"
    ( cd "$GATE_DIR/$d" && OPENWOP_VITEST_NO_WAIT=1 OPENWOP_SKIP_TESTCONTAINERS=1 OPENWOP_TRACEGATE_RECORD= \
        node node_modules/vitest/vitest.mjs run "${files[@]}" )
  done
  echo "docs-lane: gate green on $(git -C "$GATE_DIR" rev-parse --short HEAD)"
  exit 0
fi

[ -n "$PR" ] || { echo "usage: scripts/docs-lane.sh [--dry-run|--no-merge] <pr>" >&2; exit 2; }
# A gate must run in a sanitized environment (the drain's rule; ai-replay-safety
# refuses a provider key) and with the gate's own suite settings.
unset GOOGLE_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY GEMINI_API_KEY DEEPSEEK_API_KEY MINIMAX_API_KEY OPENWOP_PG_TEST_DSN
COMMON="$(cd "$ROOT" && git rev-parse --path-format=absolute --git-common-dir)"
MAIN_CHECKOUT="$(dirname "$COMMON")"
DIR="${OPENWOP_DOCSLANE_DIR:-$(dirname "$MAIN_CHECKOUT")/$(basename "$MAIN_CHECKOUT")-docs-gate}"
LOCK="${OPENWOP_DOCSLANE_LOCK:-${MAIN_CHECKOUT}-docs-gate.lock}"
HEAVY="${OPENWOP_HEAVY:-$ROOT/scripts/heavy.sh}"
# The cap lives in ONE place, docs-lane.mjs DEFAULT_MAX; --max is passed only to override it.
max_arg=(); [ -n "${OPENWOP_DOCSLANE_MAX:-}" ] && max_arg=(--max "$OPENWOP_DOCSLANE_MAX")
LIGHT_FILES="${OPENWOP_DOCSLANE_LIGHT_FILES:-5}"
RETRIES="${OPENWOP_DOCSLANE_RETRIES:-1}"
OUT="${OPENWOP_DOCSLANE_LOGS:-$COMMON/docs-lane}/pr${PR}-$(date -u +%Y%m%dT%H%M%SZ)-$$"
mkdir -p "$OUT"
# shellcheck source=lib/pin-node.sh
if [ -f "$ROOT/scripts/lib/pin-node.sh" ]; then . "$ROOT/scripts/lib/pin-node.sh"; pin_node "$ROOT"; fi
if [ -f "$ROOT/scripts/lib/release-bus.sh" ]; then
  # shellcheck source=lib/release-bus.sh
  . "$ROOT/scripts/lib/release-bus.sh"
else
  release_bus() { return 0; }
fi
RESULT=""; BASE_OID=""; GATED_TREE=""
finish() {   # finish <rc> <result> <why> — one bus event, one line, the exit
  local rc="$1"; RESULT="$2"; shift 2
  echo "docs-lane: #$PR $RESULT — $*"
  if [ "$DRY" = 0 ]; then
    release_bus publish "$(node -e 'console.log(JSON.stringify({kind:"gate",phase:"docs-lane",prs:process.argv[1],result:process.argv[2],why:process.argv[3],base:process.argv[4],tree:process.argv[5],exit:Number(process.argv[6])}))' \
      "$PR" "$RESULT" "$*" "$BASE_OID" "$GATED_TREE" "$rc" 2>/dev/null || echo '{}')"
  fi
  exit "$rc"
}

# One docs lane at a time per clone: it owns one persistent worktree.
if ! mkdir "$LOCK" 2>/dev/null; then
  other="$(sed -n 1p "$LOCK/owner" 2>/dev/null || true)"
  if [ -n "$other" ] && kill -0 "$other" 2>/dev/null; then
    echo "docs-lane: another docs lane is running (pid $other, $(sed -n 2p "$LOCK/owner" 2>/dev/null)). Run again after it." >&2
    exit 3
  fi
  rm -rf "$LOCK"; mkdir "$LOCK"
fi
printf '%s\n#%s\n%s\n' "$$" "$PR" "$(date -u +%FT%TZ)" > "$LOCK/owner"
trap 'rm -rf "$LOCK"' EXIT

# ── the PR ───────────────────────────────────────────────────────────────────
info="$(gh pr view "$PR" --json state,baseRefName,headRefName,headRefOid,isDraft --jq '[.state,.baseRefName,.headRefName,.headRefOid,(.isDraft|tostring)]|@tsv' 2>/dev/null)" \
  || finish 3 NOT-ELIGIBLE "gh pr view failed"
IFS=$'\t' read -r state base head oid draft <<< "$info"
[ "$state" = OPEN ] || finish 3 NOT-ELIGIBLE "#$PR is $state, not OPEN"
[ "$base" = main ] || finish 3 NOT-ELIGIBLE "#$PR targets $base, not main"
[ "$draft" != true ] || finish 3 NOT-ELIGIBLE "#$PR is a draft"
git -C "$ROOT" fetch -q origin main "$head" || finish 3 NOT-ELIGIBLE "fetch failed"
[ "$(git -C "$ROOT" rev-parse "origin/$head")" = "$oid" ] || finish 3 NOT-ELIGIBLE "#$PR head moved while fetching; run again"

needs_install() {
  local d="$DIR/$1"
  [ -d "$d/node_modules" ] || return 0
  [ "$d/package-lock.json" -nt "$d/node_modules/.package-lock.json" ] || return 1
  [ "$(cat "$d/node_modules/.openwop-ci-lock-sha" 2>/dev/null)" != "$(shasum -a 256 "$d/package-lock.json" | cut -d' ' -f1)" ]
}
install_deps() {
  if [ -n "${OPENWOP_DOCSLANE_INSTALL_CMD:-}" ]; then bash -c "$OPENWOP_DOCSLANE_INSTALL_CMD" _ "$DIR"; return; fi
  local d
  for d in backend/typescript frontend/react; do
    needs_install "$d" || continue
    say "installing $d in the docs-lane worktree (a heavy step: through the slot)"
    if [ "$d" = backend/typescript ]; then
      bash "$HEAVY" "docs-lane:#$PR:install-be" -- bash -c "cd '$DIR/$d' && npx -y npm@10.9.8 ci" || return 1
    else
      bash "$HEAVY" "docs-lane:#$PR:install-fe" -- bash -c "cd '$DIR/$d' && npm ci" || return 1
    fi
    shasum -a 256 "$DIR/$d/package-lock.json" | cut -d' ' -f1 > "$DIR/$d/node_modules/.openwop-ci-lock-sha"
  done
}

# build <base-oid> — the PR merged onto <base-oid> in the docs-lane worktree.
build() {
  if [ ! -d "$DIR" ]; then git -C "$ROOT" worktree add -q --detach "$DIR" "$1"; fi
  [ -z "$(git -C "$DIR" status --porcelain)" ] || finish 3 NOT-ELIGIBLE "$DIR has uncommitted changes; not touching it"
  git -C "$DIR" checkout -q --detach "$1"
  if ! git -C "$DIR" -c user.email=docs-lane@localhost -c user.name=docs-lane merge -q --no-ff --no-edit -m "docs-lane: #$PR ($head)" "$oid" >/dev/null 2>&1; then
    git -C "$DIR" merge --abort >/dev/null 2>&1 || true
    finish 3 NOT-ELIGIBLE "#$PR does not merge cleanly onto main ${1:0:9}"
  fi
}
# gate <list> — the static block and the listed files, in the slot.
gate() {
  local cls=light slot=()
  [ "$LIGHT_COUNT" -le "$LIGHT_FILES" ] || cls=heavy
  case "${OPENWOP_DOCSLANE_SLOT:-auto}" in
    none) bash "$ROOT/scripts/docs-lane.sh" --_gate "$DIR" "$1"; return ;;
    heavy) cls=heavy ;;
  esac
  [ "$cls" = light ] && slot=(--light)
  say "gating on $(git -C "$DIR" rev-parse --short HEAD) as a $cls job ($RUN_COUNT test file(s))"
  bash "$HEAVY" ${slot[@]+"${slot[@]}"} "docs-lane:#$PR" -- bash "$ROOT/scripts/docs-lane.sh" --_gate "$DIR" "$1"
}

tries=0
while :; do
  git -C "$ROOT" fetch -q origin main
  BASE_OID="$(git -C "$ROOT" rev-parse origin/main)"
  build "$BASE_OID"
  H="$(git -C "$DIR" rev-parse HEAD)"
  GATED_TREE="$(git -C "$DIR" rev-parse 'HEAD^{tree}')"
  MB="$(git -C "$ROOT" merge-base "$BASE_OID" "$oid")"
  q1="$(node "$ROOT/scripts/lib/docs-lane.mjs" qualify --root "$DIR" --base "$MB" --head "$oid")" \
    || finish 3 NOT-ELIGIBLE "the PR's own change: $(node -pe 'JSON.parse(process.argv[1]).why' "$q1" 2>/dev/null || echo "$q1")"
  q2="$(node "$ROOT/scripts/lib/docs-lane.mjs" qualify --root "$DIR" --base "$BASE_OID" --head "$H")" \
    || finish 3 NOT-ELIGIBLE "its merge onto main: $(node -pe 'JSON.parse(process.argv[1]).why' "$q2" 2>/dev/null || echo "$q2")"
  echo "  qualifies: $(node -pe 'JSON.parse(process.argv[1]).paths.map(p=>p.path).join(" ")' "$q2")"
  install_deps || finish 3 NOT-ELIGIBLE "could not install the docs-lane worktree's dependencies"
  # Which tests can the change reach? Any failure here is "use the train".
  if [ -n "${OPENWOP_DOCSLANE_AFFECTED_CMD:-}" ]; then
    aff="$(bash -c "$OPENWOP_DOCSLANE_AFFECTED_CMD" _ "$DIR" "$BASE_OID" "$H")" || finish 3 NOT-ELIGIBLE "$(node -pe 'JSON.parse(process.argv[1]).why' "$aff" 2>/dev/null || echo "affected: $aff")"
  else
    aff="$(cd "$DIR" && node "$ROOT/scripts/lib/docs-lane.mjs" affected --root "$DIR" --base "$BASE_OID" --head "$H" ${max_arg[@]+"${max_arg[@]}"})" \
      || finish 3 NOT-ELIGIBLE "$(node -pe 'JSON.parse(process.argv[1]).why' "$aff" 2>/dev/null || echo "affected: $aff")"
  fi
  printf '%s' "$aff" | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      const j = JSON.parse(s); const live = /(-postgres-live|-live|testcontainers)\.test\.tsx?$/;
      let n = 0, light = 0; const rows = [];
      for (const [lane, files] of Object.entries(j.run ?? {})) for (const f of files) {
        n++; const r = (j.reasons ?? {})[f] ?? "";
        if (!(r === "cannot reuse: no footprint" && live.test(f))) light++;
        rows.push(lane + "\t" + f); console.error("  run " + f + " — " + r);
      }
      if (j.suspended?.length) console.error("  NOTE: Tracegate has suspended " + j.suspended.join(", ") + " (a recent miss): the steward lane runs too");
      require("node:fs").writeFileSync(process.argv[1], rows.join("\n") + (rows.length ? "\n" : ""));
      console.log(n + " " + light);
    });' "$OUT/list.tsv" > "$OUT/counts" || finish 3 NOT-ELIGIBLE "the test selection could not be read"
  read -r RUN_COUNT LIGHT_COUNT < "$OUT/counts" || finish 3 NOT-ELIGIBLE "the test selection could not be read"
  case "$RUN_COUNT$LIGHT_COUNT" in ''|*[!0-9]*) finish 3 NOT-ELIGIBLE "the test selection could not be read" ;; esac
  if [ "$DRY" = 1 ]; then
    finish 0 DRY-RUN "qualifies; the gate would run the static checks and $RUN_COUNT test file(s) on main ${BASE_OID:0:9} + #$PR"
  fi
  release_bus publish "{\"kind\":\"gate\",\"phase\":\"docs-lane-start\",\"prs\":\"$PR\",\"base\":\"$BASE_OID\",\"tree\":\"$GATED_TREE\"}"
  grc=0; gate "$OUT/list.tsv" > >(tee "$OUT/gate.log") 2>&1 || grc=$?
  if [ "$grc" -ne 0 ]; then
    [ "$grc" -ne 75 ] || finish 3 NOT-ELIGIBLE "the heavy slot wait gave up (exit 75); nothing ran"
    # Is it the PR? The same gate on bare main says.
    say "RED — re-running the same gate on bare main ${BASE_OID:0:9} to tell the PR from main"
    git -C "$DIR" checkout -q --detach "$BASE_OID"
    mrc=0; gate "$OUT/list.tsv" > "$OUT/main.log" 2>&1 || mrc=$?
    [ "$mrc" -ne 0 ] && finish 4 MAIN-RED "the same gate is red on bare main ${BASE_OID:0:9} (logs: $OUT)"
    finish 1 RED "the gate is red for main + #$PR and green on bare main (logs: $OUT)"
  fi
  [ "$MERGE" = 1 ] || finish 0 GREEN "--no-merge: merge #$PR while main is still ${BASE_OID:0:9}"
  git -C "$ROOT" fetch -q origin main
  if [ "$(git -C "$ROOT" rev-parse origin/main)" != "$BASE_OID" ]; then
    [ "$tries" -lt "$RETRIES" ] || finish 3 NOT-ELIGIBLE "main kept moving during the gate"
    tries=$((tries + 1)); say "main moved during the gate — rebuilding on the new main and gating again ($tries of $RETRIES)"
    continue
  fi
  break
done

# ── merge ────────────────────────────────────────────────────────────────────
IFS=$'\t' read -r state live <<< "$(gh pr view "$PR" --json state,headRefOid --jq '[.state,.headRefOid]|@tsv')"
{ [ "$state" = OPEN ] && [ "$live" = "$oid" ]; } || finish 3 NOT-ELIGIBLE "#$PR changed after gating (state $state, head ${live:0:9}; gated ${oid:0:9})"
say "merging #$PR"
gh pr merge "$PR" --merge --match-head-commit "$oid" >/dev/null 2>&1 || true   # exit code is not the result (merge-train.sh header)
state="$(gh pr view "$PR" --json state --jq .state)"
[ "$state" = MERGED ] || finish 1 NOT-MERGED "#$PR is $state after the merge request"
git -C "$ROOT" fetch -q origin main
landed="$(git -C "$ROOT" rev-parse 'origin/main^{tree}')"
[ "$landed" = "$GATED_TREE" ] || finish 6 MERGED-UNGATED "#$PR merged, but main's tree ${landed:0:12} is not the gated tree ${GATED_TREE:0:12}: something landed between the check and the merge"
finish 0 MERGED "main is $(git -C "$ROOT" rev-parse --short origin/main) and its tree is the gated tree"
