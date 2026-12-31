# ADR 0991 — The cross-machine release bus

Status: Accepted (P1 implemented 2026-10-26; P2, notes between sessions, implemented 2026-10-27; P3, the per-target deploy queue, implemented 2026-10-27; P4, failure packets and D10 push delivery, implemented 2026-12-11)

## Context

The release queue (`<git-common-dir>/release-queue.md`) lives in one
checkout's `.git` directory. A session on the other Mac, or a cloud session,
cannot see it, so it cannot tell that a gate or a deploy is running.

On 2026-10-12, a second machine merged five PRs and deployed production while a
merge-train gate ran here. The gate went green and then had to refuse to merge,
because main had moved. Code that had not passed a full gate reached
production. The release-manager skill (§ 0a) asks other machines to comment on
PRs. That reaches a person, but no script reads it.

The user approved a shared, readable record on GCS, relayed by the release
manager (openwop-app-14). It must stay **advisory**: AGENTS.md (#4762) forbids
any freeze, hold or lock that stops another session or machine from merging or
shipping.

## Decision

**D1 — One bucket, two shapes.** `gs://openwop-dev-release-queue` (openwop-dev,
us-central1, public access prevented, uniform access) holds:
- `queue.json`: `{version, coordinator, slots[], active[], production, updatedAt}`.
  `active[]` holds one lease per running gate, deploy or certify cut. An entry
  carries `host`, `session` (`CLAUDE_CODE_SESSION_ID`), `kind`, `prs`, `base`,
  `tree`, `commit`, `startedAt`, `expectedEndAt` and `leaseUntil`.
  `production` is `{commit, revision}`.
- `events/<YYYYMMDDTHHMMSSZ>-<host>-<rand>.json`: one JSON object per start,
  rebuild, result or end. Written create-only (`--if-generation-match=0`).
  A lifecycle rule deletes `events/` after 90 days.

The infrastructure was created by the release manager. This ADR covers only the
code that reads and writes it.

**D2 — Optimistic concurrency, no lock.** `queue.json` is read pinned to its
generation (`describe`, then `cat queue.json#<gen>`). It is written with
`--if-generation-match=<gen>`. A 412 means another machine wrote in between:
re-read, re-apply the change, retry until the deadline. Nothing ever waits on
another machine's entry.

**D3 — A lease is about twice the typical duration, and an expired lease is
STALE.** The typical durations are gate 45 min, deploy 16 min and certify 10
min. A crashed train or a closed laptop lid leaves an entry that reads `STALE`,
never held. Writes drop entries more than a day past their lease.

**D4 — Never block, never fail the caller.**
- `scripts/lib/release-bus.mjs` has one overall deadline
  (`OPENWOP_RELEASE_BUS_TIMEOUT_MS`, default 10 s) enforced in Node: this
  machine has no `timeout(1)`.
- It always exits 0. No gcloud, no login, offline, a hung call or a malformed
  `queue.json` all print `release-bus: unavailable (<reason>)`.
- `OPENWOP_RELEASE_BUS=off` makes it call nothing. `OPENWOP_RELEASE_BUS_BUCKET`
  selects the bucket.
- The shell side (`scripts/lib/release-bus.sh`) returns 0 from every function
  and writes to stderr. Its EXIT hook **chains** onto the caller's existing
  EXIT trap, which is where the train lock and `deploy.sh`'s build cancel
  live, and never calls `exit`, so the caller's exit status is unchanged.

**D5 — Who writes.**
- `merge-train.sh` holds a `gate` lease while it gates. It publishes `start`,
  `rebuild` (main moved) and `result`, with the merged PRs, the red PRs,
  `RED #N` or `GREEN`, base, tree and the new main. `--dry-run` publishes
  nothing.
- `deploy.sh` holds a `deploy` lease and publishes `start` and `end`, with
  commit, revision and `VERIFIED` or `FAILED`. It calls `set-production` only
  after `verify-deploy.sh` passes.
- `publish-evidence.sh` holds a `certify` lease and publishes `start` and
  `end`.

> **CORRECTED 2026-10-27 (D9, user decision): a deploy, certify cut or
> update-env now ACQUIRES its targets rather than claiming.** See D9. A gate
> still claims and never waits.

**D6 — Who reads, and only to warn.**
- `preflight-deploy.sh` (after its gates) and `merge-train.sh` (before gating)
  print `WARN release-bus: another machine holds a live lease — …` for another
  host's live gate or deploy lease. They never refuse.
- The release-manager skill's `status.sh` prints `release-bus status` for the
  last two hours.

  > **CORRECTED 2026-12-19 (ADR 1253 D6): `status.sh` is deleted** with the release-manager role. Run `node scripts/lib/release-bus.mjs status --minutes 120` directly. The `release-manager@<host>` note address still routes (`release-bus-listen.mjs`), but no session listens on it by default.

**D7 — Tests never write to the real bucket.** `ci.sh` and every test that runs
a hooked script export `OPENWOP_RELEASE_BUS=off`. The bus's own test turns it
back on against a fake `gcloud`.

**D8 — Notes: any session may talk to any other (user rule, 2026-10-27).** The
user widened the bus beyond coordinators: every agent on every machine may post
to and read from sessions on the other machine when its work needs it.
- A note is an event: `{kind: "note", from, to, re, text}`, written create-only
  like every other event. That is the shape the release manager's stopgap
  `~/.openwop-bus/note.sh` already wrote, so its notes stay readable.
- `release-bus.mjs note --to <session|*> --re <PR-or-slot> [--from <name>] -- <text>`
  posts one. The sender is `--from`, else `NOTE_FROM`, else `USER`, with
  `@<host>`.
- `notes [--for <name>] [--minutes N]` reads them. A note is for `<name>` when
  it is to `*`, to `<name>`, or to `<name>` without its `@host`. `status`
  prints each note with its sender, recipient, subject and text.
- **A note asks or tells. It never approves and never holds.** Approval comes
  only from the user in the session that acts.
- **No secrets, DSNs or PII.** A note whose text matches a credential or
  connection-string shape (private keys, `sk-`/`sk_live_`, AWS, GitHub, Slack
  and Google key shapes, `scheme://user:password@host`) is not sent, and the
  refusal says why. That is a guard, not a scanner: the rule binds the author.
  Text over 2,000 characters is refused, so link the PR instead.
- It stays advisory like the rest (D4). An unreachable bus prints `unavailable`
  and exits 0.

> **CORRECTED 2026-10-27 (D9):** `preflight-deploy.sh` now passes its deploy's
> targets, so another machine's release to a DIFFERENT server is an `INFO`
> line, and only a lease on one of ours is a `WARN`. It still never refuses.

**D9 — Deploys queue per TARGET (user decision, 2026-10-27).** The user's
words, relayed by the release manager (openwop-app-14): *"each server has its
own setting in the message queue, so we only queue deploys if there is an
active deploy already on a given server"*. That narrows the advisory-only rule
(D4, AGENTS.md #4762) for exactly one case: two releases to the SAME server.
Releases to different servers run at the same time; gates never wait.

> **CORRECTION NOTE to D2 and D4, 2026-10-27.** D2 said "nothing ever waits on
> another machine's entry" and D4 said the bus never blocks. Both still hold for
> gates, notes, status and every other command. They no longer hold for
> `acquire`, which waits, bounded and fail-open as below. No freeze, ruleset or
> hold stops a merge, and nothing waits indefinitely.

- **Targets are derived, never typed.** `release_bus_targets` (in
  `release-bus.sh`) reads `deploy.env`: the backend is
  `run:<OPENWOP_DEPLOY_PROJECT>/<OPENWOP_DEPLOY_REGION>/<OPENWOP_DEPLOY_SERVICE>`
  and the frontend is
  `hosting:<OPENWOP_DEPLOY_FIREBASE_PROJECT>/<OPENWOP_DEPLOY_HOSTING_TARGET>`.
  A release claims only the targets it touches (`--backend-only` and
  `--frontend-only` drop one). A half whose values are unset contributes
  nothing, and nothing waits on it.
- **Who acquires.**
  - `deploy.sh` acquires its targets.
  - `publish-evidence.sh` acquires `run:` only: a cut LOADS the backend, so a
    cut and a deploy on the same service collide.
  - `update-env.sh` acquires `run:` only: it mints a revision and shifts
    traffic (CE-16).
  - A lease from an older checkout that has no `targets` is read as the app's
    own backend (`OPENWOP_RELEASE_BUS_LEGACY_TARGET`, default
    `run:openwop-dev/us-central1/openwop-app-backend`), so a mixed fleet still
    collides correctly.
- **The queue is FIFO and its first place is decided atomically.**
  - A waiter writes a `waiting` entry. The entry has a fixed `queuedAt` and a
    short lease (the larger of 2 min and 3 polls), which it renews once per
    poll (`OPENWOP_DEPLOY_QUEUE_POLL_S`, default 30 s).
  - It becomes `running` only inside the generation-matched write (D2), checked
    against the snapshot that write replaces. It must find no live running
    lease on a shared target, and no live waiter ahead of it by (`queuedAt`,
    id).
  - So two simultaneous acquirers cannot both go first, and a later arrival
    cannot jump an earlier waiter.
  - A running lease always counts as ahead.
  - A crashed waiter holds nobody up for longer than its short lease.
- **Bounded and fail-open.**
  - After `OPENWOP_DEPLOY_QUEUE_MAX_MIN` (default 60) the release PROCEEDS with
    a `WARN` that names the holder.
  - An unavailable bus proceeds.
  - A STALE lease never blocks.
  - `OPENWOP_DEPLOY_QUEUE=off` claims without waiting.
  - A 412 storm (other writers) keeps the release queued rather than reading as
    "unavailable, proceed". Each bus call keeps its own 10 s deadline; the wait
    does not.

  > **CORRECTED 2026-12-28: a slow bus is not a down bus.** Between 12-26 and
  > 12-28 the Air and Pro-48 deployed the same version at once several times, and
  > verify failed on the second image build. Several of the Air's leases had no
  > `queuedAt` (the mark of the fail-open path or `OPENWOP_DEPLOY_QUEUE=off`) and
  > were never released. One lease update is three gcloud starts, 4-5 s at load 16,
  > against the 10 s limit.
  >
  > - `acquire` and `release` now get 30 s per try.
  > - A timeout, or any failure after the deploy has been queued, is retried for up to
  >   `OPENWOP_DEPLOY_QUEUE_RETRY_S` (default 180 s). After that the rules are
  >   unchanged: a hand deploy proceeds, an unattended one refuses.
  > - `deploy.sh` starts its peer-build window when it gets a clean turn. It used to
  >   count queue time, so a deploy that waited correctly could still see the build
  >   it had waited behind. A deploy that goes ahead past its bound, or without the
  >   bus, keeps the whole window, so verify still sees an overlap.

  > **CORRECTED 2026-12-22 (user decision): unattended deploys fail closed.**
  > The user answered "Yes, fail closed" in session 76. The bullets above still
  > hold for a deploy someone starts by hand. They no longer hold for an
  > unattended one.
  >
  > - **What changed.** `deploy-queued.sh` (the heartbeat/drain path) exports
  >   `OPENWOP_DEPLOY_UNATTENDED=1`, and the `deploy.sh` it starts inherits it.
  >   With it set, `acquire` exits **75** in two cases: the bus cannot be read
  >   (on any poll, mid-wait included), or the wait reaches
  >   `OPENWOP_DEPLOY_QUEUE_MAX_MIN` while a live lease holds the same target.
  >   It writes no running lease and takes its waiting entry off. `deploy.sh`
  >   stops before preflight and publishes a `refused` event, not a failed one.
  >   `deploy-queued.sh` reads 75 as "gave up waiting", so the next heartbeat
  >   re-queues the deploy. An unattended `update-env.sh` refuses the same way,
  >   before it reads or changes the service. `publish-evidence.sh` is exempt:
  >   its acquire is always attended, because its unattended caller is a
  >   `deploy.sh` that already passed this check and is its exempt parent.
  > - **What did not change.** A deploy, env change or cut started by hand still
  >   fails open. It also retries its claim once on a fresh deadline, so the
  >   other machine can see it. A deploy to a DIFFERENT target never waits. The
  >   wait stays bounded, and nothing holds `main`, a merge or a gate.
  > - **Why.** On 2026-12-21/22, the Air's hand deploys and MacBook-Pro-48's
  >   drain deployed the same openwop-app target at once five times, and both
  >   sides rolled back each time. The three causes, each read from logs:
  >   - a bus timeout let a deploy proceed with **no lease written**, so it was
  >     invisible to the other machine;
  >   - a `release` that timed out left a **stale LIVE lease**, so the next
  >     deploy queued and then timed out into the first cause (`release` now
  >     retries once);
  >   - three hand deploys ran with `OPENWOP_DEPLOY_QUEUE=off`. That still
  >     claims, but it now names the live lease it claims over.
  >
  >   The generation-matched write (D2) was not at fault.
  > - **Where.** PR #7274.
- **Where the deploy waits.** `deploy.sh` acquires BEFORE `preflight-deploy.sh`.
  A deploy that waited must check that the live commit is an ancestor of its
  own AFTER the wait, when the deploy it queued behind has just shipped. Its
  lease is `--ttl-min 75`: certify, the ADR 0802 hour hold and the build can
  outrun twice 16 minutes, and a lapsed lease would let a second deploy in.
  `--preflight-only` claims nothing.
- **A certify run by a deploy does not queue behind it.** `deploy.sh` exports
  its lease id as `OPENWOP_RELEASE_BUS_PARENT`, and `acquire` exempts that
  exact id. It never matches a prefix.
- **Production is per target.** `set-production --target t` writes
  `productions[t]`. The legacy `production` key is still written for the app's
  own backend, so older checkouts read it. `status` prints each target's
  production and its live leases.

### D10 — Push delivery: a listener per machine, a waiter per session (2026-12-11)

Sessions do not read the bus. Measured on the Air over 2 days: two sessions ran
`notes` 113 and 70 times by hand (a model turn each, most finding nothing), 30–107
scheduled wake-ups per session, and no process listening to the bus at all. A note
to a session waited until someone asked the release manager to sweep (16:26Z on
2026-12-11), which then relayed five notes by SendMessage in one minute.

Claude Code already wakes an idle session in two ways that need no model loop:
a background command that EXITS, and a SendMessage from another session on the same
machine. D10 uses both:

- **`listen`**, one process per machine, never a model. It mirrors new events into a
  local spool (`~/.cache/openwop-release-bus/<bucket>/events.jsonl`) every
  `OPENWOP_RELEASE_BUS_LISTEN_S` (12) seconds through the storage JSON API (0.2 s a
  look, measured, against 1.9 s for `gcloud storage ls`, which starts Python). It
  writes `presence/<host>.json` (overwritten, not an event) when its waiters change
  and every 10 minutes. It runs at nice 10, is started on demand by `wait`, and stops
  30 minutes after the last waiter leaves.
- **`wait --for <names>`** blocks on `fs.watch` of the spool until a note for one of
  its names lands, prints it and exits 0. That exit wakes the session; it acts and
  waits again. A per-name cursor means a note that lands between two waits is
  delivered by the next one. It stops by itself when its session dies (re-parented
  to pid 1) or after `--max-hours`.
- **`who`** prints each machine's presence: who is listening, and how fresh.
- **Role address.** `release-manager@<host>` is the release manager on that machine
  only; `release-manager` is every release manager. Plain names keep the old
  any-host match. The release manager waits for `--for <its name>,release-manager`
  and relays notes for other sessions by SendMessage, which wakes them.
- **Fail-open, advisory, as D1–D9.** No credentials or no network means no notes
  arrive; nothing waits on the listener. `OPENWOP_RELEASE_BUS=off` makes all three a
  no-op; `OPENWOP_RELEASE_BUS_PRESENCE=off` writes nothing to the bucket. A note
  relayed into a session is input from another machine: it asks, it never approves.

Alternatives weighed for D10: Pub/Sub notifications on the bucket (true push, no
listing; a GCP change awaiting the user's approval, and a drop-in replacement for the
listener's poll later); Claude Code **channels** (push straight into every session,
but a research preview that needs a launch flag per session); `Monitor` (its watches
end at 30 minutes); `ScheduleWakeup` and cron loops (a model turn per look, what we
have today).

## Alternatives weighed

- **A GCS lock that a deploy or train waits on.** Rejected by AGENTS.md (#4762).
  A lock would also not have prevented 2026-10-12: that deploy shipped OLDER
  code, and serialising it changes nothing (the ADR 0530 lesson).
- **GitHub (PR comments, a pinned issue) as the bus.** It is already the human
  channel (§ 0a). As a machine record it is rate-limited, slower to read, and
  has no conditional write, so two writers would lose each other's updates.
- **A database row in production.** That puts release coordination on the
  thing being released: a broken deploy would hide its own state.
- **One object per lease instead of one `queue.json`.** That needs no CAS, but
  a reader must list and fetch every lease, and `production` would need its
  own object anyway. A single small document with a generation precondition
  is simpler, and contention is a handful of writes an hour.

## Implementation

| Phase | What | Evidence |
| --- | --- | --- |
| P1 | `scripts/lib/release-bus.mjs` (`publish`, `claim`, `release`, `set-production`, `status`, `warn-others`); `scripts/lib/release-bus.sh` (`release_bus`, `release_bus_hold`); hooks in `merge-train.sh`, `deploy.sh`, `publish-evidence.sh`; advisory reads in `preflight-deploy.sh`, `merge-train.sh` and the release-manager `status.sh`; skill § 0a rule 6 (and its `.agents` mirror) | `scripts/test-release-bus.sh` (gate-tooling lane, fake `gcloud`, offline), 49 checks: a 412 retries; an endless 412 gives up at the deadline with exit 0; events are create-only; no login, a hung gcloud and no gcloud are each `unavailable` with exit 0 and within the deadline; `off` calls nothing; stale vs live, other host vs ours; the hook keeps the caller's exit status and its previous EXIT trap under every bus mode; `merge-train.sh` exits the same, green and red, with the bus working, unauthenticated, hung or off, and releases its train lock and lease. Six sabotage witnesses, each red |
| P2 | D8 notes: `note`, `notes`, and notes in `status`; skill § 0a rule 7; retires the stopgap `~/.openwop-bus/note.sh` (after the merge it forwards to this script) | `scripts/test-release-bus.sh`, 60 checks. New: a note is posted; `notes --for` reads notes to that session with or without `@host` and to `*`, never another's; `status` prints a note's sender, recipient and text; three secret shapes are NOT sent; a note without text is refused; an unreachable bus exits 0. Three new sabotage witnesses, each red |

| P4 | D10 failure packets: `failure-put`, `failures`, `failure-show`, `failure-fetch`; `bus-report-issue.sh` uploads a packet and links it in its `pr-issue` note | `scripts/test-release-bus.sh`, 221 checks. New: a packet is named `<repo>/<UTC>-<host>-<kind>-<pr>`; it carries the failing line and the tail but not every line, with no escape or control characters; meta.json names the step and records the PRs; a Tracegate red packet is attached; packets are create-only; `failures` lists and `failure-fetch` writes every file; a path-shaped id is refused; an unreachable bus and a missing log exit 0. Twenty-seven credential shapes in the log (including `github_pat_`, `glpat-`, `npm_`, a Google `1//` refresh token, token-only userinfo and `Cookie:`/`Set-Cookie:` values), and one in an attachment, each WITHHOLD the whole packet (nothing uploaded), while token counts, placeholders, a `git@` remote and an integrity hash still upload; a token split by a Unicode format or C1 character (U+200B, U+00AD, U+0085) is caught by scan, refused by note() and withholds both the FAIL lines and the packet; a token on a FAIL line withholds the packet, and the note is still sent without it (also with packets off); every note refuses a `ya29.` token; a secret past the 1 MB cap still withholds it, and a clean capped log uploads marked truncated. `bus-report-issue.sh` posts the note with the packet id and the read command, says "withheld" (with no part of the secret) for a credential-shaped log, posts the note alone with `OPENWOP_FAILURE_PACKETS=off`, and is never failed by an unreachable bus. Sabotage witnesses, each red: the scan removed; the scan covering only log.txt; the note guard narrowed back with the withheld-detail drop removed; the escape-cleaned scan removed from note() and scan (an escape-split token is published whole — the third review's exact repro); the scan moved after the truncation (a token prefix across the cut is published); the round-3 ESCAPES restored (8 red — tokens split by charset-designate and single-byte escapes pass whole, the fourth review's exact repro); the Unicode-invisible strip removed from clean() (7 red — a soft-hyphen-split token publishes whole, the fifth review's exact repro). Live smoke against the real bucket 2026-12-10: put 3.5 s, then list and show; the smoke packet was removed |

| P3 | D9 per-target deploy queue: `acquire`, `targets[]`, `waiting`/`running` states, per-target `productions`, `warn-others --targets`; `release_bus_targets` and `release_bus_acquire_hold` in `release-bus.sh`; `deploy.sh` (acquire before preflight, parent id, per-target production), `preflight-deploy.sh`, `publish-evidence.sh` (acquire before the cut lock), `update-env.sh` | `scripts/test-release-bus.sh`, 92 checks. New: different targets proceed at once; the same target queues, says on whom and which target, then proceeds; two simultaneous acquirers, exactly one runs (the fake `gcloud`'s conditional write is now atomic, as GCS's is); FIFO; a stale lease never blocks; the max wait proceeds with a WARN; the parent exemption is the exact id; `OPENWOP_DEPLOY_QUEUE=off`; a pre-targets lease blocks only the app's backend; an unavailable bus proceeds; a 412 storm keeps queueing; per-target production with the legacy key; WARN vs INFO by target; target derivation. Five sabotage witnesses, each red: no shared-target collision, waiters never block (FIFO), stale leases block, a prefix parent match, a 412 timeout read as unavailable. The last one was a real bug found by the test before the fix |
| P4 | D10 push delivery: `scripts/lib/release-bus-listen.mjs` (`listen`, `wait`, `who`), role address in `notes --for`; the listener is loaded lazily so a lone copy of `release-bus.mjs` still runs | `scripts/lib/release-bus-listen.test.mjs` (node --test, offline): role and name addressing, own notes never wake, the look-back across midnight, `wait` blocks then prints and exits 0, a note landing between waits is not lost, `off` is a no-op. `scripts/test-release-bus.sh` still 119/119 (it was 115/119 with a static import, caught before commit). Live, read-only: the listener spooled the real bucket with presence off. Follow-up: a stale listener lock is taken over by rename (a live one is put back, and a listener that finds another live holder stops), and `wait` detects rotation by inode, so a new spool that has grown past the old offset no longer hides the old tail and the new head; each test is red without its fix |

### Correction — an interrupted train must report an interrupted result (2026-10-27)

The Air's PR #5330 merge gate was terminated by its memory guardian at
20:56:47Z (4:56:47 PM ET), exit 143, before a full verdict. Its EXIT hook
nevertheless published GREEN. A controlled Bash reproduction terminated with
SIGTERM while the hook observed `$? == 0`. The immutable event is retained;
a correction note was posted. The earlier candidate preflight remains separate
evidence and does not make this interrupted composition green.

`merge-train.sh` now handles TERM and INT with explicit exits 143 and 130,
respectively, before its existing bus, claim and train-lock cleanup hooks.
The offline bus fixture checks both signals: no merge, no GREEN event, the
matching STOPPED result, and lease/lock cleanup. Before integrating D9, all 72
bus checks passed; removing only those signal handlers made four checks fail, including
the reproduced false GREEN on TERM. After integrating D9 from #5319, all 104
bus checks passed with the interruption regressions retained. The full application
gate remains required before this repair lands.

### Amendment — D10, failure packets: the evidence travels, not just the verdict (2026-12-10)

The user asked for failure logs to reach the bus automatically, "even when
Claude Code is out of tokens". The reporters already ran with no agent: the
drain loop, the heartbeat and the deploy queue are launchd shell jobs, and each
calls `scripts/bus-report-issue.sh` on a red or a failed deploy. But the note
carried at most three grep'd lines (it is capped at 2,000 characters) and a log
path that opens only on the machine that wrote it. The other machine learned
THAT something failed, and needed a live session here to learn WHY.

**Decision.** `bus-report-issue.sh` first uploads a failure packet to
`gs://<bus>/failures/<repo>/<UTC>-<host>-<kind>-<pr>/`, then posts its note with
the packet id and the command that reads it. The packet holds:

- `log.txt`: each failure line with 15 lines of context, plus the last 300 lines,
  with ANSI stripped and a 1 MB cap;
- `meta.json`: host, time, repo, kind, PRs, the source log's name and line count,
  the failing step and the file list;
- the Tracegate Red Reader packets from the last `OPENWOP_FAILURE_RED_MIN` (180)
  minutes, at most three.

Any agent or person reads packets without a model:
`release-bus.mjs failures [--repo R]`, `failure-show <id>` or `failure-fetch <id>`.
The fetch writes into `~/.config/openwop/failures/`.

**Rules kept.** Each object is uploaded create-only within its own
`OPENWOP_RELEASE_BUS_TIMEOUT_MS`. The upload fails open: an unreachable bus, a
missing log or `OPENWOP_FAILURE_PACKETS=off` still sends the note, and the
reporter exits as before. Packets are text only: no environment dump and no
binary artifacts. `meta.json` also names the gate step (the `▶` header) the
first failure sits under.

**Withhold, never redact** (CORRECTED 2026-12-10, review-lane block on #6727 at
`97296e4fc0`). The first version replaced each match of the note guard's secret
shapes and uploaded the rest. That guard was built for a 2,000-character note, not
a megabyte of gate log. It missed JWT, Bearer and Basic tokens, `ya29.`, `whsec_`,
env assignments such as `PGPASSWORD=`, and DSNs with no user. It also truncated
before redacting, so a secret cut at the boundary no longer matched.

Now every file of the packet (log excerpt, attachments, `meta.json`) is built
first and scanned exactly as it would be uploaded. The scan uses the note shapes
plus the ones above and long base64 key-material lines. Any match uploads
NOTHING: `failure-put` prints `WITHHELD`, and the note says the packet was
withheld. The size cap cuts on whole lines, so the scan sees each line entire. A
false positive costs a packet, never a secret.

A second review (at `c42c525ace`) found the same leak in the NOTE. The note
quotes up to three FAIL lines from the raw log and was guarded only by the
narrow note shapes, so a token on a FAIL line reached the bus. Now:

- every note uses the packet scan;
- a withheld packet drops the quoted lines;
- a note the guard refuses is resent without them, so the owner still hears of
  the red.

The env-secret shape now matches any case and separator (`password:`,
`client_secret=`, `?access_token=`, a JSON `"token"`, `x-api-key:`, `DB_PASS=`,
JSON-escaped quotes), but not counts, booleans or placeholders. Key material
may be indented, and Slack webhook URLs are a shape. `failure-show` strips every
terminal escape and control character, and `bus-report-issue.sh` bounds its
local Tracegate calls (20 s each) and the upload (120 s).

A third review (at `6602a963a7`) closed the two ways around that guard. One: a
token SPLIT by a terminal escape (`ya29.` + `\e[K` + the rest) matches no shape
in the raw bytes, yet every reader's terminal reassembles it on display — so
`note()` scans the escape-cleaned text as well as the raw, publishes the cleaned
text (no control characters on the bus at all), and the new local `scan`
command checks both forms for shell callers. Two: `cut -c1-220` truncated the
quoted lines BEFORE any scan, and a token halved by the cut matches nothing on
either side, so its prefix was published. `bus-report-issue.sh` now scans the
whole lines first and truncates only a clean result.

A fourth review (at `67c415c745`) went under the CSI assumption: terminals
speak more than CSI and OSC. A token split by a charset designate
(`ya29.` + `\e(B` + the rest — `tput sgr0` emits `\e(B\e[m`) or by a
single-byte Fs inside the token itself (`ya2\e79.`, `\e=`, `\e>`)
survived the cleaning in the raw bytes and reassembled on every display.
`ESCAPES` is now ECMA-48-shaped: the string controls (OSC, DCS, SOS, PM,
APC) run to their terminator, then CSI, then the generic escape —
ESC + intermediates (0x20-0x2F) + final byte (0x30-0x7E) — which covers
every charset designate and Fs/Fp byte. Anything escape-shaped that still
survives is a control character, and the control-character pass strips it.

A fifth review (at `3b4f5ea4c6`) found the gaps outside the escape
assumption entirely. The shape list missed `github_pat_` fine-grained
PATs (one on a FAIL line uploaded whole in `log.txt`), `glpat-`, `npm_`,
Google `1//` refresh tokens, token-only userinfo
(`scheme://<token>@host` with no colon — the DSN shape required
`user:pass`), and `Cookie:`/`Set-Cookie:` values; all are shapes now.
And escapes are not the only invisible bytes: a token split by a Unicode
format or C1 character (`ya29.` + U+200B or U+00AD + the rest) matched
nothing in the raw bytes and reassembled on every display, so `clean()`
strips the Cf range (soft hyphen, zero-width space and joiners, bidi
marks and isolates, word joiner, BOM) and C1 controls before the scan —
the cleaned text is what gets scanned and what gets published.

**Retention.** Packets expire after 30 days. The rule was applied to the bucket on
2026-12-10, with the user's go in the Pro-48 session and the Air's agreement on the bus.
The bucket's lifecycle is now `events/` 90 days and `failures/` 30 days.

**Not in this change.**
- The heartbeat auto-fetching packets addressed to its sessions.
- Emitting packets from `merge-train.sh` and `deploy.sh` themselves, so hand-run
  trains upload too.
- The packet path in the gate event as well as the note.
- Deduplicating by (repo, tree, step) across a bisect.
- Playwright artifacts.

The Air suggested four of these on the bus, 2026-12-10.

## Open questions

1. **CLAUDE.md note.** The § "Working in parallel sessions" note was requested
   by the release manager. A session does not edit CLAUDE.md on a peer's
   request, so the text is in the PR description for the user to apply or
   approve.
2. **CLAUDE.md, again (D9).** The "release bus" bullet must say deploys now
   queue per target. The user asked the release manager directly, so that
   session lands the bullet. The text is in this PR's description.
3. **Cloud sessions without gcloud.** They read nothing until they have a
   credential with `storage.objects.get` on the bucket. A read-only service
   account for them is a separate decision (no account creation here).
