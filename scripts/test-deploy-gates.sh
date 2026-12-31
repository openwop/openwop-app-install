#!/usr/bin/env bash
# Behavioural tests for the deploy gates (ADR 0518 verify + ADR 0530 preflight).
#
# These are shell tools, so they have no vitest home — but they are the last thing
# standing between a stale worktree and production, and an untested guard is a
# guard nobody should trust. Each case below is a failure mode that has either
# HAPPENED (case: behind-origin) or would silently defeat the guard if it
# regressed (cases: unstamped-passes, lockout).
#
# Runs against fixture git repos + a local stub HTTP server. Touches nothing real.
#
#   bash scripts/test-deploy-gates.sh

set -uo pipefail
# HERMETIC: this harness must not inherit the ambient deploy identity. MEASURED
# 2026-11-28 — a train launched under the release environment
# (`set -a; . ~/.config/openwop/release.env`) exported GOOGLE_APPLICATION_CREDENTIALS,
# the new ADC branch in preflight took it, its client_email did not match the arm's
# OPENWOP_DEPLOY_ACCOUNT, and the Gate 7 arm reported "expected 0, got 1" for a
# reason that had nothing to do with the code under test. Arms that want a key set
# it explicitly on the command line, so clearing it here changes nothing for them.
unset GOOGLE_APPLICATION_CREDENTIALS CLOUDSDK_ACTIVE_CONFIG_NAME CLOUDSDK_CORE_PROJECT
# ADR 0991 — the scripts under test publish to the real cross-machine release
# bus by default; a test must never write to it.
export OPENWOP_RELEASE_BUS=off
# Isolation (2026-10-26): the merge-train runs below must not register with the
# machine's real broker (a fake 'train 4242' reached its log) nor publish a
# machine-wide train marker other repos' gates would wait on (scripts/lib/ci-claims.sh).
export OPENWOP_BROKER_OBSERVE=off
export OPENWOP_CI_CLAIMS_DIR=/dev/null/owp-ci-claims   # cannot be created: no marker is written or read
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"; [ -n "${STUB_PID:-}" ] && kill "$STUB_PID" 2>/dev/null' EXIT

pass=0; fail=0
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }
check(){ # check <desc> <expected-exit> <actual-exit>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected exit $2, got $3)"; fi
}

# ── a stub backend whose /api/readiness we control ──────────────────────────
# Bind an EPHEMERAL port and let the OS pick. A hard-coded port was the first
# version and it was wrong twice over: an orphaned server from a previous run
# squatted it (see below), and — on a machine where parallel sessions run `npm
# run ci` concurrently — a PEER's server was already listening on it. A test that
# fights other processes for a fixed port is a flaky test by construction.
#
# Start python DIRECTLY, not in a subshell: `$!` must be the server's own PID, or
# the trap kills a wrapper and leaves an orphan behind. That orphan then 404s
# every later run, which looked exactly like three real gate failures the first
# time this suite ran.
STUB_DIR="$TMP/stub"; mkdir -p "$STUB_DIR/api/.well-known"
# `verify-deploy.sh` also asserts the DEPLOYED capability document against the
# source (the four-day stale `recorded-outcome` advert). The stub must serve one,
# or every commit-logic case below fails for an unrelated reason — which is how
# this suite went red the first time the wire check landed.
#
# Emitted BY THE CHECKER rather than hand-written here: the fixture and the check
# then read the same SSoT, so they cannot disagree about the expected values. A
# second copy typed into this file would be exactly the drift the check exists to
# catch, reproduced in its own test.
#
# ADR 0550 P4. The checker also reads the CLAIMS stamp, resolved through
# `OPENWOP_BUILD_META_DIR` — the same seam `src/host/buildInfo.ts` and
# `src/host/conformanceClaims.ts` read. Point it at an EMPTY dir for the ordinary
# cases, BEFORE `--emit-expected` runs: otherwise this suite's verdict would move
# with whether the operator happened to run a certify recently, and a check that
# depends on unrelated local state is a flaky check — the lesson this suite
# already paid for once with ports. The stamped posture is staged deliberately in
# its own section further down.
CLAIMS_META="$TMP/nometa"; mkdir -p "$CLAIMS_META"
export OPENWOP_BUILD_META_DIR="$CLAIMS_META"
node "$(dirname "$0")/check-wire-claims.mjs" --emit-expected > "$STUB_DIR/api/.well-known/openwop"
PORT_FILE="$TMP/port"
python3 -c '
import sys, functools, http.server, socketserver
# The capability document and /api/readiness are EXTENSIONLESS, which
# SimpleHTTPRequestHandler serves as application/octet-stream. `check-wire-claims`
# refuses a non-JSON content-type on purpose — that is its guard against reading a
# a CDN 200 text/html app shell as a capability document - so an octet-stream
# stub reds every case here for a reason unrelated to what they test.
class H(http.server.SimpleHTTPRequestHandler):
    def guess_type(self, path):
        leaf = path.rsplit("/", 1)[-1]
        return "application/json" if "." not in leaf else super().guess_type(path)
    # ADR 0631 — verify-deploy probes a MANIFEST ROOT at the origin both ways. An
    # honest origin answers a request naming major 2 with JSON + the header and a
    # headerless browser with the SPA shell. The `.v2-dishonest` flag file makes
    # the stub answer the shell to BOTH — production as it stood on 2026-09-05 —
    # so the harness can prove the probe fails on exactly that.
    def do_GET(self):
        import os
        # A DEGRADED backend answers /api/readiness with 503 AND a full body. The
        # `.readiness-status` file holds the code the stub should send with the
        # `api/readiness` body — the case `curl -f` used to turn into "down".
        if self.path.split("?", 1)[0] == "/api/readiness":
            sf = os.path.join(self.directory, "api", ".readiness-status")
            bf = os.path.join(self.directory, "api", "readiness")
            if os.path.exists(sf) and os.path.exists(bf):
                code = int(open(sf).read().strip() or "503")
                body = open(bf, "rb").read()
                self.send_response(code); self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        # WHD-18 — the discovery document has TWO representations selected by
        # `OpenWOP-Version`. When `.well-known/openwop.v2` exists, a request naming
        # major 2 gets it; otherwise both get the one file (every older case).
        if self.path.split("?", 1)[0] == "/api/.well-known/openwop" and (self.headers.get("OpenWOP-Version") or "").startswith("2"):
            v2 = os.path.join(self.directory, "api", ".well-known", "openwop.v2")
            if os.path.exists(v2):
                body = open(v2, "rb").read()
                self.send_response(200); self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        # ADR 0840 D3 — the isolation probe through the public origin. Honest: the
        # frame policy in the CSP header. `.plugin-csp-replaced` makes the stub answer
        # with the APP policy instead, which is what Firebase does when the plugin
        # header rule loses (measured: it REPLACES the origin header).
        if self.path.split("?", 1)[0] == "/api/host/openwop-app/ui-plugin/isolation-probe":
            replaced = os.path.exists(os.path.join(self.directory, ".plugin-csp-replaced"))
            csp = "default-src \x27self\x27; connect-src \x27self\x27 https://*.run.app" if replaced else "sandbox allow-scripts; default-src \x27none\x27; script-src \x27unsafe-inline\x27 \x27unsafe-eval\x27; style-src \x27unsafe-inline\x27; img-src data: blob:"
            body = b"<!doctype html><title>probe</title>"
            self.send_response(200); self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Security-Policy", csp)
            self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
        if self.path.startswith("/runs/"):
            dishonest = os.path.exists(os.path.join(self.directory, ".v2-dishonest"))
            if self.headers.get("OpenWOP-Version") and not dishonest:
                body = b"{\"error\":\"not_found\",\"message\":\"run not found\"}"
                self.send_response(404); self.send_header("Content-Type", "application/json")
                self.send_header("OpenWOP-Version", "2.0"); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body); return
            self.path = "/index.html"
        return super().do_GET()
h = functools.partial(H, directory=sys.argv[1])
class Q(socketserver.TCPServer): allow_reuse_address = True
with Q(("127.0.0.1", 0), h) as srv:
    print(srv.server_address[1], flush=True)
    srv.serve_forever()
' "$STUB_DIR" > "$PORT_FILE" 2>/dev/null &
STUB_PID=$!

for _ in $(seq 1 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
PORT="$(tr -d '[:space:]' < "$PORT_FILE" 2>/dev/null)"
if [ -z "$PORT" ]; then
  echo "test-deploy-gates: stub server failed to start" >&2
  exit 2
fi
STUB="http://127.0.0.1:$PORT"
for _ in $(seq 1 50); do curl -fsS -o /dev/null "$STUB/" 2>/dev/null && break; sleep 0.1; done

set_live() { # set_live <commit|absent>
  rm -f "$STUB_DIR/api/.readiness-status"
  if [ "$1" = "absent" ]; then rm -f "$STUB_DIR/api/readiness"
  else printf '{"status":"ready","build":{"commit":"%s","stamped":true}}' "$1" > "$STUB_DIR/api/readiness"; fi
}
# The shape a real degraded backend returns (MEASURED 2026-09-06 on a white-label
# Cloud Run service with no managed AI key seeded): HTTP 503, status degraded,
# config+storage ok, and the commit right there in the body.
set_live_degraded() { # set_live_degraded <commit>
  printf '{"status":"degraded","build":{"commit":"%s","stamped":true},"checks":{"config":{"ok":true},"storage":{"ok":true},"managedProviders":[{"ready":false,"detail":"no server-held key seeded"}]}}' "$1" > "$STUB_DIR/api/readiness"
  printf '503' > "$STUB_DIR/api/.readiness-status"
}
# What a load balancer answers when the backend is actually gone: a 503 whose
# body is an HTML error page with no commit anywhere in it.
set_live_lb_error() {
  printf '<html><body><h1>503 Service Unavailable</h1></body></html>' > "$STUB_DIR/api/readiness"
  printf '503' > "$STUB_DIR/api/.readiness-status"
}

# ── a fixture repo with a real two-commit history ──────────────────────────
REPO="$TMP/repo"; ORIGIN="$TMP/origin.git"
git init -q --bare "$ORIGIN"
git init -q "$REPO"
( cd "$REPO"
  git config user.email t@t.test; git config user.name T; git config commit.gpgsign false
  git checkout -q -b main
  echo one > f
  # The real repo gitignores build-meta/ (the image stamp, #3106 Gate 4); the
  # fixture must too, or stamping HEAD trips the dirty-tree gate on the
  # harness's own contamination.
  printf 'build-meta/\n' > .gitignore
  git add f .gitignore; git commit -qm one
  git remote add origin "$ORIGIN"; git push -q origin main
) >/dev/null 2>&1
OLD=$(git -C "$REPO" rev-parse HEAD)
( cd "$REPO"; echo two > f; git add f; git commit -qm two; git push -q origin main ) >/dev/null 2>&1
NEW=$(git -C "$REPO" rev-parse HEAD)
# NOTE: invoke the script from $ROOT with cwd=$REPO. Copying it INTO the fixture
# would leave an untracked file there, and the dirty-tree gate would (correctly)
# fire on the harness's own contamination — which is exactly what happened the
# first time this suite ran.

# OPENWOP_DEPLOY_PROJECT blanked: the ADR 0655 D5 pin-drift arm queries REAL gcloud
# under a deploy environment, and an operator shell with deploy.env exported would
# otherwise make this harness network-bound and drift-dependent (the same reason
# V() below blanks it for verify-deploy).
run_preflight() { ( cd "$REPO" && BASE="$STUB" OPENWOP_DEPLOY_PROJECT= bash "$ROOT/scripts/preflight-deploy.sh" "$@" >/dev/null 2>&1; echo $? ); }
# #3106 Gate 4 — pass-expecting cases need the image stamp to describe HEAD.
stamp_head() { mkdir -p "$REPO/build-meta"; git -C "$REPO" rev-parse HEAD | tr -d '\n' > "$REPO/build-meta/commit.txt"; }

echo "== preflight-deploy (ADR 0530) =="

set_live "$OLD"
git -C "$REPO" checkout -q "$NEW" 2>/dev/null; git -C "$REPO" checkout -q main
stamp_head
check "PASSES on the tip with an ancestor live" 0 "$(run_preflight)"

# curl -f used to turn BOTH of these into "live commit unreadable (backend down,
# or pre-ADR-0518)" — one wrongly, one for the wrong reason.
set_live_degraded "$OLD"
check "PASSES with a DEGRADED (503) live that still reports an ancestor commit" 0 "$(run_preflight)"
set_live_lb_error
check "REFUSES (UNKNOWN) when readiness answers 503 with no commit — a load-balancer error page" 1 "$(run_preflight)"
set_live "$OLD"

# THE INCIDENT: a worktree behind origin/main, deployed after a newer merge landed.
git -C "$REPO" checkout -q "$OLD"
check "REFUSES a HEAD behind origin/main (the 2026-08-03 incident)" 1 "$(run_preflight)"
git -C "$REPO" checkout -q main

# ADR 0916 (P5) — a named release branch. `release` at OLD: HEAD=OLD passes under
# OPENWOP_DEPLOY_BRANCH=release, and the default (main) still refuses it above.
( cd "$REPO" && git push -q origin "$OLD:refs/heads/release" ) >/dev/null 2>&1
git -C "$REPO" checkout -q "$OLD"; stamp_head
check "PASSES a HEAD at the tip of OPENWOP_DEPLOY_BRANCH" 0 "$( cd "$REPO" && OPENWOP_DEPLOY_BRANCH=release BASE="$STUB" OPENWOP_DEPLOY_PROJECT= bash "$ROOT/scripts/preflight-deploy.sh" >/dev/null 2>&1; echo $? )"
check "REFUSES a malformed OPENWOP_DEPLOY_BRANCH" 1 "$( cd "$REPO" && OPENWOP_DEPLOY_BRANCH='../x' BASE="$STUB" OPENWOP_DEPLOY_PROJECT= bash "$ROOT/scripts/preflight-deploy.sh" >/dev/null 2>&1; echo $? )"
git -C "$REPO" checkout -q main; stamp_head

echo "dirty" >> "$REPO/f"
check "REFUSES a dirty tree" 1 "$(run_preflight)"
git -C "$REPO" checkout -q -- f

# Production must never move backwards, even from the tip.
set_live "$(printf '%040d' 7)"   # a well-formed SHA this repo does not contain
stamp_head
check "REFUSES when the live commit is unknown to the repo" 1 "$(run_preflight)"
check "  ...unless explicitly waived" 0 "$(run_preflight --allow-unverified-live)"

# A broken backend must not lock the operator out — deploying is often the fix.
set_live absent
check "REFUSES when live is unreadable (no silent pass)" 1 "$(run_preflight)"
check "  ...but the waiver lets a fix through" 0 "$(run_preflight --allow-unverified-live)"

# #3106 Gate 4 — both polarities: a MISSING stamp refuses (the image would say
# commit: unknown), and a STALE one refuses (the reused-checkout defect).
set_live "$OLD"
rm -f "$REPO/build-meta/commit.txt"
check "REFUSES an UNSTAMPED tree (Gate 4: missing commit.txt)" 1 "$(run_preflight)"
printf '%s' "$OLD" > "$REPO/build-meta/commit.txt"
check "REFUSES a STALE stamp (Gate 4: commit.txt != HEAD)" 1 "$(run_preflight)"
# #5228 — a frontend-only deploy builds no image, so Gate 4 must not demand its
# stamp (deploy.sh writes it only for a backend half): from a clean worktree
# `deploy.sh --frontend-only` could never pass its own preflight.
set_live "$NEW"
rm -f "$REPO/build-meta/commit.txt"
check "--frontend-only SKIPS Gate 4 (no image is built)" 0 "$(run_preflight --frontend-only)"
check "  ...and the same unstamped tree still refuses a full deploy" 1 "$(run_preflight)"
set_live "$OLD"
grep -qE -- '--frontend-only\) DO_BACKEND=0; PREFLIGHT_ARGS\+=' "$ROOT/scripts/deploy.sh"
check "  ...and deploy.sh forwards --frontend-only to preflight" 0 "$?"
stamp_head


# ── Gate 6: hosting rewrites cover the v2 wire (ADR 0614) ──────────────────
# The fixture has no firebase.json, so every case above took the SKIP arm (a
# compose/Render deploy). Give it one: first the 2026-09-06 shape — an adopter's
# hand-edited file that rewrites only /api/** — then the real one. Both are
# committed and pushed so Gates 1-2 stay green and the only variable is Gate 6.
mkdir -p "$REPO/schemas/v2"; cp "$ROOT/schemas/v2/path-manifest.json" "$REPO/schemas/v2/"
# ADR 0641 (#3729/#3730) — the rewrite gate now also enumerates the SPA's
# feature route modules (`frontend/react/src/features/*/routes.tsx`, floor 20)
# to check site routes against the reserved wire segments, and REFUSES when
# the directory is absent or thin (an underivable list must not read as "no
# site routes"). The fixture models a real checkout, so it carries the real
# route modules — copied, not symlinked, and committed with the schemas so
# Gate 2 (clean tree) stays green. Found by main going red on this harness
# the moment #3730 merged without running it.
( cd "$ROOT/frontend/react/src/features" && find . -maxdepth 2 -name routes.tsx | while read -r f; do
    mkdir -p "$REPO/frontend/react/src/features/$(dirname "$f")"; cp "$f" "$REPO/frontend/react/src/features/$f"; done )
printf '{"hosting":{"public":"dist","rewrites":[{"source":"/api/**","run":{"serviceId":"x","region":"us-central1"}},{"source":"**","destination":"/index.html"}]}}\n' > "$REPO/firebase.json"
( cd "$REPO" && git add schemas firebase.json frontend && git commit -qm rewrites-partial && git push -q origin main ) >/dev/null 2>&1
stamp_head
check "REFUSES a firebase.json that does not cover the v2 wire (Gate 6 — the 2026-09-06 adopter shape)" 1 "$(run_preflight)"
cp "$ROOT/firebase.json" "$REPO/firebase.json"
( cd "$REPO" && git add firebase.json && git commit -qm rewrites-full && git push -q origin main ) >/dev/null 2>&1
stamp_head
check "PASSES with the real firebase.json (Gate 6 covers the v2 wire)" 0 "$(run_preflight)"

# ── Gate 6b: the site-route scanner must SEE a route with a nested `nav` ────
# CORRECTION 2026-09-11. The scanner matched route objects with an innermost-
# brace-pair regex, so every route carrying a `nav: { … }` block was invisible
# to it — and its floor counted `tier:` DECLARATIONS, a different population,
# so 130+ declarations parsed happily while routes were being dropped. A peer
# shipping nine `site` routes downstream measured the gate seeing TWO.
#
# This case is the pin: a `site` route on a RESERVED first segment, written the
# way real routes are written (with a nav block). The gate MUST refuse. Run it
# against the pre-fix scanner and it passes green, which is the whole point —
# a gate that cannot see the defect reports the same "✓ 0 site route(s)" as a
# clean tree.
mkdir -p "$REPO/frontend/react/src/features/__sitecollision"
cat > "$REPO/frontend/react/src/features/__sitecollision/routes.tsx" <<'SITEEOF'
import type { FeatureRoute } from '../../chrome/featureTypes.js';
const routes: FeatureRoute[] = [
  { path: '/runs', element: null, tier: 'site', auth: 'optional', nav: { group: 'Site', label: 'Runs', order: 1 } },
];
export default routes;
SITEEOF
( cd "$REPO" && git add frontend && git commit -qm site-collision && git push -q origin main ) >/dev/null 2>&1
stamp_head
check "REFUSES a \`site\` route on a reserved segment even when it carries a nested nav block (Gate 6b)" 1 "$(run_preflight)"
rm -rf "$REPO/frontend/react/src/features/__sitecollision"
( cd "$REPO" && git add -A frontend && git commit -qm site-collision-removed && git push -q origin main ) >/dev/null 2>&1
stamp_head
check "  ...and PASSES again once it is gone (the refusal was the route, not the fixture)" 0 "$(run_preflight)"

# ── Gate 7: the Firebase deploy identity can see the Firebase project ──────
# The gate that would have caught the 2026-09-09 kicktodo-1 deploy: `firebase
# deploy` used to take its identity from ambient CLI state while the four gcloud
# calls took theirs from deploy.env, so the frontend half failed AFTER the
# backend shipped, blaming project permissions rather than identity selection.
# A fake `firebase` keeps this deterministic and offline — the logic under test
# is "parse the listing and decide", which is the part that can rot.
FBBIN="$TMP/fbbin"; mkdir -p "$FBBIN"
cat > "$FBBIN/firebase" <<'FBEOF'
#!/usr/bin/env bash
printf '%s\n' "$*" > "${FIREBASE_FAKE_ARGS:-/dev/null}"
printf '%s\n' "${FIREBASE_FAKE_OUT:-}"
exit "${FIREBASE_FAKE_RC:-0}"
FBEOF
chmod +x "$FBBIN/firebase"
FB_TABLE='┌───┬───┐
│ MyndHyve │ myndhyve-prod │
│ OpenWOP  │ openwop-dev (current) │
└───┴───┘'
run_preflight_fb() { ( cd "$REPO" && PATH="$FBBIN:$PATH" BASE="$STUB" \
  OPENWOP_DEPLOY_ACCOUNT="deployer@example.com" \
  OPENWOP_DEPLOY_FIREBASE_PROJECT="$1" FIREBASE_FAKE_OUT="$2" FIREBASE_FAKE_RC="${3:-0}" \
  bash "$ROOT/scripts/preflight-deploy.sh" >/dev/null 2>&1; echo $? ); }

check "PASSES when the deploy identity CAN see the Firebase project (Gate 7)" 0 "$(run_preflight_fb openwop-dev "$FB_TABLE")"
check "REFUSES when the identity cannot see it (the 2026-09-09 kicktodo case)" 1 "$(run_preflight_fb kicktodo-prod "$FB_TABLE")"
check "  ...and a FAILED enumeration refuses too (no pass-because-it-could-not-look)" 1 "$(run_preflight_fb openwop-dev "Error: not logged in" 1)"
check "  ...and a SUBSTRING of a listed id is not a match (whole-token compare)" 1 "$(run_preflight_fb openwop "$FB_TABLE")"
run_preflight_fb_backend() { ( cd "$REPO" && PATH="$FBBIN:$PATH" BASE="$STUB" \
  OPENWOP_DEPLOY_ACCOUNT="deployer@example.com" \
  OPENWOP_DEPLOY_FIREBASE_PROJECT="$1" FIREBASE_FAKE_OUT="$2" FIREBASE_FAKE_RC="${3:-0}" \
  bash "$ROOT/scripts/preflight-deploy.sh" --backend-only >/dev/null 2>&1; echo $? ); }
check "  ...but --backend-only does NOT need a Firebase identity (no Firebase half to protect)" 0 "$(run_preflight_fb_backend openwop-dev "Error: not logged in" 1)"
check "  ...and --backend-only narrows ONLY that gate: a dirty tree still refuses" 1 "$( ( cd "$REPO" && touch dirty-backend-only && PATH="$FBBIN:$PATH" BASE="$STUB" OPENWOP_DEPLOY_ACCOUNT=deployer@example.com OPENWOP_DEPLOY_FIREBASE_PROJECT=openwop-dev FIREBASE_FAKE_OUT="Error: not logged in" FIREBASE_FAKE_RC=1 bash "$ROOT/scripts/preflight-deploy.sh" --backend-only >/dev/null 2>&1; echo $?; rm -f dirty-backend-only ) )"

# ── Gate 7, service-account keys (2026-11-27) ──────────────────────────────
# A key file is the whole identity for firebase-tools: it reads it through ADC.
# The first service-account deploy refused because preflight ALSO passed
# `--account <sa email>`, so the CLI looked for a user token for that address
# and reported "Account … not found" although the key could deploy. The arms
# below pin both halves of the fix: no --account with ADC, and a key that names
# a DIFFERENT account than deploy.env refuses instead of deploying as either.
KEYDIR="$TMP/adc"; mkdir -p "$KEYDIR"
printf '{\n  "type": "service_account",\n  "client_email": "deployer@example.com"\n}\n' > "$KEYDIR/match.json"
printf '{\n  "type": "service_account",\n  "client_email": "someone-else@example.com"\n}\n' > "$KEYDIR/mismatch.json"
run_preflight_adc() { ( cd "$REPO" && PATH="$FBBIN:$PATH" BASE="$STUB" \
  OPENWOP_DEPLOY_ACCOUNT="deployer@example.com" \
  OPENWOP_DEPLOY_FIREBASE_PROJECT=openwop-dev FIREBASE_FAKE_OUT="$FB_TABLE" \
  FIREBASE_FAKE_ARGS="$1" GOOGLE_APPLICATION_CREDENTIALS="$2" \
  bash "$ROOT/scripts/preflight-deploy.sh" >/dev/null 2>&1; echo $? ); }

check "PASSES when a service-account key names the deploy identity (ADC, Gate 7)" 0 "$(run_preflight_adc "$TMP/fbargs-match" "$KEYDIR/match.json")"
if grep -q -- "--account" "$TMP/fbargs-match" 2>/dev/null; then
  bad "  ...and MUST NOT pass --account to firebase when ADC names the identity (the 2026-11-27 refusal)"
else
  ok "  ...and does NOT pass --account to firebase when ADC names the identity"
fi
check "REFUSES a key whose client_email is NOT the deploy account" 1 "$(run_preflight_adc "$TMP/fbargs-mm" "$KEYDIR/mismatch.json")"
check "  ...and REFUSES an unreadable key rather than guessing (fail closed)" 1 "$(run_preflight_adc "$TMP/fbargs-no" "$TMP/does-not-exist.json")"

# ── the preflight's OWN gcloud reads must use the deploy identity ──────────
# Gate 7 above exists because `firebase deploy` took its identity from ambient
# CLI state while deploy.sh's gcloud calls took theirs from deploy.env. That fix
# was applied to the firebase arm and NOT to the gcloud arms in the same script.
# MEASURED 2026-09-12: with the non-deployer account active, `gcloud run services
# describe` returned PERMISSION_DENIED, Gate 5 refused, and the traffic block
# printed `serving=? percent=0` and carried on.
#
# Structural, like the `gcloud run deploy` assertions further down: a runtime arm
# would need a fake gcloud AND real deploy.env, and the property worth pinning is
# "the flag is on every call", which is exactly what reading the script shows.
# STRIP DOUBLE-QUOTED STRINGS FIRST. Without that, this matched three `echo`
# lines whose MESSAGE TEXT mentions `gcloud run services describe` — the same
# trap the `gcloud run deploy` assertion below documents ("matches the COMMENT").
# It would have reported three failures that are not invocations at all.
pf_unidentified=$(sed 's/"[^"]*"//g' "$ROOT/scripts/preflight-deploy.sh" | grep -nE '^[^#]*gcloud run ' | grep -v 'GC_ID' || true)
if [ -n "$pf_unidentified" ]; then
  bad "preflight-deploy.sh has gcloud run call(s) without the deploy identity:"
  printf '%s\n' "$pf_unidentified" | sed 's/^/      /'
else
  ok "every gcloud run call in preflight-deploy.sh passes the deploy identity"
fi

# ── the SAME rule for verify-deploy.sh, and for `gcloud builds` ────────────
# The assertion above was scoped two ways that both proved too narrow, and the
# gap produced a false red on a CLEAN production deploy (2026-09-15, 18987f1a1):
# it matched only `gcloud run ` — so `gcloud builds list` was never checked — and
# only preflight-deploy.sh — so verify-deploy.sh, which had NO identity plumbing
# at all, was never checked either.
#
# What that cost: verify's peer-build floor ran as the ambient account, got
# PERMISSION_DENIED, discarded it through `2>/dev/null`, read the empty result as
# "query broken" and failed a deploy whose every other check had passed. The floor
# was right to refuse an empty result; its own caller was feeding it one.
#
# JOIN BACKSLASH CONTINUATIONS FIRST. The assertion above is line-based and gets
# away with it because preflight puts GC_ID on the invocation line. deploy.sh does
# NOT: it spells `--account "$OPENWOP_DEPLOY_ACCOUNT"` on a CONTINUATION line, so a
# line-based grep reports all four of its correctly-identified calls as missing.
# Caught while writing this check — a guard that cannot read the code it audits
# reports noise, and noise gets baselined. Accept either mechanism (the GC_ID array
# or a literal --account) since both are real identity, and judge the whole command.
for gsrc in preflight-deploy.sh verify-deploy.sh deploy.sh; do
  [ -f "$ROOT/scripts/$gsrc" ] || continue
  g_unidentified=$(sed 's/"[^"]*"//g' "$ROOT/scripts/$gsrc" \
    | sed -e :a -e '/\\$/N; s/\\\n//; ta' \
    | grep -nE '^[^#]*gcloud (run|builds) ' \
    | grep -v 'GC_ID' | grep -v -- '--account' || true)
  if [ -n "$g_unidentified" ]; then
    bad "$gsrc has gcloud run/builds call(s) without the deploy identity:"
    printf '%s\n' "$g_unidentified" | sed 's/^/      /'
  else
    ok "every gcloud run/builds call in $gsrc passes the deploy identity"
  fi
done

# ── pin drift: "could not compare" is not a pass, and is NOT waivable ──────
# MEASURED 2026-09-12: the deploy account's token expired, `pinsFromCloudRun`
# threw, `check-pack-pin-drift.mjs` printed SKIPPED and exited 0 — and
# preflight's `elif node …; then note "OK"` reported `pack pins match the
# vendored versions` having compared nothing. Worse, `--allow-pin-drift` caught
# every non-zero exit, so fixing only the checker would have moved the silent
# pass one branch down into a waiver meant for a KNOWN drift.
#
# Structural: a runtime arm needs real gcloud and a real deploy env, and what
# matters is the contract between the two files — exit 3 means unreadable, and
# the waiver must not reach it.
if grep -q "process.exit(3)" "$ROOT/scripts/check-pack-pin-drift.mjs"; then
  ok "check-pack-pin-drift exits 3 (not 0) when it cannot read the pins"
else
  bad "check-pack-pin-drift still exits 0 when nothing was compared — preflight reads that as OK"
fi

pin_branch=$(sed -n '/drift_rc=\$?/,/^fi$/p' "$ROOT/scripts/preflight-deploy.sh")
if grep -q 'drift_rc" -eq 3' <<<"$pin_branch"; then
  ok "preflight distinguishes UNREADABLE pins from a real drift"
else
  bad "preflight does not branch on exit 3 — an unreadable pin list reads as drift or as OK"
fi
# The order is the property: the exit-3 arm must come BEFORE the waiver, or
# --allow-pin-drift swallows it.
unreadable_line=$(printf '%s' "$pin_branch" | grep -n 'drift_rc" -eq 3' | head -1 | cut -d: -f1)
waiver_line=$(printf '%s' "$pin_branch" | grep -n 'ALLOW_PIN_DRIFT" -eq 1' | head -1 | cut -d: -f1)
if [ -n "$unreadable_line" ] && [ -n "$waiver_line" ] && [ "$unreadable_line" -lt "$waiver_line" ]; then
  ok "  ...and checks it BEFORE --allow-pin-drift, so the waiver cannot swallow it"
else
  bad "--allow-pin-drift is reachable for an unreadable pin list (waiver at $waiver_line, unreadable at $unreadable_line)"
fi

# ── the major-2 ratchet must GATE the deploy, not merely run beside it ─────
# ADR 0687. The known-red list emptied when the era-2 refusal and the fork's
# prefix-timestamp copy both landed, which is what made this gate meaningful:
# before, a green ratchet only proved the two admitted MUST violations were
# still the ones we knew about.
#
# ── pin drift: the waiver covers the KNOWN list and nothing else (#3940) ─────
# `--allow-pin-drift` rode at least five consecutive deploys. A waiver that covers
# "whatever drifted" hides NEW drift behind the old, so the known drift is a
# checked-in list (scripts/pin-drift-known.json) and the checker's exit code says
# which kind it found: 4 = known rows only (waivable), 1 = anything else (not).
# BEHAVIOURAL, via the checker's own offline `--pins` arm — no gcloud involved.
PD="$ROOT/scripts/check-pack-pin-drift.mjs"
pd_known_name=$(node -p "require('$ROOT/scripts/pin-drift-known.json').unshipped[0]?.name ?? ''")
pd_known_pin=$(node -p "require('$ROOT/scripts/pin-drift-known.json').unshipped[0]?.pinned ?? ''")
pd_known_ver=$(node -p "require('$ROOT/scripts/pin-drift-known.json').unshipped[0]?.vendored ?? ''")
pd_rc() { node "$PD" --pins "$1" >/dev/null 2>&1; echo $?; }
if [ -z "$pd_known_name" ]; then
  # An EMPTY list is the goal state (#3940 closed), not a failure — but then these
  # cases have nothing to stand on, and saying so beats four vacuous greens.
  ok "pin-drift known list is EMPTY — the waiver has nothing left to cover (known-row cases not applicable)"
else
  [ "$(pd_rc "$pd_known_name@$pd_known_pin")" = "4" ] \
    && ok "drift made ONLY of known rows exits 4 (the one waivable case)" \
    || bad "known-only drift did not exit 4 — the waiver cannot tell known from new"
  [ "$(pd_rc "$pd_known_name@$pd_known_pin,core.openwop.ai@0.0.1")" = "1" ] \
    && ok "a NEW unshipped pack beside the known one exits 1 — not waivable" \
    || bad "a NEW unshipped pack hid behind the known drift (expected exit 1)"
  [ "$(pd_rc "$pd_known_name@0.0.1")" = "1" ] \
    && ok "a known pack whose pinned version MOVED exits 1 — the row is exact, not by-name" \
    || bad "a known pack with different versions was still treated as known"
  [ "$(pd_rc "$pd_known_name@$pd_known_ver")" = "1" ] \
    && ok "a row that no longer drifts is a STALE WAIVER and exits 1 — the list can only shrink" \
    || bad "a fixed drift left its waiver row standing (expected exit 1)"
  [ "$(OPENWOP_PIN_DRIFT_KNOWN_FILE=/nonexistent/known.json node "$PD" --pins "$pd_known_name@$pd_known_pin" >/dev/null 2>&1; echo $?)" = "1" ] \
    && ok "a MISSING known list fails closed: every drift is new" \
    || bad "a missing known list did not fail closed"
fi
# …and preflight honours the flag ONLY for exit 4. Structural: the first place the
# waiver flag is consulted must be the exit-4 arm.
# here-strings, not `printf | grep`: under `pipefail` a short-circuiting grep closes
# the pipe, printf takes EPIPE, and a TRUE condition reads FALSE (test-gate-tooling
# bans the shape — and caught this file shipping it).
first_waiver=$(grep -n 'ALLOW_PIN_DRIFT" -eq 1' <<<"$pin_branch" | head -1 || true)
if grep -q 'drift_rc" -eq 4' <<<"$first_waiver"; then
  ok "preflight consults --allow-pin-drift only together with exit 4 (known rows)"
else
  bad "preflight waives pin drift without checking it is the KNOWN drift: $first_waiver"
fi
if grep -q 'NOT covered by --allow-pin-drift' <<<"$pin_branch"; then
  ok "  ...and says so when the flag is passed over NEW drift"
else
  bad "preflight has no arm telling the operator the flag does not cover new drift"
fi

# Structural, same reasoning as the pin-drift case above: a runtime arm would
# need a booted host and a ~2-minute lane. What matters is the contract — the
# ratchet is CALLED from the certify block, and its failure stops the ship.
certify_block=$(sed -n '/ADR 0869 — NO image bundle is built/,/^fi$/p' "$ROOT/scripts/deploy.sh")
if grep -q 'check-conformance-major2.sh' <<<"$certify_block"; then
  ok "deploy.sh runs the conformance@major2 ratchet on the certify path"
else
  bad "deploy.sh no longer runs scripts/check-conformance-major2.sh — a v2 regression can ship"
fi
# Running it is not gating it. `bash script` on its own line exits 0 for the
# deploy no matter what the ratchet said; its non-zero exit must be the CONDITION
# of the branch that exits.
#
# The first version of this case asserted "an `exit 1` within 6 lines of the
# call", and a sabotage proved it vacuous: rewriting the guard to
# `if bash …; then true; else true; fi` followed by `if false; then … exit 1`
# left the case GREEN while the ratchet's result was discarded entirely. A
# proximity grep measures layout, not control flow. Assert the negation itself.
ratchet_call=$(printf '%s' "$certify_block" | grep -n 'check-conformance-major2.sh' | head -1 | cut -d: -f2-)
# ADR 0863: the owned supervisor's wait preserves the child's result. Executable
# major2-fail/cancel cases in test-owned-deploy.mjs prove refusal and cleanup.
if grep -qE '^[[:space:]]*if ! (bash |run_owned_certification "\$ROOT" bash )' <<<"$ratchet_call"; then
  ok "  ...and REFUSES to ship when it fails (its exit status is the branch condition)"
else
  bad "the major-2 ratchet's result is discarded — deploy.sh continues past a red lane: $ratchet_call"
fi
ratchet_ctx=$(grep -A6 'check-conformance-major2.sh' <<<"$certify_block" || true)
if grep -q 'exit 1' <<<"$ratchet_ctx"; then
  ok "  ...and that branch exits nonzero"
else
  bad "the major-2 ratchet branch does not exit — a red lane would only print"
fi
# And it must not be reachable when the operator skipped certification: a
# --skip-certify deploy deliberately makes no claim, and a hard v2 gate there
# would make the documented escape hatch un-runnable.
# ADR 0812 P3c — the ratchet moved OUT of the image-certify arm so that ORIGIN
# mode (which builds no image bundle) still runs it; the escape hatch is now an
# explicit `DO_CERTIFY -eq 1` guard around it rather than its position.
if grep -qE 'if \[ "\$DO_CERTIFY" -eq 1 \]; then' <<<"$certify_block"; then
  ok "  ...and is guarded by DO_CERTIFY -eq 1, so --skip-certify stays usable"
else
  bad "the major-2 ratchet is not guarded by DO_CERTIFY -eq 1 — --skip-certify would run a hard v2 gate"
fi
# Neither evidence mode may bypass it: the no-image-bundle arm (ADR 0869, both
# modes) only announces, it never exits.
origin_arm=$(sed -n '/ADR 0869 — NO image bundle is built/,/# Runs in BOTH evidence modes/p' "$ROOT/scripts/deploy.sh")
if [ -n "$origin_arm" ] && ! grep -qE '\bexit\b' <<<"$origin_arm"; then
  ok "  ...and the no-image-bundle arm (both modes) falls through to it rather than exiting"
else
  bad "the no-image-bundle arm is missing or exits — deploys would skip the major-2 ratchet"
fi

# ── the peer-build window must SPAN the deploy, not a fixed guess ──────────
# ADR 0691. MEASURED 2026-09-15: the backend build landed at 16:03:38Z and
# verify ran at 16:24:30Z — 21 minutes, one minute outside the fixed 20m window.
# The check then reported "0 builds in the last 20m, but a deploy JUST RAN" and
# failed a deploy that was correct on every substantive leg.
#
# That is the dangerous failure mode, not a harmless miscalibration: a gate that
# cannot pass teaches everyone to ignore it, and this one CAN fail usefully.
win_block=$(sed -n '/peer-build window is anchored/,/^fi$/p' "$ROOT/scripts/deploy.sh")
if grep -q 'DEPLOY_START_EPOCH="\$(date -u +%s)"' "$ROOT/scripts/deploy.sh"; then
  ok "deploy.sh stamps when it started"
else
  bad "deploy.sh does not stamp its start — the window cannot be anchored to the deploy"
fi
if sed -n '/Size the peer-build window/,/^fi$/p' "$ROOT/scripts/deploy.sh" | grep -q 'DEPLOY_START_EPOCH'; then
  ok "  ...and sizes PEER_BUILD_WINDOW_MIN from it, so the window spans the whole run"
else
  bad "the peer-build window is still a fixed guess — it will fail whenever a deploy outruns it"
fi
# An operator who set the window explicitly must win: the override exists to
# widen a legitimately slow build, and silently recomputing it takes that away.
if sed -n '/Size the peer-build window/,/^fi$/p' "$ROOT/scripts/deploy.sh" | grep -q 'if \[ -z "\${PEER_BUILD_WINDOW_MIN:-}" \]'; then
  ok "  ...and does NOT overwrite an operator-set PEER_BUILD_WINDOW_MIN"
else
  bad "deploy.sh recomputes PEER_BUILD_WINDOW_MIN even when the operator set one"
fi
# The arithmetic itself, because the two structural cases above pass against a
# formula that computes the wrong number.
win_calc=$( DEPLOY_START_EPOCH=$(( $(date -u +%s) - 1260 )); echo $(( ( $(date -u +%s) - DEPLOY_START_EPOCH ) / 60 + 5 )) )
if [ "$win_calc" -ge 26 ] && [ "$win_calc" -le 27 ]; then
  ok "  ...and a 21-minute deploy yields a ${win_calc}m window (covers it, plus margin)"
else
  bad "the window formula gives ${win_calc}m for a 21-minute deploy — it must cover the run"
fi

# ── a HEALTHY SPA shell for the verify cases (H91 arm) ─────────────────────
# verify-deploy now asserts that `/` references a bundle and that the bundle
# serves as a MODULE. Without this staging every commit-logic case below would
# red on an unrelated arm — the same trap the capability-document stub above
# documents.
mkdir -p "$STUB_DIR/assets"
shell_ref() { printf '<!doctype html><script type="module" src="/assets/index-%s.js"></script>' "$1" > "$STUB_DIR/index.html"; }
printf 'export const ok=1\n' > "$STUB_DIR/assets/index-TESTAAAA.js"
shell_ref TESTAAAA

echo "== verify-deploy (ADR 0518) =="
# OPENWOP_DEPLOY_* blanked: the H90 peer-build arm below would otherwise query
# REAL gcloud on a machine where deploy.env happens to be exported, making
# these commit-logic cases depend on the project's build history.
V() { ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= bash "$ROOT/scripts/verify-deploy.sh" "$1" >/dev/null 2>&1; echo $? ); }
printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json"
set_live "$NEW"
check "PASSES when both halves report the expected commit" 0 "$(V "$NEW")"
check "FAILS when the backend is a different commit" 1 "$(V "$OLD")"
# A degraded backend is SERVING and stamped; only a body without a commit fails.
set_live_degraded "$NEW"
check "PASSES when the backend is DEGRADED (503) but reports the expected commit" 0 "$(V "$NEW")"
set_live_lb_error
check "FAILS when readiness answers 503 with no commit (a load-balancer error page)" 1 "$(V "$NEW")"
set_live "$NEW"
set_live "unknown"
check "FAILS on an UNSTAMPED backend (never a silent pass)" 1 "$(V "$NEW")"
set_live "$NEW"
printf '{"commit":"%s","stamped":true,"dirty":true}' "$NEW" > "$STUB_DIR/build-info.json"
check "FAILS on a DIRTY frontend build even at the right commit" 1 "$(V "$NEW")"
# #5228 — the CDN serves the previous /build-info.json for a few seconds after a
# Hosting release. A bounded re-read converges; a frontend that never catches up
# still reds.
VF() { ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S="$1" FRONTEND_POLL_S=1 OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= bash "$ROOT/scripts/verify-deploy.sh" "$NEW" >/dev/null 2>&1; echo $? ); }
printf '{"commit":"unknown","stamped":false,"dirty":false}' > "$STUB_DIR/build-info.json"
( sleep 2; printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json" ) &
cdn_lag_pid=$!
check "CONVERGES when /build-info.json catches up inside the budget (CDN lag)" 0 "$(VF 10)"
wait "$cdn_lag_pid"  # only this writer: a bare `wait` would block on the stub server
printf '{"commit":"%s","stamped":true,"dirty":false}' "$OLD" > "$STUB_DIR/build-info.json"
check "  ...but a frontend that stays on another commit still FAILS after the budget" 1 "$(VF 2)"

# NP-V2 P7 — a boot-time registry install that FAILED fails the deploy. It is
# survivable by design (the vendored copy serves), which is exactly why the
# 2026-09-20 refusals sat unseen for eight days behind a warn line.
printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json"
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"registryPacks":{"attempted":2,"installed":1,"failed":[{"name":"core.openwop.workflows.x","version":"1.0.0"}]}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "FAILS when readiness reports a failed registry install (NP-V2 P7)" 1 "$(V "$NEW")"
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"registryPacks":{"attempted":2,"installed":2,"failed":[]}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "  ...and PASSES when every attempted install succeeded" 0 "$(V "$NEW")"
set_live "$NEW"
check "  ...and a backend that predates the report is NOT a failure (said so, not read as none)" 0 "$(V "$NEW")"
VW() { ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= bash "$ROOT/scripts/verify-deploy.sh" "$@" >/dev/null 2>&1; echo $? ); }
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"registryPacks":{"attempted":2,"installed":1,"failed":[{"name":"core.openwop.workflows.x","version":"1.0.0","lane":"pinned"}]}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "  ...a named --allow-registry-failures waives it (printed WAIVED, not OK)" 0 "$(VW "$NEW" --allow-registry-failures)"
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"registryPacks":{"attempted":3,"installed":1,"failed":[]}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "  ...an INCONSISTENT report (installed + failed != attempted) FAILS" 1 "$(V "$NEW")"
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"registryPacks":{"attempted":1,"installed":1,"failed":{}}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "  ...a MALFORMED report (failed not an array) FAILS closed" 1 "$(V "$NEW")"
# grade-code C-1 — a chain pack the boot load REFUSED fails the deploy.
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"chainPacks":{"loaded":62,"refused":[{"pack":"vendor.x","code":"workflow_chain_unpinned"}]}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "FAILS when readiness reports a REFUSED chain pack (grade-code C-1)" 1 "$(V "$NEW")"
check "  ...a named --allow-chain-pack-failures waives it" 0 "$(VW "$NEW" --allow-chain-pack-failures)"
printf '{"status":"ready","build":{"commit":"%s","stamped":true},"checks":{"chainPacks":{"loaded":63,"refused":[]}}}' "$NEW" > "$STUB_DIR/api/readiness"
check "  ...and PASSES when none were refused" 0 "$(V "$NEW")"
set_live "$NEW"

# Single-half deploys must not fail on the half they deliberately did not touch.
# Without this, `deploy.sh --backend-only` deploys correctly and then reports
# DEPLOYED BUT NOT VERIFIED — which trains people to ignore a red verify.
VH() { ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= bash "$ROOT/scripts/verify-deploy.sh" "$@" >/dev/null 2>&1; echo $? ); }
set_live "$NEW"
printf '{"commit":"%s","stamped":true,"dirty":false}' "$OLD" > "$STUB_DIR/build-info.json"  # frontend deliberately stale
check "--backend-only ignores an un-deployed frontend" 0 "$(VH "$NEW" --backend-only)"
check "  ...and the full check still catches it" 1 "$(VH "$NEW")"
set_live "$OLD"
printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json"
check "--frontend-only ignores an un-deployed backend" 0 "$(VH "$NEW" --frontend-only)"

echo "== check-wire-claims: no origin → no evidence check (image mode removed, ADR 0812 P4) =="
# The IMAGE-mode claims arm (ADR 0550 P4) compared the wire with a
# build-meta/conformance-claims.json stamp. Nothing writes that stamp since the
# image half was deleted (#4875), and write-build-commit deletes a stale one (its
# case is below), so the arm and its seven cases are gone. What must still hold:
# without an origin the check says N/A out loud and never fails the deploy.
W() { ( cd "$REPO" && OPENWOP_BUILD_META_DIR="$1" node "$ROOT/scripts/check-wire-claims.mjs" "$STUB/api" >"$TMP/w.out" 2>&1; echo $? ); }
check "no origin → the evidence arm says N/A (never a false red)" 0 "$(W "$CLAIMS_META")"
if grep -qE 'certification evidence +N/A' "$TMP/w.out" && ! grep -q 'conformance claims document' "$TMP/w.out"; then
  ok "  ...printed N/A, and no image-mode claims row ran"
else
  bad "  ...expected the N/A row and no claims-document row; got: $(grep -E 'evidence|claims' "$TMP/w.out" | tr '\n' ' ')"
fi
# Origin mode below asserts the claims document is withheld (404); it stages a
# served one to prove that check can fail.
CLAIMS_JSON='{"claimsVersion":"1","claimedProfiles":["openwop-core-standard","openwop-discovery-core"]}'
CLAIMS_FILE="$STUB_DIR/api/host/openwop-app/conformance/claims"; mkdir -p "$(dirname "$CLAIMS_FILE")"

echo "== check-wire-claims: ORIGIN mode — the signed post-deploy bundle (WHD-18, ADR 0735) =="
# The served evidence is the suite CLI's v3 cut, read by the host from an
# out-of-image origin. The oracle is the bundle's OWN binding (v3, THIS commit,
# the major of the root that advertised it, a key the LIVE host publishes), not
# the build-meta claims — which origin mode deliberately does not serve.
#
# Driven with the REAL signed fixture (major 2, commit 27315b41c…, key
# openwop-app-bundle-2), so the positive case is a bundle the suite produced,
# not one this harness forged with the checker's own helpers.
FIX="$ROOT/backend/typescript/test/fixtures/certification-bundle-v3-27315b41c-major2.json"
FIXCOMMIT=27315b41c8f43e76e99f2e0f413acff14ba026fb
FIXKEY='{"keyId":"openwop-app-bundle-2","alg":"ed25519","publicKey":"WVhUJ8jHoQf9g9b8VPsfMS6kiOjUSbGdjbIAiemOVq4"}'
DOC="$STUB_DIR/api/.well-known/openwop"
cp "$DOC" "$TMP/doc.origin.bak"
MAJ2_STUB="$STUB_DIR/api/host/openwop-app/conformance/certification-bundle"; mkdir -p "$MAJ2_STUB"
# docs <v1-pointer?> <v2-pointer?> <keys-json> — stage BOTH roots.
origin_docs() { python3 - "$TMP/doc.origin.bak" "$DOC" "$DOC.v2" "$1" "$2" "$3" <<'PY3'
import json, sys
src, v1p, v2p, p1, p2, keys = sys.argv[1:7]
d = json.load(open(src))
d.get("capabilities", {}).pop("conformance", None)
d["signingKeys"] = json.loads(keys)
if p1 == "yes":
    d.setdefault("capabilities", {})["conformance"] = {"certificationBundleUrl": "https://example.invalid/v1/host/openwop-app/conformance/certification-bundle"}
json.dump(d, open(v1p, "w"))
v2 = {"protocolVersions": ["1.1", "2.0"], "preferredVersion": "1.1"}
if p2 == "yes":
    v2["conformance"] = {"certificationBundleUrl": "https://example.invalid/host/openwop-app/conformance/certification-bundle/major-2"}
json.dump(v2, open(v2p, "w"))
PY3
}
# WO <expected-commit> → exit code; output kept for the PENDING/OK assertions.
WO() { ( cd "$REPO" && OPENWOP_BUILD_META_DIR="$CLAIMS_META" OPENWOP_CERT_BUNDLE_ORIGIN="gs://b/p" EXPECTED_COMMIT="$1" \
         node "$ROOT/scripts/check-wire-claims.mjs" "$STUB/api" >"$TMP/wo.out" 2>&1; echo $? ); }
rm -f "$CLAIMS_FILE"   # origin mode: /claims is withheld (404)

origin_docs no no "[$FIXKEY]"
check "origin mode, nothing published yet → PASSES (exit 0)" 0 "$(WO "$FIXCOMMIT")"
if [ "$(grep -c 'PENDING' "$TMP/wo.out")" = 2 ] && ! grep -q 'OK       v3' "$TMP/wo.out"; then
  ok "  ...and says PENDING for both majors — not OK, not a failure"
else
  bad "  ...expected two PENDING rows and no OK row; got: $(grep -E 'certification bundle' "$TMP/wo.out" | tr '\n' ' ')"
fi
check "origin mode with no EXPECTED_COMMIT → FAILS (nothing to bind the bundle to)" 1 "$(WO "")"

origin_docs no yes "[$FIXKEY]"
cp "$FIX" "$MAJ2_STUB/major-2"
check "origin mode, the REAL signed major-2 bundle for this commit → PASSES" 0 "$(WO "$FIXCOMMIT")"
if grep -qE 'certification bundle \(major 2\) +OK +v3' "$TMP/wo.out" && grep -q 'major 1).*PENDING' "$TMP/wo.out"; then
  ok "  ...major 2 OK (signed by the live key), major 1 still PENDING"
else
  bad "  ...expected major-2 OK + major-1 PENDING; got: $(grep -E 'certification bundle' "$TMP/wo.out" | tr '\n' ' ')"
fi
check "…but for a DIFFERENT expected commit → FAILS (build-mismatch)" 1 "$(WO 1111111111111111111111111111111111111111)"
origin_docs no yes '[]'
check "…with the signing key NOT in the live discovery document → FAILS" 1 "$(WO "$FIXCOMMIT")"
origin_docs no yes "[$FIXKEY]"
python3 - "$FIX" "$MAJ2_STUB/major-2" <<'PY4'
import json, sys
d = json.load(open(sys.argv[1]))
row = next(r for r in d["results"]["requirements"] if isinstance(r.get("detail"), str))
row["detail"] += "!"
json.dump(d, open(sys.argv[2], "w"))
PY4
check "…with ONE ROW tampered → FAILS (witness-digest)" 1 "$(WO "$FIXCOMMIT")"
cp "$FIX" "$MAJ2_STUB/major-2"
origin_docs yes yes "[$FIXKEY]"
check "…with the major-2 bundle behind the MAJOR-1 pointer → FAILS (target-major)" 1 "$(WO "$FIXCOMMIT")"
origin_docs no yes "[$FIXKEY]"
printf '%s' "$CLAIMS_JSON" > "$CLAIMS_FILE"
check "…while the in-image /claims is still served (200) → FAILS" 1 "$(WO "$FIXCOMMIT")"
rm -f "$CLAIMS_FILE"

# End to end through verify-deploy.sh: the EXPECTED_COMMIT plumbing is what binds
# the bundle, so exercise it from the entry point an operator actually runs.
cp "$STUB_DIR/api/readiness" "$TMP/readiness.origin.bak" 2>/dev/null; cp "$STUB_DIR/build-info.json" "$TMP/build-info.origin.bak"
set_live "$FIXCOMMIT"
printf '{"commit":"%s","stamped":true,"dirty":false}' "$FIXCOMMIT" > "$STUB_DIR/build-info.json"
VO() { ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= \
         OPENWOP_BUILD_META_DIR="$CLAIMS_META" OPENWOP_CERT_BUNDLE_ORIGIN="gs://b/p" \
         bash "$ROOT/scripts/verify-deploy.sh" "$1" >"$TMP/vo.out" 2>&1; echo $? ); }
check "verify-deploy.sh in origin mode binds the bundle to the deployed commit → PASSES" 0 "$(VO "$FIXCOMMIT")"
grep -qE 'certification bundle \(major 2\) +OK +v3' "$TMP/vo.out" && ok "  ...and reached the origin arm (major 2 OK)" || bad "  ...the origin arm never ran: $(tail -5 "$TMP/vo.out" | tr '\n' ' ')"

# Restore the stub for everything downstream.
cp "$TMP/doc.origin.bak" "$DOC"; rm -f "$DOC.v2" "$MAJ2_STUB/major-2"
cp "$TMP/build-info.origin.bak" "$STUB_DIR/build-info.json"
if [ -f "$TMP/readiness.origin.bak" ]; then cp "$TMP/readiness.origin.bak" "$STUB_DIR/api/readiness"; else rm -f "$STUB_DIR/api/readiness"; fi

# ── the a2a posture arm: a SKIP that used to be a RED ──────────────────────
# Found 2026-09-09 on a live KickTodo deploy. The agent-card arm gated on
# posture; the two `a2a.*` version rows did not, in the same file — so one run
# printed SKIP and STALE about the same capability, and the STALE branch printed
# a diagnosis ("deploy the backend") that could never clear it.
#
# BIDIRECTIONAL on purpose: a guard that only ever skips is indistinguishable
# from deleting the rows. Off must skip; ON with genuinely stale versions must
# still fail.
DOC="$STUB_DIR/api/.well-known/openwop"
cp "$DOC" "$TMP/doc.bak"
a2a_doc() { python3 - "$DOC" "$1" <<'PY2'
import json, sys
d = json.load(open(sys.argv[1]))
caps = d.setdefault("capabilities", {})
mode = sys.argv[2]
if mode == "absent":
    caps.pop("a2a", None)
elif mode == "stale":
    caps["a2a"] = {"supported": True, "protocolVersions": ["0.3"], "preferredVersion": "0.3"}
json.dump(d, open(sys.argv[1], "w"))
PY2
}
a2a_doc absent
check "a2a NOT advertised → the version rows SKIP, not STALE (the 2026-09-09 false red)" 0 "$(W "$CLAIMS_META")"
a2a_doc stale
check "  ...but a2a ADVERTISED with stale versions still FAILS (the guard did not delete the check)" 1 "$(W "$CLAIMS_META")"
cp "$TMP/doc.bak" "$DOC"
check "  ...and the restored document passes again (control)" 0 "$(W "$CLAIMS_META")"

# ── the v2-only posture: v1-root claims are N/A, not MISSING/STALE ─────────
# Found 2026-10-04 on the ADR 0669 cut of app.openwop.dev. With v1 retired, the
# header-less discovery read returns the v2 document, which by schema has no
# `contractProvenance` and no `replay.sideEffectSuppression`, so a healthy
# deploy printed MISSING + STALE and the "deploy the backend" advice. Also
# BIDIRECTIONAL: the same two fields dropped from a document that still serves
# 1.x must keep failing, or the guard has deleted the check.
v2only_doc() { python3 - "$DOC" "$1" <<'PY5'
import json, sys
d = json.load(open(sys.argv[1]))
d.pop("contractProvenance", None)
d.get("capabilities", {}).pop("replay", None)
d["protocolVersions"] = ["2.0"] if sys.argv[2] == "v2only" else ["1.1", "2.0"]
json.dump(d, open(sys.argv[1], "w"))
PY5
}
v2only_doc v2only
WV() { ( cd "$REPO" && OPENWOP_BUILD_META_DIR="$CLAIMS_META" node "$ROOT/scripts/check-wire-claims.mjs" "$STUB/api" >"$TMP/wv.out" 2>&1; echo $? ); }
check "v2-only host (protocolVersions [2.0]) → v1-root claims N/A, PASSES" 0 "$(WV)"
if [ "$(grep -c 'N/A .*v2-only host' "$TMP/wv.out")" = 2 ]; then
  ok "  ...and both v1-root rows say N/A (contractProvenance + sideEffectSuppression)"
else
  bad "  ...expected two N/A rows; got: $(grep -E 'contractProvenance|sideEffect' "$TMP/wv.out" | tr '\n' ' ')"
fi
v2only_doc both
check "  ...but a host still serving 1.x with those fields missing FAILS (the guard did not delete the check)" 1 "$(WV)"
# The same 1.x document from a checkout that cannot build its expected document
# (no stamp, no installed conformance package) must FAIL, not SKIP to green.
check "  ...and FAILS CLOSED when the expected document cannot be built (no backend deps)" 1 "$( cd "$REPO" && OPENWOP_WIRE_CLAIMS_SIMULATE_NO_SUITE=1 OPENWOP_BUILD_META_DIR="$CLAIMS_META" node "$ROOT/scripts/check-wire-claims.mjs" "$STUB/api" >"$TMP/wv.out" 2>&1; echo $? )"
grep -q 'cannot build the expected document' "$TMP/wv.out" && ok "  ...and says why (cannot build the expected document)" || bad "  ...expected the 'cannot build the expected document' line; got: $(tail -3 "$TMP/wv.out" | tr '\n' ' ')"
v2only_doc v2only
check "  ...while a v2-only host stays N/A under the same missing deps (no false red)" 0 "$( cd "$REPO" && OPENWOP_WIRE_CLAIMS_SIMULATE_NO_SUITE=1 OPENWOP_BUILD_META_DIR="$CLAIMS_META" node "$ROOT/scripts/check-wire-claims.mjs" "$STUB/api" >/dev/null 2>&1; echo $? )"
cp "$TMP/doc.bak" "$DOC"

echo "== deploy.sh + write-build-commit: the certify stamp (ADR 0550 P4) =="
# THE HAZARD: `build-meta/*` is gitignored but `.gcloudignore` deliberately
# un-ignores it, so a long-lived deploy checkout carries the LAST certify's
# bundle into the next upload. That deploy would advertise the RFC 0089 §D
# pointer at evidence describing a different commit, and every existing gate
# would pass — the commit stamp matches HEAD, and verify-deploy checks the
# commit, which was never the claim. Same class as the 1.66.0 corpus-suite
# incident, with a public conformance claim in place of a version string.
#
# write-build-commit.mjs cannot re-derive a bundle (it takes a real suite run),
# so its only honest move is DELETION. Both polarities below.
WBC_ROOT="$TMP/wbcroot"; mkdir -p "$WBC_ROOT/build-meta" "$WBC_ROOT/scripts"
cp "$ROOT/scripts/write-build-commit.mjs" "$WBC_ROOT/scripts/"
printf '%s' '{"bundleVersion":"2","claimedProfiles":["openwop-core-standard"]}' > "$WBC_ROOT/build-meta/certification-bundle.json"
printf '%s' '{"claimsVersion":"1","claimedProfiles":["openwop-core-standard"]}' > "$WBC_ROOT/build-meta/conformance-claims.json"
node "$WBC_ROOT/scripts/write-build-commit.mjs" "$(printf '%040d' 3)" >/dev/null 2>&1
if [ -f "$WBC_ROOT/build-meta/certification-bundle.json" ] || [ -f "$WBC_ROOT/build-meta/conformance-claims.json" ]; then
  bad "write-build-commit left a stale certification stamp in place"
else
  ok "write-build-commit DELETES a stale certification stamp (cannot re-derive ⇒ absent, never stale)"
fi
# ...and the commit stamp it CAN derive still lands, so the deletion above is a
# targeted removal rather than the script having failed outright.
if [ -s "$WBC_ROOT/build-meta/commit.txt" ]; then ok "  ...while still writing the commit stamp it can derive"; else bad "write-build-commit wrote no commit.txt"; fi

# ADR 0782 / NP-V2 Track C — build-meta/deployer.json (which checkout + session
# made the build). Written ONLY on the deploy path; any other run DELETES a stale
# copy, so a non-deploy run can never label a build it did not make.
OPENWOP_STAMP_DEPLOYER=1 OPENWOP_DEPLOY_SESSION=gate-test node "$WBC_ROOT/scripts/write-build-commit.mjs" "$(printf '%040d' 4)" >/dev/null 2>&1
if node -e 'const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(d.checkout==="wbcroot" && d.session==="gate-test" && d.stampedAt ? 0 : 1)' "$WBC_ROOT/build-meta/deployer.json" 2>/dev/null; then
  ok "write-build-commit stamps deployer.json on the deploy path (checkout + session)"
else
  bad "write-build-commit did not stamp deployer.json with checkout + session"
fi
node "$WBC_ROOT/scripts/write-build-commit.mjs" "$(printf '%040d' 5)" >/dev/null 2>&1
if [ -e "$WBC_ROOT/build-meta/deployer.json" ]; then bad "a non-deploy run left a stale deployer.json"; else ok "a non-deploy run DELETES a stale deployer.json"; fi
case "$(cat "$ROOT/scripts/deploy.sh")" in *"OPENWOP_STAMP_DEPLOYER=1 node"*) ok "deploy.sh opts in to the deployer stamp" ;;
  *) bad "deploy.sh does not request the deployer stamp" ;; esac

# deploy.sh must PRODUCE the stamp on the deploy path, and must REFUSE to ship
# when the lane cannot. Asserted on the source, because running the real lane
# here would be a 10-minute conformance fleet inside a gate test.
D_SRC="$(cat "$ROOT/scripts/deploy.sh")"
# ADR 0869 — the image bundle is NOT built in either mode (its stamp was served
# only at the retired major 1). The pre-upload gate is the major-2 ratchet, and
# it must still refuse to ship on a regression.
if grep -qE '^[^#]*npm run test:conformance -- --certify' "$ROOT/scripts/deploy.sh"; then
  bad "deploy.sh still runs the in-process --certify lane (ADR 0869: its stamp reaches no client and refuses every image-mode deploy)"
else ok "deploy.sh builds no image bundle (ADR 0869)"; fi
case "$D_SRC" in *"the major-2 lane regressed — refusing to ship"*) ok "deploy.sh REFUSES to ship when the major-2 ratchet regresses" ;;
  *) bad "deploy.sh does not refuse on a major-2 ratchet regression" ;; esac
case "$D_SRC" in *"--skip-certify"*) ok "deploy.sh offers --skip-certify (ABSENT pointer, never stale)" ;;
  *) bad "deploy.sh has no way to ship deliberately unclaimed" ;; esac
# Every preflight exception must be REACHABLE through deploy.sh, which is the
# only supported entry point (ADR 0530). A flag that preflight documents and
# the wrapper rejects is an escape hatch that exists on paper only — measured
# 2026-09-11, when a 15-pack pin drift blocked a host-code deploy and
# `deploy.sh --allow-pin-drift` answered `unknown argument`.
P_SRC="$(cat "$ROOT/scripts/preflight-deploy.sh")"
for flag in --allow-unverified-live --allow-pin-drift; do
  # Match the flag AT A CASE-PATTERN BOUNDARY (`flag)` or `flag|`), not as a
  # substring: the first version of this check passed against a sabotaged
  # `--allow-pin-driftXX)`, which is the spelling-not-invariant trap.
  case "$P_SRC" in *"$flag)"*|*"$flag|"*)
    case "$D_SRC" in *"$flag)"*|*"$flag|"*) ok "deploy.sh forwards $flag (preflight's exception is reachable)" ;;
      *) bad "preflight accepts $flag but deploy.sh rejects it — the documented exception is unreachable" ;; esac ;;
  esac
done

# The one flag that must NOT exist: anything that ships a bundle it did not derive.
case "$D_SRC" in *--allow-stale-certify*|*--keep-certify*) bad "deploy.sh has a flag that would ship a STALE certification stamp" ;;
  *) ok "deploy.sh has no flag that ships a stale stamp" ;; esac
# The certify step must come BEFORE the backend upload, or the image is built
# from a build-meta the step has not written yet.
# `^[^#]*` — the same guard the frontend-deps ordering check above learned to
# use. A bare `gcloud run deploy` grep matches the COMMENT at deploy.sh:116
# explaining why the merge flags are used, so the first "match" is 130 lines
# above the real invocation and the ordering assertion reads backwards. This
# check found that on its first run, which is the only reason it is not
# silently comparing a comment to a command.
CERT_LINE=$(grep -nE '^[^#]*check-conformance-major2.sh' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
DEPLOY_LINE=$(grep -nE '^[^#]*gcloud run deploy' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
if [ -n "$CERT_LINE" ] && [ -n "$DEPLOY_LINE" ] && [ "$CERT_LINE" -lt "$DEPLOY_LINE" ]; then
  ok "deploy.sh runs the major-2 ratchet before the backend upload (line $CERT_LINE < $DEPLOY_LINE)"
else
  bad "deploy.sh major-2 ratchet does not precede the upload (ratchet=$CERT_LINE upload=$DEPLOY_LINE)"
fi

echo "== deploy.sh config parsing (DGATE-2) =="
# The env file is parsed, never sourced. If it were sourced, the line below would
# execute and the marker file would exist — that is the whole assertion.
CFG_DIR="$TMP/cfgroot/scripts"; mkdir -p "$CFG_DIR"
cp "$ROOT/scripts/deploy.sh" "$TMP/cfgroot/scripts/deploy.sh"
cat > "$CFG_DIR/deploy.env" <<CFG
# a comment
OPENWOP_DEPLOY_SERVICE=svc
OPENWOP_DEPLOY_PROJECT="quoted-proj"
OPENWOP_DEPLOY_REGION=us-central1
OPENWOP_DEPLOY_ACCOUNT=me@example.test
OPENWOP_DEPLOY_HOSTING_TARGET=app
OPENWOP_DEPLOY_FIREBASE_PROJECT=fb
OPENWOP_DISTRIBUTION=default
BASE=$STUB
touch $TMP/PWNED
export EVIL=1
CFG
( cd "$TMP/cfgroot" && bash scripts/deploy.sh --frontend-only >/dev/null 2>&1 )
if [ -e "$TMP/PWNED" ]; then bad "config file was SOURCED — arbitrary code ran"; else ok "config is parsed, not sourced (no code execution)"; fi

# A config line the parser does not understand must FAIL CLOSED — never be
# half-accepted. `export FOO=bar` is the common .env idiom this parser does not
# support, so a config whose only definition of a required var is an `export`
# line must report that var unset and refuse to deploy.
#
# NOTE, honestly: this passes against the earlier `tr -d` parser too, because
# that one also left FOO unset (it invented `exportFOO` instead). A sabotage
# check proved the two are indistinguishable from outside — so this test pins
# FAIL-CLOSED, which is the property that matters, and does NOT claim to catch
# the naming quirk. A test that cannot fail is worse than no test; this one can
# (delete the required-var check and it goes red).
CFG2="$TMP/cfg2/scripts"; mkdir -p "$CFG2"
cp "$ROOT/scripts/deploy.sh" "$CFG2/deploy.sh"
{
  echo "export OPENWOP_DEPLOY_SERVICE=viaexport"
  echo "OPENWOP_DEPLOY_PROJECT=p"
  echo "OPENWOP_DEPLOY_REGION=r"
  echo "OPENWOP_DEPLOY_ACCOUNT=a"
  echo "OPENWOP_DEPLOY_HOSTING_TARGET=h"
  echo "OPENWOP_DEPLOY_FIREBASE_PROJECT=f"
  echo "OPENWOP_DISTRIBUTION=default"
  echo "BASE=$STUB"
} > "$CFG2/deploy.env"
out2=$( ( cd "$TMP/cfg2" && bash scripts/deploy.sh --frontend-only 2>&1 ) || true )
case "$out2" in
  *OPENWOP_DEPLOY_SERVICE*) ok "an unsupported 'export FOO=' line fails closed (var reported unset)" ;;
  *) bad "'export FOO=' was half-accepted — deploy proceeded without the var" ;;
esac

# The frontend build selects `default` when OPENWOP_DISTRIBUTION is absent.
# That fallback is useful for development but unsafe at deploy time: a
# white-label host can ship the wrong product and validate against the wrong
# bundle budget. The deploy wrapper must therefore require an explicit choice.
CFG3="$TMP/cfg3/scripts"; mkdir -p "$CFG3"
cp "$ROOT/scripts/deploy.sh" "$CFG3/deploy.sh"
cat > "$CFG3/deploy.env" <<CFG
OPENWOP_DEPLOY_SERVICE=svc
OPENWOP_DEPLOY_PROJECT=p
OPENWOP_DEPLOY_REGION=r
OPENWOP_DEPLOY_ACCOUNT=a
OPENWOP_DEPLOY_HOSTING_TARGET=h
OPENWOP_DEPLOY_FIREBASE_PROJECT=f
BASE=$STUB
CFG
out3=$( ( cd "$TMP/cfg3" && bash scripts/deploy.sh --frontend-only 2>&1 ) || true )
case "$out3" in
  *"unset in "*OPENWOP_DISTRIBUTION*) ok "deploy.sh refuses an implicit default distribution" ;;
  *) bad "deploy.sh accepted no OPENWOP_DISTRIBUTION — a white-label deploy can build default" ;;
esac

# ── deploy.sh must stamp the image BEFORE it runs its own preflight ────────────
# REGRESSION PIN. deploy.sh used to write build-meta/commit.txt AFTER calling
# preflight-deploy.sh, whose gate 4 FAILS on a missing stamp. From the clean
# detached worktree the deploy recipe prescribes, that file does not exist — so
# `scripts/deploy.sh`, the RECOMMENDED path, could never once pass its own gate.
# Nobody noticed because both scripts documented the other as handling it.
#
# Matchers skip comment lines: both scripts discuss these very calls in prose,
# and an unanchored grep measured the COMMENT rather than the code (it did, on
# first write of the half-deploy pin below — a false red that looked real).
# Asserted structurally (line order) rather than by execution: running deploy.sh
# for real needs network, gcloud credentials, and HEAD to be origin/main's tip,
# and a test that flaky gets disabled, which is how the gap reopens.
stamp_line=$(grep -nE '^[^#]*write-build-commit\.mjs' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
pre_line=$(grep -nE '^[^#]*scripts/preflight-deploy\.sh' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
if [ -z "$stamp_line" ] || [ -z "$pre_line" ]; then
  bad "deploy.sh no longer calls write-build-commit.mjs and/or preflight-deploy.sh"
elif [ "$stamp_line" -lt "$pre_line" ]; then
  ok "deploy.sh stamps the image before its preflight (line $stamp_line < $pre_line)"
else
  bad "deploy.sh stamps AFTER preflight (line $stamp_line > $pre_line) — it cannot pass gate 4 from a clean worktree"
fi

# ── the frontend must be proven BUILDABLE before the backend SHIPS ────────────
# REGRESSION PIN for the 2026-08-11 half-deploy: backend reached Cloud Run
# (revision 00637-pm2), then the frontend build died on `tsc: command not found`
# because the clean deploy worktree had no node_modules. Recoverable only
# because backend-first is the safe order.
dep_line=$(grep -nE '^[^#]*frontend/react/node_modules' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
gcloud_line=$(grep -nE '^[^#]*gcloud run deploy' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
if [ -z "$dep_line" ]; then
  bad "deploy.sh no longer checks frontend/react/node_modules — a missing dep would half-deploy again"
elif [ -z "$gcloud_line" ]; then
  bad "deploy.sh no longer calls 'gcloud run deploy'"
elif [ "$dep_line" -lt "$gcloud_line" ]; then
  ok "deploy.sh proves the frontend can build before shipping the backend (line $dep_line < $gcloud_line)"
else
  bad "deploy.sh checks frontend deps AFTER shipping the backend (line $dep_line > $gcloud_line) — half-deploy risk"
fi

# ADR 0863 — the frontend is BUILT (not just installed) before the backend ships.
# The build starts in the background before certify; the pin is that its await
# precedes the Cloud Run write, and that the build starts before certify, which is
# where the time is saved.
fe_launch=$(grep -nE '^[^#]*FE_BUILD_PID=\$!' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
fe_await=$(grep -nE '^await_frontend_build$' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
fe_cert=$(grep -nE '^[^#]*check-conformance-major2.sh' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
if [ -n "$fe_launch" ] && [ -n "$fe_await" ] && [ -n "$fe_cert" ] && [ -n "$gcloud_line" ] \
   && [ "$fe_launch" -lt "$fe_cert" ] && [ "$fe_await" -lt "$gcloud_line" ]; then
  ok "deploy.sh builds the frontend during certify and awaits it before the backend ships (launch $fe_launch < certify $fe_cert; await $fe_await < deploy $gcloud_line)"
else
  bad "deploy.sh: frontend build must start before certify and be awaited before 'gcloud run deploy' (launch=$fe_launch certify=$fe_cert await=$fe_await deploy=$gcloud_line)"
fi
if grep -qE 'tail -40 "\$FE_BUILD_LOG"' "$ROOT/scripts/deploy.sh" && grep -qE 'frontend build FAILED \(exit \$rc\) — nothing uploaded' "$ROOT/scripts/deploy.sh"; then
  ok "a failed background frontend build refuses the deploy and shows its log"
else
  bad "deploy.sh: a failed background frontend build must exit non-zero and print its log"
fi

# Presence is insufficient for the backend suite: a stale but valid install
# certified and stamped 2.1.5 while package-lock resolved 2.31.0 (2026-09-20).
# Exercise both polarities of the dedicated parity checker and pin its ordering
# before any Cloud Run write.
PARITY_FIX="$TMP/deploy-parity"; mkdir -p "$PARITY_FIX/backend/typescript/node_modules/@openwop/openwop-conformance"
printf '%s\n' '{"packages":{"node_modules/@openwop/openwop-conformance":{"version":"2.31.0"}}}' > "$PARITY_FIX/backend/typescript/package-lock.json"
printf '%s\n' '{"version":"2.31.0"}' > "$PARITY_FIX/backend/typescript/node_modules/@openwop/openwop-conformance/package.json"
if node "$ROOT/scripts/check-deploy-conformance-install.mjs" "$PARITY_FIX" >/dev/null 2>&1; then
  ok "deploy conformance install parity accepts an exact lockfile match"
else
  bad "deploy conformance install parity rejected an exact lockfile match"
fi
printf '%s\n' '{"version":"2.1.5"}' > "$PARITY_FIX/backend/typescript/node_modules/@openwop/openwop-conformance/package.json"
if node "$ROOT/scripts/check-deploy-conformance-install.mjs" "$PARITY_FIX" >/dev/null 2>&1; then
  bad "deploy conformance install parity accepted a stale installed suite"
else
  ok "deploy conformance install parity refuses a stale installed suite"
fi
parity_line=$(grep -nE '^[^#]*check-deploy-conformance-install\.mjs' "$ROOT/scripts/deploy.sh" | head -1 | cut -d: -f1)
if [ -n "$parity_line" ] && [ -n "$gcloud_line" ] && [ "$parity_line" -lt "$gcloud_line" ]; then
  ok "deploy.sh checks conformance lock parity before shipping the backend (line $parity_line < $gcloud_line)"
else
  bad "deploy.sh checks conformance lock parity too late or not at all (parity=$parity_line upload=$gcloud_line)"
fi

# And the escape hatch that makes the ordering exercisable must still exist.
if grep -q -- '--preflight-only' "$ROOT/scripts/deploy.sh"; then
  ok "deploy.sh keeps --preflight-only (stamp + gate, no deploy)"
else
  bad "deploy.sh lost --preflight-only — the ordering is no longer exercisable without a real deploy"
fi

echo "== ci.sh: the gate must know WHICH TREE it tested (H101) =="
# WHY. A gate reads the working tree continuously — backend `tsc` early, vitest
# throughout, the frontend build minutes later. An edit mid-run produces a result
# corresponding to NO SINGLE TREE STATE. MEASURED 2026-08-18: a peer edited a
# source file ~10 min into a run and killed it themselves; nothing in ci.sh would
# have caught it.
#
# And the ledger made it worse than undetected — the row is keyed by
# `git rev-parse --short HEAD`, so the run would have been DURABLY ATTRIBUTED to a
# commit it never tested. Every other gap this repo closed was a check that failed
# to DETECT; this one MANUFACTURES a false record in the artifact people consult
# later, when the context that would let them doubt it is gone.

# Behavioural, in a throwaway repo: the fingerprint must survive an unchanged
# tree (or the gate is always void — the always-red end state) and must catch
# BOTH kinds of movement. Staged in all three directions on purpose.
H101_REPO="$TMP/h101"; mkdir -p "$H101_REPO"
( cd "$H101_REPO" && git init -q . && git config user.email t@t && git config user.name t \
    && echo a > f && git add f && git -c commit.gpgsign=false commit -qm init ) >/dev/null 2>&1
# Reuse ci.sh's OWN definitions rather than a copy: a test that re-implements the
# function under test proves the test author can write it, not that the script does.
h101_fns=$(sed -n '/^tree_fingerprint() {/,/^}/p;/^tree_unchanged() {/,/^}/p' "$ROOT/scripts/ci.sh")
if [ -z "$h101_fns" ]; then
  bad "ci.sh no longer defines tree_fingerprint/tree_unchanged — the H101 guard is gone"
else
  h101_probe() { # h101_probe <mutation-command>  -> prints CHANGED or SAME
    ( cd "$H101_REPO" && ROOT="$H101_REPO" && eval "$h101_fns" \
      && CI_TREE_AT_START="$(tree_fingerprint | shasum -a 256 | cut -d' ' -f1)" \
      && eval "$1" >/dev/null 2>&1 \
      && { tree_unchanged && echo SAME || echo CHANGED; } )
  }
  case "$(h101_probe true)" in
    SAME) ok "an UNCHANGED tree reads as unchanged (else the gate is always void)" ;;
    *)    bad "an unchanged tree read as CHANGED — the guard would void every run" ;;
  esac
  case "$(h101_probe 'echo edited > f')" in
    CHANGED) ok "an uncommitted EDIT is detected (the measured failure mode)" ;;
    *)       bad "an uncommitted edit was NOT detected" ;;
  esac
  # HEAD moves too — a rebase or checkout mid-run changes the commit while the
  # porcelain stays clean, so a dirty-only check would miss it entirely.
  case "$(h101_probe 'echo more > g && git add g && git -c commit.gpgsign=false commit -qm second')" in
    CHANGED) ok "a HEAD move is detected (rebase/checkout, clean porcelain)" ;;
    *)       bad "a HEAD move was NOT detected — a dirty-only check misses rebases" ;;
  esac
fi

# STRUCTURAL: the ledger must have exactly ONE writer, and it must be the guarded
# one. A second raw `>> ledger` anywhere re-opens the false-attribution hole
# without touching the function this suite tests.
raw_writers=$(grep -cE '^[^#]*>>[[:space:]]*"?\$\{?(e2e_ledger|OPENWOP_CI_E2E_LEDGER)' "$ROOT/scripts/ci.sh" || true)
if [ "${raw_writers:-0}" -eq 0 ]; then
  ok "no raw ledger append survives — ledger_append is the only writer"
else
  bad "ci.sh has $raw_writers raw ledger append(s) bypassing ledger_append (H101 hole reopened)"
fi

# And the run must FAIL, not merely warn: refusing the row stops the false record
# persisting, but only a non-zero exit stops the operator believing the green.
if grep -q 'GATE VOID' "$ROOT/scripts/ci.sh"; then
  ok "ci.sh VOIDS the run when the tree moved (fatal, not advisory)"
else
  bad "ci.sh no longer voids a mutated-tree run — a green whose inputs moved would pass"
fi

echo "== verify-deploy: the peer-build arm (H90) =="
# WHY. CLAUDE.md prescribed `gcloud builds list --limit 3` after every deploy as
# the remedy for the 2026-08-03 double-clobber. MEASURED 2026-08-18: it returns
# EMPTY WITH EXIT 0, because Cloud Run `--source` builds are REGIONAL and the
# command omits --region. It was green on deploys #5/#6/#7 and meant nothing.
# It was also prose only — `grep -rn 'gcloud builds' scripts/` found no caller —
# so it never even had the chance to drift out of correctness.
#
# These cases stage a FAKE gcloud. Every one of them can fail: the floor case
# goes green if you delete the floor, the two-build case goes green if you
# downgrade the peer signal to a printed line, and the one-build case goes red
# if you make the arm unconditionally angry. A guard exercised in one direction
# only has not been shown to work.
FAKEBIN="$TMP/fakebin"; mkdir -p "$FAKEBIN"
# The fake prints whatever GCLOUD_FAKE_OUT holds, for any argv. Deliberately
# argv-blind: pinning it to the exact flags would make this suite assert its own
# fixture rather than the script's behaviour.
cat > "$FAKEBIN/gcloud" <<'FAKE'
#!/usr/bin/env bash
# `services describe` answers the staged service JSON (preflight Gate 5 reads
# pool/maxScale/minScale/tags from it); `revisions list` answers nothing;
# everything else answers GCLOUD_FAKE_OUT (the `builds list` cases below).
case "$*" in
  *"services describe"*) printf '%s' "${GCLOUD_FAKE_SERVICE_JSON:-}"; exit 0 ;;
  *"revisions list"*) exit 0 ;;
  # CE-16 — `logging read` answers the staged revision names of `schedule fired`
  # lines (one per line), or fails with GCLOUD_FAKE_LOGS_RC.
  *"logging read"*) [ -n "${GCLOUD_FAKE_LOGS_RC:-}" ] && { echo "ERROR: permission denied" >&2; exit "$GCLOUD_FAKE_LOGS_RC"; }
                    printf '%s' "${GCLOUD_FAKE_LOGS:-}"; [ -n "${GCLOUD_FAKE_LOGS:-}" ] && echo; exit 0 ;;
esac
printf '%s' "${GCLOUD_FAKE_OUT:-}"
[ -n "${GCLOUD_FAKE_OUT:-}" ] && echo
exit 0
FAKE
chmod +x "$FAKEBIN/gcloud"

set_live "$NEW"
printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json"

# `--limit 1` (the floor) and the windowed list both go through the same fake, so
# a single GCLOUD_FAKE_OUT drives both: one line = floor OK + one build in window.
P() { ( cd "$REPO" && PATH="$FAKEBIN:$PATH" BASE="$STUB" \
        OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
        GCLOUD_FAKE_OUT="$1" bash "$ROOT/scripts/verify-deploy.sh" "$NEW" >/dev/null 2>&1; echo $? ); }
POUT() { ( cd "$REPO" && PATH="$FAKEBIN:$PATH" BASE="$STUB" \
        OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
        GCLOUD_FAKE_OUT="$1" bash "$ROOT/scripts/verify-deploy.sh" "$NEW" 2>&1 ); }

# ── preflight Gate 5: the pg connection budget (incident 2026-09-05, twice) ──
# Gates 1–4 pass in this repo state (the control case proves it), and the fake
# gcloud answers `services describe` with a staged template, so each case below
# is ONE line of arithmetic: pool × maxScale + tagged-idle × pool ≤ max_conn − 3.
svc_json() { # svc_json <pool> <maxScale> <minScale> <tags-csv>
  local tags="" t; for t in $(printf '%s' "$4" | tr ',' ' '); do tags="$tags,{\"tag\":\"$t\",\"revisionName\":\"r-$t\"}"; done
  printf '{"spec":{"template":{"metadata":{"annotations":{"autoscaling.knative.dev/maxScale":"%s","autoscaling.knative.dev/minScale":"%s"}},"spec":{"containers":[{"env":[{"name":"OPENWOP_PG_POOL_MAX","value":"%s"}]}]}},"traffic":[{"revisionName":"live","percent":100}%s]},"status":{"traffic":[{"revisionName":"live","percent":100}]}}' "$2" "$3" "$1" "$tags"
}
# Extra args after the JSON go to the preflight (e.g. --allow-tagged).
PB() { local j="$1"; shift; ( cd "$REPO" && PATH="$FAKEBIN:$PATH" BASE="$STUB" OPENWOP_DEPLOY_SERVICE=svc OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r \
        OPENWOP_PG_MAX_CONNECTIONS=25 GCLOUD_FAKE_SERVICE_JSON="$j" bash "$ROOT/scripts/preflight-deploy.sh" "$@" >/dev/null 2>&1; echo $? ); }
PBOUT() { local j="$1"; shift; ( cd "$REPO" && PATH="$FAKEBIN:$PATH" BASE="$STUB" OPENWOP_DEPLOY_SERVICE=svc OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r \
        OPENWOP_PG_MAX_CONNECTIONS=25 GCLOUD_FAKE_SERVICE_JSON="$j" bash "$ROOT/scripts/preflight-deploy.sh" "$@" 2>&1 ); }
check "pg budget control: pool 4 × maxScale 3, no tags → 12 ≤ 22 PASSES" 0 "$(PB "$(svc_json 4 3 1 '')")"
check "pg budget: pool 4 × maxScale 6 = 24 > 22 FAILS" 1 "$(PB "$(svc_json 4 6 1 '')")"
check "pg budget: the 2026-09-05 shape (4 × 5 + five tags × 4 = 40) FAILS" 1 "$(PB "$(svc_json 4 5 1 'smoke,rlhi,v2p4,p4c,v2p5')")"
case "$(PBOUT "$(svc_json 4 5 1 'smoke,rlhi,v2p4,p4c,v2p5')")" in
  *"--remove-tags smoke,rlhi,v2p4,p4c,v2p5"*) ok "  ...and prints the exact remove-tags command" ;;
  *) bad "  ...but did not name the tags to remove" ;;
esac
# A tag that fits the budget is still refused by Gate 5b below, so these budget
# cases keep it with --allow-tagged: they measure the arithmetic only.
check "pg budget: one tag that still fits (4 × 3 + 4 = 16) PASSES with a NOTE" 0 "$(PB "$(svc_json 4 3 1 'smoke')" --allow-tagged)"
case "$(PBOUT "$(svc_json 4 3 1 'smoke')" --allow-tagged)" in *"NOTE      : 1 tagged revision"*) ok "  ...and the NOTE names the idle tag" ;; *) bad "  ...but no NOTE about the tag" ;; esac
check "pg budget: minScale 0 → tags hold no idle instance (4 × 5 + 0 = 20) PASSES" 0 "$(PB "$(svc_json 4 5 0 'smoke,rlhi')" --allow-tagged)"
# ── Gate 5b (ADR 0866): a tagged revision refuses the deploy ──
# A tag keeps an old revision running its daemons as an old-code writer, which
# un-verifies the tenant index. The budget fits in every case here, so Gate 5b
# is the only variable.
check "Gate 5b: a leftover tag that fits the budget still REFUSES (ADR 0866)" 1 "$(PB "$(svc_json 4 3 1 'smoke')")"
case "$(PBOUT "$(svc_json 4 3 1 'smoke')")" in *"--remove-tags smoke"*) ok "  ...and prints the remove-tags command" ;; *) bad "  ...but did not name the tag to remove" ;; esac
check "Gate 5b: minScale 0 does not excuse a tag (the next request boots old code)" 1 "$(PB "$(svc_json 4 5 0 'smoke')")"
check "Gate 5b: --allow-tagged keeps a deliberate tag" 0 "$(PB "$(svc_json 4 3 1 'smoke')" --allow-tagged)"
check "pg budget: UNREADABLE service JSON FAILS (never guess a budget)" 1 "$(PB "")"
# ADR 0867 — "pool" is per INSTANCE and sums every pg pool the process opens:
# the Storage pool, plus the sql surface's when `sql=postgres` and pgvector's when
# `vector=pgvector` (each default 10). Before this, Gate 5 counted only the first.
svc_env() { # svc_env <maxScale> <minScale> <env-items-json>
  printf '{"spec":{"template":{"metadata":{"annotations":{"autoscaling.knative.dev/maxScale":"%s","autoscaling.knative.dev/minScale":"%s"}},"spec":{"containers":[{"env":[%s]}]}},"traffic":[{"revisionName":"live","percent":100}]},"status":{"traffic":[{"revisionName":"live","percent":100}]}}' "$1" "$2" "$3"
}
# Each env item lives in a single-quoted variable: an inline `{"a":1,"b":2}`
# inside nested "$( … )" is BRACE-EXPANDED by bash into two broken words.
E_POOL='{"name":"OPENWOP_PG_POOL_MAX","value":"4"}'
E_DUR='{"name":"OPENWOP_SURFACE_BACKEND","value":"durable"}'
E_SQL='{"name":"OPENWOP_SURFACE_SQL","value":"postgres"}'
E_SQL2='{"name":"OPENWOP_SQL_PG_POOL_MAX","value":"2"}'
E_VEC='{"name":"OPENWOP_SURFACE_VECTOR","value":"pgvector"}'
E_VEC2='{"name":"OPENWOP_VECTOR_PG_POOL_MAX","value":"2"}'
E_GVEC='{"name":"OPENWOP_SURFACE_BACKEND","value":"pgvector"}'
E_VDSN='{"name":"OPENWOP_VECTOR_PG_DSN","value":"postgresql://fixture"}'
E_VDSN_REF='{"name":"OPENWOP_VECTOR_PG_DSN","valueFrom":{"secretKeyRef":{"name":"fixture-db","key":"latest"}}}'
E_VDSN_EMPTY='{"name":"OPENWOP_VECTOR_PG_DSN","value":""}'
check "pg budget: durable everywhere adds NO pool (4 × 3 = 12) PASSES" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_DUR")")"
check "pg budget: sql=postgres at its default 10 → (4+10) × 3 = 42 > 22 FAILS" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_SQL")")"
check "pg budget: sql=postgres pool 2 + pgvector pool 2 → (4+2+2) × 2 = 16 PASSES" 0 "$(PB "$(svc_env 2 1 "$E_POOL,$E_SQL,$E_SQL2,$E_VEC,$E_VEC2")")"
check "pg budget: pgvector selected via the GLOBAL default still counts → (4+10) × 2 = 28 > 22 FAILS" 1 "$(PB "$(svc_env 2 1 "$E_POOL,$E_GVEC")")"
check "pg budget: configured unselected vector pool still counts → (4+10) × 2 = 28 FAILS" 1 "$(PB "$(svc_env 2 1 "$E_POOL,$E_DUR,$E_VDSN")")"
check "pg budget: secret-bound configured pool 2 counts → (4+2) × 3 = 18 PASSES" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_DUR,$E_VDSN_REF,$E_VEC2")")"
check "pg budget: empty unselected vector DSN opens no pool → 4 × 3 = 12 PASSES" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_DUR,$E_VDSN_EMPTY")")"
check "pg budget: selected AND configured uses one pool → (4+2) × 3 = 18 PASSES" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_VEC,$E_VDSN,$E_VEC2")")"
case "$(PBOUT "$(svc_env 3 1 "$E_POOL,$E_SQL,$E_SQL2")")" in
  *"per-instance pool = storage 4 + sql 2"*) ok "  ...and the OK line itemises the per-instance pool" ;;
  *) bad "  ...but the per-instance pool was not itemised" ;;
esac
# ── Gate 5c (ADR 0981 P3): the strict profile's two rule decisions ──
# This release refuses to boot under posture=auth without the membership and
# (with superadmins listed) superadmin-MFA decisions. A bare deploy carries the
# live env forward, so preflight reads it and refuses BEFORE the build. Every
# case can fail: the refusals go green if the gate is dropped, the passes go red
# if it is unconditionally angry, and the evaluation case goes red if posture is
# ignored.
E_AUTH='{"name":"OPENWOP_DEPLOY_POSTURE","value":"auth"}'
E_AUTHZ='{"name":"OPENWOP_AUTHORIZATION_ENFORCEMENT","value":"true"}'
E_AUTHZ_HATCH='{"name":"OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION","value":"true"}'
E_AUTHZ_UPPER='{"name":"OPENWOP_AUTHORIZATION_ENFORCEMENT","value":"TRUE"}'
E_SA='{"name":"OPENWOP_SUPERADMIN_TENANTS","value":"user:op1,user:op2"}'
E_SA_REF='{"name":"OPENWOP_SUPERADMIN_TENANTS","valueFrom":{"secretKeyRef":{"name":"sa","key":"latest"}}}'
E_MFA='{"name":"OPENWOP_SUPERADMIN_REQUIRE_MFA","value":"true"}'
E_MFA_HATCH='{"name":"OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA","value":"true"}'
E_AUTHZ_REF='{"name":"OPENWOP_AUTHORIZATION_ENFORCEMENT","valueFrom":{"secretKeyRef":{"name":"f","key":"latest"}}}'
E_LEGACY='{"name":"OPENWOP_AUTH_ENFORCE_BEARER","value":"true"}'
check "Gate 5c: an evaluation posture needs neither decision (PASSES)" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_SA")")"
check "Gate 5c: auth with membership enforced and no superadmins PASSES" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ")")"
check "Gate 5c: auth WITHOUT the membership decision REFUSES before the build" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH")")"
case "$(PBOUT "$(svc_env 3 1 "$E_POOL,$E_AUTH")")" in
  *"OPENWOP_AUTHORIZATION_ENFORCEMENT=true"*"OPENWOP_ALLOW_UNENFORCED_AUTHORIZATION=true"*) ok "  ...and names the variable and its hatch" ;;
  *) bad "  ...but did not name the membership variable and hatch" ;;
esac
check "Gate 5c: the membership hatch satisfies the row" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ_HATCH")")"
check "Gate 5c: only the exact string \"true\" counts (TRUE REFUSES), as at boot" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ_UPPER")")"
check "Gate 5c: the legacy OPENWOP_AUTH_ENFORCE_BEARER=true posture is auth too (REFUSES undecided)" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_LEGACY")")"
check "Gate 5c: listed superadmins WITHOUT the MFA decision REFUSE" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ,$E_SA")")"
case "$(PBOUT "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ,$E_SA")")" in
  *"OPENWOP_SUPERADMIN_REQUIRE_MFA=true"*"OPENWOP_ALLOW_SUPERADMIN_WITHOUT_MFA=true"*) ok "  ...and names the MFA variable and its hatch" ;;
  *) bad "  ...but did not name the MFA variable and hatch" ;;
esac
check "Gate 5c: listed superadmins with MFA required PASS" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ,$E_SA,$E_MFA")")"
check "Gate 5c: listed superadmins with the MFA hatch PASS" 0 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ,$E_SA,$E_MFA_HATCH")")"
check "Gate 5c: a secret-bound superadmin list counts as listed (REFUSES without MFA)" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ,$E_SA_REF")")"
check "Gate 5c: a secret-bound decision flag is UNMEASURED and REFUSES (never guessed)" 1 "$(PB "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ_REF")")"
case "$(PBOUT "$(svc_env 3 1 "$E_POOL,$E_AUTH,$E_AUTHZ_REF")")" in
  *"UNMEASURED"*) ok "  ...and says UNMEASURED rather than claiming the decision is missing" ;;
  *) bad "  ...but did not report the secret-bound flag as unmeasured" ;;
esac

# …and the SUMMARY must say which fact it is. `refusing to guess` in the detail
# followed by `the connection budget does not fit` in the headline is a gate
# that is honest where nobody looks and false where everybody does — it misled
# this session twice on 2026-09-11 (an expired gcloud token, then a real pin
# drift). An unreadable check summarises as UNMEASURED; only a measurement may
# claim a breach.
UNREAD_OUT="$(PBOUT "")"
case "$UNREAD_OUT" in *"COULD NOT BE MEASURED"*) ok "  ...and the summary says it could not MEASURE, not that the budget fails" ;;
  *) bad "  ...but the summary does not distinguish unmeasured from breached" ;; esac
case "$UNREAD_OUT" in *"the connection budget does not fit"*) bad "  ...and it still claims a breach it never measured" ;;
  *) ok "  ...and it does NOT claim a breach it never measured" ;; esac
BREACH_OUT="$(PBOUT "$(svc_json 4 6 1 '')")"
case "$BREACH_OUT" in *"the connection budget does not fit"*) ok "  ...while a MEASURED breach still says the budget does not fit" ;;
  *) bad "  ...but a measured breach no longer names the breach" ;; esac
case "$BREACH_OUT" in *"COULD NOT BE MEASURED"*) bad "  ...and a measured breach wrongly reports itself as unmeasured" ;;
  *) ok "  ...and a measured breach is not reported as unmeasured" ;; esac


# ── verify-deploy: superseded revisions still firing scheduled jobs (CE-16, WHD-28) ──
# Each case stages the serving revision (services describe → status.traffic) and
# the revision names of recent `schedule fired` lines (logging read). Every case
# can fail: the standalone stale case goes green if the arm stops failing, the
# after-deploy case goes red if it starts failing every deploy, the OK case goes
# red if the arm is unconditionally angry, and the two degraded cases go red if
# either one is ever read as a pass.
SR_SVC='{"status":{"traffic":[{"revisionName":"live-rev","percent":100}]},"spec":{"template":{"spec":{"containers":[{"env":[]}]}}}}'
SR() { ( cd "$REPO" && PATH="$FAKEBIN:$PATH" BASE="$STUB" OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
        GCLOUD_FAKE_OUT="b1	2026-08-18T16:28:06+00:00	SUCCESS" GCLOUD_FAKE_SERVICE_JSON="$SR_SVC" GCLOUD_FAKE_LOGS="$1" GCLOUD_FAKE_LOGS_RC="${3:-}" \
        bash "$ROOT/scripts/verify-deploy.sh" ${2:-} "$NEW" 2>&1; echo "EXIT=$?" ); }
SR_OK="$(SR "$(printf 'live-rev\nlive-rev')")"
case "$SR_OK" in *"stale revs  OK"*) ok "stale revs: every fire from the serving revision → OK" ;; *) bad "stale revs: a clean window did not read OK" ;; esac
SR_BAD="$(SR "$(printf 'live-rev\nold-rev\nold-rev')")"
case "$SR_BAD" in *"stale revs  FAILED"*"EXIT=1"*) ok "stale revs: a NON-serving revision firing jobs FAILS standalone" ;; *) bad "stale revs: a stale revision firing jobs did not fail standalone" ;; esac
case "$SR_BAD" in *"old-rev fired 2 job(s) in the lookback window"*) ok "  ...and names the revision and historical fire count" ;; *) bad "  ...but did not name the historical fire count" ;; esac
case "$SR_BAD" in *"revisions delete"*) bad "  ...but tells the operator to delete the rollback target" ;; *) ok "  ...and never recommends revision deletion (ADR 0802 correction)" ;; esac
case "$SR_BAD" in *"not proof of current activity"*"instance_count"*) ok "  ...and requires current drain evidence before claiming ongoing work" ;; *) bad "  ...but treats a historical fire as current activity" ;; esac
SR_AD="$(SR "$(printf 'old-rev\nlive-rev')" --after-deploy)"
case "$SR_AD" in *"stale revs  ACTION"*) ok "stale revs: right after a deploy the old revision is an ACTION, not a failure" ;; *) bad "stale revs: --after-deploy did not report an ACTION" ;; esac
case "$SR_AD" in *"stale revs  FAILED"*) bad "  ...but it still FAILED every deploy" ;; *) ok "  ...and does not fail every deploy for an old instance that is still draining" ;; esac
case "$SR_AD" in *"revisions delete"*) bad "  ...but it still told the deployer to delete the rollback target" ;; *) ok "  ...and does not print a delete command for the draining previous revision (ADR 0802)" ;; esac
case "$SR_AD" in *"keep it as the rollback target"*) ok "  ...and says to keep it as the rollback target" ;; *) bad "  ...but did not say to keep the previous revision" ;; esac
SR_EMPTY="$(SR "")"
case "$SR_EMPTY" in *"stale revs  NOT CORROBORATED"*) ok "stale revs: no fires in the window → NOT CORROBORATED, never OK" ;; *) bad "stale revs: an empty window was not reported as NOT CORROBORATED" ;; esac
SR_ERR="$(SR "" "" 1)"
case "$SR_ERR" in *"stale revs  UNMEASURED"*) ok "stale revs: a failed log query → UNMEASURED, never OK" ;; *) bad "stale revs: a failed log query was not reported as UNMEASURED" ;; esac

# The tags column is what gcloud prints for a Cloud Run source deploy (MEASURED
# 2026-11-01). The window counts only builds tagged service_<OPENWOP_DEPLOY_SERVICE>,
# which these fixtures leave at its default, openwop-app-backend.
B1='b1	2026-08-18T16:28:06+00:00	SUCCESS	p-run;r-docker;bt-DOCKER;service_openwop-app-backend'
B2='b2	2026-08-18T16:29:11+00:00	SUCCESS	p-run;r-docker;bt-DOCKER;service_openwop-app-backend'
# A Cloud Run FUNCTION built in the same project and region (d8's
# openwop-ci-budget-stop). Build ad14c2d7 is the one that flagged deploy 176d.
F1='ad14c2d7	2026-08-18T16:29:30+00:00	SUCCESS	p-gcf;r-nodejs22;t-function;bt-LIFECYCLE;service_openwop-ci-budget-stop'
# A service whose name merely STARTS with ours. The match is per tag, exact.
X1='x1	2026-08-18T16:29:40+00:00	SUCCESS	p-run;r-docker;bt-DOCKER;service_openwop-app-backend-canary'

# THE FLOOR, and the whole point of the card: empty must be a FAILURE. Before
# H90 this exact condition was the permanent state of the check and read as
# "nobody else built".
check "EMPTY build list FAILS (the query is wrong, not the answer 'no peers')" 1 "$(P "")"
case "$(POUT "")" in
  *"QUERY BROKEN"*) ok "  ...and says QUERY BROKEN rather than reporting a clean result" ;;
  *) bad "  ...but did not name the scope/credential fault" ;;
esac

# Non-vacuity in the other direction: the arm must be capable of passing, or the
# floor above proves nothing. (A gate that is always red gets disabled, and then
# the real one is gone too — the same end state as a gate that cannot fail.)
check "ONE build in the window PASSES" 0 "$(P "$B1")"

# The signal the 08-03 incident actually needed. The commit checks above cannot
# see this: a clobbering build's own stamps are internally consistent.
check "TWO builds in the window FAIL (a parallel deploy may have landed on yours)" 1 "$(P "$B1
$B2")"

# 2026-11-01: deploy 176d read NOT VERIFIED because the window counted EVERY
# build in the project, and a Cloud Run function (not our service) built during
# it. Only builds of OUR service can have landed on our deploy.
check "our build + a FUNCTION build in the window PASSES (not our service)" 0 "$(P "$B1
$F1")"
case "$(POUT "$B1
$F1")" in
  *"ignored 1 build(s)"*"peer build  OK"*) ok "  ...and says it ignored the other service's build rather than hiding it" ;;
  *) bad "  ...but did not report the ignored build" ;;
esac
check "our build + a service whose name only STARTS with ours PASSES (exact tag match)" 0 "$(P "$B1
$X1")"
# Non-vacuity: the filter must not swallow the signal it exists to sharpen.
check "TWO backend builds + a function build still FAIL" 1 "$(P "$B1
$B2
$F1")"

# A missing tool must SKIP, never pass. Degrading to a green when gcloud is
# absent would rebuild the inert-check this card exists to remove.
# `PATH=$TMP/emptybin` was the first spelling and it was WRONG: it removed
# curl/grep/sed as well, so the script died long before the arm ran and the case
# went red for a reason unrelated to gcloud. A negative that fails for the wrong
# reason proves nothing. `/usr/bin:/bin` was the second spelling and it was
# WRONG TOO, one platform over: on macOS the SDK lives outside those dirs, but
# `ubuntu-latest` ships the Cloud SDK at /usr/bin/gcloud, so on a hosted runner
# the arm found gcloud, never skipped, and this case went red (MEASURED by a
# white-label adopter, 2026-09-06). The condition under test is "no gcloud on
# PATH", so build exactly that: every executable the harness can see, minus
# gcloud, in one directory — and prove gcloud is gone before running the arm.
#
# Built with NO per-file process: one `ln -s` per PATH directory, names taken with
# parameter expansion. The first version forked `basename` and `ln` for every
# executable on PATH (thousands under vitest, whose PATH carries node_modules/.bin):
# MEASURED 2026-12-03, 8 s of a 60 s run on a quiet machine and 20 s at background
# QoS, the largest single step in this harness, which the backend suite's copy
# (deploy-gates-harness.test.ts) runs under full gate load. First PATH entry still
# wins, exactly as before: a name already linked from an earlier directory is skipped.
NOGCLOUD="$TMP/nogcloud"; mkdir -p "$NOGCLOUD"
IFS=: read -r -a _path_dirs <<<"$PATH"
for _d in "${_path_dirs[@]}"; do
  [ -d "$_d" ] || continue
  _batch=()
  for _f in "$_d"/*; do
    [ -e "$_f" ] || [ -L "$_f" ] || continue
    _n=${_f##*/}
    case "$_n" in gcloud*) continue ;; esac
    [ -e "$NOGCLOUD/$_n" ] || [ -L "$NOGCLOUD/$_n" ] || _batch+=("$_f")
  done
  [ "${#_batch[@]}" -eq 0 ] || ln -s "${_batch[@]}" "$NOGCLOUD/" 2>/dev/null || true
done
if ( PATH="$NOGCLOUD" command -v gcloud >/dev/null 2>&1 ); then
  bad "no-gcloud PATH still resolves gcloud — the arm below would test nothing"
fi
skip_out=$( ( cd "$REPO" && PATH="$NOGCLOUD" BASE="$STUB" \
              OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
              bash "$ROOT/scripts/verify-deploy.sh" "$NEW" 2>&1 ) || true )
case "$skip_out" in
  *"peer build  SKIPPED"*) ok "no gcloud → SKIPPED (a distinct word from OK, so it cannot read as a pass)" ;;
  *) bad "no gcloud → the arm did not report SKIPPED" ;;
esac
case "$skip_out" in
  *"peer build  OK"*) bad "no gcloud → the arm ALSO printed OK; SKIPPED must not coexist with a pass" ;;
  *) ok "  ...and did not print OK alongside it" ;;
esac

# Unset config must skip too — deploy.sh exports these, a bare run does not.
unset_out=$( ( cd "$REPO" && PATH="$FAKEBIN:$PATH" BASE="$STUB" \
               OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
               bash "$ROOT/scripts/verify-deploy.sh" "$NEW" 2>&1 ) || true)
case "$unset_out" in
  *"peer build  SKIPPED"*) ok "unset OPENWOP_DEPLOY_PROJECT/REGION → SKIPPED, not a silent pass" ;;
  *) bad "unset deploy config → the arm did not report SKIPPED" ;;
esac

# deploy.sh must EXPORT the config, or the arm it now depends on skips on every
# real deploy — inert again, by a different route.
if grep -qE '^[^#]*export .*OPENWOP_DEPLOY_PROJECT' "$ROOT/scripts/deploy.sh"; then
  ok "deploy.sh exports OPENWOP_DEPLOY_PROJECT/REGION so the arm actually runs"
else
  bad "deploy.sh does not export OPENWOP_DEPLOY_PROJECT — the peer-build arm SKIPS on every real deploy"
fi

echo "== verify-deploy: zero builds in the window (H92) =="
# WHY. H90 gave the GLOBAL query a floor — empty is QUERY BROKEN, never "no
# peers". The WINDOWED query kept no floor, so the identical empty-means-inert
# defect survived one level down and printed the cleanest line on the page:
#
#     peer build  OK       0 build(s) in the last 20m (region us-central1)
#
# After a deploy that is provably wrong: your OWN build is in the window, so
# zero means the filter/clock/window is broken, not that the region is quiet.
#
# These cases need a fake that DISTINGUISHES the two queries, because the
# argv-blind fake above drives both from one variable and therefore cannot reach
# "floor fine, window empty" at all. That is a limit of the fixture, not of the
# script — and it is exactly the state H92 is about, so it has to be reachable.
FAKEBIN2="$TMP/fakebin2"; mkdir -p "$FAKEBIN2"
cat > "$FAKEBIN2/gcloud" <<'FAKE'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    --filter=*) printf '%s' "${GCLOUD_FAKE_WINDOW:-}"; [ -n "${GCLOUD_FAKE_WINDOW:-}" ] && echo; exit 0 ;;
  esac
done
printf '%s' "${GCLOUD_FAKE_FLOOR:-}"; [ -n "${GCLOUD_FAKE_FLOOR:-}" ] && echo
exit 0
FAKE
chmod +x "$FAKEBIN2/gcloud"

# $1 = floor output, $2 = window output, $3.. = extra verify-deploy args
W() { fl="$1"; wn="$2"; shift 2
  ( cd "$REPO" && PATH="$FAKEBIN2:$PATH" BASE="$STUB" \
    OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
    GCLOUD_FAKE_FLOOR="$fl" GCLOUD_FAKE_WINDOW="$wn" \
    bash "$ROOT/scripts/verify-deploy.sh" "$NEW" "$@" >/dev/null 2>&1; echo $? ); }
WOUT() { fl="$1"; wn="$2"; shift 2
  ( cd "$REPO" && PATH="$FAKEBIN2:$PATH" BASE="$STUB" \
    OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
    GCLOUD_FAKE_FLOOR="$fl" GCLOUD_FAKE_WINDOW="$wn" \
    bash "$ROOT/scripts/verify-deploy.sh" "$NEW" "$@" 2>&1 ); }

# FIXTURE SELF-CHECK. If the argv split silently stopped working, every case
# below would collapse onto one branch and still look like it ran. Assert the
# fake can actually produce "floor fine, window empty" before trusting it to.
case "$(WOUT "$B1" "" --after-deploy)" in
  *"QUERY BROKEN"*) bad "fixture: the argv-aware fake fell through to the FLOOR — the window cases test nothing" ;;
  *) ok "fixture: floor and window queries are distinguishable" ;;
esac

check "ZERO in the window AFTER A DEPLOY fails (your own build must be there)" 1 "$(W "$B1" "" --after-deploy)"
case "$(WOUT "$B1" "" --after-deploy)" in
  *"WINDOW BROKEN"*) ok "  ...and names the broken query rather than reporting quiet" ;;
  *) bad "  ...but did not say WINDOW BROKEN" ;;
esac
case "$(WOUT "$B1" "" --after-deploy)" in
  *"peer build  OK"*) bad "  ...and STILL printed OK — the H92 defect verbatim" ;;
  *) ok "  ...and never prints OK for zero" ;;
esac

# Standalone is a different question. `verify-deploy.sh` is legitimately run
# hours after a deploy, where zero is the honest answer — so this must NOT fail.
# It must also not say OK, because the arm corroborated nothing; a word that
# implies it did is how this class returns.
check "ZERO in the window STANDALONE does not fail (no deploy just ran)" 0 "$(W "$B1" "")"
case "$(WOUT "$B1" "")" in
  *"NOT CORROBORATED"*) ok "  ...and says NOT CORROBORATED, a distinct word from OK" ;;
  *) bad "  ...but did not distinguish an unchecked window from a clean one" ;;
esac
case "$(WOUT "$B1" "")" in
  *"peer build  OK"*) bad "  ...and printed OK for a window it never corroborated" ;;
  *) ok "  ...and withheld OK" ;;
esac

# NON-VACUITY. The arm must still be capable of passing WITH --after-deploy, or
# the cases above are satisfied by a guard that is simply always angry.
check "ONE build in the window AFTER A DEPLOY still PASSES" 0 "$(W "$B1" "$B1" --after-deploy)"
check "TWO builds AFTER A DEPLOY still FAIL (the peer signal survives H92)" 1 "$(W "$B1" "$B1
$B2" --after-deploy)"
# The service filter must not turn "only someone else's build is here" into a
# clean window: after a deploy our OWN build has to be among the counted ones.
check "AFTER A DEPLOY, only a FUNCTION build in the window is WINDOW BROKEN, not OK" 1 "$(W "$B1" "$F1" --after-deploy)"
check "AFTER A DEPLOY, our build + a function build PASSES" 0 "$(W "$B1" "$B1
$F1" --after-deploy)"

# STRUCTURAL. The flag is worthless if deploy.sh never sends it, and it must be
# tied to the BACKEND condition — a frontend-only deploy produces no build and
# would fail the new check every time.
if grep -qE '^\[ "\$DO_BACKEND" -eq 1 \].*--after-deploy' "$ROOT/scripts/deploy.sh"; then
  ok "deploy.sh passes --after-deploy, and only when it deployed the BACKEND"
else
  bad "deploy.sh does not pass --after-deploy on a backend deploy — the H92 arm never arms"
fi

# DOC PIN. The prose form is what people type by hand; if it loses --region it
# is empty-with-exit-0 again and this whole card reopens.
# ANCHORED to line start. The first spelling matched any occurrence and went red
# on the CORRECTION NOTE's own quotation of the broken command — a pin that
# cannot tell a prescription from a description of the defect it fixed. A
# prescribed command opens its line (inside a fence); a prose mention sits
# mid-sentence in backticks.
if grep -nE '^[[:space:]]*gcloud builds list' "$ROOT/CLAUDE.md" | grep -qv -- '--region'; then
  bad "CLAUDE.md still prescribes a 'gcloud builds list' without --region (empty + exit 0 forever)"
else
  ok "CLAUDE.md's 'gcloud builds list' always carries --region"
fi

echo "== verify-deploy: the SPA shell arm (H91) =="
# WHY. CLAUDE.md prescribes fetching `/`, extracting its `assets/index-*.js`
# reference and asserting `200 text/javascript`, warning in capitals that
# `200 text/html` means the SPA rewrite answered and `/` is BROKEN — then saying
# twice: assert the CONTENT-TYPE, never the status code. MEASURED 2026-08-18:
# `grep -rn 'text/javascript' scripts/` found no assertion anywhere. The one
# check whose whole premise is that a green is misleading had no coverage, for a
# failure that has happened twice (2026-08-02 live; the 2026-08-03 16-minute
# wedge that logged nothing).
S() { ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
        OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= \
        bash "$ROOT/scripts/verify-deploy.sh" "$NEW" >/dev/null 2>&1; echo $? ); }
set_live "$NEW"
printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json"

shell_ref TESTAAAA
check "a shell whose bundle SERVES AS A MODULE passes" 0 "$(S)"
# ── ADR 0631 — the origin must serve the major-2 path space, not the shell ──
# Both polarities: the honest stub above passes every case that reaches here;
# a stub that answers the SPA shell to a request naming major 2 (production on
# 2026-09-05, 14 of 15 roots) must be REFUSED — a 200 is the lie here.
touch "$STUB_DIR/.v2-dishonest"
check "FAILS when the ORIGIN answers the SPA shell to a major-2 request on a manifest root (ADR 0631)" 1 "$(S)"
rm -f "$STUB_DIR/.v2-dishonest"
check "  ...and passes again once the origin routes the root to the backend" 0 "$(S)"
# ── ADR 0840 D3 — a plugin frame keeps its policy through the CDN ──
# Measured: Firebase REPLACES the origin's CSP when its own rule wins. If the
# plugin rule ever loses, the probe goes out under the app policy, and a frame
# mounted by `src` would run weaker than the srcdoc it replaced.
touch "$STUB_DIR/.plugin-csp-replaced"
check "FAILS when the CDN replaces the plugin frame policy with the app's (ADR 0840 D3)" 1 "$(S)"
rm -f "$STUB_DIR/.plugin-csp-replaced"
check "  ...and passes again once the plugin policy reaches the browser" 0 "$(S)"

# THE REGRESSION. Hosting pruned the bundle the cached shell still names, so the
# asset URL falls through to the SPA rewrite. The STATUS is unhelpful (a real
# rewrite answers 200); only the content-type distinguishes it, which is why the
# runbook says never to assert the status. Here the stub answers 404 text/html —
# a different status, the SAME content-type — so a check keyed on status would
# pass this case in production and fail it here. Keyed on type, it fails both.
shell_ref PRUNED00
check "a shell naming a PRUNED bundle FAILS (content-type, not status)" 1 "$(S)"

# A shell with no bundle reference at all is a broken shell, not an absence of
# evidence. Treating "I could not find what I came to check" as a pass is the
# empty-plus-exit-0 mistake H90 removed one layer down.
printf '<!doctype html><p>no bundle here</p>' > "$STUB_DIR/index.html"
check "a shell with NO bundle reference FAILS (not skipped)" 1 "$(S)"

# --backend-only must not assert the frontend's shell, for the same reason it
# does not assert the frontend's commit: a half it deliberately did not deploy.
check "--backend-only does not red on a broken shell" 0 "$( ( cd "$REPO" && BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
        OPENWOP_DEPLOY_PROJECT= OPENWOP_DEPLOY_REGION= \
        bash "$ROOT/scripts/verify-deploy.sh" "$NEW" --backend-only >/dev/null 2>&1; echo $? ) )"

# The arm must use a BROWSER user-agent: a bare curl reads the UA-branched bot
# prerender, cached separately for an hour, so the default agent probes a
# different document than a visitor gets and would pass while `/` is down.
# The shell probe moved to scripts/lib/spa-shell-probe.sh (ADR 1224 P2); the
# user-agent rule follows it there.
if grep -qE '^[^#]*\. .*lib/spa-shell-probe\.sh' "$ROOT/scripts/verify-deploy.sh" \
   && grep -qE '^[^#]*ua=.*Mozilla' "$ROOT/scripts/lib/spa-shell-probe.sh"; then
  ok "the shell arm sends a browser user-agent (not the bot prerender)"
else
  bad "the shell arm lost its browser user-agent — it now probes the bot prerender"
fi

# ── evidence mode is read from the LIVE service (WHD-18 / ADR 0735) ────────
# verify-deploy used to take OPENWOP_CERT_BUNDLE_ORIGIN only from deploy.env, so
# a deploy.env without the line checked an ORIGIN-mode host with IMAGE-mode
# expectations: "certificationBundleUrl MISSING" + "claims document STALE" on
# three consecutive production deploys (2026-09-27/28), all false reds. The mode
# now comes from the deployed service when gcloud and the deploy scope exist.
# A stub gcloud answers `run services describe` with the origin in
# $GCLOUD_FAKE_ORIGIN (empty = the service carries none) or fails with
# $GCLOUD_FAKE_DESCRIBE_RC, and `builds list` with one build (the peer arm).
GCBIN="$TMP/gcbin"; mkdir -p "$GCBIN"
cat > "$GCBIN/gcloud" <<'GCEOF'
#!/usr/bin/env bash
case "$*" in
  *"run services describe"*)
    if [ "${GCLOUD_FAKE_DESCRIBE_RC:-0}" != "0" ]; then echo "ERROR: (gcloud) PERMISSION_DENIED" >&2; exit "$GCLOUD_FAKE_DESCRIBE_RC"; fi
    if [ -n "${GCLOUD_FAKE_ORIGIN:-}" ]; then env='[{"name":"OPENWOP_CERT_BUNDLE_ORIGIN","value":"'"$GCLOUD_FAKE_ORIGIN"'"}]'; else env='[{"name":"OTHER","value":"x"}]'; fi
    printf '{"spec":{"template":{"spec":{"containers":[{"env":%s}]}}}}\n' "$env" ;;
  *"builds list"*) echo "fake-build-1" ;;
  *) exit 0 ;;
esac
GCEOF
chmod +x "$GCBIN/gcloud"
set_live "$NEW"
printf '{"commit":"%s","stamped":true,"dirty":false}' "$NEW" > "$STUB_DIR/build-info.json"
# EV <local-origin> <live-origin> [describe-rc] — prints "<exit> <evidence line>",
# plus " [origin-arm]" when the ORIGIN-mode evidence checks actually ran.
EV() { ( cd "$REPO" && out=$(PATH="$GCBIN:$PATH" BASE="$STUB" SHELL_CONVERGE_S=0 FRONTEND_CONVERGE_S=0 \
          OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r OPENWOP_DEPLOY_ACCOUNT=deployer@example.com \
          OPENWOP_CERT_BUNDLE_ORIGIN="$1" GCLOUD_FAKE_ORIGIN="$2" GCLOUD_FAKE_DESCRIBE_RC="${3:-0}" \
          bash "$ROOT/scripts/verify-deploy.sh" "$NEW" --backend-only 2>&1); rc=$?
        arm=""; grep -q 'certification bundle (major 2)' <<<"$out" && arm=" [origin-arm]"
        printf '%s %s%s' "$rc" "$(grep -m1 'evidence mode' <<<"$out")" "$arm" ); }
ORIGIN_A="gs://bucket-a/openwop-app-backend"; ORIGIN_B="gs://bucket-b/openwop-app-backend"
# The stub publishes no origin-mode evidence, so once origin mode is adopted the
# origin checks may red it. What these two cases pin is the SELECTION: that the
# origin arm ran.
r=$(EV "" "$ORIGIN_A")
if grep -q "read from the live service" <<<"$r" && grep -q "\[origin-arm\]" <<<"$r"; then
  ok "local UNSET, service in origin mode: adopts the service's origin and runs the origin-mode evidence checks"
else bad "local UNSET, service in origin mode: origin not adopted from the service: $r"; fi
r=$(EV "$ORIGIN_A" "$ORIGIN_A")
if grep -q "\[origin-arm\]" <<<"$r"; then ok "local and service AGREE on the origin: the origin-mode evidence checks run"
else bad "local and service AGREE: the origin arm did not run: $r"; fi
check "local origin DISAGREES with the service: FAILS (would verify a source the host does not use)" 1 "$(r=$(EV "$ORIGIN_B" "$ORIGIN_A"); echo "${r%% *}")"
check "local sets an origin, the service carries NONE: FAILS" 1 "$(r=$(EV "$ORIGIN_A" ""); echo "${r%% *}")"
r=$(EV "" "")
check "neither sets an origin: image mode, passes" 0 "${r%% *}"
if grep -q "image (the live service carries no" <<<"$r"; then ok "  ...and names image mode as the service's"; else bad "  ...image mode not attributed to the service: $r"; fi
r=$(EV "" "" 1)
check "the service cannot be described: not a failure on its own" 0 "${r%% *}"
if grep -q "UNREADABLE" <<<"$r"; then ok "  ...but it is reported UNREADABLE, never a silent default"; else bad "  ...the unreadable service was not reported: $r"; fi

# ── --publish-evidence and the kept refused bundle (WHD-18 / ADR 0735) ─────
# STRUCTURAL, like the --after-deploy guard: exercising either for real needs
# production secrets, a tunnel and a ten-minute cut. What must hold is WHERE
# they sit and WHAT gates them.
DS="$ROOT/scripts/deploy.sh"; PE="$ROOT/scripts/publish-evidence.sh"
if grep -qE '^[[:space:]]+--publish-evidence\) DO_PUBLISH_EVIDENCE=1 ;;' "$DS" && grep -qE 'DO_PUBLISH_EVIDENCE=0' "$DS"; then
  ok "deploy.sh accepts --publish-evidence, and it defaults OFF (a load test is never implied)"
else bad "deploy.sh: --publish-evidence is not parsed, or does not default off"; fi
# ADR 1198: verify runs inside deploy_post_ship_gate (verify → smoke → rollback).
v_line=$(grep -nE '^[^#]*deploy_post_ship_gate "\$\{VERIFY_ARGS' "$DS" | head -1 | cut -d: -f1)
p_line=$(grep -nE 'bash "\$ROOT/scripts/publish-evidence\.sh"' "$DS" | head -1 | cut -d: -f1)
if [ -n "$v_line" ] && [ -n "$p_line" ] && [ "$p_line" -gt "$v_line" ]; then
  ok "deploy.sh publishes evidence only AFTER verify-deploy (never signs an unverified deploy)"
else bad "deploy.sh: publish-evidence.sh is not called after verify-deploy.sh (verify=$v_line publish=$p_line)"; fi
if awk -v p="$p_line" 'NR<p && /DO_PUBLISH_EVIDENCE" -eq 1/ {g=1} NR<p && /DO_BACKEND" -ne 1/ {b=1} END {exit !(g&&b)}' "$DS"; then
  ok "  ...gated on --publish-evidence AND on a backend having been deployed"
else bad "  ...publish-evidence.sh is not gated on the flag and the backend condition"; fi
# Not publishing must not be SILENT: a verified origin-mode backend deploy
# without the flag names the pending evidence and the command.
if awk -v p="$p_line" 'NR>p && /elif \[ "\$DO_BACKEND" -eq 1 \] && \[ -n "\$\{OPENWOP_CERT_BUNDLE_ORIGIN:-\}" \]/ {f=1} f && /scripts\/publish-evidence\.sh/ {ok=1} END {exit !ok}' "$DS"; then
  ok "deploy.sh names the PENDING evidence and the command when a backend deploy did not publish (origin mode)"
else bad "deploy.sh: a backend deploy without --publish-evidence leaves pending evidence silently"; fi
k_line=$(grep -nE 'cp "\$OUT\.rejected\.json"' "$PE" | head -1 | cut -d: -f1)
d_line=$(grep -nE 'die "major \$m: the suite wrote no bundle' "$PE" | head -1 | cut -d: -f1)
if [ -n "$k_line" ] && [ -n "$d_line" ] && [ "$k_line" -lt "$d_line" ]; then
  ok "publish-evidence keeps a REFUSED bundle before dying (the cleanup trap would delete it)"
else bad "publish-evidence: the refused bundle is not copied out before the fatal exit (keep=$k_line die=$d_line)"; fi
# A bundle written but NOT uploaded (the 74c expired-token upload, 2026-10-14)
# must survive the cleanup trap too: armed once the bundle exists, disarmed only
# after the upload, and copied out by cleanup() BEFORE its rm -rf.
a_line=$(grep -nE '^[[:space:]]+UNPUBLISHED="\$OUT"' "$PE" | head -1 | cut -d: -f1)
u_line=$(grep -nE 'gcloud storage cp "\$OUT" "\$DEST"' "$PE" | head -1 | cut -d: -f1)
c_line=$(grep -nE '^[[:space:]]+UNPUBLISHED=""' "$PE" | head -1 | cut -d: -f1)
if [ -n "$a_line" ] && [ -n "$d_line" ] && [ -n "$u_line" ] && [ -n "$c_line" ] \
   && [ "$a_line" -gt "$d_line" ] && [ "$a_line" -lt "$u_line" ] && [ "$c_line" -gt "$u_line" ] \
   && awk '/^cleanup\(\) \{/ {f=1} f && /cp "\$UNPUBLISHED"/ {k=NR} f && /rm -rf "\$WORK"/ {r=NR; exit} END {exit !(k && r && k<r)}' "$PE"; then
  ok "publish-evidence keeps a written-but-UNPUBLISHED bundle on any exit (armed after write, disarmed after upload, copied before rm)"
else bad "publish-evidence: an unpublished bundle is lost to the cleanup trap (arm=$a_line upload=$u_line disarm=$c_line)"; fi
# Trigger subscriptions are swept BEFORE the suite as well as after it, so a cut
# that died mid-flight (74c, 2026-10-14: 10 leaked) cannot hand them to the next.
s1=$(grep -nE '^sweep_trigger_subs "' "$PE" | head -1 | cut -d: -f1)
s2=$(grep -nE '^sweep_trigger_subs "' "$PE" | sed -n 2p | cut -d: -f1)
st=$(grep -nE 'cutting against \$BASE' "$PE" | head -1 | cut -d: -f1)
if [ -n "$s1" ] && [ -n "$s2" ] && [ -n "$st" ] && [ "$s1" -lt "$st" ] && [ "$s2" -gt "$st" ]; then
  ok "publish-evidence sweeps trigger subscriptions before the suite AND after it (a crashed cut's leftovers never ride along)"
else bad "publish-evidence: trigger subscriptions are not swept on both sides of the suite (pre=$s1 suite=$st post=$s2)"; fi

# The cut lock is read AGAIN after the hour hold, right before the backend build:
# preflight reads it once, and a cut that starts during the hold was never seen
# (2026-10-14: a deploy held to 21:15Z and built while cut 82c, locked 21:09Z, ran).
h_line=$(grep -nE 'hold: this build would boot inside the top-of-hour window' "$DS" | head -1 | cut -d: -f1)
r_line=$(grep -nE 'cut_lock_state "\$CUT_LOCK_URL"' "$DS" | head -1 | cut -d: -f1)
b_line=$(grep -nE 'echo "▶ backend → Cloud Run' "$DS" | head -1 | cut -d: -f1)
if [ -n "$h_line" ] && [ -n "$r_line" ] && [ -n "$b_line" ] && [ "$r_line" -gt "$h_line" ] && [ "$r_line" -lt "$b_line" ] \
   && awk -v r="$r_line" -v b="$b_line" 'NR>r && NR<b && /held\)/ {h=1} NR>r && NR<b && h && /sleep/ {w=1} NR>r && NR<b && /exit 1/ {f=1} END {exit !(w&&f)}' "$DS"; then
  ok "deploy.sh re-reads the cut lock after the hour hold, before the build (waits on held, refuses unreadable)"
else bad "deploy.sh: no cut-lock re-check between the hour hold and the backend build (hold=$h_line recheck=$r_line build=$b_line)"; fi

# ── the evidence-cut lock: one cut at a time (2026-09-28) ──────────────────
# BEHAVIOURAL, against a fake gcloud that keeps objects as files with a
# generation counter and honours --if-generation-match, the one GCS
# property the lock rests on. BASE points at a closed port, so every run
# that gets past the lock dies at its first host request and exercises the
# release path too. MEASURED: two sessions' overlapping cuts published
# disturbed bundles for c3d06c29.
LKBIN="$TMP/lockbin"; LKSTORE="$TMP/lockstore"; mkdir -p "$LKBIN" "$LKSTORE"
cat > "$LKBIN/gcloud" <<'FAKE'
#!/usr/bin/env bash
# Fake `gcloud storage {cp,rm,cat,objects describe}`. Object = file under
# $LKSTORE, generation = file.gen. A precondition miss exits 1, like a 412.
key() { printf '%s' "$1" | tr '/:' '__'; }
match=""; args=()
for a in "$@"; do case "$a" in --if-generation-match=*) match="${a#*=}" ;; --project|--account|--content-type=*|--format=*) ;; *) args+=("$a") ;; esac; done
set -- "${args[@]}"
[ "$1" = storage ] || exit 0; shift
case "$1" in
  cp) f="$LKSTORE/$(key "$3")"; cur="$(cat "$f.gen" 2>/dev/null || echo 0)"
      [ -z "$match" ] || [ "$match" = "$cur" ] || { echo "412 precondition" >&2; exit 1; }
      cp "$2" "$f"; echo $((cur + 1)) > "$f.gen" ;;
  rm) f="$LKSTORE/$(key "$2")"; [ -f "$f" ] || exit 1
      [ -z "$match" ] || [ "$match" = "$(cat "$f.gen")" ] || exit 1
      rm -f "$f"; echo "$(cat "$f.gen")" > "$f.gen.dead"; rm -f "$f.gen" ;;
  cat) f="$LKSTORE/$(key "$2")"; [ -f "$f" ] && cat "$f" ;;
  objects) f="$LKSTORE/$(key "$3")"; [ -f "$f" ] && cat "$f.gen" ;;
esac
FAKE
for t in cloudflared; do printf '#!/bin/sh\nexit 0\n' > "$LKBIN/$t"; done
chmod +x "$LKBIN"/*
cat > "$TMP/lock.env" <<'ENV'
BASE=http://127.0.0.1:9
OPENWOP_DEPLOY_PROJECT=p
OPENWOP_DEPLOY_ACCOUNT=a@example.com
OPENWOP_CERT_BUNDLE_ORIGIN=gs://lock-test-bucket/evidence
OPENWOP_BUNDLE_SIGNING_KEY_ID=k1
ENV
LKOBJ="$LKSTORE/$(printf '%s' 'gs://lock-test-bucket/evidence/.cut-lock.json' | tr '/:' '__')"
PE_LOCK() { PATH="$LKBIN:$PATH" LKSTORE="$LKSTORE" PUBLISH_EVIDENCE_ENV_FILE="$TMP/lock.env" \
  OPENWOP_CONFORMANCE_BIN=/usr/bin/true bash "$PE" --allow-any-commit "$@" 2>&1; }
seed_lock() { # seed_lock <expiresAtEpoch>
  printf '{"holder":"other-box:4242:x","user":"peer","expiresAtEpoch":%d}\n' "$1" > "$LKOBJ"; echo 7 > "$LKOBJ.gen"; }

out="$(PE_LOCK)"
if grep -q "cut lock held" <<<"$out" && grep -q "cut lock released" <<<"$out" && [ ! -f "$LKOBJ" ]; then
  ok "no lock: the cut takes it, and releases it on exit (even a failed run)"
else bad "the free lock was not taken and released: $out"; fi
if awk '/cut lock held/ {l=NR} /could not read .*readiness/ {r=NR} END {exit !(l && r && l < r)}' <<<"$out"; then
  ok "  ...and it is taken BEFORE the first request to the host (the harm is two load tests)"
else bad "  ...the lock is not taken before the first host request: $out"; fi

seed_lock $(( $(date +%s) + 3600 ))
out="$(PE_LOCK)"; rc=$?
if [ "$rc" -ne 0 ] && grep -q "another evidence cut holds" <<<"$out" && grep -q "other-box:4242" <<<"$out" && [ "$(cat "$LKOBJ.gen")" = 7 ]; then
  ok "a held lock REFUSES a second cut, names the holder, and is left untouched"
else bad "a held lock did not refuse the second cut (rc=$rc): $out"; fi
if ! grep -q "could not read" <<<"$out"; then ok "  ...and the refused cut never reached the host"; else bad "  ...the refused cut still contacted the host"; fi

seed_lock $(( $(date +%s) - 60 ))
out="$(PE_LOCK)"
if grep -q "taking over the cut lock (gen 7, expired)" <<<"$out" && grep -q "cut lock held" <<<"$out"; then
  ok "an EXPIRED lock (a SIGKILLed holder) is taken over"
else bad "an expired lock was not taken over: $out"; fi

seed_lock $(( $(date +%s) + 3600 ))
out="$(PE_LOCK --break-lock)"
if grep -q "taking over the cut lock (gen 7, --break-lock)" <<<"$out" && grep -q "cut lock held" <<<"$out"; then
  ok "--break-lock takes over an unexpired lock (a holder confirmed dead)"
else bad "--break-lock did not take over: $out"; fi

printf 'not json' > "$LKOBJ"; echo 7 > "$LKOBJ.gen"
out="$(PE_LOCK)"; rc=$?
if [ "$rc" -ne 0 ] && grep -q "another evidence cut holds" <<<"$out"; then
  ok "an unparseable lock counts as HELD (refuse, never guess it expired)"
else bad "an unparseable lock was treated as free (rc=$rc): $out"; fi
rm -f "$LKOBJ" "$LKOBJ.gen"

# CORRECTED 2026-10-04: this used to pin the probe to `"$BASE/v1/runs"`, the path
# that answers 410 on a v1-retired host — so it held the probe on the exact URL
# that had made it inert. It now pins the major-2 probe AND its fail-closed shape.
q_line=$(grep -nE '"\$BASE/api/runs"' "$PE" | head -1 | cut -d: -f1)
c_line=$(grep -nE '^  "\$BIN" --base-url' "$PE" | head -1 | cut -d: -f1)
if [ -n "$q_line" ] && [ -n "$c_line" ] && [ "$q_line" -lt "$c_line" ] \
   && sed -n "$((q_line-2)),${q_line}p" "$PE" | grep -q "OpenWOP-Version: 2" \
   && grep -qE '^  429\)$' "$PE" && grep -qE '^  400\|404\|422\)$' "$PE"; then
  ok "publish-evidence probes the run quota on the major-2 surface BEFORE the load test, and refuses on a 429 (never publishes throttling as evidence)"
else bad "publish-evidence: no major-2 run-quota probe ahead of the suite (probe=$q_line suite=$c_line)"; fi
# The probe must FAIL CLOSED: a status it cannot read (410 from a retired path, a
# redirect, a 5xx) is not "open". The default branch must die.
if awk '/^case "\$code" in/,/^esac/' "$PE" | grep -A1 -E '^  \*\)$' | grep -q 'die '; then
  ok "the run-quota probe fails closed on any status it cannot read (a 410 is not 'open')"
else bad "publish-evidence: the run-quota probe has no fail-closed default branch"; fi
if grep -qE 'gcloud storage rm "\$LOCK" --if-generation-match="\$LOCK_GEN"' "$PE"; then
  ok "the release is generation-matched (a run that lost its lock never deletes a successor's)"
else bad "publish-evidence: the lock release is not generation-matched"; fi

# ── ADR 0802 — hold near the top of an hour; retire the superseded revision ──
echo
echo "== deploy timing + retire (ADR 0802) =="
DT="$ROOT/scripts/lib/deploy-timing.mjs"
eqv() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected '$2', got '$3')"; fi; }
# ONE node process for every case: this harness also runs inside the backend
# suite under a 120 s cap, and ~30 node spawns here pushed it to the edge at
# load 18 (MEASURED 2026-10-03). Output: one `key=value` line per case.
# The module path goes in the ENVIRONMENT, not argv: a path in argv[1] makes the
# module's own isEntryModule() take it for the CLI entry and exit with usage.
DT_OUT=$(DT_MODULE="$DT" node --input-type=module -e '
  const m = await import(process.env.DT_MODULE);
  const at = (iso) => Date.parse(iso) / 1000;
  const hw = (iso) => m.hourWindowWaitSeconds(at(iso));
  const out = {
    h1730: hw("2026-10-02T17:30:00Z"), h174159: hw("2026-10-02T17:41:59Z"), h1742: hw("2026-10-02T17:42:00Z"),
    h1745: hw("2026-10-02T17:45:00Z"), h1800: hw("2026-10-02T18:00:00Z"), h180659: hw("2026-10-02T18:06:59Z"),
    h1807: hw("2026-10-02T18:07:00Z"),
  };
  const t = at("2026-10-02T17:55:00Z"); out.again = m.hourWindowWaitSeconds(t + m.hourWindowWaitSeconds(t));
  const ps = (doc, c) => m.previousServingRevision(doc, c) ?? "";
  out.p1 = ps({ status: { traffic: [{ revisionName: "r-old", percent: 100 }] } }, "");
  out.p2 = ps({ status: { traffic: [{ revisionName: "r-new", percent: 0 }, { revisionName: "r-old", percent: 100 }] } }, "r-new");
  out.p3 = ps({ status: { traffic: [{ revisionName: "a", percent: 50 }, { revisionName: "b", percent: 50 }] } }, "");
  out.p4 = ps({ status: { traffic: [{ revisionName: "r-old", percent: 100, tag: "canary" }] } }, "");
  out.p5 = ps({ status: {} }, "");
  for (const [k, v] of Object.entries(out)) console.log(`${k}=${v}`);
')
dv() { printf '%s\n' "$DT_OUT" | sed -n "s/^$1=//p"; }
# Lead is 8 min: a build started at HH:MM boots at about HH:MM+8.
eqv "mid-hour build starts at once (17:30 → boots 17:38)"                 0    "$(dv h1730)"
eqv "17:41:59 still starts (boots 17:49:59, one second outside)"          0    "$(dv h174159)"
eqv "17:42 is held until it would boot at 18:15"                          1500 "$(dv h1742)"
eqv "17:45 is held until it would boot at 18:15"                          1320 "$(dv h1745)"
eqv "18:00 is held until it would boot at 18:15"                          420  "$(dv h1800)"
eqv "18:06:59 is held one more second"                                    1    "$(dv h180659)"
eqv "18:07 starts (boots 18:15, the window's far edge)"                   0    "$(dv h1807)"
eqv "a held build is not held again when its wait ends"                   0    "$(dv again)"
eqv "names the one serving revision"                          "r-old" "$(dv p1)"
eqv "ignores the revision this deploy created"                "r-old" "$(dv p2)"
eqv "a traffic SPLIT names nothing (never delete on a guess)" ""      "$(dv p3)"
eqv "a TAGGED serving revision names nothing"                 ""      "$(dv p4)"
eqv "no traffic block names nothing"                          ""      "$(dv p5)"
# The CLI entry points deploy.sh actually calls (one spawn each).
eqv "CLI hour-wait answers"                                   420     "$(node "$DT" hour-wait "$(node -e 'process.stdout.write(String(Date.parse("2026-10-02T18:00:00Z")/1000))')")"
eqv "CLI previous-serving: unreadable input names nothing"    ""      "$(printf 'not json' | node "$DT" previous-serving '')"
# Structural, like the other deploy.sh assertions: the ORDER is the property.
D="$ROOT/scripts/deploy.sh"
ln() { grep -nE "$1" "$D" | head -1 | cut -d: -f1; }
# The serving revision is read by rollback_record (deploy-rollback.sh, which calls
# deploy-timing.mjs previous-serving) since the ADR 1169 × 1198 reconciliation.
l_hold=$(ln 'deploy-timing.mjs" hour-wait'); l_prev=$(ln '^[[:space:]]*rollback_record backend \|\| exit 1'); l_build=$(ln '^  if ! gcloud run deploy ')
grep -q 'deploy-timing.mjs" previous-serving' "$ROOT/scripts/lib/deploy-rollback.sh" && ok "rollback_record reads the serving revision with deploy-timing.mjs previous-serving" || bad "rollback_record no longer reads previous-serving"
l_verify=$(ln 'deploy_post_ship_gate "\$\{VERIFY_ARGS'); l_del=$(ln 'gcloud run revisions delete "\$PREV_REVISION"'); l_cert=$(ln '^[^#]*check-conformance-major2.sh')
if [ -n "$l_hold" ] && [ -n "$l_build" ] && [ -n "$l_cert" ] && [ "$l_cert" -lt "$l_hold" ] && [ "$l_hold" -lt "$l_build" ]; then
  ok "the top-of-hour hold sits AFTER certify and BEFORE the build (a built revision left at 0% keeps an instance)"
else bad "deploy.sh: hold is not between certify and the build (certify=$l_cert hold=$l_hold build=$l_build)"; fi
if [ -n "$l_prev" ] && [ -n "$l_build" ] && [ "$l_prev" -lt "$l_build" ]; then
  ok "the serving revision is read BEFORE the deploy (afterwards the field names the new one)"
else bad "deploy.sh: previous revision is not captured before the build (prev=$l_prev build=$l_build)"; fi
if [ -n "$l_del" ] && [ -n "$l_verify" ] && [ "$l_verify" -lt "$l_del" ]; then
  ok "the superseded revision is deleted only AFTER verify (until then it is the rollback)"
else bad "deploy.sh: revisions delete does not follow verify (verify=$l_verify delete=$l_del)"; fi
if [ "$(sed 's/"[^"]*"//g' "$D" | grep -cE '^[^#]*gcloud run revisions delete')" = "1" ]; then
  ok "exactly ONE revisions-delete call exists, and it names \$PREV_REVISION"
else bad "deploy.sh: expected exactly one 'gcloud run revisions delete' call"; fi
if grep -q -- '--retire-previous) RETIRE_PREVIOUS=1' "$D" && grep -q -- '--ignore-hour-window) HOLD_FOR_HOUR=0' "$D" && grep -q '^RETIRE_PREVIOUS=0; HOLD_FOR_HOUR=1' "$D"; then
  ok "retire is OPT-IN (deleting a revision does not stop its instance); the hour hold is on by default with an opt-out"
else bad "deploy.sh: retire must default OFF behind --retire-previous; the hold must default ON behind --ignore-hour-window"; fi
if grep -q 'its instance and daemons stop with it' "$D"; then
  bad "deploy.sh still claims deleting a revision stops its instance (falsified 2026-10-02)"
else ok "deploy.sh no longer claims that deleting a revision stops its instance"; fi

echo "== evidence cut vs deploy (2026-10-05: a deploy landed inside a held cut lock) =="
# Behavioural, both halves. A deploy at 04:12:25Z shifted traffic 12 s after a cut
# read the serving commit, and both bundles were labelled with the commit it
# replaced. Each half can fail: Gate 8 goes green if it stops reading the lock,
# and the cut-side re-check goes green if it stops comparing.
PE="$ROOT/scripts/publish-evidence.sh"
AS() { # AS <labelled-commit> [base] → exit of assert_still_serving against the stub
  ( BASE="${2:-$STUB}"; COMMIT="$1"; HELPERS="$ROOT/scripts/lib/publish-evidence-helpers.mjs"
    die() { exit 1; }
    eval "$(sed -n '/^assert_still_serving() {/,/^}/p' "$PE")"
    ( assert_still_serving "test" ) >/dev/null 2>&1; echo $? )
}
set_live "$NEW"
check "cut re-check: the labelled commit is still serving → continues" 0 "$(AS "$NEW")"
check "cut re-check: a different commit is serving (a mid-cut deploy) → refuses to upload" 1 "$(AS "$OLD")"
check "cut re-check: readiness unreadable → refuses (an unread commit supports no label)" 1 "$(AS "$NEW" http://127.0.0.1:9)"
as_after=$(grep -nE 'assert_still_serving "major \$m, after the suite"' "$PE" | cut -d: -f1)
as_before=$(grep -nE 'assert_still_serving "major \$m, before the upload"' "$PE" | cut -d: -f1)
up_line=$(grep -nE 'gcloud storage cp "\$OUT" "\$DEST"' "$PE" | cut -d: -f1)
if [ -n "$as_after" ] && [ -n "$as_before" ] && [ -n "$up_line" ] && [ "$as_after" -lt "$as_before" ] && [ "$as_before" -lt "$up_line" ]; then
  ok "  ...and it runs after each suite AND immediately before each upload"
else bad "publish-evidence: the serving re-check is not between the suite and the upload (after=$as_after before=$as_before upload=$up_line)"; fi

# Gate 8 reads `gcloud storage cat <origin>/.cut-lock.json` through its own fake.
CLBIN="$TMP/cutlockbin"; mkdir -p "$CLBIN"
cat > "$CLBIN/gcloud" <<'FAKE'
#!/usr/bin/env bash
case "$*" in
  *"storage cat"*) [ -n "${CL_RC:-}" ] && { printf '%s\n' "${CL_ERR:-}" >&2; exit "$CL_RC"; }
                   printf '%s' "${CL_LOCK:-}"; exit 0 ;;
  *"services describe"*) printf '%s' "${GCLOUD_FAKE_SERVICE_JSON:-}"; exit 0 ;;
esac
exit 0
FAKE
chmod +x "$CLBIN/gcloud"
CL() { ( cd "$REPO" && PATH="$CLBIN:$PATH" BASE="$STUB" OPENWOP_DEPLOY_SERVICE=svc OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r \
        OPENWOP_PG_MAX_CONNECTIONS=25 GCLOUD_FAKE_SERVICE_JSON="$(svc_json 4 3 1 '')" OPENWOP_CERT_BUNDLE_ORIGIN=gs://b/evidence \
        CL_LOCK="$1" CL_RC="${2:-}" CL_ERR="${3:-}" bash "$ROOT/scripts/preflight-deploy.sh" 2>&1; echo "EXIT $?" ); }
future=$(( $(date +%s) + 3600 )); past=$(( $(date +%s) - 60 ))
held_lock="{\"holder\":\"box:11077:20261005T041213Z\",\"pid\":11077,\"expiresAtEpoch\":$future}"
out=$(CL "" 1 "ERROR: One or more URLs matched no objects.")
case "$out" in *"EXIT 0"*) ok "preflight Gate 8: no cut lock → passes" ;; *) bad "preflight Gate 8: no cut lock should pass: $(printf '%s' "$out" | tail -3)" ;; esac
out=$(CL "$held_lock")
case "$out" in *"EXIT 1"*) ok "preflight Gate 8: a LIVE cut lock refuses the deploy" ;; *) bad "preflight Gate 8: a live cut lock did not refuse" ;; esac
case "$out" in *"box:11077"*) ok "  ...and names the holder" ;; *) bad "  ...but does not name the holder" ;; esac
out=$(CL "{\"holder\":\"old\",\"expiresAtEpoch\":$past}")
case "$out" in *"EXIT 0"*) ok "preflight Gate 8: an EXPIRED lock (its cut is over) passes" ;; *) bad "preflight Gate 8: an expired lock blocked the deploy" ;; esac
case "$out" in *"stale lock"*) ok "  ...and says the lock was stale" ;; *) bad "  ...but passed without saying so" ;; esac
out=$(CL "" 1 "ERROR: (gcloud.storage.cat) [a@x] does not have permission")
case "$out" in *"EXIT 1"*) ok "preflight Gate 8: an UNREADABLE lock refuses" ;; *) bad "preflight Gate 8: an unreadable lock was read as no lock" ;; esac
case "$out" in *"COULD NOT BE READ"*) ok "  ...as UNMEASURED, not as a cut in progress" ;; *) bad "  ...but does not say it could not read the lock" ;; esac
case "$out" in *"IN PROGRESS"*) bad "  ...and claims a cut it never saw" ;; *) ok "  ...and does not claim a cut it never saw" ;; esac
out=$(CL "not json")
case "$out" in *"EXIT 1"*) ok "preflight Gate 8: an unparseable lock refuses (never guess)" ;; *) bad "preflight Gate 8: an unparseable lock passed" ;; esac

echo "== update-env.sh: an env change must reach requests (CE-16) =="
# A STATEFUL fake. Revisions are files under $UE/revs/<name> holding
# "<Ready> <commit>" then KEY=VALUE lines; the service is $UE/serving +
# $UE/latest. `services update` mints the next revision from the serving one
# (or, with UE_NEW_READY/UE_NEW_COMMIT/UE_DROP, a broken one); `update-traffic`
# moves $UE/serving. Every mutation is logged, so a case can assert what was
# NOT done. Each case can fail: the shift case goes red if the script stops
# shifting, the refusal cases go red if any of them shift anyway.
UEBIN="$TMP/uebin"; mkdir -p "$UEBIN"
cat > "$UEBIN/gcloud" <<'FAKE'
#!/usr/bin/env bash
UE="$UE_DIR"; echo "$*" >> "$UE/calls"
rev_json() { local f="$UE/revs/$1"; local hdr; hdr=$(head -1 "$f")
  node -e 'const [ready,commit]=process.argv[1].split(" ");const env=process.argv.slice(2).map(l=>{const i=l.indexOf("=");return{name:l.slice(0,i),value:l.slice(i+1)}});env.push({name:"OPENWOP_BUILD_COMMIT",value:commit});console.log(JSON.stringify({spec:{containers:[{env}]},status:{conditions:[{type:"Ready",status:ready}]}}))' "$hdr" $(tail -n +2 "$f"); }
case "$*" in
  *"storage cat"*) [ -n "${UE_LOCK:-}" ] && { printf '%s' "$UE_LOCK"; exit 0; }; echo "ERROR: One or more URLs matched no objects." >&2; exit 1 ;;
  *"services describe"*) printf '{"status":{"traffic":[{"revisionName":"%s","percent":100}],"latestCreatedRevisionName":"%s"}}\n' "$(cat "$UE/serving")" "$(cat "$UE/latest")" ;;
  *"revisions describe"*) rev_json "$(printf '%s\n' "$@" | awk 'f{print;exit} $0=="describe"{f=1}')" ;;
  *"services update-traffic"*) to=$(printf '%s\n' "$@" | awk 'f{print;exit} $0=="--to-revisions"{f=1}'); echo "${to%=100}" > "$UE/serving" ;;
  *"services update"*)
    [ -n "${UE_NOOP:-}" ] && exit 0
    spec=$(printf '%s\n' "$@" | awk 'f{print;exit} $0=="--update-env-vars"{f=1}'); spec="${spec#^@@^}"
    cur="$UE/revs/$(cat "$UE/serving")"; new="rev-$(( $(ls "$UE/revs" | wc -l) + 1 ))"
    read -r ready commit < "$cur"
    { echo "${UE_NEW_READY:-$ready} ${UE_NEW_COMMIT:-$commit}"; tail -n +2 "$cur"
      [ -z "${UE_DROP:-}" ] && printf '%s\n' "$spec" | awk 'BEGIN{RS="@@"} NF{sub(/\n$/,""); print}'; } > "$UE/revs/$new"
    echo "$new" > "$UE/latest" ;;
esac
exit 0
FAKE
chmod +x "$UEBIN/gcloud"
ue_reset() { UE="$TMP/ue.$RANDOM$RANDOM"; mkdir -p "$UE/revs"; printf 'True cafe1234cafe1234\nOPENWOP_X=old\n' > "$UE/revs/rev-1"; echo rev-1 > "$UE/serving"; echo rev-1 > "$UE/latest"; : > "$UE/calls"
  printf 'OPENWOP_DEPLOY_SERVICE=svc\nOPENWOP_DEPLOY_PROJECT=p\nOPENWOP_DEPLOY_ACCOUNT=a@example.com\nOPENWOP_CERT_BUNDLE_ORIGIN=gs://b/evidence\n' > "$UE/deploy.env"; }
UEX() { ( PATH="$UEBIN:$PATH" UE_DIR="$UE" UPDATE_ENV_ENV_FILE="$UE/deploy.env" bash "$ROOT/scripts/update-env.sh" "$@" >"$UE/out" 2>&1; echo $? ); }
ue_reset; check "update-env: a new Ready revision with the same commit and the values → shifted by name" 0 "$(UEX OPENWOP_RATELIMIT_IP_READ_REQS_PER_MIN=1200)"
[ "$(cat "$UE/serving")" = rev-2 ] && ok "  ...and rev-2 now serves (the 0%-traffic strand is fixed)" || bad "  ...but traffic stayed on $(cat "$UE/serving")"
grep -q -- '--to-latest' "$UE/calls" && bad "  ...and it used --to-latest (resolves by serial)" || ok "  ...by NAME, never --to-latest"
grep -q 'set-env-vars' "$UE/calls" && bad "  ...and it used --set-env-vars (wipes the config)" || ok "  ...merging with --update-env-vars, never --set-env-vars"
ue_reset; check "update-env: a value containing a comma survives the gcloud delimiter" 0 "$(UEX 'OPENWOP_LIST=a,b,c')"
grep -qx 'OPENWOP_LIST=a,b,c' "$UE/revs/rev-2" && ok "  ...verbatim on the revision" || bad "  ...but the revision holds: $(tail -n +2 "$UE/revs/rev-2" | tr '\n' ' ')"
ue_reset; check "update-env: the new revision is NOT Ready → refuses, no shift" 1 "$(UE_NEW_READY=False UEX OPENWOP_X=new)"
[ "$(cat "$UE/serving")" = rev-1 ] && ok "  ...rev-1 still serves" || bad "  ...but it shifted anyway"
ue_reset; check "update-env: the new revision carries ANOTHER commit (a deploy in between) → refuses, no shift" 1 "$(UE_NEW_COMMIT=beef5678beef5678 UEX OPENWOP_X=new)"
[ "$(cat "$UE/serving")" = rev-1 ] && ok "  ...rev-1 still serves" || bad "  ...but it shifted anyway"
ue_reset; check "update-env: the new revision LACKS the value → refuses, no shift" 1 "$(UE_DROP=1 UEX OPENWOP_X=new)"
ue_reset; check "update-env: no revision created and the value is NOT already set → refuses" 1 "$(UE_NOOP=1 UEX OPENWOP_X=new)"
ue_reset; check "update-env: no revision created because the value IS already set → OK, nothing to shift" 0 "$(UE_NOOP=1 UEX OPENWOP_X=old)"
ue_reset; check "update-env: an evidence cut holds its lock → refuses BEFORE updating" 1 "$(UE_LOCK="{\"holder\":\"x\",\"expiresAtEpoch\":$(( $(date +%s) + 600 ))}" UEX OPENWOP_X=new)"
grep -q 'services update ' "$UE/calls" && bad "  ...but it ran services update anyway" || ok "  ...and never ran services update"
# Unattended (OPENWOP_DEPLOY_UNATTENDED=1) on a bus that cannot be read: stop before
# reading or changing anything. By hand on the same bus: fail-open, as before.
# RETRY_S=0: a slow bus is otherwise retried for 180 s, longer than the harness may stay silent.
ue_reset; check "update-env: unattended, an unreadable release bus → refuses 75, nothing changed" 75 "$(OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_TIMEOUT_MS=1000 OPENWOP_DEPLOY_QUEUE_RETRY_S=0 OPENWOP_DEPLOY_UNATTENDED=1 UEX OPENWOP_X=new)"
grep -q 'services ' "$UE/calls" && bad "  ...but it read or changed the service anyway" || ok "  ...and never touched the service"
ue_reset; check "update-env: by hand, the same unreadable bus → proceeds (user-run stays non-blocking)" 0 "$(OPENWOP_RELEASE_BUS=on OPENWOP_RELEASE_BUS_TIMEOUT_MS=1000 OPENWOP_DEPLOY_QUEUE_RETRY_S=0 UEX OPENWOP_X=new)"
ue_reset; check "update-env: refuses to write the provenance stamp OPENWOP_BUILD_COMMIT" 2 "$(UEX OPENWOP_BUILD_COMMIT=deadbeef)"
ue_reset; check "update-env: --dry-run changes nothing" 0 "$(UEX --dry-run OPENWOP_X=new)"
grep -q 'services update' "$UE/calls" && bad "  ...but --dry-run ran an update" || ok "  ...no update was run"
# Other `services update` flags strand at 0% the same way, so they ride the same shift.
ue_reset; check "update-env: a passthrough-only update (-- --update-secrets=…) is shifted by name too" 0 "$(UEX -- --update-secrets=FOO=foo:latest)"
grep -q -- '--update-secrets=FOO=foo:latest' "$UE/calls" && ok "  ...the flag reached gcloud" || bad "  ...but the flag never reached gcloud"
[ "$(cat "$UE/serving")" = rev-2 ] && ok "  ...and rev-2 serves" || bad "  ...but traffic stayed on $(cat "$UE/serving")"
for refused in --set-env-vars=A=1 --clear-env-vars --env-vars-file=x.yaml --image=gcr.io/x --region=eu --update-env-vars=A=1; do
  ue_reset; check "update-env: refuses passthrough $refused" 2 "$(UEX -- "$refused")"
  grep -q 'services update' "$UE/calls" && bad "  ...but ran an update anyway"
done

echo "== publish-evidence: major 1 after the v1 sunset (CE-20) =="
# STRUCTURAL for the run-time half (a real cut needs prod secrets): the skip must
# key on the DISCOVERY's protocolVersions and only touch a DEFAULTED major set,
# and the served check must have a route fallback for major 1. --print-config
# is exercised behaviourally in test/whd18-scripts.test.ts.
if grep -q 'ADVERTISES_V1="$(node' "$PE" && grep -q 'startsWith("1.")' "$PE"; then
  ok "publish-evidence reads whether discovery advertises a 1.x protocol"
else bad "publish-evidence: no protocolVersions check for major 1"; fi
if awk '/if \[ "\$ADVERTISES_V1" = "0" \]; then/{f=1} f&&/MAJORS_DEFAULTED" -eq 1/{g=1} g&&/MAJORS=\(2\)/{print "y"; exit}' "$PE" | grep -q y; then
  ok "  ...and drops major 1 ONLY from a defaulted set (an explicit --major 1 is still cut)"
else bad "publish-evidence: major 1 is dropped without checking the set was defaulted"; fi
if grep -q 'elif \[ "\$m" = 1 \] && \[ "\$ADVERTISES_V1" = "0" \]; then' "$PE"; then
  ok "  ...and an explicit major-1 cut is checked at its route, not via a pointer that cannot exist"
else bad "publish-evidence: the major-1 served check still needs a pointer the v1 sunset removed"; fi

echo "== release-freeze.sh: one visible, reversible freeze of main (CE-17) =="
# A STATEFUL fake gh: rulesets live in $FG/rulesets.json; `pr merge` is refused
# while an ACTIVE freeze exists (what GitHub does), so a case can prove the
# guarded merge lifted it and the trap put it back. Each case can fail: the
# holder-merge case goes red if the toggle is dropped, the trap case goes red if
# a failed merge leaves enforcement disabled, and the non-holder cases go red if
# anyone can merge or thaw.
FGBIN="$TMP/fgbin"; mkdir -p "$FGBIN"
cat > "$FGBIN/gh" <<'FAKE'
#!/usr/bin/env bash
FG="$FG_DIR"; R="$FG/rulesets.json"; [ -f "$R" ] || echo '[]' > "$R"; echo "$*" >> "$FG/calls"
js() { node -e "$1" "$R" "${@:2}"; }
case "$*" in
  "repo view"*) echo "o/r" ;;
  "api repos/o/r/rulesets") cat "$R" ;;
  "api -X POST repos/o/r/rulesets --input -")
    [ -n "${FG_POST_FAIL:-}" ] && exit 1
    body=$(cat); js 'const fs=require("fs");const a=JSON.parse(fs.readFileSync(process.argv[1]));const b=JSON.parse(process.argv[2]);a.push({id:a.length+101,name:b.name,enforcement:b.enforcement,rules:b.rules,conditions:b.conditions});fs.writeFileSync(process.argv[1],JSON.stringify(a))' "$body" ;;
  "api -X PUT repos/o/r/rulesets/"*)
    id="${4##*/}"; v="${6#enforcement=}"
    js 'const fs=require("fs");const a=JSON.parse(fs.readFileSync(process.argv[1]));for(const r of a)if(String(r.id)===process.argv[2])r.enforcement=process.argv[3];fs.writeFileSync(process.argv[1],JSON.stringify(a))' "$id" "$v" ;;
  "api -X DELETE repos/o/r/rulesets/"*)
    id="${4##*/}"; js 'const fs=require("fs");const a=JSON.parse(fs.readFileSync(process.argv[1]));fs.writeFileSync(process.argv[1],JSON.stringify(a.filter(r=>String(r.id)!==process.argv[2])))' "$id" ;;
  "pr merge "*)
    [ -n "${FG_MERGE_FAIL:-}" ] && exit 1
    active=$(js 'const a=JSON.parse(require("fs").readFileSync(process.argv[1]));process.stdout.write(a.some(r=>r.enforcement==="active")?"1":"")')
    [ -n "$active" ] && { echo "blocked by ruleset" >&2; exit 1; }
    touch "$FG/merged-$3" ;;
  "pr view "*) [ -f "$FG/merged-$3" ] && echo MERGED || echo OPEN ;;
esac
exit 0
FAKE
chmod +x "$FGBIN/gh"
fg_reset() { FG="$TMP/fg.$RANDOM$RANDOM"; mkdir -p "$FG"; echo '[]' > "$FG/rulesets.json"; : > "$FG/calls"; }
RF() { ( PATH="$FGBIN:$PATH" FG_DIR="$FG" RELEASE_FREEZE_REPO=o/r bash "$ROOT/scripts/release-freeze.sh" "$@" >"$FG/out" 2>&1; echo $? ); }
enforcement() { node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1]));process.stdout.write(a.map(r=>r.enforcement).join(",")||"none")' "$FG/rulesets.json"; }
fg_reset; check "release-freeze: status on an open main → 0" 0 "$(RF status)"
check "release-freeze: freeze needs a --reason (other sessions read it)" 2 "$(RF freeze --holder ce)"
check "release-freeze: freeze → created" 0 "$(RF freeze --holder ce --reason 'release c8a1 deploy')"
check "release-freeze: status while frozen → 3" 3 "$(RF status)"
grep -q 'FROZEN by ce until' "$FG/out" && ok "  ...and names the holder and expiry" || bad "  ...but does not name the holder: $(cat "$FG/out")"
grep -q 'release c8a1 deploy' "$FG/out" && ok "  ...and the reason" || bad "  ...but not the reason"
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]))[0];process.exit(r.rules[0].type==="update"&&r.conditions.ref_name.include[0]==="~DEFAULT_BRANCH"?0:1)' "$FG/rulesets.json" \
  && ok "  ...as an 'update' rule on the default branch" || bad "  ...but the ruleset does not block updates to the default branch"
check "release-freeze: a second freeze is refused" 1 "$(RF freeze --holder other --reason x)"
check "release-freeze: a NON-holder cannot merge through it" 1 "$(RF merge 42 --holder other)"
[ -f "$FG/merged-42" ] && bad "  ...but #42 merged anyway" || ok "  ...and #42 did not merge"
check "release-freeze: the HOLDER's guarded merge lands" 0 "$(RF merge 42 --holder ce)"
[ -f "$FG/merged-42" ] && ok "  ...#42 merged" || bad "  ...but #42 did not merge"
[ "$(enforcement)" = active ] && ok "  ...and the freeze is ACTIVE again afterwards" || bad "  ...but enforcement is now $(enforcement)"
check "release-freeze: a FAILED guarded merge → nonzero" 1 "$(FG_MERGE_FAIL=1 RF merge 43 --holder ce)"
[ "$(enforcement)" = active ] && ok "  ...and the trap still re-enabled the freeze (main never left open)" || bad "  ...and main was LEFT OPEN: enforcement $(enforcement)"
check "release-freeze: a non-holder cannot thaw" 1 "$(RF thaw --holder other)"
check "release-freeze: --force thaws someone else's" 0 "$(RF thaw --holder other --force)"
check "  ...and main is open again" 0 "$(RF status)"
fg_reset; printf '[{"id":7,"enforcement":"active","name":"release-freeze | holder=gone | until=2020-01-01T00:00:00Z | reason=old"}]' > "$FG/rulesets.json"
check "release-freeze: an expired freeze still reports frozen" 3 "$(RF status)"
grep -q 'EXPIRED' "$FG/out" && ok "  ...flagged EXPIRED (the holder may be gone)" || bad "  ...but not flagged as expired"
# merge-train refuses BEFORE its 45-minute gate when someone else holds the freeze.
# This runs against the REAL checkout, so `git fetch origin` must never happen here:
# it moved refs/remotes/origin/* in the shared clone during every gate, and failed
# (128) on the remote gate VM, whose rebuilt checkout has no remote (ADR 0863 D9
# shadow gate, 2026-11-02). A git shim refuses and records any fetch.
NOFETCH="$TMP/nofetch-bin"; mkdir -p "$NOFETCH"; : > "$FG/git-fetch"
REAL_GIT="$(command -v git)"
cat > "$NOFETCH/git" <<SHIM
#!/bin/sh
for a in "\$@"; do [ "\$a" = fetch ] && { echo fetch >> "$FG/git-fetch"; exit 128; }; done
exec "$REAL_GIT" "\$@"
SHIM
chmod +x "$NOFETCH/git"
MT() { ( PATH="$NOFETCH:$FGBIN:$PATH" FG_DIR="$FG" RELEASE_FREEZE_REPO=o/r OPENWOP_FREEZE_HOLDER="${1:-}" OPENWOP_TRAIN_DIR="$TMP/no-train" OPENWOP_TRAIN_LOCK="$TMP/no-train.lock" \
        bash "$ROOT/scripts/merge-train.sh" --dry-run 4242 >"$FG/mt" 2>&1; echo $? ); }
check "merge-train: someone else's freeze → refuses" 1 "$(MT me)"
[ ! -s "$FG/git-fetch" ] && ok "  ...without fetching first (no network, no ref moves)" || bad "  ...but it ran git fetch before refusing"
grep -q 'Not gating a train that cannot merge' "$FG/mt" && ok "  ...before the gate, naming the freeze" || bad "  ...but not for the freeze: $(tail -2 "$FG/mt")"

echo
echo "== ADR 1169 F5/F6: deploy.sh wires the canary, the rollback, the role fence and the migration guard =="
# Behaviour lives in scripts/test-healthy-deploys.mjs (fake gcloud, fake Monitoring,
# fake tracegate, fake bus). What only deploy.sh's text can show is the WIRING and
# its ORDER: a canary that runs before verify, a fence that is not immediately
# before the shift, or a guard after the build would each pass every behaviour test.
DSH="$ROOT/scripts/deploy.sh"
dline() { grep -nE "$1" "$DSH" | grep -vE '^[0-9]+:[[:space:]]*#' | head -1 | cut -d: -f1; }
shift_line=$(dline 'gcloud run services update-traffic "\$OPENWOP_DEPLOY_SERVICE" --to-revisions "\$CREATED=100"')
fence_line=$(dline '^[[:space:]]*if ! deploy_role_check; then exit 1; fi')
guard_line=$(dline 'migration-guard\.mjs" preflight')
build_line=$(dline '^[^#]*gcloud run deploy "\$OPENWOP_DEPLOY_SERVICE"')
# Reconciled with ADR 1198 (2026-12-02): verify runs inside deploy_post_ship_gate,
# the canary inside deploy_canary_gate, and both roll back through ONE executor,
# deploy-rollback.sh's rollback_run.
verify_line=$(dline 'deploy_post_ship_gate "\$\{VERIFY_ARGS')
watch_line=$(dline 'deploy_canary_gate --new-rev')
RBL="$ROOT/scripts/lib/deploy-rollback.sh"
retire_line=$(dline 'gcloud run revisions delete "\$PREV_REVISION"')
setprod_line=$(grep -nE '^if \[ "\$DO_BACKEND" -eq 1 \]; then release_bus set-production --commit "\$SHA"' "$DSH" | head -1 | cut -d: -f1)
if [ -n "$fence_line" ] && [ -n "$shift_line" ] && [ "$fence_line" -lt "$shift_line" ] \
   && [ -z "$(sed -n "$((fence_line + 1)),$((shift_line - 1))p" "$DSH" | grep -vE '^[[:space:]]*(#|echo |$)')" ]; then
  ok "the deployer-role fence runs IMMEDIATELY before the forward traffic shift (nothing but an echo between)"
else bad "the role fence (line ${fence_line:-none}) is not immediately before the shift (line ${shift_line:-none})"; fi
if [ -n "$guard_line" ] && [ -n "$build_line" ] && [ "$guard_line" -lt "$build_line" ]; then
  ok "the migration guard runs BEFORE the backend build (a refusal ships nothing)"
else bad "the migration guard (line ${guard_line:-none}) does not precede gcloud run deploy (line ${build_line:-none})"; fi
if [ -n "$verify_line" ] && [ -n "$watch_line" ] && [ -n "$retire_line" ] && [ "$verify_line" -lt "$watch_line" ] && [ "$watch_line" -lt "$retire_line" ]; then
  ok "the canary watches AFTER verify and BEFORE the previous revision may be retired"
else bad "canary order wrong: verify ${verify_line:-none}, watch ${watch_line:-none}, retire ${retire_line:-none}"; fi
if ! grep -nE '^[^#]*deploy-canary\.mjs" rollback' "$DSH" >/dev/null \
   && sed -n '/^deploy_canary_gate()/,/^}/p' "$RBL" | grep -q 'rollback_run "\$reason"' \
   && sed -n '/^deploy_post_ship_gate()/,/^}/p' "$RBL" | grep -q 'rollback_run "\$reason"'; then
  ok "verify, smoke and the canary roll back through ONE executor (rollback_run), never deploy-canary.mjs"
else bad "a second rollback path exists, or a gate does not call rollback_run"; fi
if sed -n '/^rollback_backend()/,/^}/p' "$RBL" | grep -n 'rb_migrations_unchanged' | head -1 | cut -d: -f1 | {
     read -r m; u=$(sed -n '/^rollback_backend()/,/^}/p' "$RBL" | grep -n 'update-traffic' | head -1 | cut -d: -f1); [ -n "$m" ] && [ -n "$u" ] && [ "$m" -lt "$u" ]; }; then
  ok "the backend rollback checks the migrations BEFORE any update-traffic (so the canary cannot cross one either)"
else bad "rollback_backend shifts traffic before (or without) the migration check"; fi
first_record=$(dline '^[[:space:]]*rollback_record backend \|\| exit 1')
if [ -n "$first_record" ] && [ -n "$guard_line" ] && [ "$first_record" -lt "$guard_line" ] \
   && [ "$(grep -cE '^[[:space:]]*rollback_record backend \|\| exit 1' "$DSH")" = 2 ]; then
  ok "the rollback target is recorded before the migration guard AND re-read right before the build"
else bad "rollback_record backend: first ${first_record:-none} vs guard ${guard_line:-none}, count $(grep -cE '^[[:space:]]*rollback_record backend \|\| exit 1' "$DSH")"; fi
grep -qE '^if \[ -z "\$\{OPENWOP_DEPLOY_AUTO_ROLLBACK:-\}" \] && \[ "\$DO_CANARY" -eq 1 \] && \[ "\$DO_BACKEND" -eq 1 \]; then' "$DSH" \
  && ok "auto-rollback defaults ON exactly when the canary runs (unset + canary + backend)" || bad "the canary no longer turns the one rollback switch on by default"
if [ -n "$setprod_line" ] && [ "$setprod_line" -gt "$watch_line" ]; then
  ok "production is announced on the bus only after the canary"
else bad "set-production (line ${setprod_line:-none}) is announced before the canary (line ${watch_line:-none})"; fi
# ADR 1169 F6, decision 2026-12-20: the guard's contract grant reaches the NEW
# revision (stamped on the build, like the commit), the serving revision's grant
# reaches the guard, and a guard pass with no grant refuses rather than guessing.
grant_stamp=$(dline 'update-env-vars "OPENWOP_BUILD_COMMIT=\$SHA,.*OPENWOP_PG_CONTRACT_GRANT=\$CONTRACT_GRANT"')
if [ -n "$grant_stamp" ] && [ -n "$build_line" ] && [ "$grant_stamp" -gt "$build_line" ] && [ "$grant_stamp" -lt "$((build_line + 8))" ] \
   && grep -qE 'migration-guard\.mjs" preflight .*--base-grant "\$PREV_CONTRACT_GRANT"' "$DSH" \
   && grep -qE 'named no contract grant' "$DSH"; then
  ok "the contract grant is stamped on the new revision's build, read from the serving one, and never guessed"
else bad "the contract grant wiring is missing (stamp ${grant_stamp:-none}, build ${build_line:-none})"; fi
# Review of #7165: the serving revision's grant and its commit come from ONE
# describe, and a describe or JSON that fails is "unread" (deploy refuses), never
# "unset" (= 'all', which would make a deferred contract look applied). Behaviour,
# on the real library with a fake gcloud: FAKE_DESCRIBE picks the describe's answer.
GR="$TMP/grant-read"; mkdir -p "$GR/bin"
cat > "$GR/bin/gcloud" <<'FAKE'
#!/usr/bin/env bash
echo "$*" >> "$GR_LOG"
case "$1 $2 $3" in
  "run services describe") printf '{"status":{"traffic":[{"revisionName":"rev-old","percent":100}]}}\n' ;;
  "run revisions describe")
    case "$FAKE_DESCRIBE" in
      fail) echo "ERROR: (gcloud.run.revisions.describe) transient" >&2; exit 1 ;;
      garbage) echo "<html>502</html>" ;;
      nocontainers) echo '{"spec":{}}' ;;
      unset) echo '{"spec":{"containers":[{"env":[{"name":"OPENWOP_BUILD_COMMIT","value":"abc123"}]}]}}' ;;
      set) echo '{"spec":{"containers":[{"env":[{"name":"OPENWOP_BUILD_COMMIT","value":"abc123"},{"name":"OPENWOP_PG_CONTRACT_GRANT","value":"60"}]}]}}' ;;
    esac ;;
  *) exit 1 ;;
esac
FAKE
chmod +x "$GR/bin/gcloud"
grant_read() { # FAKE_DESCRIBE mode → "<rc> <state> <grant> <commit> <describes>"
  : > "$GR/log"
  ( export PATH="$GR/bin:$PATH" GR_LOG="$GR/log" FAKE_DESCRIBE="$1" ROOT="$ROOT" SHA=x DO_BACKEND=1 DO_FRONTEND=0 BASE= \
      OPENWOP_DEPLOY_SERVICE=svc OPENWOP_DEPLOY_PROJECT=p OPENWOP_DEPLOY_REGION=r OPENWOP_DEPLOY_ACCOUNT=a OPENWOP_DEPLOY_AUTO_ROLLBACK=
    release_bus() { :; }
    . "$ROOT/scripts/lib/deploy-rollback.sh" >/dev/null 2>&1
    rollback_record backend >/dev/null 2>&1
    g=$(rollback_prev_contract_grant); rc=$?
    printf '%s %s %s %s %s' "$rc" "$RB_PREV_GRANT_STATE" "${g:--}" "${RB_PREV_BACKEND_COMMIT:--}" "$(grep -c 'run revisions describe' "$GR/log")" )
}
check "grant read: a FAILED describe is unread and refuses (never 'all')" "1 unread - - 1" "$(grant_read fail)"
check "grant read: a describe answering non-JSON is unread and refuses" "1 unread - - 1" "$(grant_read garbage)"
check "grant read: JSON with no container is unread and refuses" "1 unread - - 1" "$(grant_read nocontainers)"
check "grant read: a revision read OK with no grant variable is unset = 'all' (empty base grant)" "0 unset - abc123 1" "$(grant_read unset)"
check "grant read: the grant and the commit come from the SAME single describe" "0 set 60 abc123 1" "$(grant_read set)"
# And deploy.sh turns "unread" into a refusal before the guard runs, and re-reads
# the grant with the commit right before the build.
rl=$(dline 'if ! PREV_CONTRACT_GRANT=\$\(rollback_prev_contract_grant\); then')
if [ -n "$rl" ] && [ -n "$guard_line" ] && [ "$rl" -lt "$guard_line" ] && sed -n "$((rl + 1)),$((rl + 4))p" "$DSH" | grep -q 'exit 1' \
   && grep -qE '"\$RB_PREV_GRANT_STATE" != "\$PREV_GRANT_STATE"' "$DSH" \
   && ! grep -nE '^[^#]*OPENWOP_PG_CONTRACT_GRANT"\)' "$DSH" >/dev/null; then
  ok "deploy.sh refuses an unread serving grant before the guard, re-checks it before the build, and has no describe of its own"
else bad "deploy.sh's serving-grant read is not the one-describe, refuse-on-unread wiring (line ${rl:-none})"; fi
grep -qE -- '--no-canary\) DO_CANARY=0' "$DSH" && grep -qE -- '--no-migration-guard\) DO_MIGRATION_GUARD=0' "$DSH" \
  && ok "--no-canary and --no-migration-guard parse (the user's manual deploys)" || bad "--no-canary / --no-migration-guard are not parsed"
restore_hits=$(grep -nE 'sql backups restore' "$DSH" "$ROOT/scripts/migration-guard.mjs" "$ROOT/scripts/deploy-canary.mjs" \
  | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(#|\*|//)' | grep -vE 'echo|console\.|`' || true)
[ -z "$restore_hits" ] && ok "no script invokes a backup restore over production (it is only printed)" || bad "a backup restore is invoked: $restore_hits"

echo "== publish-install live guard (publish only what production runs) =="
# The incident: 2026-12-21, the v0.26.1 bundle was published ~75 min before
# production was verified on it. The guard reads the same stub readiness as the
# preflight cases above, against the same fixture history (OLD → NEW on main).
. "$ROOT/scripts/lib/publish-live-check.sh"
PLC() { ( publish_live_check "$REPO" "$1" "$STUB" "${2:-0}" >/dev/null 2>&1; echo $? ); }
SIDE=$(git -C "$REPO" commit-tree "$OLD^{tree}" -p "$OLD" -m side 2>/dev/null)
set_live "$NEW"
check "PUBLISHES the live commit itself" 0 "$(PLC "$NEW")"
check "PUBLISHES an ancestor of the live commit (main deployed past the release)" 0 "$(PLC "$OLD")"
set_live "$OLD"
check "REFUSES a commit production has never run (the incident)" 1 "$(PLC "$NEW")"
check "  ...and --allow-unverified-live waives it" 0 "$(PLC "$NEW" 1)"
set_live "$SIDE"
check "REFUSES when live is a sideways commit that does not contain it" 1 "$(PLC "$NEW")"
set_live 0123456789abcdef0123456789abcdef01234567
check "REFUSES when production runs a commit this checkout does not have" 1 "$(PLC "$OLD")"
set_live_degraded "$NEW"
check "PUBLISHES on a DEGRADED (503) live whose body still names a containing commit" 0 "$(PLC "$OLD")"
set_live_lb_error
check "REFUSES when readiness has no commit (a load-balancer error page)" 1 "$(PLC "$OLD")"
check "  ...and --allow-unverified-live waives it" 0 "$(PLC "$OLD" 1)"
waived=$(publish_live_check "$REPO" "$OLD" "$STUB" 1 OPENWOP_ALLOW_UNVERIFIED_LIVE=1 2>&1)
if grep -q 'WAIVED.*proceeding on OPENWOP_ALLOW_UNVERIFIED_LIVE=1$' <<<"$waived" && ! grep -q -- '--allow-unverified-live' <<<"$waived"; then
  ok "  ...and the WAIVED line names the waiver that was used (the env var, not the flag)"
else bad "  ...the WAIVED line does not name the waiver that was used: $waived"; fi
set_live absent
check "REFUSES when readiness is absent (backend down)" 1 "$(PLC "$OLD")"
set_live "$NEW"
check "REFUSES a commit that does not exist, even with --allow-unverified-live" 1 "$(PLC 0000000000000000000000000000000000000000 1)"
PUB="$ROOT/scripts/publish-install-repo.sh"
live_ln=$(grep -nE '^publish_live_check "\$ROOT" HEAD .*\|\| exit 1$' "$PUB" | head -1 | cut -d: -f1)
build_ln=$(grep -nE '^bash "\$ROOT/scripts/build-whitelabel-zip.sh"' "$PUB" | head -1 | cut -d: -f1)
push_ln=$(grep -nE '^git push -q origin "\$BRANCH"' "$PUB" | head -1 | cut -d: -f1)
if [ -n "$live_ln" ] && [ -n "$build_ln" ] && [ -n "$push_ln" ] && [ "$live_ln" -lt "$build_ln" ] && [ "$live_ln" -lt "$push_ln" ] \
   && grep -qE '^\. "\$ROOT/scripts/lib/publish-live-check.sh"' "$PUB" \
   && sed -n "${live_ln}p" "$PUB" | grep -qF '"$ALLOW_UNVERIFIED_LIVE" "$WAIVER"'; then
  ok "publish-install-repo.sh runs the live guard on HEAD, naming its waiver, before it builds or pushes"
else bad "publish-install-repo.sh does not run the live guard before the build and push (guard line ${live_ln:-none})"; fi
set_live "$OLD"

# Restore for anything downstream.
shell_ref TESTAAAA

echo
echo "== deploy-gates: $pass passed, $fail failed =="
[ "$fail" -eq 0 ]
