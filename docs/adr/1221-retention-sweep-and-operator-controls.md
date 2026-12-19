# ADR 1221 — The class retention sweep, its operator confirmation, and growth budgets

Status: Accepted — P6 (the daily namespace snapshot, provisional budgets and the `storage-growth` check) is implemented in #6805; P1–P5 and P7 are not started
Date: 2026-12-03
Plan tasks: RET-4, RET-6, RET-7

ADR 1177 reports what a sweep by retention class would delete and deletes
nothing; its P3 ("the sweep that deletes") is one undesigned row. This record
designs it, the operator controls around it, and the growth budgets. Host-only:
no wire change, no RFC. Data A+ plan Wave 2, WS9 (`DG-PII-2`).

**The rule this is built on** (plan, "Rules for data that already exists"):
nothing is deleted by an upgrade. On an existing install the sweep reports
until an operator confirms.

## Context

### What exists (read from code, 2026-12-03)

| Fact | Where |
|---|---|
| One hourly retention loop runs every lane | `host/retentionSweepDaemon.ts:47`, `:736-875` |
| Lane A — governance purgers: per tenant, per data classification, window from the tenant's policy. 39 `registerRetentionPurger` call sites. Off unless `OPENWOP_RETENTION_SWEEP_ENABLED=true` | `:97-172`, `:844`; `host/retentionPurger.ts` |
| Lane B — `kvAgeOut`: per store TTL on a timestamp field inside the JSON, lists the whole prefix, at most 1,000 deletes per store per tick. 57 `registerKvAgeOut` call sites. **Default on** | `host/kvAgeOut.ts:208`, `:219-339` |
| Lane C — default-window sweeps (15 `registerDefaultWindowSweep` call sites) and the engine-table prune | `host/retentionPurger.ts:202-213`; `retentionSweepDaemon.ts:218-262` |
| The class report: per declared non-permanent namespace, rows with `updated_at` before the window, counted by key prefix. Runs only under `OPENWOP_RETENTION_SWEEP_DRY_RUN=true`; output is log lines | `host/retentionClassReport.ts:44-60`; `retentionSweepDaemon.ts:646-651`, `:687-692` |
| The dry-run flag wins over the enable flag | `:839-843` |
| Declared classes: 609 namespaces; 524 permanent, 63 operational, 21 scratch, 1 event. So a class sweep reaches **85** namespaces | `docs/data-catalog.json` |
| Legal hold: one row per held tenant in `retention-hold`; the tenant is read from the KEY | `host/retentionHold.ts:31-65`, `:81-91` |
| Growth gauge: hourly, per surface family, rows only, no namespace, no bytes, no budget | `host/storageGrowthGauge.ts:36`, `:50-86` |
| Rows and bytes per namespace exist, but read every row and run only on the Data Health deep pass; top 25 groups | `host/storeShape.ts:36-56`; `storage/storage.ts:215-232` |
| Data Health and Data Catalog pages, superadmin-only in nav and in `requireSuperadmin` | `frontend/react/src/chrome/features.tsx:356-367`; `features/data-health/routes.ts:27-49` |
| An operator switch stored in the database, with an audit row: the conversions pause | `features/data-health/routes.ts:45-70`; `host/backfill/backfillRunner.ts:208-214` |
| The run-retention default is a Data Health line, not a banner | ADR 1172 D5; `features/data-health/service.ts:186-188` |

### How holds are checked today

There are four shapes, and they do not agree.

| Lane | Check | A held tenant's rows |
|---|---|---|
| Governance purge and its dry run | `getRetentionHold(tenantId)` before the tenant | skipped, logged, and reported as held, not counted (`retentionPurger.ts:136-140`, `:171-172`) |
| Engine run prune and its dry run | `listHeldTenantsFrom(storage)` once, then **one shared `WHERE`** for delete and count | kept in the database; a failed hold read skips the prune (`retentionSweepDaemon.ts:228-238`, `:667-669`) |
| `kvAgeOut` | `listHeldTenantsFrom` once; each row's tenant from `row.tenantId`, a resolver, or the id prefix | kept; a row that cannot be attributed is **swept** and counted `heldUnresolved` (`kvAgeOut.ts:258-286`) |
| The ADR 1177 class report | **none** | **counted as past-window** (`retentionClassReport.ts:56`: `kvCountOlderThan` takes no hold) |

The engine lane is where the hold was once ignored by the delete and miscounted
by its report (ADR 1172's 2026-11-28 correction, `CNWF-16`). Its fix is the
pattern this ADR copies: the delete and the count share one selection. The
class report today repeats the old defect in the report direction.

### Boundaries audit

| Concept | Single owner | This ADR |
|---|---|---|
| The retention loop | `startRetentionSweepDaemon` | one more leg; no second daemon |
| The class and its window | the ADR 1182 declaration | read; overrides stored beside, never in code |
| `expires_at` and its index | ADR 1180 D1, written per ADR 1220 D4 | the sweep's only selector |
| Legal hold | `host/retentionHold.ts` | `listHeldTenantsFrom`, unchanged |
| Deleting a collection row | `DurableCollection.delete` via `hostExtCollectionForPrefix` (markers and delete hooks) | reused, as `kvAgeOut` does |
| Rows and bytes per namespace | `Storage.kvNamespaceStats` / `host/storeShape.ts` | reused for the daily snapshot |
| The growth gauge | `host/storageGrowthGauge.ts` | extended in place |
| Operator view and switches | the `data-health` feature package | new routes and one page there |
| Audit | `storage.appendAudit` | every confirm, change and sweep |

## Decision

### D1 — One class sweep, selected by `expires_at`, as a leg of the existing loop

`host/retentionClassSweep.ts`, called from the hourly tick. For each declared
non-permanent namespace it reads expired rows by the `(ns, expires_at)` index
(ADR 1220 D4) and deletes them through the collection.

- **`expires_at` is the only selector.** The sweep never computes age from
  `updated_at` to choose rows. A namespace whose `kv-expiry-stamp` conversion
  (ADR 1220 D4) is not done is `not-ready`: reported, never swept.
- **Re-checked at delete time.** A row is deleted only if its namespace's
  current class is still non-permanent **and** `updated_at` is older than the
  current window (or the namespace has an `expiresOf` writer, whose value is the
  row's own). A stale stamp after a window change can therefore only delete
  late, never early.
- **Deletes go through the collection** (`deleteById`), so tenant-index markers
  and `HOSTEXT_DELETE_HOOKS` cascades run. A namespace may register an expiry
  handler that replaces the plain delete (media: `removeMediaEntry`, ADR 1219
  D4).
- **Storage methods**, optional, both adapters: `kvExpiredPage({ ns, before,
  excludeTenants, after, limit })` returning keys, tenant and `updated_at` (no
  values), and `kvCountExpired` built from the **same SQL fragment**. A backend
  without them reports `unsupported`.
- **Multi-instance:** one lease per tick, the `claimHour` pattern
  (`storageGrowthGauge.ts:39-43`). Deletes are idempotent, so the lease saves
  work, not correctness.

### D2 — Confirmation is per class, bound to the namespaces and windows the operator saw

Three scopes were possible: the install, the class, the namespace. Per install
is one switch for 85 stores with different meanings. Per namespace is 85
decisions nobody will make. **Per class kind** (`scratch`, `event`,
`operational`), with a per-namespace keep override (D6).

- A confirmation record: `{ class, covered: [{ ns, windowMs }], confirmedBy,
  confirmedAt, reportAt, wouldDelete }`. It is stored in a host-global
  collection, `retention:class-setting`, declared in the catalog (`permanent`,
  `host-global`, no PII beyond the superadmin's principal id).
- **The sweep deletes in a namespace only if a confirmation covers that exact
  `(ns, window)`.** A namespace an upgrade adds to the class, or whose declared
  window an upgrade shortens, is **not covered**. It shows as "new since you
  confirmed" and stays report-only. That is how "nothing is deleted by an
  upgrade" holds for every later release, not only the first.
- **Auto-covered, recorded with `confirmedBy: 'system'` and a reason:**
  1. *First seen empty.* A namespace with zero rows when the sweep first sees
     it has no data that predates the rule.
  2. *Row-declared expiry.* A namespace with an `expiresOf` writer: its rows
     were written with an expiry and were already deleted on it (media).
  3. *Migrated age-out.* A store moved from `kvAgeOut` to a class with the same
     TTL (D7): the deletion already ran by default.
  4. *New install.* On an install created on or after the release that ships
     this (`installPredates` false, durable storage only, as ADR 1172 D1), every
     namespace is first seen empty, so rule 1 covers it. No separate rule.
- **To confirm**, the operator needs a report for that class no older than 24
  hours. On an install that predates the release, the first confirmation of a
  class also needs reports spanning `OPENWOP_RETENTION_CLASS_MIN_REPORT_DAYS`
  (default 14; the plan's two-week rule). The request body names the class and
  the report's `wouldDelete` total; a mismatch with the current report is a 409,
  so the operator confirms the number they read.
- **Revoking** a confirmation stops deletes at the next batch.

### D3 — Dry-run report → confirm → delete, each with an audit record

- **The report is always on.** `buildRetentionClassReport` moves out of the
  env-gated dry run into the daily pass, switches from prefix and `updated_at`
  to `kvCountExpired`, and is stored (last 30 daily reports, one row each).
  It carries, per namespace: total rows, expired rows the sweep would delete,
  held rows it would keep, readiness, and whether a confirmation covers it.
- **Audit actions** (`appendAudit`, with the principal):
  `retention.class.confirmed`, `.revoked`, `.override_set`, `.paused`,
  `.resumed`, and one `retention.class.swept` per namespace per tick that
  deleted or failed anything: `{ ns, class, cutoff, deleted, heldKept,
  unresolvedKept, failed }`. The audit row is the tombstone, as lane A has it.
  No row content and no tenant id is written.
- **Mode:** `OPENWOP_RETENTION_CLASS_SWEEP=auto|report|off`, default `auto`
  (report always; delete where confirmed). `report` never deletes.
  `OPENWOP_RETENTION_SWEEP_DRY_RUN=true` forces `report`, as it does for every
  other lane. A database pause switch, `POST …/retention/pause`, mirrors the
  conversions pause.

### D4 — Holds: one selection for the delete and the count; unresolved rows are kept

- The held set is read once per tick with `listHeldTenantsFrom(storage)`. **If
  that read throws, the tick deletes nothing.**
- The held tenants are excluded **in the database** (`tenant_id <> ALL($held)`),
  in the fragment `kvExpiredPage` and `kvCountExpired` share. Kept rows never
  fill a batch, and the report cannot count a row the sweep would keep.
- **While any hold exists**, an expired row with `tenant_id IS NULL` in a
  namespace that is not `host-global` is resolved from its value (the
  collection's `tenantOf`, then the JSON `tenantId`). Held → kept. **Not
  resolvable → kept**, counted `unresolvedKept`, and warned. This is the
  opposite of `kvAgeOut`'s choice (it sweeps unresolved rows), on purpose:
  that lane protects caches from growing; this one deletes declared user data.
- With no hold, a NULL tenant does not block a delete.
- A held tenant's rows keep their `expires_at`. When the hold lifts they are
  swept on the next tick.
- Data Health shows held-and-kept and unresolved-and-kept counts per class.

### D5 — Batches and rates, sized for the smallest database

Defaults follow the ADR 1164 runner (`backfillRunner.ts:266-267`) and
`kvAgeOut`'s cap. All are env knobs under `OPENWOP_RETENTION_CLASS_`.

| Knob | Default | Why |
|---|---|---|
| `BATCH` | 200 rows | the conversion runner's batch |
| `BATCH_DELAY_MS` | 250 | the same |
| `MAX_PER_NS_PER_TICK` | 1,000 | `kvAgeOut`'s per-store cap |
| `MAX_PER_TICK` | 10,000 | at most 240,000 deletes a day on the hourly tick |
| `TICK_BUDGET_MS` | 120,000 | the leg yields; the next tick continues |

Each delete is one row through the collection, so a batch is 200 short
statements, not one long one. Namespaces are visited round-robin from a stored
cursor so one large backlog cannot starve the rest. The figures are starting
values taken from existing lanes, **not measured** on a small instance; P3
measures them. A first sweep after a confirmation drains a backlog over days,
which is intended.

### D6 — RET-7: a Data retention page beside Data Health and Data Catalog

- **Where:** `frontend/react/src/settings/DataRetentionPage.tsx`, route
  `/data-retention`, nav group "Deployment & customization",
  `superadminOnly: true`, built from `ui/` primitives (`DataTable`,
  `ConfirmDialog`, `Notice`). Backend routes in the existing `data-health`
  feature package under `/host/openwop-app/data-health/retention…`, each behind
  `requireSuperadmin`, closed-world bodies, `Cache-Control: no-store`. No new
  feature package and no toggle.
- **What it shows, per class:** window range, namespaces, rows, expired rows,
  held, not ready, covered or "new since you confirmed", last sweep. Expand to
  the namespaces. Lanes A–C are listed read-only with their env knobs, so the
  page is the one place an operator sees every retention rule.
- **What it changes:**
  - confirm or revoke a class (D2);
  - pause or resume the class sweep;
  - a per-namespace override: **keep forever**, or a **longer** window. A
    window shorter than the declared one is refused in this version: features
    are written against their declared minimum. An override takes effect at
    once (the delete-time re-check), and a restamp follows (ADR 1220 D4);
  - growth budgets (D8).
- **Data Health** gets one line per ADR 1172 D5's precedent. This ADR adds no
  banner of its own. The codes it raises as `attention` (`hold-unresolved`,
  `paused`, `failing`) reach the one shared superadmin banner of ADR 1217 D6,
  like any other `attention` check; `report-only` is `info` and never does:
  check `class-retention` with codes `report-only` (info: "N rows in M stores
  are past their retention window. Nothing is deleted until you confirm."),
  `new-since-confirmed` (info), `active` (ok), `not-ready` (info),
  `hold-unresolved` (attention), `paused` (attention), `failing` (attention),
  `unsupported`. Its action links to the page. Data Catalog rows link to it.
- Strings in en, es, fr, pt-BR. `scripts/doctor.mjs` prints the same codes.
- Legal holds are still set through the existing admin routes
  (`routes/admin.ts:150-165`). The page lists them read-only.

### D7 — The per-store purgers fold in one at a time; the tenant-policy lane stays

The plan says "replace per-feature purgers with one sweep". Three lanes exist,
and they are not the same thing.

- **Lane B (`kvAgeOut`, 57 registrations) folds into the class sweep**, one
  store per PR: declare the class with the same TTL, register `expiresOf` if the
  store ages on its own timestamp field, auto-cover it (D2 rule 3), remove the
  registration. A ratchet test pins the count of `registerKvAgeOut(` call sites
  and it only goes down. A namespace with both an age-out registration and a
  non-permanent class is refused at import once P1 has measured today's overlap.
- **Lane A (tenant-policy purgers) stays.** Its window is a tenant's governance
  choice per data classification, which a host-wide class cannot express. Where
  both apply, the shorter wins, because each lane deletes independently.
- **Lane C stays** (blobs, engine tables: not `host_ext_kv`).

### D8 — RET-6: rows and bytes per namespace, daily, with budgets

- **Measurement.** `runStorageGrowthGaugeOnce` gains a daily pass (its own
  lease) that runs `kvNamespaceStats` with a 30-second statement timeout and
  stores a snapshot: every group's rows and bytes, joined to its class. 90
  snapshots are kept. A timeout stores `unmeasured` for the day; it is never
  read as zero. `OPENWOP_STORAGE_GROWTH_GAUGE=false` still turns it off.
- **Log lines:** `namespace_growth_gauge` (one per class: namespaces, rows,
  bytes, 7-day change) and `namespace_over_budget` (one per namespace over).
  These carry namespace names, never tenant ids.
- **Budgets.** Per class, overridable per namespace on the page:

| Class | Rows | Bytes | Extra rule |
|---|---|---|---|
| `scratch` | 100,000 | 50 MB | expired rows older than two windows > 0 |
| `event` | 2,000,000 | 1 GB | — |
| `operational` | 1,000,000 | 500 MB | — |
| `permanent` | none | none | 30-day growth over 50% **and** over 100 MB |

  **These numbers are provisional, not measured.** Only the row figure for
  `scratch` has a precedent (`OPENWOP_SURFACE_ROW_TRIGGER`, 100,000). Until P6
  resets them from the reference install's snapshots, an over-budget namespace
  is `info`, not `attention`.
- **The alert** is the Data Health check `storage-growth` (`within-budget`,
  `over-budget` with the top five, `unmeasured`, `off`) plus the
  `namespace_over_budget` line an operator's log alerting can match. The app
  has no pager of its own.
- **Both adapters implement `kvNamespaceStats`**
  (`storage/postgres/index.ts:4475`, `storage/sqlite/index.ts:4054`). A backend
  without it reports `unsupported`.

### D9 — Existing installs, profiles and tiers

- **Existing install, after upgrade:** conversions stamp `expires_at`; the
  report runs daily; the `class-retention` line reads `report-only`. No row is
  deleted until a superadmin confirms a class, and then only in the namespaces
  that confirmation lists.
- **New install:** each namespace is first seen empty and auto-covered, so the
  sweep is active from the start. The release notes and the page say so.
- **`memory://`:** no sweep, no confirmation records (as ADR 1172 D3).
- **Postgres and SQLite:** the same behaviour; both have the column and index.
- **Recovery tiers (ADR 1201):** a confirmed sweep deletes for good. On
  `evaluation` and on `small-team` without PITR the confirm dialog adds the
  tier's own sentence ("without PITR you can lose up to a day of writes" means a
  mistaken confirmation is recoverable only from the last backup). No tier
  blocks a confirmation.

## Alternatives weighed

- **One install-wide switch.** Rejected: it confirms 85 stores at once and has
  nothing to say when an upgrade adds an 86th.
- **Per-namespace confirmation only.** Rejected as the main control: too many
  decisions. Kept as the override.
- **Auto-enable after 14 report-only days** (a literal reading of the plan's
  rollback line). Rejected: that is deletion by upgrade on a timer.
- **Select by `updated_at` and no `expires_at`.** Rejected with ADR 1220 D4:
  rows with their own expiry need the column, and one selector is simpler to
  prove than two.
- **Sweep unresolved rows under a hold, as `kvAgeOut` does.** Rejected in D4.
- **Put the controls on the Data Health page.** Rejected: that page is 934
  lines of read-only checks; a destructive confirmation needs its own surface.
  It links there.
- **Delete with one `DELETE … WHERE` per batch.** Faster. Rejected: it skips
  markers, delete hooks and expiry handlers, which is how markers were stranded
  before (`WF-ORGINV-1`).

## Phased plan

Needs ADR 1220 P3 and P4 (the writer, the index, the stamp conversion).

| Phase | What | Test, and the sabotage that reddens it | Rollback |
|---|---|---|---|
| P1 | Measure: age-out and class overlap, expired rows per class on the reference install. **Blocked on production access for the second half** | a test lists namespaces with both registrations and pins the count | n/a |
| P2 | `kvExpiredPage` / `kvCountExpired` on both adapters; the report moves to them, always on, stored daily; hold-aware | shared spec on SQLite, pg-mem, `-postgres-live`: a held tenant's expired row is in neither the page nor the count; `EXPLAIN` uses `host_ext_kv_ns_expires` (the plan's exit test). Sabotage: build the count from a second SQL string without the exclusion | revert; the old dry-run report still works |
| P3 | D1, D4, D5: the sweep leg in `report` mode only, with the batch knobs; timing measured on a small Postgres | sweep with no confirmation deletes nothing; a failed hold read deletes nothing; unresolved row under a hold is kept. Sabotage: skip the delete-time class re-check and a reclassified namespace loses rows | `OPENWOP_RETENTION_CLASS_SWEEP=off` |
| P4 | D2, D3: confirmation records, routes, audit, auto-cover rules, `auto` mode | a namespace added after the confirmation is not swept; a stale `wouldDelete` is a 409; first-seen-empty is covered; every action writes its audit row. Sabotage: match coverage on class only, not `(ns, window)` | revoke; or `report` mode |
| P5 | D6: the page, the `class-retention` check, locales | `dataRetentionPage.test.tsx`: confirm is disabled without a fresh report; non-superadmin gets the route's 403. Sabotage: enable the button unconditionally | remove the nav entry; routes stay gated |
| P6 | D8: daily snapshot, budgets, `storage-growth` check. **Budget values blocked on 30 days of snapshots.** Built 2026-12-13 with provisional budgets (see "P6, as built") | a seeded namespace over its budget produces the code and the log line; a timeout reads `unmeasured`. Sabotage: treat a timeout as zero rows | `OPENWOP_STORAGE_GROWTH_GAUGE=false` |
| P7 | D7: fold `kvAgeOut` stores, a few per PR, behind the ratchet | per store: same rows deleted before and after on a fixture; ratchet count falls | re-add the registration |

### P6, as built (2026-12-13)

- **Measurement.** `runStorageGrowthGaugeOnce` (`host/storageGrowthGauge.ts`)
  now also calls `runNamespaceGrowthDailyOnce`, under its own lease
  (`storage-growth-gauge:day`, one UTC day, `kvCompareAndSwap`). The hourly
  half's return value and lease are unchanged. `kvNamespaceStats` gets every
  registered AND declared `hostext:` prefix and a 30-second time box in the
  process (`NAMESPACE_STATS_TIMEOUT_MS`); on Postgres the pool's 30 s
  `statement_timeout` also bounds the statement.
- **Store.** Raw kv rows, the same pattern as the orphan scan's
  `orphan-scan:last`: one row per day (`storage-growth-gauge:snapshot:YYYY-MM-DD`)
  and an index row (`storage-growth-gauge:snapshots`) of the kept days. 90 are
  kept, and the older rows are deleted. A timeout or a throw stores
  `{status:'unmeasured', reason}` with no `groups` field, so it cannot be read
  as zero rows. A backend without `kvNamespaceStats` stores `unsupported`.
- **Budgets** are `CLASS_BUDGETS` / `PERMANENT_GROWTH_RULE` with
  `BUDGETS_PROVISIONAL = true`, in MiB. The permanent rule is judged only
  against a **measured** snapshot exactly 30 days back.
- **Check.** `storage-growth` in `features/data-health/service.ts`:
  `within-budget` (`ok`), `over-budget` (`info` while provisional, a typed
  `overBudget` list of at most five), `unmeasured` (`params.reason`: `not-run`
  and `unsupported` are `info`; `timeout`, `error`, `stale` (latest snapshot
  over 2 days old) and `unreadable` are `unknown`), `off`. Localized in all
  four catalogs (`dhStorageGrowth*`).
- **Left out, on purpose.** D8's scratch extra rule (expired rows older than
  two windows) needs P2's per-namespace expired count, which does not exist
  yet. Per-namespace budget overrides belong to the page (P5 / RET-7).
- **Tests.** `test/adr1221-namespace-growth.test.ts` (10). Sabotage witness:
  storing a timeout as a measured day with no groups reddens the timeout and
  throw tests (2 of 10 red); restored by copy.

## A+ exit test

From the plan, corrected:

1. No namespace is unclassified. (Met in the committed catalog: 609 of 609.)
2. The sweep's query plan uses the index, checked with `EXPLAIN` on real
   Postgres (P2) and `EXPLAIN QUERY PLAN` on SQLite.
3. A row under legal hold survives its expiry, **and the report does not count
   it** (added: the miscount is the defect that actually shipped).
4. A namespace added by an upgrade is not swept until re-confirmed (added: this
   is the "nothing deleted by an upgrade" rule as a test).
5. An over-budget namespace raises `storage-growth/over-budget` and the log
   line. (Corrected from "an alert fires": the app raises the signal; paging is
   the operator's.)
6. The reference install has run confirmed for 14 days with `failing` never
   raised. **Blocked on time and on the operator confirming.**

## Evaluation matrix

| Question | Answer |
|---|---|
| Owner | Host infrastructure (`host/retentionClassSweep.ts`, `host/storageGrowthGauge.ts`, storage adapters) plus the existing `data-health` feature package for routes and the page |
| Toggle or flag | No feature toggle. `OPENWOP_RETENTION_CLASS_SWEEP`, `OPENWOP_RETENTION_CLASS_*` knobs, `OPENWOP_RETENTION_CLASS_MIN_REPORT_DAYS`, existing `OPENWOP_RETENTION_SWEEP_DRY_RUN`, `OPENWOP_STORAGE_GROWTH_GAUGE` |
| Workflow, node pack, agent pack, chat | None — host infrastructure. No agent tool may confirm a sweep |
| Public surface | Host-extension routes under `/host/openwop-app/data-health/retention…` |
| RBAC and tenant isolation | `requireSuperadmin` on every route, fail-closed. The sweep is host-wide by design; reports and logs carry namespaces and counts, never tenant ids. Holds are honoured in the database selection |
| Replay and fork | No run state is in `host_ext_kv`; run retention is ADR 0371 / 1172 and is untouched. Workflow definitions and revisions are `permanent` |
| Frontend | One page in `settings/` from `ui/` primitives, one Data Health line, links from Data Catalog. No chat UI |

## RFC verdict

Host-extension only. No RFC. Routes are under `/host/openwop-app/*`.

## Plan-vs-architecture corrections

- **RET-4 "replace per-feature purgers".** There are three lanes. One folds in
  (D7); the tenant-policy lane cannot.
- **Rollback line "report-only for two weeks before it deletes".** Kept as a
  minimum before the first confirmation on an existing install; it is not a
  timer that turns deletion on.
- **RET-6 "from the storage-growth gauge".** That gauge has no namespace and no
  bytes. The per-namespace numbers come from `kvNamespaceStats`, moved from an
  on-demand deep pass to a daily, time-boxed one.
- **RET-7 "per class".** Windows are declared per namespace inside a class, so
  the page confirms per class and overrides per namespace.
- **RET-5's "operator banner"** was already delivered as a Data Health line
  (ADR 1172 D5). This ADR follows that, not the plan.

## Amendments this ADR makes

- **ADR 1177, "What this does not do yet", row P3** — add:
  > **DECIDED 2026-12-03:** the deleting sweep is ADR 1221. It selects by
  > `expires_at`, deletes only where an operator confirmation covers the exact
  > namespace and window, and never because a report-only period elapsed.
- **ADR 1177, Decision, first bullet** — add:
  > **CORRECTED 2026-12-03 (ADR 1221, Context).** `kvCountOlderThan` takes no
  > legal hold, so `pastWindow` counts a held tenant's rows, which no sweep may
  > delete. ADR 1221 P2 replaces the count with one that shares the sweep's
  > selection. Until then read `pastWindow` as an upper bound.
- **ADR 1172, "What this does not do yet"** — add:
  > **DECIDED 2026-12-03:** both items are ADR 1221 (sweep, budgets, page) with
  > ADR 1220 D4 (the `expires_at` writer).
- **ADR 1182, "What this PR does not do yet", "Act on `retention` (WS9)"** — add:
  > **DECIDED 2026-12-03:** ADR 1220 D4 writes it; ADR 1221 acts on it.

## Open questions

- [ ] Batch and tick figures on the smallest database a pack provisions.
      Unknown — P3 measures; D5's defaults are borrowed, not derived.
- [ ] Budget values (D8). Provisional until P6.
- [ ] How many of the 57 age-out stores already have a non-permanent class.
      Unknown — P1.
- [ ] Whether 524 `permanent` declarations are considered choices or defaults.
      Assumed out of scope: reclassifying one is a declaration change that this
      ADR's D2 then treats as "new since you confirmed".
- [ ] The admin hold routes are gated by `authAdmin` (`routes/admin.ts:151`).
      Whether that is the same bar as `requireSuperadmin` was not checked. If it
      is weaker, the page must not offer hold changes (it does not, D6).
