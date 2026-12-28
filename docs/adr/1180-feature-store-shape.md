# ADR 1180 — The feature store's shape: `host_ext_kv` expand/contract

Status: Accepted (2026-11-28). P2 implemented in the PR that carries this ADR; P3 implemented in its own PR (the D2 implementation record below); P5 implemented in its own PR (the D4 implementation record below); P7 implemented in its own PR (the D5 implementation record below).

Every host-extension feature persists through one table, `host_ext_kv`
(`k TEXT PRIMARY KEY, v TEXT, updated_at TEXT`), mostly through
`DurableCollection` (`host/hostExtPersistence.ts`). This ADR records how that
table grows the columns the feature store needs, without a flag day, on
installs we cannot see. Host-internal: no wire change, no RFC. Wave 3 / WS11
of the Data A+ plan.

## Context

The table is a key and an opaque text value. Everything else a reader needs
is recovered from the key or the JSON on every read:

- **Which collection owns a row.** Keys are `hostext:<name>:<id>`, and
  collection names contain colons (`workflow:ownership`, `access-orgs`, …), so
  the owner cannot be parsed back out of a key. Every per-collection read is a
  `LIKE 'hostext:<name>:%'` prefix scan (mig 31 made that an index range scan).
- **Which tenant owns a row.** Either a `hostextidx:<name>:<tenant>:<id>`
  marker row (GOV-1, only for collections with a `tenantOf`) or a parse of
  the JSON. Teardown, quotas and growth gauges all pay for one or the other.
- **Whether a row changed.** Compare-and-swap compares the whole serialised
  value, so two writers must agree byte for byte on JSON serialisation.
- **When a row expires.** Nowhere: age-out (`kvAgeOut.ts`) re-reads values.

The app ships as immutable releases that operators upgrade themselves and may
skip versions, so any change must reach existing rows by a backfill (ADR 1164)
and may remove an old shape only once that backfill's done-marker is present.

## Decision

Expand/contract, in the order below. Each step is safe on its own: an install
that stops at any step reads and writes correctly.

### D1 — Columns, stamped at write (DOC-2, this PR)

`host_ext_kv` gains four columns, nullable or defaulted so `ADD COLUMN`
rewrites no rows (Postgres mig 54, SQLite mig 56, in lockstep):

| column | type | written by |
|---|---|---|
| `ns` | `TEXT` | the writer: `DurableCollection` stamps its own name |
| `tenant_id` | `TEXT` | the writer, only when it KNOWS the tenant (`tenantOf`) |
| `version` | `BIGINT NOT NULL DEFAULT 0` (SQLite `INTEGER`) | the database, on every write |
| `expires_at` | `TEXT` (ISO-8601, like `updated_at`) | nothing yet |

Indexes: `(ns, tenant_id)` and the partial `(expires_at) WHERE expires_at IS
NOT NULL`.

- `Storage.kvSet` and `Storage.kvCompareAndSwap` gain an optional, additive
  `meta?: KvWriteMeta` (`{ ns?, tenantId?, expiresAt? }`). `putIfAbsent` is
  `kvCompareAndSwap(key, null, …)`, so it is covered.
- **A write without a meta field keeps the stored value**
  (`COALESCE(EXCLUDED.ns, host_ext_kv.ns)`). The many raw `kvSet` callers
  (age-out stamping, adoption, retenant) therefore never erase a
  collection's stamp. An empty string binds NULL, so it is never stamped.
- **`version` is the database's**: `1` on insert, `host_ext_kv.version + 1`
  on every update, including a raw caller with no meta and a successful CAS.
  A lost CAS writes nothing and bumps nothing. A row that predates the column
  reads `0` until its next write.
- **`tenant_id` is never guessed.** A collection with no `tenantOf` stamps
  `ns` only, even when its JSON carries a `tenantId`. The JSON probe
  (`jsonTenantId`) is for teardown's superset sweep, not for a column that
  will become the source of truth.
- **`hostextidx:` marker rows carry no `ns`** (decision taken here). A marker
  is index scaffolding, not a row of the collection, so `ns = <name>` would
  double-count it in every `(ns, tenant_id)` read, and a distinct value
  (`<name>#idx`) would be a second namespace to retire in Wave 4. Markers
  still get a DB-bumped `version`, like every row.
- **The tenant fold** (`reassignTenant`, both adapters) moves a
  `tenant_id` stamp equal to the source tenant to the destination, carries
  `ns`/`expires_at` on a key move, and bumps `version` on an in-place
  rewrite, so the fold cannot leave a stamp naming the wrong tenant.
- **`host_ext_kv` is excluded from the "tenant tables" introspection**
  (`TENANT_BULK_EXEMPT_TABLES`, `storage/auditTenant.ts`, the one set ADR 1165 added for `audit_log`). Both adapters treat any table
  with a `tenant_id` column as tenant-keyed: teardown (`deleteAllTenantData`)
  runs `DELETE … WHERE tenant_id = ?` and the fold runs `UPDATE … SET
  tenant_id = ?` on each. Adding the column would have silently enrolled
  `host_ext_kv` in both, deleting rows by stamp past `purgeTenantHostExt` and
  its per-collection cascades, and re-stamping the access-control rows the
  fold's own layer deliberately skips. Found while writing P2's fold test (it
  passed even with the fold change sabotaged). D3 revisits this when the
  column becomes the source of truth.
- **Unchanged in this step:** every read (no read returns the columns), CAS
  semantics (still a text compare), the key scheme, and the markers.

### D2 — Backfill `ns` and `tenant_id` (DOC-3, DOC-4)

A backfill on the ADR 1164 runner pages `host_ext_kv` by key and fills NULL
`ns` by **longest-prefix match** against the registered collection names
(`HOSTEXT_COLLECTIONS`, so `hostext:workflow:ownership:x` resolves to
`workflow:ownership`, not `workflow`). Rows that match no registered name stay
NULL and are **counted** in the job's report, never guessed: those are ghost
namespaces for `/grade-data` to classify. `tenant_id` is filled from
`tenantOf(row)` for collections that declare one, else left NULL. The job
records a done-marker; nothing in D3–D6 that depends on complete columns may
ship before checking it.

#### D2 implementation record (P3)

The job is `kv-namespace-stamp` (`host/backfill/kvNamespaceBackfill.ts`),
registered after `listen` beside the ADR 1165 / ADR 1168 jobs, so it appears in
Data Health's conversions list and `scripts/doctor.mjs` like them. Three
optional `Storage` methods carry it, in lockstep on Postgres and SQLite
(`memory://` is SQLite):

- `kvListUnstamped({ after, limit })` — rows with `ns IS NULL`, key byte order
  (the `kvListPage` order), with `v`, `version` and `updated_at`.
- `kvStampBatch(stamps)` — one `UPDATE` (Postgres: `unnest` arrays; SQLite: one
  transaction) per batch.
- `kvCountUnstamped(prefixes)` — the job's `remaining()`: NULL-`ns` rows whose
  key starts with a registered prefix (Postgres `LIKE ANY`; SQLite runs the
  same `kvNamespaceOf` rule the batch uses inside the query).

Decisions taken here:

- **A stamp is not a write: it does NOT bump `version`, and leaves `v` and
  `updated_at` alone.** The value has not changed. CAS still compares text, so
  bumping would not break a swap today, but P5 makes CAS check the version too:
  a backfill that bumped it would turn every concurrent writer's read stale and
  fail swaps that nothing logically contended. `version` counts value changes.
- **Only NULLs are filled.** `ns = COALESCE(ns, $ns)` and the same for
  `tenant_id`, so a stamp a concurrent writer made between the job's read and
  its update always survives.
- **The tenant half is also guarded on the row being unchanged since it was
  read** (`version` and `updated_at` equal to what the job read). `ns` comes
  from the KEY and is right whatever the value holds; `tenant_id` comes from the
  VALUE, so a raw writer that rewrote the row (a fold, say) between read and
  stamp must not have the old value's tenant written onto the new one. A
  refused tenant stamp leaves NULL, never a guess.
- **`tenant_id` is the collection's own `validate` + `tenantOf`** over the
  stored value (`hostExtTenantOfRaw`, a one-function accessor beside the
  registry). An unparseable or invalid value, a throwing extractor or an empty
  id stamps nothing.
- **Unmatched rows are counted, not retried.** The cursor passes every NULL
  row once, so the job ends when it reaches the end. Each pass records
  `stamped`, `withTenant`, `unmatched` (a `hostext:` key no registered
  collection matches) and `nonCollection` (every other key: markers, leases,
  raw kv) in the job's state (`BackfillState.counters`, new and optional on
  the ADR 1164 runner, summed per pass). `remaining()` counts only rows a batch
  WOULD stamp, so unmatched rows neither re-trigger the runner's re-check pass
  nor leave a `backfill_done_with_remainder` warning.
- **Lazy collections.** The registry holds collections constructed in this
  process. A collection built lazily (e.g. `queue:<name>`) that does not exist
  yet when a batch passes its rows leaves them unmatched; their next write
  stamps them. The hazard to watch is a lazily-built name whose colon-PARENT is
  registered: its rows would match the parent and be stamped with the parent's
  name, permanently (the COALESCE never corrects it). The lazily-built
  names found by a grep of `new DurableCollection` inside functions are
  `queue:<name>` (`durableQueue`) and `production:plan` (a demo seed); neither
  `queue` nor `production` is a registered name. P4's read move must re-check
  this before trusting `ns`.

### D3 — `tenant_id` becomes the source of truth (DOC-5, DOC-6)

Once D2's marker is present, tenant-scoped reads (`listForTenantIndexed`,
teardown, quotas, growth gauges) move to `WHERE ns = $1 AND tenant_id = $2`
on the `(ns, tenant_id)` index. The `hostextidx:` markers keep being written
and read as a fallback until the **Wave 4 removal gate**: a measured window
in which the column and the markers agree on every tenant (a gauge, not an
assumption), then the marker writes stop and a cleanup backfill deletes them.

> **UPDATED 2026-12-03 (ADR 1220 D5):** plan CON-4 (marker and row in one transaction) is
> not built. This step is what makes the tenant index atomic with its row. The agreement
> gauge this section requires is ADR 1220 P10.

### D4 — Version-based CAS, phased (DOC-7, DOC-8, DOC-9)

1. **Now (D1):** the database bumps `version`; CAS still compares text.
2. **Next (DOC-8):** CAS takes an optional expected version and checks
   `version = $v AND v = $text`. Both must match, so a caller that passes a
   version gains nothing it could lose, and one that does not behaves as today.
3. **Wave 4 (DOC-9):** once every CAS caller passes a version (a no-growth
   ratchet counts the text-only callers to zero), the text comparison is
   dropped. Serialisation drift then stops being able to fail a swap.

#### D4 implementation record (P5, step 2)

Storage, in lockstep on Postgres and SQLite (`memory://` is SQLite):

- `kvGet(key, onVersion?)` and `kvList(prefix, onVersion?)`: the existing
  SELECT returns one more column (`SELECT v, version …`), and when the caller
  passes `onVersion` it is called with each returned row's version before the
  promise resolves. No second query, and the return types are unchanged.
- `kvCompareAndSwap(key, expected, next, meta?, expectedVersion?)` and
  `kvCompareAndDelete(key, expected, expectedVersion?)`. With a version the
  guard is `WHERE k = $1 AND v = $2 AND version = $3` (Postgres) or the same
  check inside the SQLite transaction. Without it the statement is byte-for-byte
  today's text-only one. `expectedVersion` is ignored for `expected: null`
  (insert-if-absent has no row to compare).
- **Correction to the brief this phase started from:** it proposed separate
  optional `kvGetVersioned` / `kvListVersioned` methods. That was built first
  and turned 79 tests red in 40 files (2 reds in the same files were already
  there on the base). `get()` and `list()` stopped calling `kvGet` / `kvList`,
  so every test double that intercepts those to park a read, inject a fault or
  count scans was bypassed: parked reads timed out, and scan-count tripwires
  (`evid1-…`, `org-delete-cascade-bounded`, `projects-list-scan-costs`, …)
  would have stopped seeing the scans they exist to forbid. A callback on the
  same method keeps every interceptor in the path. A wrapper that forwards its
  arguments forwards the version too. One that answers with its own string
  never calls the callback, and that read falls back to text-only, the safe
  default.

`DurableCollection` (`host/hostExtPersistence.ts`):

- **The public signature is unchanged.** `compareAndSwap(expected, next)` takes
  the expected ROW OBJECT and has 646 call sites in 216 files (grep of
  `src/`, 2026-11-28), so the version travels beside the object instead: a
  module-level `WeakMap<object, { key, version }>` (`READ_VERSIONS`). `get()`,
  `list()` and `listByPrefix()` (and everything built on them:
  `listForTenant`, `listForTenantIndexed`, the CAS loser's re-read) record the
  version their own SELECT returned against the object they hand back.
  `compareAndSwap` and `compareAndDelete` pass that version when `expected` is
  that very object AND the entry's key is the row's key.
- **Why a WeakMap and not a version field on the row.** A field would be
  serialised into `v` by every `put` of a spread copy (`{ ...cur, n }`) and
  would change the text the old compare checks; a hidden symbol would not
  survive the spread either way. The WeakMap retains nothing past the caller's
  own reference and costs one map lookup. It is module-level, not per handle,
  so two handles over one namespace (a legacy view beside the production
  handle) share it; the stored key stops an object lending its version to a
  CAS on a different row.
- **Fallback is text-only, never a guess.** These objects have no entry, so
  a CAS of them compares text only, as before P5: an object the collection
  did not hand out (a spread copy, a JSON round-trip); one handed out by a
  read whose storage reported no version (a wrapper that dropped the
  callback); and a row from `listByPrefixUpTo` / `listByPrefixPage`,
  `listForOrg`, `listContainingText` or a projection. Those paths read
  through `kvListPage` / `kvListContaining`, which do not report the version.
  Extending them is follow-up work for the DOC-9 ratchet. Correctness does not
  need it.
- **The caller's own writes never make its next CAS stale.** `put(item)`
  forgets `item`'s entry (the write bumped the version). A won swap records
  `next` at `expectedVersion + 1` when it was version-guarded, or `1` when it
  was an insert-if-absent; a won text-only swap forgets `next`. Without this, a
  caller that re-puts an object it read and then CASes it would fail against
  nobody.
- **What changes for callers.** A CAS of an object read through the collection
  can now lose where it used to win in exactly one case: some write landed on
  the row between the read and the CAS and the row's text is byte-identical
  again. That includes an idempotent re-put of unchanged text by another
  writer. Every such loss is a real intervening write, and the callers already
  handle a lost swap (re-read and retry, or report the conflict).
- **Correction (review, 2026-11-28): a read's version is ONE-SHOT.** As first
  shipped, an entry stayed on the object until a `put`, so one object reaching
  two callers lent its version to both. The second caller's CAS then lost
  whenever the first one's write left the text unchanged (a same-bytes rewrite)
  but moved the version: a refusal over a read it did not own. Single-flight
  and memo reads do hand one resolved object to several callers (e.g.
  `host/exampleDataSeed.ts` `ensuringByRole`, `host/runProjectAccess.ts`
  `boards`, `host/externalCollaborators.ts` `byTenant`), and the collection
  cannot see that. `compareAndSwap` / `compareAndDelete` now TAKE the entry
  (`takeVersionReadAt`): the first CAS of an object is version-checked, won or
  lost, and every later CAS of the same object compares text only, which is
  the pre-P5 behaviour. There is no single-flight read inside
  `hostExtPersistence.ts` itself (grepped: no in-flight map, no read cache), so
  nothing there needed a clone-on-return. Test: "one object handed to two
  callers (a single-flight read) …" and "the first CAS of a read is still
  version-checked, and consumes it" in the shared spec.
- **The stricter check is kept, and these callers turn ONE lost swap into a
  user-facing conflict with no re-read and retry.** For them, a same-bytes
  rewrite by another writer between their read and their CAS (an idempotent
  re-put, a tenant-fold rewrite) is now a 409 where it used to succeed. Every
  such 409 is a real intervening write, and the window is one request, so this
  is accepted rather than wrapped in retries. The list is a heuristic scan of
  `src/` on 2026-11-28 (a non-null `expected`, a 409 / `'conflict'` / stale
  error within six lines, no retry loop within 40 lines before); it is a lower
  bound, not an inventory. Callers that receive `expected` from their own
  caller (`contentLocales`, `autonomyPolicy/store`) are version-checked only
  when that object came from a collection read.
  - `host/contentLocales.ts:119`, `host/externalCollaborators.ts:694,704`,
    `host/operatorAccess.ts:104`, `host/autonomyPolicy/store.ts:60,161`
  - `features/campaign-ops/`: `changeSetService.ts:161`,
    `requestService.ts:74`, `agentBindingService.ts:166`,
    `assetService.ts:191`, `collaboration/intake.ts:351,493,526`,
    `reports/reportService.ts:197`
  - `features/commerce/quotes.ts:265`,
    `features/campaign-playbooks/contentService.ts:110`,
    `features/territories/entities/quota.ts:129`,
    `features/sharing/sharingService.ts:1497`,
    `features/campaign-intel/utmGovernance.ts:120`,
    `features/campaign-intel/attributionSettings.ts:83`,
    `features/agent-deployments/service.ts:320`
  - `features/sales-commissions/entities/statement.ts:374,491`,
    `features/sales-commissions/entities/plan.ts:241`,
    `features/brand/brandService.ts:552`,
    `features/developer-keys/apiKeyService.ts:535`,
    `features/social-publishing/postService.ts:207,223`,
    `features/campaign-studio/planLinks.ts:63`,
    `features/team-intent-ledger/ledgerStore.ts:288`,
    `features/prompts/promptLibraryService.ts:440`,
    `features/navigation-settings/service.ts:198`,
    `features/proposals/proposalsService.ts:139`,
    `features/dealers/entities/registration.ts:286`
- **Known limit (the open question below).** `version` restarts at 1 after a
  delete, so an ABA across delete + recreate with identical text is still
  guarded by text only: a reader that read the row at version 1 wins a swap
  against the recreated row. P5 keeps the text compare, so this is no worse
  than before; the test pins it so P6 cannot drop the text compare without
  first making the version monotonic.

P5 tests: `test/adr1180-kv-version-cas.test.ts` (SQLite file + `memory://` +
a wrapper that drops the version callback) and `-postgres-live.test.ts` (real
Postgres, gated on `OPENWOP_PG_TEST_DSN`), sharing
`test/_adr1180KvVersionCasSpec.ts`: the version reported by `kvGet` / `kvList`
with the rows unchanged, the storage-level ABA (accepted
text-only, refused with the version), text AND version both required, the
version bumped by exactly one on a guarded swap, compare-and-delete, the
collection ABA through `get()`, `list()` and `listByPrefix()`, an object not
read through the collection falling back to text, the caller's own `put()`,
an indexed collection, an 8-way concurrent race with exactly one winner, and
the delete + recreate limit. Sabotage witness: passing `undefined` instead of
the recorded version in `compareAndSwap` turns the three collection-ABA tests
red in both SQLite lanes.

### D5 — JSONB dual column (DOC-10)

A later step adds `v_json JSONB` (Postgres; SQLite keeps TEXT), written beside
`v`, backfilled, and read only after its marker. `v` stays until a contract
step, per collection, removes the text read.

> **UPDATED 2026-12-03 (ADR 1216 D1):** the TEXT column `v` is never dropped, on either
> backend. The contract steps are P6's text compare (R3) and the per-collection text read
> on Postgres (R4).

#### D5 implementation record (P7, expand only)

Postgres mig 56 / SQLite mig 58, numbered after ADR 1186's mig 55 / 57 (#6409,
which must land first). Reads are unchanged: nothing reads `v_json` yet.

- **Column name `v_json`**, as D5 named it (the brief this phase started from
  said `vj`; the ADR's name was kept). `JSONB`, nullable, no default, so
  `ADD COLUMN` is catalog-only. No index in this step: the read switch adds
  JSONB expression indexes (DOC-6).
- **SQLite adds no column.** Its JSON functions read the TEXT `v` directly
  (`json_extract(v, …)`, and expression indexes on it), so a second TEXT copy
  would double every row's bytes for nothing. Mig 58 is a documented no-op so
  the ladders stay in lockstep, the storage methods below are Postgres-only,
  and the backfill is not registered on SQLite or `memory://`.
- **Every Postgres write that sets `v` sets `v_json`**: `kvSet` (insert and
  upsert), `kvCompareAndSwap` (insert-if-absent, text-only and
  version-checked swaps; `putIfAbsent` rides it), and both tenant-fold writes
  (in-place rewrite and key move). It is REPLACED, never COALESCEd: a stale
  copy of an older value would be wrong, and NULL never is. `kvStampBatch`
  (P3) does not touch it. A lost swap writes nothing.
- **NULL means "no copy"**: a value that is not JSON (raw `kvSet` callers store
  any string) or that `jsonb` refuses. The write never fails because of the
  copy:
  1. Node decides once per write (`storage/kvJsonCopy.ts`
     `kvJsonCopyEligible`): one `JSON.parse` of the already-serialised text (no
     second `JSON.stringify`), and a cheap refusal of the `\u0000` and
     surrogate escapes `JSON.parse` accepts and `jsonb` rejects.
  2. The statement binds a boolean, not the text twice:
     `(CASE WHEN $f::boolean THEN $v::text END)::jsonb`. The CASE yields text
     or NULL before the cast, so a false flag never casts (pg-mem evaluates CASE
     branches eagerly; `$v::text` keeps the parameter typed text, so `v` is
     never stored as jsonb's normalised text).
  3. If Postgres still refuses (`22P02` / `22P05` / `22003` / `54000` /
     `54001`: a number outside `numeric`, a non-UTF-8 database, a jsonb value
     over its size limits, nesting deeper than the stack), the single statement
     wrote nothing and
     runs again with the flag off. Inside the fold's transaction the refusal
     aborts the transaction, so the fold rolls back and re-runs without that
     key's copy (at most 8 keys, then with no copies). No savepoint per row:
     pg-mem cannot parse one, and the common case then pays nothing.

     > **Review correction (2026-11-29):** the list first held only the three
     > `22xxx` codes; `54000` and `54001` were added. It stays a closed list on
     > purpose: a refusal is retried, which is safe only when the statement
     > wrote nothing. After an error whose outcome is unknown (a connection
     > lost after COMMIT was sent), a retried CAS would find its own swap
     > landed and report it as lost.
- **Size cap** (review, 2026-11-29): a value over
  `OPENWOP_KV_JSON_COPY_MAX_BYTES` (default 256 KiB, the host's usual stored-
  value cap; `0` turns the copy off) gets no copy. Writers check it in
  `kvJsonCopyEligible` (UTF-8 bytes); the backfill's fill re-checks it in SQL
  on the row's current value (`octet_length(v) <= $2`), counts such rows as
  `tooLarge`, and `remaining()` leaves them out. NULL stays correct for them.
- **Cost**: one `JSON.parse` per Postgres write, and Postgres parses the text
  a second time for the cast. Values cross the wire once.

  > **Review correction (2026-11-29): the first cost line left out storage and
  > WAL, which are the larger costs.**
  > - Every JSON row is stored **twice**, as text and as jsonb, and a large one
  >   is TOASTed twice. Budget up to ~2x `host_ext_kv`'s size (less for the
  >   capped rows).
  > - Every write that sets `v` is logged to WAL **twice** (both columns).
  > - The backfill rewrites **every row once**: one dead tuple per row until
  >   vacuum, and WAL about the size of the table. The ADR 1164 runner throttles
  >   it (`OPENWOP_BACKFILL_BATCH_SIZE`, default 200 rows;
  >   `OPENWOP_BACKFILL_BATCH_DELAY_MS`, default 250 ms between batches) and can
  >   be paused at runtime, so the WAL is spread out, not one burst.
  > - **Before deploying, check disk headroom** against Data Health's
  >   `tableBytes` for `host_ext_kv`: free space must cover a second copy of the
  >   table plus the backfill's WAL and dead tuples.
- **`version` is unchanged**: a write still bumps it exactly once (the refusal
  retry runs only after a statement that wrote nothing).
- **Stale-copy guard** (review HIGH-4, 2026-11-29). An old binary (a
  superseded revision still serving, or a rollback) writes `v` and never
  `v_json`, which would leave the copy of the OLD value in place for good: the
  backfill fills NULL rows only. Mig 56 therefore installs a `BEFORE UPDATE OF
  v` trigger, `host_ext_kv_vjson_guard`, that sets `v_json` to NULL when `v`
  changes and `v_json` does not. It fires for a plain UPDATE and for the DO
  UPDATE arm of an upsert; the backfill's fill sets only `v_json`, so it never
  fires there, and the backfill refills a cleared row. A new-binary write whose
  new copy equals the old one (the same JSON re-spaced) is cleared too, which
  costs that row its copy until the backfill, never correctness; the CAS paths
  return `v`, so their results are unchanged. pg-mem has no plpgsql, so the
  step skips the guard there (mig 31's pattern: only pg-mem's
  missing-language error is caught; real Postgres throws anything else).
  Verified by hand on Postgres 15.20 and pinned by the live test.

  > **CORRECTED 2026-11-29 (grade fixes B, KVJ-2 / KVJ-3 / KVJ-5 / KVJ-6).**
  > Mig 56 now runs `SET LOCAL lock_timeout = '5s'` before its `ALTER TABLE`
  > (KVJ-2, mig 53's pattern: a contended step rolls back whole and the next
  > boot retries it, instead of queueing every `host_ext_kv` reader and writer
  > behind its ACCESS EXCLUSIVE wait). The trigger is now `… FOR EACH ROW WHEN
  > (OLD.v_json IS NOT NULL) EXECUTE FUNCTION …` (KVJ-3): a row with no copy
  > has nothing to clear, so the function is not called for it. The pg-mem skip
  > now prints a warning instead of returning silently (KVJ-6). Mig 56 is not on
  > `main` yet, so it is amended in place. "Pinned by the live test" was not
  > true when written: the trigger tests had never run (KVJ-5). It is still
  > unrun: this correction adds a `pg_get_triggerdef` assertion for the WHEN
  > clause and was also written without running (the shared heavy slot was
  > held). Treat the trigger as hand-verified only until the live file runs on
  > `OPENWOP_PG_TEST_DSN`.
  >
  > > **CORRECTED 2026-12-25 (KVJ-5 closed): the live file has now run.**
  > > `test/adr1180-kv-json-copy-postgres-live.test.ts` on Postgres 15 (a fresh
  > > local database, `OPENWOP_PG_TEST_DSN`, `main` at `1d86a591c0`): **17/17
  > > passed, 0 skipped**, the trigger's `pg_get_triggerdef` WHEN-clause
  > > assertion included. "Pinned by the live test" is now true.

Backfill `kv-json-copy` (`host/backfill/kvJsonCopyBackfill.ts`, ADR 1164
runner, registered after `kv-namespace-stamp`), with three optional `Storage`
methods (Postgres only):

- `kvListWithoutJsonCopy({ after, limit })`: `v_json IS NULL` rows in key byte
  order, the P3 page shape.
- `kvFillJsonCopyBatch(keys)`: `UPDATE … SET v_json = v::jsonb WHERE k =
  ANY($1) AND v_json IS NULL`. **A copy is not a write**: `v`, `version` and
  `updated_at` are untouched, so no P5 CAS holder goes stale. The cast reads
  the row's CURRENT `v` inside the same statement (under the row lock), so it
  can never copy a value the row no longer holds; unlike P3's tenant half it
  needs no version guard (a guard was built first and a sabotage of it stayed
  green: there is nothing for it to protect). A batch Postgres refuses is
  retried row by row and the refused row stays NULL.
- `kvCountWithoutJsonCopy()`: `remaining()`, NULL rows whose `v` starts with
  `{` or `[` (every `DurableCollection` value). It catches rows an old binary
  writes behind the cursor during a rolling deploy. Scalar JSON is filled but
  not counted; a `{` value that can never be copied (the escapes above) stays
  counted, which costs the runner its one re-check pass and a
  `backfill_done_with_remainder` warning, never a stuck job.
- Counters per pass: `copied`, `notJson`, `skipped` (eligible in Node but
  refused, or filled or rewritten by a writer between read and fill).

> **CORRECTED 2026-11-29 (grade fixes B, KVJ-1 / KVJ-4 / KVJ-6).**
> - **KVJ-1 (was a blocker on installs with large values).** The page above
>   read whole values, including values over the size cap: CAD mesh rows reach
>   4 MB, so a page of 200 could pull about 800 MB, and an out-of-memory crash
>   resumed at the same cursor on every boot. `kvListWithoutJsonCopy` now takes
>   `maxBytes` and filters `AND octet_length(v) <= $3` (Postgres reads the size
>   of a TOASTed value from its pointer). A new optional method,
>   `kvCountJsonCopyTooLarge({ after, upTo, maxBytes })`, counts the left-out
>   rows in the page's own key range, and the job reports them as `tooLarge`.
> - **KVJ-4.** A refused copy is logged: `kv_json_copy_refused { code, bytes }`
>   from `withKvJsonCopy`, and `kv_json_copy_refused_in_fold { code, bytes }`
>   from the fold. Neither carries the key, which can hold a tenant or user id,
>   nor the value. The fold's line used to log the key.
> - **KVJ-6.** `kvCountWithoutJsonCopy` puts `octet_length` first and leaves
>   out the rows the writers' rule refuses for good (a `\u0000` or surrogate
>   escape, matched by `KV_JSON_COPY_REFUSED_ESCAPE_SQL`), so `remaining()` can
>   reach 0 on an install that holds them. A `{` value that does not parse (the
>   numeric overflow) still counts: SQL cannot tell without the cast. The live
>   test's `expectCopyOf` no longer checks against `kvJsonCopyEligible`, the
>   code it tests: it asserts only that a present copy IS the stored value, and
>   each call site pins whether a copy exists with a hard-coded value.

> **DECIDED 2026-11-29 (grade fix W3WF-4) — what the read phase may never
> read from `v_json`.** `jsonb` reorders keys, drops duplicate keys and
> normalises numbers. ADR 0473's approve-what-you-see pins
> `expectedDefinitionHash` over the stored definition, and workflow
> definitions and revisions live in `host_ext_kv`. So **workflow definition
> and revision namespaces always read the TEXT `v`, never `v_json`**:
> `wfreg:` and `hostext:workflow:revision:` (`KV_JSON_COPY_NEVER_READ_PREFIXES`
> in `storage/kvJsonCopy.ts`). The read phase routes every read through
> `kvJsonCopyReadable(key)` and falls back to `v` for those keys. Until it
> lands, `test/adr1180-kv-json-copy-read-guard.test.ts` refuses ANY read of
> `v_json` in `src/` (a SELECT list, a JSON operator, a RETURNING), pins the
> files allowed to mention the column, and pins the prefix list. Run state is
> not in `host_ext_kv`, so it is out of this rule's scope.

**Before the read switch (DOC-6)** the reads must treat a NULL `v_json` on a
row whose `v` is JSON as possible (refused values, oversized values, old-binary
writes after the marker), not assume the column is complete from the marker
alone.

**DOC-6 also depends on a verification sweep** (review HIGH-4). The guard
trigger exists only from mig 56 as amended by the review; a database that ran
an earlier build of this branch could hold stale copies written before it. So
DOC-6 must first run

```sql
UPDATE host_ext_kv SET v_json = NULL
 WHERE v_json IS NOT NULL AND v_json IS DISTINCT FROM v::jsonb;
```

paged in key order like the backfill, and row by row when Postgres refuses a
cast (a row whose `v` no longer casts has a stale copy by definition: clear
it). Then it re-runs `kv-json-copy` and only then switches the reads.

> **UPDATED 2026-12-03 (ADR 1220 D3):** ADR 1220 D3 gates every indexed read on this sweep
> having run.
>
> **BUILT 2026-12-27 (the `kv-json-verify` conversion).** `kvClearStaleJsonCopyBatch`
> (Postgres only) pages the rows that HAVE a copy, keys only, in key order, and
> clears each copy that `IS DISTINCT FROM v::jsonb`. A page Postgres refuses to
> cast is retried row by row, and a row it still refuses is cleared (a stale copy
> by definition). The copy is compared in SQL and never read into the process, so
> the read guard admits the job file as a writer, not a reader. It runs on the
> ADR 1164 runner, registered before `kv-json-copy`, and is listed in
> `releases.next.json`. It does NOT re-run `kv-json-copy`: a cleared row reads
> through the `v_json IS NULL` leg ADR 1220 D3 already requires, and its next
> write copies it again, so the re-copy restores speed, not correctness. ADR
> 1220 P8b gates the Postgres indexed read on this job being done. Tests: a
> stale copy, an uncastable value's copy and a true copy, on real Postgres
> (`adr1180-kv-json-copy-postgres-live`), and a shared contract case. The
> cross-tenant reason is `kv-json-verify` in the ADR 1185 scope map.

P7 tests: `test/adr1180-kv-json-copy.test.ts` (eligibility, the size cap and
its env knob, refusal classifier including `54000` / `54001`, retry helper, SQLite mig 58 adds no column and is re-runnable, the
backfill not registered on SQLite / `memory://`) and
`-postgres-live.test.ts` (real Postgres, gated on `OPENWOP_PG_TEST_DSN`, on a
database of its own): mig 56 shape and re-run; `kvSet` copy with `v` bytes
kept and the copy cleared by a later non-JSON write; NUL escape, lone
surrogate and numeric overflow never failing a write; every CAS shape and a
lost swap; `DurableCollection` put / CAS / putIfAbsent with the P5 ABA still
refused; the fold in place and on a key move, including a refused marker value
(the transaction re-run); the backfill filling old-binary rows without writing
them, resuming after a rebuilt runner, copying what a row holds now after a
concurrent write, and idempotent; review additions: the guard trigger
installed once and re-runnable, an old binary's plain UPDATE and upsert clearing
a copy, a re-spaced CAS cleared with its result unchanged, and the size cap on
the writer and the fill. The review additions were written without being run
(the shared heavy slot was held). Sabotage witnesses (live): dropping
`v_json` from the upsert's update, from the CAS update, the single-statement
retry, or the fold re-run each turns the named tests red.

### D6 — `list()` per collection, behind a ratchet (DOC-11, DOC-12)

`DurableCollection.list()` moves from the `LIKE 'hostext:<name>:%'` prefix
scan to `WHERE ns = $1` one collection at a time, each move gated on D2's
marker. A no-growth ratchet pins the set of collections still on the prefix
scan, so the count can only fall; DOC-12 is that set reaching zero and the
prefix path's removal.

> **DECIDED 2026-12-26 (P8): not built. Measured on `main`, then recorded.**
> The read half bought less than D6 assumed. `host_ext_kv`'s key index is
> `text_pattern_ops`, so `LIKE 'hostext:<name>:%'` is already an index range read
> on Postgres, and SQLite's `kvList` is a key range. A `WHERE ns = $1` read
> serves no row the prefix read does not. What it would add is correctness for
> NESTED names: `list()` on a collection named `a` also returns the rows of a
> collection named `a:b`. The catalog on `main` has 644 namespaces and 11 such
> pairs, under four parents. Each was read:
> - `approval` (six children) has the row validator `isApprovalRow` (#7773),
>   which every child row fails. It needs an approval id, a tenant and a status;
>   delegation, SLA, Teams-preference and index rows each lack one of them.
> - `assistant:commitment` (two index children) has `isCommitmentRow` (COS-1).
> - `canvas` (`:idem`, `:version`): its validator needs `canvasTypeId` and a
>   `state` object, and version rows carry `snapshot` and idem rows no `canvasId`.
> - `proposals` (`:installed-packs`) is only read through `listByPrefix('<tenant>::')`.
>
> So the cure is per parent: a row validator, or tenant-shaped reads only. The
> steward ratchet case 4 (`adr1182-data-catalog-ratchet.test.ts`) pins the 11
> pairs, and a new nesting fails there until its parent is guarded. The
> prefix-scan ratchet D6 describes (DOC-12) is NOT built. Reopen it only if a
> measurement shows the prefix read costing more than an `ns` read would.

## Alternatives considered

- **Parse `ns` from the key.** Impossible in general: collection names
  contain colons and ids may too. A registry match at read time is what D2
  does once, offline, instead of on every read.
- **A table per collection.** The right end state for the large collections,
  but a flag-day migration per feature on installs we cannot see. The columns
  make that move measurable first (`(ns, tenant_id)` counts) and are what a
  later per-collection extraction would copy from.
- **Version bumped by the application.** Every raw `kvSet` caller would have
  to remember to do it, and the ones that forgot would silently break DOC-8.
  The database bumps it in the one upsert, so no caller can miss it.
- **Stamp `ns` on markers with a distinct value.** Rejected in D1: it buys a
  namespace that exists only to be deleted in Wave 4.
- **`ADD COLUMN … DEFAULT` with a backfill in the same migration.** A single
  `UPDATE` of every row inside a boot-time migration is what took a deploy
  down on 2026-09-30 (ADR 0789); backfills belong on the ADR 1164 runner.

## Upgrade safety (P2)

- Postgres: `ADD COLUMN` nullable, or with a constant default, is
  catalog-only on Postgres 11+ (no rewrite). The two `CREATE INDEX`
  statements block writes to `host_ext_kv` for one scan of the table, the
  route mig 49 took; on a very large table an operator can pre-build both
  `CONCURRENTLY` before deploying and the migration's `IF NOT EXISTS` makes
  them no-ops (the statements are in the migration's comment).
- Every statement is `IF NOT EXISTS` (SQLite: `pragma table_info` guards), so
  the step is re-runnable.
- Old binaries against a migrated table keep working: they name only `k`,
  `v`, `updated_at`, and the new columns are nullable or defaulted.
- Old rows read `ns`/`tenant_id`/`expires_at` NULL and `version` 0 until D2.

## Phases

| Phase | Item | Branch / PR | Status |
|---|---|---|---|
| P1 | Measure `host_ext_kv` (rows and bytes per namespace, unmatched prefixes, marker/row agreement) before changing it | `feat/data-w3-kv-measure` (separate PR) | in progress |
| P2 | DOC-2 expand: columns, indexes, write-time stamping, DB-bumped version | `feat/data-w3-kv-columns` (this PR) | implemented |
| P3 | DOC-3/4 backfill `ns`, `tenant_id` on the ADR 1164 runner (`kv-namespace-stamp`) | `feat/data-w3-kv-backfill` (builds on #6391, #6392) | implemented |
| P4 | DOC-5/6 `tenant_id` reads; markers kept until the Wave 4 gate | — | planned |
| P5 | DOC-7/8 CAS checks version AND text (`expectedVersion` on storage CAS; `DurableCollection` passes the version it read) | `feat/data-w3-kv-version-cas` (builds on #6395) | implemented |
| P6 | DOC-9 drop the text compare (Wave 4); needs a monotonic version first | — | planned |
| P7 | DOC-10 JSONB dual column, written beside `v` on Postgres, `kv-json-copy` backfill; SQLite keeps `v` (mig 58 marker) | `feat/data-w3-kv-jsonb` (builds on #6398, after #6409) | implemented |
| P8 | DOC-11/12 `list()` by `ns`, per collection, no-growth ratchet | steward ratchet case 4 | **decided 2026-12-26: not built** (D6 note); the 11 nested names are pinned and each parent is guarded |

> **CORRECTED 2026-12-03 (stale-text audit):** row P1: "in progress" is stale. The
> row-and-byte half of P1 is built and merged: `measureStoreShape`
> (`backend/typescript/src/host/storeShape.ts:37`) reads `Storage.kvNamespaceStats`,
> implemented on Postgres (`storage/postgres/index.ts:4475`) and SQLite
> (`storage/sqlite/index.ts:4054`). It reports rows and bytes per registered namespace and
> groups the `hostext:` keys no registered prefix matches (`storage/storage.ts:211-217`).
> The Data Health deep report carries it as `storeShape`
> (`features/data-health/service.ts:443`). Tests: `test/adr1180-store-shape.test.ts` and
> `-postgres-live.test.ts`. The marker/row agreement half is NOT built: no gauge compares
> the `hostextidx:` markers with `tenant_id`. It is ADR 1220 P10 (the
> `tenant-index-agreement` check), Proposed.

> **UPDATED 2026-12-03 (ADR 1216 D1):** row P6: the TEXT column `v` is never dropped, on
> either backend. The contract steps are P6's text compare (R3) and the per-collection
> text read on Postgres (R4).

> **CORRECTED 2026-11-30 (Wave 3 ruling, finding 6) — this ADR's `DOC-n`
> labels are its own, and most do not match the Data A+ plan's WS11 rows.**
> Matching an ADR row to a plan row by number gives the wrong item. For
> example, this ADR's DOC-6 is a read switch, where the plan's DOC-6 is
> manifest-declared JSONB expression indexes, and this ADR's DOC-10 is the
> JSONB copy, where the plan's DOC-10 is the 256 KB value cap
> (`host/hostExtPersistence.ts` cites "plan DOC-10" correctly for the cap).
> The labels above are kept as written; this is the mapping.
>
> | This ADR | What it is here | Plan WS11 row |
> |---|---|---|
> | DOC-2 (D1, P2) | columns, stamped at write | plan DOC-2 (the expand half) |
> | DOC-3, DOC-4 (D2, P3) | backfill `ns` and `tenant_id` | plan DOC-2 (the backfill half) |
> | DOC-5, DOC-6 (D3, P4) | `tenant_id` becomes the read source | plan DOC-5 (indexed `(ns, tenant_id)` reads) |
> | "the read switch (DOC-6)" in D5's implementation record | switching reads to `v_json` | plan DOC-3 (the read half) |
> | "JSONB expression indexes (DOC-6)" in D5's implementation record | expression indexes on `v_json` | **plan DOC-6** (the only place this ADR uses the plan's number) |
> | DOC-7, DOC-8, DOC-9 (D4, P5, P6) | version-based compare-and-swap | plan DOC-4 |
> | DOC-10 (D5, P7) | `v_json` JSONB dual column | plan DOC-3 (the expand half) |
> | DOC-11, DOC-12 (D6, P8) | `list()` by `ns`, ratchet to zero | plan DOC-5 (the list half) |
> | — | collection schemas, validate on write | plan DOC-7 (ADR 1182 P5, D6) |
> | — | `defineTable()`, typed tables | plan DOC-8, DOC-9 (a later typed-tables ADR) |
> | — | 256 KB value cap | plan DOC-10 (`host/hostExtPersistence.ts`, warn mode) |
> | — | slow-query budget on 1M rows | plan DOC-11 |
> | — | SQLite parity and one contract suite | plan DOC-12 (column half here; suite half folded into WS15 SEC-7) |
>
> New text in this ADR names plan rows as "plan DOC-n". Plan DOC-6's
> declared-index reconciler becomes a new D7 here when it lands.
>
> > **UPDATED 2026-12-03 (ADR 1220):** plan DOC-6 is ADR 1220 D3, not a D7 here.

P2 tests: `test/adr1180-kv-columns.test.ts` (SQLite file + `memory://` + the
migration on a pre-column table and re-run), `-pgmem.test.ts` (the Postgres
adapter's SQL on pg-mem), `-postgres-live.test.ts` (real Postgres, gated on
`OPENWOP_PG_TEST_DSN`). All three share `test/_adr1180KvColumnsSpec.ts`.

P3 tests: `test/adr1180-kv-backfill.test.ts` (SQLite file read raw + `memory://`)
and `-postgres-live.test.ts` (real Postgres, gated on `OPENWOP_PG_TEST_DSN`, on
a database of its own because it counts every unregistered row), sharing
`test/_adr1180KvBackfillSpec.ts`: longest-prefix `ns` with a parent, child and
grandchild collection; tenant only from `tenantOf`; `v`, `updated_at` and
`version` unchanged; unmatched rows counted and not holding the job open;
resume after a rebuilt runner; and a concurrent write between list and stamp
keeping the writer's stamp (and refusing a tenant read from a changed value).

## Open questions

- [x] **Migration number collision.** Resolved 2026-11-28: PR #6312 (ADR 1165) keeps
      Postgres mig 53 / SQLite mig 55, and this record's step is Postgres mig 54 /
      SQLite mig 56. This PR therefore builds on #6312 and lands after it.
- [ ] The COALESCE in the upserts means a write cannot CLEAR `expires_at`,
      `ns` or `tenant_id`: it can replace them, never null them. Nothing writes
      `expires_at` yet; the first writer (age-out, D2+) decides whether it needs
      an explicit clear. A row whose tenant stamp must be removed (not moved) needs
      the same explicit clear.

      > **UPDATED 2026-12-03 (ADR 1220 D4):** resolved for `expires_at`: `expiresAt: null`
      > clears it. `ns` and `tenant_id` still cannot be cleared by a write.

- [ ] **`version` is not monotonic across a delete.** An insert starts at 1, so a
      key that is deleted and written again (`kvSet` on an absent key,
      CAS-from-null, the tenant-fold key move) restarts at 1. That is harmless
      while CAS still compares the text (P5 does: it ADDS the version check and
      keeps the text one, and its test pins the delete + recreate case). P6 may drop the text compare only
      after the version comes from a monotonic source (a sequence, or a version
      carried across the delete), or an old holder of `version=1` could win a swap
      against the new row (ABA). Review of #6391, 2026-11-28.
- [ ] Does any feature need `tenant_id` on a collection without `tenantOf`?
      P1's measurement answers which collections hold tenant data with no
      extractor; each gets a `tenantOf`, not a guess.
