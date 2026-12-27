# ADR 1222 — Referential integrity completion: run-child foreign keys, orphan cleanup, discriminated references, org cascade

Status: Accepted (2026-12-10). P1–P3, P5, D8 of P6, the D9 precondition (#6672), D9 itself, P7a, P7b and P7c implemented; the rest open
Date: 2026-12-03
Plan tasks: ENG-4 (WS4), REF-3, REF-4 (step 2), REF-6, REF-8, REF-9 (WS12)

This ADR decides the WS12 and WS4 items no earlier ADR picked up. One list
names the run child tables. On Postgres they get `NOT VALID` foreign keys to
`runs`, validated later; SQLite keeps application-enforced cascades. Orphans
are cleaned only by report → operator confirmation → bounded delete, never by
an upgrade. A catalog reference gains a declared discriminator so polymorphic
fields can be checked. Org delete gets a confirmed cascade once the delete
engine owns `access-orgs`. Host-only: no wire change, no RFC.

## Context

### What exists (measured from code and the committed catalog)

- **No foreign key to `runs`.** `grep REFERENCES` over both schema files finds
  one constraint in each: `chat_messages.session_id → chat_sessions`
  (`storage/postgres/schema.ts:238`, `storage/sqlite/schema.ts:239`). SQLite
  runs with `foreign_keys = ON` (`storage/sqlite/index.ts:233`).
- **Eight SQL tables are deleted with a run, from hand-kept lists.** Postgres
  `deleteRun` is eight inline statements (`storage/postgres/index.ts:2500-2513`);
  `pruneTerminalRuns` is an array of the same eight (`:2765`);
  `deleteAllTenantData` names `events` and `interrupts`, then an array of four
  (`:2857-2870`), and leaves `annotations` and `agent_run_activity` to its
  `tenant_id` introspection. SQLite repeats the eight (`sqlite/index.ts:2639`).
  `storage/auditTenant.ts:34` has a fourth list, of four. Run-keyed
  `host_ext_kv` rows (`runvars:`, `runchans:`, `runagent:`,
  `hostext:runartifact:<run>:`, clarification checkpoints, tool-boundary
  captures) are deleted beside them by key and pattern (`:2515-2526`).
- ADR 1165 deferred the foreign keys "to Wave 3 (WS12), after the orphan scan
  exists" (`1165:156-160`, phase P3). No WS12 ADR took them.
- **The catalog:** 609 namespaces, 374 references (194 `cascade`, 22 `unlink`,
  25 `refuse`, 133 `keep`), no typed table (`docs/data-catalog.json`, no entry
  with `store: 'table'`). Five fields are declared against more than one
  target: `comments:thread.resourceId` (7, all `cascade`),
  `canvas.ownerSubject.id` and `scheduler:job.ownerSubject.id`
  (`projects:project` cascade, `roster` keep), `advisory:board.contextRefs` and
  `review:decision.gateId` (all `keep`).
- **The orphan scan** (`host/orphanScan.ts`, ADR 1181) is report-only, sampled
  (2,000 rows per source), budgeted and rotating. Its ADR says the stored
  report "is evidence for a person, never a delete list" and that cleanup is
  "a separate ADR". This is that ADR.
- **The delete engine** (`host/deleteEngine.ts`, ADR 1188) runs in compare
  mode. The newest ADR 1188 text (branch `origin/feat/ref2b-evidence-bar`,
  correction of 2026-12-03) records five seam collections that cannot meet its
  bar: `chat:conversation` (`census-polymorphic`: `comments:thread.resourceId`
  is declared against seven targets and stores `<conversationId>#<messageId>`),
  `crm:company`, `crm:deal`, `commerce:product` (kernel-backed: live rows are
  in `entity:record`, so the resolver reads a live target as gone) and
  `campaign-orchestration:campaign` (a `retired: true` marker the scan reads as
  present).
- **Org delete** refuses while the org holds business rows
  (`host/accessControlService.ts:868-882`). Its generated-subscriber diff is
  built and reads clean (ADR 1161, ADR 1191 D6). ADR 1191 P3 covers replacing
  the hand hooks. Nobody decided the cascade itself.
- **Typed tables** (ADR 1203): the seam exists, no domain has moved, DDL lives
  in numbered migrations (`1203` D2). ADR 1203 does not mention foreign keys.

### REF-3: what CRM-5 and RUN-1 were, and where they stand

- **CRM-5** (`docs/steward/DATA-ASSESSMENT.md:141`): "Contact-graph consumers
  on the ADR 0283 seam". Closed 2026-07-06 for csm; RI-10 added deals
  (2026-07-16). Today 12 handlers are registered on `onCrmRecordDeleted`
  (commerce saved-pm, forms, territories, webinars, two lead-intel, deals,
  activities, tasks, job-search, csm, dealers) and 5 on `onCrmRecordMerged`
  (three consent, campaign-journeys, email send-log). Forms submissions, email
  engagement and journey enrollments "deliberately tolerate-on-read" on delete.
  **The leftover is in the catalog, not the handlers:** only 5 references to
  `crm:contact` are declared (`commerce:saved-pm`, `crm:activity`,
  `crm:contactkeyclaim`, `crm:task`, `forms:submission`). The stores behind the
  other handlers hold a contact id and declare no reference, so the scan and
  the engine cannot see them.
- **RUN-1** (`DATA-ASSESSMENT.md:212`): "`scheduler:job` rows whose
  `rosterId`/`workflowId` target is gone … workflow deletion doesn't sweep
  jobs". Resolved by refusal, recorded at `DATA-ASSESSMENT.md:1098`: the delete
  answers `workflow_scheduled` while `hasJobForWorkflow` is true
  (`host/tenantWorkflowDelete.ts:50, 59`, RI-9). The tracker line is still
  unchecked. **The leftover:** the catalog declares
  `scheduler:job.workflowId → wfreg` as `keep`, but the behaviour is `refuse`.
- **RI-8** names two different items. The plan's REF-9 means
  `DATA-ASSESSMENT.md:318`: "Per-kind validation for polymorphic Subject refs
  at write sites". `DATA-ASSESSMENT-data-aplus-w1-w2.md:939` reused the id for
  event-store retention; that one is not this ADR's.

### Boundaries audit

| Concept | Single owner | Reused here |
|---|---|---|
| Reference declarations | `host/dataCatalog.ts` `ReferenceDeclaration` (ADR 1182) | extended in place (D7) |
| Id → row key, and "does it exist" | `orphanScan.ts` `planReference`, `referenceKeyFor`, `resolveReferencedKey` | the only resolver; cleanup and write checks call it |
| Reverse index and compare | `deleteEngine.ts` `buildReverseIndex`, `compareDelete` | unchanged owner |
| Daily read-only counts | `host/integrityGauges.ts` `registerIntegrityGauge` (ADR 1104) | the run-child gauge registers here |
| Long, pausable background work | the backfill framework (ADR 1164) | cleanup and the org cascade run on it |
| Legal hold | `host/retentionHold.ts` `getRetentionHold` | checked before every delete |
| Boot-time DDL that may wait for a lock | `storage/postgres/rlsShadowPolicies.ts` reconciler (ADR 1185 ISO-6b) | same shape for the FK reconciler |
| Org-deleted hooks and their diff | ADR 1161, `host/orgDeleteSubscribers.ts` (ADR 1191 D6) | the cascade plan reads them |
| Operator surface | Data Health (`features/data-health/service.ts`, ADR 1167) | new checks and actions there; no new page |

## Decision

### D1 — One run-child list (ENG-4, both backends)

A new leaf module `storage/runChildren.ts` exports `RUN_CHILD_TABLES` (the
eight: `events`, `interrupts`, `invocation_log`, `invocation_claim`,
`effect_escape_ledger`, `envelope_correlations`, `annotations`,
`agent_run_activity`) and the run-keyed kv keys and patterns. `deleteRun`,
`pruneTerminalRuns` and `deleteAllTenantData` in both adapters read it.
`RUN_CHILD_TENANT_TABLES` (`auditTenant.ts:34`) becomes a typed subset of it.

A ratchet test introspects both schemas: every table with a `run_id` column
must be classified in that module as `cascade`, or `soft` (a nullable pointer
that outlives the run: `notifications`, `messaging_turns`,
`idempotent_response`). A new table with `run_id` and no class fails.

The kv children cannot have a foreign key (`host_ext_kv` keys are strings).
They stay in the list, deleted in the same transaction, on both backends.

> **Note 2026-12-10 (P1, where this section was silent):**
> - **`dispatch_outbox` is `cascade`** (the open question below). Its claim
>   path discharges a `pending` row whose run is missing, but a `dead` row is
>   never claimed, so it outlived its run forever. It is in the list and is
>   deleted at all three sites. It gets **no** foreign key (D3's analysis did
>   not cover its write order; it is written inside the run's own insert
>   transaction): `RUN_CHILD_FK_TIER.dispatch_outbox = null`.
> - **Tenant teardown now deletes the kv children too.** It used to delete
>   only the three exact keys, so a torn-down tenant's run artifacts and
>   clarification checkpoints (no tenant index) survived the erasure. It now
>   runs the per-run artifact and checkpoint patterns, plus the tenant's two
>   tool-boundary prefixes in place of four patterns per run.
> - **Note 2026-12-12 (the outbox tests, by D1):** the cascade stands.
>   `dispatch-outbox` and `dispatch-outbox-observability` arranged "an intent
>   whose run vanished" by calling `deleteRun`, which now removes the intent
>   in the same transaction, so those cases described a state `deleteRun` can
>   no longer produce. The flag does not change this: `OPENWOP_PG_RUN_CHILD_FK`
>   gates the keys and the append check, never the cascade. They now assert
>   the invariant (`deleteRun` removes a `pending` and a `dead` intent), and
>   the sweeper's run-missing discharge and its metric keep their coverage
>   against a raw-seeded run-less intent, which is what pre-1222 residue looks
>   like. The atomic-rollback cases (SQLite and the testcontainers Postgres
>   twin) seed their colliding intent the same way. Why not keep the outbox
>   out of the cascade instead: a `dead` intent is never claimed, so it would
>   outlive its run forever, which is the orphan this ADR exists to stop.
> - The Postgres helper names each table in a literal statement
>   (`RUN_CHILD_DELETE_SQL`, a `Record<RunChildTable, string>`), so a table
>   added to the list is a compile error until it has its delete, and the
>   ADR 1185 scope-map scan keeps seeing fixed tables. `deleteRun`'s scope-map
>   entry gains the tables the list added to it.

### D2 — A nightly run-child orphan gauge

`registerIntegrityGauge('run-children', …)`: per child table, walk distinct
`run_id` values through the table's existing `run_id`-leading index (one index
probe per distinct run, not a table scan) and check each against `runs`. At
most 5,000 distinct run ids per table per night, with a stored cursor that
wraps. It reports `orphanRuns` and `complete` (the cursor has wrapped once
since the last orphan). Same SQL on SQLite. Data Health shows it in a new
`run-child-integrity` check.

> **Note 2026-12-10 (P2, where this section was silent):**
> - **`complete`, precisely.** A table is complete when a FULL cycle (cursor
>   from the start to the wrap) found no orphan and none has been found since.
>   Read literally, "wrapped once since the last orphan" would count the wrap
>   that ends the very cycle that found the orphan, and call a table complete
>   while the orphan is still in it. D3's validation needs the strict reading.
> - The read is a new storage method, `walkRunChildRuns(table, after, limit)`:
>   one recursive CTE whose every step is `ORDER BY run_id LIMIT 1` on the
>   table's `run_id`-leading index (a loose index scan), the same text on both
>   backends. It runs as the host job `run-child-integrity-gauge`.
> - The state (per table: cursor, orphans in the cycle in progress, orphans in
>   the last full cycle, cycles) is one kv row, `integrity:run-children:v1`.
>   Counts and run-id cursors only, no tenant id.
> - The check is `info` while orphans are found (`orphans`) or a table has not
>   been read whole (`scanning`), and `ok` (`clean`) only when every table is
>   complete. It stays `info` on orphans until cleanup (P7) exists, for the
>   reason D5 gives for the reference scan. Each code names the enforcement:
>   `keys` (Postgres, some table keyed) or `application` (SQLite always, D4).
> - The gauge registers from the retention daemon (the host owns it; no
>   feature does), on the same daily lease as the feature gauges.

### D3 — Postgres: foreign keys, `NOT VALID` first, by a reconciler

`FOREIGN KEY (run_id) REFERENCES runs (run_id) ON DELETE CASCADE NOT VALID` on
each `cascade` table. All eight already have an index leading with `run_id`.

- **Applied by a boot reconciler, not a numbered migration**
  (`storage/postgres/runChildFks.ts`, the ISO-6b shape): compare-first against
  `pg_constraint`, one table per transaction, `SET LOCAL lock_timeout = '2s'`,
  not awaited by boot, `pending` retried every 3 minutes. `ADD CONSTRAINT`
  needs `SHARE ROW EXCLUSIVE` on the child and on `runs`; a numbered migration
  that waited for that lock behind a rolling deploy's old revision would hold
  boot. `NOT VALID` scans nothing, so the lock is held for milliseconds.
- **`NOT VALID` deletes nothing and rejects nothing that exists.** It enforces
  new rows only. Existing orphans stay until D5 cleans them.
- **Validation is separate and conditional.** The reconciler runs
  `VALIDATE CONSTRAINT` for a table only after D2 reports `complete` with zero
  orphans for it. It takes `SHARE UPDATE EXCLUSIVE` (writes continue), uses one
  connection, and runs under `statement_timeout`
  (`OPENWOP_PG_FK_VALIDATE_TIMEOUT_S`, default 300). A timeout leaves the
  constraint `NOT VALID` and enforcing, and is retried the next night. On the
  smallest database a pack provisions, validation of `events` is one full scan
  on one of the pool's connections; nothing waits on it.
- **A child insert for a missing run becomes a typed error.** SQLSTATE 23503
  on these constraints maps to `run_not_found` in the adapter. Today that
  insert silently writes an orphan (an executor appending after `deleteRun`).
- **Which tables, and the write-path cost.** A foreign key adds, per inserted
  child row, one probe of the `runs` primary key and a `FOR KEY SHARE` lock on
  the run row. That lock does not conflict with the status and lease updates
  of `runs` (they are non-key updates); it makes a concurrent `DELETE FROM
  runs` wait, which is the point. Not measured yet. So:
  - the five cold tables (`interrupts`, `annotations`,
    `envelope_correlations`, `agent_run_activity`, `effect_escape_ledger`) get
    the key first;
  - the three hot tables (`events`, `invocation_log`, `invocation_claim`) get
    it only after a bench in the real-Postgres lane shows `appendEventsBatch`
    p95 at batch sizes 1 and 50, with a concurrent run-row updater, within
    **5 % and 1 ms** of the no-key baseline. Over that bound, they stay
    without a key, covered by D1 and D2, and this ADR gets a correction note.
- **Flag:** `OPENWOP_PG_RUN_CHILD_FK` = `off` | `cold` | `all`. Default `cold`
  from the release that ships P3, `all` from the release after the bench
  passes. `off` drops the constraints (metadata only). Existing and new
  installs get the same default: it is a schema change that removes no data.

> **Note 2026-12-10 (P3, where this section was silent):**
> - An unknown value refuses the boot with a typed error
>   (`run_child_fk_mode_refused`), as `OPENWOP_PG_RLS` does. `all` is accepted
>   before P4 as an operator's explicit choice; the default stays `cold`.
> - The 23503 mapping wraps every child write that could meet a key, the hot
>   tables' too (`appendEvent`, `appendEventsBatch`, `putInvocation`,
>   `claimInvocation`), so `all` never surfaces a raw 23503. A multi-run event
>   batch names the run from the error's `detail`. The error is
>   `RunChildRunMissingError` (`code: 'run_not_found'`), shared with SQLite.
> - On a database whose catalog cannot answer (pg-mem) the reconciler reports
>   `applicable: false` and issues no DDL.
> - It is a reconciler, not a numbered migration, so P3 adds **no migration**:
>   `check-migration-integrity` and the ADR 1215 ladder see nothing new.
> - The reconciler shares the app migration try-lock with the ISO-6b
>   reconciler: a busy lock is `pending`, retried, never a wait.
> - Nothing validates. A test reads the module and fails on `VALIDATE
>   CONSTRAINT` (that is P8).
- With the keys validated, `DELETE FROM runs WHERE run_id = $1` alone removes
  every SQL child. The adapters keep the explicit deletes from D1 anyway: one
  code path for both backends and for `off`.

### D4 — SQLite: no foreign key on existing tables

SQLite cannot add a foreign key to an existing table without rebuilding it.
Rebuilding `events` copies the whole log under an exclusive lock at boot, on
the evaluation profile, for a property one process already has. So:

- no rebuild, and migration 1 is not edited (a fresh database and an upgraded
  one keep the same schema, so tests exercise the shape installs have);
- the cascade is D1's list inside the adapter's single write transaction;
- the append paths check the run row in that same transaction and raise the
  same `run_not_found` (one in-process primary-key read);

  > **Note 2026-12-10 (P3):** the checked set follows the same switch as
  > Postgres (`OPENWOP_PG_RUN_CHILD_FK`: the five cold tables by default, all
  > eight under `all`, none under `off`), so one switch is the rollback on both
  > backends. `dispatch_outbox` is not checked (no key on Postgres either).
- D2's gauge runs unchanged;
- Data Health labels it `application-enforced`, as the plan's evaluation
  profile requires.

### D5 — Orphan cleanup: report, confirm, delete (REF-8)

`host/orphanCleanup.ts`. Superadmin only. Off the request path. Three steps:

1. **Preview.** For each cleanable reference, a **full** read of the source
   (not the scan's 2,000-row sample), each id re-resolved now through
   `resolveReferencedKey`. Result: counts per reference, stored in
   `orphan-cleanup:plan` with a plan id and an expiry of 24 hours. No row ids,
   no tenant ids.
2. **Confirm.** On Data Health the operator sees the counts, ticks "I have a
   backup from the last 24 hours", and types the total. The API takes the plan
   id and that number. An audit row records it (ids and counts only).
3. **Delete.** A backfill-framework job (ADR 1164: batches of 200, a pause
   switch, a lease, a cursor). It **re-resolves every row again** and acts only
   on rows that are orphans at that moment:
   - `cascade`: delete the row and its tenant-index marker;
   - `unlink`: clear the field by a text compare-and-swap;
   - `refuse`: never touched by default. The operator chooses `delete`,
     `unlink` or `leave` per reference at confirm time;
   - `keep`, cross-tenant hits and anything not cleanable: never touched.
   A reference whose live count is higher than the confirmed count stops and
   needs a new preview. Lower is fine.

Rules:

- **Cleanable** means: a single-target or discriminated reference (D7), a
  target the resolver can see (D8), status `orphans` and in the scan's
  `verified` list. `suspect`, `unresolvable`, `unsupported` and census-blind
  references are listed as "cannot be cleaned yet", with the reason.
- **Legal holds.** A row whose tenant has a retention hold is skipped and
  counted `held`. A row with no known tenant is skipped while any hold exists
  on the install.
  Hold handling is ADR 1221 D4's, not a second one: the preview count and the
  delete use the same hold exclusion, so the preview never counts a row the job
  would keep, and if the hold read fails the job deletes nothing in that batch.
- **Run children** are a second lane of the same flow: D2's walk finds missing
  run ids; the delete is `DELETE … WHERE run_id = ANY($1) AND NOT EXISTS
  (SELECT 1 FROM runs …)`, 100 run ids a batch. Postgres and SQLite alike.
- **Deleting a row can orphan its own children.** Cleanup does not fire
  feature `onDeleted` hooks (the host holds no collection handles). The next
  scan finds the children; the flow is repeated until a preview is empty.
- **Nothing runs on upgrade.** No install, new or existing, cleans by default.
  `OPENWOP_ORPHAN_CLEANUP=off` hides the action.
- **Data Health.** The `orphans` check stays `info` until an install has
  completed one cleanup. After that, a cleanable reference that shows orphans
  in two consecutive full reads is `attention`: old debt is gone, so new
  orphans mean a delete path is leaking. This is the raise ADR 1181 asked
  REF-8 to make, narrowed so `scripts/doctor.mjs` does not fail an upgrade on
  data the operator has not yet been offered a way to clean.
- **Scan coverage.** A reference counts toward the exit test only when its
  last read was full. `OPENWOP_ORPHAN_SCAN_ROWS_PER_REF` stays the operator's
  knob; Data Health names the references a sample did not cover.

> **Implementation note (2026-12-23, P7 split).** P7 ships in four PRs, each
> gateable alone:
>
> - **P7a (this note): the preview.** `host/orphanCleanup.ts`:
>   - `orphanCleanability` applies the cleanable rule above. `keep` and clean
>     references are not listed. `suspect`/`unchecked` reads, census-blind
>     targets and unverified references are listed with their reason.
>   - `previewOrphanCleanup` reads every row of each cleanable reference, page by
>     page, and re-resolves each id now with the scan's own primitives
>     (`valuesAt`, the declared prefix, the tenant-keyed read). It counts orphan
>     rows per reference, and counts `held` instead under ADR 1221 D4's hold read
>     (`listHeldTenantsFrom`). A failed hold read fails the preview.
>   - The plan goes in `orphan-cleanup:plan`: counts only, a plan id, 24-hour expiry.
>   - `OPENWOP_ORPHAN_CLEANUP=off` refuses it.
>   - No route and no delete yet.
>   - Two narrowings, both recorded:
>     1. The preview counts a row as an orphan only when it can prove it. A row
>        whose ids it cannot check (a tenant-keyed target and a row with no
>        tenant) is not counted.
>     2. Discriminated references (D7) are not cleanable until P5 is on `main`.
>        Until then `planReference` reads them as unresolvable.
> - **P7b:** the confirm route (superadmin, CSRF, audit, plan id and typed
>   total) and the delete job on the backfill runner (re-resolve, CAS delete,
>   stop on a count above the confirmed one).
> - **P7c:** the run-children lane. *(Built 2026-12-25; see the P7c row.)*
> - **P7d:** the Data Health action and the `attention` raise after a first cleanup.

### D6 — Typed tables: foreign keys between typed tables only (REF-6)

- A reference on a `defineTable` declaration whose target is another typed
  table (`table:<name>`) and whose `onDelete` is not `keep` **must** have a
  database foreign key: composite, `(tenant_id, <column>) REFERENCES
  <target> (tenant_id, id)`, `DEFERRABLE INITIALLY DEFERRED`. The composite
  key makes a cross-tenant reference impossible in the database. Deferred, so
  the tenant fold can move parent and child in one transaction in any order.
- `cascade` → `ON DELETE CASCADE`. `refuse` and `unlink` → `NO ACTION`; for
  `unlink` the delete engine clears the column first and the key proves it did.
- The key is written in the table's creating migration (ADR 1203 D2), in both
  schema files. SQLite can do that because the table is new. A ratchet compares
  `pg_constraint` and `PRAGMA foreign_key_list` with what the declarations
  imply.
- A reference added later to a populated typed table: Postgres through the D3
  reconciler (`NOT VALID`, then validate); SQLite stays catalog-declared and
  scan-checked, labelled on Data Health.
- A typed table's reference to a `host_ext_kv` collection, to `run` with
  `keep`, or to `wfreg` has no database key. It stays a catalog reference.
- **Today this creates zero constraints.** No domain has moved, and the first
  candidates (`analytics:event`, `cdp:collected-event`, `email:sendlog`)
  reference no typed table. The rule and its ratchet ship with the seam.

> **Built (P9, 2026-12-23).** `TableSpec.references` (field → `{target,
> onDelete}`) is validated by `compileTableDef`: the field is a declared text
> column, `unlink` needs a nullable one, a `table:` target is a table name, and
> a keyed reference must lead an index (a cascade or a `NO ACTION` check reads
> the child by that column). `tableForeignKeys(def)` derives the keys exactly as
> above, named `<table>_<column>_fk`. The ratchet is the existing ADR 1203
> parity test: `expectedShape` now carries the declared keys and `sqliteShape` /
> `postgresShape` read the real ones (`pragma_foreign_key_list` plus the table's
> DDL for the deferral; `pg_constraint`), so every production typed table is
> held to "no key it did not declare" today. A key refusal maps to
> `TypedTableError('table_reference_violated')` on both adapters (a deferred key
> fails at COMMIT).
>
> Two limits, both measured: pg-mem cannot parse `DEFERRABLE INITIALLY
> DEFERRED` and shows no constraints, so its leg loads the keys without the
> deferral, compares no keys and skips the fold half; and its key refusal has no
> SQLSTATE, so it is not mapped there. The deferral and the fold are proven on
> SQLite in the gate and on real Postgres in the opt-in live lane.

### D7 — A declared discriminator on references (REF-9; amends ADR 1182)

`ReferenceDeclaration` gains two optional fields:

```ts
/** This reference applies to a row only when the row's `when.field`
 *  (a dotted path) is one of `when.in`. */
when?: { field: string; in: readonly string[] };
/** The field stores `<id><sep><suffix>`; the id is the text before the first
 *  `idBefore`. Applied after `valuePrefix` is stripped. */
idBefore?: string;
```

- A field declared against several targets where any is not `keep` must give
  every one of those declarations a `when` on the same field with disjoint
  `in` sets. In-repo, a ratchet caps the fields that do not at the measured
  **3** and only goes down. An operator's own declaration that does not is
  reported `unresolvable`, as today; it never fails the boot.
- All-`keep` polymorphic fields need nothing (`advisory:board.contextRefs`,
  `review:decision.gateId`).
- The three fields to convert: `comments:thread.resourceId` with
  `when: { field: 'resourceType', … }` and `idBefore: '#'` where the resource
  id is composite (`commentsService.ts:300-372`); `canvas.ownerSubject.id` and
  `scheduler:job.ownerSubject.id` with `when: { field: 'ownerSubject.kind', in:
  ['project'] }` and `['agent']`.
- The scan evaluates a row against the one declaration whose `when` matches
  and counts the rest `notApplicable`. The engine stops reporting such a
  reference `ambiguous`; its database needle becomes `"<id>` + `idBefore`.
> **CORRECTED 2026-12-23 (P5, as built):**
> - **The engine's needle is `"<id>`, not `"<id>` + `idBefore`.** The ADR's needle misses a row that stores the bare id: a whole-canvas
>   comment stores `<canvasId>`, and only an inline one stores `<canvasId>#<threadId>`. The open needle also matches longer ids that share
>   the prefix, so each candidate row is kept only when its parsed id equals the deleted one, and its discriminator matches.
> - **The shape check applies `idBefore` only to rows whose discriminator selects that declaration.** A `media_asset` id that happened
>   to start with `#` is not a chat-message id.
> - **The cap is 0, not 3.** All three fields are converted in this change, so the ratchet pins none. What the scan still calls
>   polymorphic (`review:decision.gateId`) is all-keep.
> - **`assertReferenceTarget` is not built.** No service needed existence-only yet; the comments `validate` table already checks
>   existence and visibility. It lands with its first caller.

- **Write time.** `DurableCollection` checks shape only, with no I/O: the
  discriminator is a string, and the value parses under `idBefore`. It uses the
  ADR 1182 D6 mode triple (`OPENWOP_HOSTEXT_SCHEMA_MODE`: warn by default,
  enforce under the test runner). **Existence** at write stays with the owning
  service, which also has to check visibility (the comments `validate` table,
  territories). A service that wants only existence calls one new helper,
  `assertReferenceTarget`, which wraps the scan's resolver. No second resolver.

### D8 — Targets the resolver cannot see (the other four blocked seams)

- `registerReferenceTargetResolver(namespace, fn)` in `host/orphanScan.ts`.
  The entities feature registers one for each kernel-backed namespace
  (`crm:company`, `crm:deal`, `commerce:product`), answering from
  `entity:record`. Host code imports no feature (ADR 1176); the feature
  registers into the host.
- `CollectionDeclaration.retiredField?: string`. A row whose field is `true`
  is gone for the scan as well as the engine. `campaign-orchestration:campaign`
  declares `retired`.
- Each seam is then removed from `REF2B_CENSUS_BLIND` in its own PR, with its
  edge-coverage fixtures.

> **CORRECTED 2026-12-23 (D8, as built):**
> - **The three kernel-backed seams left the list in one PR, not three.** One mechanism flips all three at once. The edge-coverage
>   test, which already had their fixtures, pins each seam's verdict, so a PR that registered one resolver could not keep the other
>   two pinned as blind.
> - **`campaign-orchestration:campaign` stays on the list.** Its `retiredField` is declared here, so the scan now reads the marker as
>   gone. Its removal comes in its own PR, as D8 says, because readiness case 8 tests the census-blind path through this seam.
> - **The resolver takes the tenant as well as the id.** A kernel record key embeds a per-tenant type id, so an id alone cannot be
>   resolved. The scan therefore keys these lookups `<tenant>\u0000<id>` and skips a row with no tenant, as it already does for a
>   tenant-prefixed target.
> - **No `holdsRows` for the kernel resolver.** Counting a system type's rows across tenants is a scan, so these targets never read
>   `suspect`.
> - **The registry is its own module with no imports,** so a feature registers at import time without an import cycle through the
>   orphan scan.

### D9 — REF-3: close CRM-5 and RUN-1 in the catalog

- Declare a reference to `crm:contact` (and `crm:company`) on every store a
  registered delete or merge handler touches. `onDelete` is what the handler
  does: `unlink`, `cascade`, or `keep` for the three tolerate-on-read stores.
  A test fails when a handler's store declares none.
- Change `scheduler:job.workflowId → wfreg` from `keep` to `refuse`, so a
  delete path that skips the RI-9 guard shows as `refuse-violated`.
- Tick `RUN-1` in `DATA-ASSESSMENT.md` with the pointer to its own line 1098.
- The merge seam has no catalog verb. A reference says what a delete does; it
  does not say "relink on merge". Not added here (Open questions).

### D10 — Org delete: a confirmed cascade (REF-4 step 2)

- `refuse` on a reference to `access-orgs` (17 of the 26) means "refuse an
  unconfirmed delete". The guard exists because the old cascade removed only
  access scaffolding and would orphan the rest (RI-7). A complete cascade
  removes that reason.
- Flow: **preview** (per-collection row counts from the reverse index, typed
  tables' `orgColumn`, and the key-scoped hooks) → **confirm** (the caller
  types the org's name and the total) → the org is marked `deleting`
  (unlisted, unusable) → a resumable job deletes or unlinks the children in
  the org's tenant → the org row → the ADR 1161 hooks. Marking first keeps ADR
  1161 D2's rule: never a live org with half its data.
- Who: whoever may delete the org today, plus the typed confirmation. A tenant
  under legal hold is refused.
- Without a confirmed plan `deleteOrg` behaves exactly as now.
- `OPENWOP_ORG_DELETE_CASCADE`, default `off` on every install until
  `access-orgs` is `ready` under ADR 1188's bar and ADR 1191 P3 has landed;
  then `on` for new installs only.
- Behaviour change to record: `deleteOrg` today deletes teams, members, groups
  and roles by `orgId` in **any** tenant (four decoys die in ADR 1188's
  edge-coverage test). The cascade is scoped to the org's tenant.

## Alternatives weighed

- **Validated foreign keys in a boot migration.** Rejected: validation fails on
  any install with one orphan, and the only way to make it pass in a migration
  is to delete rows on upgrade.
- **Rebuild SQLite tables to add the keys.** Rejected (D4).
- **Triggers instead of foreign keys.** Rejected: the same write-path cost
  with none of the planner or `pg_constraint` visibility, and a second
  mechanism to keep in step on two backends.
- **Clean orphans automatically after N clean-looking nights.** Rejected: the
  plan's rule is that an upgrade deletes nothing, and ADR 1181's corrections
  show declarations have been wrong (chain-backed workflows read as orphans).
- **Clean from the stored scan report.** Rejected: ADR 1181 forbids it; the
  report is sampled and a day old.
- **A discriminator as a function on the declaration.** Rejected: the catalog
  is committed JSON, and the engine needs a database needle, not code.
- **Store a full typed reference (`{ type, id }`) in every polymorphic field.**
  Rejected: a data migration of three stores to say what `resourceType` and
  `ownerSubject.kind` already say.
- **Org cascade by soft-delete with a grace period.** Deferred: it needs every
  org-scoped read to honour the mark. The `deleting` state here is a job state,
  not a recycle bin.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Rollback |
|---|---|---|---|
| P1 | D1 list + ratchet; adapters read it | both adapters: delete, prune and tenant delete leave no row in any classified table. Sabotage: drop a table from the list → the leftover case reds; add a `run_id` table unclassified → the ratchet reds | revert |
| P2 | D2 gauge + Data Health `run-child-integrity` | seeded orphan children are counted; the cursor wraps; read count is bounded. Sabotage: check `events` only → the other tables' case reds | `OPENWOP_INTEGRITY_GAUGES=false` |
| P3 | D3 reconciler, `cold` set, 23503 mapping; D4 SQLite append check | pg-live lane: `NOT VALID` added with orphans present; a bare `DELETE FROM runs` cascades; child insert for a missing run is `run_not_found`; a held lock reads `pending`. Sabotage: add without `NOT VALID` on a database with one orphan → fails as designed | `OPENWOP_PG_RUN_CHILD_FK=off` |
| P4 | The bench; `all` if within the bound | pg-live bench as D3. **Blocked on a quiet machine** (a bench during a gate is not evidence) | flag stays `cold` |
| P5 | D7 fields, three declarations, scan + engine, shape check | scan resolves a `comments:thread` row per `resourceType`; a conversation delete compares complete. Sabotage: remove one `when` → the in-repo ratchet reds | revert (declaration fields are additive) |
| P6 | D8 resolvers and `retiredField`; D9 declarations | each of the four seams leaves `REF2B_CENSUS_BLIND` with fixtures; handler-store test. Sabotage: unregister the kernel resolver → live companies read as gone | revert |
| P7 | D5 cleanup: preview, confirm, job, both lanes, Data Health action | a held tenant's rows survive; a row whose target reappears between preview and delete survives; a count above the confirmed one stops. Sabotage: skip the re-resolve → the reappeared-target case reds | `OPENWOP_ORPHAN_CLEANUP=off` |
| P8 | Validation (D3) on installs whose gauge is complete and zero | pg-live: validates after cleanup; a timeout leaves it enforcing. **Blocked on production data**: needs P7 run by the operator | — |
| P9 | D6 planner rule + ratchet (test-only tables) | two test tables: cross-tenant insert refused; fold moves both. Sabotage: drop the key from the migration → the ratchet reds | revert |
| P10 | D10 org cascade | preview equals what is deleted; a hold refuses; a killed job resumes; another tenant's rows survive. **Blocked on** ADR 1188 P2 for `access-orgs` and ADR 1191 P3 | `OPENWOP_ORG_DELETE_CASCADE=off` |

No phase needs cloud spend. P3, P4 and P8 need the opt-in real-Postgres lane.

## A+ exit test

From the plan, corrected:

- **WS4:** "No child row exists without a run, checked by a nightly query" →
  D2 reads `complete` and zero on every classified table. "Deleting a run
  removes its children with one statement" → true for SQL children on Postgres
  with the keys on (P3 test); the kv children and SQLite use the one list
  (D1). Replay and fork conformance still pass.
- **WS12:** "The orphan scan reports zero for 14 days in a row" → zero for 14
  days on every cleanable reference whose reads were full, with the uncleanable
  references listed by name and reason, and that list empty in-repo.
  "Removing a reference declaration makes a ratchet go red" → the committed
  catalog test (ADR 1182 D5) plus D9's handler-store test and D7's cap.
- The 14 days are **blocked on time and on the operator running P7**.

## Implementation record

| Phase | What landed | Tests (and the sabotage that reddened them) |
|---|---|---|
| P1 | `storage/runChildren.ts` (the list, the soft pointers, the kv keys and patterns, the FK tiers); `deleteRun`, `pruneTerminalRuns` and `deleteAllTenantData` read it on both adapters; `RUN_CHILD_TENANT_TABLES` is a typed subset re-exported by `auditTenant.ts` | `adr1222-run-children.test.ts` §1–2. Sabotage: `envelope_correlations` dropped from `RUN_CHILD_TABLES` reds the leftover cases on both adapters, tenant teardown included; an unclassified `run_id` table reds the ratchet |
| P2 | `walkRunChildRuns` (both adapters), `host/runChildGauge.ts`, registered from the retention daemon; Data Health `run-child-integrity` (four locales) | `adr1222-run-child-gauge.test.ts`; Postgres half in the pg-live file. Sabotage: walk `events` only → the eight other tables' cases red |
| P3 | `storage/postgres/runChildFks.ts` (cold set, `NOT VALID`, lock timeout, try-lock, retry), wired into the adapter's boot and close; 23503 → `RunChildRunMissingError`; SQLite D4 append check | `adr1222-run-child-fk-postgres-live.test.ts` (real Postgres) and `adr1222-run-children.test.ts` §3–4. Sabotage: drop `NOT VALID` → with an orphan present the ADD fails 23503 and case 1 reds |
| P5 | `ReferenceDeclaration.when` / `idBefore` and `referencesDiscriminated` (`host/dataCatalog.ts`); the scan checks a row against the declaration its discriminator names and counts the others `notApplicable` (`host/orphanScan.ts`); the engine treats a discriminated field as one reference and parses the id (`host/deleteEngine.ts`); the shape check rides the schema mode (`host/hostExtSchema.ts`); `comments:thread.resourceId`, `canvas` and `scheduler:job` `ownerSubject.id` declared (plus the single-target media reference, for honest `kept` counts). `chat:conversation` joins `REF2B_EDGE_COVERED` | `adr1181-orphan-scan` 4b; `adr1188-delete-engine-compare` 5b; `adr1182-collection-schemas` 3b; the cap-0 ratchet in `adr1181-orphan-scan-catalog`; the conversation seam in `adr1188-ref2b-edge-coverage` now compares complete. Sabotage: dropping the `when` from one comments declaration reddens the ratchet |
| P6 (D8) | `host/referenceTargetResolvers.ts` (the registry, no imports) and a `resolver` keying in `host/orphanScan.ts` (key `<tenant>\u0000<id>`, the scan and the engine share `resolveReferencedKey`); `systemEntityTargetResolver` in `entitiesService.ts`, registered by `crm/entities/companies.ts`, `deals.ts` and `commerce/commerceService.ts`; `CollectionDeclaration.retiredField`, declared by `campaign-orchestration:campaign`. `crm:company`, `crm:deal` and `commerce:product` leave `REF2B_CENSUS_BLIND` and join `REF2B_EDGE_COVERED` | `adr1181-orphan-scan` 4c (resolver in the row's tenant, retired marker gone, no tenant skipped); `adr1188-delete-engine-compare` 7b; `adr1188-ref2b-edge-coverage`: the three seams compare complete, every edge `clean`. Sabotage: the scan case unregisters the resolver and live kernel rows read as gone; dropping the `crm:company` registration reddens its seam |
| P7b | `host/orphanCleanup.ts`: `confirmOrphanCleanup` (the current plan id, the typed total equal to the preview's, `backup: true`; per `refuse` reference the operator may choose `delete`, `unlink` or `leave`, default `leave`, closed-world; insert-if-absent, so two confirms cannot both start; the plan is consumed). `runOrphanCleanupBatch` on the backfill runner as job `orphan-cleanup-delete` (applies and reopens only while a confirmation waits; `kickOrphanCleanup` runs it at once instead of waiting for the runner's hourly slow tick). Per batch: holds read once (a failed read fails the batch); per row: re-read with its version, re-resolve each id now, skip held, stop the reference when the acted count would pass the confirmed one, then compare-and-delete (plus the `hostextidx:` marker for an indexed namespace) or compare-and-swap the field with only its orphan ids removed. At the end: `orphan-cleanup:last-result`, an audit row `data_health.orphan_cleanup_finished` (reference ids and counts only), and the confirmation and progress are cleared. Routes (superadmin, audited, CSRF origin guard): `GET …/data-health/orphan-cleanup`, `POST …/orphan-cleanup/preview` (background, 202), `POST …/orphan-cleanup/confirm` (202). **Decision:** the preview route lands here, not in P7d, so the confirm route can be exercised end to end; P7d keeps the Data Health action and the `attention` raise. **Decision:** deletes go through the raw kv compare-and-delete, not a collection handle, as D5 says: no `onDeleted` hook fires. | `test/adr1181-orphan-scan.test.ts` (P7b block, own store): confirm refusals (plan id, backup, total, actions closed-world, confirms once); deletes and unlinks only orphans (a live tag beside a gone one survives), a refuse reference only as chosen, result and audit with no row id; a target that came back after the confirm survives; a held tenant's rows and tenant-less rows while a hold exists survive; a reference stops at its confirmed count. `test/adr1167-data-health.test.ts`: all three routes refuse a non-superadmin; a confirm without a preview is 409. Sabotage: skip the re-resolve ⇒ the came-back case red; drop the count check ⇒ the stop case red. |
| P7c | The run-children lane (decision taken without the user, recorded here). Each run-child table is one more plan reference, `run-child:<table>` → `runs`, `cascade`. The preview walks the table whole through `walkRunChildRuns` and counts ROWS whose run is gone, per 100 run ids, with `Storage.cleanRunChildOrphans` (optional, both adapters, host job `orphan-cleanup`). The job walks from its cursor, counts, stops before acting on more rows than were confirmed, then deletes; the statement re-checks `NOT EXISTS runs`, so a run that came back is never touched. Holds: every run-child table carries `tenant_id` on both backends, so a held tenant's rows and NULL-tenant rows (while any hold exists) are counted `held` and kept. The scan report does not list these tables; the preview reads them itself. | `test/adr1181-orphan-scan.test.ts` (P7c describe, SQLite file with planted orphan rows): counts per table, never a live run's; hold keeps held and tenant-less rows; a run that came back is untouched; the job stops above the confirmed count. Contract case `cleanRunChildOrphans never counts or deletes a live run's rows` runs the real SQL on SQLite and Postgres (pg-mem skips with a reason). Sabotage: drop the `NOT EXISTS runs` re-check, or ignore the holds; each reddens the P7c cases |

Commits, measured runs and the witness are listed in the PR.

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | Host infrastructure: `storage/`, `host/orphanScan.ts`, `host/orphanCleanup.ts`, `host/deleteEngine.ts`, `host/dataCatalog.ts`. Features only add declarations and register resolvers |
| Toggle or flag | No feature toggle. `OPENWOP_PG_RUN_CHILD_FK`, `OPENWOP_PG_FK_VALIDATE_TIMEOUT_S`, `OPENWOP_ORPHAN_CLEANUP`, `OPENWOP_ORG_DELETE_CASCADE`; existing `OPENWOP_HOSTEXT_SCHEMA_MODE`, `OPENWOP_INTEGRITY_GAUGES` |
| Workflow / node pack / agent pack / chat | None — host infrastructure. Cleanup and org cascade are deliberately not agent tools |
| Public surface | Host-extension routes under `/host/openwop-app/data-health/…` (preview, confirm, pause) and the org-delete preview/confirm |
| RBAC + tenant isolation | Cleanup: superadmin, fail-closed. Org cascade: the existing org-delete permission, scoped to the org's tenant. Reports and plans hold counts only. Composite keys forbid cross-tenant typed references |
| Replay / fork safety | The keys reject an append for a deleted run instead of writing an orphan; no event shape changes. Fork lineage (`parent_run_id`, plan ENG-5) is not touched here |
| Frontend | Data Health page and `ui/` primitives: two checks, one confirm dialog. Org settings gains the preview/confirm dialog. No chat UI |

## RFC verdict

Host-extension only. `run_not_found` on an append is an adapter error inside
the host, not a wire error code. No RFC.

## Plan-vs-architecture corrections

- **ENG-4 "three hand-kept cascade lists".** There are more: three sites per
  adapter plus `auditTenant.ts`, and the run-keyed kv rows no foreign key can
  cover.
- **ENG-4 "add foreign keys … with `ON DELETE CASCADE`" on both backends.**
  SQLite does not get them (D4). The hot tables get them only inside a
  measured bound (D3).
- **Plan table "Schema: … foreign keys … migration on boot".** The keys are
  applied by a reconciler that may wait and retry, not by a boot migration.
- **REF-3 "RUN-1: scheduler jobs for deleted workflows".** Already resolved by
  refusal in July; what remained was a wrong `keep` declaration.
- **REF-6 "real foreign keys in every typed table".** There are no typed
  tables with data, and none of the first candidates references another.
- **REF-8 "one-time cleanup".** It is repeatable: deleting a row can orphan
  its children.
- **REF-9 "validate … at write time".** Shape at write time, in the store;
  existence stays with the service that also checks access.
- **WS12 exit "zero for 14 days".** Zero over sampled reads proves nothing;
  the test is scoped to full reads.

## Amendments this ADR makes

- **ADR 1182, § D2 (the declaration table).** Add:

  > **Addition 2026-12-03 (ADR 1222 D7, D8):** a reference may carry `when:
  > { field, in }` (it applies only to rows whose discriminator matches) and
  > `idBefore` (the id is the text before that separator). A field declared
  > against several targets, any of them not `keep`, must discriminate every
  > one. A declaration may carry `retiredField` (a row with it `true` is gone).

- **ADR 1165, § "What was deliberately not done", first bullet, and phase P3.**

  > **CORRECTED 2026-12-03:** picked up by ADR 1222 D1–D4: one child list on
  > both backends; Postgres keys `NOT VALID` by a reconciler, validated after
  > the orphan gauge is clean; no key on SQLite.

- **ADR 1181, § D6 (Data Health) and the phases row "REF-8".**

  > **CORRECTED 2026-12-03:** REF-8 is ADR 1222 D5. `found` is raised to
  > `attention` only after an install's first completed cleanup.

- **ADR 1188, § D1 (`ambiguous`) and the open question on the five seams.**

  > **CORRECTED 2026-12-03:** ADR 1222 D7 (discriminated references) and D8
  > (registered target resolvers, `retiredField`) are the fixes those five
  > seams wait for.

- **ADR 1191, phase P3.**

  > **Addition 2026-12-03:** the cascade that replaces refuse-while-populated
  > is ADR 1222 D10.

- **ADR 1203, § "one of them mints orphans" consumer table.** Add a row:
  "Foreign keys — ADR 1222 D6: typed-to-typed references only, composite with
  `tenant_id`, deferred, written in the creating migration."

## Implementation record

| Part | Commit | What | Evidence |
|---|---|---|---|
| D9 precondition | `7e8ece44a` (#6672) | The transient-definition GC (`runRetentionSweeper.ts` `__runTransientDefGcOnce`) no longer collects an archived draft that a scheduler job of its owner names. Before this it was a delete path that skipped the RI-9 `workflow_scheduled` guard, so flipping `scheduler:job.workflowId → wfreg` from `keep` to `refuse` (D9) would have reported it as `refuse-violated` on every install. | `test/run-retention-sweep.test.ts`: the draft is kept while the job exists and collected after it is gone. Sabotage: removing the check turns the case red |
| D9 | this PR | Declarations: `commerce:order`, `email:sendlog`, `campaign-journeys:enrollment` and the three lead stores (`crm:lead-profile`, `-profile-of`, `-grade`) → `crm:contact` `keep`; `cdp:contact-ident` → `crm:contact` `cascade`; `crm:task` and `crm:activity` `companyId` → `crm:company` `unlink`. `scheduler:job.workflowId → wfreg` is `refuse`. `crmRecordLifecycle.ts` `registeredCrmRecordHookKeys()` | `adr1169-data-catalog.test.ts` case 2d holds every registered delete, merge and unmerge handler key to the stores it touches (a new handler is red until classified). Edge coverage: three new fixtures; `wfreg <- scheduler:job.workflowId` is `refused` through the generic refuse path, and `wfreg` left `REF2B_BEHAVIOUR_CHANGE` |

Not built yet: D1–D8 and D10 beyond the rows above.

> **Correction (2026-12-23, D9 as built).** Three things differ from the text of D9:
>
> 1. **Five handlers declare nothing, each with its reason pinned in case 2d.**
>    `deals-crm-unlink` writes the deal's `entity:record` row, a store every kernel
>    type shares, so a reference there needs a per-type scope the catalog lacks.
>    `territories` writes `crm:territory-assignment.recordId`, which holds a company
>    or a deal id by `target`: it needs D7's `when`, and is declared after P5 lands.
>    The three consent merge handlers write `subjectKey`, which holds a contact id or
>    another subject key, so a single-target reference would be false.
>    `consent:erasure-tombstone` is keyed by a hash and has no id field at all.
> 2. **`crm:activity.contactId` stays `unlink`, and is wrong for one kind of row.**
>    `webinars-activity-unlink` DELETES the `act:webinar:*` rows, while
>    `activities-crm-unlink` unlinks the rest. One declaration cannot say both. The
>    fix is a condition on the id prefix (D7 has `when` on a field, not on the key).
> 3. **`wfreg` is no longer a behaviour change.** With the edge declared `refuse`,
>    the engine and the bespoke path both refuse while a job names the workflow, so
>    the one difference `REF2B_BEHAVIOUR_CHANGE` recorded for `wfreg` is gone. The
>    old `KEEP_BLOCKS` case became the refuse path's first non-org probe.

## Open questions

- [ ] Is there a write path that appends a child row before its run row
      exists? **Not verified.** P3 runs the storage contract suite and the
      conformance suite with the keys on; any 23503 is an ordering bug to fix
      first. **Partial answer 2026-12-12 (by reading, not a run):** the one
      undiagnosed red, `work-twin-template-chains` ("suspends at its gate
      under the BARE node id"), was a test fixture, not a write path. It
      wired the event log and suspend manager to its own storage at
      collection time; its file-level `beforeAll` (`createApp`) then
      re-pointed both at the app's database, so the run row lived in one
      database and the gate's interrupt was written to the other. The
      executor writes interrupts through `getSuspendManager()`
      (`executor.ts:1996`), never through the `storage` it is handed. In
      production `createApp` wires one storage to both. Read alongside:
      every production `runWithEffectContext` caller passes a stored run's
      id (`executor.ts:1391`, `compensationRuntime.ts:1025`), and both
      `recordRunAttribution` callers run after the insert
      (`runStarter.ts:234`, `kanbanTriggerDelivery.ts:143-144`). The pg-live
      lane is still the real answer.
- [x] `dispatch_outbox` has `run_id` as its primary key and is not deleted by
      `deleteRun`. Assumed `cascade`; P1 reads its claim path before
      classifying. **Answered 2026-12-10:** `cascade`, no key (note under D1).
- [ ] Orphan counts on any real install are **unknown — not measured**. The
      first D2 pass and the first full preview are the measurement.
- [ ] Which `resourceType` values map to which of the seven
      `comments:thread` targets, and whether a chat thread should target
      `chat:conversation` or the `chat_sessions` table its validator reads
      (`commentsService.ts:309-313`). The comments owner decides in P5.
- [ ] The raw-row delete primitive cleanup uses (row plus `hostextidx:`
      marker) is assumed to be the one tenant teardown uses. Not read.
- [ ] A catalog verb for "relink on merge" (D9). Until one exists, merge
      coverage is the handler list, checked by hand.
- Assumption: Postgres 12 or later on every pack (`NOT VALID` on a foreign
  key and deferrable composite keys need nothing newer).
