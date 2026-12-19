# ADR 1224 — SPA shell cache: no shared key; the origin is the shared truth

Status: Accepted. P1 (#6660) and P2 (#6650) are implemented. P3 was read on 2026-12-13 on four releases: every serving instance's first shell already carried the new bundle, so P4 is not triggered. The `spa_shell_changed` half of the exit test cannot fire under `deploy.sh`'s order (see "P3 reading" in the implementation record).
Date: 2026-12-03
Plan tasks: CON-7 (Data A+ plan, WS6)

The plan asks to "move the SPA shell cache key to shared storage so instances
agree". This ADR decides **not** to add a shared key. Each instance already
checks the one shared source of truth (the hosting origin) at most every 10
seconds, and a database row would be a second copy of that truth that can be
wrong. What is still unmeasured is the per-instance window since #5840, so the
work here is a measurement, and one bounded follow-up if the measurement fails.
Host-only: no wire change, no RFC. Amends ADR 0384 (the owner of the shell).

## Context

### What exists (measured from code)

All of it is in `backend/typescript/src/features/publishing/routes.ts`:

- `shellCache`, `shellFetchedAt`, `shellRefreshing`, `shellRefreshStartedAt`
  and `shellEtag` are module-local (`:399-405`). Each instance has its own.
- A cached shell is refreshed when it is older than `OPENWOP_SPA_SHELL_TTL_S`
  (default 60 s, `shellTtlMs`, `:428-431`).
- The refresh is awaited inside the request for at most 1 s
  (`SHELL_REFRESH_AWAIT_MS`, `:493`). A refresh in flight for 15 s no longer
  blocks a new one (`SHELL_REFRESH_WEDGE_MS`, `:485`). Both are the fix for the
  16-minute wedge of 2026-08-08 (#3056).
- Between TTL refreshes, at most every 10 s (`SHELL_BUNDLE_CHECK_MS`, `:509`),
  the request path sends a `HEAD` for the cached shell's own
  `assets/index-*.js`. If it does not answer as JavaScript, the shell is
  refreshed at once with a cache-busted URL and `spa_shell_bundle_gone` is
  logged (`:555-567`, #5840). A `HEAD` that errors changes nothing.
- All of this runs only inside a `/` (or `/p/**`) document request. An idle
  instance does nothing and serves nobody.

`scripts/verify-deploy.sh:310-372` polls `/` with a browser user-agent after a
deploy and fails if the bundle is not served as JavaScript within 90 s. It
stops at the first good answer.

### The measured history

| Date | What was measured | Cause | Fix |
|---|---|---|---|
| 2026-08-02 | `/` served a shell naming a pruned bundle | 300 s TTL | TTL cut to 60 s |
| 2026-08-08 | 16+ minutes stale, zero `spa_shell_fetch_failed` | detached refresh never resumed under CPU throttling | awaited refresh + wedge bound (#3056) |
| 2026-11-12 | 6+ minutes on one instance, zero fetch failures | TTL bounds the window only if each refresh returns the new shell | bundle `HEAD` check every ≤ 10 s (#5840) |
| 2026-11-13, -15 | about 1 minute, twice | one TTL | same |

No per-instance window has been recorded since #5840. CLAUDE.md says so: "Read
that log line after a hosting release before believing either number here."

### What the plan asks

CON-7: one shared key so instances agree, for example a row holding the current
bundle hash that every instance compares on its 10 s check, written by the
first instance to refresh or by the deploy script.

### Boundaries audit

| Concept | Single owner today | This ADR |
|---|---|---|
| The shell and its cache | `features/publishing/routes.ts` `spaShellHtml` (ADR 0384 Phase 4) | unchanged owner |
| Which shell is current | the hosting origin (`OPENWOP_SPA_SHELL_URL`) | stays the only truth |
| Post-deploy shell probe | `scripts/verify-deploy.sh` (H91) | extended, not duplicated |
| Cross-instance signal | `Storage.publish` / `subscribe` (`storage/storage.ts:2154-2156`) | reused if D4 is built |
| "No storage on the request path" | ADR 1174 | applied to `/` here |

## Decision

### D1 — No shared row and no shared key

The hosting origin already is the key every instance compares against. A row
in `host_ext_kv` holding the bundle hash adds nothing the origin does not say,
and it can only be consulted in two ways, both worse:

- **Read per request.** Refused. `/` is the hottest anonymous path, and ADR
  1174's rule is zero storage calls on such a path.
- **Read on an interval.** Then it is the same ≤ 10 s check, pointed at a copy.
  The copy is wrong whenever its writer is wrong: an instance that was handed a
  stale shell by a CDN edge writes the old hash back; a white-label deploy that
  does not use `scripts/deploy.sh` never writes it; a failed frontend deploy
  after a successful key write names a bundle that does not exist.

The 6-minute divergence that motivated CON-7 was not instances disagreeing
about a key. It was one instance never learning that its bundle was gone,
because nothing checked between TTL refreshes. #5840 added that check against
the origin. A shared key would have added the same check against a copy.

### D2 — The per-instance window, stated

After a hosting release, an instance that receives `/` traffic serves the old
shell for at most: 10 s (until its next bundle check) + 1 s (the awaited
`HEAD`) + 1 s (the awaited busted refresh). The request that runs the check
gets the new shell when both finish inside their deadlines. That is a bound
from code, **not a measurement**.

Two cases are not covered by the bundle check, and a shared key covers neither:

- A CDN edge still answers the pruned bundle as JavaScript to the instance.
  The instance keeps the old shell until its TTL refresh (≤ 60 s). Visitors
  behind other edges may get `text/html` for that bundle in that minute.
- A release that changes the shell but keeps the bundle reachable (no prune).
  Instances then serve different, working app versions for up to one TTL. That
  is version skew, not an outage.

### D3 — Measure the per-instance window (the only code this ADR requires)

- `routes.ts` logs one line when a refresh replaces the cached shell with a
  different bundle: `spa_shell_changed { reason: 'ttl' | 'bundle_gone',
  staleForMs }`, where `staleForMs` is the time since the last request on this
  instance that saw the old bundle answer as JavaScript (0 when unknown). No
  tenant data, no request data. One line per release per instance.

  > **CORRECTED 2026-12-06 (P1):** the field is `reasonCode`, with the values
  > `shell_changed_bundle_gone` and `shell_changed_ttl`, not `reason: 'bundle_gone' |
  > 'ttl'` (and not `spa_shell_bundle_gone`, which would double every text
  > search for the existing `spa_shell_bundle_gone` warning). The logger hashes `reason` as free text (ADR 0900 D2), so a probe
  > could not count it; `reasonCode` is the closed vocabulary in
  > `observability/logReasonCodes.ts`. The line also carries `bundle` and
  > `previous` (bundle paths only). Found by the P1 test: the first draft logged
  > `reason: "pii_…"`.
  >
  > **`staleForMs` is measured from serving, not from the clock (P1 review).**
  > "Time since the last request that saw the old bundle live" counted idle
  > time: an idle instance released at T+5 min and next hit at T+10 min logged
  > 600 000 although its next request got the new shell. It is now the time
  > from the last bundle check that saw the old bundle live to the last request
  > this instance served the old shell, and `null` (not 0) when no check saw it
  > live. The bar reads it unchanged.
- `verify-deploy.sh` keeps polling after the first good answer until it has
  **six consecutive** good answers 5 s apart (30 s), so one healthy instance
  cannot hide a stale one, and prints the time of the last bad answer. Budget
  unchanged (`SHELL_CONVERGE_S`, 90 s).
- The bar: on three consecutive frontend deploys, every `spa_shell_changed`
  line has `staleForMs ≤ 15000`, and `verify-deploy.sh` reports the last bad
  answer at ≤ 20 s. Met: CON-7 closes with no further code. Not met: D4.

### D4 — If the bar is not met: a pointer broadcast, never a key

Recorded now so it is not re-decided later. The instance that logs
`spa_shell_changed` also publishes the new bundle path on the storage pub/sub
(`Storage.publish('spa-shell', <bundle path>)`). Every instance subscribes
once. A receiver whose cached bundle differs marks its cache expired in
memory, so its next `/` request refreshes from the origin with a cache-bust.

- The message is a hint to re-ask the origin. A receiver never serves, stores
  or trusts the payload.
- No read and no write on the request path. One publish per release per
  instance.
- Fail-open: storage down or the listener disconnected means no message, and
  the instance behaves exactly as today (10 s check, 60 s TTL).
- SQLite: the pub/sub is an in-process emitter and there is one instance, so
  it does nothing.
- A superseded revision's instance gets the message too. It serves no `/`
  traffic (0 %), so its shell does not matter either way.
- Flag: `OPENWOP_SPA_SHELL_BROADCAST=off` for one release.

### D5 — What does not change

`OPENWOP_SPA_SHELL_TTL_S`, the awaited refresh, the wedge bound, the bundle
check and "stale beats broken" all stay. Existing installs see no behaviour
change from D3. Nothing is stored, so there is nothing for Data Health to
show; the signal is the log line and the deploy probe.

## Alternatives weighed

- **A `host_ext_kv` row with the bundle hash, read on the 10 s check.**
  Rejected (D1): the same cadence against a copy that has three ways to be
  wrong, plus one storage read per instance per 10 s on a request path.
- **The deploy script writes the key (or calls the backend) after the hosting
  deploy.** Rejected: white-label operators deploy hosting their own way, so
  the mechanism would work only on installs that use `scripts/deploy.sh`. It
  also needs a deploy credential for a data write.
- **Check the bundle on every request.** Rejected: an outbound `HEAD` per `/`
  request. The 10 s floor exists for that reason.
- **Validate assets before caching a shell.** Already rejected in the code's
  own note (`routes.ts`, "NOT DONE, deliberately"): the shell is consistent at
  fetch time and goes stale later.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Rollback |
|---|---|---|---|
| P1 | `spa_shell_changed` log line with `staleForMs` | `adr0384-shell-url.test.ts`: origin swaps the shell and prunes the old bundle; one line, `reason: 'bundle_gone'`, `staleForMs` within the fake clock's step. Sabotage: log before the cache is replaced → the bundle in the line is the old one | revert the PR |
| P2 | `verify-deploy.sh` six-in-a-row probe | `scripts/test-verify-deploy-shell.sh` against a stub that answers bad on every third request: must fail. Sabotage: restore "stop at first good" → passes | revert the PR |
| P3 | Read the bar on three frontend deploys; record the numbers in this ADR | **Blocked on time**: needs three real hosting releases | — |
| P4 (only if P3 fails) | D4 broadcast | two `spaShellHtml` module instances over one in-memory pub/sub: instance A refreshes, instance B's next request refreshes without waiting 10 s. Sabotage: drop the publish → B still serves the old shell. A two-process Postgres case in the ADR 1200 lane | `OPENWOP_SPA_SHELL_BROADCAST=off` |

No phase needs cloud spend.

## A+ exit test

The plan's WS6 exit test has no line for CON-7. This ADR's line: after a
frontend deploy, every instance that serves `/` serves a shell whose bundle
answers as JavaScript within 15 s of the release, shown by `spa_shell_changed`
lines and the six-in-a-row probe on three consecutive deploys; and a `/`
request performs no storage call (asserted by a test that counts storage calls
on the human-shell path: zero).

> **CORRECTED 2026-12-13 (P3 reading): under `scripts/deploy.sh` the
> `spa_shell_changed` half of this line never fires, and that is not a fault.**
> The deploy creates a new backend revision about 35 s before the hosting
> release. The new instance fetches the shell only when a browser asks it for
> the human shell, and the first browser to do so is the probe, about 5 s after
> the release. So the first shell each instance holds is already the new one.
> `previous` is undefined, and there is no change to log. The line fires only
> when a browser loads the human shell during that gap, or on a hosting-only
> release. Under this deploy order, the bar is read from the probe's answers,
> the request log and the absence of `spa_shell_bundle_gone`. The log line still
> covers releases made outside `deploy.sh`, which is what white-label operators
> do.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | `features/publishing` (ADR 0384); deploy probe in `scripts/` |
| Toggle or flag | None for P1–P2 (host infrastructure). `OPENWOP_SPA_SHELL_BROADCAST` only if P4 is built |
| Workflow / node pack / agent pack / chat | None — host infrastructure |
| Public surface | None. No route added or changed |
| RBAC + tenant isolation | Not applicable: the shell is the same for every anonymous visitor; the log line and the pub/sub payload carry no tenant data |
| Replay / fork safety | Not applicable: no run state |
| Frontend | None |

## RFC verdict

Host-extension only. Nothing on the OpenWOP wire changes. No RFC.

## Plan-vs-architecture corrections

- **CON-7 assumes the instances disagree about a key.** They do not hold a key
  to disagree about; each holds a copy of the shell and checks the origin. The
  measured divergence was a missing check, fixed in #5840 after the plan's
  source review. A shared key is not built.
- **"So instances agree" is restated** as a bound on how long any one instance
  may serve a shell whose bundle is gone (D2), because that is the user-visible
  failure.

## Amendments this ADR makes

- **ADR 0384, § phase table, row "4 — hreflang + platform-origin rewrite +
  cache".** Add beneath the table:

  > **CORRECTED 2026-12-03 (ADR 1224):** the shell cache this phase added is
  > per instance and stays per instance. A shared cache key was weighed and
  > rejected (the hosting origin is the shared truth; each instance checks it at
  > most every 10 s, #5840). The post-release window and how it is measured are
  > in ADR 1224 D2–D3.

## Open questions

- [ ] The per-instance window since #5840 is **unknown — not measured**. P3
      measures it. I did not read production logs for this ADR.
- [ ] Whether Firebase Hosting can answer a pruned bundle from an edge cache to
      the Cloud Run region is assumed possible, not observed (D2, first bullet).
- Assumption: `Storage.subscribe` is safe to hold for the life of the process
  from a feature module (the kanban fan-out does so). Checked only at the
  interface (`storage/storage.ts:2147-2156`), not at the listener.

## Implementation record

| Phase | Commit / PR | Test |
|---|---|---|
| P1 | #6660 (`383dbbcb3`, `11f9d1661`) | `adr0384-shell-url.test.ts`: the bundle-gone case serves the old shell 4 s after the live check, then logs `staleForMs` 4000; a TTL case with no check logs null; an idle instance (10 quiet minutes) logs 0. Sabotage, run: moving `shellCache = body` below the log line turns all three log cases red. |
| P2 | #6650 (`59e283d9e`, `dc6554ed5`) | `scripts/test-verify-deploy-shell.sh` (9 checks, wired into `ci.sh` beside `test-deploy-gates.sh`). Sabotage, run 2026-12-07: forcing the streak compare to 1 ("stop at the first good answer") turns 2 of 9 checks red, both "third" checks (the stub that answers stale on every third request); setting the default streak to 1 turns 4 red. |

> **P2 as built.** The probe moved out of `verify-deploy.sh` into
> `scripts/lib/spa-shell-probe.sh` so it can be tested alone. It needs six good
> answers in a row, 5 s apart, within `SHELL_CONVERGE_S` (90 s). It prints the
> time of the last bad answer, which is the number P3 reads. One addition to D3:
> when the budget is too short for six answers, the probe asks for as many as fit
> (`budget / 5 + 1`). So `SHELL_CONVERGE_S=0`, which the gate tests'
> stubs use, is still one look. The browser user-agent ratchet in
> `test-deploy-gates.sh` now follows the probe into the lib file. P1 (the
> `spa_shell_changed` log line) is not in this PR.

### P3 reading, 2026-12-13

Read from Firebase Hosting's release list for `app-openwop-dev`, each release's
file list (its `assets/index-*.js`), and the Cloud Run request and application
logs for `openwop-app-backend` from 10 Dec 15:00 to 13 Dec 14:40 UTC. This was a
read-only measurement from Pro-4, with no deploy and no cloud spend.

**Releases that changed the bundle.** Hosting-only releases on 12 Dec (01:53,
02:44 rollback, 02:58) kept `index-1r_qSuuM.js`, so they do not count.

| Release (UTC) | Bundle | New revision created | First browser `/` on it | Probe answers on `/` |
|---|---|---|---|---|
| 11 Dec 00:14:08 | `index-B8aMvXPh.js` | 01363, 00:12:57 | 00:14:12 (+4.5 s, the probe) | 6, 00:14:12 to 00:14:40 |
| 11 Dec 01:17:05 | `index-1r_qSuuM.js` | 01364, 01:15:32 | 01:17:09 (+4.6 s, the probe) | 6, 01:17:09 to 01:17:37 |
| 13 Dec 11:13:37 | `index-Dx7I98s_.js` | 01370, 11:11:57 | 11:13:42 (+5.0 s, the probe) | 7, 11:13:42 to 11:14:16 |
| 13 Dec 14:13:53 | `index-BcICT1Yv.js` | 01371, 14:12:07 | 14:13:57 (+4.9 s, the probe) | 7, 14:13:57 to 14:14:36 |

- **The probe passed on every deploy.** It stops at six good answers in a row
  and otherwise keeps asking for 90 s (about 17 answers), so stopping at six or
  seven means it passed. Six answers means all six were good. Seven means
  exactly one bad answer, and the six good ones in a row must follow it, so the
  bad one is the first (release +5 s).
  So on all four, `/` served a working bundle by release +11 s at the latest,
  inside the 15 s bar. The deploying machine's probe output names the bad answer
  exactly; it was asked for on the release bus.
- **No stale shell was served.** On the 14:13 release, the only browser to reach
  the new instance before the release was an iPhone at 14:13:22. It got the
  prerendered page (`publishing_doc_serve` outcome `prerender_served`), which
  does not fetch the shell. The instance's first `human_shell` was 14:13:58.
  The other three releases show no browser `/` request on the new revision
  before the probe.
- **Logs:** `spa_shell_changed` 0, `spa_shell_bundle_gone` 0. There was one
  `spa_shell_fetch_failed` (12 Dec 11:10:22, a 5 s timeout, not near a release;
  the last good shell kept serving). Info lines do reach the log
  (`publishing_doc_serve` is info), so the zero is real, not a filter.

**Verdict:** the bar holds on four consecutive bundle-changing releases, so P4
(the broadcast) is not needed. The storage-call half of the exit test is P1's
test. Follow-up, not built: a `spa_shell_loaded` info line on an instance's
first fetch (bundle and ms since start) would let the log alone show this,
without the request log.
