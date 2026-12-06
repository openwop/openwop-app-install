#!/usr/bin/env bash
# Behaviour test for scripts/lib/firebase-identity.sh (ADR 1166 D11).
#
# The helper exists because firebase-tools prefers a signed-in USER over ADC, and
# refuses an `--account <service-account>` outright. Both behaviours were
# measured; both are asserted here, because the failure they cause lands AFTER
# the backend half has shipped (2026-11-27: the backend went to 100% and the
# frontend refused with "Account … not found").
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/fbident.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

pass=0; fail=0
ok()  { printf '  \033[32m✓\033[0m %s\n' "$1"; pass=$((pass+1)); }
bad() { printf '  \033[31m✗\033[0m %s\n' "$1"; fail=$((fail+1)); }

# A fake `firebase` that reports what it was given, so the test reads the
# environment the real CLI would have seen.
mkdir -p "$TMP/bin"
cat > "$TMP/bin/firebase" <<'EOF'
#!/usr/bin/env bash
printf 'HOME=%s|CFG=%s|ARGS=%s\n' "$HOME" "${CLOUDSDK_ACTIVE_CONFIG_NAME:-<unset>}" "$*"
exit "${FAKE_FB_RC:-0}"
EOF
chmod +x "$TMP/bin/firebase"
PATH="$TMP/bin:$PATH"; export PATH

export OPENWOP_FIREBASE_HOME="$TMP/fbhome"
# shellcheck disable=SC1091
. "$ROOT/scripts/lib/firebase-identity.sh"

echo "firebase identity: the key is honoured, and a signed-in user never wins silently"

# 1. No key configured: firebase runs exactly as it would by hand — real HOME,
#    ambient gcloud configuration intact.
out=$( ( unset GOOGLE_APPLICATION_CREDENTIALS; export CLOUDSDK_ACTIVE_CONFIG_NAME=openwop-dev; openwop_firebase projects:list ) )
case "$out" in
  "HOME=$HOME|CFG=openwop-dev|ARGS=projects:list") ok "no key: runs as the ambient CLI (real HOME, config intact)" ;;
  *) bad "no key: runs as the ambient CLI — got $out" ;;
esac

# 2. A key configured: the isolated HOME is used, so firebase finds no user and
#    falls through to ADC. The ambient gcloud config must not leak in either —
#    it is what makes the CLI look for an account that does not exist.
out=$(GOOGLE_APPLICATION_CREDENTIALS=/tmp/key.json CLOUDSDK_ACTIVE_CONFIG_NAME=openwop-dev \
      openwop_firebase deploy --only hosting:app)
case "$out" in
  "HOME=$TMP/fbhome|CFG=<unset>|ARGS=deploy --only hosting:app") ok "key: isolated HOME, no gcloud config, args passed through" ;;
  *) bad "key: isolated HOME/args — got $out" ;;
esac

# 3. The home directory is created, not merely named.
[ -d "$TMP/fbhome" ] && ok "the isolated home directory is created" || bad "the isolated home directory is created"

# 4. The override is honoured (a machine may want one home shared by every repo).
out=$(OPENWOP_FIREBASE_HOME="$TMP/elsewhere" GOOGLE_APPLICATION_CREDENTIALS=/tmp/key.json \
      openwop_firebase hosting:sites:list)
case "$out" in
  "HOME=$TMP/elsewhere|CFG=<unset>|ARGS=hosting:sites:list") ok "OPENWOP_FIREBASE_HOME is honoured" ;;
  *) bad "OPENWOP_FIREBASE_HOME is honoured — got $out" ;;
esac

# 5. Exit status is the CLI's, not the wrapper's.
FAKE_FB_RC=3 GOOGLE_APPLICATION_CREDENTIALS=/tmp/key.json openwop_firebase deploy >/dev/null
[ $? -eq 3 ] && ok "the CLI exit code passes through" || bad "the CLI exit code passes through"

# 6. Structural: neither deploy.sh nor preflight may hand firebase an --account
#    when a key is configured — that is the exact refusal of 2026-11-27. The
#    guard is what makes the flag conditional, so it must exist in both.
for f in scripts/deploy.sh scripts/preflight-deploy.sh; do
  if grep -qE 'GOOGLE_APPLICATION_CREDENTIALS' "$ROOT/$f" && grep -q 'firebase-identity.sh' "$ROOT/$f"; then
    ok "$f uses the shared identity helper"
  else
    bad "$f uses the shared identity helper"
  fi
done
if grep -q '"${FB_DEPLOY_ARGS\[@\]}"' "$ROOT/scripts/deploy.sh" ; then
  ok "deploy.sh routes the frontend deploy through the helper"
else
  bad "deploy.sh routes the frontend deploy through the helper"
fi

echo
if [ "$fail" -eq 0 ]; then echo "firebase identity: ${pass}/${pass} passed"; else echo "firebase identity: ${pass} passed, ${fail} FAILED"; fi
[ "$fail" -eq 0 ]
