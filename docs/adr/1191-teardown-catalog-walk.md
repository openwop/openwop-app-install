# ADR 1191 — Tenant teardown and org delete compared against a catalog walk

Status: Accepted (2026-11-29) for the compare phase (P1), implemented in the PR
that carries this ADR. P2 (REF-5b, the destructive switch) and P3 (REF-4 step 2)
are Proposed. Data A+ plan Wave 3, WS12 (referential integrity), items **REF-5**
and **REF-4 step 1**. Builds on ADR 1182 (the data catalog: `tenantKey`,
`references`), ADR 1188 (the catalog delete engine in compare mode, whose
pattern this follows) and ADR 1161 (the `onOrgDeleted` hooks). Host-only: no
wire change, no RFC.

## Context

**Tenant teardown** runs in two lanes, each a hand-sequenced list:

| Lane | Where | Steps |
|---|---|---|
| account delete | `routes/account.ts` `DELETE /host/openwop-app/account` | usage buckets → SQL tables → secret cache → kanban → owned workflow defs → approval index → hostext walk → durable surfaces → vectors → active workspace → toggle overrides → memberships |
| anon sweep | `retentionSweepDaemon.ts` `pruneAbandonedAnonTenants` | owned workflow defs → (hostext, toggles, usage, SQL, vectors) or (toggles, usage, SQL, hostext, vectors) by anchor → secret cache |

Every step after the first two was added when someone found the store the list
before it forgot (KT-D1 kanban cards, ADR 0473 `wfreg:` and the approval index,
the durable `hostsurf:` keyspace, KB-2 vectors, ADR 0434 the active-workspace
preference, ADR 0292 toggle overrides). Nothing says whether the list is now
complete, and a teardown that crashes half-way leaves no trace of how far it
got.

**Org delete** (`accessControlService.deleteOrg`) refuses while the org still
holds business rows (RI-7, refuse-while-populated), deletes its access-control
scaffolding itself, then runs the ADR 1161 hooks that features registered by
hand (`orgs.invitations`, `webinars.sync-state`,
`cms.experiments-legacy-migration`). The catalog declares 26 references to
`access-orgs`, but nothing compares them with those hooks.

The catalog (ADR 1182, all 608 namespaces declared on this branch) now carries
enough to generate both lists. As in ADR 1188, switching over blind would turn
every wrong declaration into deleted (or kept) data, so the generated walk runs
beside the hand lists first and reports where they differ.

## Decision

### D1 — The generated teardown plan

`host/tenantTeardownWalk.ts` `planTenantTeardown(entries)` lists every declared
collection that can hold a tenant's rows (every `tenantKey` except
`host-global`), plus every store outside the feature store that one of them
references (`run`, `wfreg`, `sql:<table>`) as an `external` step. It orders them
by the declared references: a store is listed before every store it points at,
so a child is deleted before its parent (Kahn's algorithm, alphabetical ties).
A reference cycle is broken at the alphabetically first store, which is flagged
`cycle: true`, and counted. A namespace with no declaration is reported in
`undeclared`, never planned. Self-references order nothing.

### D2 — Compare mode: probe after the hand teardown; delete nothing

When a lane has finished, it calls `runTeardownCompare(storage, tenantId,
touched)`. The compare runs in the background (at most one per instance; one
arriving while it runs is skipped and counted), and walks the plan:

| Store keying | Probe |
|---|---|
| `id-prefix` | one prefix read of `hostext:<ns>:<tenant><sep>` (`sep` from `rowKey`, else `:`, which also covers `::`), LIMIT `rowsPerStore + 1` |
| `indexed` | one read of the `hostextidx:<ns>:<tenant>:` slice, LIMIT 1 (a stranded marker is itself a leftover row), then the `field` probe; a matched row with no `tenantId` costs one budgeted marker point read |
| `field` | one `kvListContaining(hostext:<ns>:, "<tenant>")` read, LIMIT `rowsPerStore + 1`; a row counts only when its `tenantId` is the tenant; a matched row with no `tenantId` is `skipped` |
| `external` | not probed (the SQL half is one transaction; `wfreg` and `run` have their own steps). Neutral. |

> **CORRECTED 2026-11-29 (review of #6423, H3): the LIMIT did not bound the
> scan.** `kvListContaining(prefix, needle, n)` stops after `n` MATCHES, so on a
> large namespace with few matches (the normal case after a teardown) the
> database read the whole prefix. The `field` and `indexed` probes now call
> `kvScanContaining(prefix, needle, { limit, scanCap, timeoutMs })`, a new
> optional Storage method in both adapters: the key range is cut at `scanCap`
> keys in the database (an ordered index range, `USING ~<~` on Postgres, the
> primary-key range on SQLite), only that slice is filtered by the needle, and
> the method reports how many keys the range held (read to `scanCap + 1`). A
> store whose range was cut is `incomplete`. On Postgres both statements run in
> one short transaction under `SET LOCAL statement_timeout` = the compare's
> remaining wall budget. `OPENWOP_TEARDOWN_COMPARE_SCAN_CAP`, default 5000. A
> probe that throws (a timeout) makes that one store `incomplete`, never the
> whole compare. A backend without the method falls back to the paged
> `readSource` read (bounded by `rowsPerStore`), never to an unbounded scan.
>
> **CORRECTED 2026-11-29 (review M1): an `indexed` store whose rows carry no
> `tenantId` is `markers-only`, not `clean`.** The needle scan only finds rows
> whose JSON names the tenant, so for such a store only its index markers were
> checked, and the index tolerates a missing marker (FU-DATA-1). One bounded
> sample (the store's first three rows) decides whether its rows carry a
> tenant field. A `markers-only` store is listed with its own status and
> total, and a compare with one is not `complete`, so it cannot count toward
> the REF-5b bar. Such a store reaches the bar only once its rows carry a
> tenant the probe can read (a `tenantId` field, or the ADR 1180 `tenant_id`
> column once reads use it).

Per store: `clean`, `leftover` (rows or markers left), `incomplete` (nothing
found, but `truncated` or `skipped > 0`), `not-reached` (budget), `external`.
The result carries two diffs:

- **leftover**: declared stores that still hold the tenant's rows after the
  hand teardown (what the hand list missed);
- **undeclared**: stores the hand list touched that the catalog does not
  declare. Static half: each step's named stores (`TENANT_TEARDOWN_STEPS`)
  that are neither a catalog namespace nor an external target a declared
  reference names (today `sql:*`, `sql:managed_provider_usage`,
  `sql:media_provider_usage`, `hostsurf:*`, `vector:host_vectors`). Dynamic
  half: namespaces `purgeTenantHostExt` deleted rows from that the catalog does
  not declare (it gained an optional `onPurged` observer, expand-only), and
  `hostext:<ghost>` when its ghost walk deleted rows of a namespace no live
  collection owns. The anon lane's injectable hooks report no namespaces, so
  its undeclared diff is the static half only.

> **CORRECTED 2026-11-29 (review, LOW): both halves changed.** The anon lane's
> `purgeHostExt` hook now takes the same optional `onPurged` observer, so its
> dynamic half is reported too. And a registered tenant purge hook
> (`registerTenantPurgeHook`, which names no collection) that deleted rows is
> reported as `purge-hook:<id>`; it is `undeclared` unless `<id>` is itself a
> declared namespace.

Bounds, as reviewed on #6414: a database `LIMIT` on every read
(`OPENWOP_TEARDOWN_COMPARE_ROWS_PER_STORE`, 50, + 1); a read budget
(`OPENWOP_TEARDOWN_COMPARE_MAX_READS`, 2000) and a wall-clock budget
(`OPENWOP_TEARDOWN_COMPARE_BUDGET_MS`, 30 000) checked before each store AND
before each per-row point read. A compare is `complete` only when no store is
`incomplete` or `not-reached` and none was `truncated`. The budgets are larger
than ADR 1188's because a teardown is rare and walks ~560 stores, not one
reference list; at most one runs per instance.

It never deletes or changes a data row and never throws into, delays or changes
the teardown: the trigger returns at once and catches everything; the compare
catches and logs (`teardown_compare_failed`).

> **CORRECTED 2026-11-29 (review, LOW): "the trigger returns at once" is now
> true of the account lane only.** The anon sweep AWAITS its compare
> (`compareTeardownNow`) instead of skipping when another compare is running:
> nobody waits on that lane, and a skipped compare was lost evidence. It still
> never throws into the sweep. `OPENWOP_TEARDOWN_COMPARE=false`
turns it off; unset it is on except under `NODE_ENV=test` (the ADR 1188 rule).

Log line `teardown_compare` (warn when there is a leftover): the lane, totals,
up to 50 leftover store names and the undeclared stores. **No tenant id**: the
line outlives the tenant it would name.

> **CORRECTED 2026-11-29 (review H2): D2 said no tenant id outlives the tenant,
> and D4 kept one forever.** The progress record was keyed
> `tenant-teardown:progress:<tenant>` and named the raw tenant in its `tenant`
> field, and a `failed` record was never deleted, so a failed account delete
> kept the deleted person's tenant id indefinitely. The rule above now holds
> for the record too: an `account` record is keyed `…progress:h:<hash>` and its
> `tenant` field is `sha256:<32 hex>`; it never holds the id. An `anon` record
> keeps the raw id, because the sweep needs it to retry and an anonymous id is
> not personal data. Every record carries `expiresAt` (30 days after its last
> write, also written to the ADR 1180 `expires_at` column), is hidden from
> Data Health once expired, and is deleted by the anonymous-tenant sweep. See
> D4.

### D3 — The summary row and Data Health

One host-global row, `tenant-teardown:summary`, outside the `hostext:` keyspace
(the ADR 1188 non-`hostext:` summary-row pattern), folded by CAS with three
tries: `since`, `compares`, `withLeftover`, `lastLeftoverAt`, `complete`,
`incomplete`, `lastIncompleteAt`, `completeInWindow`, `skipped`, `byLane`,
`byStore` (store name → leftover count, capped at 200) and `undeclared` (store
name → count, capped at 100). Store names and counts only, never an id.

Data Health (ADR 1167) gains three checks; the page localizes them in four
locales:

- `teardown-walk` (`not-run` / `clean` / `leftover`, always `info`): compare mode
  deletes nothing, so a leftover is evidence for the switch, read from the log.
- `teardown-progress` (`none` / `running`, `ok`; `stalled`, `attention`): see D4.
  Attention because a stalled or failed teardown means a person's data may be
  partly deleted, and an operator can act (retry the delete).

  > **CORRECTED 2026-11-29 (review H2, M2, M3).** "An operator can act (retry
  > the delete)" was not true: an operator cannot delete someone else's
  > account, and an anon teardown had no retry. The codes are now `none` /
  > `running` (`ok`), `stalled` (`attention`, at least one unfinished record
  > updated in the last 7 days), `stalled-old` (`info`, all older than 7 days)
  > and `unreadable` (`unknown`, the list could not be read; it used to fall
  > back to an empty list and read `ok`). Params split the unfinished records
  > by lane, name the last finished step of each account record
  > (`accountSteps`) and carry `truncated` when more records exist than the
  > bounded read. The action says what is true per lane: anon teardowns are
  > retried by the next sweep; an account deletion stopped after the named
  > steps, its data may be partly deleted, the person saw an error and can
  > delete again, and the record expires after 30 days. It also names the
  > crash window: a running record with no progress for 15 minutes.
- `org-subscribers` (`clean` / `diff`, `info`): see D6.

### D4 — The progress record, and the idempotency audit

Each teardown writes `tenant-teardown:progress:<tenant>`: `lane`, `status`
(`running` / `failed`), `startedAt`, `updatedAt`, `lastStep`, and every finished
step with its time. It is written after each step, **deleted** when the
teardown finishes, and kept as `failed` when the lane throws. A new run for the
same tenant keeps the earlier steps as history. A `running` record not updated
for 15 minutes reads as `stalled` on Data Health. The record is written with no
`tenant_id` stamp and names the tenant in a `tenant` field, not `tenantId`, so
neither the SQL half of the teardown (which deletes every row stamped with the
tenant) nor any JSON-`tenantId` probe ever treats it as the tenant's own row.
Progress writes are best-effort and never fail the teardown; they are not gated
by the compare flag.

> **CORRECTED 2026-11-29 (review of #6423).**
>
> - **H1: a finished teardown could be re-marked `failed`.** In the account
>   route, `done()` deleted the record, but a throw from anything after it (the
>   erased event, the reply) reached the catch, whose `progress.failed()`
>   wrote the record back as `failed`. The recorder now has a `finished` flag:
>   after `done()`, `step()`, `failed()` and `heartbeat()` do nothing, and both
>   lanes set `progress = null` after `done()`. Writes are serialized, and
>   `done()` waits for queued writes before it deletes, so no late write can
>   recreate the record.
> - **H2: records never expired and nothing cleared them.** Each write now
>   carries `expiresAt` (30 days). `sweepTeardownProgress`, run first by
>   `pruneAbandonedAnonTenants` on every tick (even with the anon lifecycle
>   off, because those tenants are already partly deleted), deletes expired
>   and malformed records and returns the `anon` records that are `failed` or
>   stalled. The sweep runs those teardowns again from the record alone (the
>   anon steps are all idempotent, per the audit below), within the same batch
>   of five, honouring a legal hold, and audits `retried: true`. So the
>   progress record is a second anchor: a tenant whose enumerator anchor was
>   already deleted is still finished. Account records are never retried
>   automatically (two steps need the request's subject); they expire. The
>   account lane's record holds only a hash of the tenant id (see the D2
>   correction).
> - **M3: a long step read as stalled.** The recorder has a throttled
>   `heartbeat()` (at most one write per 30 s); both lanes call it from the
>   hostext purge's `onPurged` callback, the one step that walks hundreds of
>   collections. A step that writes nothing for 15 minutes (a crashed
>   instance) still reads as stalled, and the action text says so.
> - **LOW:** `parseProgress` validates the status, the lane, every time and
>   every step id, and drops a record that fails rather than half-trusting it.

This PR only RECORDS progress. Resume-from-step would re-run the remaining
steps; whether that is safe was checked per step (`TENANT_TEARDOWN_STEPS`):

| Step | Idempotent | Resumable from the record alone | Why |
|---|---|---|---|
| `usage-buckets` | yes | yes | `DELETE … WHERE tenant_id = $1 OR LIKE` |
| `sql-tables` | yes | yes | one transaction of `DELETE WHERE tenant_id`; a re-run deletes 0 |
| `secret-cache` | yes | yes | in-process cache clear; per instance only |
| `kanban` | yes | yes, **before `hostext`** | re-lists the tenant's boards; needs the board rows the hostext walk deletes (KT-D1) |
| `owned-workflow-defs` | yes | yes, **before `hostext`** | reads the ownership rows the hostext walk deletes; a crash between a def delete and its ownership-row delete re-runs both, and deleting a missing def is a no-op |
| `approval-index` | yes | yes | `listByPrefix` + delete |
| `hostext` | yes | yes | ADR 0284: "idempotent and resumable: a re-run finds nothing left" |
| `durable-surfaces` | yes | yes | skip-scan + delete |
| `vectors` | yes | yes | per-backend delete by tenant; a failed backend is named |
| `active-workspace` | yes | **no** | keyed by the caller's SUBJECT, which the record does not hold |
| `toggle-overrides` | yes | yes | removes the tenant key from each config if present |
| `memberships` | yes | **no** | the membership list is computed from the subject before the wipe; `deleteMember` returns false for a gone row and skips a sole-owner conflict |

Not in the record: the account lane's pre-steps (Stripe cancel, which reads
each subscription first and is safe to repeat; the session-epoch bump and
delegation revocation, which re-run harmlessly) run before the record starts.
So the data steps are all idempotent; two are not resumable without the request
(the subject). A resume (REF-5b) must either store the subject in the record or leave those
two steps to the user's retry, which today re-runs the whole route anyway.

### D5 — The switch bar (REF-5b), and rollback

As ADR 1188 P2: `teardownDaysWithoutLeftover(summary, now)` is 0 until
`completeInWindow >= REF5B_MIN_COMPLETE_COMPARES` (10; teardowns are far rarer
than deletes) and otherwise the whole days since the later of the last leftover,
the last incomplete compare and the first compare. An incomplete compare
restarts the window exactly as a leftover does. The destructive switch needs
**14 days** on that bar **and** an empty `undeclared` list (each undeclared
store declared in the catalog, or accepted by name in this ADR as one the walk
will call by hand), per lane.

**REF-5b** (Proposed) then replaces the hand sequence with the generated walk
deleting in plan order, one lane at a time (anon first: no request context,
re-surfaces on failure), with the progress record driving resume. The hand
sequence stays in the code behind `OPENWOP_TEARDOWN_ENGINE=walk|hand` for one
release.

> **CORRECTED 2026-11-29 (end-of-wave grade, TDW-4): `complete` ignored what
> the walk cannot see.** The result and the summary now carry `unprobed`: every
> store the walk did not read that can hold a tenant's data (external steps
> such as `run` and `sql:*`, `wfreg` when no ids were passed, the host-global
> stores the hand list purges such as `feature-toggle` and
> `workspaces:active-pref`, `hostsurf:*`, `vector:host_vectors`). The switch
> bar above therefore also needs every `unprobed` store probed or accepted by
> name in this ADR, per lane, exactly as `undeclared` does. None is accepted yet.

**Rollback.** P1: `OPENWOP_TEARDOWN_COMPARE=false` stops the compare; the
summary and progress rows are inert data (delete the two key prefixes if
wanted). Nothing else changes behaviour: the teardown order, the steps and
`deleteOrg` are untouched. REF-5b: `OPENWOP_TEARDOWN_ENGINE=hand`.

### D6 — Org delete: generated subscribers (REF-4 step 1)

`host/orgDeleteSubscribers.ts` `planOrgDeletedSubscribers(entries)` generates one
subscriber per catalog reference to `access-orgs` with `onDelete` `cascade` or
`unlink` (`catalog:<source>.<field>`). `refuse` references are the RI-7 guard's
(counted as `refuseGuarded`, never a subscriber); `keep` references need none.

`compareOrgDeletedSubscribers` diffs that list against the hand coverage:
`deleteOrg`'s own cascade (`ORG_DELETE_OWN_CASCADE`, exported beside the code
that does it) plus each hook's declared collections. `onOrgDeleted(id, hook,
{ collections })` gained the optional third argument (expand-only), and the three
hooks now name what they delete. The diff is `missing` (implied, no handler),
`undeclared` (a handler deletes from a store that declares no org cascade) and
`unmapped` (a hook naming no store). Data Health computes it live
(`org-subscribers`); it is a comparison of registrations and declarations, so it
needs no row. **Refuse-while-populated is unchanged**: nothing here runs on the
delete path.

On the committed catalog, every implied subscriber is covered (`access-teams`,
`-members`, `-groups`, `-custom-roles` by `deleteOrg`; `orgs:invite` by the
invitations hook). The diff today is `undeclared`: `webinars:sync-state` and
`experiments:legacy-migration` hold the org only in their keys, and
`orgs:invite-hashidx` is a derived index, so none declares an org cascade. That
is the expected first finding: those three need either an org reference the
catalog can express (a key-component reference, an ADR 1182 extension) or an
accepted-by-name entry before REF-4 step 2 generates the hooks.

> **CORRECTED 2026-11-29 (review M4): those three are now accepted by name, as
> `coveredByKey`.** `onOrgDeleted` takes `keyedByOrg: true` (every collection
> the hook names) or a list of the keyed ones. The webinars and cms hooks mark
> theirs `true`; the invitations hook marks `orgs:invite-hashidx` (reached
> through its invite). A keyed collection is reported under `coveredByKey`
> and never counted in `diffs`, so on the committed catalog with the real
> registrations the check reads `clean` (`missing` and `unmapped` 0, no
> unkeyed `undeclared`). An `undeclared` collection that is NOT marked keyed
> still counts: a hook deleting from a store with no org link anywhere is a
> real finding. The webinars and cms registrations moved into exported
> functions (`registerWebinarSyncOrgDeletedHook`,
> `registerLegacyMigrationOrgDeletedHook`) that the features' `registerRoutes`
> call, so a test can register the real hooks (review M5).

## Alternatives weighed

- **Switch the teardown to the walk directly.** Rejected, as in ADR 1188: the
  declarations have never been tested against a real teardown, and a missing
  store is permanent data left behind after a person asked for deletion.
- **Run the compare BEFORE the teardown** (what the walk would delete). Says
  nothing about what the hand list missed; the after-state is what matters for
  erasure.
- **Persist the org-subscriber diff in a row.** It is a pure function of the
  boot-time registrations and the catalog, so a row would only go stale.
- **Keep progress rows after success.** Grows one row per deleted tenant, and
  names a deleted tenant forever. Deleting on success leaves exactly the
  unfinished ones.

## Phases

| Phase | What | Status |
|---|---|---|
| P1 (REF-5, REF-4 step 1) | Plan, compare after both lanes, summary row, progress record, idempotency audit, org-subscriber diff, three Data Health checks | implemented (this PR) |
| P2 (REF-5b) | The walk deletes, per lane, after D5's bar; the progress record drives resume | Proposed |
| P3 (REF-4 step 2) | Generated `onOrgDeleted` subscribers replace the hand hooks once the diff is empty | Proposed |

> **UPDATED 2026-12-03 (ADR 1222 D10):** row P3: the cascade that replaces
> refuse-while-populated is ADR 1222 D10.

P1 tests: `backend/typescript/test/adr1191-teardown-catalog-walk.test.ts`: (1)
plan order, host-global and undeclared excluded, externals planned, a cycle
flagged; (2) a forgotten store is the one leftover, a stranded marker and an
id-prefix slice count, another tenant never does, and the compare changes no
row; (3) undeclared stores named (static, dynamic, ghost), declared ones not;
(4) complete vs incomplete (truncated, skipped, read budget, clock budget); (5)
the summary fold, the REF-5b bar and its restart, a skip, and Data Health; (6)
the anon lane tears down normally while every compare read and the summary
write throw, and the trigger and recorder never throw; (7) progress recorded per
step, removed on success, kept `failed` on a throw (recorder and anon lane),
stalled shown on Data Health; (8) the org-subscriber diff on fixtures and on the
committed catalog. **Written while a peer's merge train held the shared heavy
slot: not run when committed.**

Review of #6423, added to the same file: H1 (`done()` then `failed()`,
`step()`, `heartbeat()` write nothing); malformed records dropped; H2 expiry
and the sweep's delete, the retry list (anon failed and stalled, never account
or running), an anon teardown finished from its record alone with the
lifecycle off, the account record hashed with an `expiresAt`, Data Health's
per-lane action and the 7-day `info` downgrade; M2 `unreadable`; M3 the
heartbeat throttle and a heartbeat keeping a long step from stalling; M1
`markers-only` in (2); M4 `coveredByKey`; M5 (8) on the real registrations and
Data Health reading `clean`; the anon lane's `onPurged` path and awaited
compare; a purge hook reported through `onPurged`; (9) H3: `kvScanContaining`
cut at the cap, a capped store `incomplete`, a throwing probe one incomplete
store. Route level, `test/adr1191-account-teardown-progress.test.ts`: done
leaves no record; a mid-way throw leaves a hashed `failed` record at
`approval-index`, cleared by a retry; a throw after the teardown finished (the
reply) leaves none. Frontend: the per-lane action, the floor note, the
`unreadable` chip and `coveredByKey` in `dataHealthPage.test.tsx`. **Also
written while the heavy slot was held: not run when committed.**

## Open questions

- [ ] Which lane reaches the D5 bar first? Read the summary row after a month.
- [ ] The resume for `active-workspace` and `memberships` needs the subject:
      store a principal id in the record, or leave them to the user's retry?
      (Review H2 chose the user's retry for now: account records are hashed
      and expire, never retried by the host.)
- [ ] `markers-only` stores cannot reach the REF-5b bar until their rows carry
      a readable tenant (review M1). Which ones are they on a real install?
- [ ] A key-component reference in the catalog (`{ key: 'segment', target }`) so
      the three key-scoped org stores can declare their cascade (ADR 1182 P2+).
- [ ] The SQL half (`sql:*`) is one introspected transaction; declare its tables
      in the catalog, or accept it by name as the walk's one hand step?

## Correction — end-of-wave grade fixes (2026-11-29)

> **CORRECTED 2026-11-29 (`DATA-ASSESSMENT-data-aplus-w1-w2.md`, TDW-1…7, and
> the workflow pass W3WF-2/W3WF-3).** Two of the H2 claims above were false on
> a default install. What changed, by ID:
>
> - **TDW-1 ("30 days after its last write" slid forever).** A failing anon
>   teardown rewrote `expiresAt` on every write, so it never expired, and the
>   retry loop counted only successes. `expiresAt` is now fixed at
>   `startedAt + 30 days` and carried across retries; `failed()` increments
>   `attempts`; at `TEARDOWN_MAX_ATTEMPTS` (5) the record is
>   `failed-permanent`, kept as the record and never retried (it still
>   expires). Every retry attempt spends a slot of the batch of five. The test
>   that pinned the sliding expiry is flipped.
> - **TDW-2 ("the record expires after 30 days" was false by default).** The
>   only call to `sweepTeardownProgress` sat behind
>   `OPENWOP_RETENTION_SWEEP_ENABLED`, which is off by default. The retention
>   tick now sweeps progress records before both the dry-run and the opt-in
>   returns; the anon RETRY stays behind the gate.
> - **TDW-3.** `teardownCompareVerdict(summary)` returns `clean` only when no
>   compare left rows AND a complete compare is in the window; otherwise
>   `unverified`. (Data Health's check is on a parallel branch.)
> - **TDW-4.** See the D5 correction (`unprobed`).
> - **TDW-5.** A `field` / `indexed` store is scanned inside the tenant's ADR
>   1180 `tenant_id` stamp (unstamped rows kept, so never narrower than the
>   tenant's rows), with child namespaces excluded in SQL, so the scan cap is
>   spent on this tenant's rows, not the store's.
> - **TDW-6.** A retry is claimed with a CAS lease (`claimTeardownRetry`:
>   `leaseOwner`, `leaseUntil`, 15 minutes), and an anon tenant with human
>   activity since its teardown started is not retried. The hand-kept
>   `ORG_DELETE_OWN_CASCADE` is held by a source ratchet against `deleteOrg`'s
>   body plus a behaviour test (`adr1191-org-delete-own-cascade.test.ts`)
>   rather than derived, because `deleteOrg` lives outside this change.
> - **TDW-7.** The account reference is an HMAC-SHA256 keyed by
>   `OPENWOP_TEARDOWN_REF_SECRET` (else `OPENWOP_SESSION_SECRET`); a host with
>   neither keeps the plain SHA-256. The `sha256:` label is unchanged.
>
>   > **ADDED 2026-12-26 (TDW-N5):** rotating that secret changed every account
>   > key, so an unfinished account record was stranded under its old key until
>   > it expired (30 days), and read as unfinished on Data Health. During a
>   > rotation the operator now sets `OPENWOP_TEARDOWN_REF_PREVIOUS_SECRET` to
>   > the old secret (the `OPENWOP_ASSET_SIGNING_PREVIOUS_SECRET` precedent).
>   > `readTeardownProgress` then finds the record under its old key, and the next
>   > `startTeardownProgress` moves it to the current key and deletes the old copy.
>   > A plain stable hash was rejected: it would undo TDW-7, since anyone with a
>   > uid could link it to the record. Witness: `adr1191-teardown-catalog-walk`
>   > "TDW-N5" (red with the previous-key lookup removed).
> - **W3WF-2.** Both lanes' compares run under `runUnderWorkerContract(…, {
>   job: 'teardown-compare' })`.
> - **W3WF-3.** The `wfreg:` purge is now witnessed: both lanes read the ids
>   the owned-definitions purge will delete (`deletableOwnedWorkflowIds`)
>   before it runs, and the compare probes each `wfreg:<id>` row, reporting a
>   survivor under store `wfreg`. Without the ids, `wfreg` is `unprobed`.
>
> The tests for these were written while a peer's merge train held the shared
> heavy slot and were NOT run in the PR that carries them.


## Correction — purge hooks declare what they delete (2026-12-02, grade ENV-N4)

> **CORRECTED 2026-12-02.** A tenant purge hook's deletions are reported as
> `purge-hook:<id>`, and the compare listed every one as undeclared unless `<id>`
> was itself a catalog namespace. None was. So `undeclared` always carried
> `purge-hook:byok-secret-envelope-quarantine`, `purge-hook:media:blob-bytes`
> and the rest, and a real undeclared store had to be picked out of that noise.
> ADR 1190 left this "for ADR 1169/1191".
>
> **Decision.** A hook declares what it deletes, next to where it registers:
> `declarePurgeHook({ id, owner, description, covers })` in `dataCatalog.ts`.
> Each `covers` item is one of:
> - a catalog namespace;
> - `sql:<table>`;
> - `external:<store>`, for data outside the feature store (a raw kv prefix,
>   object storage, files).
>
> `undeclaredTouched` counts a hook as declared only when every item it covers
> is, and a namespace counts only if the catalog declares it.
>
> The catalog lists the declarations in a separate `purgeHooks` section. They are
> not `entries`, so a raw store never reads as a mistyped namespace (grade-code
> CAT-1 still holds: no entry may be `registered: false`).
>
> **Declared now:** ten of the eleven hooks.
> - `byok-secret-envelope-quarantine` (ENV-N4 itself): `external:secret-envelope-quarantine`.
> - `media:blob-bytes`: `external:media-blobs`.
> - `analytics:parquet-files`: `external:analytics-files` and `sql:analytics_event_outbox`.
> - `analytics-replay-blobs`: `analytics:replay` and `external:replay-chunks`.
> - `postgres-sql`: `external:postgres-tenant-schema`, declared only where that
>   hook registers (a Postgres SQL DSN is set).
> - `assistant`, `chat-widget`, `knowledge-sync`, `connections` and
>   `profiles:ws-share`: the catalog namespaces they delete from.
>
> `priority-matrix` stays undeclared. It calls `deleteBoard`, which reaches into
> the kanban stores, so its owner names those stores before it is declared.
>
> > **CORRECTED 2026-12-06 (grade follow-up).** `priority-matrix` is declared:
> > `kanban:board`, `kanban:card`, the four `kanban:work-item*` stores and
> > `kanban:work-item-dismissal` (what `deleteBoard` deletes), and its own
> > `priority-matrix:score|schedule|vote`, `priority:intake|evidence|score-change`.
> > A booted app's registered hooks are all declared (`adr1169-data-catalog`
> > test 2c). Second change: "an external store or SQL table by its own
> > declaration" let any hook mark any store covered by naming it. Such a cover
> > must now be on the closed `PURGE_HOOK_EXTERNAL_STORES` list in
> > `dataCatalog.ts`: `declarePurgeHook` throws for one that is not, and
> > `undeclaredTouched` counts only listed ones.
>
> **Alternatives weighed.**
> - Declaring the quarantine prefix as a catalog namespace fails CAT-1: there is
>   no live collection behind it.
> - Renaming each hook id to a namespace mislabels hooks that delete from several
>   stores.
> - Trusting every registered hook would hide the undeclared ones this compare
>   exists to find.

> > **CORRECTED 2026-12-09 (post-merge follow-up) — the hook list above is out
> > of date.** It says "ten of the eleven hooks". MEASURED on `380e819f5` by
> > grepping `registerTenantPurgeHook(` and `declarePurgeHook(` under
> > `backend/typescript/src`: **thirteen** hooks register. Eleven carry a
> > `declarePurgeHook`. The other two need none, because each hook id is itself a
> > declared catalog namespace (`adr1169-data-catalog` test 2c accepts that).
> > Also, `analytics-replay-blobs` now covers four stores, not two.
> >
> > Declared with `declarePurgeHook` (registration, then declaration):
> > - `byok-secret-envelope-quarantine`: `src/byok/secretResolver.ts:660`, `:662`; covers `external:secret-envelope-quarantine`.
> > - `media:blob-bytes`: `src/host/inMemorySurfaces.ts:2555`, `:2556`; covers `external:media-blobs`.
> > - `analytics:parquet-files`: `src/host/analytics/analyticsExporter.ts:739`, `:740`; covers `external:analytics-files`, `sql:analytics_event_outbox`.
> > - `analytics-replay-blobs`: `src/features/analytics/replayStore.ts:1413`, `:1412`; covers `analytics:replay`, `analytics:replay-subject`, `analytics:replay-playback-grant`, `external:replay-chunks`.
> > - `postgres-sql`: `src/host/sql/pgSql.ts:113`, `:116` (only when a Postgres SQL DSN is set); covers `external:postgres-tenant-schema`.
> > - `assistant`: `src/features/assistant/feature.ts:69`, `:70`; covers `assistant:commitment:by-tenant`, `assistant:commitment:by-status`.
> > - `knowledge-sync`: `src/features/knowledge-sync/feature.ts:57`, `:58`; covers `knowledge-sync:filestate`.
> > - `connections`: `src/features/connections/feature.ts:66`, `:67`; covers `connections:pairing`, `connections:inbound-session`.
> > - `chat-widget`: `src/features/chat-widget/feature.ts:64`, `:65`; covers `chatwidget:tokenidx`.
> > - `profiles:ws-share`: `src/features/profiles/profilesService.ts:947`, `:946`; covers `profiles:ws-share`.
> > - `priority-matrix`: `src/features/priority-matrix/feature.ts:70`, `:75`; covers the 13 stores the 2026-12-06 note lists.
> >
> > Declared by their own namespace (no `declarePurgeHook`):
> > - `host-event-log`: `src/host/hostEventLog.ts:71` (namespace declared at `:57`).
> > - `eval-counter`: `src/host/evals/evalCounter.ts:45` (namespace declared at `:39`).
> >
> > Line numbers are state, not facts: re-grep before citing them.

## Addition: count what a removal would delete (2026-12-26, issue 7539)

`GET /host/openwop-app/admin/tenants/:tenantId/removal-preview` (admin token) answers, for
one tenant, how many rows each SQL table and each feature store holds. It is the first half
of offboarding a whole tenant. The removal is the next section.

- **Same lists as the teardown.** SQL tables come from `Storage.countTenantData`, which walks
  the tables `deleteAllTenantData` deletes from. Feature stores come from the D2 probe, run
  before a teardown instead of after it, with larger limits. An adopter store that declares
  itself is in the same catalog, so it is counted with no extra seam.
- **It says what it does not know.** A store or table that was cut short, timed out, or
  holds rows that do not name their tenant is `atLeast`, and `complete` is then false. The
  D2 compare's own `complete` now follows the same rule. `notCounted` names what is never
  read: stored files, workflow definitions, vectors, the durable queue keys, run-keyed kv
  rows, `run_budget`, collections that declare nothing, and what the purge hooks reach
  outside the tenant's own rows.
- **`found: false`** means nothing at all was found: an empty tenant, or a mistyped id.
- **`blockers`** names what a removal should refuse on: the operator's own tenant, a legal
  hold, or people who are still members. `members_unread` means the member store could not
  be read in full, so "no members" is not known. The preview answers in every case.
- **It writes nothing.** Members come from the probe, because an indexed list may repair its
  index as it reads.
- **It is bounded.** One preview runs at a time per server (409 otherwise). SQL counts get
  3 s each and 10 s in all, each in its own transaction; the store probe gets 12 s.
-

## Addition: remove a whole tenant (2026-12-27, issue 7539)

`POST /host/openwop-app/admin/tenants/:tenantId/removal` (admin token) with
`{ confirm: "<the tenant id again>", requestedBy, force? }`. It answers 202 once every
refusal is past and deletes in the background; `GET` on the same path gives the state:
`none`, `running`, `stalled` or `failed`, and the last step finished.

- **One set of steps.** The account lane's steps moved to `host/tenantWipe.ts`, and both
  lanes call them. An adopter's own stores go the way they already do: a `DurableCollection`
  with a tenant is walked, anything else joins through `registerTenantPurgeHook`. The wipe
  reads the legal hold itself, right before the first delete.
- **Refused, always:** the operator's own tenant, a legal hold, a person's own workspace
  (`user:`, deleted with their account), an id nothing is stored for, and a removal already
  running. **Refused unless `force`:** people are still members, or the member list could
  not be read in full.
- **Subscriptions end first**, through the account-deletion hooks. If one cannot be ended,
  nothing is deleted.
- **Accounts the tenant owns go with it** (a firm's own sign-in creates them there): signed
  out, disabled, what they delegated anywhere revoked, and removed from other workspaces,
  except where they are the last owner. Someone who only joined keeps their account.
- **Who ran it.** The admin token names nobody, so `requestedBy` is what the operator
  states. `tenant.remove.start` is written to the audit log before anything is deleted, and
  `tenant.remove.finish` with the counts after. The audit log outlives the tenant.
- **If it fails**, the state is `failed` and accounts stay disabled. Start it again: every
  step is safe to repeat. Nothing retries it by itself.
- **Not covered.** Someone still working while a forced removal runs can write a row behind
  it; the D2 compare reports that, and a second removal clears it. A person's own `user:`
  workspace is not touched when their firm is removed. Backups keep their copy until they expire.
