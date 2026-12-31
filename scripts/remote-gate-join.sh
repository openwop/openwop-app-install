#!/usr/bin/env bash
# ADR 0863 D9 — add a machine to the remote gate VM, or take one off.
#
#   On a machine that already gates on the VM:
#     scripts/remote-gate-join.sh invite
#       prints one line of public values (project, zone, instance, runner id,
#       policy pin, the VM's host key). Nothing in it is a secret.
#
#   On the joining machine, in a checkout of this repo:
#     scripts/remote-gate-join.sh client <invite> [<commit>]
#       mints ~/.config/openwop-ci/id_ed25519 HERE (a key never moves between
#       machines), writes runner.json, installs the pinned controller, and prints
#       the public key to authorize. The controller comes from the VM's own
#       openwop-ci-install-b64 metadata (read with this machine's release gcloud
#       login), checked against the policy pin, so it is exactly what the VM runs;
#       with <commit> it is built from that commit instead.
#
#   On a machine with an admin gcloud login (compute.instances.setMetadata):
#     scripts/remote-gate-join.sh authorize '<ssh-ed25519 public key line>'
#     scripts/remote-gate-join.sh revoke '<key, or its trailing comment>'
#     scripts/remote-gate-join.sh list
#       edits the VM's openwop-ci-client-key metadata (one key per line). The
#       VM reads it at its next boot; it powers itself off when idle, so that is
#       usually within the hour.
#
# The machine also needs IAM to start the VM and tunnel to it. Every release
# machine deploys as the same deploy service account, which already holds both.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONF="${OPENWOP_CI_CONFIG_DIR:-$HOME/.config/openwop-ci}"
ADMIN_CONFIG="${OPENWOP_CI_ADMIN_CONFIG:-default}"
MULTI_KEY_MARKER='one per line, one per machine'
die() { echo "remote-gate-join: $*" >&2; exit 1; }

runner_field() { node -e "const r=require(process.argv[1]);process.stdout.write(String(r[process.argv[2]]??''))" "$CONF/runner.json" "$1"; }
admin_gcloud() { CLOUDSDK_ACTIVE_CONFIG_NAME="$ADMIN_CONFIG" gcloud "$@"; }
# bash 3.2 (macOS /bin/bash) has no mapfile: pass the VM as three words.
vm() { admin_gcloud compute instances "$1" "$(runner_field instance)" --zone "$(runner_field zone)" --project "$(runner_field project)" "${@:2}"; }
current_keys() {
  vm describe --format=json \
    | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const i=(JSON.parse(s).metadata?.items)||[];const k=i.find(x=>x.key===process.argv[1]);process.stdout.write(k?k.value:'')})" "$1"
}
set_keys() {
  local f; f="$(mktemp)"
  printf '%s\n' "$1" | grep -v '^[[:space:]]*$' > "$f" || true
  [ -s "$f" ] || { rm -f "$f"; die "refusing to leave the VM with no client key (it would refuse every gate)"; }
  vm add-metadata --metadata-from-file "openwop-ci-client-key=$f" >/dev/null; rm -f "$f"
  echo "VM client keys now: $(wc -l < "$f" | tr -d ' ') (read at the VM's next boot)"
}
valid_key() { [[ "$1" =~ ^ssh-ed25519\ [A-Za-z0-9+/]+=*(\ [^\"]*)?$ ]]; }

case "${1:-}" in
  invite)
    [ -f "$CONF/runner.json" ] || die "no $CONF/runner.json on this machine"
    node -e "const r=require(process.argv[1]);const o={};for(const k of ['project','zone','instance','runnerId','policySha256','publicHostKey'])o[k]=r[k];process.stdout.write(Buffer.from(JSON.stringify(o)).toString('base64')+'\n')" "$CONF/runner.json"
    ;;
  client)
    INVITE="${2:?usage: remote-gate-join.sh client <invite> [<commit>]}"; COMMIT="${3:-origin/main}"
    mkdir -p "$CONF" && chmod 700 "$CONF"
    if [ ! -f "$CONF/id_ed25519" ]; then
      ssh-keygen -q -t ed25519 -N '' -C "openwop-ci@$(scutil --get HostName 2>/dev/null || hostname -s)" -f "$CONF/id_ed25519"
    fi
    chmod 600 "$CONF/id_ed25519"
    NEW="$(node -e "const o=JSON.parse(Buffer.from(process.argv[1],'base64').toString());for(const k of ['project','zone','instance','runnerId','policySha256','publicHostKey'])if(typeof o[k]!=='string'||!o[k])throw new Error('invite is missing '+k);if(!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}$/.test(o.publicHostKey))throw new Error('host key is not ssh-ed25519');o.identityFile=process.argv[2];process.stdout.write(JSON.stringify(o,null,2)+'\n')" "$INVITE" "$CONF/id_ed25519")"
    if [ -f "$CONF/runner.json" ] && ! diff -q <(printf '%s' "$NEW") "$CONF/runner.json" >/dev/null; then
      cp "$CONF/runner.json" "$CONF/runner.json.bak.$(date +%s)"
    fi
    printf '%s' "$NEW" > "$CONF/runner.json"; chmod 600 "$CONF/runner.json"
    if [ -n "${3:-}" ]; then
      git -C "$ROOT" fetch -q origin 2>/dev/null || true
      bash "$ROOT/scripts/remote-gate-install-controller.sh" "$(git -C "$ROOT" rev-parse "$COMMIT")"
    else
      PIN="$(runner_field policySha256)"; TMP="$(mktemp -d)"
      gcloud compute instances describe "$(runner_field instance)" --zone "$(runner_field zone)" --project "$(runner_field project)" --format=json \
        | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const k=(JSON.parse(s).metadata?.items||[]).find(x=>x.key==='openwop-ci-install-b64');if(!k)process.exit(3);process.stdout.write(Buffer.from(k.value,'base64'))})" > "$TMP/payload.tgz" \
        || { rm -rf "$TMP"; die "could not read the VM's payload (this machine's gcloud login needs compute.instances.get on the VM)"; }
      SHA="$(shasum -a 256 "$TMP/payload.tgz" | cut -d' ' -f1)"
      [ "$SHA" = "$PIN" ] || { rm -rf "$TMP"; die "the VM's payload is ${SHA:0:12}, but the invite pins ${PIN:0:12}; get a fresh invite"; }
      DEST="$CONF/install/$SHA"; mkdir -p "$CONF/install" && chmod 700 "$CONF/install"
      rm -rf "$DEST.new"; mkdir -m 700 "$DEST.new"; tar -xzf "$TMP/payload.tgz" -C "$DEST.new"; rm -rf "$DEST"; mv "$DEST.new" "$DEST"; rm -rf "$TMP"
      echo "installed the remote-gate controller ${SHA:0:12} (the VM's own payload) at $DEST"
    fi
    echo "authorize this machine from an admin machine with:"
    echo "  scripts/remote-gate-join.sh authorize '$(cat "$CONF/id_ed25519.pub")'"
    ;;
  authorize)
    KEY="${2:?usage: remote-gate-join.sh authorize '<ssh-ed25519 key line>'}"
    valid_key "$KEY" || die "not one ssh-ed25519 public key line"
    # The startup script that predates one-key-per-machine wrote a second line
    # WITHOUT its forced command. Never add a key until the VM runs the new one.
    current_keys startup-script | grep -qF "$MULTI_KEY_MARKER" || die "the VM's startup script predates one key per machine; update its startup-script metadata first"
    CUR="$(current_keys openwop-ci-client-key)"
    BODY="$(printf '%s' "$KEY" | awk '{print $2}')"
    if printf '%s\n' "$CUR" | awk '{print $2}' | grep -qxF "$BODY"; then echo "already authorized"; exit 0; fi
    set_keys "$(printf '%s\n%s' "$CUR" "$KEY")"
    ;;
  revoke)
    WHAT="${2:?usage: remote-gate-join.sh revoke '<key or comment>'}"
    CUR="$(current_keys openwop-ci-client-key)"
    KEEP="$(printf '%s\n' "$CUR" | grep -vF -- "$WHAT" || true)"
    [ "$KEEP" != "$CUR" ] || die "no client key matches"
    set_keys "$KEEP"
    ;;
  list)
    current_keys openwop-ci-client-key | awk 'NF {print $1, substr($2,1,12)"…", $3}'
    ;;
  *) sed -n '2,24p' "$0"; exit 2 ;;
esac
