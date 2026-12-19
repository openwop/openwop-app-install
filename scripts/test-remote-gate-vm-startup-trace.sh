#!/usr/bin/env bash
# ADR 0863 D9 static host: the GCE startup script's behaviour must not move when
# the owci_* steps it shares with remote-gate-wsl-provision.sh are edited.
#
#   scripts/test-remote-gate-vm-startup-trace.sh [<base-ref>]   (default origin/main)
#
# Runs scripts/remote-gate-vm-startup.sh at <base-ref> and in the working tree, each
# as root in a throwaway ubuntu:24.04 container with every system command stubbed
# (metadata served by a fake curl), and compares the recorded command sequence and
# every file written. Metadata READS are compared as a set, not in order: argument
# evaluation may move a side-effect-free read ahead of its consumer. Needs Docker;
# not part of `npm run ci`. An intended GCE change shows here as a diff to review.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BASE="${1:-origin/main}"
command -v docker >/dev/null && docker info >/dev/null 2>&1 || { echo "SKIP: no Docker daemon"; exit 0; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
git -C "$ROOT" show "$BASE:scripts/remote-gate-vm-startup.sh" > "$TMP/old.sh"
cp "$ROOT/scripts/remote-gate-vm-startup.sh" "$TMP/new.sh"
cat > "$TMP/harness.sh" <<'HARNESS'
# Runs one startup script under command stubs, as root in a throwaway container.
set -u
S=/stubs; mkdir -p $S /usr/local/bin
for c in apt-get sha256sum tar useradd usermod loginctl systemctl docker ssh-keygen sshd install; do
  printf '#!/bin/bash\necho "%s $*" >> /trace.log\n[ -t 0 ] || cat >/dev/null\n' "$c" > $S/$c
done
# install -d: also create the dirs so later redirections land.
cat >> $S/install <<'X'
if [ "$1" = -d ]; then for a in "$@"; do case "$a" in /*) mkdir -p "$a";; esac; done; fi
X
cat > $S/id <<'X'
#!/bin/bash
echo "id $*" >> /trace.log; [ "$1" = -u ] && echo 1001; exit 0
X
cat > $S/curl <<'X'
#!/bin/bash
echo "curl $*" >> /trace.log
for a in "$@"; do case "$a" in */attributes/*) k=${a##*/}; case $k in
  openwop-ci-install-b64) printf 'cGF5bG9hZAo=';; openwop-ci-install-sha) printf 'deadbeef';;
  *) printf 'val-%s' "$k";; esac; exit 0;; esac; done
for a in "$@"; do case "$a" in -fsSLo) :;; esac; done; exit 0
X
for c in npm npx; do printf '#!/bin/bash\necho "%s $*" >> /trace.log\n[ "$1" = --version ] && echo 10.9.8\nexit 0\n' "/usr/local/bin/$c" > /usr/local/bin/$c; done
chmod 755 $S/* /usr/local/bin/*
mkdir -p /etc/apt/apt.conf.d /etc/ssh/sshd_config.d /etc/systemd/system /usr/local/sbin /usr/local/libexec
PATH=$S:$PATH bash "$1"; echo "exit=$?" >> /trace.log
cd / && for f in $(find /etc/apt/apt.conf.d/20auto-upgrades /etc/ssh/authorized_keys /etc/ssh/sshd_config.d /etc/systemd/system /etc/openwop-ci /usr/local/sbin /usr/local/libexec /var/lib/openwop-ci -type f 2>/dev/null | sort); do echo "== $f $(stat -c %a $f)"; cat $f; done >> /trace.log
cat /trace.log
HARNESS
for v in old new; do
  docker run --rm -v "$TMP:/w:ro" "${OPENWOP_TEST_UBUNTU_IMAGE:-ubuntu:24.04}" bash /w/harness.sh "/w/$v.sh" > "$TMP/$v.trace" 2>/dev/null
done
reads() { grep '^curl -fsS -H' "$1" | sort; }
rest() { grep -v '^curl -fsS -H' "$1"; }
grep -q '^exit=0$' "$TMP/old.trace" || { echo "FAIL: the base script did not complete under the stubs"; tail -5 "$TMP/old.trace"; exit 1; }
if diff -u <(rest "$TMP/old.trace") <(rest "$TMP/new.trace") && diff -u <(reads "$TMP/old.trace") <(reads "$TMP/new.trace"); then
  echo "ok - remote-gate-vm-startup.sh: same commands, same order, same files as $BASE ($(grep -c . "$TMP/new.trace") trace lines)"
else
  echo "FAIL - remote-gate-vm-startup.sh behaves differently from $BASE (diff above)"; exit 1
fi
