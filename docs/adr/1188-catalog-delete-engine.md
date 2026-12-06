# ADR 1188 — A catalog-driven delete engine, in compare mode first

Status: Accepted (2026-11-28) for the compare phase (P1), implemented in the PR
that carries this ADR. P2–P4 are Proposed. Data A+ plan Wave 3, WS12
(referential integrity), item REF-2. Builds on ADR 1182 (the data catalog's
`references: [{ field, target, onDelete }]`) and ADR 1181 (the orphan scan and
its resolver). Host-only: no wire change, no RFC.

## Context

Every store declares what it points at and what deleting the target must do
(`cascade`, `unlink`, `refuse`, `keep`; ADR 1182). Nothing acts on that. Deletes
are carried out by about a dozen bespoke seams, each a hand-kept list of the
stores its author remembered:

| Seam | Catalog namespace |
|---|---|
| `host/crmRecordLifecycle.ts` `fireCrmRecordDeleted` | `crm:contact` / `crm:company` / `crm:deal` |
| `features/commerce/productLifecycleSeam.ts` `fireProductDeleted` | `commerce:product` |
| `host/rosterLifecycle.ts` `fireRosterMemberDeleted` | `roster` |
| `host/connectionLifecycle.ts` `fireConnectionRevoked` | `connections:connection` |
| `host/conversationCascade.ts` `deleteConversationCompletely` | `chat:conversation` |
| `host/accessControlService.ts` `deleteOrg` (after `runOrgDeletedHooks`, ADR 1161) | `access-orgs` |
| `host/workflowsRegistry.ts` `deleteRegisteredWorkflow` (after the `onWorkflowDeleted` hooks) | `wfreg` |
| `host/campaignLifecycle.ts` `fireCampaignDeleted` | `campaign-orchestration:campaign` |

The orphan scan (ADR 1181) measures the damage those lists leave behind, a day
later and sampled. It cannot say which delete caused an orphan, and it cannot
tell whether a seam is complete. Replacing the seams with one engine that reads
the declarations is the goal (REF-2b), but switching a delete path over blind
would turn every wrong declaration into deleted data. So the engine first runs
beside the seams and reports where it would have acted differently.

## Decision

### D1 — Compare mode: the engine computes and reports; it deletes nothing

`host/deleteEngine.ts` `compareDelete(storage, collection, tenantId, id)` reads
the catalog's REVERSE index (every declared reference whose `target` is the
deleted collection) and, per inbound reference, counts the rows in the deleted
row's tenant that still hold the deleted id in the declared field:

| Declared `onDelete` | Rows left after the bespoke delete | Recorded as |
|---|---|---|
| `cascade` / `unlink` | > 0 | `missed`: the bespoke path forgot rows the catalog says to delete or clear |
| `refuse` | > 0 | `refuse-violated`: the delete went through a reference that should have blocked it |
| `keep` | > 0 | `kept`: allowed by declaration, never a diff |
| any | 0 | `clean` |

A diff is `missed` + `refuse-violated`. It never writes or deletes a data row.
Its one write is the summary row (D4), outside the `hostext:` keyspace.

Two cases are reported and never counted as a diff:

- `ambiguous`: the field is declared against several targets (polymorphic), so a
  match may point at the other target.

  > **CORRECTED 2026-12-03 (ADR 1222):** ADR 1222 D7 (discriminated references) and D8
  > (registered target resolvers, `retiredField`) are the fixes those five seams wait for.
  > (The open question on the five seams is in the newer ADR 1188 text on
  > `origin/feat/ref2b-evidence-bar`, not in this copy.)

- `suspect`: the last stored orphan report marked this reference `suspect` (its
  ids never resolved while the target held rows, ADR 1181 D3), so its key scheme
  is not trusted.

Limit, stated: compare mode runs after the delete, so it cannot see a bespoke
path that deleted rows a `refuse` reference should have protected (the rows are
gone either way). It sees a refused delete that went through while the rows
stayed. The "before" half needs the engine on the delete's request path, which
is REF-2b.

### D2 — One call per seam: `afterEntityDeleted(collection, tenantId, id)`

Each seam above calls `host/entityDeleted.ts` `afterEntityDeleted` once its own
cascade has finished (after its handlers ran; for workflows, after the
fire-and-forget deletion hooks settle; per known owning tenant, or once with no
tenant for a global registry delete). `entityDeleted.ts` is a leaf module with
no imports. The engine registers itself as its listener when it loads, which
`index.ts` does at boot (`configureDeleteEngine`, which also passes the host
workflow catalog). The leaf exists because importing the engine into the
workflow registry would close a cycle: the engine reuses the orphan scan's
resolver, which imports the chain-backed workflow registry, which imports
`workflowRevisions`, which registers an `onWorkflowDeleted` hook at module load.

The call returns at once; the compare runs in the background and never throws
into, delays or changes a delete. At most 4 compares run at once per instance;
past that a delete is skipped and counted (`skipped` in the summary), never
queued without bound. `OPENWOP_DELETE_ENGINE_COMPARE=false` turns it off. Unset,
it is on, except under `NODE_ENV=test`, where thousands of unrelated test
deletes would each start a background compare and write the summary row; the
engine's own tests call `compareDelete` directly or set the flag.

### D3 — Bounded, and the orphan scan's resolver, not a second one

Per delete:

- The target is re-checked first through `orphanScan.resolveReferencedKey`, the
  one resolver the scan uses (extracted from it in this PR, no behaviour change),
  with the key derived by `planReference` + `referenceKeyFor` from the target's
  declaration alone. A target that still resolves (a soft delete, a chain-backed
  or host-pinned workflow, a seam that fired early) is compared against nothing
  (`target: 'live'`). This is the ADR 1181 D6 rule: REF-2 re-checks every id at
  delete time through the same resolver. A target whose key scheme is not
  declared (`id-prefix` without `rowKey`) is `unchecked`, and the seam's word is
  taken.

  > **CORRECTED 2026-11-29 (end-of-wave grade, DEL-5): "the seam's word is
  > taken" was never true for the bar.** An `unchecked` target makes the compare
  > incomplete, so a collection whose target declares no `rowKey` could never
  > pass REF-2b, and it zeroed the install-wide window too. Three seams were in
  > that state (`chat:conversation`, `roster`, `campaign-orchestration:campaign`);
  > each now declares its `rowKey`. A delete that leaves a retired marker in
  > place of the row (`retired: true`, the campaign delete) reads as gone to the
  > engine only (`resolveReferencedKey`'s `tombstoneIsGone`). `unchecked` is now
  > neutral for the install-wide window and still incomplete for its own
  > collection. See the grade-fix correction at the end of this ADR.
- Each inbound reference is ONE prefix read narrowed in the database to rows
  whose value contains the JSON-quoted id (`kvListContaining`, a superset
  filter). The exact match is `valuesAt(row, field)` (arrays and dotted paths, as
  the scan reads them). A tenant-prefixed source with a `rowKey` is narrowed to
  `hostext:<source>:<tenant><sep>`. Rows of longer namespaces nested under the
  source's prefix are skipped. A backend without `kvListContaining` falls back to
  the scan's bounded `readSource`.
- Tenant: a row's own `tenantId` decides; without one, an `indexed` source is
  checked by its `hostextidx:` marker (one point read), an `id-prefix` key by its
  leading tenant, and a `field` row with no tenant is `skipped`, never counted.
- Bounds: at most `OPENWOP_DELETE_ENGINE_ROWS_PER_REF` (200) matching rows
  examined per reference (`truncated: true` past that, so the count is a floor);
  a per-delete read budget `OPENWOP_DELETE_ENGINE_MAX_READS` (64) and wall-clock
  budget `OPENWOP_DELETE_ENGINE_BUDGET_MS` (2000), checked before each reference.
  References past the budget are `not-reached` and the result says
  `truncated: 'budget'`. The most-referenced target (`access-orgs`, 26 inbound
  references) fits in the default budget.

> **CORRECTED 2026-11-29 (code review of #6414, HIGH-1 / HIGH-2) — the bounds
> above were not real, and an unfinished compare counted as clean.**
> `kvListContaining` had no LIMIT, so "at most 200 rows" was applied in the app
> after the database had returned every match; the budgets were checked only
> between references, so an `indexed` source could spend one read per matching
> row past them; and a reference cut short (`truncated`) or with tenant-unknown
> matches (`skipped`) and nothing found was `clean`. A `live` target, a `suspect`
> or `not-reached` reference all folded into the summary as a compare without a
> diff, so the 14-day bar could pass having checked nothing. Now:
>
> - `Storage.kvListContaining(prefix, needle, limit?)` takes an optional limit
>   (`ORDER BY k LIMIT n` in Postgres and SQLite); the engine asks for `cap + 1`,
>   so `truncated` is the database's word.
> - The read and clock budgets are also checked inside each reference, before
>   every per-row tenant read; a reference stopped there is `truncated` and the
>   compare `truncated: 'budget'`.
> - `keep` references are never read (`kept`, `remaining: 0`): they cannot be a diff.
> - At most 2 compares run at once per instance (was 4).
> - A new status **`incomplete`**: nothing left was found, but the read was
>   `truncated` or `skipped > 0`. Never `clean`, never a diff.
> - `DeleteCompareResult.complete` is true only when `target === 'gone'`, no
>   reference is `not-reached`, `suspect` or `incomplete`, and none was
>   `truncated`.

### D4 — Log line and one summary row

Each compare logs `delete_engine_compare` (warn when there is a diff, info
otherwise): the collection, the deleted id, the tenant id, the totals, and per
differing reference `{ source, field, onDelete, status, remaining, truncated,
sampleIds }`. Sample ids are source row ids with no tenant in them
(`sampleIdFor`), at most five. No row content.

The summary row `delete-engine:summary` is host-global and carries counts and
collection names only, never an id: `since`, `compares`, `withDiff`, `skipped`,
`lastDiffAt`, per deleted collection `{ compares, withDiff, lastDiffAt }`, and
per `source.field>target` `{ onDelete, missed, refuseViolated, lastAt }` (capped
at 200 references and 100 collections). It is folded by CAS with three tries; a
lost race loses a count, never data. `daysWithoutDiff(summary, now, collection?)`
is the REF-2b bar.

> **CORRECTED 2026-11-29 (review HIGH-1) — the bar now needs evidence.** The
> summary (install-wide and per collection) also keeps `complete`, `incomplete`,
> `lastIncompleteAt` and `completeInWindow`. A compare that is not `complete` and
> whose target is not `live` is incomplete (a `live` target is neutral: there was
> nothing to check). The window opens at the later of the last diff and the last
> incomplete compare (or the first compare), and `completeInWindow` counts the
> complete compares inside it. `daysWithoutDiff` is 0 until
> `completeInWindow >= REF2B_MIN_COMPLETE_COMPARES` (20), and otherwise the whole
> days since the window opened. So an incomplete compare restarts the 14 days just
> as a diff does. A summary row written before these counters existed reads them as
> 0 and cannot pass the bar. Data Health carries `complete`, `incomplete`,
> `completeInWindow`, `cleanDays` (the bar) and `minComplete` in the check's params
> and shows the complete/incomplete counts in all four locales; `days` stays the
> days since the last diff, for display.

### D5 — Data Health: the `delete-engine` check, info level

Data Health (ADR 1167) and `scripts/doctor.mjs` gain a `delete-engine` check:
`not-run`, `clean` or `diff`, always `info`. Compare mode deletes nothing, so a
diff is evidence for the switch-over, not something an operator can act on
before upgrading; `attention` would fail the doctor. The page localizes the three
codes in four locales.

## Alternatives weighed

- **Switch the seams over directly.** Rejected: the declarations have never been
  tested against a real delete, and ADR 1181's own corrections (ORS-1..4, the
  chain-backed workflow false positives) show they are wrong in places. A wrong
  `cascade` would delete live data.
- **Snapshot the inbound rows before the delete and diff after.** Catches a
  bespoke path that cascaded through a `refuse`, but means a hook on every seam's
  request path before the delete, doubling the reads. Deferred to REF-2b, where
  the engine owns the request path anyway.
- **Rely on the nightly orphan scan.** It cannot attribute an orphan to the
  delete that made it, and it samples.
- **Import the engine in each seam.** Closes an import cycle (D2). The leaf
  listener costs one small module.

## Phases

| Phase | What | Status |
|---|---|---|
| P1 (REF-2) | Compare mode: `compareDelete`, `afterEntityDeleted` at the 8 seams, log line, summary row, Data Health check | implemented (this PR) |
| P2 (REF-2b) | Generated subscribers replace the bespoke seams ONE AT A TIME, each only after compare mode has shown zero diff AND zero incomplete compares for that collection for 14 days, with at least `REF2B_MIN_COMPLETE_COMPARES` (20) complete compares in that window (`daysWithoutDiff`, D4 correction); the engine then owns the request path (and the before-snapshot for `refuse`) | Proposed |
| P3 (REF-4) | Org cascade through the engine (ADR 1161's hooks become catalog-driven) | Proposed |
| P4 (REF-5) | Tenant teardown as a catalog walk | Proposed |

P1 tests: `backend/typescript/test/adr1188-delete-engine-compare.test.ts`: a
forgotten child is one `missed` on the right reference; a complete cascade is
zero diff; a dangling `unlink` is recorded; a `refuse` delete that went through
is recorded and `keep` is not a diff; a polymorphic match is `ambiguous`; another
tenant's row does not count and a tenant-prefixed source is read in its slice; a
live target is not compared; the row bound, read budget and clock budget hold;
the compare step leaves every `hostext:` row byte-identical; the summary row
folds diffs with no ids and Data Health shows it; the end-to-end background path
records one compare; each seam calls `afterEntityDeleted` with its namespace.
Review fixes (2026-11-29), same file: (12) a truncated or tenant-skipped reference
with nothing found is `incomplete` and the compare is not `complete`; (13) the
reference read is LIMITed to `cap + 1` in the database and `truncated` follows it;
(14) the read budget stops a reference mid-way before a per-row tenant read; (15)
the REF-2b bar stays 0 below 20 complete compares and restarts at an incomplete
compare or a diff; (15b) an old summary row never passes it; (11b) the `wfreg`
seam, tenanted and tenantless; (11c) the `access-orgs` and `chat:conversation`
seams. These were written while a peer's merge train held the shared heavy slot,
so they had not been run when they were committed.
Frontend: the `delete-engine/diff` case in `settings/__tests__/dataHealthPage.test.tsx`.

## Open questions

- [ ] Which collections reach 14 clean days first? Read the summary row after a
      week in production before choosing the first REF-2b seam.
- [ ] Seams not hooked in P1: media asset, form, project and other feature-local
      deletes that have no shared seam. Each gets the one-line call when it is
      next touched, or a seam of its own.
- [ ] `roster` deletes report the standing-member id; references that store the
      member's inventory agent id (`user.<tenant>.<slug>`) are not matched.

## Correction — end-of-wave grade fixes (2026-11-29)

> **CORRECTED 2026-11-29 (`DATA-ASSESSMENT-data-aplus-w1-w2.md`, DEL-1…9, and
> the workflow pass W3WF-2/W3WF-6).** The grade found the REF-2b evidence could
> read clean when it was not. What changed, by ID:
>
> - **DEL-1 (false clean on a prefixed field).** The three `laneKey →
>   connections:connection` references store `conn:<id>`, so a search for the
>   bare id always found nothing and read `clean`. Trust is now POSITIVE: a
>   reference with nothing left reads `clean` only when the stored orphan report
>   lists it in a new `verified` list (a pass read it and at least one id
>   resolved, or the source held no pointer). Otherwise it is `unverified`, and
>   the compare is not complete. The orphan scan accumulates `verified` across
>   its rotating passes (`mergeVerified`). A field that stores the id behind a
>   prefix declares `valuePrefix` on the reference (`ReferenceDeclaration`, the
>   catalog); the engine matches `prefix + id` and the scan strips the prefix
>   before the lookup. The three `laneKey` references declare `valuePrefix:
>   'conn:'`.
> - **DEL-2.** Each collection's window opens at its own first compare
>   (`firstAt`), never at the install's `since`. A row without `firstAt` opens
>   now.
> - **DEL-3.** A skipped compare (in-flight cap) or a thrown one is held in an
>   in-memory tally (`pendingSkips`) and folded into the next recorded compare
>   as incomplete for its collection. No CAS per skip.
> - **DEL-4.** The reference read bounds the SCAN, not the result:
>   `kvScanContaining` with `OPENWOP_DELETE_ENGINE_SCAN_CAP` (5000) and a
>   statement timeout set to the remaining budget; `scanned > cap` is
>   `truncated`. `kvListContaining` on Postgres orders `USING ~<~`.
> - **DEL-5.** See the D3 correction.
> - **DEL-6.** The conversation, workflow-registry and campaign seams report only
>   a delete that happened (`existed` / `removed`). Test (11c) asserted the
>   defect and is flipped.
> - **DEL-7.** A failed read of the orphan report is logged
>   (`delete_engine_orphan_report_unreadable`), recorded on the result
>   (`orphanReport: 'unreadable'`), and makes every reference `unverified`.
> - **DEL-8.** A live-catalog test pins that every seam target resolves and the
>   `laneKey` prefix is declared; a SQLite parity case and a live-Postgres lane
>   (`adr1188-delete-engine-postgres-live.test.ts`) cover the scan read.
> - **DEL-9.** A `field` / `indexed` source is narrowed in SQL to the tenant's
>   ADR 1180 `tenant_id` stamp (unstamped rows kept), child namespaces are
>   excluded in SQL, and three lost summary CAS rounds log
>   `delete_engine_summary_cas_lost`.
> - **W3WF-2.** The background compare runs under
>   `runUnderWorkerContract(…, { job: 'delete-engine-compare' })`, never in the
>   request's tenant scope (under ISO-6 a global compare must see every tenant).
> - **W3WF-6.** A test shows a chain-backed same-id `wfreg` delete reads
>   `target: 'live'`.
>
> The tests for these were written while a peer's merge train held the shared
> heavy slot and were NOT run in the PR that carries them.

