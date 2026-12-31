#!/bin/bash
# ADR 0863 D9 static host (2026-12-08): provision a FIXED, always-on Linux host —
# the user's Windows PC under WSL2 Ubuntu 24.04 with systemd — as a remote gate
# worker. Same worker as the GCE VM: it sources scripts/remote-gate-vm-startup.sh
# for its owci_* steps (pinned node + sha, npm 10.9.8, Playwright OS deps, the `ci`
# user with linger, the pinned Playwright docker server, the payload by sha, sshd
# hardening), so the two hosts cannot drift. What differs from the VM:
#   - inputs come from a local config file, not GCE metadata;
#   - no idle poweroff (the host is always on) and no guest attribute: the host key
#     is printed here, for the operator to pin on each Mac;
#   - sshd runs as a plain service (Ubuntu 24.04's ssh.socket is disabled) so the
#     configured Port is honoured.
#
#   sudo scripts/remote-gate-wsl-provision.sh <config-file> [--force]
#
# Config (a shell file of KEY=value lines; none of it is a secret):
#   RUNNER_ID=openwop-ci-wsl             runner identity; each Mac's runner.json runnerId
#   PAYLOAD_SHA256=<64 hex>              the policy pin (remote_gate_payload's sha256)
#   PAYLOAD_TGZ=/abs/payload.tgz         the reviewed payload, OR
#   PAYLOAD_COMMIT=<sha>                 build it from this checkout at that commit
#   CLIENT_KEY="ssh-ed25519 AAAA…"       the gate clients' PUBLIC keys, one per line (one per machine)
#   CLIENT_FROM=100.64.0.0/10            source range sshd accepts it from (Tailscale CGNAT
#                                        by default; your LAN /24 for plain LAN SSH)
#   SSH_PORT=22                          sshd port (2222 when WSL shares Windows' ports)
#   PINNED_IMAGE=<image@sha256:…>        from frontend/react/e2e/pinned-browser.json
#   PINNED_PLAYWRIGHT=<version>          likewise
#
# Idempotent: re-running with the same config and payload re-asserts sshd and the
# services and skips the slow steps; a new payload sha (or --force) re-provisions.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="${1:-}"; FORCE="${2:-}"
die() { echo "remote-gate-wsl-provision: $*" >&2; exit 1; }
[ -n "$CONF" ] && [ -f "$CONF" ] || die "usage: sudo $0 <config-file> [--force]"
[ "$(id -u)" = 0 ] || die "run as root (sudo)"

# systemd must be PID 1: the worker launches gates with `systemd-run --user`, and
# the renderer, recovery and sshd are units.
if [ "$(ps -p 1 -o comm= 2>/dev/null | tr -d ' ')" != systemd ]; then
  cat >&2 <<'EOF'
remote-gate-wsl-provision: systemd is not PID 1 in this distro.
  Fix: put these lines in /etc/wsl.conf (inside WSL):

    [boot]
    systemd=true

  then, from Windows PowerShell:   wsl.exe --shutdown
  reopen the distro, and re-run this script.
EOF
  exit 1
fi
grep -qi microsoft /proc/sys/kernel/osrelease 2>/dev/null \
  || echo "remote-gate-wsl-provision: note: this does not look like WSL; continuing (any systemd Linux host works)" >&2

RUNNER_ID="" PAYLOAD_SHA256="" PAYLOAD_TGZ="" PAYLOAD_COMMIT="" CLIENT_KEY="" CLIENT_FROM="100.64.0.0/10"
SSH_PORT=22 PINNED_IMAGE="" PINNED_PLAYWRIGHT=""
# shellcheck disable=SC1090
. "$CONF"
RUNNER_ID="${RUNNER_ID:-openwop-ci-wsl}"
[[ "$RUNNER_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]] || die "RUNNER_ID: letters, digits, . _ - (max 64)"
[[ "$PAYLOAD_SHA256" =~ ^[a-f0-9]{64}$ ]] || die "PAYLOAD_SHA256: 64 lowercase hex"
[[ "$CLIENT_KEY" =~ ^ssh-ed25519\ [A-Za-z0-9+/]+=*( [^\"]*)?$ ]] || die "CLIENT_KEY: ssh-ed25519 public keys, one per line"
[[ "$CLIENT_FROM" =~ ^[0-9a-fA-F.:/,]+$ ]] || die "CLIENT_FROM: CIDR list, e.g. 100.64.0.0/10"
[[ "$SSH_PORT" =~ ^[0-9]{1,5}$ ]] && [ "$SSH_PORT" -ge 1 ] && [ "$SSH_PORT" -le 65535 ] || die "SSH_PORT"
[[ "$PINNED_IMAGE" =~ @sha256:[a-f0-9]{64}$ ]] || die "PINNED_IMAGE: an image pinned by digest (…@sha256:…)"
[[ "$PINNED_PLAYWRIGHT" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "PINNED_PLAYWRIGHT: a version, e.g. 1.59.1"
if [ -n "$PAYLOAD_TGZ" ]; then [ -f "$PAYLOAD_TGZ" ] || die "PAYLOAD_TGZ $PAYLOAD_TGZ: no such file"
elif [ -z "$PAYLOAD_COMMIT" ]; then die "set PAYLOAD_TGZ or PAYLOAD_COMMIT"; fi

# The shared steps, functions only (the VM's GCE main does not run).
# shellcheck source=remote-gate-vm-startup.sh
OPENWOP_CI_PROVISION_LIB=1 . "$HERE/remote-gate-vm-startup.sh"

STATE=/var/lib/openwop-ci
PROVISION_VERSION=1
KEY="wsl-$PROVISION_VERSION:$PAYLOAD_SHA256:$PINNED_IMAGE:$PINNED_PLAYWRIGHT:$RUNNER_ID"
if [ "$FORCE" = --force ] || [ "$(cat $STATE/provisioned-version 2>/dev/null)" != "$KEY" ]; then
  owci_install_base_packages
  # Node is pinned by sha; skip the download when the pinned version is already there.
  if [ "$(/usr/local/bin/node --version 2>/dev/null)" != "v$NODE_VERSION" ] \
     || [ "$(/usr/local/bin/npm --version 2>/dev/null)" != 10.9.8 ]; then owci_install_node; fi
  owci_install_playwright_deps
  systemctl enable --now docker.service
  owci_create_ci_user

  # The payload, by sha. A tgz the operator supplied is copied, never consumed.
  TMP_TGZ="$(mktemp /tmp/openwop-ci.XXXXXX.tgz)"
  if [ -n "$PAYLOAD_TGZ" ]; then cp "$PAYLOAD_TGZ" "$TMP_TGZ"
  else
    # shellcheck source=lib/remote-gate-payload.sh
    . "$HERE/lib/remote-gate-payload.sh"
    REPO="$(cd "$HERE/.." && pwd)"
    # Root reading a checkout another user owns: git refuses it unless that one
    # directory is marked safe (command-scope config, nothing written to disk).
    PATH=/usr/local/bin:$PATH GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0="$REPO" \
      remote_gate_payload "$REPO" "$PAYLOAD_COMMIT" "$TMP_TGZ" >/dev/null
  fi
  owci_install_payload "$TMP_TGZ" "$PAYLOAD_SHA256"

  owci_install_pwserver "$PINNED_IMAGE" "$PINNED_PLAYWRIGHT"
  owci_write_worker_json "$RUNNER_ID" "$PAYLOAD_SHA256"
  owci_write_recover_unit
  systemctl daemon-reload
  systemctl enable openwop-ci-recover.service
  install -d -m 700 $STATE && echo "$KEY" > $STATE/provisioned-version
fi

# Every run: one key, one forced command, one source range; sshd as a plain service.
owci_write_sshd "$CLIENT_FROM" "$CLIENT_KEY"
if [ "$SSH_PORT" = 22 ]; then rm -f /etc/ssh/sshd_config.d/01-openwop-ci-port.conf
else printf 'Port %s\n' "$SSH_PORT" > /etc/ssh/sshd_config.d/01-openwop-ci-port.conf; fi
sshd -t
systemctl disable --now ssh.socket 2>/dev/null || true
systemctl enable ssh.service
systemctl restart ssh.service
systemctl is-active --quiet openwop-ci-pwserver.service || systemctl restart openwop-ci-pwserver.service

HOSTKEY="$(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
cat <<EOF

remote-gate-wsl-provision: done (runner $RUNNER_ID, payload ${PAYLOAD_SHA256:0:12}, sshd port $SSH_PORT).
On each Mac, ~/.config/openwop-ci/runner.json needs:
  "runnerId":      "$RUNNER_ID"
  "policySha256":  "$PAYLOAD_SHA256"
  "publicHostKey": "$HOSTKEY"
  "staticHost":    "ci@<this host's tailscale or LAN name>:$SSH_PORT"
Check the host key out of band before you pin it (docs/remote-gate-windows-setup.md).
EOF
