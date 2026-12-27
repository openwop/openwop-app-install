# shellcheck shell=bash
# deploy-rollback.sh (ADR 1198) — the post-ship gate for scripts/deploy.sh: verify, then a
# browser smoke, then (opt-in) an AUTOMATIC ROLLBACK to what served before.
#
# WHY. Unattended deploys (a green train deploys at any hour) leave nobody to
# notice a bad release. The night they were switched on, an adopter's frontend
# went live BLANK at 00:14:04Z and was rolled back by hand at 00:15:32Z. A gate
# that only prints "DEPLOYED BUT NOT VERIFIED" at 3 a.m. leaves production broken
# until morning. With OPENWOP_DEPLOY_AUTO_ROLLBACK=1 this undoes the release.
#
# THE ROLLBACK, and why each half is safe:
#   backend  `gcloud run services update-traffic <svc> --to-revisions <prev>=100`
#            BY NAME, to the revision that held 100% of traffic BEFORE the deploy
#            (read with deploy-timing.mjs previous-serving: the one untagged entry
#            in status.traffic with a positive percent). Never `--to-latest`, which
#            resolves by revision serial (ADR 0631). It builds nothing and touches
#            no env/secret binding; the new revision is kept (0%) for diagnosis.
#   frontend Firebase Hosting REST `POST …/v1beta1/sites/<site>/channels/live/
#            releases?versionName=sites/<site>/versions/<prev>` — a NEW release of
#            the version that was live before. It is exactly what the console's
#            "Roll back" does ("you create a new release that serves the same
#            version of content as a previous release",
#            https://firebase.google.com/docs/hosting/manage-hosting-resources),
#            non-interactive, and needs no rebuild or re-upload. The CLI form
#            `firebase hosting:clone <site>:@<version> <site>:live` (same page) is
#            the equivalent; the REST call is used because it re-releases the SAME
#            version object, so "the old version is live again" is checkable by
#            name afterwards, and it needs no firebase login state.
#            Docs: https://firebase.google.com/docs/reference/hosting/rest/v1beta1/sites.channels.releases/create
#   ORDER    frontend first, then backend: an old SPA against a new backend is the
#            safe skew (CLAUDE.md "backend FIRST"); the reverse 404s.
#   OWNER    a half is rolled back only while it still serves exactly what THIS
#            run shipped; a newer release (a peer's) is left alone and the exit is 4.
#
# THE RECORD. Taken immediately before each half ships, never after (afterwards
# the same fields name the new release). With auto-rollback ON, a deploy whose
# rollback target cannot be named — split or tagged traffic, an unreadable Hosting
# channel, no browser for the smoke — is REFUSED before anything ships: an
# unattended deploy that cannot be undone must not start.
#
# ONE EXECUTOR (ADR 1169 × ADR 1198, reconciled 2026-12-02). Every automatic
# rollback a deploy makes goes through rollback_run: the verify and smoke failures
# here, and a breach of the ADR 1169 F5 canary (deploy_canary_gate, below), which
# only JUDGES (scripts/deploy-canary.mjs watch shifts nothing). So the rules hold
# for every trigger: by name, owner-checked, never across a migration, and the
# previous revision is proven to serve with its own commit. After the halves,
# rollback_run announces production on the bus and hands the failure to
# deploy-canary.mjs notify (the fix request, the deploy ledger, the restore
# command a person may choose to run).
#
# Exit codes of deploy_post_ship_gate and deploy_canary_gate (deploy.sh exits with them):
#   0 verified + smoke passed (or smoke off)
#   1 not verified / smoke failed, auto-rollback OFF — production left as is
#   3 rolled back, and the previous release is re-verified as serving
#   4 rollback attempted and NOT confirmed — production state unknown, page a human
#
# Requires (from deploy.sh): ROOT, SHA, DO_BACKEND, DO_FRONTEND, BASE,
# OPENWOP_DEPLOY_{SERVICE,PROJECT,REGION,ACCOUNT,FIREBASE_PROJECT,HOSTING_TARGET},
# and a `release_bus` function (the real one, or a no-op). Optional: RUN_TARGET
# (the bus target for set-production) and RB_MIGRATION_STATE (the ADR 1169 F6
# migration-guard state file, for the restore command rb_notify prints).

RB_PREV_REVISION=""; RB_PREV_BACKEND_COMMIT=""
# ADR 1169 F6 (decision 2026-12-20): the serving revision's OPENWOP_PG_CONTRACT_GRANT,
# read in the SAME describe call as its commit stamp. RB_PREV_GRANT_STATE is
# set (the variable is on the revision), unset (the revision was read and has no
# such variable: 'all', every revision before the decision) or unread (the
# describe or its JSON failed: nobody knows where that boot stopped).
RB_PREV_CONTRACT_GRANT=""; RB_PREV_GRANT_STATE="unread"
RB_HOSTING_SITE=""; RB_PREV_HOSTING_VERSION=""; RB_PREV_FRONTEND_COMMIT=""
RB_RECORDED_BACKEND=0; RB_RECORDED_FRONTEND=0
# What THIS run shipped (set after each half ships). A rollback only touches a
# half that still serves exactly that: if a newer release has superseded ours,
# rolling "back" would overwrite someone else's deploy (CLAUDE.md: verify the
# newer release instead of overwriting it).
RB_OUR_REVISION=""; RB_OUR_HOSTING_VERSION=""
# How the backend half ended: rolled (confirmed), migration (refused: the schema
# moved), or empty. rollback_run reads it for the bus and the closing message.
RB_BACKEND_RESULT=""

rb_on() { [ "${OPENWOP_DEPLOY_AUTO_ROLLBACK:-0}" = "1" ]; }
# Each rollback line carries its UTC time, so the time from the canary verdict
# to traffic back on the previous revision reads from the deploy log alone.
rb_ts() { date -u +%Y-%m-%dT%H:%M:%SZ; }
rb_log() { echo "  rollback  $*  [$(rb_ts)]"; }

# The Hosting REST origin. Production is googleapis; the test harness points it
# at a loopback stub. Nothing else is accepted, because a bearer token goes there.
rb_hosting_api() {
  local api="${OPENWOP_HOSTING_API:-https://firebasehosting.googleapis.com}"
  case "$api" in
    https://firebasehosting.googleapis.com|http://127.0.0.1:*) printf '%s' "$api" ;;
    *) echo "deploy-rollback: refusing OPENWOP_HOSTING_API=$api (googleapis or loopback only)" >&2; return 1 ;;
  esac
}

rb_token() {
  gcloud auth print-access-token --account "$OPENWOP_DEPLOY_ACCOUNT" 2>/dev/null
}

# The Hosting site behind the target: OPENWOP_DEPLOY_HOSTING_SITE, else the one
# site `.firebaserc` maps the target to (frontend/react, then the repo root).
rb_hosting_site() {
  if [ -n "${OPENWOP_DEPLOY_HOSTING_SITE:-}" ]; then printf '%s' "$OPENWOP_DEPLOY_HOSTING_SITE"; return 0; fi
  local rc
  for rc in "$ROOT/frontend/react/.firebaserc" "$ROOT/.firebaserc"; do
    [ -f "$rc" ] || continue
    node -e '
      const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const s = (((j.targets || {})[process.argv[2]] || {}).hosting || {})[process.argv[3]];
      if (Array.isArray(s) && s.length === 1) process.stdout.write(s[0]);
    ' "$rc" "$OPENWOP_DEPLOY_FIREBASE_PROJECT" "$OPENWOP_DEPLOY_HOSTING_TARGET" 2>/dev/null && return 0
  done
  return 0
}

# The version name live on <site> now, or nothing.
rb_live_version() {
  local api tok
  api=$(rb_hosting_api) || return 0
  tok=$(rb_token); [ -n "$tok" ] || return 0
  curl -sS --connect-timeout 5 --max-time 20 -H "Authorization: Bearer $tok" \
    -H "X-Goog-User-Project: ${OPENWOP_DEPLOY_FIREBASE_PROJECT:-$OPENWOP_DEPLOY_PROJECT}" \
    "$api/v1beta1/sites/$1/channels/live" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s).release.version.name;if(/^sites\/[^/]+\/versions\/[^/]+$/.test(v))process.stdout.write(v)}catch{}})'
}

rb_field() { grep -oE "\"$2\"[[:space:]]*:[[:space:]]*\"[^\"]*\"" <<<"$1" | head -1 | sed 's/.*"\([^"]*\)"$/\1/'; }
rb_live_backend_commit() { rb_field "$(curl -sS --connect-timeout 5 --max-time 15 "$BASE/api/readiness?cb=$(date +%s%N)" 2>/dev/null)" commit; }
rb_live_frontend_commit() { rb_field "$(curl -fsS --connect-timeout 5 --max-time 15 "$BASE/build-info.json?cb=$(date +%s%N)" 2>/dev/null)" commit; }
# a and b name the same commit (either may be abbreviated)
rb_same_commit() { [ -n "$1" ] && [ -n "$2" ] && { [ "${1#"$2"}" != "$1" ] || [ "${2#"$1"}" != "$2" ]; }; }

# rb_revision_stamps <revision> — ONE `gcloud run revisions describe`, printed as
# "<commit>|<set|unset>|<grant>". Returns 1 when the describe fails or its JSON
# has no container env to read, so a caller can tell "no grant variable" (unset,
# which means 'all') from "could not read" (which must never mean 'all').
rb_revision_stamps() {
  local json
  json=$(gcloud run revisions describe "$1" --region "$OPENWOP_DEPLOY_REGION" \
    --project "$OPENWOP_DEPLOY_PROJECT" --account "$OPENWOP_DEPLOY_ACCOUNT" --format=json 2>/dev/null) || return 1
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let c;try{c=JSON.parse(s).spec.containers[0]}catch{process.exit(1)}if(!c||typeof c!=="object")process.exit(1);const env=Array.isArray(c.env)?c.env:(c.env==null?[]:null);if(!env)process.exit(1);const get=(n)=>env.find(x=>x&&x.name===n);const b=get("OPENWOP_BUILD_COMMIT"),g=get("OPENWOP_PG_CONTRACT_GRANT");const clean=(v)=>String(v??"").replace(/[|\n]/g,"");process.stdout.write(clean(b&&b.value)+"|"+(g?"set":"unset")+"|"+clean(g&&g.value))})' <<<"$json"
}

# rollback_prev_contract_grant — the serving revision's grant as the migration
# guard's --base-grant: its value, or empty when the revision has none ('all').
# Returns 1 when rollback_record could not read the revision: the deploy must
# refuse rather than guess (ADR 1169 F6, review of #7165).
rollback_prev_contract_grant() {
  case "$RB_PREV_GRANT_STATE" in
    set) printf '%s' "$RB_PREV_CONTRACT_GRANT" ;;
    unset) printf '' ;;
    *) return 1 ;;
  esac
}

# rollback_record backend|frontend — remember what serves NOW. Call immediately
# before that half ships. Returns 1 only when auto-rollback is ON and the target
# cannot be named (the caller must refuse to ship).
rollback_record() {
  case "$1" in
    backend)
      RB_RECORDED_BACKEND=1
      RB_PREV_REVISION=$(gcloud run services describe "$OPENWOP_DEPLOY_SERVICE" --region "$OPENWOP_DEPLOY_REGION" \
        --project "$OPENWOP_DEPLOY_PROJECT" --account "$OPENWOP_DEPLOY_ACCOUNT" --format=json 2>/dev/null \
        | node "$ROOT/scripts/lib/deploy-timing.mjs" previous-serving "" 2>/dev/null || true)
      RB_PREV_BACKEND_COMMIT=""; RB_PREV_CONTRACT_GRANT=""; RB_PREV_GRANT_STATE="unread"
      if [ -n "$RB_PREV_REVISION" ]; then
        # ONE describe for the commit stamp AND the contract grant: two reads could
        # disagree (one transient failure between them would read the grant as
        # unset, i.e. 'all', and make a deferred contract look applied).
        local stamps
        if stamps=$(rb_revision_stamps "$RB_PREV_REVISION"); then
          RB_PREV_BACKEND_COMMIT="${stamps%%|*}"; stamps="${stamps#*|}"
          RB_PREV_GRANT_STATE="${stamps%%|*}"; RB_PREV_CONTRACT_GRANT="${stamps#*|}"
        fi
        rb_log "record   backend  $RB_PREV_REVISION (commit ${RB_PREV_BACKEND_COMMIT:-unstamped}; contract grant ${RB_PREV_GRANT_STATE}${RB_PREV_CONTRACT_GRANT:+ $RB_PREV_CONTRACT_GRANT})"
      else
        rb_log "record   backend  NONE — traffic is not exactly one untagged revision at 100%, or the service is unreadable"
        if rb_on; then
          echo "deploy: OPENWOP_DEPLOY_AUTO_ROLLBACK=1 but the backend has no single rollback target — refusing to ship." >&2
          echo "        Pin traffic to one revision by name (and remove tags) first, or deploy with auto-rollback off." >&2
          return 1
        fi
      fi ;;
    frontend)
      RB_RECORDED_FRONTEND=1
      RB_HOSTING_SITE=$(rb_hosting_site)
      [ -n "$RB_HOSTING_SITE" ] && RB_PREV_HOSTING_VERSION=$(rb_live_version "$RB_HOSTING_SITE")
      RB_PREV_FRONTEND_COMMIT=$(rb_live_frontend_commit)
      if [ -n "$RB_PREV_HOSTING_VERSION" ]; then
        rb_log "record   frontend ${RB_PREV_HOSTING_VERSION##*/} on $RB_HOSTING_SITE (commit ${RB_PREV_FRONTEND_COMMIT:-unstamped})"
      else
        rb_log "record   frontend NONE — could not read the live Hosting version (site: ${RB_HOSTING_SITE:-unresolved; set OPENWOP_DEPLOY_HOSTING_SITE})"
        if rb_on; then
          echo "deploy: OPENWOP_DEPLOY_AUTO_ROLLBACK=1 but the live Hosting version could not be read — refusing to ship." >&2
          return 1
        fi
      fi ;;
  esac
  return 0
}

# rollback_mark_shipped backend <revision> | frontend — what this run put live.
rollback_mark_shipped() {
  case "$1" in
    backend)  RB_OUR_REVISION="$2" ;;
    frontend) [ -n "$RB_HOSTING_SITE" ] && RB_OUR_HOSTING_VERSION=$(rb_live_version "$RB_HOSTING_SITE") ;;
  esac
  return 0
}

# Can the post-ship gate do its job? Asked BEFORE anything ships. Returns 1 only
# when auto-rollback is ON and the smoke cannot run (a deploy we could not judge
# must not be one we promised to undo).
rollback_preflight() {
  local mode="${OPENWOP_DEPLOY_SMOKE:-auto}"
  case "$mode" in auto|required|off) ;; *) echo "deploy: OPENWOP_DEPLOY_SMOKE must be auto|required|off (got '$mode')" >&2; return 1 ;; esac
  if [ "$mode" = off ]; then
    if rb_on; then echo "deploy: OPENWOP_DEPLOY_AUTO_ROLLBACK=1 with OPENWOP_DEPLOY_SMOKE=off — the rollback would fire on verify only." >&2; fi
    return 0
  fi
  if ! node "$ROOT/scripts/lib/deploy-smoke.mjs" --check >/dev/null 2>&1; then
    if rb_on || [ "$mode" = required ]; then
      node "$ROOT/scripts/lib/deploy-smoke.mjs" --check >&2 || true
      echo "deploy: the post-deploy smoke cannot run here (OPENWOP_DEPLOY_SMOKE=$mode, auto-rollback=${OPENWOP_DEPLOY_AUTO_ROLLBACK:-0}) — refusing to ship." >&2
      return 1
    fi
  fi
  return 0
}

rb_smoke() {
  [ "${OPENWOP_DEPLOY_SMOKE:-auto}" = off ] && { echo "  smoke     SKIPPED  (OPENWOP_DEPLOY_SMOKE=off)"; return 0; }
  BASE="$BASE" node "$ROOT/scripts/lib/deploy-smoke.mjs" "$@"
  local rc=$?
  if [ "$rc" -eq 2 ] && [ "${OPENWOP_DEPLOY_SMOKE:-auto}" = auto ] && ! rb_on; then
    echo "  smoke     SKIPPED  — could not run (above); NOT a pass. Set OPENWOP_DEPLOY_SMOKE=required to make this fatal."
    return 0
  fi
  return "$rc"
}

# Poll <fn> until it names <commit>, up to <budget> seconds.
rb_wait_commit() { # rb_wait_commit <reader-fn> <commit> <budget-s>
  local waited=0 got
  while :; do
    got=$($1)
    rb_same_commit "$got" "$2" && return 0
    [ "$waited" -ge "$3" ] && { RB_LAST_SEEN="$got"; return 1; }
    sleep "${OPENWOP_ROLLBACK_POLL_S:-5}"; waited=$((waited + ${OPENWOP_ROLLBACK_POLL_S:-5}))
  done
}

rollback_frontend() {
  if [ -z "$RB_PREV_HOSTING_VERSION" ]; then rb_log "frontend FAILED  — no recorded version to return to"; return 1; fi
  local api tok out now
  now=$(rb_live_version "$RB_HOSTING_SITE")
  if [ -z "$RB_OUR_HOSTING_VERSION" ] || [ "$now" != "$RB_OUR_HOSTING_VERSION" ]; then
    rb_log "frontend REFUSED — live is '${now:-unreadable}', not the version this run released ('${RB_OUR_HOSTING_VERSION:-unknown}'); not overwriting it"
    return 1
  fi
  api=$(rb_hosting_api) || return 1
  tok=$(rb_token); [ -n "$tok" ] || { rb_log "frontend FAILED  — no access token for $OPENWOP_DEPLOY_ACCOUNT"; return 1; }
  rb_log "frontend release ${RB_PREV_HOSTING_VERSION##*/} → $RB_HOSTING_SITE:live"
  echo "            POST $api/v1beta1/sites/$RB_HOSTING_SITE/channels/live/releases?versionName=$RB_PREV_HOSTING_VERSION"
  out=$(curl -sS --connect-timeout 5 --max-time 30 -X POST -H "Authorization: Bearer $tok" \
        -H "X-Goog-User-Project: ${OPENWOP_DEPLOY_FIREBASE_PROJECT:-$OPENWOP_DEPLOY_PROJECT}" \
        -H 'Content-Type: application/json' -d '{"message":"openwop deploy.sh auto-rollback"}' \
        -w '\n%{http_code}' "$api/v1beta1/sites/$RB_HOSTING_SITE/channels/live/releases?versionName=$RB_PREV_HOSTING_VERSION" 2>&1)
  if [ "${out##*$'\n'}" != 200 ]; then rb_log "frontend FAILED  — release create answered ${out##*$'\n'}: $(printf '%s' "${out%$'\n'*}" | head -c 300)"; return 1; fi
  now=$(rb_live_version "$RB_HOSTING_SITE")
  if [ "$now" != "$RB_PREV_HOSTING_VERSION" ]; then rb_log "frontend FAILED  — live channel now serves '${now:-unreadable}', not ${RB_PREV_HOSTING_VERSION##*/}"; return 1; fi
  if [ -n "$RB_PREV_FRONTEND_COMMIT" ] && [ "$RB_PREV_FRONTEND_COMMIT" != unknown ]; then
    if ! rb_wait_commit rb_live_frontend_commit "$RB_PREV_FRONTEND_COMMIT" "${OPENWOP_ROLLBACK_CONVERGE_S:-60}"; then
      rb_log "frontend FAILED  — /build-info.json still reads '${RB_LAST_SEEN:-unreadable}', expected ${RB_PREV_FRONTEND_COMMIT:0:12}"; return 1
    fi
  fi
  rb_log "frontend OK       ${RB_PREV_HOSTING_VERSION##*/} live again (commit ${RB_PREV_FRONTEND_COMMIT:0:12})"
  return 0
}

# The revisions holding traffic, as name=percent,… — read from the entries WITH a
# percent (status.traffic[0] is not the serving revision).
rb_serving() {
  gcloud run services describe "$OPENWOP_DEPLOY_SERVICE" --region "$OPENWOP_DEPLOY_REGION" \
    --project "$OPENWOP_DEPLOY_PROJECT" --account "$OPENWOP_DEPLOY_ACCOUNT" --format=json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const t=(JSON.parse(s).status.traffic||[]).filter(x=>Number(x.percent)>0);process.stdout.write(t.map(x=>x.revisionName+"="+x.percent).join(","))}catch{}})'
}

# The files that hold this repo's forward-only migrations. A comma list, relative
# to ROOT; the default is openwop-app's (Postgres + SQLite schema, app migrations).
RB_DEFAULT_MIGRATION_PATHS="backend/typescript/src/storage/postgres/schema.ts,backend/typescript/src/storage/sqlite/schema.ts,backend/typescript/src/host/appMigrations.ts"

# rb_migrations_unchanged <prev-commit> <new-commit> — 0 when no migration file
# differs between the two commits, 1 otherwise (or when that cannot be shown).
#
# WHY. Migrations run forward only, at boot. Once the new revision has booted,
# the database is at ITS schema, and the previous revision would serve against a
# schema it was never built for: the runner skips a version it does not know
# (`for v = current+1 … latest`), so nothing refuses it. Shifting traffic back is
# then not a rollback but a new, untested pairing. So the backend half is rolled
# back only when the two commits share every migration file; otherwise a human
# decides. The frontend half is unaffected (an old SPA on a new backend is the
# safe skew).
rb_migrations_unchanged() {
  local prev="$1" new="$2" paths p list=() found=0
  [ -n "$prev" ] && [ "$prev" != unknown ] || { RB_MIGRATION_WHY="the previous revision's commit is unstamped"; return 1; }
  git -C "$ROOT" cat-file -e "$prev^{commit}" 2>/dev/null || { RB_MIGRATION_WHY="commit ${prev:0:12} is not in this checkout"; return 1; }
  git -C "$ROOT" cat-file -e "$new^{commit}" 2>/dev/null || { RB_MIGRATION_WHY="commit ${new:0:12} is not in this checkout"; return 1; }
  paths="${OPENWOP_ROLLBACK_MIGRATION_PATHS:-$RB_DEFAULT_MIGRATION_PATHS}"
  IFS=',' read -r -a list <<<"$paths"
  for p in "${list[@]}"; do
    [ -n "$p" ] || continue
    if git -C "$ROOT" cat-file -e "$new:$p" 2>/dev/null || git -C "$ROOT" cat-file -e "$prev:$p" 2>/dev/null; then found=1; fi
  done
  [ "$found" -eq 1 ] || { RB_MIGRATION_WHY="none of the migration paths exist ($paths); set OPENWOP_ROLLBACK_MIGRATION_PATHS"; return 1; }
  if ! git -C "$ROOT" diff --quiet "$prev" "$new" -- "${list[@]}" 2>/dev/null; then
    RB_MIGRATION_WHY="migrations changed between ${prev:0:12} and ${new:0:12}: $(git -C "$ROOT" diff --name-only "$prev" "$new" -- "${list[@]}" 2>/dev/null | tr '\n' ' ')"
    return 1
  fi
  return 0
}

rollback_backend() {
  if [ -z "$RB_PREV_REVISION" ]; then rb_log "backend  FAILED  — no recorded revision to return to"; return 1; fi
  RB_MIGRATION_WHY=""
  if ! rb_migrations_unchanged "$RB_PREV_BACKEND_COMMIT" "$SHA"; then
    rb_log "backend  REFUSED — $RB_MIGRATION_WHY. The new revision has already migrated the database forward; returning $RB_PREV_REVISION to it is untested. Left on this run's revision for a human."
    RB_BACKEND_RESULT=migration
    return 1
  fi
  local serving
  serving=$(rb_serving)
  if [ -z "$RB_OUR_REVISION" ] || [ "$serving" != "$RB_OUR_REVISION=100" ]; then
    rb_log "backend  REFUSED — the service routes '${serving:-unreadable}', not this run's ${RB_OUR_REVISION:-<none>}=100; not overwriting it"
    return 1
  fi
  rb_log "backend  traffic → $RB_PREV_REVISION=100 (by name)"
  if ! gcloud run services update-traffic "$OPENWOP_DEPLOY_SERVICE" --to-revisions "$RB_PREV_REVISION=100" \
      --region "$OPENWOP_DEPLOY_REGION" --project "$OPENWOP_DEPLOY_PROJECT" --account "$OPENWOP_DEPLOY_ACCOUNT" --quiet; then
    rb_log "backend  FAILED  — update-traffic returned non-zero"; return 1
  fi
  serving=$(rb_serving)
  if [ "$serving" != "$RB_PREV_REVISION=100" ]; then rb_log "backend  FAILED  — service now routes '${serving:-unreadable}'"; return 1; fi
  # The revision itself, not only the route (ADR 1169 F5): it is Ready and still
  # carries the commit recorded for it. A revision that lost Ready, or one that
  # was redeployed under the same name, is not the release we recorded.
  local rev ready stamp
  rev=$(gcloud run revisions describe "$RB_PREV_REVISION" --region "$OPENWOP_DEPLOY_REGION" \
    --project "$OPENWOP_DEPLOY_PROJECT" --account "$OPENWOP_DEPLOY_ACCOUNT" --format=json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const r=JSON.parse(s);const e=(r.spec.containers[0].env||[]).find(x=>x.name==="OPENWOP_BUILD_COMMIT");const c=((r.status||{}).conditions||[]).find(x=>x.type==="Ready");process.stdout.write(((e&&e.value)||"-")+" "+(c?c.status:"?"))}catch{}})')
  stamp="${rev%% *}"; ready="${rev##* }"
  if [ "$ready" != True ]; then rb_log "backend  FAILED  — $RB_PREV_REVISION routes 100% but is not Ready (Ready=${ready:-unreadable})"; return 1; fi
  if [ -n "$RB_PREV_BACKEND_COMMIT" ] && ! rb_same_commit "$stamp" "$RB_PREV_BACKEND_COMMIT"; then
    rb_log "backend  FAILED  — $RB_PREV_REVISION now carries commit '${stamp}', not the recorded ${RB_PREV_BACKEND_COMMIT:0:12}"; return 1
  fi
  if [ -n "$RB_PREV_BACKEND_COMMIT" ]; then
    if ! rb_wait_commit rb_live_backend_commit "$RB_PREV_BACKEND_COMMIT" "${OPENWOP_ROLLBACK_CONVERGE_S:-60}"; then
      rb_log "backend  FAILED  — /api/readiness still reads '${RB_LAST_SEEN:-unreadable}', expected ${RB_PREV_BACKEND_COMMIT:0:12}"; return 1
    fi
  fi
  rb_log "backend  OK       $RB_PREV_REVISION serving 100%, Ready (commit ${RB_PREV_BACKEND_COMMIT:0:12})"
  RB_BACKEND_RESULT=rolled
  return 0
}

# rollback_run <reason> — undo what this run shipped, re-verify, publish. Prints
# and returns 3 (rolled back + confirmed) or 4 (not confirmed).
rollback_run() {
  local reason="$1" ok=1 halves=""
  echo
  echo "▶ AUTO-ROLLBACK ($reason)  [$(rb_ts)]"
  if [ "$DO_FRONTEND" -eq 1 ] && [ "$RB_RECORDED_FRONTEND" -eq 1 ]; then
    halves="frontend"; rollback_frontend || ok=0
  fi
  if [ "$DO_BACKEND" -eq 1 ] && [ "$RB_RECORDED_BACKEND" -eq 1 ]; then
    halves="${halves:+$halves,}backend"; rollback_backend || ok=0
  fi
  [ -n "$halves" ] || { rb_log "nothing was recorded, so nothing can be undone"; ok=0; }
  # The previous release must not merely be routed — it must RENDER again. A
  # bounded re-smoke absorbs the backend's SPA-shell TTL (it may still reference
  # the bundle the rollback just removed for up to ~60 s).
  if [ "$ok" -eq 1 ] && [ "${OPENWOP_DEPLOY_SMOKE:-auto}" != off ]; then
    echo "  re-smoke  the previous release"
    rb_smoke --attempts "${OPENWOP_ROLLBACK_SMOKE_ATTEMPTS:-6}" --retry-wait-s "${OPENWOP_ROLLBACK_SMOKE_WAIT_S:-15}" || { rb_log "re-smoke FAILED — the previous release does not render either"; ok=0; }
  fi
  local result; result=$([ "$ok" -eq 1 ] && echo ROLLED_BACK || echo ROLLBACK_UNCONFIRMED)
  release_bus publish "$(printf '{"kind":"deploy","phase":"rollback","commit":"%s","reason":"%s","halves":"%s","result":"%s","toRevision":"%s","toBackendCommit":"%s","toHostingVersion":"%s","toFrontendCommit":"%s","targets":"%s"}' \
    "$SHA" "$reason" "$halves" "$result" "$RB_PREV_REVISION" "$RB_PREV_BACKEND_COMMIT" "$RB_PREV_HOSTING_VERSION" "$RB_PREV_FRONTEND_COMMIT" "${BUS_TARGETS:-}")"
  # ADR 0991 — tell the other machines what serves, only when it is KNOWN: the
  # previous revision, proven above. An unconfirmed or refused backend announces
  # nothing (a person decides what serves).
  if [ "$RB_BACKEND_RESULT" = rolled ]; then
    release_bus set-production --commit "$RB_PREV_BACKEND_COMMIT" --revision "$RB_PREV_REVISION" ${RUN_TARGET:+--target "$RUN_TARGET"}
  fi
  rb_notify "$reason" "$([ "$ok" -eq 1 ] && echo rolled-back || { [ "$RB_BACKEND_RESULT" = migration ] && echo kept-migration || echo unconfirmed; })"
  if [ "$RB_BACKEND_RESULT" = migration ]; then
    echo "deploy: THE BACKEND WAS NOT ROLLED BACK — $SHA failed ($reason), but this release changed the database migrations." >&2
    echo "        Migrations run forward only, so ${RB_OUR_REVISION:-the new revision} keeps serving; the previous revision would meet a schema it was never built for." >&2
    echo "        A person decides: fix forward, or restore the backup (printed above, never run). Restoring loses every write since it was taken." >&2
  fi
  if [ "$ok" -eq 1 ]; then
    echo "deploy: ROLLED BACK — $SHA failed ($reason); the previous release is serving and re-verified.  [$(rb_ts)]" >&2
    return 3
  fi
  echo "deploy: ROLLBACK NOT CONFIRMED — $SHA failed ($reason) and the rollback did not verify. Production state is UNKNOWN; a human must look now." >&2
  return 4
}

# rb_notify <reason> <outcome> — the deploy's failure, told once: a fix request on
# the bus naming the PRs in this release, an UNHEALTHY deploy-ledger record (the
# migration guard's 7-day contract clock reads it), and the backup restore command
# when migrations ran (printed, never run). deploy-canary.mjs owns all three
# (ADR 1169 F5). Guarded: a repo that vendors only this library skips it.
rb_notify() {
  [ -f "$ROOT/scripts/deploy-canary.mjs" ] || return 0
  node "$ROOT/scripts/deploy-canary.mjs" notify --sha "$SHA" --prev-commit "${RB_PREV_BACKEND_COMMIT:-}" \
    --revision "${RB_OUR_REVISION:-}" --reason "$1" --outcome "$2" \
    ${RB_MIGRATION_STATE:+--migration-state "$RB_MIGRATION_STATE"} || true
}

# deploy_post_ship_gate <verify-args…> — verify → smoke → (rollback).
deploy_post_ship_gate() {
  local reason=""
  if ! bash "$ROOT/scripts/verify-deploy.sh" "$@"; then
    reason="verify failed"
  else
    echo
    echo "▶ smoke (headless Chromium: ${OPENWOP_SMOKE_ROUTES:-/})"
    rb_smoke || reason="smoke failed"
  fi
  [ -z "$reason" ] && return 0
  if rb_on; then
    rollback_run "$reason"; return $?
  fi
  rb_notify "$reason" left-live
  echo "deploy: DEPLOYED BUT NOT VERIFIED ($reason) — see above. Auto-rollback is off (OPENWOP_DEPLOY_AUTO_ROLLBACK=1 to enable)." >&2
  return 1
}

# deploy_canary_gate <deploy-canary watch args…> — the ADR 1169 F5 canary, AFTER
# deploy_post_ship_gate passed. deploy-canary.mjs watch is a JUDGE: it reads the
# metrics and answers 0 (healthy) or 5 (breach, reason in the verdict file); it
# shifts nothing. A breach, or a canary that could not judge, goes to the same
# rollback_run as a failed verify, so a 15-minute canary obeys every rule above,
# never-across-a-migration included.
deploy_canary_gate() {
  local verdict rc reason
  verdict=$(mktemp "${TMPDIR:-/tmp}/owp-canary-verdict.XXXXXX")
  node "$ROOT/scripts/deploy-canary.mjs" watch "$@" --verdict-file "$verdict"
  rc=$?
  reason=$(cat "$verdict" 2>/dev/null); rm -f "$verdict"
  case "$rc" in
    0) return 0 ;;
    5) reason="${reason:-canary breach}" ;;
    *) reason="canary could not judge (deploy-canary.mjs exit $rc)${reason:+: $reason}" ;;
  esac
  if rb_on; then
    rollback_run "$reason"; return $?
  fi
  rb_notify "$reason" left-live
  echo "deploy: CANARY BREACH ($reason) — the release is LEFT LIVE. Auto-rollback is off (OPENWOP_DEPLOY_AUTO_ROLLBACK=1 to enable)." >&2
  return 1
}
