# shellcheck shell=bash
# The adopter check slot (ADR 1210 D2). Sourced by scripts/ci.sh and
# scripts/git-hooks/pre-push; both call `adopter_check <root> <context>`.
#
# A white-label fork can ship ONE executable `scripts/adopter-check.sh` that
# guards what only that fork carries (KickTodo's distribution manifest, its CMS
# deployer, its own shell scripts). Upstream never ships that file:
# build-whitelabel-zip.sh refuses a tracked copy (ADR 1031 adopter paths), so a
# sync never touches a fork's own. Before this slot KickTodo's equivalent ran
# only from its pre-push hook, never in `npm run ci`, so a train could be green
# on a tree whose push then failed.
#
# Contract:
#   absent                       → prints "adopter check: none (skipped)", returns 0
#   present, executable, exit 0  → passes
#   present, executable, exit N  → returns N (the gate and the push fail)
#   present but not executable   → returns 1. A present check never skips: a fork
#                                  that loses the x bit (a zip round-trip, a
#                                  checkout on a filesystem without modes) would
#                                  otherwise go green having checked nothing.
# The check runs from the repo root with stdin closed (the pre-push hook's stdin
# carries git's ref lines) and without the GIT_* variables a hook exports, which
# would point any `git` it runs at the wrong repository. It sees
# OPENWOP_ADOPTER_CHECK_CONTEXT = gate | pre-push.
adopter_check() { # adopter_check <root> [context]
  local root="$1" ctx="${2:-gate}" f rc=0
  f="$root/scripts/adopter-check.sh"
  if [ ! -e "$f" ] && [ ! -L "$f" ]; then
    echo "adopter check: none (skipped)"
    return 0
  fi
  if [ ! -f "$f" ] || [ ! -x "$f" ]; then
    echo "adopter check: scripts/adopter-check.sh is present but not an executable file." >&2
    echo "  A present check never skips. chmod +x it, or delete it if this fork has none." >&2
    return 1
  fi
  echo "adopter check: running scripts/adopter-check.sh ($ctx)"
  ( unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX
    cd "$root" && OPENWOP_ADOPTER_CHECK_CONTEXT="$ctx" "$f" ) </dev/null || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "adopter check: FAILED (scripts/adopter-check.sh exit $rc)" >&2
    return "$rc"
  fi
  echo "adopter check: passed"
}
