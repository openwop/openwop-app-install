#!/usr/bin/env bash
# ADR 0863 D9 static host: behaviour test for scripts/remote-gate-wsl-provision.sh.
# Runs the provisioner as root inside a throwaway ubuntu:24.04 container with every
# system-changing command stubbed (apt-get, systemctl, docker, sshd, …), so nothing
# is installed and no network is used beyond pulling the base image. Needs Docker;
# not part of `npm run ci` (the gate hosts are not guaranteed a Docker daemon).
#
#   scripts/test-remote-gate-wsl-provision.sh
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
command -v docker >/dev/null && docker info >/dev/null 2>&1 || { echo "SKIP: no Docker daemon"; exit 0; }
IMAGE="${OPENWOP_TEST_UBUNTU_IMAGE:-ubuntu:24.04}"

TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
# The container's script, written out first: a quoted heredoc inside $( ) trips
# macOS bash 3.2 on any apostrophe in its body.
cat > "$TMP/inner.sh" <<'INNER'
set -u
S=/stubs; mkdir -p $S; T=/trace.log; : > $T
for c in apt-get useradd usermod loginctl systemctl docker ssh-keygen sshd; do
  printf '#!/bin/bash\necho "%s $*" >> /trace.log\n[ -t 0 ] || cat >/dev/null\n' "$c" > $S/$c
done
cat > $S/id <<'X'
#!/bin/bash
[ "$*" = -u ] && { echo 0; exit 0; }; [ "$*" = "-u ci" ] && { echo 1001; exit 0; }; exit 0
X
# sha256sum: REAL for the payload (the check under test), stubbed for node's tarball.
cat > $S/sha256sum <<'X'
#!/bin/bash
echo "sha256sum $*" >> /trace.log
in="$(cat)"; case "$in" in *openwop-ci*) printf '%s\n' "$in" | /usr/bin/sha256sum "$@";; *) exit 0;; esac
X
cat > $S/ssh-keygen <<'X'
#!/bin/bash
echo "ssh-keygen $*" >> /trace.log
f="${@: -1}"; echo "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcX root@fixture" > "$f.pub"; : > "$f"
X
cat > $S/ps <<'X'
#!/bin/bash
echo "${FAKE_PID1:-bash}"
X
# tar: the payload extraction is real (so the worker files land), node's is stubbed.
cat > $S/tar <<'X'
#!/bin/bash
echo "tar $*" >> /trace.log
case "$*" in *openwop-ci*) exec /usr/bin/tar "$@";; esac; exit 0
X
cat > $S/curl <<'X'
#!/bin/bash
echo "curl $*" >> /trace.log; exit 0
X
cat > $S/install <<'X'
#!/bin/bash
echo "install $*" >> /trace.log
if [ "$1" = -d ]; then for a in "$@"; do case "$a" in /*) mkdir -p "$a";; esac; done; fi
X
mkdir -p /usr/local/bin
for c in npm npx; do printf '#!/bin/bash\necho "%s $*" >> /trace.log\n[ "$1" = --version ] && echo 10.9.8\nexit 0\n' "$c" > /usr/local/bin/$c; done
chmod 755 $S/* /usr/local/bin/*
mkdir -p /etc/apt/apt.conf.d /etc/ssh/sshd_config.d /etc/systemd/system /usr/local/libexec /payload
printf 'export const x = 1;\n' > /payload/remote-gate-worker.mjs
( cd /payload && /usr/bin/tar -czf /payload.tgz remote-gate-worker.mjs )
SHA="$(/usr/bin/sha256sum /payload.tgz | cut -d' ' -f1)"
KEY='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcXFxcX gate-client'
IMG="mcr.microsoft.com/playwright@sha256:$(printf 'a%.0s' $(seq 64))"
cat > /conf <<EOF
RUNNER_ID=openwop-ci-wsl
PAYLOAD_SHA256=$SHA
PAYLOAD_TGZ=/payload.tgz
CLIENT_KEY="$KEY"
CLIENT_FROM=100.64.0.0/10
SSH_PORT=2222
PINNED_IMAGE=$IMG
PINNED_PLAYWRIGHT=1.59.1
EOF
P=/repo/scripts/remote-gate-wsl-provision.sh
run() { PATH=$S:$PATH bash $P "$@" </dev/null; }
echo "## case: systemd not PID 1"
FAKE_PID1=bash run /conf; echo "rc=$?"
echo "## case: bad config"
sed 's/^PINNED_IMAGE=.*/PINNED_IMAGE=mcr.microsoft.com\/playwright:latest/' /conf > /conf.bad
: > $T; FAKE_PID1=systemd run /conf.bad; echo "rc=$?"; echo "apt calls: $(grep -c '^apt-get' $T)"
echo "## case: first run"
: > $T; FAKE_PID1=systemd run /conf >/dev/null; echo "rc=$?"
echo "apt calls: $(grep -c '^apt-get' $T)"
echo "metadata calls: $(grep -c 'metadata.google' $T)"
echo "node download: $(grep -c 'nodejs.org' $T)"
echo "docker pull: $(grep '^docker pull' $T)"
echo "ssh.socket: $(grep -c 'disable --now ssh.socket' $T)"
echo "idle timer: $(grep -c 'openwop-ci-idle' $T)"
echo "payload kept: $([ -f /payload.tgz ] && echo yes || echo no)"
echo "worker installed: $([ -f /usr/local/libexec/openwop-ci/remote-gate-worker.mjs ] && echo yes || echo no)"
echo "authorized: $(cat /etc/ssh/authorized_keys/ci)"
echo "port: $(cat /etc/ssh/sshd_config.d/01-openwop-ci-port.conf 2>/dev/null)"
echo "trust: $(grep -o '"trust":{[^}]*}' /etc/openwop-ci/worker.json)"
echo "stamp: $(cat /var/lib/openwop-ci/provisioned-version)"
echo "## case: two machines' keys"
K2='ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAICgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo second-mac'
awk -v k2="$K2" '/^CLIENT_KEY=/{sub(/"$/, "\n" k2 "\"")} {print}' /conf > /conf.two
FAKE_PID1=systemd run /conf.two >/dev/null; echo "rc=$?"
echo "lines: $(wc -l < /etc/ssh/authorized_keys/ci | tr -d ' ')"
echo "restricted: $(grep -c '^restrict,command="/usr/local/libexec/openwop-ci-worker",from="100.64.0.0/10" ssh-ed25519 ' /etc/ssh/authorized_keys/ci)"
echo "## case: a non-ed25519 key is refused"
sed 's/^CLIENT_KEY=.*/CLIENT_KEY="ssh-rsa AAAAB3NzaC1yc2E bad"/' /conf > /conf.rsa
FAKE_PID1=systemd run /conf.rsa >/dev/null 2>&1; echo "rc=$?"
echo "still two: $(wc -l < /etc/ssh/authorized_keys/ci | tr -d ' ')"
FAKE_PID1=systemd run /conf >/dev/null
echo "## case: second run (idempotent)"
: > $T; FAKE_PID1=systemd run /conf >/dev/null; echo "rc=$?"
echo "apt calls: $(grep -c '^apt-get' $T)"
echo "sshd re-asserted: $(grep -c '^systemctl restart ssh.service' $T)"
echo "## case: SSH_PORT=22 removes the port drop-in"
sed -i 's/^SSH_PORT=.*/SSH_PORT=22/' /conf
FAKE_PID1=systemd run /conf >/dev/null; echo "rc=$?"; echo "port file: $([ -f /etc/ssh/sshd_config.d/01-openwop-ci-port.conf ] && echo present || echo absent)"
echo "## case: --force re-provisions"
: > $T; FAKE_PID1=systemd run /conf --force >/dev/null; echo "rc=$?"; echo "apt calls: $(grep -c '^apt-get' $T)"
echo "## case: payload sha mismatch refused"
sed -i "s/^PAYLOAD_SHA256=.*/PAYLOAD_SHA256=$(printf 'b%.0s' $(seq 64))/" /conf
: > $T; FAKE_PID1=systemd run /conf >/dev/null 2>&1; echo "rc=$?"
echo "worker.json policy unchanged: $(grep -c "$SHA" /etc/openwop-ci/worker.json)"
INNER
out="$(docker run --rm -i -v "$ROOT/scripts:/repo/scripts:ro" "$IMAGE" bash -s < "$TMP/inner.sh" 2>&1)" || true

fails=0
expect() { # expect <description> <grep -E pattern>
  if grep -qE -- "$2" <<<"$out"; then echo "ok   - $1"; else echo "FAIL - $1 (wanted /$2/)"; fails=$((fails + 1)); fi
}
section() { awk -v s="## case: $1" '$0 == s {p=1; next} /^## case:/ {p=0} p' <<<"$out"; }
expect_in() { # expect_in <case> <description> <pattern>
  if section "$1" | grep -qE -- "$3"; then echo "ok   - $1: $2"; else echo "FAIL - $1: $2 (wanted /$3/)"; fails=$((fails + 1)); fi
}
expect_in "systemd not PID 1" "refuses, exit 1" '^rc=1$'
expect_in "systemd not PID 1" "prints the /etc/wsl.conf fix" '^    systemd=true$'
expect_in "systemd not PID 1" "names wsl.exe --shutdown" 'wsl.exe --shutdown'
expect_in "bad config" "an undigested image is refused" 'PINNED_IMAGE: an image pinned by digest'
expect_in "bad config" "before any package install" '^apt calls: 0$'
expect_in "first run" "succeeds" '^rc=0$'
expect_in "first run" "installs packages" '^apt calls: [1-9]'
expect_in "first run" "reads NO GCE metadata" '^metadata calls: 0$'
expect_in "first run" "installs the pinned node" '^node download: 1$'
expect_in "first run" "pulls the pinned renderer by digest" '^docker pull: docker pull -q mcr.microsoft.com/playwright@sha256:a{64}$'
expect_in "first run" "runs sshd as a plain service" '^ssh.socket: 1$'
expect_in "first run" "installs no idle poweroff" '^idle timer: 0$'
expect_in "first run" "copies the operator's payload, never consumes it" '^payload kept: yes$'
expect_in "first run" "installs the payload's files" '^worker installed: yes$'
expect_in "first run" "one key, forced command, configured source range" '^authorized: restrict,command="/usr/local/libexec/openwop-ci-worker",from="100.64.0.0/10" ssh-ed25519 AAAA'
expect_in "first run" "honours SSH_PORT" '^port: Port 2222$'
expect_in "first run" "worker trust is the configured runner + policy pin" '^trust: "trust":\{"runnerId":"openwop-ci-wsl","policySha256":"[a-f0-9]{64}"\}$'
expect_in "two machines' keys" "succeeds" '^rc=0$'
expect_in "two machines' keys" "one line per machine" '^lines: 2$'
expect_in "two machines' keys" "each with the forced command and source range" '^restricted: 2$'
expect_in "a non-ed25519 key is refused" "fails" '^rc=[1-9]'
expect_in "a non-ed25519 key is refused" "leaves the previous keys" '^still two: 2$'
expect_in "second run (idempotent)" "succeeds" '^rc=0$'
expect_in "second run (idempotent)" "skips the slow steps" '^apt calls: 0$'
expect_in "second run (idempotent)" "re-asserts sshd" '^sshd re-asserted: 1$'
expect_in "SSH_PORT=22 removes the port drop-in" "port drop-in removed" '^port file: absent$'
expect_in "--force re-provisions" "re-runs the slow steps" '^apt calls: [1-9]'
expect_in "payload sha mismatch refused" "fails" '^rc=[1-9]'
expect_in "payload sha mismatch refused" "leaves the old worker trust in place" '^worker.json policy unchanged: 1$'
if [ "$fails" -ne 0 ]; then echo "--- container output ---"; echo "$out"; echo "$fails check(s) failed"; exit 1; fi
echo "all checks passed"
