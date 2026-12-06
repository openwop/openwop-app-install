#!/usr/bin/env bash
# ADR 1166 D11 — run firebase as the identity deploy.env names.
#
# Two facts, measured on firebase-tools 15.34.2 (2026-11-27), that make this
# necessary and make the obvious fixes wrong:
#
#   1. A SIGNED-IN firebase user beats ADC. `requireAuth` uses the stored user
#      when one exists and only falls through to `autoAuth` (google-auth-library,
#      which reads GOOGLE_APPLICATION_CREDENTIALS) when there is no user. So on a
#      machine where someone has ever run `firebase login`, setting the key alone
#      changes nothing — the frontend ships as that person, and expires with them.
#   2. Passing `--account <service-account-email>` does NOT help: firebase looks
#      the address up in its own user store and refuses with
#      "Account … not found, run firebase login:list" (2026-11-27, the first
#      unattended deploy: preflight refused before the backend shipped).
#
# So: with a service-account key configured, run firebase with an EMPTY HOME.
# No user to find, ADC wins, and the machine's own `firebase login` is untouched
# for anyone using the CLI by hand.
openwop_firebase() {
  if [ -z "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
    firebase "$@"
    return
  fi
  local fbhome="${OPENWOP_FIREBASE_HOME:-${TMPDIR:-/tmp}/openwop-fbhome-$(id -u)}"
  mkdir -p "$fbhome" 2>/dev/null || true
  HOME="$fbhome" XDG_CONFIG_HOME="$fbhome/.config" \
    env -u CLOUDSDK_ACTIVE_CONFIG_NAME -u CLOUDSDK_CORE_ACCOUNT \
    firebase "$@"
}
