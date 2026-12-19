#!/usr/bin/env bash
# Platform alerts for the gcp deploy pack (ADR 1242 D6, P2).
#
# Default mode is a dry run: it prints every command and changes nothing.
# Set OPENWOP_DEPLOY_CONFIRM=1 to create the resources. `--remove` deletes
# them again (also a dry run unless confirmed).
#
# What it creates, all named openwop-* / openwop_*:
#   - a Cloud Scheduler job: every 15 min, POST <backend>/host/openwop-app/
#     data-health/alerts/evaluate with the alerts token (ADR 1242 D8);
#   - three log-based counter metrics:
#       openwop_app_alert            the app's app_alert lines that are not
#                                    `resolved`, labels signal + alert_severity
#       openwop_app_alert_heartbeat  one line per evaluator pass
#       openwop_tenant_scope_refused NO labels: that line's `path` can carry ids
#   - one email notification channel;
#   - four alert policies: page lines > 0 (CRITICAL), ticket lines > 0
#     (WARNING), heartbeat absent 45 min (CRITICAL), and A1 HTTP availability
#     from Cloud Run's own request_count (CRITICAL: SLO A1 is a page).
#
# Spend (measured 2026-12-17, ADR 1242 P2 record): Scheduler bills $0.10 a job
# a month above 3 free jobs per BILLING ACCOUNT; log-based metrics bill by
# bytes above a shared 150 MiB/month allotment (these three write well under
# 1 MiB); alert-policy charges begin no sooner than 2027-09-01. Re-check the
# job count on your billing account before you confirm.
#
# Required env:
#   OPENWOP_GCP_PROJECT
#   OPENWOP_RUN_SERVICE
#   OPENWOP_RUN_REGION
#   OPENWOP_ALERT_EMAIL          where alerts are sent; held only in the channel
# Optional env:
#   OPENWOP_ALERTS_TOKEN_SECRET  Secret Manager secret holding OPENWOP_ALERTS_TOKEN
#                                (default openwop-alerts-token). Read only when
#                                confirmed, and never printed.
#   OPENWOP_ALERTS_TARGET_URL    backend base URL (default: the Cloud Run service URL)
#   OPENWOP_SCHEDULER_REGION     default: OPENWOP_RUN_REGION
#
# Set OPENWOP_ALERT_DELIVERY=gcp-monitoring on the service yourself (with
# scripts/update-env.sh on the reference install) once this has run: Data
# Health's Alerting check reports what is declared, never what it cannot see.
set -euo pipefail

# ADR 1242 D9 item 7 — the parity test reads these lines as text. A1's value
# must equal SLO_CATALOG's A1 objective (`ratio_min`).
A1_OBJECTIVE="0.995"
ALERT_MSG="app_alert"
HEARTBEAT_MSG="app_alert_heartbeat"
REFUSED_MSG="tenant_scope_refused"

CONFIRM="${OPENWOP_DEPLOY_CONFIRM:-0}"
MODE="create"
case "${1:-}" in
  "") ;;
  --remove) MODE="remove" ;;
  -h|--help) sed -n '2,40p' "$0"; exit 0 ;;
  *) echo "usage: alerts.sh [--remove]" >&2; exit 2 ;;
esac

need() { [ -n "${!1:-}" ] || { echo "error: $1 is required" >&2; exit 2; }; }
need OPENWOP_GCP_PROJECT
need OPENWOP_RUN_SERVICE
need OPENWOP_RUN_REGION
[ "$MODE" = "remove" ] || need OPENWOP_ALERT_EMAIL

PROJECT="$OPENWOP_GCP_PROJECT"
SERVICE="$OPENWOP_RUN_SERVICE"
REGION="$OPENWOP_RUN_REGION"
SCHED_REGION="${OPENWOP_SCHEDULER_REGION:-$REGION}"
TOKEN_SECRET="${OPENWOP_ALERTS_TOKEN_SECRET:-openwop-alerts-token}"
JOB="openwop-alerts-evaluate"
CHANNEL_NAME="openwop data alerts"
API="https://monitoring.googleapis.com/v3/projects/$PROJECT"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

if [ "$CONFIRM" = "1" ]; then
  echo "mode: confirmed — creating/removing cloud resources in $PROJECT"
else
  echo "mode: dry-run (set OPENWOP_DEPLOY_CONFIRM=1 to execute); nothing below is run"
fi

run() {
  printf '+'; printf ' %q' "$@"; printf '\n'
  if [ "$CONFIRM" = "1" ]; then "$@"; fi
}

# REST call to Cloud Monitoring. The access token is fetched at call time and
# never printed.
mon() {
  local method="$1" path="$2" body="${3:-}"
  # The "+" line goes to stderr so a caller can capture the response alone.
  echo "+ $method $API/$path${body:+ (body: $(basename "$body"))}" >&2
  [ "$CONFIRM" = "1" ] || return 0
  local tok; tok="$(gcloud auth print-access-token)"
  if [ -n "$body" ]; then
    curl -fsS -X "$method" -H "Authorization: Bearer $tok" -H 'content-type: application/json' --data-binary "@$body" "$API/$path"
  else
    curl -fsS -X "$method" -H "Authorization: Bearer $tok" "$API/$path"
  fi
}

# The id of the first resource of a kind whose displayName matches, or "".
find_by_name() {
  local kind="$1" display="$2"
  [ "$CONFIRM" = "1" ] || return 0
  local tok; tok="$(gcloud auth print-access-token)"
  curl -fsS -G -H "Authorization: Bearer $tok" --data-urlencode "filter=display_name=\"$display\"" "$API/$kind" \
    | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const d=JSON.parse(s||"{}");const a=d.alertPolicies||d.notificationChannels||[];process.stdout.write(a[0]?a[0].name:"")})'
}

SCOPE="resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"$SERVICE\""
ALERT_FILTER="$SCOPE AND jsonPayload.msg=\"$ALERT_MSG\" AND jsonPayload.state!=\"resolved\""
HEARTBEAT_FILTER="$SCOPE AND jsonPayload.msg=\"$HEARTBEAT_MSG\""
REFUSED_FILTER="$SCOPE AND jsonPayload.msg=\"$REFUSED_MSG\""

POLICIES=("openwop data alert page" "openwop data alert ticket" "openwop data evaluator silent" "openwop A1 HTTP availability")

if [ "$MODE" = "remove" ]; then
  run gcloud scheduler jobs delete "$JOB" --location="$SCHED_REGION" --project="$PROJECT" --quiet
  for p in "${POLICIES[@]}"; do
    id="$(find_by_name alertPolicies "$p")"
    if [ "$CONFIRM" = "1" ] && [ -z "$id" ]; then echo "ok: no policy named '$p'"; continue; fi
    echo "+ DELETE policy '$p'"
    [ "$CONFIRM" = "1" ] && curl -fsS -X DELETE -H "Authorization: Bearer $(gcloud auth print-access-token)" "https://monitoring.googleapis.com/v3/$id" >/dev/null
  done
  for m in openwop_app_alert openwop_app_alert_heartbeat openwop_tenant_scope_refused; do
    run gcloud logging metrics delete "$m" --project="$PROJECT" --quiet
  done
  echo "note: the email channel '$CHANNEL_NAME' is kept (it holds the address); delete it in the console if unwanted."
  exit 0
fi

# ── 1. log-based metrics ──────────────────────────────────────────────────────
cat > "$WORK/openwop_app_alert.yaml" <<EOF
description: ADR 1242 app_alert lines that are not resolved
filter: '$ALERT_FILTER'
labelExtractors:
  signal: EXTRACT(jsonPayload.signal)
  alert_severity: EXTRACT(jsonPayload.alertSeverity)
metricDescriptor:
  metricKind: DELTA
  valueType: INT64
  labels:
  - key: signal
  - key: alert_severity
EOF
cat > "$WORK/openwop_app_alert_heartbeat.yaml" <<EOF
description: ADR 1242 evaluator heartbeat, one line per pass
filter: '$HEARTBEAT_FILTER'
metricDescriptor:
  metricKind: DELTA
  valueType: INT64
EOF
# No labels on purpose (ADR 1242 D6): the line's path can carry ids.
cat > "$WORK/openwop_tenant_scope_refused.yaml" <<EOF
description: ADR 1242 tenant_scope_refused lines (count only, no labels)
filter: '$REFUSED_FILTER'
metricDescriptor:
  metricKind: DELTA
  valueType: INT64
EOF
for m in openwop_app_alert openwop_app_alert_heartbeat openwop_tenant_scope_refused; do
  echo "--- $m"; sed 's/^/    /' "$WORK/$m.yaml"
  if [ "$CONFIRM" = "1" ] && gcloud logging metrics describe "$m" --project="$PROJECT" >/dev/null 2>&1; then
    run gcloud logging metrics update "$m" --project="$PROJECT" --config-from-file="$WORK/$m.yaml"
  else
    run gcloud logging metrics create "$m" --project="$PROJECT" --config-from-file="$WORK/$m.yaml"
  fi
done

# ── 2. the email channel ──────────────────────────────────────────────────────
CHANNEL="$(find_by_name notificationChannels "$CHANNEL_NAME")"
if [ -z "$CHANNEL" ]; then
  node -e 'process.stdout.write(JSON.stringify({type:"email",displayName:process.argv[1],labels:{email_address:process.argv[2]}}))' "$CHANNEL_NAME" "$OPENWOP_ALERT_EMAIL" > "$WORK/channel.json"
  echo "--- email channel '$CHANNEL_NAME' (address from OPENWOP_ALERT_EMAIL, not printed)"
  if [ "$CONFIRM" = "1" ]; then
    CHANNEL="$(mon POST notificationChannels "$WORK/channel.json" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).name))')"
  else
    mon POST notificationChannels "$WORK/channel.json"
    CHANNEL="projects/$PROJECT/notificationChannels/<new>"
  fi
else
  echo "ok: channel exists: $CHANNEL"
fi

# ── 3. alert policies ─────────────────────────────────────────────────────────
A1_MAX_5XX="$(node -e 'const v=1-Number(process.argv[1]); if(!(v>0&&v<1)) process.exit(2); process.stdout.write(String(Math.round(v*1e6)/1e6))' "$A1_OBJECTIVE")"
node - "$WORK" "$SERVICE" "$CHANNEL" "$A1_MAX_5XX" <<'JS'
const [work, service, channel, max5xx] = process.argv.slice(2);
const fs = require('node:fs');
const runbook = 'https://github.com/openwop/openwop-app/blob/main/docs/runbooks/data-alerts.md';
const metric = (m) => `metric.type="logging.googleapis.com/user/${m}" AND resource.type="cloud_run_revision"`;
const sum = { alignmentPeriod: '300s', perSeriesAligner: 'ALIGN_SUM', crossSeriesReducer: 'REDUCE_SUM', groupByFields: ['metric.label.signal'] };
const lines = (sev, policySev) => ({
  displayName: `openwop data alert ${sev}`,
  severity: policySev,
  combiner: 'OR',
  notificationChannels: [channel],
  documentation: { mimeType: 'text/markdown', content: `A Data Health signal at severity **${sev}** is firing. The \`signal\` label names it; its section in ${runbook} says what to do.` },
  conditions: [{
    displayName: `app_alert ${sev} lines > 0`,
    conditionThreshold: {
      filter: `${metric('openwop_app_alert')} AND metric.label.alert_severity="${sev}"`,
      comparison: 'COMPARISON_GT', thresholdValue: 0, duration: '0s',
      aggregations: [sum], trigger: { count: 1 },
    },
  }],
  alertStrategy: { autoClose: '86400s' },
});
const policies = {
  page: lines('page', 'CRITICAL'),
  ticket: lines('ticket', 'WARNING'),
  silent: {
    displayName: 'openwop data evaluator silent',
    severity: 'CRITICAL',
    combiner: 'OR',
    notificationChannels: [channel],
    documentation: { mimeType: 'text/markdown', content: `No evaluator heartbeat for 45 minutes: the alert pass is not running, so no other data alert can fire. See "data evaluator silent" in ${runbook}.` },
    conditions: [{
      displayName: 'app_alert_heartbeat absent 45 min',
      conditionAbsent: {
        filter: metric('openwop_app_alert_heartbeat'),
        duration: '2700s',
        aggregations: [{ alignmentPeriod: '300s', perSeriesAligner: 'ALIGN_SUM', crossSeriesReducer: 'REDUCE_SUM' }],
        trigger: { count: 1 },
      },
    }],
  },
  a1: {
    displayName: 'openwop A1 HTTP availability',
    severity: 'CRITICAL', // SLO_CATALOG A1 is a page
    combiner: 'OR',
    notificationChannels: [channel],
    documentation: { mimeType: 'text/markdown', content: `More than ${max5xx} of requests answered 5xx over 15 minutes (SLO A1). See "A1 HTTP availability" in docs/runbooks/slo-alerts.md.` },
    conditions: [{
      displayName: `5xx share > ${max5xx}`,
      conditionPrometheusQueryLanguage: {
        query: `sum(rate(run_googleapis_com:request_count{monitored_resource="cloud_run_revision",service_name="${service}",response_code_class="5xx"}[15m])) / sum(rate(run_googleapis_com:request_count{monitored_resource="cloud_run_revision",service_name="${service}"}[15m])) > ${max5xx}`,
        duration: '0s',
        evaluationInterval: '60s',
      },
    }],
  },
};
for (const [k, v] of Object.entries(policies)) fs.writeFileSync(`${work}/policy-${k}.json`, JSON.stringify(v, null, 2) + '\n');
JS
for k in page ticket silent a1; do
  name="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).displayName)' "$WORK/policy-$k.json")"
  echo "--- policy '$name'"; sed 's/^/    /' "$WORK/policy-$k.json"
  id="$(find_by_name alertPolicies "$name")"
  if [ -n "$id" ]; then
    echo "+ PATCH $id"
    [ "$CONFIRM" = "1" ] && curl -fsS -X PATCH -H "Authorization: Bearer $(gcloud auth print-access-token)" -H 'content-type: application/json' --data-binary "@$WORK/policy-$k.json" "https://monitoring.googleapis.com/v3/$id" >/dev/null
  else
    mon POST alertPolicies "$WORK/policy-$k.json" >/dev/null
  fi
done

# ── 4. the Scheduler job (the pass driver) ────────────────────────────────────
if [ -n "${OPENWOP_ALERTS_TARGET_URL:-}" ]; then
  TARGET="$OPENWOP_ALERTS_TARGET_URL"
elif [ "$CONFIRM" = "1" ]; then
  TARGET="$(gcloud run services describe "$SERVICE" --region="$REGION" --project="$PROJECT" --format='value(status.url)')"
else
  TARGET="<the $SERVICE service URL>"
fi
URI="${TARGET%/}/host/openwop-app/data-health/alerts/evaluate"
VERB=create
HDR_FLAG=--headers
# `jobs update http` has no --headers; it takes --update-headers (review on #6885).
if [ "$CONFIRM" = "1" ] && gcloud scheduler jobs describe "$JOB" --location="$SCHED_REGION" --project="$PROJECT" >/dev/null 2>&1; then VERB=update; HDR_FLAG=--update-headers; fi
SCHED_ARGS=(scheduler jobs "$VERB" http "$JOB" --location="$SCHED_REGION" --project="$PROJECT"
  --schedule="*/15 * * * *" --time-zone=Etc/UTC --uri="$URI" --http-method=POST
  --attempt-deadline=120s --max-retry-attempts=0)
# The token goes into the job's header; it is printed redacted and read from
# Secret Manager only when confirmed.
printf '+ gcloud'; printf ' %q' "${SCHED_ARGS[@]}"; printf ' %s\n' "$HDR_FLAG=Authorization=Bearer <secret $TOKEN_SECRET>,OpenWOP-Version=2"
if [ "$CONFIRM" = "1" ]; then
  TOKEN="$(gcloud secrets versions access latest --secret="$TOKEN_SECRET" --project="$PROJECT")"
  [ "${#TOKEN}" -ge 32 ] || { echo "error: secret $TOKEN_SECRET holds fewer than 32 characters (ADR 1242 D8)" >&2; exit 1; }
  # gcloud echoes rejected arguments, token included, on stderr: capture it and
  # print it redacted.
  if ! ERR="$(gcloud "${SCHED_ARGS[@]}" "$HDR_FLAG=Authorization=Bearer $TOKEN,OpenWOP-Version=2" 2>&1 >/dev/null)"; then
    printf '%s\n' "${ERR//"$TOKEN"/<redacted>}" >&2
    echo "error: the Scheduler job was not written" >&2
    exit 1
  fi
  unset TOKEN ERR
fi

echo "done. Next: set OPENWOP_ALERT_DELIVERY=gcp-monitoring on $SERVICE, then run scripts/alert-test.sh and report the arrival times."
