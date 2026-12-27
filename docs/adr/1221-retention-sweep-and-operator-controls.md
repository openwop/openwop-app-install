# ADR 1221 — The class retention sweep, its operator confirmation, and growth budgets

Status: Accepted — P5 (the Data retention page) implemented 2026-12-25, see "P5, as built"; P7a (D2's third rule and the first two folded stores) implemented 2026-12-25, see "P7a, as built"; P7b (three more folded stores) implemented 2026-12-26, see "P7b, as built"; P6 (the daily namespace snapshot, provisional budgets and the `storage-growth` check) is implemented in #6805; P2a (the selection, its index and a hold-aware report) is implemented 2026-12-22 and P2b (the report daily, stored, on Data Health) 2026-12-23, see "P2, as built"; P3 (the sweep leg, inert until P4's confirmations) is implemented 2026-12-23, see "P3, as built"; P4 (confirmations, system covers, keep overrides, pause, and their routes) 2026-12-23, see "P4, as built"; P1, P5 and P7 are not started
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

### P7a, as built (2026-12-25): D2's third rule, and the first two folded stores

- **The fold.** `foldAgeOutIntoClassSweep(ns, ttl)` (`retentionClassSweep.ts`)
  replaces a store's `registerKvAgeOut` call. It declares the store
  plain-delete-safe and records the TTL it aged out on
  (`declareFoldedAgeOut`, `retentionClassConfirm.ts`).
- **D2 rule 3.** `classCoverage` covers a folded store for its class window when
  that window equals the old TTL. It records `auto.reason: 'migrated-age-out'`.
  Unlike the first two rules, this one is granted whenever the sweep asks, not
  only at first sight: a folded store was seen, with rows, long before it was
  folded. A keep override still wins. A shorter class window is not covered,
  because it would delete sooner than the lane the operator already had.
- **Which stores can fold this way.** The class sweep ages rows on `updated_at`,
  so a store qualifies only when its age-out field is set to the write time on
  every write. `collab:attach:day` and `collab:turn:day` qualify: daily counters
  aged on `updatedAt`, which each write sets. Their classes (48 hours, 2 days)
  equal their TTL (2 days). Their rows reference nothing outside kv, and carry a
  JSON `tenantId`, so D4 resolves them under a hold as `kvAgeOut` did.
  A store aged on a field that is not the write time (`createdAt` on a row that
  is updated later, `expiresAt`, `processedAt`) needs an `expiresOf` writer
  instead, which is a later step.
- **Ratchet.** `KV_AGE_OUT_CEILING` 67 → 65. Both namespaces leave
  `AGE_OUT_CLASS_OVERLAP`. A new steward case checks that every folded store's
  class window equals its TTL and that its `kvAgeOut` registration is gone.
- **Tests.** `adr1177-retention-class-report.test.ts` 9e: a folded store first
  seen with rows is covered at its TTL, not at half of it, and not over a keep.
  9f: on one fixture, the `kvAgeOut` registration and the fold delete the same
  rows at +1 day (none) and +3 days (all). Sabotage: grant rule 3 at any window →
  9e is red.

### P7b, as built (2026-12-26): three more folded stores, and the ones left

Folded: `builder-pair:suggestion` and `builder-pair:room` (scratch, 24 hours, was
`ttlDays: 1`) and `settings:byok-usage` (operational, 90 days). For each, every
writer was read: each write stamps `updatedAt` with the write time (the suggestion
puts and the decide update, the room's three index writes, the usage counter's
one CAS). Their rows carry a `tenantId`, so D4 resolves them under a hold. The
sweep deletes through the collection, so the tenant-index markers go with the
rows, as with `kvAgeOut`. `KV_AGE_OUT_CEILING` 65 → 62.

Read and left on `kvAgeOut`, with the reason:
- `builder-pair:context`: binding a run id rewrites the row without touching
  `updatedAt`, so the row's write time is not its age.
- `agent:tool-boundary`: frozen rows are stamped `updatedAt: f.anchorAt`, an
  earlier instant.
- `collab:turn:memory`, `chatwidget:thread`: `updatedAt` is `max(previous, now)`,
  so another instance's clock can put it ahead of the write. `chatwidget:threadsum`
  copies the thread's.
- `paywall:funnel-counts`: its rows also hold sales-ledger counts. Kept out of a
  retention change until someone who owns the money surface reads it.
- `computer-use:session`: rows record browser steps; that a plain delete leaves
  nothing behind is not yet shown.

Two cases where the class sweep and `kvAgeOut` differ. Both make the class sweep
delete later, never sooner:
- A write that keeps the age-out field: an eraser's tombstone rewrite moves
  `updated_at` but not `updatedAt`.
- `OPENWOP_RETENTION_CLASS_SWEEP=off`, or `kv-expiry-stamp` not yet done: the
  sweep deletes nothing, where `kvAgeOut` would have.

### P5, as built (2026-12-25): the Data retention page

- **Page.** `frontend/react/src/settings/DataRetentionPage.tsx`, route
  `/data-retention`, nav "Deployment & customization" (order 64, after Data
  catalog), `superadminOnly`, in the existing `data-health` frontend feature (no
  new feature package, no toggle). Built from `ui/` (`DataTable`,
  `ConfirmDialog`, `Notice`, `StateCard`). It reads `GET …/retention` and calls
  P4's four routes through `dataHealthClient.ts`.
- **What it shows.** A table of the three classes (stores, rows past the
  window, rows kept for a hold, confirmed or not) and a table of every swept
  store (window, rows, expired, held, and its state: kept forever, confirmed,
  covered automatically, new since you confirmed, not confirmed).
- **What it changes.** Confirm (a destructive `ConfirmDialog` naming the count,
  which is what the body sends), revoke, keep forever or stop keeping, pause or
  resume. Each is audited by the backend (P4).
- **Confirm is disabled** while the stored report is missing, over 24 hours old,
  could not read the holds, or could not count a store of that class
  (`confirmBlockedReason`, mirroring `confirmClass`). It also shows why. The
  refusals the page cannot predict (an older install's report history, a
  count that changed) come back as the 409's message inside the dialog.
- **Data Health.** The `class-retention` `reported` line now says nothing is
  deleted until a class is confirmed on the page. D6's fuller code set
  (`report-only`, `new-since-confirmed`, `active`, `paused`, `failing`) is not
  built here. It needs the sweep's run state on the report, and is left to a
  follow-up (P5b).
- **Not built.** Longer-window overrides and growth budgets on the page (D6
  lists both). The backend has no route for either yet, so the page offers
  only keep-forever.
- **Tests.** Cases in `dataHealthPage.test.tsx` (no new file: the test-file
  cap). Confirm is disabled with a 30-hour-old report and with none. A fresh
  report enables it, and the dialog sends exactly the count shown. A 409 stays
  in the dialog. A 403 shows the denied card. Sabotage: enable the button
  unconditionally → the first case is red.

### P4, as built (2026-12-23): confirmations, system covers, keep, pause

`host/retentionClassConfirm.ts`, branch `feat/adr1221-p4-confirmations`. The
daemon now passes `classCoverage(storage)` to the sweep, so the sweep deletes
where a confirmation or a system cover holds `(namespace, window)`, and nowhere
else. The plain-delete gate from P3's review stands: a covered namespace not
declared with `declarePlainClassExpiry` is still kept as `needsExpiryHandler`.

- **Storage (decision, where D2 said a declared `retention:class-setting`
  collection):** plain host kv keys, as P2b stored its report:
  `retention-class-confirm:<class>`, `retention-class-ns:<ns>`,
  `retention-class-sweep:paused`, `retention-class-report:first`. They hold
  namespace names, windows, counts and the superadmin's principal id, no tenant
  data. A `hostext:` collection would sit in the catalog the sweep walks, and its
  declaration would add nothing a reader of these keys needs.
- **A confirmation** is D2's record, `covered` taken from the stored report's
  rows of that class with the windows the report used. Coverage is an exact
  `(ns, windowMs)` match, so a namespace added to the class, or a window an
  upgrade shortened, is not covered until the class is confirmed again; the
  read route marks such a row `newSinceConfirmed`.
- **Refusals (409, `reason`):** `no_report`; `report_stale` (older than 24 h);
  `report_incomplete` (a failed hold read, or a row of the class with no expired
  count); `report_history_short` (an install that predates 0.27.0 confirming a
  class for the first time needs `OPENWOP_RETENTION_CLASS_MIN_REPORT_DAYS`,
  default 14, since the first daily report; P2b keeps one report, so the daily
  pass now records the first one's time once); `would_delete_mismatch` (carries
  the current count).
- **System covers,** recorded per namespace the first time the sweep asks:
  `row-declared-expiry` (a `registerExpiresOf` namespace) and
  `first-seen-empty` (`kvCount` of its prefix is 0). Each is for the window it was
  granted at. A namespace first seen with rows is never auto-covered, and a later
  empty count does not change that. D2's migrated-age-out rule arrives with D7
  (P7); the new-install rule is the first-seen-empty rule, as D2 says.
- **Keep override** (D6's, built here so the sweep honours it before P5's page):
  wins over every cover.
- **Pause:** a flag the sweep reads each tick; paused (or unreadable) means the
  tick counts and deletes nothing (`paused: true` on the result).
- **Routes** (superadmin, closed bodies, under `/host/openwop-app/data-health`):
  `GET retention`; `POST retention/classes/:class/confirm` `{ wouldDelete }`;
  `POST retention/classes/:class/revoke` (empty body);
  `POST retention/namespaces/:ns/keep` `{ keep }` (404 unless a declared
  non-permanent namespace); `POST retention/pause` `{ paused }`. Each writes its
  D3 audit row: `retention.class.confirmed`, `.revoked`, `.override_set`,
  `.paused`, `.resumed`.
- **Tests:** `adr1177-retention-class-report.test.ts` § 9 (the refusals, exact
  coverage, a later namespace and a shortened window uncovered, first seen empty,
  keep, revoke and pause through the sweep, the first-report mark) and
  `adr1167-data-health.test.ts` case 6b (the routes over HTTP: 403, 400, 404,
  409 with the current count, and the audit rows). Sabotage: match coverage on
  the class only, not `(ns, window)` — 9a goes red.
- **Still owed:** D1's expiry handlers for namespaces whose rows point outside
  kv (media, replay chunks); the P3 timing measurement, which can now run on a
  scratch install with a confirmed class.

### P3, as built (2026-12-23): the sweep leg, inert until P4

`host/retentionClassSweep.ts`, called from the hourly retention tick before the
dry-run gate. Branch `feat/adr1221-p3-class-sweep`.

- **Inert in production by construction.** The delete path runs only where a
  coverage predicate says a confirmation covers `(ns, window)` (D2). The
  confirmation records are P4's, so the production predicate is
  `NOTHING_COVERED`: every tick counts and deletes nothing. P4 supplies the
  predicate. The tests inject coverage to exercise the delete path.

  > **CORRECTED (review of #7484):** "P4 changes nothing below the predicate" was
  > false for a namespace whose row points at content outside kv. `analytics:replay`
  > is a 30-day `event` class whose row indexes blob-stored recordings, and it has no
  > `onDeleted` hook, so a plain delete would strand the recordings. The sweep now
  > deletes only in namespaces declared with `declarePlainClassExpiry` (fail closed);
  > any other covered namespace is reported `needsExpiryHandler` and kept. D1's
  > expiry handler (media `removeMediaEntry`, replay chunks) is P4's to build before
  > such a namespace can be swept.
- **Readiness:** every namespace is `not-ready` until the `kv-expiry-stamp`
  conversion (ADR 1220 P4) is done. The sweep reads only its done mark, by id,
  so it does not depend on that PR landing first.
- **Mode, lease, holds, batches:** as D1, D3, D4 and D5
  (`OPENWOP_RETENTION_CLASS_SWEEP`, the dry-run flag forces `report`; a CAS'd
  hour lease; a failed hold read deletes nothing; the D5 knobs and a
  round-robin cursor).
- **Unchanged since the page (an addition to D1).** `kvExpiredPage` rows now
  carry `version`. The sweep re-reads the row with `kvGet`, skips it if the
  version moved (`changed`; a rewrite refreshed its `expires_at`), and deletes
  with a compare-and-delete on the text and version it read, through the
  collection (`compareAndDeleteRaw`, so the namespace's cascade runs). D1 said
  `deleteById`; that is not conditional, so a row rewritten between the page and
  the delete would have been deleted on the stale reading. Markers follow
  `compareAndDelete`'s posture: left for read-side self-healing.
- **The re-check** uses the current declared window against `updated_at`
  (`recheckKept`). A namespace with only an `expiresOf` rule and no class is not
  swept here; that is ADR 1219 P6.
- **Audit:** one `retention.class.swept` per namespace per tick that deleted or
  failed anything, on the `__host__` chain, counts only.
- **Not done: the timing measurement on a small Postgres** (P3's row). It needs
  a heavy-slot run with covered namespaces, which production cannot have before
  P4; the D5 figures stay unmeasured starting values until then.
- **Tests:** `adr1177-retention-class-report.test.ts` case 8 (no confirmation,
  not ready, report mode, a failed hold read, unresolved under a hold, the
  stale-stamp re-check, a row rewritten after the page; and a covered delete
  through the collection, once per hour). The storage contract pins the page's
  `version`.

### P2, as built (2026-12-22): P2a, with P2b split out

P2 is split. **P2a** (this record) is the selection and the report's hold-aware
count. **P2b** is "always on, stored daily": run the class report once a UTC day
on the `claimHour` lease outside the dry-run gate, keep the latest copy, and show
it on Data Health. P2b needs no new storage and reads what P2a built.

- **`kvExpiredPage` / `kvCountExpired`** on both adapters (`storage.ts`, the
  `kv` port, `storageScopeMap`). Both are built from one fragment per adapter,
  `pgKvExpiredWhere` / `sqliteKvExpiredWhere`: `ns = ? AND expires_at IS NOT
  NULL AND expires_at < ?` and the held tenants excluded in the database. A row
  with no `tenant_id` stays IN the selection, as D4 requires (the caller
  resolves it). The engine prune's `NOT (tenant_id = ANY(...))` form would have
  dropped it, since NULL there is NULL, so the fragment adds `tenant_id IS NULL
  OR`. The page is keyset-paged on `(expires_at, k)`, written out as `>` / `=`
  terms rather than a row comparison.
- **The index, `host_ext_kv_ns_expires (ns, expires_at)`**, is pg mig 62 and
  sqlite mig 64 (ADR 1215 D9 keeps the ladders two apart). **CORRECTED: a
  full index, not the partial `WHERE expires_at IS NOT NULL` one this ADR
  implied.** pg-mem answers a query through a partial index without applying
  its predicate (pg mig 57's measurement), and a partial index led by `ns`
  would be chosen for every `ns = …` query and hide every row with no expiry.
  ADR 1220's P3 record moved the index here; this is where it landed.
- **The class report** (`retentionClassReport.ts`) keeps `pastWindow` (the
  `updated_at` age test) and adds `expired`, `heldKept` and `unresolved` from
  `kvCountExpired`, reading the held set once. While any hold exists, an
  expired row with no `tenant_id` (every collection without a `tenantOf`; 52
  are `tenantKey: 'field'`) may be a held tenant's, so it is `unresolved`, never
  `expired`: the report does not resolve rows, and D4 says it may not count a
  row the sweep would keep. The query's `untenanted: 'only'` option, in the
  shared fragment, counts them. With no hold they are plainly `expired`. A
  failed hold read leaves all three null and sets `holdsUnreadable`; it never
  counts with no holds. (The review lane caught the first draft counting them
  as `expired`.) `pastWindow`
  stays until ADR 1220 P4 stamps the rows written before ADR 1220 P3, which
  have no `expires_at` and so are not yet `expired`.
- **Tests.** The shared storage contract case, on SQLite and real Postgres: a
  held row is in neither the page nor the count, an untenanted row is in both,
  ties order by key, and the cursor resumes exactly. **Not on pg-mem, which the
  P2 row asked for:** pg-mem returns no rows for the whole selection while each
  of its terms alone matches, with or without a held tenant (measured
  2026-12-22), so the case is on the parity file's pg-mem skip list with that
  reason, like 15 other kv cases there.
  `adr1177-retention-class-report.test.ts` cases 5, 5b and, on real Postgres,
  6: `EXPLAIN` of the adapter's own fragment names `host_ext_kv_ns_expires`
  (the plan's exit test).


> **P2b IMPLEMENTED 2026-12-23 (branch `feat/adr1221-p2b-daily-class-report`).**
> - **Daily pass:** `runRetentionClassReportDailyOnce` (`retentionClassReport.ts`) builds the report on the instance that wins the UTC day (a CAS'd `retention-class-report:day` row, the same lease shape as the P6 snapshot), whatever `OPENWOP_RETENTION_SWEEP_DRY_RUN` says, and overwrites ONE stored copy (`retention-class-report:latest`). The retention tick calls it before the dry-run gate. It counts; it deletes nothing.
> - **One copy, no history (decision):** the counts are reproducible from the live tables, and a history would be one more growing store. P4's confirmation records keep what they confirmed, which is the history that matters.
> - **Data Health:** `class-retention` on the cheap pass: `not-run` (info), `reported` (info; namespaces, how many have expired rows, expired, held, unresolved) and `holds-unreadable` (unknown). Never attention: nothing is deleted until an operator confirms (P3–P4), so a large count is information. No alert signal, so ADR 1242's coverage test is unchanged.
> - **Page:** localized in en, es, fr and pt-BR.
> - **Tests:** `adr1177-retention-class-report.test.ts` case 7 (once per UTC day, stored, read back, summed, the unknown case); `dataHealthPage.test.tsx` (the localized line).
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

### P1, first half (2026-12-23): the age-out/class overlap, measured and pinned

- **Measured** on a booted app (`createApp`, `memory://`): **67** `kvAgeOut`
  registrations. **64** of them sit on a namespace whose declaration names a
  non-permanent class, so two lanes already delete those rows on two clocks
  (the shorter wins). The other 3 are on a permanent-class namespace or on a
  prefix that is not a collection. D7 assumed a minority overlapped. In fact
  almost every age-out store already has a class, so P7's folds are mostly
  "drop the registration" plus a TTL check, not new declarations.
- **Pinned** in `test/steward/adr1182-data-catalog-ratchet.test.ts` case 3
  (upstream only: an operator's own registrations must not redden the shipped
  suite): `KV_AGE_OUT_CEILING = 67` only goes down, and
  `AGE_OUT_CLASS_OVERLAP` is the exact list, so a fold removes a name and a new
  overlap cannot land silently. This is also D7's "count only goes down"
  ratchet, which did not exist yet; it pins live registrations, not
  `registerKvAgeOut(` call sites (65 of them; one call site registers several).
- **Not done here.** D7's refusal at import waits until the list is empty or
  P7 decides it can refuse new overlaps only. The second half of P1 (expired
  rows per class on the reference install) still needs production read access.
  The TTL-versus-window comparison per overlap is P7's per-store work.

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
