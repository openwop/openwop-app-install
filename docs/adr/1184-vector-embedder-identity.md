# ADR 1184 — Every vector records its embedder, and a query never compares vectors from different embedders

Status: Accepted (P1 implemented on `feat/data-w3-embedder-id`; P3 / VEC-4 implemented on `feat/data-w3-vector-hnsw`; production takes both on the next deploy, no env change)

Date: 2026-11-28

Plan: Data A+ plan, Wave 3 / WS13, step **VEC-2**. Later steps VEC-3, VEC-4 and VEC-6
are the phases below.

## Context

Two vectors are only comparable when the same model produced them at the same width.
`host.db.vector` stored `{id, vector, metadata}` and nothing else, so nothing in the
store knew which model produced a row.

- **Width mismatch is already refused, but only on pgvector.** Its column is
  `vector(N)` (`OPENWOP_VECTOR_PG_DIM`), so a wrong-width upsert or query fails with
  `vector_dim_mismatch`. The memory and durable backends take any width, and their
  `cosine` silently truncates to the shorter vector.
- **Model mismatch at the same width was never refused, on any backend.** A query
  embedded by model A ranked rows written by model B as if the numbers meant the same
  thing. The answer is ranked noise that looks like a result. It is not an error, and
  nothing logs it.
- **The KB guards this one level up, not in the store.** ADR 0351/0398/0904 sign each
  collection's namespace (`vectorSignature` / `activeSignature`, which contain mode,
  model, width, enrichment and chunker version) and wipe and rebuild on a mismatch. A
  reindex builds into a new namespace (`#<sig>`) and flips. That is sound for the KB,
  but it is only a convention. Subject memory (`subjectMemory.ts`) and the product index
  (`discovery/productEmbeddingIndex.ts`) have no signature, and the store itself would
  accept any mix.

What identifies the embedder today:

| Producer | Embedder | Identity available |
|---|---|---|
| KB, local mode | `embedText` (feature hashing) | `LOCAL_EMBEDDING_MODEL` (`local-hash-v1`) + `effectiveEmbedDims()` |
| KB, provider mode / reindex | `HeadlessEmbedder` (BYOK, or the operator's Vertex arm) | `provider`, `model`, `embedVersion` (ADR 0904 D2), `funding` (`host`/`byok`), width |
| Subject memory | `embedText` | as local |
| Product index | `embedText` | as local |
| Packs (`core.openwop.rag`, `core.db.vector-*`) | whatever the pack used | nothing: the RFC 0018 surface has no field for it |

## Decision

### D1 — The identity: `<provider>:<model>@<dim>[#<version>]`

`host/vector/embedderIdentity.ts` `formatEmbedderId` builds it:

- `provider`: the provider NAME (`local`, `openai`, `google`, `cohere`). The operator
  arm is `host-<provider>` (ADR 0904 D1 / architect A8: Vertex and BYOK Gemini share a
  model id, and the namespace signature already tells them apart, so the vector does
  too).
- `model`: the model name the vectors came from.
- `dim`: the width.
- `version`: the ADR 0904 D2 `embedVersion`, when the provider's document-side vectors
  changed under an unchanged model id.

Examples: `local:local-hash-v1@256`, `openai:text-embedding-3-small@1536`,
`google:gemini-embedding-001@768#q1`.

It is built from names and a number only. It never contains a credential, a key
reference (`credentialRef`), or a tenant id, so it is safe to store on every row and to
log. A component with a space or a non-ASCII character is percent-encoded, so a model
name cannot make the id invalid. `readEmbedderId` accepts 1–256 printable ASCII
characters without spaces, and anything else fails with `vector_embedder_id_invalid`.

Enrichment and the chunker version are deliberately NOT part of the id. They change
which text was embedded, not the vector space. The KB namespace signature still covers
them.

**Alternatives weighed.** (a) A hash of the full embedder config: opaque in logs and in
the database, and it would include things that do not change the space. (b) The KB
signature verbatim: it mixes in enrichment and chunker version, and only the KB has one.
(c) Separate `provider` / `model` / `dim` columns: more DDL for no extra power, since
the store only ever compares for equality.

### D2 — Every upsert carries the id, and the call stamps the row

`host.db.vector` `upsert` takes an optional top-level `embedderId`, and every backend
stores it on each row it writes:

- **memory / durable:** an `embedderId` field on the stored entry. The stored row is
  rebuilt as `{id, vector, metadata, embedderId?}`, so a per-item `embedderId` sent by a
  caller is ignored. The call's value is the only one trusted.
- **pgvector:** a nullable `embedder_id text` column, written by `upsertSql` (`$6`) and
  re-stamped on conflict (`embedder_id = EXCLUDED.embedder_id`), so a re-embed under the
  same id upgrades the row in place.

### D3 — A query carries the querying embedder's id, and compares only matching rows

`query` takes the same optional `embedderId`. All three backends apply one rule
(`selectComparable` for the JSON-row backends, the same predicate in SQL for pgvector):

1. A row stamped with an id is returned **only** to a query carrying the **same** id.
2. A **legacy** row (no id) is returned to a stamped query **only while the namespace
   holds no stamped row at all**. This is the migration window. The first stamped write
   to a namespace closes it for that namespace.
3. A query **without** an id (a legacy caller, such as a pack) sees legacy rows only. It
   never sees a stamped row, because "unknown" is not a match for a known embedder.
4. A stamped query returns `reembedNeeded: true` when the namespace holds any row it
   cannot vouch for (legacy rows, or another embedder's rows). The field is absent
   otherwise, and a legacy query never gets it.

A mismatch therefore never compares silently. Width mismatch stays fatal on pgvector
(unchanged). A model mismatch at the same width now filters the rows out, on every
backend, and raises the re-embed signal.

**Why legacy rows are served at all (rule 2), and why the window is per namespace and
closes on ANY stamped row.** Before this ADR every row was legacy. Hiding all legacy
rows at deploy would empty every persisted namespace (pgvector, durable) until it was
rebuilt: an outage of recall, not a safety gain. Serving them forever would keep the
cross-model hazard this ADR exists to remove. The window serves them only until the
namespace has evidence of a known embedder.

We weighed closing the window on a row stamped with the *querying* embedder instead of
on any stamped row. That is more permissive: it would keep comparing A's queries with
legacy rows after B had started writing to the namespace, and those legacy rows could
well be B's. Any stamped row means the namespace has started moving to a known
embedder, so from then on legacy rows are hidden from everyone. The cost is that a
partially re-stamped namespace serves only its stamped rows until it is complete. Every
host writer below rewrites a whole namespace (or re-indexes it) on its first use after
deploy, so that window is short.

**Why `reembedNeeded` rather than an error.** A stranded legacy or foreign row is a
maintenance condition, not a fault in the request. The query still answers correctly
for the rows it can vouch for. The signal is what VEC-6's re-embed job will consume.

### D4 — pgvector: the column, the index, and one statement

The adapter owns its DDL. The table can live on a separate `OPENWOP_VECTOR_PG_DSN`, and
`registerPgVectorAdapter` already runs `CREATE TABLE IF NOT EXISTS` at first use. So the
upgrade lives there, NOT in `storage/postgres/schema.ts`, and it has no SQLite twin: the
SQLite/default lane stores vectors as JSON rows in the KV store, where the field is just
a key. The "Postgres and SQLite in lockstep" rule is satisfied vacuously, because no
storage-schema migration was added.

- `createTableSql` now includes `embedder_id text` for a new table.
- `embedderColumnUpgradeSql` runs on every boot, after the dimension check:
  `ALTER TABLE … ADD COLUMN IF NOT EXISTS embedder_id text` (nullable, no default, so it
  is a catalog-only change that does not rewrite the table), then
  `CREATE INDEX IF NOT EXISTS <table>_embedder_idx ON <table> (tenant, namespace, embedder_id)`.
  Both are idempotent. Existing rows stay NULL, which makes them the legacy rows of D3.
  The index build is a one-time, non-concurrent build. It is a B-tree over three short
  text columns, and the ADR 0871 gauge shows the production table is small. If the
  table ever grows past what a boot-time build should hold, switch this to
  `CREATE INDEX CONCURRENTLY` with an `indisvalid` repair. That is recorded as open
  question 2.

  > **CORRECTED 2026-11-28 (PR review, before merge) — the boot-time DDL above could
  > crash-loop the service, and is replaced by D4a.** The vector pool runs with
  > `statement_timeout` = `OPENWOP_VECTOR_PG_STATEMENT_TIMEOUT_MS` (30 s) at size 1 in
  > production, `getRunner` memoizes a failed first attempt, and `verifyPgVectorBackend`
  > exits the process on it. A plain `CREATE INDEX` on a large existing table (or an
  > `ALTER` queued for ACCESS EXCLUSIVE behind a long scan from the previous revision)
  > runs past 30 s, is cancelled, the process exits, and every boot repeats it. Even when
  > it finished in time, a non-concurrent build blocks every upsert for its duration.
  > "The table is small" was a reason to expect it to work, not a guard.
  > `embedderColumnUpgradeSql` is gone; `embedderColumnSql` and `embedderIndexSql` replace it. Open question 2
  > is answered by D4a, not deferred.

### D4a — The upgrade never blocks or loops the boot (review correction)

- **The column: catalog check, then a bounded lock wait** (`ensureEmbedderColumn`).
  Boot first reads `pg_attribute`. A table that already has the column takes no table
  lock at all, so every boot after the first one is immune to a held lock (pinned live:
  boot completes while another session holds ACCESS EXCLUSIVE). Only when the column
  is missing does it run the `ALTER` on one pool client under
  `SET lock_timeout = OPENWOP_VECTOR_PG_DDL_LOCK_TIMEOUT_MS` (default 3000), retried
  `OPENWOP_VECTOR_PG_DDL_ATTEMPTS` times (default 3) with a
  `OPENWOP_VECTOR_PG_DDL_BACKOFF_MS` pause (default 2000). The short timeout also bounds
  how long readers queue behind the waiting `ALTER`, since a waiting ACCESS EXCLUSIVE
  request blocks every later lock request on the table.

  If the lock never comes, boot fails in bounded time (about 13 s at the defaults) with
  `pgvector_embedder_column_blocked`. The message names the table, says the previous
  revision keeps serving, and gives the operator's next step: the `pg_blocking_pids`
  query to find the blocker, or the `ALTER` to run by hand in a quiet moment. The new
  revision fails its startup probe, so Cloud Run never shifts traffic to it.

  **We rejected serving without the column.** The adapter cannot run D3 without
  `embedder_id`. Writing and reading without the embedder filter would bring back
  exactly the cross-model comparison this ADR removes, silently. A failed rollout that
  says why is the safe outcome. A process that keeps restarting with a clear log line
  every ~13 s, while the old revision serves, is a rollout failure, not an outage.

- **The index: CONCURRENTLY, after boot, never fatal** (`ensureEmbedderIndex`).
  Once the runner is ready, `registerPgVectorAdapter` starts the build in the
  background. Boot does not await it. It first reads `pg_index` on the pool. When the
  index is already valid, nothing else happens. Otherwise it opens ONE dedicated
  connection: the production pool runs at 1, and holding the pool's only client for a
  long build would stall every vector operation. On that connection:
  1. `SET statement_timeout = 0` (this session only), and
     `SET lock_timeout = OPENWOP_VECTOR_PG_INDEX_LOCK_TIMEOUT_MS` (default 60000). The
     lock timeout bounds the wait for SHARE UPDATE EXCLUSIVE (behind a VACUUM or other
     DDL), not the build itself.
  2. `pg_try_advisory_lock(hashtext('openwop:embedder_idx:<index>'))`. Only the instance
     that holds it builds. Another instance returns `busy`. This matters because an index
     still being built reads `indisvalid = false` too, and a second instance must never
     drop it as "invalid" while it is being built. A dead builder's session ends, which
     releases the lock.
  3. If `pg_index` shows the index INVALID (a cancelled or crashed concurrent build left
     it), it is dropped with `DROP INDEX CONCURRENTLY IF EXISTS` and rebuilt.
  4. `CREATE INDEX CONCURRENTLY IF NOT EXISTS <table>_embedder_idx ON <table> (tenant, namespace, embedder_id)`,
     then re-checks `indisvalid`.

  Any failure logs `pgvector_embedder_index_deferred` (with the pre-build command) and
  the next boot retries. `OPENWOP_VECTOR_PG_EMBEDDER_INDEX=off` skips the build, for an
  operator who builds it by hand. The extra connection exists only while the index is
  missing, at most once per process. Gate 5 (`pool × maxScale + tags × pool ≤ max − 3`)
  keeps its 3-connection margin for it.

  **Operator pre-build** (as migration 54 does), before deploying onto a large table:

  ```sql
  ALTER TABLE host_vectors ADD COLUMN IF NOT EXISTS embedder_id text;  -- catalog-only; needs a brief ACCESS EXCLUSIVE
  CREATE INDEX CONCURRENTLY IF NOT EXISTS host_vectors_embedder_idx
    ON host_vectors (tenant, namespace, embedder_id);
  -- If a cancelled build left it INVALID:
  --   SELECT indisvalid FROM pg_index WHERE indexrelid = 'host_vectors_embedder_idx'::regclass;
  --   DROP INDEX CONCURRENTLY host_vectors_embedder_idx;  then re-run the CREATE.
  ```

  Boot then finds both and does nothing.

- **Is the index needed at all?** The reviewer asked whether the counts CTE would scan
  the `(tenant, namespace)` PK range anyway. MEASURED on the local Postgres 15 +
  pgvector 0.8.7 fixture: 200k rows, 1000 per namespace, a third each legacy / A / B,
  `vector(64)`, after `VACUUM ANALYZE`, `EXPLAIN (ANALYZE, BUFFERS)` of `nearestSql`:

  | | counts CTE | lateral scan | total buffers | time (custom plan) |
  |---|---|---|---|---|
  | PK only | bitmap heap scan, 1009 buffers | bitmap heap scan of all 1000 rows, filter removes 667 | 2018 | 3.3 ms |
  | with the index | **index-only scan, 4 buffers** (0 heap fetches) | BitmapOr over `embedder_id = $5` and `IS NULL`, 667 heap pages | 675 | 1.7 ms |

  So the plan does use it, and both halves benefit. The counts never touch the heap.
  The lateral scan reads only its own embedder's rows, plus legacy rows. In steady state
  (one embedder per namespace) the lateral scan still reads every row, but the counts
  stay index-only, which roughly halves the heap reads. **Kept**, as an optimisation
  only: correctness never depends on it, so a deferred build costs speed, not isolation
  (pinned live: queries filter by embedder with the build deferred).

- `nearestSql` is ONE statement: a CTE counts the namespace's legacy rows, stamped rows
  and rows not from `$5`, and a `LEFT JOIN LATERAL` runs the nearest-neighbour scan with
  the D3 predicate:

  ```sql
  AND (embedder_id = $5::text OR (embedder_id IS NULL AND ($5::text IS NULL OR st.stamped = 0)))
  ```

  One statement means the counts and the matches read the same snapshot, and the
  production pool (size 1) pays one round trip, not two. Both scans carry
  `tenant = $2 AND namespace = $3`. The literal is pinned in `pgvector-vector.test.ts`.

  > **CORRECTED 2026-11-28 (VEC-4, D7):** that single `OR` predicate is why no partial
  > index could ever serve the lateral scan: the planner cannot prove
  > `embedder_id = $5 OR (embedder_id IS NULL AND …)` implies `embedder_id = '<id>'`.
  > Measured, it always planned a bitmap scan + sort. The lateral is now three branches
  > (ANN / exact / legacy) with the same D3 rule; D7 has the statement and why.

### D5 — Producers thread the id; no producer leaks a secret

- **KB** (`kbService.ts`): the KB's private `vectorSurface()` wrapper now *requires*
  `embedderId` on `upsert` and `query` (a TypeScript-required field), so no KB write
  lands unstamped and no KB query compares across embedders. The sites are: local
  hydrate and inline ingest (`localEmbedderId(dims)`), provider hydrate and the reindex
  drain (`providerEmbedderId(embedder, dims)`, which uses the provider name, model,
  `embedVersion` and `funding`, never `credentialRef`), and search (the id of whichever
  embedder produced the query vector, set beside it). On `reembedNeeded` the KB logs
  `kb_vector_reembed_needed` once per namespace per process **and drops that
  collection's `hydrated` marker (grade-data VEC-2, 2026-11-28), so the next search
  re-hydrates the namespace stamped** instead of serving it as whole. Once per namespace
  per process, like the log: a row the hydrate does not own (another embedder's) keeps
  raising the flag and must not trigger a re-hydrate on every search. Migration is automatic:
  the process-local `hydrated` map is empty after a deploy, so the first search of each
  collection rebuilds its namespace in full, stamped. Local mode re-embeds for free, and
  provider mode reads the durable per-chunk vector cache, so this costs CPU, not provider
  spend (as with the KB-1 namespace move).
- **Subject memory** (`subjectMemory.ts`): writes and recall carry
  `localEmbedderId(effectiveEmbedDims())`. Notes are written once and never rebuilt, so
  after the first stamped write to a scope its older notes would drop out of recall. So
  on `reembedNeeded` the recall path re-indexes the scope from its durable rows once per
  scope per process (local hash, CPU only), then asks again. Legacy rows whose durable
  row is gone stay unstamped and are never compared again.

  > **CORRECTED 2026-11-28 (PR review):** "never compared again" was true, but those
  > rows kept the scope's `reembedNeeded` raised, so the once-per-process re-index ran
  > again on every cold start, forever. After the re-index, `sweepStrayLegacyVectors`
  > now deletes the scope's legacy vectors with no memory row. It pages them with an
  > unstamped query, which by D3 rule 3 sees legacy rows only. It skips any id that has
  > a memory row, never touches a stamped row, and the surface scopes it to the tenant
  > and namespace. It is bounded to 20 pages of 500, and it also runs for a scope with
  > no memory rows at all. The scope converges: the next process finds nothing to
  > trigger on. One residual: a legacy write from the previous revision during a deploy
  > overlap, for a memory row created after the list, can be swept. That memory row
  > persists, and recall regains it on the next re-index.

  > **CORRECTED 2026-11-28 (/grade-data VEC-1, blocker — data loss):** the correction
  > above built the re-stamp AND the sweep's keep-set from `listMemoryEntries`, which
  > returns at most 500 rows (`MEMORY_HARD_MAX`) and drops expired ones, while a scope
  > holds up to 2000 (`MEMORY_SCOPE_HARD_CAP`). In a scope over 500 rows the vectors of
  > live rows 501–2000 were not re-stamped, were not in the keep-set, and were
  > PERMANENTLY deleted; nothing re-indexes a memory row, so they left recall for good.
  > Now both read `readWholeMemoryScope` (`inMemorySurfaces.ts`): every row, no limit,
  > no TTL filter. The store holds a scope as one record, so one read is the whole
  > scope. It FAILS CLOSED: it throws on a malformed ref, and on a store that cannot
  > prove the read is whole (the new optional `MemoryScopeStore.readScopeExact`; the
  > durable store reports a corrupt record as `complete:false`, where `getRows` answers
  > `[]` — an empty keep-set would have swept every vector). A throw ends the re-index
  > with nothing deleted. The sweep also re-reads the whole scope right before every
  > delete page (a point check), so a vector is deleted only when its memory row is
  > absent at delete time; that also closes the deploy-overlap residual named above.
  > Expired rows are re-stamped and kept: expiry is not the sweep's decision.
- **Product index** (`productEmbeddingIndex.ts`): rebuild and query carry
  `localEmbedderId(effectiveEmbedDims())`. The first search per process after deploy
  rebuilds the org's catalog stamped (the existing TTL path). Rows of products that have
  since become inactive stay legacy and are hidden, which is correct.

  > **CORRECTED 2026-11-28 (/grade-data GEN-W3-5):** hidden, but never deleted: an
  > inactive or deleted product's vector stayed in the namespace for good. The rebuild
  > now deletes the vectors of the inactive products it walks past, and a new keyed
  > `onProductDeleted('discovery-embeddings', …)` handler (`registerProductEmbeddingCleanup`,
  > wired in discovery's `registerRoutes`) deletes a deleted product's vector. Its own
  > slot, so a failed ref prune cannot skip it. Query-time intersection with the live
  > set stays the backstop for a vector a failed delete leaves behind.
- **Packs** pass no id and keep working on unstamped rows in their own run-prefixed
  namespaces (ADR 0998). Because pack namespaces never hold host-stamped rows, nothing
  they could read changes. A pack *may* pass `embedderId`, which only narrows what it
  sees in its own namespace. Stamping pack writes properly needs the pack to know its
  embedder. That is open question 1, not this ADR.

### D6 — No wire change, no RFC

This is host-internal. `embedderId` is an optional, non-normative argument on this
host's `host.db.vector` backends, and `reembedNeeded` is an optional result field that
appears only for a caller that sent an id. Neither is part of the RFC 0018 surface
contract, no capability is advertised, no run event or endpoint changes, and the packs'
calls are byte-identical. Per CLAUDE.md § "A spec change needs an RFC", no RFC is
needed. If packs are later given a normative embedder field (open question 1), THAT
needs an RFC 0018 revision in `../openwop`.

### D7 — VEC-4: one partial HNSW index for this install's embedder, used only where it is correct

**The index.** `ensureHnswIndex` builds, for ONE embedder id:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS <table>_hnsw_<sha256(id)[0:10]>
  ON <table> USING hnsw (embedding vector_cosine_ops) WHERE embedder_id = '<id>';
```

- **Opclass `vector_cosine_ops`**, because `nearestSql` orders by `<=>` (cosine distance).
  An `l2` or `ip` index would never be chosen for this query.
- **Partial on the embedder**, so one graph holds one model's vectors at one width and an
  ANN walk can never cross embedders (D3 holds structurally, not only by filter).
- **The name** carries a hash of the id, not the id (ids hold `:`, `@`, `#`). A table name
  over 47 characters is refused, because the name would pass Postgres's 63-byte limit and
  be truncated silently. The id reaches the DDL as a literal (DDL takes no bind
  parameters): `readEmbedderId`'s printable-ASCII rule, `'` doubled, a backslash refused.
- **Width and version.** pgvector's HNSW takes at most 2000 dimensions for `vector`, and
  filtered ANN needs `hnsw.iterative_scan` (pgvector ≥ 0.8.0). Outside either, the outcome
  is `unsupported` and every query stays exact. Production runs 0.8.5 (ADR 0871); the
  local fixture runs 0.8.7.

**Which embedder.** Only the install's CURRENT embedder, never every historical one:
`OPENWOP_VECTOR_PG_HNSW_EMBEDDER_ID` when set; otherwise the most common non-null
`embedder_id` in `pg_stats` (the planner's whole-table sample, no scan); otherwise, on a
table never analysed, the most common id among at most 50,000 stamped rows. Rows of
other embedders (a previous model, a second provider) are served exactly. An index left
for an embedder that is no longer current is not dropped automatically: that is the
re-embed job's call (P4, VEC-6), and it is listed as open question 4.

**When it is built: a trigger, because the index has a write cost.** `OPENWOP_VECTOR_PG_HNSW`:

- `auto` (default): build only once one (tenant, namespace) holds at least
  `OPENWOP_VECTOR_PG_HNSW_MIN_ROWS` (default 10,000) rows of that embedder
  (`hnswTriggerSql`, on the dedicated connection). Otherwise the outcome is `below-trigger`
  and the next boot looks again.
- `on`: build regardless of size.
- `off`: never build, never use one (queries send `HNSW_EXACT_ONLY`), no session options.
  (Corrected 2026-11-29: no mode sends session options now; see "Session settings".)

MEASURED (64 dimensions, a 72,000-row graph): inserting 2000 rows of the indexed embedder
took 3571 ms; 2000 rows of an unindexed one took 41 ms. That is about 1.8 ms per row, so
a KB hydrate of 1000 chunks would take about 2 s longer. Production holds no namespace
anywhere near 10,000 rows (ADR 0871), so in production `auto` builds nothing today and
the query plans are unchanged.

**How it is built: exactly the D4a recipe.** It runs in the background after the
embedder B-tree task settles, so at most ONE extra connection is open at a time, and boot
never awaits it (`pgVectorHnswIndexTask()`). It uses a dedicated `pg.Client`, never the
pool's only client: choosing the embedder and the trigger can scan. The session uses
`statement_timeout = OPENWOP_VECTOR_PG_INDEX_BUILD_TIMEOUT_MS` (30 min) and
`lock_timeout = OPENWOP_VECTOR_PG_INDEX_LOCK_TIMEOUT_MS`. The builder takes
`pg_try_advisory_lock(hashtext('openwop:hnsw_idx:<table>'), 1184)` (per TABLE, taken
before the embedder is chosen; the two-key form since the 2026-11-29 grade fix HNSW-6),
and another instance gets `busy` and drops nothing. An INVALID index is dropped `CONCURRENTLY` and rebuilt. Any
failure logs `pgvector_hnsw_index_deferred` and returns `deferred`, never thrown. The
task is cleared if it ever rejects (the #3056 detached-latch rule). The B-tree and HNSW
builds share one helper (`ensureConcurrentIndex`), so the two recipes cannot drift. Build
time MEASURED: 23.1 s for 72,000 random 64-d rows (maintenance_work_mem 256 MB), and
12.0 s for 72,000 clustered rows at the default 64 MB. At the default, pgvector reported
that the graph no longer fit in memory after 67,086 tuples. An operator pre-building a
large index should raise `maintenance_work_mem` in that session.

> **CORRECTED 2026-11-29 (grade fixes B, HNSW-1..6).** The lock-key text above
> said `openwop:hnsw_idx:<index>`; the key has been per table since the review
> (MEDIUM-1), and is now fixed in place. The other fixes:
> - **HNSW-1.** A live backoff used to keep an INVALID index for 24 h while
>   every write still maintained it (about 1.8 ms a row). `ensureHnswIndex` now
>   drops an INVALID index (`pgvector_hnsw_index_invalid_dropped`) BEFORE it
>   checks the backoff, and a timed-out build records its backoff only after
>   its `DROP INDEX CONCURRENTLY` succeeded. A failed drop records nothing, so
>   the next boot drops and retries.
> - **HNSW-2.** An operator's manual pre-build takes no advisory lock, and its
>   index reads as INVALID while it runs. Before any drop, both helpers check
>   `pg_stat_progress_create_index` for that index name and return `busy` if a
>   build is running. A failed read of the view is treated as "not building"
>   (the behaviour before the check).
> - **HNSW-3.** A trigger scan cancelled by its short timeout is caught on its
>   own: it logs `pgvector_hnsw_trigger_timeout` with the hint
>   `OPENWOP_VECTOR_PG_HNSW=on`, writes a `trigger_timeout` backoff row, and
>   defers. Before, a large table timed out on every boot and `auto` never built.
> - **HNSW-4.** Readiness was one boolean set once per process, so an instance
>   that got `busy` or `below-trigger` stayed exact until it restarted. The
>   adapter now keeps the set of VALID `<table>_hnsw_*` indexes (a catalog
>   read). A query that finds none for its embedder re-reads the catalog in the
>   background, at most once per `OPENWOP_VECTOR_PG_HNSW_RECHECK_MS` (default
>   10 minutes).
> - **HNSW-5.** Readiness is per embedder (`annReady(embedderId)`): the index
>   is partial on one embedder id, so a query by another embedder never takes
>   the ANN branch. The stats read compares `tablename = lower($1)`. Before an
>   index under our name is reported `present`, its `pg_get_indexdef` must show
>   `USING hnsw`, `vector_cosine_ops` and our embedder literal; otherwise the
>   outcome is the new `mismatch` (logged, never dropped automatically). The
>   backoff table is now created in boot DDL (best effort; the build still
>   creates it on demand). It is NOT schema-qualified: the vector table itself
>   resolves through `search_path`, and the backoff table follows it.
> - **HNSW-6.** The advisory lock is the two-key form, class 1184
>   (`pg_try_advisory_lock(hashtext($1), 1184)`), which lives in a different
>   key space from `pgSqlRuntime`'s one-bigint locks. During a rolling deploy an
>   old revision (one-key) and a new one (two-key) do not exclude each other;
>   `CREATE INDEX CONCURRENTLY IF NOT EXISTS` makes the second build a no-op or
>   a typed failure that defers. The "any failure is deferred" test now fails
>   every step of a full build in turn, not only the first `SET`.
> Tests: `test/pgvector-hnsw.test.ts`, written and not run (the shared heavy
> slot was held).

> **CORRECTED 2026-11-29 (PR #6415 review, MEDIUM-1):** three changes to the build.
> (1) **The advisory lock comes first.** It is now per table
> (`hnswLockKey`: `openwop:hnsw_idx:<table>`), taken before choosing the embedder and
> before the trigger scan, so a second instance gets `busy` without scanning anything.
> The build reuses the held lock. (2) **Choosing the embedder and the trigger scan run
> under a short timeout**: each in its own transaction with
> `SET LOCAL statement_timeout = OPENWOP_VECTOR_PG_HNSW_TRIGGER_TIMEOUT_MS` (default
> 30 s). A scan that hits it rolls back and returns `deferred`. (3) **A timed-out build
> backs off.** When `CREATE INDEX CONCURRENTLY` is cancelled by its statement timeout
> (SQLSTATE `57014`), the INVALID index it left is dropped `CONCURRENTLY` at once, not
> at the next boot, because every write keeps maintaining it until then. The build then
> writes a row to `openwop_vector_index_backoff` (`index_name`, `until`, `reason`; no
> tenant data; the table is created on the first timeout only). Until `until`
> (`OPENWOP_VECTOR_PG_HNSW_BACKOFF_HOURS`, default 24), the outcome is `backoff` and
> nothing is built, so a table too large for the build timeout no longer costs 30
> minutes of I/O on every boot. An operator retries sooner by deleting the row. Only a
> timeout records a backoff: any other failure stays `deferred` and retries next boot.
> The build session also sets `maintenance_work_mem`
> (`OPENWOP_VECTOR_PG_HNSW_MAINTENANCE_WORK_MEM`, default `256MB`, accepted only as
> `<n>kB|MB|GB`), following the measurement above. A refusal is logged and the build
> goes ahead at the server default.

**The query: three branches, because the old one could not use any partial index.**
`nearestSql` keeps ONE statement and the D3 rule. The counts CTE adds `mine` (rows of
`$5`), and the lateral is:

1. **ANN**: `embedder_id = $5 AND tenant = $2 AND namespace = $3 AND st.mine >= $6`,
   `ORDER BY embedding <=> $1`. The bare equality is what lets the planner prove the
   partial predicate. That works because node-pg's parameterised queries are unnamed
   statements, custom-planned with `$5` bound (pinned live through the registered
   adapter, below).
2. **exact**: the same rows when `st.mine < $6`, `ORDER BY (embedding <=> $1) + 0`. The
   `+ 0` makes the order unservable by any index.
3. **legacy**: `embedder_id IS NULL AND ($5 IS NULL OR st.stamped = 0)`, exact.

`$6` is `OPENWOP_VECTOR_PG_HNSW_MIN_ROWS`, or `HNSW_EXACT_ONLY` (2^31 − 1) when HNSW is
off. One-time filters on the counts mean only one of branches 1 and 2 ever executes.

**Why the threshold, and why the planner is not trusted to choose.** MEASURED on local
Postgres 15.20 + pgvector 0.8.7, `vector(64)`, 80,000 rows: 20,000 spread over
5 tenants × 2 namespaces (A 60 % / B 30 % / C 10 %), plus one namespace `big/kb` holding
60,000 rows of A. Partial HNSW on A (72,000 rows), `VACUUM ANALYZE`:

| shape | `big/kb` (60k of A) | `t1/n0` (1,200 of A) |
|---|---|---|
| old single predicate | bitmap OR + sort, never HNSW: 41.3 ms | bitmap + sort: 1.9 ms, exact |
| branches, no threshold | **HNSW**: 10.7 ms (lateral 2.6 ms) | **HNSW, 2 rows returned instead of 10** |
| final (threshold 10,000) | HNSW branch executed | exact branch; HNSW "never executed" |

Left to itself, pgvector 0.8.7's cost model walks the graph even for a namespace that is
1.7 % of the index. Forcing that small namespace through HNSW, over 50 random queries:
recall@10 was **0.104 with iterative scans off, and all 50 pages came back short**. With
`relaxed_order` it was 0.858, at 3.4 ms against 1.9 ms exact. With `strict_order` it was
0.416, at 5.2 ms. So a small namespace is always exact, and HNSW is used only where it
pays.

**Session settings.** When HNSW is not `off`, the vector pool's connections start with
`-c hnsw.iterative_scan=relaxed_order -c hnsw.ef_search=<OPENWOP_VECTOR_PG_HNSW_EF_SEARCH, default 100, max 1000>`.
These are appended to any `options` the DSN carries. Iterative scans keep walking until
`topK` rows pass the tenant/namespace filter. `relaxed_order` is safe because the outer
`ORDER BY score` re-sorts. A session option replaces `SET LOCAL`: the pool runs one
statement per round trip, and a transaction per query would cost three more.

> **CORRECTED 2026-11-29 (PR #6415 review, HIGH-3 and LOW-3): the session option is
> gone, and the settings are `SET LOCAL` on the ANN branch only.** The paragraph above
> was wrong about the cost that matters. With the default `auto`, EVERY install's vector
> pool sent an `options` startup parameter, including installs that would never build an
> index. Connection poolers such as PgBouncer refuse it
> (`unsupported startup parameter: options`) unless the operator lists it in
> `ignore_startup_parameters`. That would have broken every vector query on upgrade.
> Separately, node-pg lets a DSN's own `?options=` override the config's, so a DSN that
> carried one silently dropped the HNSW settings.
>
> Now the pool has no `options`, and the DSN is passed through untouched. The ANN
> statement runs on a checked-out client as `BEGIN; SET LOCAL hnsw.iterative_scan =
> relaxed_order; SET LOCAL hnsw.ef_search = <n>` (one simple-protocol round trip), the
> query, and `COMMIT`. That is two extra round trips, paid only when all three hold:
> - this boot's build task ended `present` or `built`, which also proves pgvector ≥ 0.8.0,
>   so the `hnsw.*` names are accepted;
> - the query carries an embedder id;
> - an earlier query in this process saw the namespace at or over
>   `OPENWOP_VECTOR_PG_HNSW_MIN_ROWS` rows of that embedder.
>
> The size comes from the `mine` count every query already returns, kept in a bounded
> in-process map (10,000 entries, oldest evicted first). Otherwise `$6` is
> `HNSW_EXACT_ONLY` and the query is the same single round trip as before, so the ANN
> branch can never run without iterative scans. Two costs follow. The first query of a
> large namespace in each process is exact. And an instance that booted while the index
> was missing or being built elsewhere (`busy`, `below-trigger`, `backoff`) stays exact
> until its next boot. Both are correct answers, just slower. `SET LOCAL` lasts one
> transaction, so it is safe under PgBouncer's transaction pooling. The short-page
> re-ask runs exact, outside the transaction.
>
> **Pooler caveat that remains:** the pool still sets `statement_timeout` (ADR 0871),
> which node-pg sends as a startup parameter too. A PgBouncer in front of the vector DSN
> needs `ignore_startup_parameters = statement_timeout` (or a direct connection). That
> predates VEC-4 and is not changed here.

**Recall, MEASURED** (`big/kb`, final shape, iterative `relaxed_order`, against exact top-10):

| data | ef_search 40 | 100 (default) | 200 | 400 |
|---|---|---|---|---|
| clustered (200 centres, ±0.125 noise), 100 queries | 0.962 (8.6 ms vs 41.6 exact) | **0.990** (8.5 vs 41.6) | 0.997 (10.2 vs 49.9) | — |
| uniform random (the worst case for any graph index), 100 then 50 queries | 0.475 | 0.676 | 0.820 | 0.970 (16.7 vs 48.2) |

Real embeddings cluster, so the default is 100: same latency as 40, recall 0.99 on
clustered data. Uniform noise is not a realistic embedding, but it is the bound: an
operator whose data behaves like it should raise `ef_search` or stay exact
(`OPENWOP_VECTOR_PG_HNSW=off`). About 8 ms of the ANN latency above is the counts CTE
(an index-only scan of the namespace's 60,000 B-tree entries), which still grows with
the namespace. That is open question 5.

**Never a short page.** If the ANN branch ran (`mine ≥ $6`) and returned fewer than
`min(topK, mine)` rows, the adapter logs `vector_ann_short` and asks again once with
`HNSW_EXACT_ONLY`. That can happen when a filtered walk hits `hnsw.max_scan_tuples`
first. Approximation may cost recall, never completeness.

**No wire change.** As D6: host-internal, no RFC.

## Phases

| Phase | Plan step | Scope | Status |
|---|---|---|---|
| **P1** | **VEC-2** | D1–D6 (+ D4a after review): the id on every row, the query filter with the migration window, the `reembedNeeded` signal, the pgvector column (bounded lock wait) and concurrent background index, KB, subject memory (with the stray-legacy sweep) and product index threaded | **implemented** (this PR) |
| P2 | VEC-3 | Persisted vectors on the default lane: the KB re-derives vectors on boot from documents or the vec cache. With the id stored on every row, a persisted row can be trusted across restarts without that re-derivation, and a stamp mismatch is the rebuild trigger. | planned |
| **P3** | **VEC-4** | D7: one partial HNSW index (cosine) for the install's current embedder, built in the background exactly as D4a (`auto` once a namespace reaches 10,000 rows; `on`; `off`). The lateral is split into ANN / exact / legacy branches so the planner can use it, with a size threshold, iterative scans, `ef_search` 100, and an exact re-ask for a short page. | **implemented** (`feat/data-w3-vector-hnsw`) |
| P4 | VEC-6 | A re-embed job: consume `reembedNeeded` (and a per-namespace legacy/foreign count from the same CTE) to re-embed or GC stranded rows in the background, so no namespace depends on a first read to heal. | planned |

> **UPDATED 2026-12-03 (ADR 1225 D6):** the Data A+ plan's VEC-4 asked for an index per
> dimension with a partial index per embedder. D7's single partial index for the current
> embedder is what stands; ADR 1225 records why. ADR 1225 D5 also adds a
> `dense-unavailable` adapter state for a missing extension, which P2 (persisted vectors)
> and P4 (re-embed) must treat as "vectors missing", not as "no documents".

## Tests

| Test | Pins |
|---|---|
| `test/vector-embedder-identity.test.ts` | id format and validation; `selectComparable`; the memory and durable backends (same-width A/B isolation, call-stamps-row, legacy window open, closed and healed, legacy query sees legacy only, malformed id rejected); pgvector DDL, upsert and nearest pins; KB wiring (a recording adapter asserts that every KB upsert and query carries `local:local-hash-v1@256`). Sabotage-witnessed: the window rule loosened reds 3; the KB query's id removed reds the wiring case. |
| `test/pgvector-embedder-identity-live.test.ts` | Against real pgvector 0.8.7 (local Postgres 15 fixture via `OPENWOP_PGVECTOR_EMBEDDER_TEST_DSN`, or a testcontainer): A never sees B at the same width; the stamp is on the row; the legacy window; legacy query; restamp on conflict; counts are tenant-scoped; a pre-1184 table upgrades idempotently (twice) with its row kept and served as legacy. Sabotage-witnessed: the predicate loosened reds 2 of 4. |
| `test/pgvector-embedder-identity-live.test.ts` § "upgrade at boot" (D4a) | Through the REAL `registerPgVectorAdapter` + `verifyPgVectorBackend`, pool size 1: a pre-existing 5000-row table gains the column, then the index builds CONCURRENTLY in the background (`built`, `indisvalid`), queries filter by embedder, and the next boot reports `present`. An ACCESS SHARE lock held through every attempt fails boot in under 5 s with the operator message, starts no index build, and the next boot recovers. With the column present, boot completes while another session holds ACCESS EXCLUSIVE, the index build is `deferred`, queries stay correct, and the next boot builds it. An INVALID index (a failed `CONCURRENTLY` build) is dropped and rebuilt, and a second builder that does not hold the advisory lock backs off (`busy`) without dropping it. Sabotage-witnessed: removing the catalog pre-check reds the ACCESS EXCLUSIVE case. |
| `test/adr0867-storage-engine-boot-checks.test.ts` | Boot DDL order, including the column under `SET lock_timeout`, and no plain `CREATE INDEX … ON host_vectors` on the boot path. (The P1 commit had left this test red: it still expected the lexical DDL at index 3.) |
| `test/vector-embedder-identity.test.ts` § "subject memory" | The re-index restamps the memory rows and deletes stray legacy vectors, so `reembedNeeded` clears. A scope holding only strays is emptied. Another embedder's rows, another scope and another tenant are untouched. Sabotage-witnessed: skipping the sweep reds both. |
| `test/vector-embedder-identity.test.ts` § "grade-data VEC-1" | A scope of 600 memory rows (over the 500-row read cap), every vector legacy, plus one orphan: after the re-index all 600 are stamped and the orphan is gone. A scope read that throws, and a durable scope record that is corrupt, each delete nothing (live and orphan legacy vectors all survive). Sabotage-witnessed: building the read from `listMemoryEntries` again reds all three. |
| `test/pgvector-embedder-identity-live.test.ts` § "grade-data VEC-1" | The 600-row case over real pgvector 0.8.7 through the registered adapter: 600 rows stamped, no row deleted but the orphan. |
| `test/vector-embedder-identity.test.ts` § "grade-data VEC-2" | A legacy row in a hydrated KB namespace: the flagged search drops the marker, the next search re-upserts the namespace, and the one after does not (once per process). Sabotage-witnessed: removing the marker drop reds it. |
| `test/vector-embedder-identity.test.ts` § "GEN-W3-5" | A deactivated product's vector is deleted by the rebuild, a deleted product's by the seam handler. Sabotage-witnessed: dropping the inactive delete reds it. |
| `test/pgvector-vector.test.ts` | Updated exact SQL pins (every scan tenant-scoped; VEC-4's three branches). |
| `test/pgvector-hnsw.test.ts` (VEC-4) | The index DDL (cosine opclass, partial predicate, CONCURRENTLY), the name (stable per id, ≤ 63 bytes, a long table refused), the literal (quotes doubled, backslash refused), the version gate, the env config and session options, the build's decision ladder (no-embedder, stats then sample, below-trigger, on, present, busy without a drop, invalid dropped and rebuilt, failure deferred), and the query's `$6` and short-page re-ask. |
| `test/pgvector-hnsw-live.test.ts` (VEC-4) | Against real pgvector 0.8.7, 20,000 rows of `vector(32)` (one 12,000-row clustered namespace of A, 5 tenants × 2 namespaces of A/B/C), threshold 2,000. Through the REAL `registerPgVectorAdapter` (pool size 1): boot returns (8 ms) while the build is still pending, then the build finishes (2.5 s after the B-tree); only A is indexed, `vector_cosine_ops`, and the next boot reports `present`. `EXPLAIN ANALYZE` (node-pg, unnamed statement) runs the HNSW scan for `big/kb`, shows it never executed for a small namespace or under `HNSW_EXACT_ONLY`, and leaves B's query without it. A query through the registered adapter moves the index's `idx_scan`. Recall@10 against exact is **0.986** over 50 queries, with no short page (floor 0.95). Small namespaces return exactly the exact answer, and another tenant gets nothing from `big`'s graph. A second builder holding no advisory lock gets `busy`, then builds once it is released. `off` builds nothing and stays exact; `auto` below the trigger reports `below-trigger`. Sabotage-witnessed: dropping the `+ 0` reds the small-namespace exactness; putting the `OR` predicate back on the ANN branch reds the plan and `idx_scan` cases. |
| KB, memory and reindex tests | The direct store probes now query with the embedder id the rows were written with. Without it they would see only legacy rows, and the "after purge → 0" probes would pass vacuously. |

## Open questions

1. **Pack-written vectors.** Should RFC 0018 grow a normative embedder field so packs
   stamp their rows? That needs an RFC in `../openwop`. Until then pack rows are legacy
   in pack-only namespaces, which D3 handles.
2. ~~**Index build on a large table.**~~ **Resolved by D4a** (review): the index is
   always built `CONCURRENTLY`, after boot, never fatally, with the invalid-index repair.
3. ~~**Two instances racing the first boot's `CREATE INDEX IF NOT EXISTS`.**~~
   **Resolved by D4a** for the embedder index: the advisory lock makes one instance the
   builder, and a failure on the other is non-fatal anyway. Two instances racing the
   `ADD COLUMN` serialise on the table lock, and `IF NOT EXISTS` makes the second a
   no-op. The `CREATE TABLE IF NOT EXISTS` and lexical-index exposure is unchanged and
   out of scope.
4. **HNSW indexes for a previous embedder (VEC-4).** After a model switch, the old
   embedder's partial HNSW index keeps its write cost on any rows still written with that
   id, and its space. D7 builds only for the current embedder and drops nothing. Dropping
   a stale one belongs with the re-embed job (P4, VEC-6), which knows when a namespace has
   moved off it.
5. **The counts CTE grows with the namespace (VEC-4).** In the D7 measurement it is about
   8 of the ANN path's 8.5 ms at 60,000 rows: an index-only scan, but O(namespace). At a
   million rows it would dominate. Options: run the counts only on the first query per
   namespace per process (D3 needs them for the window and `reembedNeeded`), or keep them
   in a per-namespace summary the re-embed job maintains. That waits for a namespace that
   large; the ADR 0871 gauge reports one.
