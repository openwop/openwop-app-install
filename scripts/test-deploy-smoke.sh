#!/usr/bin/env bash
# Behaviour tests for the post-deploy smoke + automatic rollback
# (scripts/lib/deploy-smoke.mjs, scripts/lib/deploy-rollback.sh, their wiring in
# scripts/deploy.sh).
#
# Everything is fake: gcloud is a script over a state directory, Firebase Hosting
# and the deployed app are one loopback stub, and the browser is a probe command
# that reports a BLANK page while the bad version is live. Nothing real is read or
# written. The real-Chromium arms (the judge against real pages) live in
# scripts/test-deploy-smoke.mjs and run first.
#
# Every arm can fail: the rollback arms go red if the rollback is removed or
# shifts `--to-latest`, the "flag off" arm goes red if the rollback fires without
# the flag, the superseded arm goes red if the ownership guard is dropped, and the
# refuse-before-ship arms go red if a deploy with no rollback target is allowed.
#
#   bash scripts/test-deploy-smoke.sh

set -uo pipefail
unset GOOGLE_APPLICATION_CREDENTIALS CLOUDSDK_ACTIVE_CONFIG_NAME CLOUDSDK_CORE_PROJECT OPENWOP_DEPLOY_AUTO_ROLLBACK OPENWOP_DEPLOY_SMOKE OPENWOP_SMOKE_ROUTES
export OPENWOP_RELEASE_BUS=off
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null' EXIT

pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
check() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected $2, got $3)"; fi; }

echo "== deploy-smoke.mjs: the judge + real Chromium against real pages =="
if node --test --test-concurrency=1 "$SRC/scripts/test-deploy-smoke.mjs"; then ok "deploy-smoke unit + browser arms"; else bad "deploy-smoke unit + browser arms"; fi

# ── fixture root: the REAL libs, a fake verify-deploy.sh ─────────────────────
FX="$TMP/root"; mkdir -p "$FX/scripts/lib" "$FX/frontend/react"
for f in deploy-rollback.sh deploy-smoke.mjs deploy-timing.mjs entry-module.mjs cloud-monitoring.mjs cert-side-readiness.mjs deploy-ledger.mjs release-bus.mjs gcloud-storage.mjs pg-contract-grant.mjs; do cp "$SRC/scripts/lib/$f" "$FX/scripts/lib/$f"; done
# The ADR 1169 F5 canary judge + notifier: deploy_canary_gate and rollback_run call it.
cp "$SRC/scripts/deploy-canary.mjs" "$FX/scripts/deploy-canary.mjs"
export OPENWOP_DEPLOY_LEDGER="$TMP/ledger.jsonl"
printf '#!/usr/bin/env bash\necho "  (fake verify-deploy $*)"; exit "${FAKE_VERIFY_RC:-0}"\n' > "$FX/scripts/verify-deploy.sh"
printf '{"projects":{"default":"fbp"},"targets":{"fbp":{"hosting":{"app":["site-x"]}}}}\n' > "$FX/frontend/react/.firebaserc"
# The fixture is a git repo whose tags OLDCOMMIT / NEWCOMMIT stand in for the two
# commits: the backend rollback compares their migration files (ADR 1198).
MIG="backend/typescript/src/storage/postgres/schema.ts"
fxgit() { git -C "$FX" -c user.name=t -c user.email=t@t -c commit.gpgsign=false "$@" >/dev/null 2>&1; }
fxgit init -q
mkdir -p "$FX/$(dirname "$MIG")"; echo 'MIGRATIONS v1' > "$FX/$MIG"; echo a > "$FX/app.txt"
fxgit add "$MIG" app.txt; fxgit commit -qm old; fxgit tag OLDCOMMIT
echo b > "$FX/app.txt"; fxgit add app.txt; fxgit commit -qm new; fxgit tag NEWCOMMIT; NEW_PLAIN=$(git -C "$FX" rev-parse HEAD)
retag_new_with_migration() { # NEWCOMMIT now adds a migration
  echo 'MIGRATIONS v2' > "$FX/$MIG"; fxgit add "$MIG"; fxgit commit -qm migrate; fxgit tag -f NEWCOMMIT
}
retag_new_plain() { fxgit tag -f NEWCOMMIT "$NEW_PLAIN"; }

ST="$TMP/state"; mkdir -p "$ST"
LOG="$TMP/calls.log"

# ── the stub: the deployed app + the Hosting REST API, over $ST ──────────────
PORT_FILE="$TMP/port"
python3 -c '
import sys, os, json, http.server, socketserver, urllib.parse
ST, LOG = sys.argv[1], sys.argv[2]
rd = lambda n, d="": open(os.path.join(ST, n)).read().strip() if os.path.exists(os.path.join(ST, n)) else d
wr = lambda n, v: open(os.path.join(ST, n), "w").write(v)
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def send(self, code, obj):
        b = json.dumps(obj).encode(); self.send_response(code)
        self.send_header("Content-Type", "application/json"); self.send_header("Content-Length", str(len(b)))
        self.end_headers(); self.wfile.write(b)
    # Like the real firebasehosting API: a user token needs a quota project (X-Goog-User-Project),
    # else 403 "requires a quota project" (2026-12-05, the Air).
    def authed(self): return self.headers.get("Authorization") == "Bearer fake-token" and self.headers.get("X-Goog-User-Project") == "fbp"
    def do_GET(self):
        p = urllib.parse.urlparse(self.path).path
        if p == "/api/readiness": return self.send(200, {"status": "ok", "build": {"commit": rd("be_commit")}})
        if p == "/build-info.json": return self.send(200, {"commit": rd("fe_commit"), "dirty": False})
        if p == "/v1beta1/sites/site-x/channels/live":
            if not self.authed(): return self.send(401, {"error": "unauthenticated"})
            return self.send(200, {"release": {"version": {"name": "sites/site-x/versions/" + rd("live")}}})
        self.send(404, {})
    def do_POST(self):
        u = urllib.parse.urlparse(self.path); q = urllib.parse.parse_qs(u.query)
        open(LOG, "a").write("POST " + self.path + "\n")
        if u.path == "/v1beta1/sites/site-x/channels/live/releases" and self.authed():
            if os.path.exists(os.path.join(ST, "hosting_fail")): return self.send(500, {"error": "boom"})
            v = q.get("versionName", [""])[0].rsplit("/", 1)[-1]
            wr("live", v); wr("fe_commit", rd("commit_of_" + v))
            return self.send(200, {"name": "sites/site-x/channels/live/releases/1", "version": {"name": "sites/site-x/versions/" + v}})
        self.send(400, {"error": "bad"})
class Q(socketserver.ThreadingTCPServer): allow_reuse_address = True; daemon_threads = True
with Q(("127.0.0.1", 0), H) as s:
    print(s.server_address[1], flush=True); s.serve_forever()
' "$ST" "$LOG" > "$PORT_FILE" 2>/dev/null &
STUB_PID=$!
for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
PORT=$(head -1 "$PORT_FILE")
[ -n "$PORT" ] || { echo "stub did not start" >&2; exit 1; }

# ── fake gcloud over $ST ──────────────────────────────────────────────────────
FB="$TMP/bin"; mkdir -p "$FB"
cat > "$FB/gcloud" <<'FAKE'
#!/usr/bin/env bash
echo "gcloud $*" >> "$FAKE_LOG"
rd() { cat "$FAKE_ST/$1" 2>/dev/null; }
case "$*" in
  "auth print-access-token"*) echo fake-token ;;
  *"run services describe"*)
    if [ -f "$FAKE_ST/split" ]; then
      printf '{"status":{"traffic":[{"revisionName":"rev-a","percent":50},{"revisionName":"rev-b","percent":50}]}}'
    else
      printf '{"status":{"traffic":[{"revisionName":"%s","percent":100},{"revisionName":"rev-other","percent":0}]}}' "$(rd serving)"
    fi ;;
  *"run revisions describe"*)
    rev="$4"; ready=True; [ -f "$FAKE_ST/notready_$rev" ] && ready=False
    printf '{"spec":{"containers":[{"env":[{"name":"OPENWOP_BUILD_COMMIT","value":"%s"}]}]},"status":{"conditions":[{"type":"Ready","status":"%s"}]}}' "$(rd "commit_of_$rev")" "$ready" ;;
  *"run services update-traffic"*)
    [ -f "$FAKE_ST/traffic_fail" ] && exit 1
    to=""; prev=""; for a in "$@"; do [ "$prev" = "--to-revisions" ] && to="$a"; prev="$a"; done
    rev="${to%=100}"; [ "$to" = "$rev=100" ] || exit 2
    echo "$rev" > "$FAKE_ST/serving"; rd "commit_of_$rev" > "$FAKE_ST/be_commit" ;;
  *) echo "fake gcloud: unexpected: $*" >&2; exit 9 ;;
esac
FAKE
# The browser stand-in: BLANK while version vBAD is live (or `all_blank`), else a
# rendered page. Logs each URL it was asked for.
cat > "$FB/fake-probe" <<'FAKE'
#!/usr/bin/env bash
echo "probe $1" >> "$FAKE_LOG"
if [ -f "$FAKE_ST/all_blank" ] || [ "$(cat "$FAKE_ST/live")" = vBAD ]; then
  printf '{"docStatus":200,"mainScript":{"url":"x","status":200,"contentType":"text/javascript"},"rootFound":true,"rootChildren":0,"rootTextLen":0,"pageErrors":[]}'
else
  printf '{"docStatus":200,"mainScript":{"url":"x","status":200,"contentType":"text/javascript"},"rootFound":true,"rootChildren":3,"rootTextLen":120,"pageErrors":[]}'
fi
FAKE
chmod +x "$FB/gcloud" "$FB/fake-probe"

reset_state() { # before the deploy: rev-old / vOLD serve commit OLD
  rm -f "$ST"/* "$LOG" "$OPENWOP_DEPLOY_LEDGER"; : > "$LOG"
  echo rev-old > "$ST/serving"; echo vOLD > "$ST/live"
  echo OLDCOMMIT > "$ST/be_commit"; echo OLDCOMMIT > "$ST/fe_commit"
  echo OLDCOMMIT > "$ST/commit_of_rev-old"; echo OLDCOMMIT > "$ST/commit_of_vOLD"
  echo NEWCOMMIT > "$ST/commit_of_rev-new"; echo NEWCOMMIT > "$ST/commit_of_vBAD"
}
ship_bad() { # what the deploy put live: rev-new + vBAD (a BLANK frontend)
  echo rev-new > "$ST/serving"; echo vBAD > "$ST/live"
  echo NEWCOMMIT > "$ST/be_commit"; echo NEWCOMMIT > "$ST/fe_commit"
}
ship_good() { # a release that renders
  ship_bad; echo vGOOD > "$ST/live"; echo NEWCOMMIT > "$ST/commit_of_vGOOD"
}

# run_gate <env…> — record, ship, mark, post-ship gate, in a subshell exactly as
# deploy.sh orders them. Prints the gate's output; the exit code is the gate's.
run_gate() {
  ( export PATH="$FB:$PATH" FAKE_ST="$ST" FAKE_LOG="$LOG" ROOT="$FX" SHA=NEWCOMMIT DO_BACKEND=1 DO_FRONTEND=1 \
      BASE="http://127.0.0.1:$PORT" OPENWOP_HOSTING_API="http://127.0.0.1:$PORT" \
      OPENWOP_DEPLOY_SERVICE=svc OPENWOP_DEPLOY_PROJECT=proj OPENWOP_DEPLOY_REGION=r1 OPENWOP_DEPLOY_ACCOUNT=dep@x.iam \
      OPENWOP_DEPLOY_FIREBASE_PROJECT=fbp OPENWOP_DEPLOY_HOSTING_TARGET=app OPENWOP_SMOKE_PROBE_CMD="$FB/fake-probe" \
      OPENWOP_SMOKE_ROUTES=/,/dashboard OPENWOP_SMOKE_ATTEMPTS=1 OPENWOP_SMOKE_RETRY_WAIT_S=0 \
      OPENWOP_ROLLBACK_SMOKE_ATTEMPTS=1 OPENWOP_ROLLBACK_SMOKE_WAIT_S=0 OPENWOP_ROLLBACK_CONVERGE_S=0 OPENWOP_ROLLBACK_POLL_S=1 "$@"
    release_bus() { echo "bus $*" >> "$FAKE_LOG"; }
    . "$ROOT/scripts/lib/deploy-rollback.sh"
    rollback_preflight || exit 10
    rollback_record backend || exit 11
    rollback_record frontend || exit 12
    [ -n "${PRE_SHIP_HOOK:-}" ] && eval "$PRE_SHIP_HOOK"
    if [ "${SHIP:-bad}" = good ]; then ship_good; else ship_bad; fi
    rollback_mark_shipped backend rev-new
    rollback_mark_shipped frontend
    [ -n "${POST_SHIP_HOOK:-}" ] && eval "$POST_SHIP_HOOK"
    deploy_post_ship_gate NEWCOMMIT --after-deploy || exit $?
    # ADR 1169 F5: the canary judges AFTER verify + smoke passed (deploy.sh order).
    if [ -n "${CANARY_METRICS:-}" ]; then
      deploy_canary_gate --new-rev rev-new --prev-rev rev-old --sha NEWCOMMIT --shift-at "$(date -u +%s)"
    fi
  ) 2>&1
}
# canary_metrics healthy|breach — a fake Cloud Monitoring file for rev-old / rev-new.
canary_metrics() {
  local f="$TMP/metrics-$1.json"
  case "$1" in
    healthy) printf '{"rev-old":{"requests":1000,"r5xx":3,"p95Ms":120,"errorLogs":2},"rev-new":{"requests":1000,"r5xx":4,"p95Ms":140,"errorLogs":2}}' > "$f" ;;
    breach)  printf '{"rev-old":{"requests":1000,"r5xx":2,"p95Ms":120,"errorLogs":1},"rev-new":{"requests":400,"r5xx":60,"p95Ms":130,"errorLogs":1}}' > "$f" ;;
    # ADR 1253 P2 rollback drill: the same breach, keyed by placeholder, because a
    # drill cannot know the name Cloud Run will give the new revision.
    breach-placeholder) printf '{"previous":{"requests":1000,"r5xx":2,"p95Ms":120,"errorLogs":1},"new":{"requests":400,"r5xx":60,"p95Ms":130,"errorLogs":1}}' > "$f" ;;
  esac
  printf '%s' "$f"
}
CANARY_ENV=(OPENWOP_CANARY_MIN=0.02 OPENWOP_CANARY_POLL_S=0.5 OPENWOP_CANARY_LAG_S=0)

echo "== a BLANK release with OPENWOP_DEPLOY_AUTO_ROLLBACK=1 is rolled back =="
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1); rc=$?
check "exit 3: rolled back and the previous release re-verified" 3 "$rc"
grep -q 'gcloud run services update-traffic svc --to-revisions rev-old=100 --region r1 --project proj --account dep@x.iam --quiet' "$LOG" \
  && ok "backend: traffic shifted BY NAME to the recorded revision (rev-old=100), with the deploy identity" \
  || bad "backend: no by-name update-traffic to rev-old=100: $(grep update-traffic "$LOG")"
grep -q -- '--to-latest' "$LOG" && bad "a rollback used --to-latest (resolves by serial, ADR 0631)" || ok "  ...and never --to-latest"
grep -q 'POST /v1beta1/sites/site-x/channels/live/releases?versionName=sites/site-x/versions/vOLD' "$LOG" \
  && ok "frontend: a new live release of the RECORDED version (vOLD) was created" || bad "frontend: no release of vOLD: $(grep POST "$LOG")"
check "  ...live channel serves vOLD again" vOLD "$(cat "$ST/live")"
check "  ...backend serves rev-old again" rev-old "$(cat "$ST/serving")"
fl=$(grep -n 'POST /v1beta1' "$LOG" | head -1 | cut -d: -f1); bl=$(grep -n 'update-traffic' "$LOG" | head -1 | cut -d: -f1)
[ -n "$fl" ] && [ -n "$bl" ] && [ "$fl" -lt "$bl" ] && ok "  ...frontend rolled back BEFORE the backend (the safe skew)" || bad "  ...rollback order wrong (frontend line $fl, backend line $bl)"
grep -q 'bus publish {"kind":"deploy","phase":"rollback","commit":"NEWCOMMIT","reason":"smoke failed","halves":"frontend,backend","result":"ROLLED_BACK","toRevision":"rev-old","toBackendCommit":"OLDCOMMIT","toHostingVersion":"sites/site-x/versions/vOLD"' "$LOG" \
  && ok "  ...a rollback event was published on the release bus" || bad "  ...no/incorrect bus event: $(grep '^bus' "$LOG")"
case "$out" in *"smoke     FAIL     / — "*"BLANK"*) ok "  ...the smoke said WHY (BLANK)" ;; *) bad "  ...the smoke failure was not explained: $out" ;; esac
[ "$(grep -c '^probe ' "$LOG")" -ge 4 ] && ok "  ...and the previous release was RE-SMOKED after the rollback" || bad "  ...no re-smoke after rollback ($(grep -c '^probe ' "$LOG") probes)"

echo "== a release that MIGRATED the database: backend left for a human, frontend rolled back =="
reset_state; retag_new_with_migration
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1); rc=$?
check "exit 4: not a confirmed rollback" 4 "$rc"
grep -q 'update-traffic' "$LOG" && bad "backend traffic was shifted back across a migration: $(grep update-traffic "$LOG")" || ok "  ...no update-traffic across a schema change"
check "  ...backend still serves this run's revision" rev-new "$(cat "$ST/serving")"
grep -q 'POST /v1beta1/sites/site-x/channels/live/releases?versionName=sites/site-x/versions/vOLD' "$LOG" \
  && ok "  ...the frontend half was still rolled back (the safe skew)" || bad "  ...frontend not rolled back: $(grep POST "$LOG")"
case "$out" in *"backend  REFUSED"*"migrations changed"*"$MIG"*) ok "  ...and it names the migration file" ;; *) bad "  ...no migration REFUSED line: $out" ;; esac
retag_new_plain
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 OPENWOP_ROLLBACK_MIGRATION_PATHS=no/such/file.ts); rc=$?
check "migration paths that do not exist → exit 4 (cannot show it is safe)" 4 "$rc"
grep -q 'update-traffic' "$LOG" && bad "  ...rolled back with no migration file to compare" || ok "  ...no update-traffic"
reset_state; echo "" > "$ST/commit_of_rev-old"
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1); rc=$?
check "an unstamped previous revision → exit 4" 4 "$rc"
case "$out" in *"backend  REFUSED"*"unstamped"*) ok "  ...and it says the commit is unstamped" ;; *) bad "  ...no unstamped REFUSED line: $out" ;; esac

echo "== the same release with the flag OFF is left alone =="
reset_state
out=$(run_gate); rc=$?
check "exit 1: not verified, nothing undone" 1 "$rc"
grep -q 'update-traffic\|^POST' "$LOG" && bad "a mutation ran with auto-rollback off: $(grep 'update-traffic\|^POST' "$LOG")" || ok "  ...no update-traffic and no Hosting release"
case "$out" in *"Auto-rollback is off"*) ok "  ...and it says auto-rollback is off" ;; *) bad "  ...silent about the flag: $out" ;; esac
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=true); rc=$?
check "only the exact value 1 enables it (=true is OFF)" 1 "$rc"

echo "== a VERIFY failure rolls back without smoking =="
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 FAKE_VERIFY_RC=1 SHIP=good); rc=$?
check "exit 3 on verify failure" 3 "$rc"
grep -q '"reason":"verify failed"' "$LOG" && ok "  ...the bus event names the reason" || bad "  ...wrong reason: $(grep '^bus' "$LOG")"
awk '/^probe /{p=NR} /update-traffic/{t=NR} END{exit !(t && (!p || p>t))}' "$LOG" && ok "  ...no smoke before the rollback (verify already failed)" || bad "  ...smoked before rolling back"

echo "== a healthy release is not touched =="
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 SHIP=good); rc=$?
check "exit 0" 0 "$rc"
grep -q 'update-traffic\|^POST' "$LOG" && bad "a healthy release was rolled back" || ok "  ...no rollback mutation"
[ "$(grep -c '^probe ' "$LOG")" = 2 ] && ok "  ...both configured routes were smoked (/, /dashboard)" || bad "  ...expected 2 probes, got $(grep -c '^probe ' "$LOG")"

echo "== never overwrite a NEWER release =="
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 FAKE_VERIFY_RC=1 POST_SHIP_HOOK='echo rev-peer > "$FAKE_ST/serving"; echo vPEER > "$FAKE_ST/live"'); rc=$?
check "exit 4 when both halves were superseded by a peer" 4 "$rc"
grep -q 'update-traffic\|^POST' "$LOG" && bad "a peer's newer release was overwritten: $(grep 'update-traffic\|^POST' "$LOG")" || ok "  ...neither the peer's revision nor its Hosting version was touched"
case "$out" in *"backend  REFUSED"*"not overwriting"*) ok "  ...and it says why" ;; *) bad "  ...no REFUSED line: $out" ;; esac

echo "== a rollback that does not take is NOT reported as one =="
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 POST_SHIP_HOOK='touch "$FAKE_ST/traffic_fail"'); rc=$?
check "update-traffic fails → exit 4" 4 "$rc"
grep -q '"result":"ROLLBACK_UNCONFIRMED"' "$LOG" && ok "  ...bus event says ROLLBACK_UNCONFIRMED" || bad "  ...bus event: $(grep '^bus' "$LOG")"
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 POST_SHIP_HOOK='touch "$FAKE_ST/hosting_fail"'); rc=$?
check "Hosting release create fails → exit 4" 4 "$rc"
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 POST_SHIP_HOOK='touch "$FAKE_ST/all_blank"'); rc=$?
check "the previous release does not render either (re-smoke fails) → exit 4" 4 "$rc"
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 POST_SHIP_HOOK='echo SOMETHINGELSE > "$FAKE_ST/commit_of_rev-old"'); rc=$?
check "/api/readiness never returns to the recorded commit → exit 4" 4 "$rc"

echo "== a rolled-back previous revision must be Ready, not only routed (ADR 1169 F5 confirm) =="
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 POST_SHIP_HOOK='touch "$FAKE_ST/notready_rev-old"'); rc=$?
check "the previous revision routes 100% but is not Ready → exit 4" 4 "$rc"
case "$out" in *"backend  FAILED"*"not Ready"*) ok "  ...and it says the revision is not Ready" ;; *) bad "  ...no not-Ready FAILED line: $out" ;; esac

echo "== the canary (ADR 1169 F5) is a judge; the rollback is the SAME executor =="
reset_state
out=$(run_gate CANARY_METRICS=1 OPENWOP_DEPLOY_AUTO_ROLLBACK=1 SHIP=good OPENWOP_CANARY_FAKE_METRICS="$(canary_metrics healthy)" "${CANARY_ENV[@]}"); rc=$?
check "a healthy canary → exit 0" 0 "$rc"
grep -q 'update-traffic\|^POST' "$LOG" && bad "  ...a healthy canary mutated something" || ok "  ...no rollback mutation"
grep -q '"healthy":true' "$OPENWOP_DEPLOY_LEDGER" 2>/dev/null && ok "  ...the deploy ledger records it healthy" || bad "  ...no healthy ledger record"

reset_state
out=$(run_gate CANARY_METRICS=1 OPENWOP_DEPLOY_AUTO_ROLLBACK=1 SHIP=good OPENWOP_CANARY_FAKE_METRICS="$(canary_metrics breach)" "${CANARY_ENV[@]}"); rc=$?
check "a canary breach → exit 3 (rolled back and re-verified)" 3 "$rc"
grep -q 'gcloud run services update-traffic svc --to-revisions rev-old=100 --region r1' "$LOG" \
  && ok "  ...through rollback_run: traffic BY NAME to the recorded revision" || bad "  ...no by-name shift to rev-old: $(grep update-traffic "$LOG")"
check "  ...backend serves rev-old again" rev-old "$(cat "$ST/serving")"
check "  ...and the frontend half of the same release is undone (vOLD)" vOLD "$(cat "$ST/live")"
grep -qE '"reason":"canary breach[^"]*5xx rate 15\.00%' "$LOG" && ok "  ...the bus rollback event names the canary breach" || bad "  ...bus event: $(grep '^bus publish' "$LOG")"
grep -q '^bus set-production --commit OLDCOMMIT --revision rev-old' "$LOG" && ok "  ...production is announced as the PREVIOUS release" || bad "  ...no set-production for rev-old: $(grep '^bus' "$LOG")"
case "$out" in *"fix-request openwop-app deploy NEWCOMMIT"*"rolled back: canary breach"*) ok "  ...a fix request went out" ;; *) bad "  ...no fix request: $out" ;; esac
grep -q '"healthy":false' "$OPENWOP_DEPLOY_LEDGER" 2>/dev/null && ok "  ...the deploy ledger records it UNHEALTHY" || bad "  ...no unhealthy ledger record"

reset_state
out=$(run_gate CANARY_METRICS=1 OPENWOP_DEPLOY_AUTO_ROLLBACK=1 SHIP=good OPENWOP_CANARY_FAKE_METRICS="$(canary_metrics breach-placeholder)" "${CANARY_ENV[@]}"); rc=$?
check "a breach keyed \"new\"/\"previous\" (the drill's fixture) → exit 3, rolled back" 3 "$rc"
grep -q 'gcloud run services update-traffic svc --to-revisions rev-old=100 --region r1' "$LOG" \
  && ok "  ...the placeholders resolved to the watched revisions, and traffic went back BY NAME" || bad "  ...no by-name shift to rev-old: $(grep update-traffic "$LOG")"

echo "== a canary breach AFTER A MIGRATION never rolls the backend back =="
reset_state; retag_new_with_migration
MSTATE="$TMP/mig-state.json"
printf '{"ran":true,"backupId":"b-77","restoreCommand":"gcloud sql backups restore b-77 --restore-instance=pg --backup-instance=pg --project=proj"}' > "$MSTATE"
out=$(run_gate CANARY_METRICS=1 OPENWOP_DEPLOY_AUTO_ROLLBACK=1 SHIP=good RB_MIGRATION_STATE="$MSTATE" OPENWOP_CANARY_FAKE_METRICS="$(canary_metrics breach)" "${CANARY_ENV[@]}"); rc=$?
check "exit 4: a person decides" 4 "$rc"
grep -q 'update-traffic' "$LOG" && bad "  ...the canary rolled the backend back across a migration: $(grep update-traffic "$LOG")" || ok "  ...no update-traffic across the schema change"
check "  ...backend still serves this run's revision" rev-new "$(cat "$ST/serving")"
case "$out" in *"backend  REFUSED"*"migrations changed"*"$MIG"*) ok "  ...the REFUSED line names the migration file" ;; *) bad "  ...no migration REFUSED line: $out" ;; esac
case "$out" in *"THE BACKEND WAS NOT ROLLED BACK"*"changed the database migrations"*) ok "  ...and the closing message says the backend stays, and why" ;; *) bad "  ...no clear closing message: $out" ;; esac
case "$out" in *"(NOT run):"*"gcloud sql backups restore b-77"*) ok "  ...the restore command is printed, not run" ;; *) bad "  ...no printed restore command: $out" ;; esac
grep -q 'sql backups restore' "$LOG" && bad "  ...a restore was RUN" || ok "  ...no restore was run"
grep -q '^bus set-production' "$LOG" && bad "  ...production was announced although a person must decide: $(grep '^bus set-production' "$LOG")" || ok "  ...production is not announced (unknown until a person decides)"
case "$out" in *"backend was NOT rolled back because the release changed migrations"*) ok "  ...the fix request says the backend was kept" ;; *) bad "  ...fix request text: $out" ;; esac
retag_new_plain

echo "== a canary breach with auto-rollback explicitly OFF is reported, not undone =="
reset_state
out=$(run_gate CANARY_METRICS=1 OPENWOP_DEPLOY_AUTO_ROLLBACK=0 SHIP=good OPENWOP_CANARY_FAKE_METRICS="$(canary_metrics breach)" "${CANARY_ENV[@]}"); rc=$?
check "exit 1" 1 "$rc"
grep -q 'update-traffic\|^POST' "$LOG" && bad "  ...rolled back with the switch off" || ok "  ...no mutation"
case "$out" in *"CANARY BREACH"*"LEFT LIVE"*) ok "  ...and it says the release is left live" ;; *) bad "  ...silent: $out" ;; esac

echo "== refuse BEFORE shipping when the deploy could not be undone =="
reset_state; touch "$ST/split"
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1); rc=$?
check "split traffic (no single rollback revision) + auto-rollback → refused at record (11)" 11 "$rc"
grep -q 'update-traffic\|^POST' "$LOG" && bad "  ...but something was mutated" || ok "  ...and nothing was mutated"
reset_state; touch "$ST/split"
out=$(run_gate PRE_SHIP_HOOK='rm -f "$FAKE_ST/split"'); rc=$?
check "split traffic with auto-rollback OFF still deploys (exit 1 from the blank smoke, not a refusal)" 1 "$rc"
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 OPENWOP_DEPLOY_HOSTING_SITE=no-such-site); rc=$?
check "an unreadable Hosting channel + auto-rollback → refused at record (12)" 12 "$rc"
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 OPENWOP_SMOKE_PROBE_CMD=); rc=$?
check "auto-rollback with no runnable smoke (no Playwright in the fixture root) → refused at preflight (10)" 10 "$rc"
reset_state
out=$(run_gate OPENWOP_SMOKE_PROBE_CMD= OPENWOP_DEPLOY_SMOKE=required); rc=$?
check "OPENWOP_DEPLOY_SMOKE=required with no runnable smoke → refused (10)" 10 "$rc"
reset_state
out=$(run_gate OPENWOP_SMOKE_PROBE_CMD= SHIP=good); rc=$?
check "smoke=auto, flag off, no browser → deploy proceeds (exit 0) ..." 0 "$rc"
case "$out" in *"SKIPPED"*"NOT a pass"*) ok "  ...and says the smoke was SKIPPED, not passed" ;; *) bad "  ...a skipped smoke read as a pass: $out" ;; esac
reset_state
out=$(run_gate OPENWOP_DEPLOY_AUTO_ROLLBACK=1 OPENWOP_HOSTING_API=https://evil.example); rc=$?
check "the bearer token is never sent to a non-googleapis, non-loopback Hosting API (refused at record)" 12 "$rc"

echo "== deploy.sh wiring =="
DS="$SRC/scripts/deploy.sh"
nc() { grep -nE "^[^#]*$1" "$DS" | head -1 | cut -d: -f1; }
pf=$(nc 'rollback_preflight'); rb=$(nc 'rollback_record backend'); gd=$(nc 'gcloud run deploy'); ms=$(nc 'rollback_mark_shipped backend "\$CREATED"')
ut=$(nc 'update-traffic "\$OPENWOP_DEPLOY_SERVICE" --to-revisions "\$CREATED=100"'); rf=$(nc 'rollback_record frontend'); fd=$(nc 'openwop_firebase "\$\{FB_DEPLOY_ARGS')
mf=$(nc 'rollback_mark_shipped frontend'); pg=$(nc 'deploy_post_ship_gate "\$\{VERIFY_ARGS')
if [ -n "$pf" ] && [ -n "$rb" ] && [ -n "$gd" ] && [ "$pf" -lt "$gd" ] && [ "$rb" -lt "$gd" ]; then ok "deploy.sh checks the gate and records the backend target BEFORE gcloud run deploy ($pf, $rb < $gd)"; else bad "deploy.sh record/preflight not before the backend upload (pf=$pf rb=$rb deploy=$gd)"; fi
if [ -n "$rf" ] && [ -n "$gd" ] && [ "$rf" -lt "$gd" ] && [ -n "$fd" ]; then ok "deploy.sh records the Hosting target before EITHER half ships ($rf < $gd)"; else bad "deploy.sh: frontend record (line $rf) is not before the backend ships ($gd)"; fi
if [ -n "$ms" ] && [ -n "$ut" ] && [ "$ms" -gt "$ut" ]; then ok "deploy.sh marks the shipped revision after the traffic shift"; else bad "deploy.sh: mark_shipped backend missing or before the shift (ms=$ms ut=$ut)"; fi
if [ -n "$mf" ] && [ -n "$fd" ] && [ "$mf" -gt "$fd" ]; then ok "deploy.sh marks the shipped Hosting version after firebase deploy"; else bad "deploy.sh: mark_shipped frontend missing (mf=$mf fd=$fd)"; fi
if [ -n "$pg" ] && ! grep -qE '^[^#]*bash "\$ROOT/scripts/verify-deploy.sh"' "$DS"; then ok "deploy.sh verifies through the post-ship gate (no bare verify left)"; else bad "deploy.sh: post-ship gate not used, or a bare verify remains"; fi
grep -A3 'deploy_post_ship_gate "\${VERIFY_ARGS' "$DS" | grep -q 'POST_SHIP_RC=\$?' && grep -q 'exit "\$POST_SHIP_RC"' "$DS" \
  && ok "deploy.sh exits with the gate's code (3 = rolled back, 4 = unconfirmed)" || bad "deploy.sh discards the gate's exit code"
cg=$(nc 'deploy_canary_gate --new-rev'); sp=$(nc 'release_bus set-production --commit "\$SHA"')
if [ -n "$pg" ] && [ -n "$cg" ] && [ -n "$sp" ] && [ "$pg" -lt "$cg" ] && [ "$cg" -lt "$sp" ]; then ok "deploy.sh: post-ship gate ($pg) → canary gate ($cg) → set-production ($sp)"; else bad "deploy.sh: order wrong (post-ship $pg, canary $cg, set-production $sp)"; fi
ve=$(nc 'release_bus publish .*phase[^a-z]*verified')
if [ -n "$ve" ] && [ -n "$pg" ] && [ -n "$cg" ] && [ "$pg" -lt "$ve" ] && [ "$ve" -lt "$cg" ]; then ok "deploy.sh announces 'verified' after the post-ship gate and before the canary ($pg < $ve < $cg; ADR 1253 P2)"; else bad "deploy.sh: 'verified' event missing or misplaced (post-ship $pg, verified $ve, canary $cg)"; fi
grep -A3 'deploy_canary_gate --new-rev' "$DS" | grep -q 'CANARY_RC=\$?' && grep -q 'exit "\$CANARY_RC"' "$DS" \
  && ok "deploy.sh exits with the canary gate's code" || bad "deploy.sh discards the canary gate's exit code"
grep -nE '^[^#]*deploy-canary\.mjs" rollback' "$DS" >/dev/null && bad "deploy.sh still calls a second rollback (deploy-canary.mjs rollback)" || ok "deploy.sh has ONE rollback path (no deploy-canary.mjs rollback)"
grep -q 'update-traffic' "$SRC/scripts/deploy-canary.mjs" && bad "deploy-canary.mjs shifts traffic (a second executor)" || ok "deploy-canary.mjs shifts no traffic (judge only)"
if grep -nE '^[^#]*--to-latest' "$SRC/scripts/lib/deploy-rollback.sh" "$DS" >/dev/null; then bad "--to-latest appears in executable code"; else ok "no --to-latest in deploy.sh or the rollback library"; fi

echo
echo "deploy-smoke: $pass passed, $fail failed"
[ "$fail" -eq 0 ]
