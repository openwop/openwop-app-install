#!/usr/bin/env bash
# ADR 1372 — the RFC 0256 certification side service: a SEPARATE Cloud Run
# service running prod's exact image digest, with its own throwaway Postgres,
# its own secrets and service account, scaled to zero, torn down after the cut.
#
#   scripts/cert-side.sh up       create everything and deploy prod's digest
#   scripts/cert-side.sh cut      drive the bound people, dry-cut, and (only if
#                                 clean) cut with the real key on a fresh database
#   scripts/cert-side.sh down     delete everything `up` made; disable the accounts
#   scripts/cert-side.sh status   list what exists
#   scripts/cert-side.sh preflight  read-only checks `up` and `cut` also run first
#   scripts/cert-side.sh switch-db  step C alone: a NEW database, the DSN repointed and
#                                 pinned on a fresh revision (no DROP, ever)
#
# Safety rails:
#   - every resource name it creates or deletes begins with `openwop-cert-` or
#     `openwop-app-cert-`; `down` refuses any other name (`guard_name`);
#   - it never writes to `openwop-app-backend`, its database or its secrets; it
#     only READS prod's image digest, version and public bundle keys;
#   - credentials (passwords, tokens, cookies, keys) live only in a mode-0700
#     scratch dir removed on exit, and are never printed;
#   - nothing is uploaded or published, and nothing is posted on the release bus
#     (the user's instruction for this cut; the service's own target,
#     run:<project>/<region>/openwop-app-cert-side, cannot queue against prod).
#
# Needs: gcloud (the deploy account from scripts/deploy.env), node, curl,
# openssl, cloudflared, and backend/typescript/node_modules (the suite CLI).
set -euo pipefail
umask 077   # every file this writes (env, logs, bundles) is 0600, every dir 0700

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENV_FILE="${OPENWOP_DEPLOY_ENV:-$ROOT/scripts/deploy.env}"
[ -f "$ENV_FILE" ] || { echo "cert-side: no $ENV_FILE" >&2; exit 2; }
set -a; . "$ENV_FILE"; set +a
: "${OPENWOP_DEPLOY_PROJECT:?}" "${OPENWOP_DEPLOY_ACCOUNT:?}"
PROJECT="$OPENWOP_DEPLOY_PROJECT"
REGION="${OPENWOP_DEPLOY_REGION:-us-central1}"
PROD_SERVICE="${OPENWOP_DEPLOY_SERVICE:-openwop-app-backend}"
SERVICE=openwop-app-cert-side
SQL=openwop-app-cert-pg
SA_NAME=openwop-cert-side
SA="$SA_NAME@$PROJECT.iam.gserviceaccount.com"
SECRETS=(openwop-cert-session-secret openwop-cert-byok-key openwop-cert-storage-dsn openwop-cert-api-keys openwop-cert-sql-role-key)
ACCOUNT_EMAILS=(cert-approver@openwop-cert.invalid cert-second@openwop-cert.invalid)
# The tenant the operator key (keyA) is bound to: the ONE source for the api-key
# binding, the bound people's workspace, and the side's UI-plugin operator trust.
OPERATOR_TENANT=default
TENANT_B=cert-tenant-b
GC=(--project "$PROJECT" --account "$OPENWOP_DEPLOY_ACCOUNT")
# Outside the repo, so no log, env file or bundle can be staged by accident.
OUT_DIR="${OPENWOP_CERT_OUT_DIR:-$HOME/.openwop-cert/out}"

die() { echo "✗ cert-side: $*" >&2; exit 1; }
say() { echo "▶ cert-side: $*"; }
guard_name() { case "$1" in openwop-cert-*|openwop-app-cert-*) ;; *) die "refusing to touch '$1' (not an openwop-cert-* / openwop-app-cert-* name)";; esac; }

WORK=""
UP_IN_PROGRESS=0
cleanup() {
  local rc=$?
  [ -n "${TUNNEL_PID:-}" ] && kill "$TUNNEL_PID" 2>/dev/null
  # ADR 1372 §2: a failed `up` must not leave anything billing. Once `up` has begun
  # creating resources, any failure tears down everything it names (each name guarded).
  if [ "$UP_IN_PROGRESS" = 1 ]; then
    echo "✗ cert-side: up failed (rc=$rc) after creating resources; tearing down" >&2
    UP_IN_PROGRESS=0; cmd_down || echo "✗ cert-side: teardown after a failed up did not finish; run scripts/cert-side.sh down" >&2
  fi
  [ -n "$WORK" ] && rm -rf "$WORK"
  return 0
}
trap cleanup EXIT
mkwork() { WORK="$(mktemp -d "${TMPDIR:-/tmp}/cert-side.XXXXXX")"; chmod 700 "$WORK"; }
rnd() { openssl rand -hex "$1"; }
# macOS ships LibreSSL as `openssl`, whose genpkey has no ed25519, so node makes the key.
ed25519_pem() { node -e 'require("fs").writeFileSync(process.argv[1], require("crypto").generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })' "$1"; }

token() { gcloud auth print-access-token --account "$OPENWOP_DEPLOY_ACCOUNT"; }
# The deploy account's token goes to curl in a 0600 header FILE (`-H @file`), never on
# argv, where every process on the machine can read it.
auth_header_file() { # -> path of a fresh 0600 file holding the Authorization header (needs $WORK)
  [ -n "$WORK" ] || { echo "✗ cert-side: auth_header_file needs \$WORK" >&2; return 1; }
  local f="$WORK/auth.h"; ( umask 077; printf 'Authorization: Bearer %s\n' "$(token)" > "$f" ); printf '%s' "$f"
}
# Identity Toolkit admin API (Firebase Auth) for the two test accounts.
idt() { # METHOD PATH [JSON]
  [ -n "$WORK" ] || mkwork   # in THIS shell: a $(…) subshell's WORK would never be cleaned up
  curl -sS --max-time 30 -X "$1" "https://identitytoolkit.googleapis.com/v1/projects/$PROJECT/$2" \
    -H "@$(auth_header_file)" -H "X-Goog-User-Project: $PROJECT" -H 'content-type: application/json' \
    ${3:+-d "$3"}
}
account_local_id() { # email -> localId or empty
  idt POST 'accounts:lookup' "{\"email\":[\"$1\"]}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(((j.users||[])[0]||{}).localId||"")}catch{}})'
}
set_accounts_disabled() { # true|false  — returns 1 on any failure; never exits the shell
  local e id rc=0
  for e in "${ACCOUNT_EMAILS[@]}"; do
    id="$(account_local_id "$e" || true)"
    [ -n "$id" ] || { echo "  account $e: not present (or the lookup failed)"; continue; }
    if idt POST 'accounts:update' "{\"localId\":\"$id\",\"disableUser\":$1}" >/dev/null; then
      echo "  account $e: disabled=$1"
    else
      echo "✗ cert-side: could not set disabled=$1 on $e" >&2; rc=1
    fi
  done
  return $rc
}

prod_field() { # jq-ish path over the prod service json, via node
  node -e 'const s=JSON.parse(require("fs").readFileSync(0,"utf8"));const f=new Function("s","return ("+process.argv[1]+")");const v=f(s);process.stdout.write(v==null?"":String(v))' "$1" < "$WORK/prod.json"
}

# Prod's SERVING revision, as a service-shaped json ({spec:{template:{spec}}}), written
# to $1. Not `spec.template`: that is the newest revision, which can sit at 0% traffic
# with another digest (MEASURED 2026-12-25: 01477 at 0% while 01476 served 100%, same
# commit, different digest). The bundle's host.build must be what prod SERVES.
prod_serving_json() { # out-file
  local svc rev
  svc="$(gcloud run services describe "$PROD_SERVICE" --region "$REGION" "${GC[@]}" --format=json)" || die "could not read $PROD_SERVICE"
  rev="$(printf '%s' "$svc" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const t=(JSON.parse(s).status.traffic||[]).filter(x=>x.percent>0);if(t.length!==1||t[0].percent!==100){process.stderr.write("prod is not serving 100% from one revision: "+JSON.stringify(t)+"\n");process.exit(1)}process.stdout.write(t[0].revisionName)})')" || die "prod's traffic is split; wait until one revision serves 100%"
  gcloud run revisions describe "$rev" --region "$REGION" "${GC[@]}" --format=json \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const r=JSON.parse(s);process.stdout.write(JSON.stringify({revision:r.metadata.name,spec:{template:{spec:r.spec}}}))})' > "$1" \
    || die "could not read prod's serving revision $rev"
}

cmd_up() {
  mkwork
  say "reading prod's serving revision (read-only)"
  prod_serving_json "$WORK/prod.json"
  echo "  serving revision $(prod_field 's.revision')"
  local digest version keys
  digest="$(prod_field 's.spec.template.spec.containers[0].image')"
  [[ "$digest" == *@sha256:* ]] || die "prod's image is not pinned by digest ($digest)"
  keys="$(prod_field '(s.spec.template.spec.containers[0].env||[]).find(e=>e.name==="OPENWOP_BUNDLE_SIGNING_KEYS")?.value')"
  [ -n "$keys" ] || die "prod publishes no OPENWOP_BUNDLE_SIGNING_KEYS"
  local commit; commit="$(prod_field '(s.spec.template.spec.containers[0].env||[]).find(e=>e.name==="OPENWOP_BUILD_COMMIT")?.value')"
  echo "  image $digest"
  echo "  commit $commit"
  cmd_preflight   # before anything is created: a failure here costs nothing

  UP_IN_PROGRESS=1
  say "service account $SA"
  guard_name "$SA_NAME"
  gcloud iam service-accounts describe "$SA" "${GC[@]}" >/dev/null 2>&1 \
    || gcloud iam service-accounts create "$SA_NAME" --display-name 'ADR 1372 cert side service' "${GC[@]}" >/dev/null
  wait_sa_visible
  # Conditioned to the cert instance only: the SA can never open a connector to prod's.
  iam_retry "the cloudsql.client binding for $SA" -- \
    gcloud projects add-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/cloudsql.client \
    --condition="expression=resource.name == 'projects/$PROJECT/instances/$SQL',title=cert-side-only" \
    --account "$OPENWOP_DEPLOY_ACCOUNT"

  say "Cloud SQL $SQL (db-f1-micro, POSTGRES_15; this takes several minutes)"
  guard_name "$SQL"
  if ! gcloud sql instances describe "$SQL" "${GC[@]}" >/dev/null 2>&1; then
    # Public IP with NO authorized networks: only the IAM-checked Cloud SQL
    # connector (the service's --add-cloudsql-instances) can reach it.
    gcloud sql instances create "$SQL" --database-version POSTGRES_15 --tier db-f1-micro --region "$REGION" \
      --storage-type HDD --storage-size 10 --no-backup --availability-type zonal "${GC[@]}" >/dev/null
  fi
  local dbpass; dbpass="$(rnd 24)"
  # Through the Admin API with the body in a 0600 file: the password never reaches argv.
  printf '{"name":"postgres","password":"%s"}' "$dbpass" > "$WORK/pg-user.json"
  curl -fsS --max-time 60 -X PUT "https://sqladmin.googleapis.com/v1/projects/$PROJECT/instances/$SQL/users?name=postgres" \
    -H "@$(auth_header_file)" -H 'content-type: application/json' --data-binary "@$WORK/pg-user.json" >/dev/null \
    || die "could not set the cert database password"
  rm -f "$WORK/pg-user.json"
  local dbname; dbname="$(new_database)"
  local conn; conn="$PROJECT:$REGION:$SQL"

  say "secrets (new, openwop-cert-*)"
  local keyA keyB
  keyA="certop-$(rnd 24)"; keyB="certb-$(rnd 24)"
  put_secret openwop-cert-session-secret "$(rnd 32)"
  put_secret openwop-cert-byok-key "$(rnd 32)"
  put_secret openwop-cert-storage-dsn "postgres://postgres:$dbpass@/$dbname?host=/cloudsql/$conn"
  put_secret openwop-cert-api-keys "$keyA:$OPERATOR_TENANT,$keyB:$TENANT_B"
  put_secret openwop-cert-sql-role-key "$(rnd 32)"

  say "deploy $SERVICE at prod's digest (no build, min 0, max 1, no tags)"
  guard_name "$SERVICE"
  node "$ROOT/scripts/lib/cert-side-env.mjs" --prod "$WORK/prod.json" --service "$SERVICE" --operator-tenant "$OPERATOR_TENANT" > "$WORK/env.yaml"
  gcloud run deploy "$SERVICE" --image "$digest" --region "$REGION" "${GC[@]}" --quiet \
    --service-account "$SA" --min-instances 0 --max-instances 1 --cpu 1 --memory 1Gi --no-cpu-throttling \
    --allow-unauthenticated --add-cloudsql-instances "$conn" --env-vars-file "$WORK/env.yaml" \
    --set-secrets "OPENWOP_SESSION_SECRET=openwop-cert-session-secret:latest,OPENWOP_BYOK_ENCRYPTION_KEY=openwop-cert-byok-key:latest,OPENWOP_STORAGE_DSN=openwop-cert-storage-dsn:latest,OPENWOP_SQL_PG_DSN=openwop-cert-storage-dsn:latest,OPENWOP_VECTOR_PG_DSN=openwop-cert-storage-dsn:latest,OPENWOP_API_KEYS=openwop-cert-api-keys:latest,OPENWOP_SQL_PG_ROLE_PASSWORD_KEY=openwop-cert-sql-role-key:latest" \
    >/dev/null
  local url; url="$(gcloud run services describe "$SERVICE" --region "$REGION" "${GC[@]}" --format='value(status.url)')"
  # The URL is only known after the first deploy; the public base URLs follow it.
  gcloud run services update "$SERVICE" --region "$REGION" "${GC[@]}" --quiet \
    --update-env-vars "OPENWOP_PUBLIC_BASE_URL=$url,OPENWOP_A2A_PUBLIC_BASE_URL=$url,OPENWOP_STREAM_BASE_URL=$url,OPENWOP_MCP_PUBLIC_URL=$url/host/openwop-app/mcp,OPENWOP_CORS_ORIGINS=$url" >/dev/null
  wait_ready "$url"
  say "test accounts: enabled for this cut"
  set_accounts_disabled false || die "could not enable the test accounts"
  echo "  url $url"
  [ "${NO_MANAGED_TIER:-0}" = 1 ] && echo "  NOTE: the side copy has no managed (\"Try it free\") tier; its provider keys are prod secrets, never carried (ADR 1372)"
  UP_IN_PROGRESS=0
  echo "up: done. Next: scripts/cert-side.sh cut; always finish with scripts/cert-side.sh down."
}

# Step C's database switch: a NEW database, the DSN secret repointed to a new version, a
# fresh revision pinned to that version, and proof the serving revision carries it. Any
# failure stops the run; nothing is dropped. `cut` calls it; `switch-db` runs it alone.
switch_database() {
  local db ver
  db="$(new_database)"
  ver="$(repoint_dsn "$db")"
  echo "  database $db; DSN secret version $ver"
  local pin="openwop-cert-storage-dsn:$ver"
  gcloud run services update "$SERVICE" --region "$REGION" "${GC[@]}" --quiet \
    --update-secrets "OPENWOP_STORAGE_DSN=$pin,OPENWOP_SQL_PG_DSN=$pin,OPENWOP_VECTOR_PG_DSN=$pin" \
    --update-env-vars "OPENWOP_CERT_CUT_NONCE=$(date +%s)" >/dev/null \
    || die "could not mint the fresh revision on DSN version $ver; stopping"
  # The serving revision must carry the pinned version on every DSN binding.
  local served; served="$(gcloud run services describe "$SERVICE" --region "$REGION" "${GC[@]}" --format=json \
    | node "$ROOT/scripts/lib/cert-side-db.mjs" --serving-dsn-version)" \
    || die "could not read which DSN version the serving revision uses"
  [ "$served" = "$ver" ] || die "the serving revision uses DSN version '$served', not $ver; refusing to run the real cut on the old database"
}

put_secret() { # name value  (value never printed)
  guard_name "$1"
  if ! gcloud secrets describe "$1" "${GC[@]}" >/dev/null 2>&1; then
    gcloud secrets create "$1" --replication-policy automatic "${GC[@]}" >/dev/null
  fi
  printf '%s' "$2" | gcloud secrets versions add "$1" --data-file=- "${GC[@]}" >/dev/null
  iam_retry "the secretAccessor binding on $1" -- \
    gcloud secrets add-iam-policy-binding "$1" --member "serviceAccount:$SA" --role roles/secretmanager.secretAccessor "${GC[@]}"
}

# A service account is not visible to IAM's policy API for a few seconds after it is
# created. Attempt 6 (2026-12-28) died on exactly that: the cloudsql.client binding
# right after the create answered "Service account … does not exist". Both waits are
# bounded (OPENWOP_CERT_IAM_RETRY_S, default 60 s) and fail loudly when the bound is spent.
IAM_RETRY_S="${OPENWOP_CERT_IAM_RETRY_S:-60}"
wait_sa_visible() {
  local waited=0 delay=1
  until gcloud iam service-accounts describe "$SA" "${GC[@]}" >/dev/null 2>&1; do
    [ "$waited" -lt "$IAM_RETRY_S" ] || die "the service account $SA is still not visible after ${waited}s"
    sleep "$delay"; waited=$((waited + delay)); delay=$(( delay * 2 > 8 ? 8 : delay * 2 ))
  done
}
# iam_retry <what> -- <command…>: run it; retry ONLY on IAM's "does not exist" (the
# propagation lag), with backoff, for at most IAM_RETRY_S; any other error stops at once.
iam_retry() {
  local what="$1"; shift; [ "${1:-}" = -- ] && shift
  local waited=0 delay=1 err
  while :; do
    if err="$( { "$@" >/dev/null; } 2>&1 )"; then return 0; fi
    if [[ "$err" != *'does not exist'* ]]; then
      printf '%s\n' "$err" >&2; die "$what failed (not an IAM propagation lag; not retried)"
    fi
    if [ "$waited" -ge "$IAM_RETRY_S" ]; then
      printf '%s\n' "$err" >&2; die "$what still failed after ${waited}s of IAM propagation retries"
    fi
    echo "  $what: IAM has not seen the service account yet; retrying in ${delay}s" >&2
    sleep "$delay"; waited=$((waited + delay)); delay=$(( delay * 2 > 8 ? 8 : delay * 2 ))
  done
}

# A NEW database per cut, never a DROP (user decision 2026-12-28, ADR 1372). Attempt 5's
# real cut died here: the old code deleted `openwop` with its error swallowed while the
# live side service still held connections ("being accessed by other users"), then the
# create hit "already exists". Old databases go with the instance at `down`.
new_database() { # → prints the new database's name
  local name; name="openwop_$(date -u +%Y%m%d%H%M%S)_$(rnd 3)"
  [[ "$name" =~ ^openwop_[0-9]{14}_[0-9a-f]{6}$ ]] || die "could not mint a database name"
  gcloud sql databases create "$name" --instance "$SQL" "${GC[@]}" >/dev/null \
    || die "could not create the database $name on $SQL; stopping before anything uses it"
  printf '%s' "$name"
}

# Repoint the side DSN secret at database $1: the current DSN with ONLY the database
# path swapped, written through a 0600 file (the password never reaches argv or a log).
# Prints the new secret version number.
repoint_dsn() { # dbname
  ( umask 077; secret_value openwop-cert-storage-dsn > "$WORK/dsn.old" ) || die "could not read the side DSN secret"
  # Inside its own umask 077 too, not only the script-wide one (line 29): the file gcloud
  # reads holds the password, so it stays 0600 even if that line is ever moved.
  ( umask 077; node "$ROOT/scripts/lib/cert-side-db.mjs" --swap-db "$1" < "$WORK/dsn.old" > "$WORK/dsn.new" ) \
    || { rm -f "$WORK/dsn.old" "$WORK/dsn.new"; die "the side DSN secret is not a postgres URL with a database path; refusing to repoint it"; }
  local ver; ver="$(gcloud secrets versions add openwop-cert-storage-dsn --data-file="$WORK/dsn.new" "${GC[@]}" --format='value(name)')" \
    || { rm -f "$WORK/dsn.old" "$WORK/dsn.new"; die "could not add a DSN secret version for $1; stopping"; }
  rm -f "$WORK/dsn.old" "$WORK/dsn.new"
  ver="${ver##*/}"
  [[ "$ver" =~ ^[0-9]+$ ]] || die "the DSN secret version came back as '$ver', not a number"
  printf '%s' "$ver"
}

# Ready = a 200, or the ONE 503 the side copy produces by design: ADR 1372 drops
# every prod secret, so the managed tier has no key. cert-side-readiness.mjs reads
# the body as an allow-list and refuses every other degradation.
wait_ready() { # url
  local i code verdict=""
  for i in $(seq 1 "${OPENWOP_CERT_READY_TRIES:-60}"); do
    : > "$WORK/ready.json"
    code="$(curl -s -o "$WORK/ready.json" -w '%{http_code}' --max-time 20 "$1/readiness" || true)"
    if verdict="$(node "$ROOT/scripts/lib/cert-side-readiness.mjs" "$code" "$WORK/ready.json")"; then
      echo "  $verdict ($(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1]));process.stdout.write("commit "+(j.build?.commit||"?"))}catch{}' "$WORK/ready.json"))"
      [ "$code" = 200 ] || NO_MANAGED_TIER=1
      return 0
    fi
    sleep 5
  done
  die "$1/readiness never became ready (last $code: $verdict)"
}

secret_value() { gcloud secrets versions access latest --secret "$1" "${GC[@]}"; }

# Read-only checks of every call `cut` makes that a stub cannot prove, run BEFORE `up`
# creates anything and again at the start of `cut` (ADR 1372 correction 2026-12-26).
# Two script defects each cost a real attempt; each would have failed here in seconds.
IDT_ORIGIN="${OPENWOP_CERT_IDT_ORIGIN:-https://identitytoolkit.googleapis.com}"
WEB_KEY_REFERER='https://app.openwop.dev/'
# The Identity Toolkit redirect is a TEST hook: the admin calls carry the deploy
# account's bearer token, so any value but Google's own origin must be loopback.
idt_origin_ok() { # origin
  [ "$1" = https://identitytoolkit.googleapis.com ] || [[ "$1" =~ ^http://(127\.0\.0\.1|localhost)(:[0-9]+)?$ ]]
}
cmd_preflight() {
  [ -n "$WORK" ] || mkwork
  say "preflight (read-only)"
  idt_origin_ok "$IDT_ORIGIN" || die "preflight: OPENWOP_CERT_IDT_ORIGIN must be Google's origin or loopback (http://127.0.0.1:<port> / http://localhost:<port>); refusing $IDT_ORIGIN, which would receive the deploy account's token"
  # A certification cut pins the webhook receiver's port (the tunnel), and the suite
  # refuses more than one worker then (MEASURED 2026-12-26, the third attempt).
  [ "${OPENWOP_CERT_MAX_WORKERS:-1}" = 1 ] || die "preflight: OPENWOP_CERT_MAX_WORKERS=${OPENWOP_CERT_MAX_WORKERS} — a certification cut with a pinned receiver port must run one worker"
  # 1. local tools the cut needs.
  cloudflared --version >/dev/null 2>&1 || die "preflight: cloudflared is not runnable (the webhook tunnel needs it)"
  ed25519_pem "$WORK/pf.pem" && node -e 'require("crypto").createPrivateKey(require("fs").readFileSync(process.argv[1]))' "$WORK/pf.pem" \
    || die "preflight: node cannot make an ed25519 key it can read (the dry cut's throwaway key)"
  rm -f "$WORK/pf.pem"
  [ -x "$ROOT/backend/typescript/node_modules/.bin/openwop-conformance" ] || die "preflight: no suite CLI (npm ci in backend/typescript)"
  echo "  tools: cloudflared, node ed25519, suite CLI"
  # 2. the browser sign-in, with the SPA's Referer, on an address that does not exist:
  #    a 400 credential error means the key accepted the call; a 403 means it did not.
  local key code msg; key="$(firebase_web_key)"; [ -n "$key" ] || die "preflight: no VITE_FIREBASE_API_KEY in frontend/react/.env.production"
  code="$(curl -sS -o "$WORK/pf-signin.json" -w '%{http_code}' --max-time 20 -X POST "$IDT_ORIGIN/v1/accounts:signInWithPassword?key=$key" \
    -H "Referer: $WEB_KEY_REFERER" -H 'content-type: application/json' \
    -d '{"email":"preflight-probe-nonexistent@openwop-cert.invalid","password":"not-a-password","returnSecureToken":true}' || true)"
  msg="$(node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).error?.message||""))}catch{}' "$WORK/pf-signin.json")"
  case "$code:$msg" in
    400:EMAIL_NOT_FOUND*|400:INVALID_LOGIN_CREDENTIALS*|400:INVALID_PASSWORD*) echo "  web-key sign-in: accepted with Referer $WEB_KEY_REFERER ($msg on a nonexistent address)";;
    *) die "preflight: the web-key sign-in answered $code ${msg:-?}; the browser key refuses this caller (expected 400 EMAIL_NOT_FOUND / INVALID_LOGIN_CREDENTIALS)";;
  esac
  # 3. the admin API the driver uses to create the accounts and set their passwords.
  code="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 20 -X POST "$IDT_ORIGIN/v1/projects/$PROJECT/accounts:lookup" \
    -H "@$(auth_header_file)" -H "X-Goog-User-Project: $PROJECT" -H 'content-type: application/json' \
    -d "{\"email\":[\"${ACCOUNT_EMAILS[0]}\"]}" || true)"
  [ "$code" = 200 ] || die "preflight: the Identity Toolkit admin lookup answered $code (the driver could not create the accounts)"
  echo "  identity toolkit admin: lookup 200"
  # 4. the real signing key, matched against PROD's discovery now, not after a dry cut.
  local kid="${OPENWOP_BUNDLE_SIGNING_KEY_ID:?set in deploy.env}" prod_url
  ( umask 077; secret_value "${OPENWOP_BUNDLE_SIGNING_KEY_SECRET:-openwop-app-bundle-signing-key}" > "$WORK/pf-signing.pem" ) || die "preflight: cannot read the bundle signing key secret"
  prod_url="$(gcloud run services describe "$PROD_SERVICE" --region "$REGION" "${GC[@]}" --format='value(status.url)')" || true
  [ -n "$prod_url" ] || { rm -f "$WORK/pf-signing.pem"; die "preflight: could not read prod's URL"; }
  curl -fsS --max-time 20 "${prod_url%/}/.well-known/openwop" > "$WORK/pf-prod-discovery.json" || { rm -f "$WORK/pf-signing.pem"; die "preflight: could not read prod's discovery"; }
  if ! node "$ROOT/scripts/lib/publish-evidence-helpers.mjs" key-matches "$kid" "$WORK/pf-signing.pem" < "$WORK/pf-prod-discovery.json"; then
    rm -f "$WORK/pf-signing.pem"; die "preflight: the signing key does not match prod's discovery (kid $kid)"
  fi
  rm -f "$WORK/pf-signing.pem"
  echo "  signing key: matches kid $kid on prod's discovery"
  echo "preflight: ok"
}

cmd_cut() {
  mkwork
  local url digest version
  url="$(gcloud run services describe "$SERVICE" --region "$REGION" "${GC[@]}" --format='value(status.url)')" || die "no $SERVICE (run up first)"
  digest="$(gcloud run services describe "$SERVICE" --region "$REGION" "${GC[@]}" --format='value(spec.template.spec.containers[0].image)')"
  prod_serving_json "$WORK/prod.json"
  local prod_digest; prod_digest="$(prod_field 's.spec.template.spec.containers[0].image')"
  [ "$digest" = "$prod_digest" ] || die "the side service runs $digest but prod now serves $prod_digest; run down and up again"
  local sha="${digest##*@sha256:}"
  # Prod's ACTUAL host name, read from the live service (default when unset), so the
  # gate can refuse a bundle that carries it.
  local prod_name; prod_name="$(prod_field '(s.spec.template.spec.containers[0].env||[]).find(x=>x.name==="OPENWOP_SERVICE_NAME")?.value || "openwop-workflow-engine"')"
  [ "$prod_name" != "$SERVICE" ] || die "prod's OPENWOP_SERVICE_NAME is $SERVICE; the side service would not be distinct"
  cmd_preflight
  secret_value openwop-cert-api-keys > "$WORK/binding"
  local keyA keyB
  keyA="$(cut -d, -f1 "$WORK/binding" | cut -d: -f1)"; keyB="$(cut -d, -f2 "$WORK/binding" | cut -d: -f1)"
  [ -n "$keyA" ] && [ -n "$keyB" ] || die "the api-key binding is malformed"
  [ "$(cut -d, -f1 "$WORK/binding" | cut -d: -f2-)" = "$OPERATOR_TENANT" ] || die "the operator key is not bound to $OPERATOR_TENANT"
  # RFC 0158: the suite must observe for at least the host's declared recovery bound,
  # or 0158.kill-during-execution is BLOCKED and the cut cannot be signed (attempt 4).
  curl -fsS --max-time 20 -H "Authorization: Bearer $keyA" -H 'OpenWOP-Version: 2' "$url/host/durability/bound" > "$WORK/bound.json" \
    || die "could not read the side service's declared recovery bound ($url/host/durability/bound)"
  DURABILITY_CEILING_MS="$(node "$ROOT/scripts/lib/cert-side-durability.mjs" < "$WORK/bound.json")" \
    || die "the side service declares no readable recovery bound; refusing to guess the observation ceiling"
  echo "  durability observation ceiling: ${DURABILITY_CEILING_MS} ms (the declared bound plus margin)"
  mkdir -p -m 700 "$OUT_DIR"
  local gate_rc dry real
  dry="$OUT_DIR/v2-side-openwop-app-cert-side-${sha:0:12}-DRYRUN.json"
  real="$OUT_DIR/v2-side-openwop-app-cert-side-${sha:0:12}.json"

  say "A. dry cut (throwaway key) on the current database"
  run_one "$url" "$keyA" "$keyB" "$sha" "$dry" dry
  gate_rc=0; node "$ROOT/scripts/lib/cert-side-analyze.mjs" "$dry" --expect-name "$SERVICE" --prod-name "$prod_name" || gate_rc=$?
  [ "$gate_rc" -eq 0 ] || { echo "NOT CLEAN: not signing (see above)"; return 3; }

  say "B. the real key: fetch and match against discovery signingKeys[] (side service AND prod)"
  local kid="${OPENWOP_BUNDLE_SIGNING_KEY_ID:?set in deploy.env}"
  ( umask 077; secret_value "${OPENWOP_BUNDLE_SIGNING_KEY_SECRET:-openwop-app-bundle-signing-key}" > "$WORK/signing.pem" )
  curl -fsS --max-time 20 "$url/.well-known/openwop" > "$WORK/side-discovery.json"
  node "$ROOT/scripts/lib/publish-evidence-helpers.mjs" key-matches "$kid" "$WORK/signing.pem" < "$WORK/side-discovery.json" || die "the key does not match the side service's discovery"
  # Always against prod too (the ruling: the same keys as prod's), at prod's own run.app URL.
  local prod_url; prod_url="$(gcloud run services describe "$PROD_SERVICE" --region "$REGION" "${GC[@]}" --format='value(status.url)')"
  [ -n "$prod_url" ] || die "could not read prod's URL"
  curl -fsS --max-time 20 "${prod_url%/}/.well-known/openwop" > "$WORK/prod-discovery.json" || die "could not read prod's discovery"
  node "$ROOT/scripts/lib/publish-evidence-helpers.mjs" key-matches "$kid" "$WORK/signing.pem" < "$WORK/prod-discovery.json" || die "the key does not match prod's discovery"
  echo "  key matches kid $kid on both discoveries"

  say "C. a NEW database, the DSN pinned to it, a fresh revision, then the real cut"
  switch_database
  wait_ready "$url"
  # …and the host itself must answer from an EMPTY database: the driver refuses unless
  # it creates the operator tenant's workspace root (a reused database already has one).
  CERT_EXPECT_FRESH_DB=1 run_one "$url" "$keyA" "$keyB" "$sha" "$real" real "$WORK/signing.pem" "$kid"
  rm -f "$WORK/signing.pem"
  if ! node "$ROOT/scripts/lib/cert-side-analyze.mjs" "$real" --expect-name "$SERVICE" --prod-name "$prod_name"; then
    rm -f "$real"; die "the real cut was NOT clean; its file was removed"
  fi
  shasum -a 256 "$real"
  echo "bundle=$real host.build=image-digest:sha256:$sha"
}

run_one() { # url keyA keyB sha out tag [signing.pem kid]
  local url="$1" keyA="$2" keyB="$3" sha="$4" out="$5" tag="$6" pem="${7:-}" kid="${8:-}"
  OPENWOP_CERT_OPERATOR_KEY="$keyA" node "$ROOT/scripts/cert-side-driver.mjs" --base "$url" --out "$WORK/bound-$tag.env" --operator-tenant "$OPERATOR_TENANT" \
    --firebase-api-key "$(firebase_web_key)" --emails "${ACCOUNT_EMAILS[0]},${ACCOUNT_EMAILS[1]}" \
    --set-passwords "$PROJECT" --admin-token-cmd "gcloud auth print-access-token --account $OPENWOP_DEPLOY_ACCOUNT" \
    ${CERT_EXPECT_FRESH_DB:+--expect-fresh-db}
  if [ -z "$pem" ]; then pem="$WORK/throwaway.pem"; kid=dryrun-throwaway-not-a-host-key; ed25519_pem "$pem"; fi
  start_tunnel
  local optouts; optouts="$(node "$ROOT/scripts/lib/conformance-opt-outs.mjs" --major 2 --discovery-url "$url/.well-known/openwop")"
  echo "  opt-outs: $optouts"
  local version; version="$(node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stdout.write(JSON.parse(s).implementation?.version||"")})' < <(curl -fsS "$url/.well-known/openwop"))"
  ( cd "$ROOT/backend/typescript" && set -a && . "$WORK/bound-$tag.env" && set +a && \
    OPENWOP_API_KEY="$keyA" OPENWOP_TEST_SECONDARY_API_KEY="$keyB" OPENWOP_TEST_TENANT_B_API_KEY="$keyB" \
    OPENWOP_OPTED_OUT_PROFILES="$optouts" OPENWOP_IMPLEMENTATION_VERSION="$version" \
    OPENWOP_DURABILITY_OBSERVATION_CEILING_MS="${DURABILITY_CEILING_MS:?derived in cmd_cut}" \
    node node_modules/.bin/openwop-conformance --base-url "$url" --target-major 2 --bundle-version 3 --require-behavior \
      --max-workers "${OPENWOP_CERT_MAX_WORKERS:-1}" --impl openwop-app-cert-side \
      --host-build "image-digest:sha256:$sha" --signing-key "$pem" --signing-key-id "$kid" --certify "$out" ) \
    > "$OUT_DIR/certify-$tag.log" 2>&1 || true
  tail -4 "$OUT_DIR/certify-$tag.log"
  stop_tunnel
  [ -s "$out" ] || die "no bundle written for the $tag cut (log: $OUT_DIR/certify-$tag.log)"
}

firebase_web_key() { grep -E '^VITE_FIREBASE_API_KEY=' "$ROOT/frontend/react/.env.production" | cut -d= -f2-; }

TUNNEL_PID=""
start_tunnel() {
  local port; port="$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{process.stdout.write(String(s.address().port));s.close()})')"
  cloudflared tunnel --no-autoupdate --url "http://127.0.0.1:$port" > "$WORK/tunnel.log" 2>&1 &
  TUNNEL_PID=$!
  local u="" i
  for i in $(seq 1 60); do u="$(node "$ROOT/scripts/lib/publish-evidence-helpers.mjs" tunnel-url < "$WORK/tunnel.log" 2>/dev/null)" && break; sleep 1; done
  [ -n "$u" ] || die "cloudflared printed no URL"
  sleep 20
  for i in $(seq 1 30); do c="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "$u" || true)"; [ -n "$c" ] && [ "$c" != 000 ] && break; sleep 4; done
  export OPENWOP_WEBHOOK_RECEIVER_PORT="$port" OPENWOP_WEBHOOK_RECEIVER_URL="$u"
  echo "  tunnel: routable"
}
stop_tunnel() { [ -n "$TUNNEL_PID" ] && kill "$TUNNEL_PID" 2>/dev/null || true; TUNNEL_PID=""; }

cmd_down() {
  # ADR 1372 §2: everything that bills goes first, and NOTHING here exits the shell.
  # Each step warns and the next one runs; the exit status reports any failure.
  # (`guard_name` can die, but only on these constant names, which the test proves pass.)
  local failed=0 s
  [ -n "$WORK" ] || mkwork
  warn() { echo "✗ cert-side: $*" >&2; failed=1; }
  guard_name "$SERVICE"
  if gcloud run services describe "$SERVICE" --region "$REGION" "${GC[@]}" >/dev/null 2>&1; then
    if gcloud run services delete "$SERVICE" --region "$REGION" "${GC[@]}" --quiet >/dev/null; then echo "  deleted service $SERVICE"; else warn "could not delete service $SERVICE"; fi
  fi
  guard_name "$SQL"
  if gcloud sql instances describe "$SQL" "${GC[@]}" >/dev/null 2>&1; then
    if gcloud sql instances delete "$SQL" "${GC[@]}" --quiet >/dev/null; then echo "  deleted Cloud SQL $SQL"; else warn "could not delete Cloud SQL $SQL"; fi
  fi
  for s in "${SECRETS[@]}"; do
    guard_name "$s"
    if gcloud secrets describe "$s" "${GC[@]}" >/dev/null 2>&1; then
      if gcloud secrets delete "$s" "${GC[@]}" --quiet >/dev/null; then echo "  deleted secret $s"; else warn "could not delete secret $s"; fi
    fi
  done
  guard_name "$SA_NAME"
  gcloud projects remove-iam-policy-binding "$PROJECT" --member "serviceAccount:$SA" --role roles/cloudsql.client \
    --condition="expression=resource.name == 'projects/$PROJECT/instances/$SQL',title=cert-side-only" --account "$OPENWOP_DEPLOY_ACCOUNT" >/dev/null 2>&1 || true
  if gcloud iam service-accounts describe "$SA" "${GC[@]}" >/dev/null 2>&1; then
    if gcloud iam service-accounts delete "$SA" "${GC[@]}" --quiet >/dev/null; then echo "  deleted service account $SA"; else warn "could not delete service account $SA"; fi
  fi
  say "test accounts: disabled"
  set_accounts_disabled true || warn "a test account is still enabled; disable it in the Firebase console"
  [ "$failed" = 0 ] && echo "down: done. Now run: node scripts/cost-sentinel/index.mjs" || echo "down: finished WITH FAILURES above; re-run scripts/cert-side.sh down" >&2
  return "$failed"
}

cmd_status() {
  gcloud run services describe "$SERVICE" --region "$REGION" "${GC[@]}" --format='value(status.url,spec.template.spec.containers[0].image)' 2>/dev/null || echo "service: none"
  gcloud sql instances describe "$SQL" "${GC[@]}" --format='value(state,settings.tier)' 2>/dev/null || echo "sql: none"
  local s; for s in "${SECRETS[@]}"; do gcloud secrets describe "$s" "${GC[@]}" --format='value(name)' 2>/dev/null || true; done
}

case "${1:-}" in
  guard) guard_name "${2:-}"; echo "ok: ${2:-}" ;;   # no cloud call: the teardown rail, for tests
  names) printf '%s\n' "$SERVICE" "$SQL" "$SA_NAME" "${SECRETS[@]}" ;;
  up) cmd_up ;;
  cut) cmd_cut ;;
  down) cmd_down ;;
  status) cmd_status ;;
  preflight) cmd_preflight ;;
  switch-db) mkwork; switch_database ;;   # step C's database switch alone (cut runs it)
  *) echo "usage: scripts/cert-side.sh up|cut|down|status|preflight|switch-db (guard <name> | names: offline)" >&2; exit 2 ;;
esac
