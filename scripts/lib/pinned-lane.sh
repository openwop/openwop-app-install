# shellcheck shell=bash
# ADR 1210 D1 — find or start the pinned visual lane: the version-pinned Playwright
# image's run-server (frontend/react/e2e/pinned-browser.json), whose browser renders
# the `-pinned` visual baselines. Sourced by scripts/ci.sh (the e2e lane),
# scripts/e2e-pinned-lane.sh (the command a person runs) and
# scripts/e2e-pinned-baselines.sh (the generator: one documented `docker run`).
# Tested by scripts/test-pinned-visual-lane.sh against a stub docker and probe.
#
#   pinned_lane_resolve ROOT
#     On success: PINNED_LANE_WS=ws://127.0.0.1:<port>/ and PINNED_LANE_HOW
#     (env | found <name> | started <name>), status 0.
#     Otherwise: PINNED_LANE_BLOCKED holds ONE line naming the cause, status 1.
#     Never stops, restarts or removes a container. A container it starts is left
#     running for the next gate (stop it with `docker rm -f <name>`).
#
# Order: an explicit OPENWOP_E2E_PINNED_WS is honoured verbatim (probed, never
# replaced); else a running `owci-pinned-*` container on the pinned image digest
# that answers as the pinned browser; else start one, if Docker is there.
#
# Knobs: OPENWOP_E2E_PINNED_NAME (the name a started container gets; default
# owci-pinned-<short hostname>), OPENWOP_E2E_PINNED_START_TIMEOUT_S (default 300:
# a cold start pulls the image and the Playwright package), OPENWOP_E2E_PINNED_POLL_S
# (default 3), OPENWOP_PINNED_PROBE (test seam: a command run as `<cmd> <ws>` that
# prints the connected browser's version).

PINNED_LANE_START_HINT='start it: bash scripts/e2e-pinned-lane.sh (or skip the visual lane on purpose: OPENWOP_CI_E2E_VISUAL=0)'

pinned_lane_pin() { # ROOT FIELD
  node -e "process.stdout.write(String(require(process.argv[1])[process.argv[2]] ?? ''))" \
    "$1/frontend/react/e2e/pinned-browser.json" "$2"
}

# The one documented start recipe (the generator uses it too).
pinned_lane_docker_run() { # ROOT NAME HOST_PORT [extra docker-run flags…]
  local root="$1" name="$2" port="$3"; shift 3
  local image digest pw
  image="$(pinned_lane_pin "$root" image)"; digest="$(pinned_lane_pin "$root" digest)"; pw="$(pinned_lane_pin "$root" playwright)"
  docker run -d "$@" --name "$name" --platform linux/amd64 --init -p "127.0.0.1:$port:3000" "${image%%:*}@$digest" \
    /bin/sh -c "cd /tmp && npx -y playwright@$pw run-server --port 3000 --host 0.0.0.0"
}

# Prints the connected browser's version, or the connect error on stderr.
pinned_lane_probe() { # ROOT WS
  if [ -n "${OPENWOP_PINNED_PROBE:-}" ]; then $OPENWOP_PINNED_PROBE "$2"; return; fi
  ( cd "$1/frontend/react" && node -e "
      const { chromium } = require('@playwright/test');
      chromium.connect(process.argv[1], { timeout: 15000 })
        .then(async (b) => { process.stdout.write(b.version()); await b.close(); })
        .catch((e) => { process.stderr.write(String(e && e.message || e).split('\n')[0]); process.exit(1); });" "$2" )
}

# 0 when WS answers as the pinned browser; else sets _pl_err.
_pl_check() { # ROOT WS WANT
  local got rc=0
  got="$(pinned_lane_probe "$1" "$2" 2>"${_pl_tmp:-/dev/null}")" || rc=$?
  if [ "$rc" != 0 ]; then
    _pl_err="no browser answers at $2 ($(head -c 200 "${_pl_tmp:-/dev/null}" 2>/dev/null | tr '\n' ' '))"; return 1
  fi
  if [ "$got" != "$3" ]; then
    _pl_err="the browser at $2 is $got, not the pinned $3 (frontend/react/e2e/pinned-browser.json)"; return 1
  fi
}

pinned_lane_resolve() { # ROOT
  local root="$1" want image digest ref name port line cname cimage cports deadline
  PINNED_LANE_WS=""; PINNED_LANE_HOW=""; PINNED_LANE_BLOCKED=""
  _pl_tmp="$(mktemp "${TMPDIR:-/tmp}/pinned-lane.XXXXXX")"
  want="$(pinned_lane_pin "$root" browserVersion)"; image="$(pinned_lane_pin "$root" image)"; digest="$(pinned_lane_pin "$root" digest)"
  ref="${image%%:*}@$digest"
  if [ -z "$want" ] || [ -z "$digest" ]; then
    PINNED_LANE_BLOCKED="frontend/react/e2e/pinned-browser.json names no pinned browser"; rm -f "$_pl_tmp"; return 1
  fi

  # 1. An explicit endpoint is honoured verbatim: probed, never swapped for another.
  if [ -n "${OPENWOP_E2E_PINNED_WS:-}" ]; then
    if _pl_check "$root" "$OPENWOP_E2E_PINNED_WS" "$want"; then
      PINNED_LANE_WS="$OPENWOP_E2E_PINNED_WS"; PINNED_LANE_HOW="env"; rm -f "$_pl_tmp"; return 0
    fi
    PINNED_LANE_BLOCKED="OPENWOP_E2E_PINNED_WS is set but $_pl_err"; rm -f "$_pl_tmp"; return 1
  fi

  if ! command -v docker >/dev/null 2>&1; then
    PINNED_LANE_BLOCKED="Docker is not installed (the pinned browser runs in $ref)"; rm -f "$_pl_tmp"; return 1
  fi
  if ! docker info >/dev/null 2>&1; then
    PINNED_LANE_BLOCKED="Docker is installed but its daemon is not answering (start Docker Desktop)"; rm -f "$_pl_tmp"; return 1
  fi

  # 2. A running owci-pinned-* container on the pinned digest. Numbered names are the
  # generator's own throwaway containers (owci-pinned-$$), removed when it exits.
  local found_err=""
  while IFS='|' read -r cname cimage cports; do
    case "$cname" in owci-pinned-*) ;; *) continue ;; esac
    [[ "$cname" =~ ^owci-pinned-[0-9]+$ ]] && continue
    # `docker ps` shows a digest-pinned image WITHOUT its digest
    # ("mcr.microsoft.com/playwright"), so the digest is read from the container.
    cimage="$(docker inspect --format '{{.Config.Image}}' "$cname" 2>/dev/null)" || continue
    [ "$cimage" = "$ref" ] || continue
    port="$(printf '%s' "$cports" | sed -nE 's/.*:([0-9]+)->3000\/tcp.*/\1/p' | head -1)"
    [ -n "$port" ] || continue
    if _pl_check "$root" "ws://127.0.0.1:$port/" "$want"; then
      PINNED_LANE_WS="ws://127.0.0.1:$port/"; PINNED_LANE_HOW="found $cname"; rm -f "$_pl_tmp"; return 0
    fi
    found_err="container $cname: $_pl_err"
  done < <(docker ps --format '{{.Names}}|{{.Image}}|{{.Ports}}' 2>/dev/null)
  if [ -n "$found_err" ]; then
    PINNED_LANE_BLOCKED="$found_err"; rm -f "$_pl_tmp"; return 1
  fi

  # 3. Start one.
  name="${OPENWOP_E2E_PINNED_NAME:-owci-pinned-$(hostname -s 2>/dev/null | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9-')}"
  if docker ps -a --format '{{.Names}}' 2>/dev/null | grep -qx "$name"; then
    PINNED_LANE_BLOCKED="a container named $name exists but is not a running pinned browser on $ref (inspect it; remove it with: docker rm -f $name)"
    rm -f "$_pl_tmp"; return 1
  fi
  if ! declare -F gate_pick_free_port >/dev/null; then . "$root/scripts/lib/gate-ports.sh"; fi
  port="$(gate_pick_free_port 3200)" || { PINNED_LANE_BLOCKED="no free port in 3200-3240 for the pinned browser"; rm -f "$_pl_tmp"; return 1; }
  echo "  pinned visual lane: starting $name ($ref) on 127.0.0.1:$port; it stays running for the next gate" >&2
  if ! line="$(pinned_lane_docker_run "$root" "$name" "$port" --rm 2>&1)"; then
    PINNED_LANE_BLOCKED="docker run $ref failed: $(printf '%s' "$line" | tail -1)"; rm -f "$_pl_tmp"; return 1
  fi
  deadline=$(( $(date +%s) + ${OPENWOP_E2E_PINNED_START_TIMEOUT_S:-300} ))
  while :; do
    if _pl_check "$root" "ws://127.0.0.1:$port/" "$want"; then
      PINNED_LANE_WS="ws://127.0.0.1:$port/"; PINNED_LANE_HOW="started $name"; rm -f "$_pl_tmp"; return 0
    fi
    [ "$(date +%s)" -lt "$deadline" ] || break
    sleep "${OPENWOP_E2E_PINNED_POLL_S:-3}"
  done
  PINNED_LANE_BLOCKED="started $name but within ${OPENWOP_E2E_PINNED_START_TIMEOUT_S:-300}s $_pl_err (docker logs $name)"
  rm -f "$_pl_tmp"; return 1
}
