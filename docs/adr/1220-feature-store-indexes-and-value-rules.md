# ADR 1220 — Feature store: declared indexes, the value cap, row expiry, and the query budget

Status: Accepted. P1 (the D2 counters and `value-cap` check) and P10 (the D5 agreement gauge and check) implemented 2026-12-25; P3 (the D4 writer) implemented 2026-12-20, without its index; P4a (the `kv-expiry-stamp` conversion) 2026-12-23; P4b (the restamp job) 2026-12-24; P5 (the D6 SQLite half) 2026-12-24; P7a (declared indexes: declaration, DDL, reconciler) 2026-12-25; P8a–P8c (the indexed reads) 2026-12-27/28; P9 (projected reads; CMS history, kanban board and canvas lists off the markers) 2026-12-29. See the P3, P4, P5, P7, P8 and P9 records below
Date: 2026-12-03
Plan tasks: DOC-6, DOC-10, DOC-11, RET-3 (the writer), CON-4

Five leftovers on `host_ext_kv` that earlier records built in part or named and
did not decide. Host-only: no wire change, no RFC. Data A+ plan WS11, WS9, WS6.

**Numbering.** Task ids here are the **plan's**. ADR 1180 uses its own `DOC-n`
labels, which mostly differ (its 2026-11-30 correction table). Plan DOC-6 is
"ADR 1180 D7" in that table; plan DOC-10 is the value cap, not ADR 1180's JSONB
copy.

## Context

### What exists (read from code, 2026-12-03)

| Fact | Where |
|---|---|
| Columns `ns`, `tenant_id`, `version`, `expires_at`; indexes `(ns, tenant_id)` and partial `(expires_at)` | `storage/postgres/schema.ts:1150-1164`, `storage/sqlite/schema.ts:1219-1220` |
| `v_json JSONB` on Postgres only, written beside `v`, no index, read by nothing | `storage/postgres/schema.ts:1209`; ADR 1180 D5 |
| `KvWriteMeta.expiresAt` exists and both adapters bind it. Nothing passes it: `writeMeta` returns `ns` and `tenantId` only | `storage/storage.ts:273-285`; `storage/postgres/index.ts:4706-4713`; `storage/sqlite/index.ts:279-285`; `host/hostExtPersistence.ts:691-694` |
| The upsert keeps a stored `expires_at` when the write passes none, so a write cannot clear it | `storage/sqlite/index.ts:284`; ADR 1180 open question 2 |
| No read filters on `ns` yet (`grep "WHERE ns ="` in the Postgres adapter: 0 hits). Reads are key-prefix `LIKE` | `storage/postgres/index.ts:4451`, `:4616-4621` |
| The value scan is `v LIKE '%needle%'`, 2 call sites of `listContainingText` | `storage/postgres/index.ts:4638` |
| Value cap: 256 KiB of serialized UTF-8, checked in `put`, `putIfAbsent`, `compareAndSwap` before any write. `enforce` under the test runner, `warn` everywhere else, 20 exempt namespaces, shrink-only | `host/hostExtPersistence.ts:51-146`; `test/adr1180-value-cap.test.ts`; 413 at `middleware/errorEnvelope.ts:173` |
| A declaration has no `indexes` field | `host/dataCatalog.ts:59-87` |
| A tenant-indexed write is two statements: the `hostextidx:` marker, then the row | `host/hostExtPersistence.ts:939-956`, `:983-991`, `:1360-1400` |
| `listForTenantIndexed` re-checks the row's tenant (603 call sites). `listForTenantProjected` returns the marker's projection with no row check (7 call sites) | `:1148-1163`, `:1173-1188` |
| Retention classes in the committed catalog: 609 namespaces, 524 permanent, 63 operational, 21 scratch, 1 event | `docs/data-catalog.json` |
| The opt-in real-Postgres lane: one file at a time, own scratch database, a skip fails | `scripts/pg-live-lane.sh`; ADR 1200 SEC-6 |

### What earlier records left open

- **DOC-6:** ADR 1180 reserves "D7" for it; ADR 1182 D6 says "`indexes` is a
  later phase".
- **DOC-10:** built, cited as "ADR 1180 DOC-10" in code, decided in no ADR.
- **DOC-11:** ADR 1203 D4 says "assert the EXPLAIN shape, not wall time" for
  typed tables. Nothing covers the generic table.
- **RET-3:** ADR 1177 P2 offers "index `updated_at`, or an `expires_at` column
  filled from the class". ADR 1180 D1 built the column. No writer.
- **CON-4:** ADR 1173 P3 "not yet". ADR 1180 D3 plans to retire the markers.

### Boundaries audit

| Concept | Single owner | This ADR |
|---|---|---|
| The write seam and its checks | `DurableCollection` in `host/hostExtPersistence.ts` | adds one stamp there; no second seam |
| What a collection declares | `declareCollection` / `defineCollection` (ADR 1182) | one new optional field, `indexes` |
| Retention class and window | the declaration's `retention` | read, not copied |
| Schema changes | the numbered migrations, in lockstep | one migration pair for one index |
| Background conversions | the ADR 1164 runner | two jobs |
| Tenant index | `hostextidx:` markers today, `(ns, tenant_id)` per ADR 1180 D3 | no third mechanism |
| Real-Postgres tests | `ci:pg-live` (ADR 1200) | new files in the same glob |
| Typed tables and their queries | ADR 1203 | untouched; D3 says when to go there |
| The sweep that deletes expired rows | ADR 1221 | this ADR only writes the column |

## Decision

### D1 — Plan numbering, stated once

As above. New text in ADR 1180 should keep saying "plan DOC-n". The amendment
below points its reserved D7 here.

### D2 — DOC-10: the cap is 256 KiB; `warn` stays the default on existing installs

- **The rule.** No value written through a collection may exceed
  `OPENWOP_HOSTEXT_VALUE_CAP_BYTES` (default 262,144). It equals
  `OPENWOP_KV_JSON_COPY_MAX_BYTES`'s default on purpose: a row under the cap
  always gets a JSONB copy, which D3 reads.
- **Modes, as built:** `enforce`, `warn`, `off`, by
  `OPENWOP_HOSTEXT_VALUE_CAP_MODE`. Reads are never capped.
- **Existing installs stay on `warn`.** They hold over-cap rows already, and a
  refused write is a user-facing 413.
- **New durable installs get `enforce`** (`installPredates(storage, <release>)`
  false, resolved once at boot like ADR 1172 D1; never on `memory://`). This
  default ships only after the evidence in P2: 14 days with zero non-exempt
  `hostext_value_over_cap` lines on the reference install.
- **The exempt list is shrink-only and every entry has an exit.** Bytes
  (`media:bytes`, `media:asset`, `brand:asset-slot`, `brand:font`, `cad:mesh`,
  `campaign-ops:intake-bytes`, the `roster` avatar) leave by storing bytes
  through `mediaStorage.put` (ADR 1219 D3, D6). Large documents (`cms:*`,
  `documents:version`, `kb:document`, `canvas*`, `collab:*`, `runartifact`,
  `entity:record`, `agent:eval-suite`, `crm:lead-profile`) leave by a blob
  reference, a split row, or a typed table. No entry is added.
- **Not covered, stated:** `compareAndSwapRaw`, raw `kvSet` callers, and the
  tenant fold's rewrites skip the check.
- **Observed.** A per-process counter per namespace (over-cap writes, exempt or
  not), surfaced as the Data Health check `value-cap`: `clean` (ok), `over-cap`
  (info, top five namespaces), `refused` (attention under `enforce`), `off`.
  The deep pass already reports each group's `maxBytes` (`storage.ts:215-225`),
  which is the stored-rows view.

### D3 — DOC-6: declared indexes are partial expression indexes, built by a reconciler

**Declaration.** `CollectionDeclaration.indexes?: IndexDeclaration[]`:

```ts
{ name: string;              // [a-z][a-z0-9_]{0,23}, unique per namespace
  fields: string[];          // 1–3 equality fields, each a dotted path of identifiers, depth ≤ 3
  order?: string;            // optional last field: an ISO-8601 UTC string, for range and order
  projection?: string[] }    // optional: top-level fields returned instead of the row
```

Validated at import, like every declaration. It is part of the declaration's
identity and appears in `docs/data-catalog.json`. Refused at import: more than
3 indexes on a namespace; any index on a value-cap-exempt namespace; any index
on a namespace ADR 1180 forbids reading from `v_json`
(`KV_JSON_COPY_NEVER_READ_PREFIXES`); a tenant-keyed index on a collection with
no `tenantOf`.

**DDL.** One partial index per declaration, named `hek_i_<8 hex of sha256(ns +
name + shape)>`:

| Backend | Statement |
|---|---|
| Postgres | `CREATE INDEX CONCURRENTLY IF NOT EXISTS … ON host_ext_kv (tenant_id, (v_json #>> '{f}'), …, k text_pattern_ops) WHERE ns = '<ns>'` |
| SQLite | `CREATE INDEX IF NOT EXISTS … ON host_ext_kv (tenant_id, CASE WHEN json_valid(v) THEN json_extract(v, '$.f') END, …, k) WHERE ns = '<ns>'` |

- **SQLite keeps TEXT `v` and gets no `v_json`** (ADR 1180 D5). `json_extract`
  on `v` is the index expression.
- **Partial, by namespace.** A full index would carry an entry for every row of
  every namespace. A partial one costs only its own namespace's writes.
- **The namespace is a literal in both the DDL and the query.** A bound
  parameter cannot prove a partial index's predicate (always on SQLite; on
  Postgres under a generic plan). Names and paths come from the registry, are
  checked against a strict pattern at import, and are quoted.
- **`k` ends the index**, so keyset paging needs no sort (ADR 1203 review L8).
- A host-global collection omits `tenant_id`.

**Reconciler** (`host/hostExtIndexes.ts`), after `listen`, one index at a time,
under the conversions pause switch. It reads the existing `hek_i_%` indexes,
builds the missing ones, drops an `INVALID` leftover and rebuilds it, and
records each as `ready`. Not in a boot migration: a build on a large table must
not block a boot (ADR 0789). An index no declaration names is reported, and
dropped one release after it was first seen undeclared, so a rollback keeps it.
`OPENWOP_HOSTEXT_INDEXES=auto|build-only|off` (default `auto`). pg-mem has no
`CONCURRENTLY`; the reconciler reports `unsupported` there.

**Query.** `collection.listByIndex(name, { tenantId, equals, range?, after?,
limit })`, closed-world: equality on the declared fields, at most one range on
`order`, `limit` required and at most 500, an opaque keyset cursor. It records
the row version for compare-and-swap, as `list()` does.

**It is correct before the index exists.** `listByIndex` uses the indexed SQL
only when all of these hold; otherwise it runs today's path
(`listForTenantIndexed` plus an in-memory filter) and returns the same rows:

1. the reconciler recorded the index `ready`;
2. `kv-namespace-stamp` is done (ADR 1180 D2);
3. on Postgres, `kv-json-copy` is done **and** ADR 1180's verification sweep
   has run.

**Rows with no JSONB copy.** A Postgres row can have `v_json IS NULL` for good
(refused escapes, over the copy cap). The indexed read is two legs: the
expression index, plus `WHERE ns = '<ns>' AND tenant_id = $1 AND v_json IS
NULL`, filtered in Node from `v`. One shared partial index serves the second
leg: `(ns, tenant_id) WHERE v_json IS NULL AND ns IS NOT NULL`. Under D2's
`enforce` the second leg is near empty; the Data Health check shows its size.

**Projections replace projected markers.** `projection` returns
`jsonb_build_object` / `json_object` of the named fields from the same
statement. The 7 `listForTenantProjected` callers move to it first, because
that read trusts the marker (Context).

**When to use a typed table instead.** Numeric ordering, a second range, more
than 3 indexes, an aggregate, or a foreign key: ADR 1203.

### D4 — RET-3: `expires_at` is written at the write seam, from the row or the class

- **Writer.** `writeMeta` adds `expiresAt`:
  1. the namespace registered `expiresOf(row)` → that instant (media, ADR 1219
     D4);
  2. else its declared class is not `permanent` → `now + window`;
  3. else nothing.
  The class lookup is one map read per write. Marker rows carry no expiry.
- **Meaning.** Class expiry is **last write plus window**, the age test ADR 1177
  already reports. Every write refreshes it.
- **Clearing.** `KvWriteMeta.expiresAt` becomes `string | null | undefined`:
  absent keeps the stored value (unchanged), `null` clears it. Both adapters'
  upserts take one flag for it. This closes ADR 1180's open question 2 for
  `expires_at` only.
- **Existing rows.** Conversion `kv-expiry-stamp` (ADR 1164 runner): for each
  class namespace, rows with `expires_at IS NULL` get `updated_at + window`,
  computed in Node, written in batches like `kvStampBatch`. A stamp is not a
  write: `v`, `version` and `updated_at` are untouched. `expiresOf` namespaces
  read the value; rows over the page byte cap are read one at a time (the KVJ-1
  lesson). It stamps. It deletes nothing.
- **A changed window.** A restamp job per `(namespace, window)` rewrites
  `expires_at`; a namespace reclassified `permanent` is cleared by the same
  job. Until it finishes, ADR 1221's sweep re-checks the current class and
  `updated_at` at delete time, so a stale stamp can never delete early.
- **Index.** New, in the next migration pair: `host_ext_kv_ns_expires (ns,
  expires_at) WHERE expires_at IS NOT NULL`. The sweep reads per namespace; with
  only the global `(expires_at)` index, the rows of every unconfirmed namespace
  (the normal state of an existing install, ADR 1221 D2) sit at the head of
  every scan. The old index stays until `idx_scan = 0` is measured, then goes in
  a contract step. The migration uses `lock_timeout = '5s'` and documents the
  `CONCURRENTLY` pre-build, as mig 54 did.
- **Both backends** store ISO-8601 UTC text and compare it as text.
- **Typed tables** have no `expires_at`. Out of scope.

### D5 — CON-4: not a transaction; closed by reading the row's own columns

`Storage` has single-key compare-and-swap only (ADR 1173, 2026-11-28
correction). A two-key atomic write would be a new method on both adapters and
pg-mem, for an index ADR 1180 D3 retires. Decision:

- **No marker-and-row transaction is built.**
- **The property CON-4 wants is delivered by ADR 1180 D3:** once tenant reads
  use `WHERE ns = … AND tenant_id = …`, the index entry is the row's own column,
  written by the same statement. There is nothing to tear.
- **Until then**, the order stays marker-then-row, which can only leave a stale
  marker, and `listForTenantIndexed` drops a stale or foreign one on read
  (`:1159-1160`).
- **The one read that trusts a marker moves first:** `listForTenantProjected`
  → D3's `projection`.
- **The agreement gauge ADR 1180 D3 requires is built here**, on the
  `registerIntegrityGauge` seam (daily, aggregates only): per indexed
  collection, tenants where the marker count and the `(ns, tenant_id)` row count
  differ. Data Health check `tenant-index-agreement`. Thirty consecutive days at
  zero is the Wave 4 removal gate's evidence.

### D6 — DOC-11: a budget per read shape; buffers and plan, not wall time

- **What is budgeted.** The adapter has a closed set of `host_ext_kv` read
  shapes: get by key, prefix list, prefix page, count, count older than, by
  `(ns, tenant_id)`, `listByIndex` (both legs), expired page (ADR 1221), and the
  value scan. The plan's "20 most-used list calls" is a list of call sites
  nobody has measured; every call site runs one of these shapes. The top-20
  mapping is added when `pg_stat_statements` is read on the reference install.
- **Assertion.** `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`: no `Seq Scan` on
  `host_ext_kv`, the named index is used, and shared buffers touched are under
  a per-shape budget. Wall time is printed, not asserted: it measures the
  machine.
- **Known over budget, pinned.** The value scan (`v LIKE`) and any prefix list
  of a whole large namespace are on a shrink-only allowlist with their caller
  counts. The test fails if a new shape joins it.
- **Where it runs.**

| Lane | What | Rows |
|---|---|---|
| `npm run ci` (every gate) | SQLite `EXPLAIN QUERY PLAN` per shape: `SEARCH … USING INDEX <name>`, never `SCAN host_ext_kv`. Plus a static pin of each shape's SQL to its index | 20,000 |
| `npm run ci:pg-live` (opt-in, ADR 1200) | the Postgres assertion above | 100,000 by default |
| the same file with `OPENWOP_KV_BUDGET_ROWS=1000000` | the A+ evidence run | 1,000,000 |

  The fixture is built in the scratch database with `generate_series`, so Node
  never holds it. A 1M-row run is a heavy step: through `heavy.sh`, never in the
  normal gate on an 8 GB machine. The file never skips (a skip fails the lane);
  the row count is a parameter.
- **Red on a dropped index:** the test drops each index in turn inside the
  scratch database and requires the shape to go red.

### D7 — What Data Health and doctor show

Three checks on the existing page: `value-cap` (D2), `store-indexes` (declared,
ready, building, invalid, unsupported; size of the no-copy leg),
`tenant-index-agreement` (D5). `kv-expiry-stamp` appears in the conversions
list like every job. `scripts/doctor.mjs` prints the same codes. Strings in en,
es, fr, pt-BR.

## Alternatives weighed

- **Indexes in the numbered migrations** (ADR 1203 D2's rule for typed tables).
  Rejected for the generic table: an operator's own collections would need
  migrations in a ladder they do not own, and a blocking build at boot is the
  ADR 0789 failure.
- **Full `(ns, tenant_id, expr)` indexes with the namespace as a parameter.**
  Rejected: every declared index would hold an entry for every row in the
  table.
- **A generated column per indexed field.** Rejected: an `ALTER TABLE` on the
  one shared table per field, and SQLite cannot add a stored generated column.
- **An expression index on `v::jsonb`.** Rejected: `v` may hold non-JSON text
  (raw `kvSet` callers), and the cast throws during the build.
- **Compute retention from `updated_at` with an `(ns, updated_at)` index, no
  writer.** Simpler, and a window change needs no restamp. Rejected: media and
  other rows carry their own expiry, which `updated_at` cannot express, and the
  column and its writer contract already exist.
- **Wall-time budgets on a 1M fixture in the normal gate** (the plan). Rejected:
  it measures contention, and the fixture does not fit the gate machine.
- **A two-key transactional write for CON-4.** Rejected in D5.

## Phased plan

| Phase | What | Test, and the sabotage that reddens it | Rollback |
|---|---|---|---|
| P1 | D2 observe: counters and the `value-cap` check | unit test: an over-cap write counts once, no content logged. Sabotage: count before the size test | revert |
| P2 | D2 new-install `enforce`. **Blocked on 14 days of production evidence** | provenance table test (new, old, `pre:`, `memory://`), ADR 1172's shape. Sabotage: ignore `installPredates` | `OPENWOP_HOSTEXT_VALUE_CAP_MODE=warn` |
| P3 | D4 writer: tri-state `expiresAt`, `expiresOf` registry, class stamp, migration pair for the index | shared spec on SQLite, pg-mem, `-postgres-live`: stamped on put and CAS, refreshed, cleared by `null`, kept when absent, carried by the fold. Sabotage: stamp markers too; or drop the clear flag | revert the writer; the column is ignored by every reader |
| P4 | D4 `kv-expiry-stamp` and the restamp job | version and `updated_at` unchanged; a concurrent write's stamp wins; resume. Sabotage: bump `version` | pause conversions; stamps are inert without ADR 1221 |
| P5 | D6 gate half: SQLite plan assertions and the SQL-to-index pin | drop an index in the test database → red | revert |
| P6 | D6 live half, 100k default and the 1M switch. **The 1M run needs the heavy slot** | as D6 | n/a |
| P7 | D3 declaration, validation, reconciler, `store-indexes` check; no caller yet | shared spec: build, rebuild an invalid index, undeclared kept one release. Sabotage: bind the namespace as a parameter → the plan assertion goes red | `OPENWOP_HOSTEXT_INDEXES=off` |
| P8 | D3 `listByIndex` with the fallback; first consumer | same rows on the index path (SQLite, `-postgres-live`) and the fallback (pg-mem); a no-copy row is returned. Sabotage: drop the second leg | the fallback is the old path |
| P9 | D3 `projection`; move the 7 projected-marker readers | a foreign marker's projection is not returned. Sabotage: read the marker again | per caller revert |
| P10 | D5 agreement gauge and check | seed a missing marker and a stale one; both counted | `OPENWOP_INTEGRITY_GAUGES=false` (`host/integrityGauges.ts:65`) |

P8 on Postgres is **blocked on** `kv-json-copy` and the verification sweep
finishing on the install. The fallback runs meanwhile.

> **CORRECTION 2026-12-27 (P8 split into P8a and P8b).** The P8 row assumed both
> backends could ship together. Postgres cannot: its indexed read reads `v_json`,
> which `test/adr1180-kv-json-copy-read-guard.test.ts` refuses anywhere in `src`
> until ADR 1180's verification sweep exists, and that sweep is not built. So:
> - **P8a** builds `DurableCollection.listByIndex` with the fallback, the SQLite
>   indexed read, and the first consumer. Postgres has no `kvListByIndex` and
>   always takes the fallback, which returns the same rows.
> - **P8b** builds the verification sweep, opens the read guard for the indexed
>   read only, adds the Postgres SQL and the shared `v_json IS NULL` second-leg
>   index, and runs the live plan check. It also brings `kvListByIndex` into the
>   ADR 1185 scope map, which lists Postgres adapter methods only.

### P9 record (2026-12-29): projections, and every reader off the markers

P9 shipped as three commits in one PR, each revertible alone: **P9a** builds the
projection and moves the CMS page-history reader; **P9b** moves the kanban board
reader (`by_board` on `boardId`); **P9c** moves the three canvas readers.

- **Decision for P9c, taken without the user under the standing rule.** The
  canvas lists read a whole tenant, and D3 takes 1 to 3 equality fields. The
  index is `by_tenant` on the row's own `tenantId` field, not a new
  zero-field index shape: it needs no change to D3's rule, and its equality is
  the tenant column the read already filters on.
- **The canvas owner is now the row's own.** `listCanvasesForCaller` and
  `listCanvasIdsOwnedBy` decide visibility from `ownerSubject` and `orgId`. They
  read them off the row, so a marker can no longer make a private project's canvas
  look tenant-shared, or claim it for another subject. The old "a marker without
  the key is unknown, read the row" branch is gone: a row's absent owner is its own.
- **No production caller of `listForTenantProjected` remains.** It is kept for the
  marker retirement (Wave 4) and the tests that show what it returned.
- **Fallback cost.** Until the reconciler has built and recorded an index (after
  listen, then hourly), these lists read the tenant slice whole and project in
  Node: heavier than the markers were, for that window only.

- **Correction to D3's "top-level fields".** The readers project nested values
  (`snapshot.title`) and need some only to test them (`promotionBaseline`), so
  `projection` takes dotted identifier paths of depth ≤ 3, like `fields`: at most
  24, no duplicates, and it must include every equality field and `order`, which
  the read re-checks on the projection. Import refuses anything else.
- **Correction to D3's "any index on a value-cap-exempt namespace" refusal.** D3
  also said the projected-marker readers move first, and two of them read
  value-cap-exempt namespaces (`cms:pageversion`, `canvas`): the rule and the plan
  could not both hold. D3 gives no reason for the refusal. The cost it guards is
  real, though: a row over the cap has no JSONB copy on Postgres. So an exempt
  namespace may declare **only projected** indexes, and the no-copy leg of a
  projected read builds the projection from `v::jsonb` in the statement as well.
  A row over the cap is never returned whole.
  - **Corrected after review (#8157).** The first version projected the no-copy
    leg in Node, which returned and parsed every over-cap row (a large canvas's
    whole state) on each list: a memory risk on a live path with no size limit.
    The review blocked it.
  - **What is still read whole.** A row is returned whole only when the copy
    writer's own rule refuses it for good: a `\u0000` or surrogate escape, or a
    value that is not an object.
  - **A cast that still fails.** If the cast fails anyway (a value that starts like
    an object and does not parse), the statement fails alone, outside any
    transaction, and that page is read the old way (`withKvJsonCopy`'s pattern).
- **The read.** `DurableCollection.listByIndexProjected(name, opts)` pages like
  `listByIndex`. SQLite builds `json_object('<path>', v -> '$.<path>', …)` in the
  indexed statement (`->` keeps each value's JSON type). The Postgres indexed leg
  builds `jsonb_build_object('<path>', v_json #> '{…}', …)::text`, and the no-copy
  leg projects `v` in Node with the same rule (`hostExtFlatProjection`). Not ready:
  `listByIndex` reads whole rows and Node projects them. Both statements live in
  `storage/hostExtIndexDdl.ts`, the only writer of the copy expression. A null and
  an absent field both read as absent, on every path.
- **No marker is read.** A row comes back only when its own `tenant_id` column and
  indexed fields match, and the collection's `tenantOf` names the asked tenant on
  the projection. No version is recorded, so a projection never feeds a CAS.
- **First reader.** `cms:pageversion` declares `by_page` (`orgId`, `pageId`), and
  `pageVersionMetas` reads it once the tenant index is verified (the full scan
  before that, as now). `listVersionSummaries` therefore no longer lists a marker
  whose row write never landed, or one a fold left over another tenant's row:
  the residue its comment used to record is gone. The read is also narrower: one
  page's versions, where it was every version of the tenant.
- **Tests (P9b, P9c).** `kanban.test.ts`: a marker with no row, carrying a valid
  projection for the board, is not listed. `canvas-access-one-predicate.test.ts`:
  a marker that calls a private project's canvas tenant-shared does not show it to
  a non-member; a marker with no row is not listed; a marker that names another
  owner does not move the canvas to them. Sabotage: read `listForTenantProjected`
  again in `listCanvasesForCaller` (the non-member sees the private canvas).
- **Tests (P9a).** In `adr1112-versions-realign.test.ts`: a marker with no row and a
  marker over another tenant's version, each carrying the whole summary, are not
  listed, through the tenant slice and through the built index. In
  `adr1180-kv-columns.test.ts`: the same projections before and after the index is
  ready, nested paths, a null dropped, never a planted marker's projection; and the
  four import refusals. The shared contract case adds the projected read on SQLite
  and real Postgres, including a row with no JSONB copy. Sabotage: read
  `listForTenantProjected` again in `pageVersionMetas` (the history case goes red).

### P8c record (2026-12-28): the shared no-copy index and the live plan check

- **Index.** `host_ext_kv_nocopy` on `host_ext_kv (ns, tenant_id, k text_pattern_ops)
  WHERE v_json IS NULL AND ns IS NOT NULL`, one for every namespace. Its name is
  outside `hek_i_`, so the reconciler never reads it as an undeclared index and
  never drops it; it has its own drop DDL.
- **Built by the reconciler.** `Storage.ensureHostExtNoCopyIndex` (Postgres only)
  checks `pg_index.indisvalid` and compares `pg_get_indexdef` with the current
  definition, drops an invalid or out-of-date index, builds it `CONCURRENTLY`, and
  checks again. (Corrected 2026-12-28: the first version checked validity only, so
  a changed definition was never rebuilt; the review witness found it.) The reconciler calls it after its declared-index pass when at
  least one declared index is ready, and records the result as
  `HostExtIndexState.noCopyIndex`; a failure is recorded, not thrown. Scope map:
  host scope, actor `hostext-index-reconciler`, replay-uncovered.
- **Plan check (real Postgres).** `storage-contract-postgres-live` seeds 40 rows,
  a quarter without a copy, builds both indexes, runs `ANALYZE`, sets
  `enable_seqscan = off`, and asserts the first leg's plan names the declared
  `hek_i_` index and the second leg's plan names `host_ext_kv_nocopy`.
- **Still open.** The `order` range compares under the column's collation (see
  P8b); non-ISO values are dropped by the Node re-check, so a Postgres page can
  return fewer rows than SQLite for them. A page is never wrong, only short.

### P8b record (2026-12-27): the Postgres indexed read

- **Sweep first.** ADR 1180's verification sweep shipped as the `kv-json-verify`
  conversion (#7943).
- **Gate.** On a backend that keeps a JSONB copy, `listByIndex` now also waits
  for `kv-json-copy` and `kv-json-verify` to be done (condition 3).
- **Two legs** (`postgresHostExtIndexRead`, built beside the DDL so the copy
  expression has one template, the one the ADR 1180 read guard admits):
  - the declared index over `v_json`, keyset-paged by `~<~`;
  - the rows with no copy (`v_json IS NULL`), up to the first leg's last key when
    that page is full, filtered from `v` with `hostExtIndexRowMatches` (the same
    predicate the collection re-checks with).
  They are merged in byte order of the key, the order both legs use.
- **Scope map.** `kvListByIndex` is classified tenant-arg on `host_ext_kv`, and
  listed as replay-uncovered: no replayed route has a built index.
- **Not yet (P8c, since built: see the P8c record).** The shared second-leg index `(ns, tenant_id) WHERE v_json
  IS NULL AND ns IS NOT NULL`, built by the reconciler, and the live plan check
  that the first leg searches the declared index. Until then the second leg reads
  through `host_ext_kv_ns_tenant`, which is correct but scans the tenant's rows of
  that namespace that have no copy.
- **Range collation.** The range compares `v_json #>> '{order}'` under the column's
  collation. Well-formed ISO-8601 UTC strings order the same in any collation; the
  collection's Node re-check drops anything else.
- **Tests.** The shared contract case runs on SQLite and real Postgres with a row
  jsonb refuses (no copy), which the second leg must return in key order; pg-mem
  skips it (no `CONCURRENTLY`). In `adr1180-kv-columns`, the indexed read is held
  until both copy conversions are done.

### P8a record (2026-12-27): `listByIndex`, the SQLite read, the first consumer

- **API.** `DurableCollection.listByIndex(name, {tenantId, equals, range?, after?,
  limit})` returns `{items, next?}` in key order. `limit` is 1 to 500; `after` is
  an opaque cursor that must come from the same collection. The query is checked
  against the declaration (`checkHostExtIndexQuery`): one string per field, a
  range only on the declared `order` field, a tenant unless the collection is
  host-global.
- **Gate.** The indexed read runs only when the backend has `kvListByIndex`, the
  reconciler recorded the index `ready`, and `kv-namespace-stamp` is done. The
  reading is cached for 60 s. Otherwise the collection reads the tenant slice
  (`listForTenantIndexed`) and filters in Node with the same predicate: string
  equality and a string range; a non-string value never matches.
- **Both paths re-check** each row's tenant and fields in Node, and record each
  row's version for compare-and-swap. On the indexed path a page ends at the
  `limit`-th row the SQL returned, so a row dropped by the re-check never hides
  the rows after it.
- **SQLite.** `kvListByIndex` names the index (`INDEXED BY`, see the P7a finding)
  and uses the index's own expressions, character for character
  (`sqliteHostExtIndexRead`).
- **First consumer.** `forms:submission` declares `by_form` (`orgId`, `formId`);
  `listSubmissions` pages through it.
- **Registries.** `ports.ts` (kv port); the kv-columns plan pin `FROM_SITES`
  34 → 35; a shared contract case (SQLite runs it; Postgres and pg-mem assert the
  method is absent, as documented on `Storage`). Not in the ADR 1185 scope map:
  that map lists Postgres adapter methods, and Postgres has none until P8b.
- **Tests.** In `test/adr1180-kv-columns.test.ts`: the SQLite read pages through
  the declared index and returns exactly the rows a brute-force query finds, and
  refuses a query that does not fit; `listByIndex` returns the same pages before
  the index is ready (the fallback) and after (the indexed read), and refuses an
  undeclared index and a cursor from another collection.

### P1 record (2026-12-25): the D2 counters and the `value-cap` check

- **Counters.** `hostExtPersistence.ts` keeps one per-process count per
  namespace: over-cap writes (exempt or not), the subset `enforce` refused, the
  largest size and the last time. A write is counted only AFTER the size test,
  once. Sizes and counts only, never content. `hostExtValueCapSnapshot()` reads
  them; `__resetHostExtValueCapLog` also resets them.
- **Check.** `valueCapCheck` in `data-health/service.ts`, codes as D2 says:
  `clean` (ok), `over-cap` (info, top five namespaces, exempt ones marked),
  `refused` (attention, which only `enforce` produces), `off`. The page renders all four in en,
  es, fr and pt-BR.
- **Alert.** `refused` is attention, so it has a signal: `data.values.too-large`
  (instance-scoped ticket, like `data.schemas.invalid`), evaluated by the
  instance pass (`INSTANCE_CHECK_IDS` gains `value-cap`), with its runbook
  section in `docs/runbooks/data-alerts.md`.
- **Tests.** A case in `adr1180-value-cap.test.ts` (no new file: the test-file
  cap) and one in `dataHealthPage.test.tsx`. Sabotage: count before the size
  test, so an under-cap write counts too → the backend case is red.
- **Not yet.** `scripts/doctor.mjs` prints no per-check codes today, so D7's
  doctor line is unchanged. P2 (`enforce` on new installs) still waits on 14
  days of zero non-exempt over-cap lines, which this check now shows per
  instance.

### P10 record (2026-12-25): the D5 agreement gauge and check

- **Storage.** `kvTenantCounts(ns)` on both adapters: `SELECT tenant_id,
  count(*) … WHERE ns = ? GROUP BY tenant_id`. It is the first SQLite reader of
  `host_ext_kv_ns_tenant` (its `UNUSED_ON_SQLITE` entry is gone; the plan test
  shows it SEARCHes the index). Counts only; listed beside `kvCountOlderThan`
  in the scope map.
- **Gauge.** `host/tenantIndexAgreement.ts`, registered daily as
  `tenant-index-agreement` on the ADR 1104 seam. Per registered indexed
  collection, each tenant's rows (by `tenant_id`) against its markers
  (`kvCount('hostextidx:<ns>:<tenant>:')`). It reports the tenants that differ,
  missing and extra markers, markers of tenants with no stamped row
  (`strayMarkers`), and unstamped rows. Capped at 5,000 tenants per
  collection. The result and `zeroSince` (the start of the clean streak) are
  stored under `tenant-index-agreement:latest`.
- **Check.** `tenant-index-agreement`: `not-run`, `unsupported`, `differ`
  (info), `agree` (ok, with the clean days counted toward D5's 30).
  Never attention, so no alert signal. Four locales.

  > **CORRECTED 2026-12-26 (review of #7765):** this record first justified `info`
  > with "reads drop a stale marker and the reconcile adds a missing one, so no
  > read is wrong". That is false while `listForTenantProjected` returns a stored
  > marker's projection without reading the row (D5's own first step): a projected
  > list can show a stale or misfiled entry. The hourly reconcile
  > (`reconcileTenantIndex`) only writes a marker for a row that lacks one, so it
  > never removes or rewrites such an entry. Other paths each reach only part of
  > it: an indexed read (`listForTenantIndexed`) drops a marker whose row is gone
  > or belongs to another tenant, but leaves a stale projection on a live row of the
  > same tenant; re-saving or deleting a row replaces or removes its marker under
  > the row's current tenant only, so a misfiled marker under another tenant
  > survives, and a marker whose row is already gone cannot be reached that way; a
  > tenant purge clears that tenant's marker slice, except on the `tenantKeyed`
  > path, which reaches markers only through `delete()`. (Two earlier drafts of
  > this note overclaimed, first for the reconcile and then for these paths;
  > both found in review.)
  > The check, its comments and all four locales now say so. It stays `info`
  > because the counts name no entry to act on; revisit when D3's projection read
  > lands. The `agree` text says "every check since": `zeroSince` resets only on a
  > differing run, so a day with no run does not break the streak.
- **Tests.** Cases in existing files (the test-file cap): the contract case
  (SQLite, pg-mem, `-postgres-live`), the plan shape, and the gauge-plus-check
  case in `adr1167-data-health.test.ts`, which seeds a missing marker, a stale
  one and a stray tenant's one and counts each. Sabotage: count markers across
  the whole collection instead of per tenant → the case is red.
- **Stated limits.** A tenant id that is a `:`-prefix of another would share
  its key range (no scheme here nests that way). On an install still running
  the stamp conversion, unstamped rows' markers read as stray or extra; the
  count of unstamped rows is shown beside them.

### P3 record (2026-12-20)

**Built.** `KvWriteMeta.expiresAt` is `string | null | undefined`. Both adapters
bind one clear flag (`kvExpiryClear`) beside the COALESCE, in the kv upsert and
the CAS update; the fenced path shares those statements. `DurableCollection`'s
`writeMeta` stamps from `namespaceExpiresAt` (`hostExtPersistence.ts`):
`registerExpiresOf` first, else the class window `declareCollection` set with
`setNamespaceRetentionWindow`, else nothing. Markers carry no meta, so no expiry.
The map lives in `hostExtPersistence.ts` because `dataCatalog.ts` imports it.

**Tests.** Cases in `_adr1180KvColumnsSpec.ts`, run on SQLite, pg-mem and live
Postgres: stamped on put and CAS, refreshed by the next write, marker unstamped,
`expiresOf` wins, `null` clears and absent keeps (collection and raw kvSet and
CAS). The fold case in `adr1180-kv-columns.test.ts` checks the stamp moves
unchanged. Sabotage: the clear flag dropped.

> **CORRECTED 2026-12-20 (P3 as built): the index is NOT in P3.** The plan put
> `host_ext_kv_ns_expires` in P3's migration pair. Its only reader is ADR 1221's
> sweep (P2/P3, not started), and a migration pair is a release-gated schema
> step with its own review. It ships with the sweep's first PR instead. Until
> then the stamps are written and read by nothing: no row is deleted by them.

### P4 record (2026-12-23): P4a built, the restamp split out as P4b

**Built (P4a, branch `feat/adr1220-p4-expiry-stamp`).** Conversion
`kv-expiry-stamp` (`host/backfill/kvExpiryBackfill.ts`), registered at boot
beside `kv-namespace-stamp` and listed in `releases.next.json`.
- **Rows reached:** every row whose `ns` has an expiry rule and whose
  `expires_at` is NULL. A class namespace gets `updated_at + window`; an
  `expiresOf` namespace gets what `expiresOf` returns for the stored value (none
  is registered yet: media's is ADR 1219 P6). `expiresOf` wins over a class, as
  in the P3 writer (`expiryStampTargets()`, `hostExtPersistence.ts`).
- **Storage:** `kvListExpiryUnstamped` (key order on the primary key; values only
  for `expiresOf` namespaces, capped at `OPENWOP_KV_STAMP_MAX_BYTES`; a larger
  one is read alone), `kvStampExpiryBatch` and `kvCountExpiryUnstamped`, on both
  adapters. Scope `host('kv-expiry-stamp')`, a new reason pinned in
  `adr1185-storage-scope-map.test.ts`; not yet replayed by the RLS live files,
  so listed in `RLS_REPLAY_UNCOVERED_METHODS` beside P2a's.
- **A stamp is not a write.** `v`, `version` and `updated_at` are untouched. The
  update fills only a NULL `expires_at` on a row whose `version` and
  `updated_at` still match the page, so a writer that raced the page (and
  stamped its own) always wins. Refused stamps are counted `raced`.
- **Rows with no `ns`** are out of reach (the namespace says which rule
  applies). **Decision:** rather than ordering the two conversions, this one
  declares `reopen`: a done job restarts whenever `remaining()` counts a row
  again, which covers a row `kv-namespace-stamp` reaches later, a namespace that
  gains a class, and a write from a binary older than the P3 writer. The check
  is one count on `host_ext_kv_ns_expires` per pass.
- **It deletes nothing**, and no sweep reads the stamps yet (ADR 1221 P3).
- **Tests:** `_adr1180KvBackfillSpec.ts` (SQLite file and live Postgres): class
  and computed stamps, permanent untouched, the raw row otherwise unchanged,
  reopen, the writer-wins race, and an oversize computed value read alone.
  `adr1215-release-manifest.test.ts` registers it. Page: the conversion's name
  in en, es, fr and pt-BR.

**Not built (P4b): the restamp job for a changed window.** It needs a record of
the window each namespace was stamped with, which nothing stores today. Until it
exists, ADR 1221 D4 already makes a stale stamp harmless: the sweep re-checks
the current class and `updated_at` at delete time.

### P4b record (2026-12-24): the restamp job

**Built (branch `feat/adr1220-p4b-restamp`).** Conversion `kv-expiry-restamp`
(`kvExpiryRestampBackfill`, in `host/backfill/kvExpiryBackfill.ts`), registered
before `kv-expiry-stamp`.

- **The record** the note above asked for: app meta `kv-expiry-stamp-windows`,
  `{ ns: windowMs }`, the window each class namespace was last brought in line
  with.
- **Pending:** a namespace whose window differs from the record, that has a
  record and no window now (`permanent`, undeclared, or now computing its own
  expiry), or that has a window and no record.
- **Work:** new storage method `kvClearExpiryBatch({ ns, limit })` (both
  adapters, scope `host('kv-expiry-stamp')`) sets `expires_at` to NULL in key
  order. Like a stamp it is not a write: `v`, `version` and `updated_at` stay.
  When a namespace has none left, the record takes its current window or drops
  it. `kv-expiry-stamp` then stamps the cleared rows from `updated_at + window`;
  its `reopen` sees them on the hourly reopen timer.
- **Clear, then stamp, rather than rewrite in place:** it reuses P4a's stamp
  (computed in Node, guarded by version and `updated_at`) instead of a second
  date computation in SQL on each backend. The cost is that cleared rows have no
  stamp for up to an hour, which only delays a deletion; the sweep never selects
  a NULL stamp, and it re-checks the class at delete time anyway.
- **No record means pending, by decision.** Nothing recorded which window the
  P3 writer and P4a used, so the first run after this ships restamps every class
  namespace once. The alternative, assuming no window changed since P3, is a
  guess this job exists to stop making.
- **`remaining()` counts namespaces, not rows:** counting a pending namespace's
  stamped rows costs a scan for a number nobody acts on. `reopen` is one
  app-meta read.

**Tests.** Contract case `kvClearExpiryBatch` (`storageContractCases.ts`:
SQLite, pg-mem and the live lane): batches, other namespaces untouched, a
cleared row keeps its version and `updated_at`. Spec case P4b
(`_adr1180KvBackfillSpec.ts`: SQLite, `memory://`, live): first run records,
a longer window clears and stamps the new instant with the row unchanged, a
permanent class loses its stamps and its record.

### P5 record (2026-12-24): the SQLite plan gate

Cases in `test/adr1180-kv-columns.test.ts` (no new test file), so they run in
every gate:

- **Read shapes.** 12 SQLite read shapes are planned on a 20,000-row table.
  Each must `SEARCH` its named index and never `SCAN host_ext_kv`. Seven use the
  primary key: get, prefix page, count, count older than, the capped value
  scan, the unstamped page and `surfaceRowStats`. Five use
  `host_ext_kv_ns_expires`: the expired page and count, the expiry-unstamped
  page and count, and the unstamped count (the planner serves its `ns IS NULL`
  from that index rather than the key range).
- **Known scans, shrink-only.** Five shapes scan today, and the test requires
  them to: `kvList`, `kvListContaining`, the tenant-activity value scan, the
  tenant fold's read and the storage report's `GROUP BY`. When one stops
  scanning, the test goes red until it moves to the shapes list.
  - `kvList` is the surprise. It is the most-used read, and on SQLite it is a
    whole-table scan, because SQLite `LIKE` is case-insensitive and cannot use
    the key index. ADR 0868 moved `kvListPage` to a byte range for this reason.
  - Moving `kvList` the same way changes which keys match on SQLite (exact
    case, as on Postgres), so it is a follow-up with its own witness, not part
    of this phase.
- **Static pin.** Each shape's SQL fragment must appear in
  `src/storage/sqlite/index.ts`. The count of `FROM host_ext_kv` sites (31) is
  pinned, so a new query arrives only by being classified.
- **Unused indexes.** The indexes no SQLite shape names are listed with their
  reason. `host_ext_kv_ns_tenant` waits for P8. `host_ext_kv_expires_at` serves
  the Postgres cross-namespace read.
- **Dropped index.** Dropping `host_ext_kv_ns_expires` takes its five shapes off
  that index, and the test requires it. The primary key cannot be dropped, so
  its shapes are covered only by the plan assertion.
- **Not done here.** The Postgres buffers half is P6.

### P7 record (2026-12-25): P7a built, the Data Health check split out as P7b

P7 is split in two (decision, taken without the user under the standing rule):
**P7a** is the declaration, its validation, the DDL, the storage methods and the
reconciler; **P7b** is the `store-indexes` Data Health check and its four
locales. Nothing reads an index until P8, so P7a changes no read.

- **Declaration.** `CollectionDeclaration.indexes` (`host/dataCatalog.ts`),
  part of the declaration's identity. Refused at import: a malformed name or
  path, more than 3, a duplicate name, any index on a value-cap-exempt namespace
  or on one whose JSON copy is never read, and any index on an `id-prefix`
  collection.
  - **Correction to D3's "a tenant-keyed index on a collection with no
    `tenantOf`".** A declaration does not know its handle's `tenantOf`. Import
    refuses `id-prefix` (no tenant column is ever filled for it), and the
    reconciler refuses, at build time, a non-host-global index whose live
    collection keeps no tenant index (`hostExtNamespaceIndexed`). It records
    `refused` and builds nothing.
- **DDL** (`storage/hostExtIndexDdl.ts`, pure). The name is `hek_i_` + 8 hex of
  sha256(namespace, name, shape), so a changed shape is a new index. Every name
  and path is checked against a strict pattern before it is spliced. The only
  DROP refuses any name that is not `hek_i_` + 8 hex.
- **Storage.** `listHostExtIndexes`, `buildHostExtIndex` and `dropHostExtIndex`
  on both adapters, host-scoped (`hostext-index-reconciler`). Postgres builds
  `CONCURRENTLY` on a plain pool statement and lists `indisvalid`. SQLite
  builds in place and lists every index as valid. pg-mem cannot list them (no
  `pg_index`), so the reconciler records `unsupported` there.
- **Reconciler** (`host/hostExtIndexes.ts`). Runs after listen and hourly, one
  index at a time. It honours the conversions pause switch and
  `OPENWOP_HOSTEXT_INDEXES=auto|build-only|off`. It builds the missing ones,
  drops and rebuilds an INVALID one, and reads each back before recording it
  `ready`. An undeclared `hek_i_` index is recorded with the release that first
  saw it, and dropped (in `auto`) once a different release runs. The state is in
  `hostext-index:state` for P7b to read.
- **Finding for P8 (measured on SQLite, 6,000 rows).** Left to itself, SQLite's
  planner serves a literal-namespace equality query from
  `host_ext_kv_ns_tenant` (ns, tenant_id), not from the declared index. P8's
  SQLite reader therefore names the index (`INDEXED BY`), which SQLite refuses
  ("no query solution") when the namespace is bound, so the literal-namespace
  rule is enforced by the database there. Postgres is measured in P8's live half.
- **Not done here.** The `v_json IS NULL` second-leg index and `listByIndex`
  are P8. Projections are P9.
- **Tests.** In `test/adr1180-kv-columns.test.ts`: a literal-namespace query
  SEARCHes the declared partial index on SQLite (`INDEXED BY`), and the same
  query with the namespace bound is refused; the name hashes the shape, and a foreign name is
  never dropped; the reconciler builds, keeps, rebuilds an INVALID index,
  refuses an untenanted one, keeps an undeclared one for its first release
  (and always under `build-only`) and drops it in the next; the import
  refusals. The shared contract case (build, list, rebuild is a no-op, drop,
  a foreign name refused) runs on SQLite and real Postgres
  (`storage-contract-postgres-live`); pg-mem skips it with a reason.
  Sabotage: treat an INVALID index as ready, or drop an undeclared index in the
  release that first saw it. Each turns the reconciler case red.

## A+ exit test

From the plan, corrected:

1. DOC-11 passes at 1,000,000 rows on real Postgres, and each shape goes red
   when its index is dropped. (Corrected: plan and buffers, not seconds.)
2. A declared index is `ready` on Postgres and SQLite, and `listByIndex`
   returns the same rows as the fallback on a fixture with no-copy rows.
3. A write over the cap to a non-exempt namespace is a typed 413 under
   `enforce`; the exempt list is shorter than 20.
4. Every row in a non-permanent namespace has `expires_at`
   (`kv-expiry-stamp` remaining = 0), and the sweep's plan uses
   `host_ext_kv_ns_expires` (asserted in ADR 1221's test).
5. `tenant-index-agreement` reads zero for 30 days on the reference install.
   **Blocked on time.**
6. No query does a full-namespace scan over a week of `pg_stat_statements`.
   **Blocked on production data**, and on the value scan leaving the allowlist.

## Evaluation matrix

| Question | Answer |
|---|---|
| Owner | Host infrastructure: `host/hostExtPersistence.ts`, `host/dataCatalog.ts`, new `host/hostExtIndexes.ts`, both storage adapters |
| Toggle or flag | No feature toggle. `OPENWOP_HOSTEXT_VALUE_CAP_MODE`, `_BYTES`, `OPENWOP_HOSTEXT_INDEXES`, `OPENWOP_KV_BUDGET_ROWS` (test only) |
| Workflow, node pack, agent pack, chat | None — host infrastructure |
| Public surface | None. The checks ride `GET /host/openwop-app/data-health` |
| RBAC and tenant isolation | Data Health is `requireSuperadmin`. `listByIndex` requires the tenant for a tenant-keyed collection and puts it first in the index. The gauge returns counts, never tenant ids |
| Replay and fork | No run state is in `host_ext_kv`. Workflow definition and revision namespaces can declare no index (they never read `v_json`) |
| Frontend | Three checks on the existing Data Health page, `ui/` primitives, four locales. No new page, no chat UI |

## RFC verdict

Host-extension only. No RFC. Nothing here is on the wire.

## Plan-vs-architecture corrections

- **DOC-6** says "JSONB expression indexes". SQLite has no JSONB column; it
  indexes `json_extract(v, …)`. Postgres indexes `v_json`, not `v`.
- **DOC-11** says "finish within a set time" for "the 20 most-used list calls".
  Corrected to plan and buffer budgets per read shape; the top-20 list does not
  exist yet.
- **RET-3** says "add an indexed `expires_at` column". The column and one index
  exist (ADR 1180 D1). What was missing is the writer, a backfill, a clear, and
  a per-namespace index.
- **CON-4** asks for one transaction. Decided against (D5).
- **Plan DOC-10 / BLOB-9** are one mechanism. ADR 1219 D6 covers media's side.

## Amendments this ADR makes

- **ADR 1180, the 2026-11-30 correction, last line** ("Plan DOC-6's
  declared-index reconciler becomes a new D7 here when it lands") — add:
  > **DECIDED 2026-12-03:** plan DOC-6 is ADR 1220 D3, not a D7 here.
- **ADR 1180, D3** — add:
  > **ADDED 2026-12-03 (ADR 1220 D5).** Plan CON-4 (marker and row in one
  > transaction) is not built. This step is what makes the tenant index atomic
  > with its row. The agreement gauge this section requires is ADR 1220 P10.
- **ADR 1180, Open questions, the COALESCE item** — add:
  > **Resolved for `expires_at` 2026-12-03 (ADR 1220 D4):** `expiresAt: null`
  > clears it. `ns` and `tenant_id` still cannot be cleared by a write.
- **ADR 1180, D5 "DOC-6 also depends on a verification sweep"** — add:
  > ADR 1220 D3 gates every indexed read on this sweep having run.
- **ADR 1182, D6 "Not covered", last sentence** — add:
  > **DECIDED 2026-12-03:** `indexes` is ADR 1220 D3.
- **ADR 1177, table row P2** — add:
  > **DECIDED 2026-12-03 (ADR 1220 D4):** the `expires_at` option, written at
  > the write seam, with a new `(ns, expires_at)` index.
- **ADR 1173, "What P1 does not do yet", the P3 bullet** — add:
  > **DECIDED 2026-12-03 (ADR 1220 D5):** not built; superseded by ADR 1180 D3.
- **ADR 1203, D4, the DOC-11 bullet** — add:
  > The generic table's budget is ADR 1220 D6, on the same rule.

## Open questions

- [ ] **Row-level security.** `->>` and `#>>` may not be leakproof, so under a
      `FORCE` policy the planner may refuse them as index conditions (the ADR
      1203 D4 concern for `LIKE`). Not verified. A live `EXPLAIN` under a
      permissive policy must pass before any indexed namespace joins an ADR
      1185 shadow group. Assumed to hold because `tenant_id` leads the index.
- [ ] The buffer budget per shape. Unknown — set from the first 1M run, then
      pinned.
- [ ] Whether `pg_stat_statements` is enabled on the reference install. Not
      verified (no reference to it in `src/`, `scripts/` or `deploy/`).
- [ ] Namespaces registered with both a `kvAgeOut` TTL and a non-permanent
      class would get two expiries. Count unknown; ADR 1221 P1 measures it.
- [ ] The first consumer for P8. Assumed to be chosen from ADR 1180 P1's
      measurement; none is named here.
