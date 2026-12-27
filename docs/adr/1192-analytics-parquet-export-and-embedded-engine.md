# ADR 1192 — The analytics outbox exported to Parquet, queried in-process by an embedded engine

Status: implemented; tests written, not yet run (2026-11-29). Implemented in
the PR that carries this ADR (ANA-3, ANA-4), with every code-review finding on
#6424 applied (§ "Review corrections"). Tenant teardown of the files is
implemented (D8, review M4); retention of files and subject erasure (ANA-7)
are planned, not implemented.

Wave 3 / WS14 (the analytics tier) of the Data A+ plan. Builds on ADR 1186
(the `analytics_event_outbox` and its one event schema) and D6 of the plan
(adopted: Parquet in object storage plus an embedded engine; the evaluation
profile uses the same engine over a local directory; BigQuery is an optional
second engine and is out of scope here). Host-internal: no wire change, no
RFC. The one new route is a non-normative `/host/openwop-app/*` extension.

## Context

ADR 1186 gave every analytics stream one row shape and one queue. Nothing
read the queue. The plan needs two things on top of it:

1. **ANA-3** — move rows out of the transactional database into files that
   are cheap to keep and cheap to scan, partitioned so one tenant's data can
   be found, handed over or deleted whole.
2. **ANA-4** — read those files without a second service, so every deploy
   pack (Cloud Run, the white-label zip, the single-VM packs, evaluation on a
   laptop) gets analytics with no extra infrastructure.

## Decision

### D1 — engine: DuckDB, in-process, as an optional dependency

`@duckdb/node-api` **1.5.6-r.2** (exact pin; published 2026-10-20, five weeks
before this ADR), in `optionalDependencies`, loaded lazily with a dynamic
`import()` of a non-literal specifier (`host/analytics/analyticsEngine.ts`,
the `byok/kmsEncryption.ts` precedent). One package covers both tasks: it
writes Parquet (`COPY … TO … (FORMAT parquet, COMPRESSION zstd)`) and reads it
(`read_parquet([...])`) with the Parquet reader statically linked, so no
extension is downloaded at runtime.

**Evidence it runs where we ship:**

| Target | Binding | Unpacked size |
|---|---|---|
| `node:22-slim` (Debian, glibc, x64), the Cloud Run image | `@duckdb/node-bindings-linux-x64` (`os: linux`, `cpu: x64`, `libc: glibc`) | 71 MB |
| Alpine / musl x64 | `@duckdb/node-bindings-linux-x64-musl` | 74 MB |
| macOS arm64 (dev) | `@duckdb/node-bindings-darwin-arm64` | 112 MB on disk, MEASURED loading and running here |
| linux-arm64 (glibc and musl), win32 x64/arm64, darwin-x64 | prebuilt | — |

The JS layer (`@duckdb/node-api` + `@duckdb/node-bindings`) is ~1.8 MB. The
binding loader picks glibc vs musl at runtime (`detect-libc`, falling back to
glibc).

**Image size, stated honestly.** npm 10.9.8 records `os` and `cpu` for the
platform packages in the lockfile but not `libc`, so `npm ci` on linux-x64 is
expected to install BOTH the glibc and the musl binding: about **+145 MB** to
the runtime image's `node_modules`, of which 74 MB is never loaded. Not yet
measured on a built image; the first image build after this lands should
record the real delta here. Removing the unused musl binding (a post-install
prune in the Dockerfile) is a follow-up, not part of this ADR.

> **CORRECTED (review M5):** the prune is no longer a follow-up. The
> `Dockerfile` runtime stage now runs `rm -rf node_modules/@duckdb/node-bindings-*-musl`
> in the SAME `RUN` as `npm ci --omit=dev` (a later layer would keep the bytes
> in the image). Expected saving **about 74 MB**: that is the musl package's
> unpacked size from the registry, **estimated, not measured** on a built
> image. The net delta to record after the first build is therefore about
> +71 MB, not +145 MB.

**Memory.** Nothing loads the native library until there is work: the exporter
checks the backlog first and returns without importing the package when the
outbox is empty, so an install with `OPENWOP_ANALYTICS_OUTBOX` off pays
nothing at runtime. Each engine call opens its own in-memory database with
`threads=1` and `memory_limit` `OPENWOP_ANALYTICS_ENGINE_MEMORY` (default
`256MB`) and closes it when done.

> **CORRECTED (review L2, L3):** `OPENWOP_ANALYTICS_ENGINE_MEMORY` is now
> validated (`analyticsEngineMemory`: a number and a `KB|MB|GB|KiB|MiB|GiB`
> unit); anything else falls back to `256MB` and logs
> `analytics_engine_memory_invalid` instead of reaching DuckDB as an option
> string. And Data Health no longer loads the engine to say the outbox is off:
> it reads the switch, the backlog and `analyticsOutboxEnabled()` first.

**Absent or broken ⇒ unavailable, never a boot failure.** A slim or
white-label build that omits optional dependencies (`npm ci --omit=optional`),
a platform with no prebuilt binding, or a binding that fails to load all
produce `{ available: false, reason }`. Then the exporter does nothing (and
stops its timer), the query route answers 503 `service_unavailable` with
`reason: analytics_engine_unavailable`, and Data Health shows `Analytics
export: engine-unavailable`. Nothing else in the app notices.

#### Alternatives weighed

| Option | Writes Parquet | Reads Parquet | Verdict |
|---|---|---|---|
| **DuckDB (`@duckdb/node-api`)** | yes | yes, SQL, with path allow-listing | **Chosen.** One dependency for both tasks, prebuilt for every target, a sandbox we can lock (D4). Cost: native binary size. |
| `duckdb` (the older `duckdb-async` / `node-duckdb` package) | yes | yes | Deprecated in favour of `@duckdb/node-api`; callback API. |
| `parquetjs-lite` / `@dsnp/parquetjs` (pure JS) + a JS reader | yes | row-by-row only | No query engine: every aggregation would be hand-written JS over decoded rows. Pure JS keeps the image small, but ANA-4 would be a second project. Kept as the fallback if a target ever lacks a DuckDB binding. |
| `parquet-wasm` / `hyparquet` (WASM / JS readers) | partly | yes | Readers, not engines; same gap as above. |
| DuckDB-WASM | yes | yes | Built for browsers; slower, larger, no file-system sandbox of its own. |
| Polars (`nodejs-polars`) | yes | yes | Native too, larger, a DataFrame API rather than SQL; no path sandbox. |
| BigQuery | n/a | yes | A second service, per-tenant cost, not available on every pack. Plan D6 keeps it as an OPTIONAL second engine; not here. |
| Query the outbox table directly | n/a | n/a | Puts analytics scans on the transactional database, which is the thing the tier exists to avoid; and ADR 1186 D6 prunes exported rows. |

**Why not DuckDB's own S3/GCS reader (`httpfs`).** It would need either
runtime extension downloads (we turn autoload off) or the extension bundled,
plus credentials inside DuckDB. GCS through httpfs needs an HMAC key, which
the `openwop-dev` org policy forbids (`iam.disableServiceAccountKeyCreation`;
the reason `host/blob/gcsBlob.ts` exists). So the engine only ever sees LOCAL
files: the exporter writes to a scratch directory and uploads through the
existing blob surface; the query module downloads the chosen keys through the
same surface into a per-query temporary directory (D4).

### D2 — the exporter, at least once (`host/analytics/analyticsExporter.ts`)

A timer (`startAnalyticsExporter`, started after `listen` beside the ADR 1164
backfills, `unref`'d, one tick at a time per process) runs a tick every
`OPENWOP_ANALYTICS_EXPORT_INTERVAL_MS` (default 60 s):

1. **Switch.** `OPENWOP_ANALYTICS_EXPORT=off` → nothing. `on` or unset → go on
   (unset means "on when the engine loads").
2. **Backlog.** `analyticsOutboxBacklog()`; zero pending → prune check, done.
   The engine is not loaded.
3. **Engine.** Load it; unavailable → `outcome: unavailable` and the timer
   stops.
4. **Lease.** A `host_ext_kv` row `analytics-export-lease` taken by
   compare-and-swap (120 s, renewed between batches) — the ADR 1164 backfill
   shape. One exporting instance at a time.
5. **Batches**, up to `OPENWOP_ANALYTICS_EXPORT_MAX_BATCHES` (20) per tick,
   `OPENWOP_ANALYTICS_EXPORT_PAUSE_MS` (500 ms) apart. Each batch:
   - reads up to `OPENWOP_ANALYTICS_EXPORT_BATCH` (500, capped at 1000) rows,
     `exported_at IS NULL ORDER BY created_at` (the partial index);
   - groups them by (UTC day of `occurred_at`, tenant);
   - writes one Parquet file per group to a scratch directory and **uploads** it;
   - **then** stamps `exported_at` on the rows of the groups that uploaded.

   A group whose write or upload fails is logged
   (`analytics_export_partition_failed`), its rows stay pending, and the tick
   stops to retry on the next one instead of spinning.

   > **CORRECTED (review M2, L1, M4):**
   > - **Keyset paging.** Each batch reads strictly after the previous batch's
   >   last (`created_at`, `id`) (`ListPendingAnalyticsOutboxOptions.after`;
   >   Postgres compares the exact `created_at::text`, which keeps the
   >   microseconds the ISO string rounds away). A tick therefore walks PAST
   >   failing rows instead of re-reading them at the head of every batch, and
   >   continues after a partial failure. It stops only on a SYSTEMIC failure:
   >   a batch in which every partition failed.
   > - **Attempts and dead letters.** A failure counts an attempt only when it
   >   is row-specific: an unplaceable timestamp, or a partition that failed
   >   while another partition of the same batch got through. A batch where
   >   everything failed is the store or the engine, and counts nothing, so an
   >   outage never dead-letters the backlog. (Cost of that rule: a poison
   >   partition that is always alone in its batch is never counted; it does
   >   not block anything either, because keyset paging walks past it.) After
   >   `OPENWOP_ANALYTICS_EXPORT_MAX_ATTEMPTS` (5) the row is **dead-lettered
   >   in-row**: `exported_at` is set to the sentinel `9999-12-31T00:00:00Z`
   >   (`ANALYTICS_DEAD_LETTER_AT`). That takes it out of the queue
   >   (`exported_at IS NOT NULL`), the prune never deletes it (it deletes
   >   `exported_at < now − retention`), tenant teardown still reaches it (its
   >   `tenant_id` is untouched), and Data Health counts it. Re-drive: set
   >   `exported_at` back to NULL. The attempt counts live in one `__app_meta`
   >   row (`analytics_export_attempts`, only rows failing now, at most 10,000).
   >   **No migration:** a column was the alternative, but this branch's next
   >   free numbers (sqlite 58 / postgres 56) are already claimed by #6417
   >   (`feat/data-w3-kv-jsonb`), and taking 59/57 would leave this branch's
   >   ladder non-contiguous.
   > - **One engine call per batch (L1).** All partitions of a batch are
   >   written by ONE `writeParquet` call; if it fails, each partition is
   >   retried alone to find the bad one. The lease is renewed before EACH
   >   partition's upload, not only between batches.
   > - **Teardown wins (M4).** After the uploads and before the stamp, the
   >   exporter re-reads which tenants still own the batch's rows
   >   (`analyticsOutboxTenantsPresent`). Tenant teardown deletes the rows by
   >   `tenant_id`, so a tenant torn down meanwhile owns none: its late file is
   >   deleted, not stamped (`analytics_export_tenant_gone`). A teardown that
   >   lands between that check and the stamp can still leave one file; the
   >   purge hook (D8) is the backstop on the next teardown pass, and ANA-7's
   >   retention sweep the final one.
6. **State** in `__app_meta` `analytics_export_state`: last export time, last
   batch id, totals, last error. Data Health reads it.
7. **Retention of the queue (ADR 1186 D6).** At most once an hour, exported
   rows older than `OPENWOP_ANALYTICS_OUTBOX_RETAIN_DAYS` (default 7) are
   deleted, 5,000 per pass. There is no index on `exported_at`; the delete
   scans the (bounded) table. Fine at the D6 cap; an index is a later
   migration if measurement says so.

   > **CORRECTED (review M7):** one prune pass now deletes 5,000-row pages
   > while a page comes back full, inside `OPENWOP_ANALYTICS_PRUNE_BUDGET_MS`
   > (10 s), so an expired backlog drains in one pass rather than 5,000 rows
   > an hour. The partial index on `exported_at` is **deferred**, not added:
   > this change adds no migration (see the M2 note above for why), and the
   > table stays bounded by the D6 cap. Measure the prune's scan time on a
   > full table before adding it.

> **CORRECTED (review H2) — `auto` exports only to a durable store.** The
> first cut exported to `./data/analytics` whenever no blob backend was set.
> On a Postgres install (Cloud Run) that directory is the container's own
> disk: rows were stamped exported and the files vanished at the next
> restart, i.e. silent loss. `resolveAnalyticsStorePlan` now says whether the
> store is durable: an explicit `OPENWOP_ANALYTICS_DIR`, a durable blob
> adapter, or a SQLite install (the files share the database file's disk) are
> durable; the default directory on a Postgres install is not. In `auto` mode
> a tick with no durable store returns `no-durable-store` and marks and prunes
> nothing; `OPENWOP_ANALYTICS_EXPORT=on` is the operator's explicit "export
> there anyway". Data Health reports `store-ephemeral` (attention) with the
> store's kind and location.
>
> **The anon→user fold race (review L6).** The fold re-keys only rows still
> in the queue; a fold that runs while a batch holding those rows is between
> its read and its stamp leaves them exported under the anonymous tenant,
> exactly as a fold after the hold does, and they are re-keyed by the same
> partition rewrite (D8).

**At least once, and why that is enough.** Rows are READ, not claimed, and
stamped only after the upload. Every way the stamp can fail to follow an
upload — a crash, a database error, a lost lease while a peer re-reads the
same rows — produces the same rows in a second part file. Each Parquet row
carries:

| Column | Meaning |
|---|---|
| `event_id` | the outbox row id |
| `dedupe_key` | the event's own identity (`run-events:<eventId>`, `behavioral:<tenant>:<eventId>`, … ADR 1186 D4). **The dedupe key.** |
| `tenant_id`, `subject_ref`, `event_type`, `source` | as in the outbox |
| `occurred_at` | UTC `TIMESTAMP` |
| `properties` | JSON text, the ADR 1186 D1 summary (no payloads, no PII fields) |
| `batch_id`, `outbox_created_at` | provenance |

Every read deduplicates with `DISTINCT ON (dedupe_key)`. We dedupe on
`dedupe_key` rather than `event_id` because it is stable even across a
re-offer of the same event into a new outbox row (the ADR 1186 ANA-2b
reconciler), which `event_id` is not.

**Never in the writers' path.** The writers (ADR 1186) are untouched. The
exporter reads and updates with plain statements on its own timer; a stalled
or broken exporter only grows the backlog, which ADR 1186 D6's cap bounds and
Data Health reports.

**`anon:` tenants wait out the fold (ADR 1186 D7 open question).** The
anon→user fold rewrites `tenant_id` on un-exported rows but cannot reach
files already written. So rows of an `anon:` tenant are left in the queue for
`OPENWOP_ANALYTICS_EXPORT_ANON_HOLD_HOURS` (default 24; 0 disables) after
`created_at` before they are exported. A fold after that leaves the old
events under the anonymous tenant in the files; re-keying them is the same
partition rewrite as erasure (D8).

### D3 — partition layout (`host/analytics/analyticsLayout.ts`)

```
analytics/events/day=YYYY-MM-DD/tenant=<encoded>/part-<batchId>.parquet
```

> **CORRECTED (review M3) — tenant first:**
>
> ```
> analytics/events/tenant=<encoded>/day=YYYY-MM-DD/part-<batchId>.parquet
> ```
>
> A query is one listing of `tenantPrefix(tenantId)` (filtered to the range's
> days by `partFileDayFor`), not one listing per day; tenant teardown is one
> prefix delete. Nothing had been exported in production under the old
> layout, so there is no migration of files.

- `day` is the UTC day of `occurred_at` (when it happened, not when it was
  exported), so a date-range query lists exactly the days it covers.
- `<encoded>` is an **injective** encoding of the tenant id: `[A-Za-z0-9_-]`
  pass through and every other UTF-8 byte becomes `~XX`, `~` included. Two
  tenant ids can never share a directory (`user:a` → `user~3Aa`, `user_a`
  stays `user_a`), and the segment can never hold `/`, `..` or a quote. A
  lossy "sanitize" was rejected because a collision is a tenant leak.
- `<batchId>` is `YYYYMMDDTHHMMSSZ-<12 hex>`: time-sortable, unique per batch.
- Where it lives: `OPENWOP_ANALYTICS_DIR` when set (the evaluation profile, or
  a mounted volume); otherwise the install's durable blob backend
  (`OPENWOP_SURFACE_BLOB=gcs|s3`) under the host root
  `__openwop_analytics__` (the ADR 1168 `__openwop_media_bytes__` pattern),
  i.e. `<prefix>tenants/__openwop_analytics__/analytics/events/…`; otherwise
  `./data/analytics`. The process-local `memory` blob is never used: it loses
  everything on restart.

**Small files.** One file per (day, tenant) per batch means a busy install
writes many small files. Fine for counts at this scale; a compaction pass that
rewrites a closed day's parts into one file is the natural follow-up and uses
the same rewrite machinery as D8.

> **UPDATED 2026-12-03 (ADR 1226 D3):** a second root,
> `analytics/rollups/tenant=<encoded>/day=…/`, holds daily rollups.
> `purgeTenantAnalyticsFiles` and the anon orphan sweep must delete both roots; a ratchet
> test holds the two lists equal.

### D4 — tenant isolation of reads (ANA-8 groundwork; `analyticsQuery.ts`)

Three independent layers, each sufficient on its own for the API shipped here:

1. **The file set is built only from the caller's partitions.** For each day
   in the range the module lists `partitionPrefix(day, tenantId)` and keeps
   only keys that `isPartFileKeyFor(key, day, tenantId)` accepts, so a listing
   that ignores its prefix, or a neighbouring tenant whose id is a prefix of
   this one, cannot add a file.
2. **The engine can open exactly those files.** Each call creates a fresh
   in-memory DuckDB and runs `SET allowed_paths = [<those files>]` then
   `SET enable_external_access = false` before anything else. MEASURED on
   1.5.6: after that, reading a sibling file, writing outside the list,
   re-enabling external access and changing `allowed_paths` all fail. Network
   access and extension autoload/autoinstall are off.
3. **The SQL filters on `tenant_id`** as well.

> **CORRECTED (review M3, L2, H3):** layer 1 is now ONE listing of the
> tenant's prefix, each key re-checked by `partFileDayFor` (which applies
> `isPartFileKeyFor`). Layer 2 adds `SET lock_configuration = true` after the
> two settings, so no later `SET` of any option is accepted. The sandbox
> now has tests against the real engine, through the test seam
> `__openLockedForTests` (the same `openLocked` the engine uses): an
> unlisted `read_parquet` throws; `SET enable_external_access = true` throws
> after the lock; `SET allowed_paths` throws after the lock. They skip when
> the optional package is not installed.

There is no caller-supplied SQL. The API is typed functions; today one:
`eventCountsByTypeAndDay({ tenantId, from, to })` → distinct events per type
per UTC day, at most 366 days and 2,000 part files per call (wider is a 400).

With a blob store, the selected keys are downloaded into a fresh temporary
directory for the one query and deleted afterwards. There is deliberately no
cross-query cache: nothing of one tenant's is left where a later query could
be pointed at it, and on Cloud Run `/tmp` is memory.

> **CORRECTED (review H1) — a query is bounded.** Unbounded, N concurrent
> queries each held a native engine plus a `/tmp` (memory) copy of up to 2,000
> files. Now, in order:
>
> | Bound | Default (env) | Over it |
> |---|---|---|
> | Per-tenant rate, fixed 60 s window (the ANL-7 beacon precedent) | 30/min (`OPENWOP_ANALYTICS_QUERY_TENANT_PER_MIN`, 0 = off) | 429 `rate_limited` + `Retry-After` |
> | Result cache, closed past days only (the range ends ≥ 3 days ago) | 10 min (`OPENWOP_ANALYTICS_QUERY_CACHE_TTL_MS`), 200 entries | served from memory |
> | Process-wide concurrency, refused not queued | 2 (`OPENWOP_ANALYTICS_QUERY_CONCURRENCY`) | 503 `service_unavailable`, `reason: analytics_query_busy`, `Retry-After` |
> | Byte budget, on the listed `sizeBytes` and again on downloaded bytes | 256 MiB (`OPENWOP_ANALYTICS_QUERY_MAX_BYTES`) | 422 `invalid_request`, `reason: analytics_range_too_large` |
> | Download parallelism | 8 | — |
> | Wall-clock deadline over downloads and the engine call | 30 s (`OPENWOP_ANALYTICS_QUERY_TIMEOUT_MS`) | 503, `reason: analytics_query_timeout` |
>
> The concurrency slot is released when the WORK ends, not when the caller
> stops waiting: a timed-out engine call still holds memory until it returns.
> The cache holds only counts (no files), keyed by tenant, and a tenant's
> entries are dropped at teardown.

### D5 — the route

`GET /host/openwop-app/analytics/orgs/:orgId/warehouse/event-counts?from=YYYY-MM-DD&to=YYYY-MM-DD`
→ `{ from, to, files, rows: [{ eventType, day, count }] }`.

Gated exactly like the org's other analytics reads (`authorizeOrgScope` with
the `analytics` toggle, `checkEntitlement`, `workspace:read`). The query is
scoped to the caller's **tenant** (what the outbox is keyed on); the org in
the path is the authorization scope, as for `summary` and `events`. 400
`invalid_request` for a bad or too-wide range; 503 `service_unavailable`
(`reason: analytics_engine_unavailable`) when the engine is absent.
Non-normative; no wire change.

> **CORRECTED (review M1) — tenant-wide authority, not org.** "The org in the
> path is the authorization scope" was a leak: the counts are TENANT-wide,
> so a `workspace:read` member of one org read the activity of every org in
> the tenant. Carrying `org_id` on outbox rows was the alternative, and was
> rejected for now: the only writer today is run events, whose tenant comes
> from the run row inside the append transaction, and a run is not org-keyed,
> so there is no org to carry. The route therefore keeps the org gate AND
> requires tenant-wide admin authority, `requireTenantScope(req,
> 'host:org:manage')` (the scope the CDP event-schema route uses for the same
> tenant-wide reason; a personal workspace's owner passes). When a writer that
> knows the org (behavioral, CDP collect) joins the outbox, an `org_id` column
> and an org-scoped query can relax this. The route also answers 429, 422 and
> the H1 503s above, with `Cache-Control: private, no-store`.

### D6 — Data Health

One new check, `analytics-export`, reported on the cheap pass:

| Code | Status | When |
|---|---|---|
| `engine-unavailable` | info | the optional engine is not installed or would not load |
| `off` | info | `OPENWOP_ANALYTICS_EXPORT=off` |
| `outbox-off` | info | engine present, `OPENWOP_ANALYTICS_OUTBOX` not `on`, nothing pending |
| `behind` | attention | the oldest pending row is older than the anon hold + 1 h |
| `current` | ok | otherwise; params carry `pending` and `lastExportAt` |
| `unreadable` | unknown | the outbox or state could not be read |

The page falls back to the check's English `detail`/`action` for codes it has
no string for; localized strings are a follow-up.

> **CORRECTED (review H2, M2, L3, L4):** two codes added and the order
> changed, so the native engine is loaded only when the answer needs it:
> `off` → `outbox-off` (now from `analyticsOutboxEnabled()`, nothing pending
> and nothing dead-lettered) → **`store-ephemeral`** (attention; `auto` mode
> and no durable store; params `kind`, `location`) → `engine-unavailable` →
> `behind` → **`dead-lettered`** (attention; params `deadLettered`) →
> `current`. Every code is localized on the page (`dhAnalytics*` keys in en,
> es, fr and pt-BR), with page tests for `store-ephemeral` and
> `dead-lettered`.

### D7 — rollback

`OPENWOP_ANALYTICS_EXPORT=off` (an env update, no rebuild) stops the exporter
on the next tick. (Review M2 note: the change still adds no migration; dead
letters are an `exported_at` value an older binary reads as "exported long
ago", so a rollback leaves them out of its queue too.) The files already written are inert: nothing reads them
except the one route. Rows stay in the outbox (bounded by ADR 1186 D6), so
turning it back on resumes where it stopped. Rolling the release back removes
the reader and the exporter; the schema is unchanged (this ADR adds no
migration), so an older binary runs against the same database.

### D8 — retention and erasure of the files (ANA-7, not implemented)

Recorded here so the layout is chosen with them in mind:

- **Tenant teardown** deletes the prefixes `analytics/events/day=*/tenant=<encoded>/`.
  Because `tenant` is a directory, not a column filter, this is a list and a
  delete of whole files.

  > **CORRECTED (review M3, M4) — implemented, one prefix.** Under the
  > tenant-first layout teardown is ONE prefix, `analytics/events/tenant=<encoded>/`.
  > `purgeTenantAnalyticsFiles` is registered as a tenant purge hook
  > (`registerTenantPurgeHook('analytics:parquet-files', …)`), so every
  > teardown lane that runs `purgeTenantHostExt` (account delete, the anon
  > retention sweep) deletes the files and the tenant's cached query results.
  > Hook failures propagate, as for media bytes: an incomplete purge never
  > reports success.
- **Subject erasure** (`(tenant_id, subject_ref)`, the ADR 1186 D7
  obligation) **rewrites partitions**: for each part file of that tenant that
  contains the subject, read it, write a new part with the subject's rows
  removed (`COPY (SELECT * FROM read_parquet(f) WHERE subject_ref <> $1) TO f'`),
  upload the replacement, then delete the original. The rewrite is
  idempotent and safe to retry part by part. An erasure manifest (subject,
  tenant, request time) lets a later export of a row re-offered by the
  ANA-2b reconciler be filtered too.
- **Retention of files** is the same rewrite at day granularity: delete whole
  `day=` prefixes older than the window.

> **IMPLEMENTED 2026-12-26 (ANA-7b): subject erasure of the files.**
> `eraseAnalyticsFilesSubject` with its access-export mirror
> `exportAnalyticsFilesSubject` (`host/analytics/analyticsExporter.ts`), and two
> optional engine methods, `rewriteWithoutSubjects` and `selectSubjectRows`.
> Where it departs from the sketch above:
> - **The replacement gets a NEW key, not the same one.** The kept rows go to a
>   new part file under a fresh batch id, then the original is deleted. Writing
>   over `f` would leave no original to retry from if the upload failed halfway.
>   A crash between upload and delete leaves both files, and the read dedupe on
>   `dedupe_key` hides the overlap; the next run finishes the job. A file that
>   held only the subject's rows is deleted with no replacement, and a day left
>   with no part files loses its rollups too. A day that kept files is rebuilt by
>   the rollup builder, because its fingerprint changed.
> - **It holds the EXPORT lease, under a holder of its own.** Without that, an
>   export batch that had already read the subject's rows could upload them after
>   the files were checked. Under the lease it first deletes the subject's pending
>   outbox rows (ANA-7a's delete; whichever eraser runs second finds none), so no
>   later batch can put them back either. It waits at most 30 s for the lease and
>   for an engine slot, then fails by name and can be re-run.
> - **Matching is ANA-7a's:** exact `subject_ref` values from the key's prefixed
>   forms (`analyticsSubjectRefs`), this tenant only (`coalesce(tenant_id = $t AND
>   subject_ref IN (…), false)`, so a NULL ref is kept).
> - **The SQL names its columns.** `SELECT *` over these paths picks up DuckDB's
>   hive-style `tenant=`/`day=` columns, so it would change the file's schema.
> - **Failure is loud.** If files exist and the engine is missing, both the eraser
>   and the export throw; neither reports an empty success.
> - **The erasure manifest is NOT built:** nothing re-offers rows yet. Only the
>   ANA-2b reconciler (ADR 1186, planned) would, and it must skip erased subjects
>   when it is built.
>
> Witness: cases E1–E4 in `test/adr1192-analytics-parquet.test.ts` (real engine).
> **Retention of files is still open.**

Until ANA-7 lands, run events are the only writer (ADR 1186 D7), and their
rows carry `run:<runId>` subjects, no PII, and no payloads.

> **CORRECTED (review M4) — tenant ids are personal data.** A `user:` or
> `anon:` tenant id identifies one person (or one browser), and it is in
> every file's path and in the `tenant_id` column. So the files ARE personal
> data even with `run:` subjects. Tenant teardown deletes them (above);
> otherwise they are **retained until ANA-7** lands file retention. A
> subject-access export does not include them yet.

> **UPDATED 2026-12-03 (ADR 1226 D3):** after an erasure rewrite or a retention delete of
> a day's part files, that day's rollups are rebuilt or deleted with it. Rollups hold no
> subject rows.

## Phases

| Phase | Scope | State |
|---|---|---|
| ANA-3 | Exporter: lease, batch, partition, upload, mark-after-upload, state, queue retention | implemented: `host/analytics/analyticsExporter.ts`, `analyticsLayout.ts`, `analyticsFileStore.ts`; storage methods on both adapters |
| ANA-4 | Embedded engine + typed query + route + Data Health | implemented: `host/analytics/analyticsEngine.ts`, `analyticsQuery.ts`, the `warehouse/event-counts` route, the `analytics-export` check |
| — | Witness | `test/adr1192-analytics-parquet.test.ts`, `test/adr1192-analytics-route.test.ts` — **written, not yet run** (see below) |
| Review | Every finding on #6424 (H1–H3, M1–M7, L1–L7) | implemented; tests written, not yet run (§ "Review corrections") |
| Follow-up | Measure the image delta (after the musl prune); compaction of small files; the `exported_at` index if a prune measures slow | planned |
| ANA-7 | Erasure and retention of the files (D8) | outbox half (ANA-7a, ADR 1186) implemented 2026-12-26; subject erasure of the files (ANA-7b) implemented 2026-12-26 (D8 note); retention of files planned |

**Test status (review H3).** Added and NOT yet run, for the same reason as
below: the real-engine sandbox (an unlisted `read_parquet`, re-enabling
external access and widening `allowed_paths` all throw after the lock; skip
without the package); the route (toggle off → 404, bad range → 400, engine
missing → 503, over-concurrency → 503 with `Retry-After`, a good read → 200);
the blob store against the memory blob surface (list with sizes, download,
byte budget, deadline, prefix delete, the purge hook); lease contention
(a live foreign lease skips, a malformed one is taken); `maybePrune`
(multi-page drain, once an hour, dead letters kept); dead-lettering; keyset
paging past a poison row; the late-file delete; `no-durable-store`; and the
query bounds (busy, rate, deadline, cache).

**Test status.** The test file covers partitioning, mark-after-upload (a
failed upload and a failed stamp both leave rows pending), dedupe on read
(real engine), tenant scoping (a leaky listing and a foreign file handed to
the real engine), and clean degradation without the engine. It was written
while a peer's merge train held the machine's shared heavy slot, during which
no test may run, so it has NOT been executed. The SQL it exercises was
checked by hand against `@duckdb/node-api` 1.5.6 on darwin-arm64 (write,
dedupe read, the `allowed_paths` lock). Run it before relying on this ADR,
and record the result here.

## Open questions

- [ ] The real runtime-image size delta (D1), and whether to prune the musl binding.
- [ ] Default batch size, interval and anon hold, once a real export rate is measured.
- [ ] Whether a Postgres install should claim with `FOR UPDATE SKIP LOCKED` instead of the single lease, if one exporter cannot keep up.

## Review corrections (#6424)

Each finding, where it is answered, and the code that carries it.

| Finding | Where | Code |
|---|---|---|
| H1 unbounded query fan-out | D4 note | `analyticsQuery.ts` (rate, cache, concurrency, budget, deadline), `analyticsFileStore.ts` (`mapBounded`, 8 downloads, budget and deadline in `withLocalFiles`), route 429/422/503 |
| H2 export to a non-durable store | D2 note, D6 note | `resolveAnalyticsStorePlan`, tick outcome `no-durable-store`, Data Health `store-ephemeral` |
| H3 sandbox untested | D4 note, test status | `__openLockedForTests`; `adr1192-analytics-parquet.test.ts`, `adr1192-analytics-route.test.ts` |
| M1 org scope | D5 note | `requireTenantScope(req, 'host:org:manage')` on the route |
| M2 poison rows | D2 note | keyset `after`, `analytics_export_attempts`, `ANALYTICS_DEAD_LETTER_AT`, `backlog.deadLettered` |
| M3 layout | D3 note | `tenantPrefix`, `partitionPrefix`, `partFileDayFor` |
| M4 teardown and personal data | D2 note, D8 notes | `analyticsOutboxTenantsPresent`, late-file delete, `purgeTenantAnalyticsFiles` purge hook |
| M5 duplicate musl binding | D1 note | `Dockerfile` runtime stage, same `RUN` |
| M6 lockfile root record | — | `package-lock.json` regenerated with `npm@10.9.8 install --package-lock-only --ignore-scripts` |
| M7 prune throughput | D2 note | `maybePrune` loop under `OPENWOP_ANALYTICS_PRUNE_BUDGET_MS`; index deferred |
| L1 lease and engine calls | D2 note | renew per partition; one `writeParquet` per batch |
| L2 engine settings | D1 note, D4 note | `lock_configuration = true`, `analyticsEngineMemory` |
| L3 Data Health loads the engine | D1 note | `analyticsExportCheck` order |
| L4 i18n | D6 note | `DataHealthPage.tsx`, `dhAnalytics*` in en/es/fr/pt-BR |
| L5 COUNT on the idle path | D2 | `hasPendingAnalyticsOutbox` (`SELECT 1 … LIMIT 1`) |
| L6 fold race | D2 note | — |
| L7 lease cast | — | `parseLease` |

## Grade corrections (2026-11-29, Wave 3 grade fixes B)

> **CORRECTED 2026-11-29.** The end-of-wave grade (DATA-ASSESSMENT PQ-1..7,
> GEN-W3-9; workflows W3WF-1; UX DH3-7) found the points below. The
> decisions above stand; these correct how they were carried out. Tests are
> in `test/adr1192-analytics-grade-fixes.test.ts` and
> `test/adr1192-analytics-parquet.test.ts`, written and not run (the shared
> heavy slot was held).

| Finding | Correction | Code |
|---|---|---|
| PQ-1 (blocker, privacy) anon-era files survive account deletion | The anon→user fold (`routes/migrate.ts`) purges the anon tenant's files right after `reassignTenant`, best effort (a failure is logged as `analytics_fold_purge_failed`, never a failed sign-in). The anon analytics are lost; privacy is not. Pending outbox rows are kept: the fold re-keyed them to the user. A daily sweep, `sweepOrphanAnalyticsPrefixes`, purges `tenant=anon…` prefixes with no run and no hostext anchor whose newest day is older than `OPENWOP_ANON_TENANT_RETENTION_DAYS`. It runs only when that lifecycle is on, so orphans left by folds before this fix on an install with it off are reached only by PROBE-19. `OPENWOP_ANALYTICS_ORPHAN_SWEEP=off` turns the sweep off. | `migrate.ts`, `analyticsExporter.ts` |
| PQ-2 / W3WF-1 unnamed worker | `runUnderWorkerContract(…, { job: 'analytics-export' })`, so the `adr1189-worker-job-names` ratchet passes and the tenant-context counters name the job. | `startAnalyticsExporter` |
| PQ-3 OOM on a 512 MiB container | One process-wide engine slot shared by queries and the exporter (`tryAcquireAnalyticsEngineSlot`). Defaults: query concurrency 1 (was 2), 64 MiB of files (was 256 MiB), 128MB of engine memory (was 256MB). A tick that cannot take the slot returns `engine-busy` and waits for the next tick. Not derived from `/sys/fs/cgroup/memory.max`: the fixed defaults fit the smallest supported container, and the knobs raise them. | `analyticsEngine.ts`, `analyticsQuery.ts`, `runAnalyticsExportTick` |
| PQ-4 Data Health at `info` while the outbox grows | `engine-unavailable` is `attention` when the outbox is on and rows are pending. Lag is measured on the oldest NON-anon pending row (new optional backlog field `oldestNonAnonCreatedAt`) against 2 × the export interval; anon rows count as behind only past the hold plus 2 × the interval. A last error from the last max(2 × interval, 1 h) rides as `params.lastError` on `behind`, `dead-lettered` and `current` (DH3-7). | `data-health/service.ts`, both adapters |
| PQ-5 purge order and old locations | `purgeTenantAnalyticsFiles` deletes the tenant's outbox rows FIRST (new optional `deleteAnalyticsOutboxForTenant`), then the prefix, so a mid-batch exporter finds the tenant gone at its M4 re-check. The exporter remembers each store location it exported to (`storeLocations` in the export state, at most 10); a purge reaches every remembered local directory. A remembered blob location other than the current one is logged as `analytics_purge_location_unreachable`. The anon teardown's step order in `retentionSweepDaemon.ts` is not changed here (another branch owns that file); deleting rows first inside the hook closes the late-file window on its own. | `analyticsExporter.ts` |
| PQ-6 vacuous real-engine tests | With `OPENWOP_ANALYTICS_ENGINE_REQUIRED=1` (or `OPENWOP_REQUIRE_DUCKDB=1`) the real-engine suites run without the binding and fail, and an explicit "engine present" test fails. The early `return` in each real-engine test is now a thrown error. A Postgres keyset parity case is NOT added (needs the live DSN lane). | `adr1192-analytics-parquet.test.ts` |
| PQ-7 | `hasPendingAnalyticsOutbox({ anonHeldBefore })` applies the anon hold, so held rows alone never load the engine. The image build smokes DuckDB in the install layer. The smoke database has `memory_limit = 16MB`. `OPENWOP_ANALYTICS_DIR` holding `*`, `?` or `[` is refused (DuckDB reads them as a glob). | adapters, `Dockerfile`, `analyticsEngine.ts`, `analyticsFileStore.ts` |
| GEN-W3-9 random part-file names | Each partition's file is named after its own rows (`batchIdFor`: the first row's `created_at` and a hash of the row ids), so a re-export after a failed stamp overwrites the same key. Reads still deduplicate on `dedupe_key`. | `analyticsLayout.ts`, `exportAnalyticsBatch` |
