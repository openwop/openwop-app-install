# ADR 1203 — Typed tables: `defineTable()` as a storage port (plan DOC-8, DOC-9)

Status: Accepted (2026-11-30, after the /architect review below raised no blocker). Data A+ plan Wave 3, WS11. P13 of the Wave 3
remaining-work ruling builds the seam (plan DOC-8) with **no domain moved**.
Moving a domain (plan DOC-9) is blocked on the production measurement (plan
DOC-1, user decision D5), on this seam, and on a one-domain-per-release
cadence. Host-only: no wire change, no RFC.

> **Number.** The Wave 3 ruling gave typed tables the number after the
> recovery-tiers record. The anonymous-secrets record took that number first,
> so this record is 1203. Where the ruling names the typed-tables ADR by number,
> it means this record.

> **DOC labels.** `DOC-n` here means the **plan's** WS11 row, as in the ADR 1180
> mapping table (`docs/adr/1180-feature-store-shape.md`, the 2026-11-30
> correction). ADR 1180's own `DOC-8`/`DOC-9` are its compare-and-swap steps.
> They are a different thing.

## Context

Every host-extension feature persists through one table, `host_ext_kv`, mostly
through `DurableCollection` (`host/hostExtPersistence.ts`). ADR 1180 adds what
that table was missing: `ns`, `tenant_id`, a database-bumped `version`,
`v_json`, and `list()` by `ns`. That is the right end state for the long tail
of small collections. The catalog has **609 declared namespaces**
(`docs/data-catalog.json`).

It is the wrong end state for a few large, append-heavy collections, for
reasons that columns on a key-value table cannot fix:

- **Reads filter in JavaScript.** A tenant read is `listForTenantIndexed`, which
  scans the `hostextidx:` markers and then does **one point read per row**
  (`hostExtPersistence.ts:1143-1157`). The caller then filters on value fields
  (`orgId`, `ts`, `type`, `campaignId`, `contactId`) and sorts in memory. Cost
  is O(rows of the tenant) round trips on every read, whatever the filter
  selects.
- **Two rows per row.** A collection with `tenantOf` writes a marker row beside
  every primary row, so an event stream doubles its row count in `host_ext_kv`.
- **Retention and erasure read the whole tenant.** `purgeRowsByAge`
  (`host/retentionPurger.ts:72`) takes a materialised row list. So a retention
  pass over an event stream reads every event the tenant has ever written in
  order to delete the old ones.
- **Expression indexes on `v_json` (plan DOC-6) help filters but not the rest.**
  Plan DOC-6 still needs the `v_json` read switch, still pays the marker rows,
  and puts every index on one shared table.

The plan's answer is a typed table per large domain: plan DOC-8 builds the
`defineTable()` seam, and plan DOC-9 moves the domains that measurement picks
(D5). The Wave 3 ruling (§1 WS11, §4 P13) sets the constraint: **a typed table
is a port, not a second `Storage`**. So it lands after SEC-5 P0 (ADR 1200), the
port type map in `storage/ports.ts` (PR #6487, open). That map puts every
`Storage` member in exactly one port, and ISO-5a gives each port one
`scoped`/`host` executor (ADR 1185 D7).

## Decision

### D1 — A typed table is accessed through one new `tables` port

`Storage` gains a small, **generic** set of methods, and `STORAGE_PORT_METHODS`
gains one port, `tables`, that owns all of them:

| Method | What it does |
|---|---|
| `tableGet(def, tenantId, id)` | one row, or null |
| `tableInsert(def, row)` | insert-if-absent; false if the id exists |
| `tablePut(def, row, { expectedVersion? })` | upsert, or a version compare-and-swap |
| `tableDelete(def, tenantId, id, { expectedVersion? })` | delete, or a versioned delete |
| `tableQuery(def, tenantId, query)` | the closed-world query in D4, keyset-paged |
| `tableCount(def, tenantId, where?)` | a count under the same `where` |
| `tablePurgeBefore(def, tenantId, cutoff, { limit })` | bounded age-out on the declared time column |

`def` is the frozen `TableDef` that `defineTable` returns. The adapter builds
SQL only from the declaration: identifiers come from `def`, are checked against
`^[a-z][a-z0-9_]{0,62}$` at definition time, and are quoted. Values are always
bound parameters. A caller cannot pass SQL text, an identifier, or an operator
the declaration did not name.

`defineTable<Row>(spec)` returns a typed handle (`TypedTable<Row>`) with the
same verbs. It is the only caller of the `table*` methods outside the adapters
and tests, and a ratchet test enforces that.

**Why generic methods and not hand-written methods per table** (the pattern of
`runs`, `chat_messages` and the rest): hand-written methods cost two adapters'
worth of SQL per domain. They also drift from each other, and every one is a new
`Storage` member to map and test. Generic methods are written and tested once,
in both adapters. The `tables` port then gets its ISO-5a executor once, and
every typed table inherits it.

**One port for all typed tables, not one port per table** (review L9). The
ruling's "a typed table is a port" is read as "a typed table is reached through
the port map". One `tables` port means ISO-5a scopes it once and every typed
table inherits the scoped executor. A per-table port would multiply `Storage`
members by domain, which D1 rejects.

**What this is not:** a second storage abstraction. There is still one
`Storage`, one adapter per backend and one port map. `TypedTable` is to
`tables` what `DurableCollection` is to `kv`.

### D2 — DDL lives in the numbered migrations; `defineTable` is the declaration

A typed table is created by an ordinary numbered migration in **both**
`storage/postgres/schema.ts` and `storage/sqlite/schema.ts`, in lockstep, like
every other table. `defineTable` issues no DDL.

A parity test (`adr1203-typed-table-parity`) migrates a SQLite file and pg-mem
and introspects every defined table. It requires the declaration to equal the
migrated table: column names, portable types, nullability, primary key and
indexes. A live leg in the SEC-6 lane (ADR 1200) does the same on real Postgres.

Alternatives weighed:

- **`defineTable` generates DDL and applies it at boot** (`CREATE TABLE IF NOT
  EXISTS` from the declaration). Rejected. It runs outside the migration runner
  and its lock (ADR 1163), invisible to the migration-integrity gate of
  `/cut-app-release`. It escapes the RLS shape-map ratchet, which reads
  `CREATE TABLE` from `schema.ts` (`storage/postgres/rlsShapeMap.ts`). And a
  changed declaration would need an `ALTER` generator, which is a second
  migration system.
- **A script generates the migration text from the declaration.** It is
  attractive later, as a generator whose output a person reviews and commits.
  But it adds nothing that the parity test does not already enforce, so it is
  deferred.

Indexes are created in the **same migration that creates the table**. The table
is empty at that point, so a plain `CREATE INDEX` is cheap and safe. An index
added later to a populated typed table must not go in a boot-time migration (the
ADR 0789 outage shape). It goes through the plan DOC-6 `CONCURRENTLY`
reconciler on the ADR 1164 runner instead.

**The test-only table.** P13 ships one table that exists only in tests. Its DDL
is a test fixture for both dialects, created by the test harness. The
production migrations are unchanged, so no install gets a table in P13.

### D3 — A portable column vocabulary and the required columns

| Declared type | Postgres | SQLite | Read back as |
|---|---|---|---|
| `text` | `TEXT` | `TEXT` | string |
| `int` | `BIGINT` | `INTEGER` | number (refused above 2^53 − 1 at write) |
| `bool` | `BOOLEAN` | `INTEGER` 0/1 | boolean |
| `timestamp` | `TIMESTAMPTZ` | `TEXT`, ISO-8601 UTC with milliseconds and `Z` | ISO string, the same on both |
| `json` | `JSONB` | `TEXT` | parsed value |

A `json` column is written with the ADR 1180 `jsonbSafe` rules (NUL escapes,
lone surrogates and numeric overflow never fail a write), and Postgres
re-serialises `JSONB`. So a `json` column is never compared as text, and CAS
uses `version` only (D6).

Every typed table has these columns. `defineTable` adds them, and the
declaration cannot rename or drop them:

- `tenant_id TEXT NOT NULL`
- `id TEXT NOT NULL`
- `version BIGINT NOT NULL` (D6)
- `created_at`, `updated_at` (`timestamp`, written by the adapter)

The primary key is `(tenant_id, id)`.

**`id` never embeds the tenant** (review M4). The generic fold rewrites
`tenant_id` and nothing else, so an id such as `email:engagement`'s
`${tenantId}::${id}` would keep naming the old tenant after a fold. A DOC-9
backfill strips such a prefix when it copies a row. The handle refuses a write
whose `id` starts with `${tenantId}:`.

> **CORRECTED 2026-12-01 (grade fix TT-1, P1 branch).** The check above only
> caught the row's OWN tenant, and nothing else about an id was validated. An
> id is now also refused when it contains `::` (the tenant-key separator, so it
> names some tenant, possibly a folded-away one), a control character, or more
> than 256 characters (`TABLE_MAX_ID_LENGTH`). `insert` may omit `id`; the
> handle then generates a UUID (D5's "opaque and generated" is now the default,
> not an assumption).

**The tenant lives only in its column.** A `Row` field named `tenantId` maps to
`tenant_id`. `defineTable` refuses a `json` column whose declared schema allows
a `tenantId` or `orgId` key inside it. This avoids the shape that `/grade-data`
Step 3.5 finds on the feature store, where a fold rewrites the key but not a
tenant copy in the content. An org id is a declared `text` column (D5).

### D4 — The query is closed-world and index-shaped

`tableQuery` takes:

- `where`: equality on declared columns;
- at most one `range` (`gte`/`lt`) on a column declared `ordered`: `timestamp`
  or `int` only;
- `orderBy`: that ordered column, or `id`. Keyset paging is on
  `(orderBy column, id)`, so an index that serves a paged query must end in
  `id` (review L8);

  > **CORRECTED 2026-12-01 (grade fix T-3).** An `ordered` column must also be
  > `NOT NULL`, and `defineTable` refuses `ordered` with `nullable`. The cursor
  > compares `(column, id)`, a NULL compares as unknown, so a page boundary on
  > a NULL ended the walk early and paging silently returned a prefix.
- `after`: an opaque keyset cursor;
- `limit`: required, capped at `def.maxPage`, default 500.

It has no `LIKE`, no `OR`, no free-form expressions, no joins and no aggregates.
`defineTable` refuses a query shape that no declared index serves: every `where`
column plus the range column must be a prefix of some declared index after
`tenant_id`. So a typed-table read is an index range scan by construction.

That has two effects:

- **DOC-11's slow-query budget** (assert the EXPLAIN shape, not wall time, per
  the ruling) is checkable per declared index.

  > **UPDATED 2026-12-03 (ADR 1220 D6):** the generic table's budget is ADR 1220 D6, on
  > the same rule.

- **The RLS predicate problem goes away for typed tables.** The ruling's finding
  2 is that `LIKE` is not leakproof, so under `FORCE` it can lose its index. A
  typed-table query uses only `=` and range comparisons on `timestamptz` and
  `bigint`, plus `=` on `text`. ISO-6b's live EXPLAIN test (ruling §2.6) must
  still witness that each one keeps its index under a permissive `FORCE` policy
  before a typed table joins a shadow group. That is recorded as an open
  question, not assumed.

Aggregates (the analytics summaries count by `type` and `path` in memory) are
not in P13. A domain that needs them adds a closed-world `tableAggregate`
(count, optionally grouped by one declared column) to the `tables` port in its
DOC-9 PR, under the same index rule.

### D5 — Tenant isolation, and every registry a collection joins

**Isolation.**

- Every read and delete method takes `tenantId` explicitly; `tableInsert` and
  `tablePut` take it from the row's `tenantId` field, checked by the same rule.
  The adapter writes `WHERE tenant_id = $1`; the caller never writes SQL.
  *(Reworded 2026-12-01, grade fix TT-3: the first text said "every method",
  which the write methods do not do.)*
- An empty or non-keyable tenant (`keyableTenant`) is refused.
- P13 has no cross-tenant read on the handle. A host job that must cross tenants
  (retention across all tenants, the fold, teardown) goes through
  `maintenance`-port methods that the adapter already scopes by introspection.
- Host-global typed tables are out of scope for DOC-8. A domain that needs one
  amends this ADR first.

**RLS.** A typed table must have an entry in `RLS_SHAPE_MAP`: `tenant-private`,
`tenantKey: 'not-null'`, on both backends. The parity test checks the entry
against the declaration. The existing shape-map ratchet already refuses an
unmapped `CREATE TABLE`.

Writes open their transaction through `resolveTxScope`, like the other adapter
transactions. On Postgres with the ADR 1189 tenant context switched on (and not
latched off), `app.tenant_id` is set, so the table then meets group 1's entry
condition. SQLite has no session setting, and the switch can be off, so that
is conditional (review M3). Which group a table is actually shadowed in is
ISO-6's decision, not this one.

**Every registry a `DurableCollection` joins needs a typed-table answer.** A
collection self-registers at construction (ADR 0284) and is reached by many
lifecycle paths. A domain that leaves `host_ext_kv` and silently drops out of
one of them mints orphans. `defineTable` registers into `TYPED_TABLES`, and each
consumer is decided here:

| Registry / path | Typed-table answer |
|---|---|
| Collection registry → tenant teardown (`purgeTenantHostExt`, ADR 1191 catalog walk) | `deleteAllTenantData` introspects tables with a `tenant_id` column, so a typed table is deleted by tenant with no new code. The ADR 1191 plan walk gets a `table` step kind (`table:<name>`), and compare mode probes it with `tableCount`. An `external` step would not be probed (review M5). |
| Tenant fold (`reassignTenant`) | The generic `UPDATE … SET tenant_id = $to WHERE tenant_id = $from` moves rows. Because the key is `(tenant_id, id)` and ids are opaque and generated, the destination cannot already hold the same id. `defineTable` therefore **refuses any other unique index**: a natural-key uniqueness would make the fold violate it and abort. A domain that needs one declares a `foldConflict` policy and a fold hook in its DOC-9 PR. **CORRECTED 2026-12-01 (grade fixes T-4/TT-1):** "cannot already hold the same id" was false. Ids were caller-chosen, and on SQLite and real Postgres the ADR 1175 collision step deleted the source row (destination wins) while pg-mem aborted, so a collision silently lost data on the real backends. Now every table carries `foldConflict` (default `refuse`), registered by `defineTable` and read by both adapters' `reassignTenant` before the generic step: `refuse` throws `table_fold_conflict` and rolls the fold back (nothing moved, nothing deleted); `keep-destination` must be declared, deletes the source row, and counts it in `foldCollisions[<table>]`. A table not defined in the process keeps the ADR 1175 behaviour. Ids are generated by default (D3 correction), so `refuse` bites only on a caller-chosen id. |
| Org-delete guard (`countOrgHostExtRows`, refuse-while-populated) | A table declares `orgColumn`. The guard counts `WHERE tenant_id = $1 AND <orgColumn> = $2` on every typed table that has one. Without this, deleting an org would no longer see its moved rows (`analytics:event` carries `orgId`). |
| Data catalog (ADR 1182) | `defineTable` takes the same declaration as `defineCollection` (owner, description, PII, erasure, retention, references), keyed `table:<name>`, with `store: 'table'` in the catalog entry. The schema field (ADR 1182 D6) is implied by the columns. The committed catalog and its ratchets cover tables. While a domain is being moved, the table's declaration names `supersedes: '<namespace>'`, so the catalog, the erasure manifest and subject export see one domain in two stores, not two domains (review M6). |

> **CORRECTED 2026-12-25 (grade-data T-6, built):** `defineTable` now takes
> `pii`, `erasure`, `eraser` and `retention` (on `TypedTableSpec`) and declares
> `table:<name>` through `declareTable` (`host/dataCatalog.ts`). A table is
> listed in the catalog document's own **`tables`** array, with
> `store: 'table'`, **not** in `entries`. Every feature-store walker (delete
> engine, orphan scan, teardown walk, retention sweep, ns backfill) reads
> `entries` as `host_ext_kv` namespaces, and a typed table in it would read as
> an empty namespace and report clean. Those walkers reach tables through
> `registeredTypedTables()` (the D5 ratchet) instead. With no table defined in
> production, `docs/data-catalog.json` is unchanged. Test: the T-6 case in
> `test/adr1203-typed-tables.test.ts`.
| Retention (`registerRetentionPurger`, `purgeRowsByAge`) | `tablePurgeBefore`: a bounded `DELETE … WHERE tenant_id = $1 AND <timeColumn> < $2` in batches. It respects the retention dry-run scope (it counts and does not delete). |
| Subject erasure, subject export, `declarePiiFields` | Stay feature code. The feature's eraser and exporter read and write through the handle. PII is declared on the table declaration. |
| `onDeleted` cascades (WF-SHARE-1) | The handle's `delete` fires the table's hook, with the same contract (runs only when a row existed, may throw). |
| Value cap and row schema (ADR 1180 plan DOC-10, ADR 1182 D6) | Not needed: columns are typed. A `json` column carries a declared JSON Schema, checked on write in the ADR 1182 D6 mode triple. **CORRECTED 2026-12-01 (grade fix T-1):** P1 shipped no check at all (the schema was read at declaration and dropped). Every write now validates each `json` value against its schema (Ajv, draft 2020-12, compiled once per column) as a later read will see it, and refuses a `tenantId` or `orgId` key at ANY depth. Both are always `enforce`, `table_row_invalid`, not the D6 triple: the warn default exists for rows an install already holds, and a typed table holds none until its DOC-9 move, which must decide the mode for its backfill then. Postgres reads of a `json` column are no longer re-parsed (grade fix T-2: node-pg has parsed `JSONB` already, so a scalar string `"abc"` threw and `"123"` came back a number). |
| Store measurement (`storeShape`, Data Health) | `surfaceRowStats` gains typed tables (rows and bytes per table, Postgres `pg_total_relation_size`). |
| Key-value age-out (`registerKvAgeOut`) | Not applicable: replaced by `tablePurgeBefore`. |

> **UPDATED 2026-12-03 (ADR 1222 D6):** a row this table gains: "Foreign keys — ADR 1222
> D6: typed-to-typed references only, composite with `tenant_id`, deferred, written in the
> creating migration."

A test asserts that every module that reads `HOSTEXT_COLLECTIONS` or
`registeredHostExtNamespaces()` also reads `TYPED_TABLES`, or is named in an
allowlist with a reason. So a new lifecycle path cannot forget typed tables.

### D6 — Version compare-and-swap with a monotonic version

`version` is the database's, as in ADR 1180 D1, but it is **monotonic per
table**, not per row:

- On Postgres it comes from a per-table sequence (`<table>_version_seq`,
  created in the table's migration).
- On SQLite it comes from a one-row counter per table (`typed_table_seq`),
  incremented in the same write transaction. SQLite has one writer, so this
  does not contend. `typed_table_seq` is a SQLite-only, `host-only` entry in
  `RLS_SHAPE_MAP` (review L7).

So a row that is deleted and written again gets a version greater than any it
had before. That closes the ABA case ADR 1180 left open for `host_ext_kv`
(its open question on `version` across a delete), so typed tables compare
version only, never text. `tableInsert` is `INSERT … ON CONFLICT DO NOTHING`. A
lost swap writes nothing and bumps nothing.

### D7 — Moving a domain (plan DOC-9): expand/contract, one domain per release

The seam moves nothing. Each DOC-9 move is its own PR and its own release, in
this order. An install that stops at any step reads and writes correctly.

1. **Expand (release N).** A migration creates the empty table and its indexes.
   The release ships the **whole** mode enum (`kv`, `dual`, `table`,
   `table-only`), and any mode a binary does not recognise reads as `dual`. So
   a rolled-back binary that finds a later mode in `app_meta` keeps writing both
   stores and reads kv (review H2). The mode is `kv`. Nothing reads or writes
   the table.
2. **Dual-write (release N, or later).** The mode becomes `dual`, and
   `host_ext_kv` stays the source of truth. Every write also writes the table,
   inside the same transaction where the backend allows, otherwise best-effort
   with each failure counted. A backfill on the ADR 1164 runner copies existing
   rows, paged by key, with `tableInsert` (idempotent), and records a
   done-marker.
3. **Read switch (a release after the dual-write release, after the marker).**
   A done-marker does not prove the table is complete. kv-only writes can land
   after it from an instance still on the release before dual-write, during a
   rolling deploy or as a superseded revision whose instance keeps running its
   workers after the traffic shift (CLAUDE.md WHD-28, ADR 0802). So the switch
   requires (review H1):
   - a **catch-up reconcile**: the copy re-runs over kv rows whose `version` or
     `updated_at` is past the backfill's start;
   - an **id-set check**, not a count: a per-tenant hash of ids in both stores
     must agree, because counts can hide a missing row offset by an extra one;
   - the reconcile repeated after the switch until no instance older than the
     dual-write release is alive (read from the release bus or the revision
     list, not assumed).

   The mode becomes `table`. Reads come from the table, and writes still go to
   both. So rolling back one release lands on a binary that reads
   `host_ext_kv` with complete data.
4. **Stop the kv write (a later release, mode `table-only`).** Rolling back
   across this step is not supported, and the release notes say so (the ADR
   0052 "Upgrading from" block).
5. **Contract (a later release).** A cleanup backfill deletes the domain's
   `host_ext_kv` rows and markers, and the domain's `declareCollection` is
   retired.

   > **UPDATED 2026-12-03 (ADR 1216 D3):** the cleanup conversion is registered only when
   > `OPENWOP_CONTRACT_CONFIRM` names it. Until then Data Health lists it with its row
   > count.

Old binaries never read the table, so a skip-version upgrade is safe: each
step's gate is a done-marker on the install, not a release number.

The mode lives in `app_meta` per domain and is advanced by the runner. It is not
an env var: an operator cannot jump a domain to `table` before its marker
exists. Every handle over the namespace (the several-handles case,
`hostExtNamespacesWithSeveralHandles()`, for example `analytics:event` also has
a handle in `host/demoCdpSeed.ts:50`) must route through the domain's one
service before step 2. The DOC-9 PR's first commit removes the extra handles.

### D8 — Which domains: measurement first (D5), first candidates from code

D5 says typed-table domains are chosen from measurement. The instrument exists:
ADR 1180 P1's `measureStoreShape` (`host/storeShape.ts`) gives rows and bytes
per namespace, as the Data Health deep pass. **Its production reading has not
been taken**, and read-only SQL against production was not available to this
ADR. So the candidates below come from **code-read proxies**: write rate, growth
bound, read shape and row multiplier. DOC-9 may not move a domain until the
production reading confirms it, and the PR records that reading here.

| Proxy | What was read |
|---|---|
| Growth bound | The declared retention in `docs/data-catalog.json`. Of 609 namespaces, 524 are `permanent`. Event streams with "no fixed window in code" are unbounded except by a tenant's optional confidential-PII policy. |
| Write rate | Whether a public or anonymous path writes one row per occurrence (a beacon, a send, a submission). |
| Read shape | Whether every read is `listForTenantIndexed` (marker scan plus one point read per row) followed by a JavaScript filter on value fields. |
| Row multiplier | Marker rows (`tenantOf`) and sibling index rows written per primary row. |

**First candidate: `analytics:event`.**

- **Write rate.** One row per public beacon event (`analyticsService.ts:183`,
  `events.put`). It is the highest-rate anonymous writer in the store.
- **Growth.** Retention is `permanent`, "no fixed window in code"; it is purged
  only by an optional tenant policy.
- **Rows.** Two per event (the row plus its tenant marker).
- **Read shape.** **Every** read is `events.listForTenantIndexed(tenantId)` and
  then a JavaScript filter on `orgId`, `ts`, `type` or the experiment id:
  `analyticsService.ts:250, 265, 276, 290, 406, 474, 540, 627`, and the purger
  at `:752`. `listEvents` then sorts in memory and slices to 100. So the stream
  view of a tenant with a million events does a million point reads to show 100.
  `listConversions` and `listAttributionEvents` are uncapped by design (AUDIT-1),
  and filter a whole tenant to find conversions.
- **Why it fits.** Every filter is on a field that becomes a column with an index
  (`(tenant_id, org_id, ts)`, `(tenant_id, org_id, type, ts)`). It has no
  natural-key uniqueness (`eventId` is generated). It has no CAS (append-only).
  It is a leaf: no other collection references it. And it is not run state.

**Next: `cdp:collected-event`, then `email:sendlog`.**

- **`cdp:collected-event`.** The same beacon-rate writes and permanent
  retention. It has a **three-to-five-row multiplier** per event: the row, its
  marker, a `cdp:visitor-event` forward index row and its marker, and a
  `cdp:visitor-event-of` receipt. Its reads are `listForTenantIndexed`, then a
  filter, sort and slice (`collectService.ts:191`), and its index rebuild does
  **cross-tenant full scans** (`visitorEventIndex.ts:247, 283, 298`,
  `collectedEvents.list()`). It is second, not first, because the receipt and
  deleted-marker fence semantics of its index rows need their own design. A
  typed table with a `(tenant_id, visitor_hash)` index would replace the
  forward index, but the erasure fence must move with it.
- **`email:sendlog`.** One row per campaign send per contact
  (`emailService.ts:1177-1262`, and a campaign fans out to the audience). Its
  retention is permanent with no fixed window. Its reads are
  `listForTenantIndexed`, then a filter on `campaignId` or `contactId`
  (`:846, :854, :1456, :1522, :1557`). The contact merge rewrites
  `contactId` on every row (`:1557-1559`), which a typed table does in one
  `UPDATE`.

**Watched, not proposed.**

- `email:engagement`: tenant-prefixed ids, so reads are already bounded prefix
  scans (`engagementService.ts:232, 616, 638, 745, 775`), but still filtered in
  JavaScript by `contactId` and `kind`.
- `forms:submission` and `crm:activity`: `listForTenantIndexed` plus a filter,
  and per-record writes. Their volume is human-rate, not beacon-rate.
- `workflow:ownership` and `access-members`: the production hot spots of EVID-1
  and the 2026-09-26 org-delete timeout. Both are now served by the
  `listContainingText`/`listForOrg` pre-filter. They are small, permission-shaped
  rows that ADR 1180 P4 (`tenant_id` reads) serves better than a typed table.

**Not candidates by design:** the 20 namespaces exempt from the value cap
(`HOSTEXT_VALUE_CAP_EXEMPT`: media bytes, canvas snapshots, CRDT updates). They
are large because of blobs, not row count. Their move is to the blob store
(plan DOC-10), not to a typed table.

### D9 — Replay, fork and the wire

None of these is run state. Run state is in `runs`, `events` and the invocation
tables, not `host_ext_kv` (ADR 1180's scope note). A node that reads a moved
domain does so through the same feature service, and its result is recorded in
the run's event log as before, so replay reads the recording, not the table. A
fork copies no feature-store rows. No event type, payload, endpoint or
capability changes. No RFC.

## Scope of P13 (plan DOC-8)

Builds, all behind no switch, because nothing production calls it:

1. The `tables` port in `storage/ports.ts` and the `table*` methods in the
   Postgres and SQLite adapters. `memory://` is the SQLite adapter.
2. `defineTable`, `TypedTable`, `TYPED_TABLES`, and the declaration validation
   in D2–D5.
3. The test-only table (D2) and a contract spec shared by SQLite, `memory://`,
   pg-mem and a `-postgres-live` file for the SEC-6 lane. The spec covers:
   tenant isolation (no read across tenants), version CAS including delete and
   recreate (D6), keyset paging, the refused query shapes, `tablePurgeBefore`
   with the dry-run scope, and fold and teardown through introspection.
4. The registry-coverage test (D5), the parity test (D2) and the
   handle-is-the-only-caller ratchet (D1).
5. The SEC-7 suite (ADR 1200) picks up the `tables` port automatically through
   `STORAGE_PORT_METHODS`.

**Not in P13:** any production migration, any domain moved, `tableAggregate`,
the D7 mode machinery, and the catalog and Data Health entries for real tables
(they appear with the first DOC-9 table).

## Upgrade safety

P13 adds no migration, no production table and no behaviour on any install. The
new `Storage` methods are additive, and both adapters implement them. White-label
installs see no change.

Each DOC-9 move is expand/contract with markers (D7). Its table migration
creates an empty table, so it rewrites no rows and takes no lock on a populated
table.

## Alternatives considered

- **Stay on `host_ext_kv` with plan DOC-6 expression indexes.** That fixes the
  filter for indexed fields. It keeps the marker rows, the one-point-read-per-row
  tenant scan, whole-tenant retention reads, and every domain's indexes on one
  shared table. It is the right answer for medium collections, and the wrong one
  for beacon-rate streams.
- **Hand-written `Storage` methods per typed table.** Rejected in D1 (cost and
  drift across two adapters per domain).
- **A table per collection for all 609 namespaces.** Rejected by ADR 1180's
  alternatives: it would be a flag day on installs we cannot see.
- **An ORM or query builder dependency.** Rejected. It would be a third SQL
  dialect layer beside two hand-tuned adapters, and its migrations would compete
  with the numbered runner.
- **Boot-time DDL from the declaration.** Rejected in D2.

## Phases

| Phase | What | Status |
|---|---|---|
| P0 | This ADR | Accepted (this PR) |
| P1 | Plan DOC-8 seam: the `tables` port, both adapters, `defineTable`, the test-only table, parity, registry-coverage and caller ratchets (both in `test/adr1203-typed-table-ratchets.test.ts`) | implemented on `feat/data-w3-define-table-seam` (`3afde96e9`, grade fixes `aaf4b9c8c`); not merged |
| P2 | Production reading of `storeShape` (plan DOC-1, D5) recorded in D8 | blocked on production |
| P3 | Plan DOC-9 first domain (`analytics:event`, if P2 confirms): D7 steps 1–3 over at least two releases | blocked on P1 and P2 |
| P4+ | Further domains, one per release; D7 steps 4–5 per domain | blocked on P3 |

## Open questions

- [ ] Do `=` on `text` and range comparisons on `timestamptz` and `bigint` keep
  their index under a permissive `FORCE` policy? Expected yes (they are
  leakproof), but it must be witnessed by the ISO-6b live EXPLAIN test before a
  typed table joins a shadow group.
- [ ] Dual-write atomicity on Postgres: one transaction across `host_ext_kv` and
  the table needs the `kv` and `tables` ports to share a transaction. Decide in
  the first DOC-9 PR whether that is a `maintenance`-port method or a counted,
  repaired best-effort write.
- [ ] `tableAggregate`: its shape is set by the first domain's summaries.

## Architecture review (2026-11-30, /architect Track A)

Static review of this draft. No tests and no tsc were run (a merge train held
the machine). Context read: ADR 1180, ADR 1182 with its D6 on #6490, ADR 1200
with `storage/ports.ts` on #6487, `rlsShapeMap.ts`, the tenant-table
introspection in both adapters (`tenantScopedTablesPg`, SQLite
`pragma_table_info`), `countOrgHostExtRows`, the ADR 1191 walk, the retention
purger and the backfill runner. **No blocker**, so the status moved to
Accepted. Every finding is applied above.

| # | Severity | Finding | Resolution |
|---|---|---|---|
| H1 | High | D7's best-effort dual-write plus a count gauge could switch reads onto an incomplete table. kv-only writers after the marker include old instances in a rolling deploy and superseded revisions still running workers (WHD-28). Counts can hide offsetting errors. | D7 step 3: a catch-up reconcile from the backfill start, a per-tenant id-set hash instead of counts, the reconcile repeated until no pre-dual instance is alive, and the switch only in a release after dual-write. |
| H2 | High | A rolled-back binary could read a mode from `app_meta` that it does not know. | D7 step 1: the whole mode enum ships in the expand release, and an unknown mode reads as `dual`. |
| M3 | Medium | "Tenant-stamped from creation" holds only on Postgres with the ADR 1189 switch on and not latched. | D5: transactions use `resolveTxScope`, and group-1 eligibility is stated as conditional. |
| M4 | Medium | The generic fold rewrites `tenant_id` but not a tenant copied into `id`. | D3: `id` must not embed the tenant. The backfill strips it, and the handle refuses it. |
| M5 | Medium | ADR 1191 `external` steps are not probed, so teardown compare mode would miss typed tables. | D5: a `table` step kind, probed with `tableCount`. |
| M6 | Medium | During a move, a domain would appear as two catalog entries, and erasure and export manifests could count it twice. | D5: `supersedes: '<namespace>'` on the table declaration. |
| L7 | Low | SQLite's `typed_table_seq` needs a shape-map entry. | D6: SQLite-only, `host-only`. |
| L8 | Low | Keyset paging on `(column, id)` needs `id` at the end of the serving index. | D4. |
| L9 | Low | "A typed table is a port" could be read as one port per table. | D1: one `tables` port, with the reason. |

Verified, not changed:

- The D8 evidence for `analytics:event`. The marker scan plus one point read per
  row is at `hostExtPersistence.ts:1143-1157`; there are 9 tenant-wide reads in
  `analyticsService.ts`; no catalog reference targets the namespace; and a
  second handle exists at `demoCdpSeed.ts:50`.
- D9 (no run state, no wire).
- D2: migrations, not boot DDL, stay the single source of truth for DDL.

