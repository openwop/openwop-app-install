#!/usr/bin/env bash
# White-label deploy helper for the workflow-engine reference app.
#
# Default mode is a dry run. Set OPENWOP_DEPLOY_CONFIRM=1 to execute commands
# that mutate GCP/Firebase state.
#
# Required env:
#   OPENWOP_GCP_PROJECT
#   OPENWOP_RUN_SERVICE
#   OPENWOP_RUN_REGION
#   OPENWOP_FIREBASE_TARGET
#   OPENWOP_PUBLIC_BASE_URL       e.g. https://flow.example.com
#
# Common optional env:
#   OPENWOP_SESSION_SECRET_NAME   default: openwop-session-secret
#   OPENWOP_ADMIN_TOKEN_NAME      default: openwop-admin-token
#   OPENWOP_BYOK_KEY_SECRET_NAME  default: openwop-byok-encryption-key (64 hex, generated once; keep a copy)
#   OPENWOP_SSE_BASE_URL          default: Cloud Run service URL
#   OPENWOP_RUNTIME_SA            default: project-number compute SA
#   OPENWOP_RUN_EXTRA_ARGS        appended to gcloud run deploy
#   OPENWOP_FRONTEND_DIR          default: frontend/react
#   OPENWOP_DEPLOY_POSTURE        default: cookie-per-visitor
#   OPENWOP_SKIP_BRAND_CHECK      1 = skip check-branding.sh (stock-brand deploys)
#   OPENWOP_RECOVERY_TIER         small-team | production — ADR 1201. Set on the service,
#                                 and the matching Cloud SQL flags are printed. Unset: keep
#                                 what the live service declares (small-team for a new one).
#   OPENWOP_RECOVERY_PITR         small-team only: true when the instance has PITR on
#                                 (unset: kept from the live service, like the tier)
#
# This script intentionally uses merge-style `--update-secrets` /
# `--update-env-vars` for existing services. It does not use the dangerous
# full-replace `--set-*` flags that caused white-label deploy footguns.

set -euo pipefail

# This is the GCP deploy pack (deploy/gcp/up.sh). The repo root is two levels up.
# firebase.json / .firebaserc / Dockerfile stay at the repo root (Firebase CLI
# resolves its config + hosting `public` from there, and `gcloud run deploy
# --source .` builds the root Dockerfile), so this script cd's to REPO_ROOT
# before invoking gcloud/firebase. See deploy/gcp/README.md.
REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
ENGINE_DIR="$REPO_ROOT"
FRONTEND_DIR="${OPENWOP_FRONTEND_DIR:-$ENGINE_DIR/frontend/react}"

PROJECT="${OPENWOP_GCP_PROJECT:-}"
SERVICE="${OPENWOP_RUN_SERVICE:-}"
REGION="${OPENWOP_RUN_REGION:-}"
FIREBASE_TARGET="${OPENWOP_FIREBASE_TARGET:-}"
PUBLIC_BASE_URL="${OPENWOP_PUBLIC_BASE_URL:-}"
SESSION_SECRET_NAME="${OPENWOP_SESSION_SECRET_NAME:-openwop-session-secret}"
ADMIN_TOKEN_NAME="${OPENWOP_ADMIN_TOKEN_NAME:-openwop-admin-token}"
BYOK_KEY_NAME="${OPENWOP_BYOK_KEY_SECRET_NAME:-openwop-byok-encryption-key}"
CONFIRM="${OPENWOP_DEPLOY_CONFIRM:-0}"
DEPLOY_POSTURE="${OPENWOP_DEPLOY_POSTURE:-cookie-per-visitor}"
RECOVERY_TIER="${OPENWOP_RECOVERY_TIER:-small-team}"
RECOVERY_PITR="${OPENWOP_RECOVERY_PITR:-false}"
TIER_SOURCE=""
# ADR 1201 D1b — a typo fails closed here as it does in the app, before any cloud call.
case "$RECOVERY_TIER" in
  small-team|production) ;;
  *) echo "error: OPENWOP_RECOVERY_TIER must be small-team or production (got '$RECOVERY_TIER'). See deploy/RESTORE.md." >&2; exit 2 ;;
esac
case "$RECOVERY_PITR" in
  true|false) ;;
  *) echo "error: OPENWOP_RECOVERY_PITR must be true or false (got '$RECOVERY_PITR')." >&2; exit 2 ;;
esac
if [ "$RECOVERY_TIER" = "production" ]; then
  [ "$RECOVERY_PITR" = "true" ] || [ -z "${OPENWOP_RECOVERY_PITR:-}" ] || { echo "error: the production tier requires point-in-time recovery; unset OPENWOP_RECOVERY_PITR." >&2; exit 2; }
  RECOVERY_PITR=true
fi

usage() {
  cat >&2 <<'EOF'
usage:
  OPENWOP_GCP_PROJECT=<project> \
  OPENWOP_RUN_SERVICE=<cloud-run-service> \
  OPENWOP_RUN_REGION=<region> \
  OPENWOP_FIREBASE_TARGET=<firebase-hosting-target> \
  OPENWOP_PUBLIC_BASE_URL=https://<your-domain> \
  bash deploy/gcp/up.sh

Dry-run is the default. Add OPENWOP_DEPLOY_CONFIRM=1 to execute cloud changes.
EOF
}

require_env() {
  local missing=0
  for name in PROJECT SERVICE REGION FIREBASE_TARGET PUBLIC_BASE_URL; do
    if [ -z "${!name}" ]; then
      echo "error: missing required env for $name" >&2
      missing=1
    fi
  done
  if [ "$missing" -ne 0 ]; then
    usage
    exit 2
  fi
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "error: required command not found: $1" >&2
    exit 2
  }
}

run() {
  printf '+'
  printf ' %q' "$@"
  printf '\n'
  if [ "$CONFIRM" = "1" ]; then
    "$@"
  fi
}

# capture <fn> <dry-run-fallback> — run <fn> live; print the fallback in
# dry-run. The fallback is NEVER passed to <fn> as an argument.
capture() {
  if [ "$CONFIRM" = "1" ]; then
    "$1"
  else
    printf '%s' "$2"
  fi
}

ensure_secret() {
  local name="$1"
  local generator="$2"
  if [ "$CONFIRM" != "1" ]; then
    echo "+ gcloud secrets describe $name --project=$PROJECT || create from generated value"
    return
  fi
  if gcloud secrets describe "$name" --project="$PROJECT" >/dev/null 2>&1; then
    echo "ok: secret exists: $name"
    return
  fi
  local value
  value="$($generator)"
  printf '%s' "$value" | gcloud secrets create "$name" --project="$PROJECT" --data-file=-
}

project_number() {
  gcloud projects describe "$PROJECT" --format='value(projectNumber)'
}

service_url() {
  gcloud run services describe "$SERVICE" \
    --project="$PROJECT" \
    --region="$REGION" \
    --format='value(status.url)'
}

readiness_url() {
  local base="$1"
  printf '%s/api/readiness' "${base%/}"
}

require_env
require_cmd gcloud
require_cmd firebase
require_cmd curl
require_cmd openssl
require_cmd npm

# RT-11 (grade fix) — a re-run without OPENWOP_RECOVERY_TIER took the default
# (small-team), and the merge-style --update-env-vars below wrote it over a
# production service's declared tier, with nothing said. Unset now means "keep
# what the live service declares". A read only, so it runs in dry-run too; a
# service that does not exist yet reads as empty and keeps the default.
live_env_value() {
  gcloud run services describe "$SERVICE" --project="$PROJECT" --region="$REGION" --format=json 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d;}).on("end",()=>{try{const c=JSON.parse(s).spec.template.spec.containers[0];const e=(c.env||[]).find((x)=>x.name===process.argv[1]);process.stdout.write(e&&typeof e.value==="string"?e.value:"");}catch{}});' "$1"
}
if [ -z "${OPENWOP_RECOVERY_TIER:-}" ]; then
  LIVE_TIER="$(live_env_value OPENWOP_RECOVERY_TIER || true)"
  case "$LIVE_TIER" in
    production)
      [ "${OPENWOP_RECOVERY_PITR:-true}" = "true" ] || { echo "error: the live service declares the production tier, which requires point-in-time recovery; unset OPENWOP_RECOVERY_PITR or set OPENWOP_RECOVERY_TIER." >&2; exit 2; }
      RECOVERY_TIER=production
      RECOVERY_PITR=true
      TIER_SOURCE=" — kept from the live service; set OPENWOP_RECOVERY_TIER to change it"
      ;;
    small-team)
      if [ -z "${OPENWOP_RECOVERY_PITR:-}" ] && [ "$(live_env_value OPENWOP_RECOVERY_PITR || true)" = "true" ]; then RECOVERY_PITR=true; fi
      TIER_SOURCE=" — kept from the live service"
      ;;
  esac
fi

cd "$REPO_ROOT"

echo "== White-label deploy =="
echo "project:         $PROJECT"
echo "run service:     $SERVICE"
echo "run region:      $REGION"
echo "firebase target: $FIREBASE_TARGET"
echo "public base:     $PUBLIC_BASE_URL"
echo "deploy posture:  $DEPLOY_POSTURE"
echo "recovery tier:   $RECOVERY_TIER$([ "$RECOVERY_TIER" = small-team ] && echo " (point-in-time recovery: $RECOVERY_PITR)")$TIER_SOURCE"
if [ "$CONFIRM" != "1" ]; then
  echo "mode:            dry-run (set OPENWOP_DEPLOY_CONFIRM=1 to execute)"
else
  echo "mode:            live"
fi

# The database is created separately (DEPLOY.md §11); print what this tier needs
# from it, so the declaration set below matches the instance.
echo
echo "Cloud SQL for the $RECOVERY_TIER tier (create or patch; this script does not touch the database):"
if [ "$RECOVERY_TIER" = "production" ]; then
  echo "  --availability-type=REGIONAL --enable-point-in-time-recovery --retained-backups-count=30 --retained-transaction-log-days=7 --deletion-protection --backup-start-time=04:00"
  echo "  (REGIONAL needs a dedicated-core tier, not db-f1-micro or db-g1-small.)"
else
  echo "  --availability-type=ZONAL --retained-backups-count=7 --deletion-protection --backup-start-time=04:00$([ "$RECOVERY_PITR" = true ] && echo " --enable-point-in-time-recovery --retained-transaction-log-days=7")"
fi
# ADR 1218 D3 (P6) — the media bucket keeps old versions as long as the
# database keeps backups. Printed, never run: an existing bucket is the
# operator's, and versioning is storage spend.
VERSION_DAYS=$([ "$RECOVERY_TIER" = "production" ] && echo 30 || echo 7)
echo
echo "Media bucket for the $RECOVERY_TIER tier, if OPENWOP_SURFACE_BLOB=gcs (this script does not touch it):"
echo "  gcloud storage buckets update gs://<bucket> --versioning"
echo "  gcloud storage buckets update gs://<bucket> --lifecycle-file=<file>, where <file> holds:"
echo "  {\"rule\":[{\"action\":{\"type\":\"Delete\"},\"condition\":{\"isLive\":false,\"daysSinceNoncurrentTime\":$VERSION_DAYS}}]}"
echo "  Check it with: gcloud storage buckets describe gs://<bucket> --format='value(versioning_enabled,lifecycle_config)'"
echo

PROJECT_NUMBER="${OPENWOP_PROJECT_NUMBER:-$(capture project_number 000000000000)}"
RUNTIME_SA="${OPENWOP_RUNTIME_SA:-${PROJECT_NUMBER}-compute@developer.gserviceaccount.com}"

echo
echo "== Enable required Google APIs =="
run gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  secretmanager.googleapis.com \
  firebasehosting.googleapis.com \
  --project="$PROJECT"

echo
echo "== Ensure runtime secrets =="
ensure_secret "$SESSION_SECRET_NAME" "openssl rand -hex 32"
ensure_secret "$ADMIN_TOKEN_NAME" "openssl rand -hex 16"
# ADR 1217 D1 — the local BYOK key seals host-wide secrets (billing keys, OAuth
# client secrets); the app never generates one in production. Secret Manager keeps
# it apart from the database, so a restored backup can still open them.
ensure_secret "$BYOK_KEY_NAME" "openssl rand -hex 32"
for secret in "$SESSION_SECRET_NAME" "$ADMIN_TOKEN_NAME" "$BYOK_KEY_NAME"; do
  run gcloud secrets add-iam-policy-binding "$secret" \
    --project="$PROJECT" \
    --member="serviceAccount:$RUNTIME_SA" \
    --role="roles/secretmanager.secretAccessor"
done

echo
echo "== Deploy Cloud Run backend =="
# The vendored trees are COMMITTED, so a clean checkout already carries them and
# this step is a refresh, not a requirement. Both corpus syncs require `--tag`
# (an untagged one copies whatever the sibling clone's working tree is on), so
# pass the tags this repo is actually pinned to: `schemas/CORPUS_TAG` for the
# schemas, and the tag matching the INSTALLED suite for the fixtures — that is
# what `check-vendored-fixtures.mjs` asserts against. With no corpus clone (the
# ordinary adopter case) the committed copies are used as-is.
CORPUS_DIR="${OPENWOP_CORPUS_DIR:-$REPO_ROOT/../openwop}"
if git -C "$CORPUS_DIR" rev-parse --git-dir >/dev/null 2>&1; then
  SCHEMAS_TAG="$(cat "$REPO_ROOT/schemas/CORPUS_TAG")"
  SUITE_PIN="$(sed -n 's/.*"@openwop\/openwop-conformance"[[:space:]]*:[[:space:]]*"[^0-9]*\([0-9][^"]*\)".*/\1/p' "$REPO_ROOT/backend/typescript/package.json" | head -1)"
  run bash scripts/sync-schemas.sh --tag "$SCHEMAS_TAG"
  run bash scripts/sync-fixtures.sh --tag "openwop-conformance/v$SUITE_PIN"
else
  echo "skip: no corpus clone at $CORPUS_DIR — deploying the committed vendored schemas/ + conformance-fixtures/"
fi
run bash scripts/sync-packs.sh
# Secrets + env ride on the deploy itself (merge-style --update-*), so even the
# FIRST revision of a brand-new service boots fully configured — no transient
# window where /readiness 503s on a missing session secret.
run gcloud run deploy "$SERVICE" \
  --source . \
  --project "$PROJECT" \
  --region "$REGION" \
  --allow-unauthenticated \
  --update-secrets "OPENWOP_SESSION_SECRET=$SESSION_SECRET_NAME:latest,OPENWOP_ADMIN_TOKEN=$ADMIN_TOKEN_NAME:latest,OPENWOP_BYOK_ENCRYPTION_KEY=$BYOK_KEY_NAME:latest" \
  --update-env-vars "NODE_ENV=production,OPENWOP_COOKIE_SECURE=true,OPENWOP_DEPLOY_POSTURE=$DEPLOY_POSTURE,OPENWOP_RECOVERY_TIER=$RECOVERY_TIER,OPENWOP_RECOVERY_PITR=$RECOVERY_PITR,OPENWOP_CORS_ORIGINS=${OPENWOP_CORS_ORIGINS:-https://app.openwop.dev}" \
  --quiet \
  ${OPENWOP_RUN_EXTRA_ARGS:-}

RUN_URL="${OPENWOP_SSE_BASE_URL:-$(capture service_url "https://$SERVICE-$PROJECT.$REGION.run.app")}"
echo "backend URL: $RUN_URL"

echo
echo "== Build branded frontend =="
(
  cd "$FRONTEND_DIR"
  run env \
    "VITE_OPENWOP_BASE_URL=${VITE_OPENWOP_BASE_URL:-/api}" \
    "VITE_OPENWOP_SSE_BASE_URL=${VITE_OPENWOP_SSE_BASE_URL:-$RUN_URL}" \
    npm run build
)
# check-branding.sh is a FORK guard — the steward's own OpenWOP-branded deploy
# legitimately carries the default strings and must skip it.
if [ "${OPENWOP_SKIP_BRAND_CHECK:-0}" = "1" ]; then
  echo "skipping check-branding.sh (OPENWOP_SKIP_BRAND_CHECK=1 — stock OpenWOP brand deploy)"
else
  run bash scripts/check-branding.sh "$FRONTEND_DIR/dist"
fi

echo
echo "== Deploy Firebase Hosting =="
run firebase deploy --only "hosting:$FIREBASE_TARGET" --project "$PROJECT"

echo
echo "== Verify readiness =="
if [ "$CONFIRM" = "1" ]; then
  HTTP_CODE="$(curl -s -o /tmp/openwop-readiness.json -w '%{http_code}' "$(readiness_url "$PUBLIC_BASE_URL")")"
  cat /tmp/openwop-readiness.json
  echo
  if [ "$HTTP_CODE" != "200" ]; then
    echo "error: readiness returned HTTP $HTTP_CODE" >&2
    exit 1
  fi
else
  echo "+ curl -s -o /tmp/openwop-readiness.json -w '%{http_code}' $(readiness_url "$PUBLIC_BASE_URL")"
fi

echo "ok: deploy recipe completed"
