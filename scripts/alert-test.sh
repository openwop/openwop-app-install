#!/usr/bin/env bash
# alert-test.sh — prove that this install's alerts reach a person (ADR 1242 D7).
#
#   OPENWOP_TOKEN=<superadmin bearer> scripts/alert-test.sh --url https://your-app.example
#       Ask the app to write its two test alerts, one `page` and one `ticket`
#       (POST /host/openwop-app/data-health/test-alert). Prints when they were
#       sent, and the command to run once both have arrived.
#
#   OPENWOP_TOKEN=… scripts/alert-test.sh --url … --report --at <sent> --page <received> --ticket <received>
#       Report when each one reached you. Data Health's `alerting` check then
#       reads `tested` (for 100 days), and the gaps are your timed alert drill.
#       Times are ISO-8601 with a zone, e.g. 2026-12-17T14:03:00Z.
#
# The app only writes the lines. Your deploy pack's alert step delivers them
# (Cloud Monitoring, CloudWatch, Azure Monitor, or the notifier). If nothing
# arrives, that step is what to check; see docs/runbooks/data-alerts.md.
#
# The token is read from OPENWOP_TOKEN, never an argument, so it stays out of
# the process list and your shell history.
#
# Exit codes: 0 done; 1 the app refused or could not be reached; 2 bad usage;
# 4 refused here, under a gate (OPENWOP_IN_GATE or CI is set): nothing pages
# from inside a gate, and nothing was sent.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HELPER="$ROOT/scripts/lib/recovery-report.mjs"
URL=""; REPORT=0; AT=""; PAGE=""; TICKET=""

usage() { echo "alert-test: $*" >&2; exit 2; }
while [ $# -gt 0 ]; do
  case "$1" in
    --url)    URL="${2:-}"; shift 2 ;;
    --report) REPORT=1; shift ;;
    --at)     AT="${2:-}"; shift 2 ;;
    --page)   PAGE="${2:-}"; shift 2 ;;
    --ticket) TICKET="${2:-}"; shift 2 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) usage "unknown argument '$1'" ;;
  esac
done

# ADR 1242 D7 — the marker, checked before anything else, including usage: a
# gate must never reach the app, whatever arguments it passed.
gate="${OPENWOP_IN_GATE:-}"
if { [ -n "$gate" ] && [ "$gate" != "0" ]; } || [ -n "${CI:-}" ]; then
  echo "alert-test: refused: this runs under a gate (OPENWOP_IN_GATE or CI is set); nothing was sent" >&2
  exit 4
fi

[ -n "$URL" ] || usage "--url <app base url> is required"
case "$URL" in http://*|https://*) ;; *) usage "--url must start with http:// or https:// (got '$URL')" ;; esac

if [ "$REPORT" = 1 ]; then
  [ -n "$AT" ] && [ -n "$PAGE" ] && [ -n "$TICKET" ] || usage "--report needs --at, --page and --ticket"
  for v in "$AT" "$PAGE" "$TICKET"; do
    case "$v" in *'"'*|*'\'*) usage "a time may not contain quotes or backslashes" ;; esac
  done
  body="{\"kind\":\"alert-test\",\"at\":\"$AT\",\"receivedAt\":{\"page\":\"$PAGE\",\"ticket\":\"$TICKET\"}}"
  if node "$HELPER" post "$URL" "$body"; then
    echo "alert-test: reported. Data Health's Alerting check now reads 'tested'." >&2
    exit 0
  fi
  exit 1
fi

if ! at="$(node "$HELPER" test-alert "$URL")"; then
  exit 1
fi
echo "alert-test: sent two test alerts at $at (data.alerting.test-page, data.alerting.test-ticket)." >&2
echo "alert-test: when both have arrived, report the times:" >&2
echo "  OPENWOP_TOKEN=… $0 --url $URL --report --at $at --page <when the page arrived> --ticket <when the ticket arrived>" >&2
echo "$at"
