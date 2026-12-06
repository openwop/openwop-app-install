# shellcheck shell=bash
# deploy_role_check — the deployer-role fence, right before the traffic shift
# (ADR 1166 D10 point 4, ADR 1169 F5 point 4). Sourced by deploy.sh.
#
# A deploy started under `tracegate lease --class deploy --role deployer` has
# TRACEGATE_ROLE_EPOCH exported. If this machine lost the role since (a planned
# handover or a forced `take` elsewhere), the shift is the irreversible step it
# must not take, so the check runs immediately before it.
#
#   TRACEGATE_ROLE_EPOCH unset          → no fence was asked for: return 0, silently
#   set, `tracegate` on PATH            → `tracegate role check <role> --epoch N`; its exit is ours
#   set, `tracegate` NOT on PATH        → WARN and return 0 (the role cannot be checked here)
#
# OPENWOP_DEPLOY_ROLE overrides the role name (default `deployer`; a per-repo
# role is `deployer:<repo>`).
deploy_role_check() {
  [ -n "${TRACEGATE_ROLE_EPOCH:-}" ] || return 0
  local role="${OPENWOP_DEPLOY_ROLE:-deployer}"
  if ! command -v tracegate >/dev/null 2>&1; then
    echo "  role      WARN — TRACEGATE_ROLE_EPOCH=$TRACEGATE_ROLE_EPOCH is set but tracegate is not on PATH; the $role fence is NOT checked" >&2
    return 0
  fi
  if tracegate role check "$role" --epoch "$TRACEGATE_ROLE_EPOCH"; then
    echo "  role      $role held at epoch $TRACEGATE_ROLE_EPOCH"
    return 0
  fi
  echo "deploy: this machine no longer holds the $role role at epoch $TRACEGATE_ROLE_EPOCH — NOT shifting traffic." >&2
  echo "        The new revision was built and is at 0%; the role holder decides what ships." >&2
  return 1
}
