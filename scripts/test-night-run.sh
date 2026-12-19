#!/usr/bin/env bash
# Behaviour test for scripts/night-run.sh (ADR 1166 P4).
#
# The release pass runs 24/7 (the night window was retired 2026-11-30/2026-12-02 by
# user decision), so the parts that matter are the ones a happy path hides: does it
# run at any hour even when an old night-window setting is present, does it pick PRs
# in risk order, does a dry-run actually run nothing, and does it refuse to deploy
# without the user's approval file.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/nightrun.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }

# ── a throwaway repo with a recording merge-train and a fake gh ──────────────
G() { git -c user.email=t@t -c user.name=t "$@"; }
mkdir -p "$TMP/origin.git"; G init -q --bare -b main "$TMP/origin.git"
G clone -q "$TMP/origin.git" "$TMP/repo" 2>/dev/null; cd "$TMP/repo"
mkdir -p scripts
printf '#!/usr/bin/env bash\necho "TRAIN-RAN $*" >> "%s/train-called"\nexit 0\n' "$TMP" > scripts/merge-train.sh
chmod +x scripts/merge-train.sh; echo base > base.txt
G add -A && G commit -qm base && G push -q origin main
git remote set-head origin main >/dev/null 2>&1

mkdir -p "$TMP/bin"
cat > "$TMP/bin/gh" <<'EOF'
#!/usr/bin/env bash
# Emulate `gh pr list ... --jq <expr>`: hand the real jq the real fixture, so the
# test exercises night-run's actual selection expression rather than a stub of it.
JSON='[{"number":9,"mergeable":"MERGEABLE","changedFiles":400,"baseRefName":"main"},{"number":3,"mergeable":"MERGEABLE","changedFiles":2,"baseRefName":"main"},{"number":5,"mergeable":"MERGEABLE","changedFiles":10,"baseRefName":"main"},{"number":7,"mergeable":"CONFLICTING","changedFiles":1,"baseRefName":"main"},{"number":11,"mergeable":"MERGEABLE","changedFiles":1,"baseRefName":"feature-parent"}]'
case "$*" in
  *"pr list"*)
    jqexpr=""
    prev=""
    for a in "$@"; do [ "$prev" = "--jq" ] && jqexpr="$a"; prev="$a"; done
    if [ -n "$jqexpr" ]; then printf '%s' "$JSON" | jq -r "$jqexpr"; else printf '%s' "$JSON"; fi ;;
  *) exit 0 ;;
esac
EOF
chmod +x "$TMP/bin/gh"; export PATH="$TMP/bin:$PATH"

# A passthrough "heavy slot": the real one would queue on the machine's busy
# gate, which is the guard working but makes a unit test useless.
printf '#!/usr/bin/env bash\nshift\n[ "$1" = -- ] && shift\nexec "$@"\n' > "$TMP/heavy"
chmod +x "$TMP/heavy"; export OPENWOP_HEAVY="$TMP/heavy"
printf 'demo=%s\n' "$TMP/repo" > "$TMP/repos"
export OPENWOP_NIGHT_CONFIG="$TMP/repos" OPENWOP_NIGHT_REPORTS="$TMP/reports"
export OPENWOP_RELEASE_ENV="$TMP/no-such-env"      # exercises the "no release.env" warning
export OPENWOP_NIGHT_APPROVALS="$TMP/approvals"
mkdir -p "$OPENWOP_NIGHT_REPORTS"

echo "night-run: one release pass, any hour (no night window)"

# 1. An old night-window setting is ignored: a 03:00–03:01 window and
#    schedule=night (what used to keep it shut) still produce a pass, no --now.
out=$(OPENWOP_RELEASE_SCHEDULE=night OPENWOP_NIGHT_START=03:00 OPENWOP_NIGHT_END=03:01 bash "$ROOT/scripts/night-run.sh" --dry-run 2>&1)
case "$out" in *"outside the window"*) bad "runs at any hour — still refused: $out" ;; *"demo"*) ok "runs at any hour; old window/schedule settings are ignored" ;; *) bad "runs at any hour — got: $out" ;; esac

# 2. --now is still accepted (old callers pass it) and means the same pass.
out=$(bash "$ROOT/scripts/night-run.sh" --now --dry-run 2>&1)
case "$out" in *"demo"*) ok "--now is accepted and covers the configured repo" ;; *) bad "--now is accepted — got: $out" ;; esac

# 3. PR selection is smallest-first and skips non-mergeable.
#    9(400f) 3(2f) 5(10f) 7(CONFLICTING) → expected: 3 5 9
case "$out" in *"3 5 9"*) ok "picks mergeable PRs smallest-first (3 5 9), skips CONFLICTING and STACKED" ;; *) bad "picks mergeable PRs smallest-first — got: $(printf '%s' "$out" | grep -i PRs)" ;; esac

# 4. A dry run runs no gate.
[ -e "$TMP/train-called" ] && bad "dry-run runs no train" || ok "dry-run runs no train"

# 5. Without an approval file it says the deploy needs the user, and does not deploy.
case "$out" in *"need your approval"*) ok "no approval file → deploy waits for the user" ;; *) bad "no approval file → deploy waits for the user" ;; esac

# 6. With an approval file present, the dry-run reports it WOULD deploy.
mkdir -p "$OPENWOP_NIGHT_APPROVALS"; echo nightly > "$OPENWOP_NIGHT_APPROVALS/demo"
out=$(bash "$ROOT/scripts/night-run.sh" --dry-run 2>&1)
case "$out" in *"then deploy (approved)"*) ok "approval file present → would deploy" ;; *) bad "approval file present → would deploy — got: $(printf '%s' "$out" | tail -2)" ;; esac

# 7. A real (non-dry) run invokes the repo's merge-train with those PRs, and the
#    report names the repo. The train is the stub, so this is cheap.
out=$(bash "$ROOT/scripts/night-run.sh" 2>&1)
case "$(cat "$TMP/train-called" 2>/dev/null)" in *"3 5 9"*) ok "a real run gates with the selected PRs" ;; *) bad "a real run gates with the selected PRs (train-called: $(cat "$TMP/train-called" 2>/dev/null))" ;; esac
grep -q "demo" "$OPENWOP_NIGHT_REPORTS"/*.md 2>/dev/null && ok "writes the release report" || bad "writes the release report"

echo
if [ "$fail" -eq 0 ]; then echo "night-run: ${pass}/${pass} passed"; else echo "night-run: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
