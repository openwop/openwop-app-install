#!/usr/bin/env bash
# train-compose.sh — WHICH PRs the next merge train takes, and in what order.
# Sourced, never run. ONE copy of the rule, used by:
#   scripts/drain-backlog.sh     to launch the train;
#   scripts/tracegate-daemon.sh  to PROVE that train's tree before it launches
#                                (ADR 1237 P4, the speculative prover).
# Moved verbatim out of drain-backlog.sh (2026-12-08) so the prover cannot drift
# from the drain: a prover that guesses a different composition proves a tree no
# gate ever builds. scripts/test-train-compose.sh holds both to the same answer.
#
# train_batch_for <name>                 the drain's batch size for a repo.
# train_compose <name> <pairs> <batch>   sets TRAIN_PRS: the PR numbers, in order.
#   <pairs>  "n:oid n:oid …", the open, non-draft, non-conflicting PRs against the
#            release branch, smallest change first (the drain's `gh pr list`).
#   Reads (as the drain does): $RED_LIST (repo<TAB>pr<TAB>oid of PRs that reddened
#   a train at that head), $DEFER ("repo#n …", this pass's deferrals),
#   $OPENWOP_DRAIN_NEVER and ~/.config/openwop/never-merge, and the bus's
#   ~/.config/openwop/requests.tsv (`void` drops a PR, `ready` puts it first in
#   request order). Calls say() for its notes when the caller defines one.
#   $TRAIN_SOLO ("n n …", from train_solo_prs): PRs that must land ALONE. When one
#   is eligible, the train is that PR and nothing else (see below).
#
# train_solo_prs [<slug>] <base>         prints the PRs that must land alone.
_tc_say() { if declare -F say >/dev/null 2>&1; then say "$@"; fi; }
train_batch_for() {
  # Batch size per repo, because one size does not fit: casavoga's gate is ~30 min
  # per sub-gate and DeckTalk's ~60, so 8 PRs is a 4-8 hour bisect if one reds
  # (measured 2026-11-29: a casavoga 8-PR batch held the single slot for 5 hours).
  case "$1" in
    casavoga) echo 3 ;;
    decktalk) echo 2 ;;
    *) echo "${BATCH:-8}" ;;
  esac
}
# A release PR must land ALONE (2026-12-25). The Pro-48 drain put v0.27.0's release
# PR (#7619) into two mixed 8-PR batches. A release commit must carry only what its
# notes list: v0.26.0's notes were wrong because a batch merged around the release
# PR. Nothing in the drain could say "land this alone", so the owner had to make the
# PR a draft and run a one-PR train by hand. Solo = a PR that changes VERSION or
# releases.json, a release branch (release-vX / chore/release-vX), or one labelled
# `land-alone`. Fails with no output when the listing fails: the caller decides.
train_solo_prs() {
  local slug="" base
  if [ "$#" -ge 2 ]; then slug="$1"; base="$2"; else base="$1"; fi
  gh pr list ${slug:+--repo "$slug"} --state open --base "$base" --limit 200 \
    --json number,isDraft,labels,headRefName,files \
    --jq '[.[]|select((.isDraft|not) and ((([(.labels // [])[].name]|index("land-alone"))!=null) or ((.headRefName // "")|test("^(chore/)?release[-/]v?[0-9]")) or ([(.files // [])[].path]|any(.=="VERSION" or .=="releases.json"))))|.number|tostring]|join(" ")'
}
train_compose() {
  local name="$1" pairs="$2" batch="$3" pr prs n kept nk NEVER REQ void_prs ready_prs newp order rev solo
  TRAIN_PRS=""
  # A PR that reddened a train at THIS head is skipped until its owner pushes.
  prs=""
  for pr in $pairs; do
    if [ -n "${RED_LIST:-}" ] && grep -qx "$name	${pr%%:*}	${pr#*:}" "$RED_LIST" 2>/dev/null; then continue; fi
    prs="$prs ${pr%%:*}"
  done
  prs="${prs# }"
  # A gate cannot know a user decision. ~/.config/openwop/never-merge names PRs
  # that must NEVER be selected — casavoga#923 is AP-57 ("no privacy publish
  # before counsel"), relayed on the bus 2026-11-29. Filtered before the train.
  NEVER="${OPENWOP_DRAIN_NEVER:-}"
  [ -r "$HOME/.config/openwop/never-merge" ] && NEVER="$NEVER $(sed 's/^#.*//' "$HOME/.config/openwop/never-merge" | tr '\n' ' ')"
  kept=""
  for n in $prs; do
    case " ${DEFER:-} " in *" $name#$n "*) continue ;; esac
    case " $NEVER " in
      *" $name#$n "*|*" $n "*) _tc_say "$name: #$n is never-merge — skipped"; continue ;;
    esac
    kept="$kept $n"
  done
  prs="${kept# }"

  # ── act on the bus ──────────────────────────────────────────────────────
  # ~/.config/openwop/requests.tsv is produced by bus-actions.sh from notes whose
  # `re` names PR numbers. Two effects:
  #   void  → never selected (a note said do not gate/merge)
  #   ready → selected FIRST, in the order the notes arrived, because that is the
  #           order their owners asked for (a "strictly AFTER #6287" is a real
  #           dependency, and size-sorting breaks it).
  REQ="$HOME/.config/openwop/requests.tsv"
  if [ -r "$REQ" ]; then
    void_prs=$(awk -F'\t' -v r="$name" '$1==r && $3=="void"{print $2}' "$REQ" | tr '\n' ' ')
    # `tac` is GNU and macOS does not ship it — it failed silently, so the READY
    # list was always empty and no request ever reordered a train (2026-11-29).
    if command -v tac >/dev/null 2>&1; then rev="tac"; else rev="tail -r"; fi
    ready_prs=$(awk -F'\t' -v r="$name" '$1==r && $3=="ready"{print $2}' "$REQ" | $rev | tr '\n' ' ')
    newp=""
    for n in $prs; do
      case " $void_prs " in *" $n "*) _tc_say "$name: #$n is VOID on the bus — skipped"; continue ;; esac
      newp="$newp $n"
    done
    prs="${newp# }"
    if [ -n "${ready_prs// /}" ]; then
      order=""
      # requests.tsv carries one row per note, so a PR asked for twice is listed
      # twice; a train named "6436 6435 6436 6435" (2026-11-30). Once each.
      for n in $ready_prs; do
        case " $order " in *" $n "*) continue ;; esac
        case " $prs " in *" $n "*) order="$order $n" ;; esac
      done
      for n in $prs; do
        case " $order " in *" $n "*) ;; *) order="$order $n" ;; esac
      done
      [ "${order# }" != "$prs" ] && _tc_say "$name: reordered by bus READY requests"
      prs="${order# }"
    fi
  fi
  # ── land alone ──────────────────────────────────────────────────────────
  # A solo PR (train_solo_prs) trains by itself and goes FIRST: a release is time
  # bound, and putting it last would let a stream of small PRs starve it. The first
  # solo PR in the order above (READY requests first) that the admit hook accepts is
  # the whole train. A solo PR is never batched: one the hook refuses waits.
  if [ -n "${TRAIN_SOLO:-}" ]; then
    solo=""; kept=""
    for n in $prs; do
      case " ${TRAIN_SOLO:-} " in
        *" $n "*)
          if [ -z "$solo" ] && { ! declare -F train_compose_admit >/dev/null 2>&1 || train_compose_admit "$name" "$n"; }; then solo="$n"; fi
          ;;
        *) kept="$kept $n" ;;
      esac
    done
    if [ -n "$solo" ]; then
      _tc_say "$name: #$solo lands ALONE (a release PR or labelled land-alone); the other PRs wait for the next train"
      TRAIN_PRS="$solo"; return 0
    fi
    [ "${kept# }" != "$prs" ] && _tc_say "$name: solo PR(s) not admitted this pass; kept out of the batch"
    prs="${kept# }"
  fi
  # Cap AFTER ordering: a READY request must be able to pull in a PR that is
  # larger than the batch's smallest ones (measured 2026-11-29 — the ready set
  # was excluded by a size cap applied before the request was read).
  # A caller may define train_compose_admit <name> <n> (the drain's review check,
  # ADR 1230 D5): it is asked in this final order, only until the batch is full,
  # and a PR it refuses (non-zero) does not take a seat.
  if declare -F train_compose_admit >/dev/null 2>&1; then
    kept=""; nk=0
    for n in $prs; do
      [ "$nk" -ge "$batch" ] && break
      train_compose_admit "$name" "$n" || continue
      kept="$kept $n"; nk=$((nk+1))
    done
    prs="${kept# }"
  elif [ -n "${prs// /}" ] && [ "$(printf '%s\n' $prs | wc -l | tr -d ' ')" -gt "$batch" ]; then
    prs="$(printf '%s\n' $prs | head -n "$batch" | tr '\n' ' ')"; prs="${prs% }"
  fi
  TRAIN_PRS="$prs"
}
