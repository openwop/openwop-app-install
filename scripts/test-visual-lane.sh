#!/usr/bin/env bash
# Behaviour test for the non-blocking visual lane: scripts/visual-rebaseline.sh and
# scripts/visual-nightly.sh. Offline: a throwaway repo with a bare `origin`, a fake `gh`
# that keeps PR comments and labels in a temp dir, a fake recorder in place of the pinned
# Playwright image (OPENWOP_VISUAL_RECORD_CMD), and a stub release bus.
#
# Proves, for visual-rebaseline.sh:
#   - a changed image is committed to the PR branch as `chore(visual): re-record screenshots
#     for <short sha>` with a Signed-off-by, pushed, ONE marked comment posted with before /
#     after / diff links, and the `visual-review` label added;
#   - a re-run with another change EDITS that comment (PATCH), never posts a second one;
#   - when the owner pushes while it records, the plain push is rejected: the owner's commit
#     stays the tip, nothing is commented or labelled, and the run exits 0 "skipped";
#   - no changed image: no commit, no push;
# and for visual-nightly.sh:
#   - drift publishes ONE note (kind note, to *, re visual:<repo>, the image named) with the
#     bus account and bucket set; a clean run publishes nothing; a recorder that fails
#     without rewriting anything publishes a note and exits 1.
#
# Red when (sabotage-witnessed): the push is forced (the owner's commit is overwritten);
# the comment lookup is dropped (a second comment appears); the nightly ignores rewritten
# images (no note).
set -uo pipefail
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/visual-lane-test.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
pass=0; fail=0
ok() { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass + 1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail + 1)); }
check() { if [ "$1" = "$2" ]; then ok "$3"; else bad "$3 (got '$1', want '$2')"; fi; }
has() { if grep -qF -- "$2" <<<"$1"; then ok "$3"; else bad "$3 (no '$2')"; fi; }

export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
g() { git -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false -c init.defaultBranch=main "$@"; }

# ── fixture: origin + a checkout with main and a PR branch ───────────────────
g init --quiet --bare "$TMP/origin.git"
g clone --quiet "$TMP/origin.git" "$TMP/repo" 2>/dev/null
SNAP=frontend/react/e2e/x.spec.ts-snapshots
mkdir -p "$TMP/repo/$SNAP"
printf 'old-a' > "$TMP/repo/$SNAP/a-chromium-pinned.png"
printf 'old-b' > "$TMP/repo/$SNAP/b-chromium-pinned.png"
g -C "$TMP/repo" add -A && g -C "$TMP/repo" commit --quiet -m base && g -C "$TMP/repo" push --quiet origin HEAD:main
g -C "$TMP/repo" checkout --quiet -b feat && echo change > "$TMP/repo/ui.css"
g -C "$TMP/repo" add -A && g -C "$TMP/repo" commit --quiet -m 'feat: ui' && g -C "$TMP/repo" push --quiet origin feat
g -C "$TMP/repo" config user.name t; g -C "$TMP/repo" config user.email t@example.invalid

# ── fake gh ──────────────────────────────────────────────────────────────────
STATE="$TMP/gh"; mkdir -p "$STATE/comments" "$TMP/bin"
cat > "$TMP/bin/gh" <<EOF
#!/usr/bin/env bash
S="$STATE"; ORIGIN="$TMP/origin.git"
echo "\$*" >> "\$S/calls.log"
case "\$1 \$2" in
  "repo view") echo acme/widget ;;
  "pr view") printf '{"headRefName":"feat","headRefOid":"%s","isCrossRepository":false,"state":"OPEN"}\n' "\$(git -C "\$ORIGIN" rev-parse refs/heads/feat)" ;;
  "label create") ;;
  "pr edit") echo "\$*" >> "\$S/labels.log" ;;
  api*)
    shift; method=GET; body=""; path=""
    while [ "\$#" -gt 0 ]; do case "\$1" in -X) method="\$2"; shift 2 ;; -f) body="\${2#body=}"; shift 2 ;; --jq|--paginate) [ "\$1" = --jq ] && shift; shift ;; *) path="\$1"; shift ;; esac; done
    case "\$method" in
      GET) for f in "\$S"/comments/*; do [ -f "\$f" ] && grep -qF 'openwop:visual-rebaseline' "\$f" && basename "\$f"; done; exit 0 ;;
      POST) n=\$(( \$(ls "\$S/comments" | wc -l) + 101 )); printf '%s' "\$body" > "\$S/comments/\$n"; echo "https://github.com/acme/widget/pull/7#issuecomment-\$n" ;;
      PATCH) id="\${path##*/}"; printf '%s' "\$body" > "\$S/comments/\$id"; echo "PATCH \$id" >> "\$S/patch.log" ;;
    esac ;;
esac
EOF
chmod +x "$TMP/bin/gh"
export PATH="$TMP/bin:$PATH" OPENWOP_VISUAL_SKIP_PROVISION=1 OPENWOP_HEAVY=/nonexistent
export OPENWOP_NIGHT_CONFIG="$TMP/night-repos"; printf 'widget=%s\n' "$TMP/repo" > "$OPENWOP_NIGHT_CONFIG"

# Fake recorder: rewrites the image named by $FAKE_IMG with $FAKE_BYTES; with $FAKE_OWNER_PUSH
# set, the PR owner pushes a commit to `feat` while it "records".
cat > "$TMP/record.sh" <<EOF
#!/usr/bin/env bash
if [ -n "\${FAKE_OWNER_PUSH:-}" ]; then
  d="$TMP/owner-\$\$"; git clone --quiet "$TMP/origin.git" "\$d" 2>/dev/null && git -C "\$d" checkout --quiet feat
  echo owner > "\$d/owner.txt"; git -C "\$d" add -A
  git -C "\$d" -c user.name=o -c user.email=o@x.invalid -c commit.gpgsign=false commit --quiet -m 'owner work'
  git -C "\$d" push --quiet origin feat
fi
[ -n "\${FAKE_IMG:-}" ] && printf '%s' "\$FAKE_BYTES" > "frontend/react/e2e/x.spec.ts-snapshots/\$FAKE_IMG"
exit "\${FAKE_RC:-0}"
EOF
chmod +x "$TMP/record.sh"
export OPENWOP_VISUAL_RECORD_CMD="bash $TMP/record.sh"
tip() { git -C "$TMP/origin.git" rev-parse refs/heads/feat; }
ncomments() { ls "$STATE/comments" | wc -l | tr -d ' '; }

echo "▶ visual-rebaseline: a changed image is committed, pushed, commented and labelled"
before="$(tip)"
out="$(FAKE_IMG=a-chromium-pinned.png FAKE_BYTES=new-a bash "$ROOT/scripts/visual-rebaseline.sh" --repo widget 7 2>&1)"; rc=$?
check "$rc" 0 "exit 0"
after="$(tip)"
check "$(git -C "$TMP/origin.git" rev-parse "$after^")" "$before" "the re-record commit sits on the PR head"
check "$(git -C "$TMP/origin.git" log -1 --format=%s "$after")" "chore(visual): re-record screenshots for ${before:0:9}" "commit subject names the short sha"
has "$(git -C "$TMP/origin.git" log -1 --format=%b "$after")" "Signed-off-by:" "commit is signed off"
check "$(git -C "$TMP/origin.git" show "$after:$SNAP/a-chromium-pinned.png")" "new-a" "the new image is what was pushed"
check "$(git -C "$TMP/origin.git" diff --name-only "$before" "$after")" "$SNAP/a-chromium-pinned.png" "only the changed image is committed"
check "$(ncomments)" 1 "one comment"
c="$(cat "$STATE"/comments/*)"
has "$c" "a-chromium-pinned.png" "comment names the image"
has "$c" "blob/$before/$SNAP/a-chromium-pinned.png?raw=true" "comment links the BEFORE image at the PR head"
has "$c" "blob/$after/$SNAP/a-chromium-pinned.png?raw=true" "comment links the AFTER image at the new commit"
has "$c" "commit/$after#diff-$(printf '%s' "$SNAP/a-chromium-pinned.png" | shasum -a 256 | cut -d' ' -f1)" "comment links GitHub's diff for the file"
has "$(cat "$STATE/labels.log" 2>/dev/null)" "--add-label visual-review" "visual-review label added"

echo "▶ visual-rebaseline: a re-run edits the same comment in place"
out="$(FAKE_IMG=b-chromium-pinned.png FAKE_BYTES=new-b bash "$ROOT/scripts/visual-rebaseline.sh" --repo widget 7 2>&1)"; rc=$?
check "$rc" 0 "exit 0"
check "$(ncomments)" 1 "still one comment"
has "$(cat "$STATE/patch.log" 2>/dev/null)" "PATCH 101" "the existing comment was PATCHed"
has "$(cat "$STATE"/comments/*)" "b-chromium-pinned.png" "the edited comment lists the new image"

echo "▶ visual-rebaseline: the owner pushed meanwhile — the plain push is rejected, then skip"
: > "$STATE/labels.log"; cp "$STATE/comments/101" "$TMP/comment-before"
out="$(FAKE_OWNER_PUSH=1 FAKE_IMG=a-chromium-pinned.png FAKE_BYTES=newer-a bash "$ROOT/scripts/visual-rebaseline.sh" --repo widget 7 2>&1)"; rc=$?
check "$rc" 0 "exit 0"
has "$out" "skipped" "says skipped"
check "$(git -C "$TMP/origin.git" log -1 --format=%s refs/heads/feat)" "owner work" "the owner's commit is still the tip (nothing forced)"
check "$(cmp -s "$STATE/comments/101" "$TMP/comment-before" && echo same)" same "the comment was not touched"
check "$(cat "$STATE/labels.log")" "" "no label call"

echo "▶ visual-rebaseline: nothing changed — no commit, no push"
before="$(tip)"
out="$(bash "$ROOT/scripts/visual-rebaseline.sh" --repo widget 7 2>&1)"; rc=$?
check "$rc" 0 "exit 0"
check "$(tip)" "$before" "the branch did not move"
check "$(git -C "$TMP/repo" worktree list | wc -l | tr -d ' ')" 1 "the scratch worktrees were removed"

echo "▶ visual-nightly: drift on main is one note on the bus"
cat > "$TMP/bus.mjs" <<EOF
import { appendFileSync } from 'node:fs';
appendFileSync('$TMP/bus.log', JSON.stringify({ argv: process.argv.slice(2), account: process.env.CLOUDSDK_CORE_ACCOUNT, bucket: process.env.OPENWOP_RELEASE_BUS_BUCKET }) + '\n');
EOF
export OPENWOP_VISUAL_BUS_SCRIPT="$TMP/bus.mjs"
main_sha="$(git -C "$TMP/origin.git" rev-parse refs/heads/main)"
out="$(FAKE_IMG=a-chromium-pinned.png FAKE_BYTES=drifted bash "$ROOT/scripts/visual-nightly.sh" --repo widget 2>&1)"; rc=$?
check "$rc" 0 "exit 0"
check "$(wc -l < "$TMP/bus.log" | tr -d ' ')" 1 "one publish"
n="$(node -e "const l=require('fs').readFileSync('$TMP/bus.log','utf8').trim().split('\n').pop();const j=JSON.parse(l);const e=JSON.parse(j.argv[1]);console.log([j.argv[0],e.kind,e.to,e.re,e.from.startsWith('visual-nightly@'),j.account,j.bucket].join('|'));console.error(e.text)" 2>"$TMP/note.txt")"
check "$n" "publish|note|*|visual:widget|true|admin@myndhyve.ai|openwop-dev-release-queue" "note shape, account and bucket"
has "$(cat "$TMP/note.txt")" "a-chromium-pinned.png" "note names the drifted image"
has "$(cat "$TMP/note.txt")" "${main_sha:0:9}" "note names main's commit"
check "$(git -C "$TMP/origin.git" rev-parse refs/heads/main)" "$main_sha" "nothing pushed to main"

echo "▶ visual-nightly: a clean run publishes nothing; a failed recorder is reported"
: > "$TMP/bus.log"
bash "$ROOT/scripts/visual-nightly.sh" --repo widget >/dev/null 2>&1; rc=$?
check "$rc" 0 "clean: exit 0"
check "$(wc -l < "$TMP/bus.log" | tr -d ' ')" 0 "clean: no note"
FAKE_RC=1 bash "$ROOT/scripts/visual-nightly.sh" --repo widget >/dev/null 2>&1; rc=$?
check "$rc" 1 "recorder failure: exit 1"
has "$(cat "$TMP/bus.log")" "exited 1" "recorder failure: a note says so"

echo "▶ the default e2e run never takes a screenshot spec (ADR 1206)"
# The policy lives in package.json: test:e2e (what the gate runs) must skip @visual,
# and only test:e2e:visual (the advisory lane) runs it. Drop either and a screenshot
# could block a merge again.
scripts_json="$(node -e 'const s=require(process.argv[1]).scripts;console.log(JSON.stringify([s["test:e2e"]||"",s["test:e2e:visual"]||"",s["test:e2e:serial"]||""]))' "$ROOT/frontend/react/package.json")"
e2e="$(node -e 'console.log(JSON.parse(process.argv[1])[0])' "$scripts_json")"
vis="$(node -e 'console.log(JSON.parse(process.argv[1])[1])' "$scripts_json")"
ser="$(node -e 'console.log(JSON.parse(process.argv[1])[2])' "$scripts_json")"
case "$e2e" in *--grep-invert*@visual*) ok "test:e2e skips @visual" ;; *) bad "test:e2e skips @visual — got: $e2e" ;; esac
case "$vis" in *"--grep @visual"*) ok "test:e2e:visual runs only @visual" ;; *) bad "test:e2e:visual runs only @visual — got: $vis" ;; esac
case "$ser" in *"--grep-invert @visual"*) ok "test:e2e:serial skips @visual" ;; *) bad "test:e2e:serial skips @visual — got: $ser" ;; esac

printf '\nvisual lane: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
