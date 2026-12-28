# ADR 1189 — Transactions carry the request tenant as `app.tenant_id` (ISO-5)

Status: Accepted (2026-11-29), implemented in the PR that carries this ADR.
Data A+ plan WS10b, item ISO-5. The first step of ADR 1185's staged rollout
(ISO-5 context, ISO-6 shadow policies, ISO-7 four weeks log-only, ISO-8
enforce). Expand-only: it creates no policy, changes no query result, and has
an off switch. Host-only: no wire change, no RFC.

## Why a separate ADR, not an implementation record in ADR 1185

ADR 1185 (merged in #6410) is the isolation model and its measured cost. This
PR is stacked on the storage branch `feat/data-w3-kv-jsonb` (#6417), which was
cut before #6410, so ADR 1185 is not in this branch's tree. Editing it here would
conflict with main. More to the point, two choices below differ from ADR 1185's
ISO-5a plan (one context, not a new one; the setting is sent in existing
transactions only, before any port exists), and a decision that departs from a
plan belongs in its own record. ADR 1185's phase table should point here once
both are on main.

## Context

- ADR 1185 D1 sets the tenant per transaction with
  `SELECT set_config('app.tenant_id', $1, true)` (transaction-local, so a pooled
  connection never carries it into the next checkout). D2 gives host jobs an
  explicit scope. D7 needs an ambient tenant the storage layer can see, because
  most `Storage` methods take no tenant.
- The Postgres adapter opens **ten** transactions (`pool.connect()` + `BEGIN`):
  `insertRun` (outbox / idempotency / admission path), `appendEvent`,
  `appendEventsBatch`, `deleteWebhook`, `putWorkspaceFile` (no If-Match),
  `deleteRun`, `pruneTerminalRuns`, `deleteAllTenantData`, `reassignTenant` and
  `appendChatMessage`. Everything else is an autocommit `pool.query` (about 228
  sites).
- An async context already exists on every path that matters: the event seat's
  `AsyncLocalStorage` (`storage/eventEraAdapter.ts`). The protocol negotiator
  enters it for every request (`runUnderContract`), every interval worker enters
  it (`runUnderWorkerContract`, enumerated by `test/worker-contract-explicit`),
  and the executor enters it around every run (ADR 0725).
- Production runs `OPENWOP_PG_POOL_MAX=4` per instance. ADR 1185 measured that
  the cost of D1 is the round trips a checkout holds, not the policy.

## Decision

### D1 — One context: the event seat's, widened

No second `AsyncLocalStorage`. The seat context's store grows from a bare
contract number to `{ contract, tenantOf?, hostJob? }`:

| Entry point | Database scope |
|---|---|
| `protocolVersion` middleware (`runUnderContract(major, next, requestDbScope(req, res))`) | the request tenant, read **lazily** at statement time, because auth resolves `req.tenantId` after the negotiator. **None once the response has finished or closed** (D8) |
| `runUnderWorkerContract(fn, { job })` (every interval worker) | a host job with that name, e.g. `app.tenant_job = webhook-delivery` |
| `runUnderWorkerContract(fn)` (a call site that names no job; none in `src/` today) | a host job named from the stack, `worker:<file>`. Fallback only (see the correction below) |
| `executeRun` (`runUnderWorkerContract(fn, { tenantId: run.tenantId })`) | the run's tenant, whichever request or daemon launched it |

The worker's job name comes from one short stack capture per worker tick (not
per statement). ADR 1185 D2's `withHostScope(reason, fn)` replaces it with an
explicit reason per call site in ISO-5a; naming 27 call sites by hand in a PR
that changes no behaviour was not worth the churn.

> **CORRECTED 2026-11-29 (code review of #6422): the stack-derived name is
> useless in production, so every call site now names its job.** The stack
> capture reads the module file name, and the production backend is a bundle in
> which every frame is `index.js`. So every worker would have read
> `worker:index`, in `app.tenant_job` and on Data Health. The paragraph above
> was true only of an unbundled build. All 25 host-job call sites now pass
> `{ job: '<kebab-case>' }` (`webhook-delivery`, `retention-sweep`,
> `run-dispatch-sweep`, …) and the executor passes `{ tenantId }`. The stack
> fallback stays for a call site someone adds without a name, and
> `test/adr1189-worker-job-names.test.ts` lists any such call site and refuses
> a duplicate or non-kebab name.

`storage/tenantTxContext.ts` holds everything else: the env switch, scope
resolution, the SQL, and the counters. It reads the seat context through one
accessor, `currentSeatDbScope()`.

### D2 — What a transaction sets

At `BEGIN`, in the ten transaction sites:

| Scope | Settings (all `set_config(…, true)`) | Round trips |
|---|---|---|
| tenant | `app.tenant_id = <tenant>` | `BEGIN`, then one parameterised `SELECT set_config('app.tenant_id', $1, true)`, **or zero extra** where folded (D3) |
| host job | `app.tenant_bypass = 'on'`, `app.tenant_job = <job>` | **zero extra**: `BEGIN; SELECT set_config(…), set_config(…)` as one simple-protocol message. The job name is sanitised to identifier characters, so it needs no parameter |
| tenant **and** host job | all three | as tenant |
| neither | nothing | `BEGIN` alone, as before. The transaction is counted by site |

Resolution, most specific first:

1. A method that is itself cross-tenant declares a host job:
   `pruneTerminalRuns` → `retention-prune`, `reassignTenant` → `tenant-fold`,
   `deleteAllTenantData` → `tenant-teardown` (with its tenant). It never takes
   the calling request's tenant.
2. A method that takes a tenant uses it (`insertRun`, `putWorkspaceFile`,
   `deleteAllTenantData`). A different ambient request tenant is **counted** as a
   mismatch, not refused. ADR 1185 D7 makes it a typed error in ISO-5a.
3. Otherwise the ambient scope: a worker's host job, else the request or run
   tenant, else nothing.

A tenant id is caller-derived text, so it is never spliced into SQL. That is why
the tenant path cannot use the one-message form.

**The setting is a bypass MARKER, not ADR 1185's host ROLE.** ADR 1185 D2 makes
host scope `SET LOCAL ROLE openwop_host`, which needs the roles that ISO-5b
provisions. Until then `app.tenant_bypass` records the intent in the same
transaction-local way, and ISO-6's shadow functions can read it. When ISO-5b
lands, the bypass path adds the `SET LOCAL ROLE` in the same BEGIN message.

### D3 — The three hot transactions add no round trip; two others add one

**Not every transaction is free.** With a tenant, `insertRun` (run creation:
the outbox, idempotency and admission path) and `putWorkspaceFile` (a workspace
file write without If-Match) each send **one extra round trip**: a parameterised
`SELECT set_config('app.tenant_id', $1, true)` after `BEGIN`, because neither
starts with a statement the setting could ride. That is an estimated
+0.5–1 ms of connection hold per call in production (see Cost), on every created
run and every such file write. `deleteWebhook`, `deleteRun` and
`deleteAllTenantData` pay the same when they carry a tenant, but they are rare.
The fold below applies only to the three transactions named next.

`appendEvent`, `appendEventsBatch` and `appendChatMessage` are the most
frequent transactions in the app (every run event, every chat message). Each
already starts with a parameterised advisory-lock `SELECT` that reads no table.
`beginTenantTxFolded` sends a bare `BEGIN` and returns extra columns for that
statement:

```sql
SELECT pg_advisory_xact_lock(hashtext($1), 1), set_config('app.tenant_id', $2, true)
```

The setting is in force before any data statement, and **these three**
transactions cost exactly the round trips they cost before.

### D4 — Autocommit statements are counted, not wrapped

The ~228 `pool.query` sites stay as they are (wrapping them is ISO-5c, one
port at a time). The adapter replaces `pool.query` on its own pool instance
with a pass-through that counts each statement by scope (tenant, host job,
neither). Statements with neither are also counted by **call site**: the
calling function's name, from a one-frame stack capture, taken only on that
path. The SQL, the parameters and the result are untouched.

### D5 — Where the counts are read

Data Health gets an info check, `tenant-context`. Its params are
`txTenant/txBypass/txNone`, `stmtTenant/stmtBypass/stmtNone`, `mismatches`,
`since`, and the ten most frequent untenanted transaction and statement sites.
The counters are in-process, so they cover one instance since it started.
SQLite reports `not-applicable` and the switch reports `off`.

> **CORRECTED 2026-11-29 (code review of #6422):** the check is localized now.
> `DataHealthPage` describes `tenant-context` for `not-applicable`, `off`,
> `counting` and `latched-off` (D8) with `dhTenantContext*` keys in en, es, fr
> and pt-BR. `latched-off` is `attention`, not `info`: the feature is off
> without anyone having asked. The `counting` params also carry
> `txAfterResponse`/`stmtAfterResponse`, `afterResponseSites` and
> `txUnbindable`/`stmtUnbindable` (D8).

### D6 — Switch

`OPENWOP_DB_TENANT_CONTEXT=off|on`, default `on`. `off` sends a bare `BEGIN`
everywhere and counts nothing. The setting is inert either way, because nothing
reads it until ISO-6.

### D7 — SQLite and memory

No-op. SQLite has no session settings and no RLS, so its adapter does not call
`tenantTxContext`. Isolation there stays app-layer (ADR 1185 D6).

### D8 — Fail-safe: a boot probe, no NUL tenant, the tenant ends with the response

Added after code review of #6422. Each closes a way an inert setting could
still break or mislabel work.

1. **Boot probe.** After migrations the adapter sends `BEGIN; SELECT
   set_config('app.tenant_id', 'probe', true), …tenant_bypass…, …tenant_job…;
   ROLLBACK` on a pool client (`probeTenantTxContext`). If the database or a
   proxy in front of it refuses `set_config`, every transaction the adapter
   opens would otherwise abort. Instead the failure is logged once
   (`pg_tenant_context_latched_off`) and the feature latches off for the
   process, exactly as `OPENWOP_DB_TENANT_CONTEXT=off` does: bare `BEGIN`, no
   counting. Data Health shows `latched-off` with the time and the error. The
   probe never fails the boot. A client whose `ROLLBACK` failed is destroyed,
   not returned to the pool.
2. **A tenant id with a NUL byte is never bound.** Postgres text cannot hold
   `\0`, so binding one aborts the transaction. Such an id is treated as
   untenanted (a host job keeps its bypass) and counted in its own bucket,
   `unbindableTenantIds`, not in `none`.
3. **The request's tenant ends with its response.** `requestDbScope(req, res)`
   returns no tenant once the response emits `finish` or `close`. A statement
   or transaction still running in that request's async context afterwards (a
   fire-and-forget continuation, an `eventLog` subscriber) binds nothing and is
   counted in its own `after-response` bucket, by call site. The scope drops
   its reference to `req` at the same moment, so a long-lived continuation
   does not keep the request object alive.
   **Detached work must enter `runUnderWorkerContract` with its own scope**
   (`{ job }`, or `{ tenantId }` when it acts for one tenant). That is the only
   way work that outlives a request carries a scope at all; the after-response
   bucket on Data Health is the list of places that have not done so yet.

> **CORRECTED 2026-11-29 (end-of-wave grade, TXC-1…5).**
>
> - **TXC-2 (item 1 above).** The latch covered `pool.connect()`, `BEGIN` and
>   the probe together, so a transient error at boot turned the feature off for
>   the life of the process and Data Health blamed the database. Now only the
>   probe statement failing with a refusal SQLSTATE (`42704`, `42501`, `0A000`,
>   any `42xxx`, or no SQLSTATE) latches. A connect or `BEGIN` failure, or a
>   transient SQLSTATE, DEFERS: the feature stays off, the adapter logs
>   `pg_tenant_context_probe_deferred`, and an unref'd timer re-probes (30 s
>   doubling to 5 min, at most 50 tries). `tenantTxCounts().probeDeferred`
>   carries the state for Data Health.
> - **TXC-3 (item 3 above).** `close` ended the tenant while the handler still
>   ran (a client disconnect), so a slow handler's later writes went out
>   untenanted. `close` now ends the scope only when the response had finished
>   writing (`writableFinished`); otherwise the tenant is KEPT and the work is
>   counted in its own `abortedRequests` bucket. `finish` still ends it.
> - **TXC-1.** `tenantOpLock.ts`'s heartbeat enters `{ job:
>   'tenant-op-lock-renew' }`. (`analyticsExporter.ts`'s `analytics-export` is
>   owned by the analytics PR.)
> - **TXC-4.** `kvScanContaining` opens its transaction with
>   `beginTenantTx(client, 'kvScanContaining')`; a ratchet refuses a bare
>   `query('BEGIN')` in `postgres/index.ts`.
> - **TXC-5.** Tests now cover two interleaved requests, the negotiator's
>   wiring at both contract entries, and (live Postgres) the folded
>   advisory-lock form reading `current_setting`. Written while a peer's train
>   held the heavy slot: NOT run in the PR that carries them.

> **CORRECTED 2026-11-30 (Data A+ Wave 3 P7, TXC-N3 / TXC-N6).**
>
> - **TXC-N3 (item 3 above, and the TXC-3 correction).** An aborted response
>   never emits `finish`, so after TXC-3 a disconnected request's scope never
>   ended: detached work kept the tenant, and the reference to `req`, for ever
>   and was never counted `after-response`. The scope now ends
>   `abortedRequestScopeGraceMs()` after the abort, read at the abort: the
>   largest of the default, LLM and batch request budgets
>   (`middleware/requestTimeout.ts`, 300 s with the defaults), so a handler
>   still inside its own deadline keeps its tenant. If any of those budgets is
>   `0` (no deadline), no timer is set and the tenant is kept, as before.
>   Streaming routes are exempt from the request timeout: a stream that keeps
>   working past the grace after its client left counts `after-response`, a
>   counting change only while nothing reads the setting; ISO-6 must revisit
>   streams. The grading's other option, ending the scope when the handler
>   promise settles, is not available: the negotiator calls Express `next()`,
>   which returns nothing. The timer is unref'd and cleared by a later `finish`.
> - **TXC-N6.** Bare `BEGIN`s outside the adapter now go through
>   `beginTenantTx`: the pgvector ANN query (ambient tenant), HNSW maintenance
>   (host job `pgvector-hnsw-maintenance`), the SQL surface's pack transaction
>   (its own tenant) and its provisioning (`pg-sql-provision`, with the tenant),
>   and the ISO-6b shadow reconcile (`rls-shadow-reconcile`). Two options were
>   added. `alsoInBegin` keeps a site's `SET LOCAL` in the BEGIN message, so
>   no site gains a round trip without a tenant (with one, it pays the usual
>   one, as in D3). `foreignDb` marks a surface backend's own pool, whose DSN
>   the boot probe never checked: a refusal of the setting there rolls back,
>   reopens bare and latches the setting off for that site only (logged once as
>   `pg_tenant_context_foreign_latched_off` with the site), so it can never fail
>   the caller. The process-wide latch (D8.1) belongs to the main database and
>   is never set by a foreign refusal, and Data Health's `latched-off` still
>   means only that; such a client is not stamped for the ADR 1185 row shadow, which
>   judges the adapter's tables only. The TXC-4 ratchet now scans all of
>   `src/`; the allowlist is `storage/postgres/schema.ts` (migrations, below)
>   and the helper itself. This closes "Other Postgres pools … are not
>   covered" below, for transactions; their autocommit statements are still
>   neither wrapped nor counted.

## Cost

Not measured in this PR: no benchmark or test was run (the shared heavy slot
was held by a peer's merge train). These are estimates. Each one is derived
from ADR 1185's measurement: the local round trip is 0.05 ms, and the
production round trip is estimated at 0.5–1 ms (ADR 1185 Q1, still open).

| Path | Extra round trips | Extra connection hold, production estimate |
|---|---|---|
| `appendEvent`, `appendEventsBatch`, `appendChatMessage` with a tenant | 0 (folded, D3) | one `set_config` evaluated server-side, microseconds |
| any of the ten with a host job only (`pruneTerminalRuns`, `reassignTenant`, a daemon's transaction) | 0 (in the BEGIN message) | same |
| `insertRun` (outbox / idempotency / admission path) and `putWorkspaceFile` with a tenant: **frequent** | 1 | +0.5–1 ms per transaction, on every created run and every non-If-Match workspace file write |
| `deleteWebhook`, `deleteRun`, `deleteAllTenantData` with a tenant: rare | 1 | +0.5–1 ms per transaction |
| boot | 1 probe transaction (3 statements) per adapter open | once |
| a transaction with no scope | 0 | none |
| every autocommit `pool.query` | 0 | in-process only: one context read and a counter increment (sub-microsecond). An untenanted statement adds a one-frame stack capture (estimated a few microseconds) |
| each interval-worker tick | 0 | none: every call site names its job (D1 correction); the stack capture runs only for an unnamed one |

Against the 4-connection pool: run creation and workspace file writes are the
frequent paths that pay a round trip, once per created run or file write. On a 2–4 ms run-creation transaction that
is roughly +15–30% hold on that one checkout, and nothing on the event-append
path, which dominates write traffic. ISO-5c widens tenant scoping to every
port. Before it does, Q1 and the fold pattern of D3 decide how many of those
round trips survive.

## Not covered (known gaps)

- **The migration runner's transactions** (`schema.ts` `applyMigrations`) set
  nothing. ISO-5b moves migrations to `SET LOCAL ROLE openwop_owner`, and
  changing the migration runner's statements here would be a
  migration-integrity change for an inert setting.
- **Checkouts with no transaction**: the boot migration client, the
  `withMigrationLock` session-lock client and the pub/sub LISTEN client. A
  transaction-local setting has nothing to attach to there.
- **Statements inside a transaction** are counted once, as the transaction,
  not one by one.
- **Detached work inherits the request's scope.** An `eventLog` subscriber or a
  fire-and-forget continuation started inside a request carries that request's
  tenant (ADR 1185 D7 correction). ISO-5a adds the `exit()` wrapper. Until then
  such work may be counted under the wrong tenant, which is harmless while
  nothing reads the setting.

  > **CORRECTED 2026-11-29 (code review of #6422): half closed.** Work that runs
  > after the response has finished no longer carries the tenant (D8.3); it is
  > counted `after-response`. Work that is detached but still running while the
  > response is open still carries it, until ISO-5a's `exit()`. The rule for new
  > code is D8.3's: detached work enters `runUnderWorkerContract` with its own
  > scope.

  > **CORRECTED 2026-12-27 (prod, an answered gate never resumed).** Two halves.
  > (1) The gate resume (`dispatchGateResume`) is detached work and entered no
  > scope of its own. It now runs in `withTenantScope(run.tenantId, …)`, like the
  > async chat turn (ADR 1238), and keeps the request's contract. (2) A bound
  > storage call was admitted with the request's tenant, then resolved its scope
  > a second time after waiting for a pooled connection. When the response
  > finished in between, the statement carried no setting, and the enforcing
  > policy answered "no rows" instead of a refusal. `callScoped` now pins the
  > scope it admitted for the statements of that call. A call that STARTS after
  > the response is still refused loudly. Measured on `app.openwop.dev`: 2 of 2
  > decisions from the Review page were recorded and their runs stayed at
  > `waiting-approval` (`resume skipped, run record vanished`).
  > One accounting change: on a bound table, an aborted request's statements now
  > count under their tenant, not in the `aborted` bucket.
- **Requests that never enter the negotiator's context** (the early returns
  for SPA pages, a 410 or a refused version) have no scope and count as
  untenanted if they reach storage.
- **Other Postgres pools** (the pgvector and SQL surface backends) are separate
  pools and are not covered.
  > **CORRECTED 2026-11-30 (TXC-N6):** their transactions are covered now (D8
  > correction). Their autocommit statements are not.

## Alternatives considered

- **A new `tenantTxContext` AsyncLocalStorage**, entered by the auth
  middleware. Rejected: the seat context is already entered at exactly the
  three places that know whose work it is. A second context would have to be
  entered in the same places and could disagree with the first.
- **Set the tenant on checkout, session-level.** Rejected in ADR 1185 D1: it
  leaks across checkouts.
- **Splice the tenant into the BEGIN message as an escaped literal** (ADR 1185's
  "three-round-trip variant"). Not taken here: the fold of D3 removes the round
  trip on the hot paths without putting caller-derived text into SQL. It stays
  an option for ISO-5c if Q1 shows the remaining round trip matters.
- **Wrap every `pool.query` in a transaction now.** Rejected: +3 round trips on
  every read, for a setting nothing reads. That is ISO-5c, measured per port.

## Phases

| Phase | What | Where |
|---|---|---|
| ISO-5 | Seat context carries the scope (D1). The ten transactions set it (D2, D3). Autocommit counter (D4), Data Health (D5), switch (D6) | this PR |
| ISO-5a/5b/5c | As in ADR 1185: `scoped`/`withHostScope` executors, roles, ports | ADR 1185 |

Tests (written, **not run** in this PR; the shared heavy slot was held by a
peer's merge train):

- `test/adr1189-tenant-tx-context.test.ts`: scope resolution, the statements,
  the fold, the switch, the counters and the Data Health check, against a
  recording client. Review fixes (D8): the probe latching off (and staying on,
  logging once, destroying a client whose ROLLBACK failed, never throwing), the
  NUL tenant, and `after-response` returning no tenant on `finish` and `close`.
- `test/adr1189-worker-job-names.test.ts`: every `runUnderWorkerContract` call
  site passes `{ job }` or `{ tenantId }`; job names are unique kebab-case.
- `frontend/react/src/settings/__tests__/dataHealthPage.test.tsx`: the four
  `tenant-context` states are localized.
- `test/adr1189-tenant-tx-context-pgmem.test.ts`: the real adapter on pg-mem,
  covering the statements sent, the counters by method, and that no result
  changes.
- `test/adr1189-tenant-tx-context-postgres-live.test.ts` (`OPENWOP_PG_TEST_DSN`):
  `current_setting('app.tenant_id')` is the request tenant inside a
  transaction. A worker reads the bypass marker. No setting survives COMMIT or
  ROLLBACK on the same pooled backend (a pool of one, the same `pg_backend_pid`).
  The counter counts untenanted statements.
