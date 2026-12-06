#!/usr/bin/env bash
# Turn the bus inbox into ACTIONS: what to gate, what to hold, what never to merge.
#
# WHY. Notes arrive as prose from other sessions ("READY: #6336 after #6287",
# "do NOT gate #405", "HOLD #6287 … HOLD LIFTED"). A human coordinator reads them
# and re-sequences by hand; a machine has to parse them or the request is noise.
# This writes ~/.config/openwop/requests.tsv, which the drain consumes:
#
#   repo<TAB>pr<TAB>action<TAB>source-note
#
# action: ready | void | hold | lift | rebase. The LAST row for a PR wins, so
# "VOID … READY (replaces void)" resolves without a human reconciling it.
#
# Attribution is by MEMBERSHIP, not prose: a PR number is filed under the repo(s)
# that actually have it open (gh). A note about openwop-app that mentions
# "decktalk" does not file decktalk#6287 — measured, that is exactly what the
# first version did.
set -uo pipefail
CFG="${OPENWOP_CFG_DIR:-$HOME/.config/openwop}"
INBOX="$CFG/inbox.md"
OUT="$CFG/requests.tsv"
CACHE="$CFG/open-prs.tsv"
REPOS="openwop-app casavoga bookai kicktodo decktalk myndhyve"
[ -r "$INBOX" ] || { echo "bus-actions: no inbox at $INBOX (run bus-inbox.sh first)"; exit 0; }

slug_for() {
  case "$1" in
    openwop-app) echo openwop/openwop-app ;;
    myndhyve) echo myndhyve/myndhyve-app ;;
    kicktodo) echo kicktodo/kicktodo ;;
    *) echo "davidscotttufts/$1" ;;
  esac
}

: > "$CACHE"
for r in $REPOS; do
  gh pr list --repo "$(slug_for "$r")" --state open --json number --jq '.[].number' 2>/dev/null |
    while read -r n; do [ -n "$n" ] && printf '%s\t%s\n' "$r" "$n" >> "$CACHE"; done
done

python3 - "$INBOX" "$OUT" "$CACHE" <<'PYEOF'
import re, sys
inbox, out, cache = sys.argv[1], sys.argv[2], sys.argv[3]
open_map = {}
for line in open(cache, encoding='utf-8', errors='replace'):
    r, _, n = line.strip().partition('\t')
    if r and n.isdigit():
        open_map.setdefault(int(n), set()).add(r)
rows, skipped = [], 0
for line in open(inbox, encoding='utf-8', errors='replace'):
    if not line.startswith('- **'):
        continue
    # The note's DECLARED SUBJECT is the `re` field: `re: bookai#405`,
    # `re: casavoga#933,#941`, `re: 6287-6336`. Everything else in the prose is
    # context, and applying an intent to every PR a note mentions filed
    # "void" against openwop-app PRs merely because the line said "decktalk"
    # (measured 2026-11-29). Only a numbered subject drives an action.
    m = re.search(r'\u00b7\s*`([^`]*)`', line) or re.search(r'`([^`]*)`', line)
    subject = m.group(1) if m else ''
    subj_nums = sorted({int(x) for x in re.findall(r'#?(\d{2,5})', subject)})
    if not subj_nums:
        skipped += 1
        continue
    low = line.lower()
    acts = set()
    if re.search(r'\b(do not gate|don.t gate|void|never merge|do not merge)\b', low):
        acts.add('void')
    if re.search(r'\bhold lifted\b|\blift(ed)? the hold\b|can go tonight on its own', low):
        acts.add('lift')
    elif re.search(r'\bhold\b', low):
        acts.add('hold')
    if re.search(r'\bready\b', low):
        acts.add('ready')
    if re.search(r'\brebase\b', low):
        acts.add('rebase')
    if not acts:
        continue
    action = next(a for a in ('void', 'lift', 'hold', 'ready', 'rebase') if a in acts)
    for pr in subj_nums:
        owners = open_map.get(pr)
        if not owners:
            continue
        if len(owners) > 1:
            named = [r for r in owners if r in low]
            owners = set(named) if named else set()
        for r in sorted(owners):
            rows.append((r, pr, action, line.strip()[:160]))
with open(out, 'w') as f:
    f.write('# repo\tpr\taction\tsource (newest last; last row per pr wins)\n')
    for r, pr, a, src in rows:
        f.write(f'{r}\t{pr}\t{a}\t{src}\n')
print(f'bus-actions: {len(rows)} action(s) from {len(rows) and "subject-matched"} notes; {skipped} note(s) skipped (no numbered subject) -> {out}')
PYEOF

[ -r "$OUT" ] || exit 0
echo "== latest state per PR"
awk -F'\t' '!/^#/ {k=$1"#"$2; v[k]=$3} END {for (k in v) print k, v[k]}' "$OUT" | sort | column -t | head -40
