#!/usr/bin/env bash
# publish-live-check — the install bundle publishes only code production already runs.
#
# Sourced by scripts/publish-install-repo.sh; tested by scripts/test-deploy-gates.sh.
#
# Why: the install repo's releases are immutable and adopters pull `latest`, so a
# publish is the one irreversible step that puts code on the public internet. On
# 2026-12-21 the v0.26.1 bundle was published at 13:56Z, about 75 minutes before
# production was verified on that commit. Nothing went wrong that time, but no
# check stopped it either. A rule in the skill alone did not hold across sessions.
#
# The rule: the commit being bundled must be the live commit, or an ANCESTOR of it.
# Equality would be too strict: main keeps deploying past a release, and an
# ancestor of the live commit is code that has run in production. A commit that
# is not an ancestor has never been deployed.
#
# Readiness is read the way preflight-deploy.sh reads it: no `curl -f`, because a
# degraded backend answers 503 WITH a body that still names its commit. When no
# commit parses (backend down, a load-balancer error page, an unstamped build),
# the check REFUSES unless the caller states the exception (allow=1). allow=1
# waives every refusal below except a commit that does not exist, and says so. This is
# stricter than preflight-deploy, which only warns: a deploy is often the fix for
# a down backend, while a publish never is, and it can wait.
#
# publish_live_check <repo-root> <commit> <base-url> <allow 0|1> [<waiver name>]
#   returns 0 to publish, 1 to refuse. It prints one line saying what it saw. A
#   WAIVED line names the waiver that was used (default --allow-unverified-live),
#   so a log shows whether a flag or the environment waived the check.
publish_live_check() {
  local root="$1" commit="$2" base="$3" allow="${4:-0}"
  local waiver="${5:---allow-unverified-live}"
  local raw code body live
  raw=$(curl -sS --connect-timeout 5 --max-time 15 -w '\n%{http_code}' "$base/api/readiness?cb=$(date +%s)" 2>/dev/null) || raw=""
  code="${raw##*$'\n'}"; body="${raw%$'\n'*}"; [ "$body" = "$raw" ] && body=""
  live=$(grep -oE '"commit"[[:space:]]*:[[:space:]]*"[^"]*"' <<<"${body:-}" | head -1 | sed 's/.*"\([^"]*\)"$/\1/')

  if [ -z "$live" ] || [ "$live" = "unknown" ]; then
    local why="no commit in $base/api/readiness (HTTP ${code:-none})"
    if [ "$allow" = 1 ]; then
      echo "[publish-install] live check WAIVED: $why — proceeding on $waiver"
      return 0
    fi
    echo "[publish-install] ABORT: cannot tell what production runs: $why." >&2
    echo "  A publish is immutable, so it waits until production can be read. To publish" >&2
    echo "  anyway, re-run with --allow-unverified-live (or OPENWOP_ALLOW_UNVERIFIED_LIVE=1)." >&2
    return 1
  fi

  local full; full=$(git -C "$root" rev-parse --verify --quiet "${commit}^{commit}") || full=""
  if [ -z "$full" ]; then
    echo "[publish-install] ABORT: '$commit' is not a commit in $root." >&2
    return 1
  fi
  if ! git -C "$root" cat-file -e "${live}^{commit}" 2>/dev/null; then
    if [ "$allow" = 1 ]; then
      echo "[publish-install] live check WAIVED: production runs $(printf '%.12s' "$live"), which this checkout does not have — proceeding on $waiver"
      return 0
    fi
    echo "[publish-install] ABORT: production runs $(printf '%.12s' "$live"), which this checkout does not have." >&2
    echo "  Fetch, then re-run. If it still does not resolve, production runs code that is" >&2
    echo "  not on this repo's history, and nothing can be said about $(printf '%.12s' "$full")." >&2
    return 1
  fi
  if [ "$(git -C "$root" rev-parse "${live}^{commit}")" = "$full" ]; then
    echo "[publish-install] live check — production runs $(printf '%.12s' "$full")"
    return 0
  fi
  if git -C "$root" merge-base --is-ancestor "$full" "$live" 2>/dev/null; then
    echo "[publish-install] live check — $(printf '%.12s' "$full") is an ancestor of live $(printf '%.12s' "$live")"
    return 0
  fi
  if [ "$allow" = 1 ]; then
    echo "[publish-install] live check WAIVED: $(printf '%.12s' "$full") is not live (production runs $(printf '%.12s' "$live")) — proceeding on $waiver"
    return 0
  fi
  echo "[publish-install] ABORT: $(printf '%.12s' "$full") is not live. Production runs $(printf '%.12s' "$live"), which does not contain it." >&2
  echo "  Deploy it and run scripts/verify-deploy.sh first, then publish. To publish code" >&2
  echo "  production has never run, re-run with --allow-unverified-live (say why in the release notes)." >&2
  return 1
}
