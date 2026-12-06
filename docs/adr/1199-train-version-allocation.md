# ADR 1199 — the merge train allocates pack versions

Status: implemented

## Context

A pack whose content changes must change its version. `scripts/check-pack-version-bump.mjs`
enforces it for vendored packs (ADR 0370), and CasaVoga holds the same rule for its node,
agent and chain packs (its chain content lock and node schema lock). Until now the AUTHOR
picked the number, on their PR branch, against the `main` they branched from.

With several PRs open on one pack that does not work. On 2026-11-29 seven open CasaVoga
PRs all claimed `vendor.casavoga.intake.nodes` 1.67.0. A version bump there rewrites about
590 files (the pack's `version`, the `$id` of each of its ~586 schemas, the adopter pin in
`src/adopter/packPins.ts`, the adopter manifest), so every landing re-conflicted every
sibling. A conflict-fixer agent had to hand-allocate 1.68.0 to 1.75.0 across eight PRs,
and every later landing would have undone that again.

The number is not the author's to know. Only the order of landing decides it, and only
the merge train knows the order.

The constraint: `scripts/merge-train.sh` merges only if `main`'s tree after merging IS
the tree it gated, and it re-checks each PR's head before merging. So a bump cannot be
added after the gate.

## Decision

### D1 — a repo hook allocates while the train is BUILT

After each car merges into the train, `merge-train.sh` runs
`scripts/train-allocate-versions.sh allocate <before> <car-head> <origin/main>` from the
train worktree, if the repo ships it (`OPENWOP_TRAIN_ALLOCATE=off` skips it). `<before>`
is the train before this car, so the earlier cars' allocations are already in it. The
hook gives each pack this car changed, whose version the car did not move past the train
so far, the next free version, and regenerates what follows from it with the repo's own
tools. The train commits any change as `train: allocate versions for #N`. That commit is
part of the tree that is GATED, so the gate judges the allocated tree. The hook runs
with `OPENWOP_TRAIN_GATE=1`, before installs, and may only edit tracked files.

Which packs and which files are the repo's business. openwop-app ships no hook, so this
host's trains are unchanged. CasaVoga's hook is `casavoga/scripts/train-allocate-versions.mjs`.

### D2 — the hook may resolve conflicts in DERIVED files only

Allocation alone still leaves siblings conflicting on derived lines. In CasaVoga, two
PRs that change one pack both rewrite its digest in `packs/.adopter-manifest.json`. When
a car's merge conflicts, the train first asks `<hook> resolve <before> <car-head>
<origin/main>`. The hook may resolve conflicts in files it derives: a version line, a
digest, or a lock its tools regenerate. It leaves any other conflict alone and exits
non-zero. If any conflict remains, the train aborts the merge and stops exactly as
before ("Rebase it"). Then the allocation regenerates the derived files.

### D3 — such a car lands through its own PR branch, merged by GitHub

> **REVISED 2026-11-29, before merge, in review.** The first draft landed such a car
> by pushing a train-made merge commit straight to `main`. That made the train a second
> writer to `main` beside GitHub's merge. It also bypassed the `--match-head-commit`
> API precondition, and neither repo's `main` is protected, so nothing would catch a
> mistake. The landing below replaces it. The before-tree check and its sabotage test
> stay.

`gh pr merge` cannot land an allocated or resolved car as it stands, because GitHub's
merge of its head would not contain the bump (or would refuse the conflict). So at
landing:

1. Before any merge, every car's head is re-checked, as before.
2. For such a car: fetch, and require `main`'s tree to equal the train's tree BEFORE
   this car. Anything else means something landed that was not gated with it, so the
   train stops. Re-check this car's head once more.
3. Build ONE commit on the car's head: `git commit-tree <the gated tree after this car>
   -p <the gated head> -p <main's tip>`. This is GitHub's "Update branch" with the
   allocation folded in. Its tree is the gated object itself, not a recomputation.
4. Push it to the PR branch **without force**. git refuses the push if the author
   pushed since step 2. Then re-read the head until GitHub shows the update.
5. `gh pr merge --merge --match-head-commit <the update>`. `main` is an ancestor of
   the update, so the merge is conflict-free and its tree IS the update's tree, the
   gated tree. The train checks that before the next car. If the branch moved between
   the push and the merge, GitHub refuses the merge.

Cars the hook did not touch land as before. The final check is unchanged: `main`'s
tree after the train must be the gated tree. GitHub is the only writer to `main`.

**When the branch is updated: at landing, not before the gate.** The review asked for
the update before the gate. I did it at landing, for these reasons:

- **It would put other PRs' code on this branch.** Before the gate, "main plus the
  earlier cars" exists only as train-local merge commits. Pushing it to car k's branch
  carries cars 1..k−1 onto that branch. A red, bisected or abandoned train would leave
  that unlanded, unapproved code there, and we cannot force-push it back off.
- **At landing it is exactly GitHub's own operation.** By then `main`'s tip IS main
  plus the earlier cars, and step 2 checked its tree.
- **What lands is still what was gated.** The pushed commit's tree is the gated tree
  object, and its parents are the gated head and a `main` whose tree was checked. The
  merge GitHub then makes is a fast merge onto an ancestor, so the result is that same
  tree. The head-change precondition is GitHub's, on the head the train pushed.
- **Nothing is written to a branch until the car is about to land.**

### D4 — PR branches may leave the version to the train; the gated tree may not

`check-pack-version-bump.mjs` lets a pack in the hook's scope (`<hook> scope`, one path
prefix per line) keep its base version on a PR branch, and reports it as `pending`. It
stays strict in four cases: in a repo without the hook, on the gated train tree
(`merge-train` exports `OPENWOP_TRAIN_GATE=1` for the gate), for a pack outside the scope,
and for a version that went backwards. A hook whose `scope` fails leaves the check strict.
`main` needs no relaxation, because there the check diffs `main` against itself.

## Why the bump is not pushed to the PR branch before the gate

The first draft rejected any push to the PR branch. That is now half true: D3 pushes to
it at landing. What still holds is the case against pushing BEFORE the gate:

- **A bump built on the car's own head conflicts by construction.** It edits the same
  590 lines car k−1's bump edited, to a different value.
- **Built on the train, it carries the earlier cars' commits** into car k's branch.
- **It writes to authors' branches** that a red train would then leave dirty.

## Alternatives weighed

- **Bump once at the end of the train** (one commit after all cars). That is simpler, but
  it gives two cars on one pack the same version, and a bisecting train lands halves
  separately anyway. Per-car allocation costs the same.
- **Land the bump as a commit AFTER GitHub's merge of the car.** That leaves a window in
  which `main` has the car's content at the old version, and it is a direct push to
  `main`.
- **Push a train-made merge commit straight to `main`.** This was the first draft. It
  makes the train a second writer to `main` and has no `--match-head-commit`
  precondition. Replaced in review (D3).
- **Push the whole train as a fast-forward** (train merge commits on `main`). That would
  make the tree check trivial, but it is also a direct writer to `main`, and it would
  change how EVERY car lands.

## Consequences

- PR authors stop picking pack versions in a repo with the hook. They also stop
  resolving conflicts on derived files with a sibling.
- **The PR branch of such a car gains one commit,** `Merge main into <branch>, with the
  merge train's allocation (ADR 1199)`. It is made by the train's operator, and its body
  is the allocation's own message (the versions it chose). GitHub's merge commit
  follows as usual.
- **The operator needs push rights to the PR branch,** as for "Update branch". A branch
  on a fork the operator cannot write fails step 4 cleanly: the car is not merged, and
  the train says so.
- **A peer that lands on `main` between step 2 and step 5 is NOT reverted.** GitHub
  merges it in, and the check after the merge stops the train. That is the same as for
  an ordinary car.
- In the remote gate the env var does not travel, so the PR-branch relaxation is in
  effect there. The hook's own final checks, and the local gate's strict checks, are
  what hold the train tree.

## Implementation record

| Phase | What | Where |
|---|---|---|
| P1 | hook run after each car; resolve on conflict; train-landed cars through their updated PR branch + `gh pr merge --match-head-commit`; `OPENWOP_TRAIN_GATE=1` for the gate | `scripts/merge-train.sh` |
| P1 | PR-branch relaxation, scoped by the hook | `scripts/check-pack-version-bump.mjs` |
| P1 | behaviour test (70 cases), wired into `scripts/ci.sh`. It covers: two PRs on one pack landing under distinct versions through `gh pr merge` with the tree check passing; the update's parents and tree; a mixed train; an old-style pair; a derived-file conflict resolved; a real conflict refused; bisection; main moving between landings and between the check and the merge; the author pushing before the train's push; the branch moving between the push and the merge; a head moving; a failing hook; dry run; no hook; and the check relaxation | `scripts/test-merge-train-allocate.sh` |
| P2 | CasaVoga's allocator + `resolve`, chain-lock relaxation, end-to-end test on its real packs through this `merge-train.sh` | casavoga repo |

Sabotage, each run against the test above with `MT_UNDER_TEST` / `VB_UNDER_TEST`. Every
one turns it red:

| Sabotage | What goes red |
|---|---|
| plain `gh pr merge` of the gated head (no branch update) | versions stay 1.0.0; derived file stale (40 cases) |
| never run the hook | versions not distinct (34) |
| drop the before-tree check | a peer's commit on `main` is silently reverted, and the final tree check still PASSES (5) |
| force-push the branch update | the author's newer commit is overwritten and the car lands (4) |
| drop `--match-head-commit` on the update | a branch that moved after the update lands (3) |
| drop the tree check after each such merge | a peer landing mid-train is not reported at that car (1) |
| drop the head re-check at landing | only the non-force push stops a moved head (1) |
| do not export `OPENWOP_TRAIN_GATE=1` | the gate runs relaxed (1) |
| never resolve | a derived-file conflict stops the train (11) |
| a resolved car with nothing to allocate gets no branch update | GitHub refuses the conflict (3) |
| relaxation without the `OPENWOP_TRAIN_GATE` guard / without the scope / everywhere | the train tree, an out-of-scope pack or a repo without the hook is relaxed |

The drop-the-before-tree-check row is why that check exists. The update's parent is
`main`'s tip, so GitHub's merge takes the update's tree wholesale. Without the check, a
peer's commit landed since the gate is erased, and the final tree comparison passes.
