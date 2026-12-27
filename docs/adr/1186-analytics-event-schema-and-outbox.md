# ADR 1186 — One analytics event schema, and the `analytics_event_outbox`

Status: Accepted (2026-11-28) for ANA-1 and ANA-2. ANA-2 is implemented for
run events in the PR that carries this ADR (Postgres mig 55 / SQLite mig 57),
with the review fixes (D3 savepoint, D3a, D3b, D6 cap) in the same PR.
The other three streams and ANA-3 onward are planned (§ Phases).

Wave 3 / WS14 (the analytics tier) of the Data A+ plan. Host-internal: no wire
change, no RFC. Nothing on the OpenWOP protocol surface reads or names this
table.

## Context

Four streams record "something happened" today, each in its own shape and
store:

| Stream | Write path | Store | Transaction today |
|---|---|---|---|
| Behavioral analytics | `features/analytics/analyticsService.ts` `recordEvent` → `events.put(e)` | `DurableCollection('analytics:event')` → `host_ext_kv` | none: `put` is two autocommit `kvSet` calls (index marker, then row) |
| CDP collected events | `features/cdp/collectService.ts` `collectEvent` → `visitorEventIndex.ts` `persistCollectedEvent` | `DurableCollection('cdp:collected-event')` + receipts, CAS | none: a reservation CAS, then a row CAS, then an index write |
| Run events | `storage/{postgres,sqlite}/index.ts` `appendEvent` / `appendEventsBatch` | SQL `events` | **yes**: one transaction per append (advisory lock on Postgres, `db.transaction` on SQLite) |
| Email engagement | `features/email/engagementService.ts` `recordOpen` / `recordClick` → `putEngagementEvent` | `DurableCollection('email:engagement')` + by-contact index | none: best-effort `put`, errors logged |

The analytics tier (D6, adopted: Parquet files in object storage, read by an
embedded engine; BigQuery optional) needs one shape and one place to read new
events from. Reading the four stores directly would mean four parsers, four
PII rules and four cursors, and the three KV stores have no cheap "rows since"
read at all.

## Decision

### D1 — one event schema (ANA-1)

`AnalyticsOutboxRow` in `backend/typescript/src/storage/analyticsOutbox.ts` is
the one definition. Every stream maps to it.

| Field | Type | Rule |
|---|---|---|
| `tenantId` | text, required | The owning tenant. For run events it is read from the run row inside the append's transaction (the ADR 1165 rule for `events.tenant_id`), never taken from the caller. |
| `subjectRef` | text, required | A **reference** to what the event is about: `run:<runId>`, `visitor:<visitorHash>`, `contact:<contactId>`. Never an address, a name or a raw identifier. |
| `eventType` | text, required | The source's own type (`run.started`, `pageview`, `opened`). Run events carry the stored (era) spelling. |
| `occurredAt` | ISO-8601 | When it happened at the source, not when the row was written. |
| `source` | enum | `behavioral` \| `cdp-collect` \| `run-events` \| `email-engagement` (`ANALYTICS_SOURCES`). |
| `properties` | flat object of scalars, ≤ 4096 chars | A summary only. A field the source marks PII (`declarePiiFields`) is never copied: CDP's `payload` is declared PII as a whole, so a CDP row carries the schema version and purpose, not the payload. A run event's `payload` (prompts, model output, form input) is never copied; the row carries `runId`, `sequence`, `eventId`, `nodeId`. |
| `dedupeKey` | text, globally unique, `<source>:` prefixed | Makes a retried write a no-op. Per stream in D4. |

> **UPDATED 2026-12-03 (ADR 1226 D5):** row `properties`: run lifecycle rows also carry
> `workflowId`. A second kind of row uses source `run-events`: `run.cost`, one per run and
> model, written after the cost stamp through `appendAnalyticsOutbox` (dedupe key
> `run-events:cost:<runId>:<n>`). It is not a run event and is not in
> `RUN_EVENT_ANALYTICS_TYPES`; it is at-least-once, re-offered daily.

`validateAnalyticsOutboxRow` checks a row closed-world before it is written
and throws `AnalyticsOutboxRowError`; it never repairs a row.

### D2 — the outbox table (ANA-2)

Named `analytics_event_outbox`, not "outbox": `dispatch_outbox`
(`host/runStarter.ts`, `host/runDispatchSweeper.ts`) is the run-dispatch queue,
a different concept with a different reader (architecture review).

Postgres (mig 55):

```sql
CREATE TABLE IF NOT EXISTS analytics_event_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  subject_ref TEXT NOT NULL,
  event_type TEXT NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  source TEXT NOT NULL,
  properties JSONB NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  exported_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_analytics_outbox_unexported ON analytics_event_outbox (created_at) WHERE exported_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_analytics_outbox_tenant ON analytics_event_outbox (tenant_id, occurred_at);
```

SQLite (mig 57) is the same with `TEXT` timestamps (ISO-8601) and `TEXT`
JSON, and `created_at` written by the adapter. A new, empty table: the
migration locks nothing that exists.

- The partial index is the exporter's work queue (ANA-3 reads `exported_at IS
  NULL ORDER BY created_at`).
- The tenant index serves per-tenant export, erasure and teardown.

### D3 — "same transaction" where there is one, at-least-once where there is not

**Run events (SQL).** When `OPENWOP_ANALYTICS_OUTBOX=on`, `appendEvent` and
`appendEventsBatch` insert the outbox rows on the append's own connection
inside its open transaction, after the `events` insert and before `COMMIT`.
The event and its analytics row commit together or not at all. The tenant
comes from `JOIN runs` in the same statement; an event whose run row is
missing writes no outbox row (it has no tenant to give it).

**Savepoint (review L2, 2026-11-28).** The outbox insert runs inside
`SAVEPOINT analytics_outbox` on Postgres and a nested `db.transaction` (which
better-sqlite3 runs as a SAVEPOINT) on SQLite. An outbox failure rolls back to
the savepoint, is counted (`analyticsOutboxDropStats().error`) and logged
`analytics_outbox_insert_failed`, and the event still commits. A failure in the
event's own write still rolls back both. Without the savepoint the first cut
failed the run-event append on any outbox error, which contradicted D6's "an
analytics backlog never stalls a run". Cost when the flag is on: two extra
statements (`SAVEPOINT`, `RELEASE`) per lifecycle append, none per delta.

#### D3a — only lifecycle events become rows (review M2)

The first cut wrote a row for EVERY persisted event type, including streaming
`output.chunk` deltas, on the hottest write path inside the per-run advisory
lock. Now `runEventOutboxRow` returns `null` for anything outside
`RUN_EVENT_ANALYTICS_TYPES`:

| Type | Why it is an analytics event |
|---|---|
| `run.started` | a run began (funnel entry) |
| `run.completed`, `run.failed`, `run.cancelled` | the run's outcome (success rate) |
| `run.dead_lettered` / `run.dead-lettered` | terminal by the dispatcher, both era spellings |
| `node.completed`, `node.failed` | per-node outcome (step funnel, failure hot spots) |
| `interrupt.requested`, `interrupt.resolved` | human-in-the-loop wait and its end (HITL latency) |

Chosen from `schemas/v2/event-codemap.json`, whose run/node/interrupt names are
identical in both eras except `run.dead_lettered`. There is no `run.created`
event: run creation is the runs row, and `run.started` is the first event.
Everything else (`output.chunk`, `reasoning.delta`, `node.started`,
`node.dispatched`, `node.retried`, cost ticks, host messages) stays in the
event log only. A new member is an edit to this table and the set together.
Witness: case 9.

#### D3b — copies are not business events (review M1)

`:fork` copies the source's prefix with `getEventLog().append(...)` under a
fresh `eventId`, so the dedupe key could not catch the copy and every fork
wrote a second row per copied event. Two rules, both in the adapters:

- **The prefix copy is marked.** `Storage.appendEvent(input, { analytics:
  'skip' })` (`AppendEventOptions`, forwarded by the event-era adapter and the
  `EventLog`) writes the event and no outbox row. `routes/runs.ts`'s copy loop
  is the one caller.
- **A `replay` fork writes no rows at all.** It deterministically re-executes
  events the source already recorded, so its tail is not new activity either.
  The rule reads `runs.fork_mode` in the same statement that reads the tenant
  (`WHERE fork_mode IS NULL OR fork_mode <> 'replay'`), so it also holds for a
  fork re-dispatched by the orphan sweeper. A `branch` fork's tail (new inputs
  or overlay) does write rows: that is new activity.

Witnesses: case 10 (storage, both adapters) and
`adr1186-analytics-outbox-fork.test.ts` (route level: a branch fork's rows all
have `sequence >= fromSeq` and the table grows by exactly the fork's new
lifecycle events; a replay fork adds none). Sabotage-checked: removing the
`skip` flag and the `fork_mode` predicate reds both route cases.

**KV streams.** A `DurableCollection.put` is one or more autocommit `kvSet`
calls, and the Storage interface exposes no transaction handle across them,
so "the same transaction" does not exist for these three streams. They use
`Storage.appendAnalyticsOutbox(rows)`, at least once:

1. The stream writes its own record first, as today.
2. Then it calls `appendAnalyticsOutbox` with the row's deterministic dedupe
   key (`ON CONFLICT (dedupe_key) DO NOTHING`, one transaction per call).
3. A retry of either step is safe: the source write is already idempotent or
   CAS-guarded, and the outbox insert is a no-op on the second attempt.

Order matters: source first, so an outbox row never describes an event that
does not exist. **The gap, stated plainly:** a crash between step 1 and step 2
loses that event's analytics row. The source record still exists, so the loss
is recoverable by a reconciler that re-scans each stream's tenant index since
its last watermark and re-offers rows (dedupe makes that free). That
reconciler is ANA-2b, not this PR. Until it exists, KV-stream analytics is
"at least once on retry, at most once on crash", and the exporter must not
present those counts as exact.

The task note asked for `appendAnalyticsOutbox(rows, tx?)`. There is no
transaction type on `Storage` to pass, and inventing one for a single caller
would leak adapter internals into every feature. The same-transaction write
is therefore internal to the two adapters' append paths; the public method is
the at-least-once lane only.

### D4 — dedupe key per stream

| Stream | Key | Why it is stable |
|---|---|---|
| Run events | `run-events:<eventId>` | `events.event_id` is the primary key. |
| Behavioral | `behavioral:<tenantId>:<eventId>` | `eventId` (`evt:<uuid>`) is minted once at ingest and is the collection id. |
| CDP collect | `cdp-collect:<tenantId>:<eventId>` | `persistCollectedEvent` returns the existing row on a replay, so the same `eventId` comes back. |
| Email engagement | `email-engagement:<tenantId>:<id>` | `id` (`eng:<uuid>`) is minted once per open or click; re-opens are real events with new ids. |

### D5 — flag, expand only

`OPENWOP_ANALYTICS_OUTBOX=on` (exactly `on`; read at call time). Default off:
no row is written, so the migration is the only effect of deploying this.
Nothing reads the table until ANA-3.

### D6 — retention

- **Exported rows** are deleted `OPENWOP_ANALYTICS_OUTBOX_RETAIN_DAYS` (default
  7) after `exported_at`. The object store is the record; the outbox is a
  queue. Lands with ANA-3.
- **Un-exported rows** are bounded by a cap (`OPENWOP_ANALYTICS_OUTBOX_MAX_PENDING`,
  default 1,000,000). An analytics backlog must never stall a run.

> **CORRECTED 2026-11-28 (review M3) — the cap is implemented NOW, not with
> ANA-3.** The first cut deferred it on the grounds that the flag stays off
> until an exporter exists. Nothing enforced that, and rows outlive runs by
> design, so a flag flipped early would grow the table without bound.
> `AnalyticsOutboxBudget` (`storage/analyticsOutbox.ts`), one per storage
> instance:
>
> - holds a CACHED count of `exported_at IS NULL` rows (the partial index),
>   re-read at most once a minute (Postgres: on the pool, before the append's
>   transaction and lock; one read in flight at a time) and advanced by each
>   insert in between. The cap costs one indexed `COUNT(*)` a minute per
>   instance, never one per append. A failed count keeps the old value;
> - at the cap, skips the write (run-event rows and `appendAnalyticsOutbox`,
>   which then returns `inserted: 0`), counts it in
>   `analyticsOutboxDropStats().full`, and logs `analytics_outbox_full` at most
>   once a minute. The event or the source record still commits;
> - at 80 % logs `analytics_outbox_backlog` at most once a minute.
>
> The check is per call, so one call can overshoot by its own rows (≤ 1000),
> and each instance counts its own inserts between refreshes, so N instances
> can overshoot by up to N minutes of writes. That is a bound, not an exact
> limit, which is all the cap needs to be. Surfacing the backlog in the
> readiness detail is still ANA-3. Witness: case 11.

### D7 — tenant teardown, the fold, erasure and isolation

- **Teardown (verified).** `deleteAllTenantData` deletes from every table with
  a `tenant_id` column, found by introspection (`tenantScopedTablesPg` /
  `tenantScopedTables`, ADR 0284). `analytics_event_outbox` is not in
  `TENANT_BULK_EXEMPT_TABLES` (`audit_log`, `host_ext_kv`), so teardown reaches
  it with no new code. Witness: case 8 of
  `adr1186-analytics-event-outbox.test.ts`, on SQLite and live Postgres.
- **The anon→user fold** rewrites `tenant_id` on the same introspected set, so
  un-exported rows follow the fold. Rows already exported keep the anonymous
  tenant in the object store; ANA-3's export must either wait out the fold
  window for `anon:` tenants or re-key in the export.
- **Run deletion** (`deleteRun`, `pruneTerminalRuns`) does not cascade to the
  outbox. Run-event rows carry no payload and no person, and D6 bounds them.
- **Subject erasure (ANA-7, obligation).** The table is classified `TORN_DOWN`
  in `sql-table-erasure-classification.test.ts`: true only while run events
  are the sole writer. Before any visitor- or contact-keyed stream writes, a
  `SubjectEraser` deleting by `(tenant_id, subject_ref)` MUST land and move
  the table to `ERASED`, and the export must carry an erasure manifest the
  object store honours.

  > **UPDATED 2026-12-26 (ANA-7a): the outbox half is built.**
  > `eraseAnalyticsOutboxSubject` (in `host/analytics/analyticsExporter.ts`, beside
  > the purge hook) deletes the tenant's rows whose `subject_ref` is one of the
  > subject key's PREFIXED forms (`subjectKeyForms`, filtered to `<kind>:<id>`),
  > exported or not, on an exact match: `user:u1` never matches `user:u10`, and a
  > bare id never matches anything. Its export mirror `exportAnalyticsOutboxSubject`
  > reads the same rows first. Storage: `listAnalyticsOutboxForSubject` and
  > `deleteAnalyticsOutboxForSubject` on both adapters, served by
  > `idx_analytics_outbox_tenant` with the subject as a residual filter (an erasure,
  > not a hot path; no migration). The table is now ERASED in
  > `sql-table-erasure-classification.test.ts`. Still open (ANA-7b): the Parquet
  > files already exported keep the subject's rows until the D8 rewrite lands, and
  > the erasure manifest the export would honour. Today every writer uses
  > `run:<id>` subjects, so no person row has been written yet.
  >
  > **UPDATED 2026-12-26 (ANA-7b): the files half is built** (ADR 1192 D8 note):
  > `eraseAnalyticsFilesSubject` rewrites each of the tenant's part files without
  > the subject's rows, under the export lease, and `exportAnalyticsFilesSubject`
  > mirrors it. The erasure manifest moves to ANA-2b: the reconciler is the only
  > thing that could re-offer an erased row, so it must skip erased subjects.
- **Tenant isolation (ANA-8, obligation).** Every read the exporter makes is
  per tenant, and the exported files are partitioned by tenant so one
  tenant's files can be deleted or handed over whole.

## Alternatives weighed

- **Read the four stores directly from the exporter.** Rejected: four
  parsers and PII rules, and no cheap "since" read on KV.
- **Write the outbox from the KV streams inside a KV transaction.** There is
  none; adding one means a Storage transaction API for three callers.
- **Change data capture (logical replication) on Postgres.** Captures only
  SQL; three of the four streams are opaque KV JSON, and SQLite installs have
  nothing equivalent.
- **Reuse `dispatch_outbox`.** Rejected by the architecture review: a
  different lifecycle and reader, and the name collision alone would mislead.

## Phases

| Phase | Scope | State |
|---|---|---|
| ANA-1 | The schema (D1) | implemented: `storage/analyticsOutbox.ts` |
| ANA-2 | Table + run events in the same transaction, behind the flag | implemented: PG mig 55, SQLite mig 57, both adapters, `adr1186-analytics-event-outbox.test.ts` |
| ANA-2 review | Lifecycle allowlist (D3a), fork copies and replay forks skipped (D3b), outbox savepoint (D3), pending cap (D6) | implemented: `adr1186-analytics-event-outbox.test.ts` cases 9–13, `adr1186-analytics-outbox-fork.test.ts` |
| ANA-2a | Behavioral, CDP collect, email engagement write through `appendAnalyticsOutbox` (D3, D4) | planned |
| ANA-2b | Reconciler that re-offers KV-stream rows since a watermark (closes the D3 gap); it must not re-offer a subject erased since the watermark (the ADR 1192 D8 erasure manifest) | planned |
| ANA-3 | Exporter to Parquet in object storage; retention and cap (D6) | planned |
| ANA-4 | Embedded engine over the Parquet files | planned |
| ANA-7 | Subject eraser on the outbox and the exported files | **ANA-7a implemented 2026-12-26** (the outbox: `eraseAnalyticsOutboxSubject` + `exportAnalyticsOutboxSubject`, `analytics_event_outbox` moved TORN_DOWN → ERASED); **ANA-7b implemented 2026-12-26** (the exported Parquet files: `eraseAnalyticsFilesSubject` + `exportAnalyticsFilesSubject`, ADR 1192 D8). ANA-2b must skip erased subjects |
| ANA-8 | Tenant-partitioned export and per-tenant reads | planned, with ANA-3 |

> **UPDATED 2026-11-29 (ADR 1192):** ANA-3 and ANA-4 are implemented by ADR 1192
> (exporter to Parquet, embedded DuckDB engine, the `warehouse/event-counts`
> route, the Data Health check), with ANA-8's partition layout and per-tenant
> reads as groundwork. The D6 retention of EXPORTED rows lands there too.
> ANA-7 is still planned; ADR 1192 D8 records how erasure will rewrite the
> exported partitions.

### Postgres witness (review L1)

The Postgres leg of `adr1186-analytics-event-outbox.test.ts` runs only with
`OPENWOP_PG_TEST_DSN`, so the gate does not run it. A pg-mem leg is not
possible: the run-event path takes `pg_advisory_xact_lock` on every append,
which pg-mem does not implement, so it could only cover
`appendAnalyticsOutbox`, the half that needs it least. The live leg was run by
hand instead:

| Date | Commit | Database | Result |
|---|---|---|---|
| 2026-11-28 | the review-fix commit on `feat/data-w3-analytics-outbox` | fresh `openwop_ana2` on local Postgres 15.20 (`owp-pg`, port 54315); the harness creates and drops its own database beside it | 14/14 Postgres cases (0–13) and 14/14 SQLite cases green, plus the 3 route-level fork cases |

## Open questions

- [x] Fold window for `anon:` tenants vs. export latency (D7). **ADR 1192
      D2:** `anon:` rows wait `OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS`
      (default 24) before export.
- [x] Whether the exporter claims rows with a lease column or with
      `SELECT … FOR UPDATE SKIP LOCKED` on Postgres (SQLite has one writer).
      **Resolved by ADR 1192 D2:** neither. One cross-instance lease
      (`host_ext_kv` CAS, the ADR 1164 shape) and rows read, not claimed;
      at-least-once with dedupe on read covers any overlap.
- [ ] Default retention and cap values, once a real export rate is measured.
