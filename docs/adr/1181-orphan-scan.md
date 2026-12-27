# ADR 1181 — Report-only orphan scan over the catalog's declared references

Status: Accepted (2026-11-28). Phase P1 implemented in the PR that carries this
ADR. Data A+ plan Wave 3, WS12 (referential integrity), item REF-7. Builds on
ADR 1182 (the data catalog). Host-only: no wire change, no RFC.

## Context

ADR 1182 made every one of the 607 collections declare what it points at:
`references: [{ field, target, onDelete }]`, 363 references in all. Nothing read
those declarations against the data. Orphans (a row whose referenced record was
deleted without a cascade) could only be found by hand-written probes, one
store at a time. WS12 needs, in order: a measurement (REF-7, this ADR), a delete
engine that honours `onDelete` (REF-2), and a cleanup of what the measurement
finds (REF-8).

## Decision

### D1 — Report only. The scan never deletes or writes a data row

`host/orphanScan.ts` `scanOrphans` reads and counts. Its only writes are its own
bookkeeping rows, all outside the `hostext:` keyspace: the day-done marker
(`orphan-scan:day`), the in-progress lease (`orphan-scan:lease`), the rotation
cursor (`orphan-scan:cursor`) and its last report (`orphan-scan:last`). Legal holds are irrelevant because nothing is
deleted. The delete engine (REF-2) and cleanup (REF-8) are separate phases with
their own ADRs.

### D2 — Bounded, sampled reads

- Each source namespace is read at most `OPENWOP_ORPHAN_SCAN_ROWS_PER_REF` rows
  (default 2000), a page of 500 at a time through `kvListPage`, never a
  whole-namespace `list()`. Every reference from that source is evaluated over
  the same rows.
- Each reference looks up at most the same number of referenced ids, with a
  per-run cache. kv has no multi-key read, so these are `kvGet` point reads, at
  most 4 in flight (corrected by the review below; it was 25). Runs use the one
  multi-key read Storage has, `getRunsByIds`, 25 ids per query.
- Rows of a longer namespace nested under the source's key prefix
  (`approval:…` under `approval`) are skipped, not counted as the parent's.
- A reference that hit either bound reports `truncated: true`: its count is a floor.

> **CORRECTED 2026-11-28 (PR review) — D2 bounded each source but not the pass.**
> 263 resolvable references × up to 2000 point reads, 25 at a time, is hundreds
> of thousands of queries in one pass against a small Postgres pool (the
> CLAUDE.md connection-budget class), and the pass ran inline BEFORE the
> retention sweep, delaying it. Now:
>
> - **A pass budget.** Before each scannable reference the scan checks a
>   wall-clock budget (`OPENWOP_ORPHAN_SCAN_BUDGET_MS`, default 60 s) and a read
>   budget (`OPENWOP_ORPHAN_SCAN_MAX_READS`, default 20000; every source page,
>   point read, multi-key read and `suspect` probe counts as one). When either is
>   spent it stops. The report then says `truncated: 'budget'` and carries
>   `coverage: { scannable, startAt, nextAt, notReached, reads }`. Unreached
>   references are absent from `references` and the totals. A pass overruns by
>   at most the one reference in flight.
> - **Rotation.** The resolvable references form one list in catalog order. A
>   pass starts at the stored cursor (`orphan-scan:cursor`), wraps, and stores
>   where it stopped, so successive nights cover different references instead of
>   always the first N. A complete pass resets the cursor to 0. Because a budgeted
>   report covers a slice, Data Health's counts are "in the references checked
>   last night", which is what its text already says (`checked` = references
>   reached).
> - **Lower fan-out.** 4 concurrent point reads, not 25.
> - **After the sweep.** See the D6 correction.
### D3 — Never guess a key

How a referenced id maps to the target's row key comes from the target's
declaration only:

| Target | Key looked up | Status when it cannot |
|---|---|---|
| `tenantKey` `indexed` / `field` / `host-global` | `hostext:<target>:<id>` (the keying says the tenant is not in the key) | — |
| `tenantKey` `id-prefix` with `rowKey: { kind: 'tenant-id', separator }` | `hostext:<target>:<source row tenantId><sep><id>` | row without `tenantId` → `skipped` |
| `tenantKey` `id-prefix` without `rowKey` | — | `unresolvable`, target listed in `needsRowKey` |
| `run` | the runs table, by run id | — |
| `wfreg` | `wfreg:<id>` | — |
| `sql:<table>` | — | `unsupported` (no generic point read) |
| a field declared against several targets | — | `unresolvable` (polymorphic) |
| a target that is not a registered collection | — | `unresolvable` |

`rowKey` is a new, optional field on `CollectionDeclaration` (ADR 1182), allowed
only with `tenantKey: 'id-prefix'`. It is part of the set-once canonical form.
This PR adds the field and declares it nowhere, so the committed catalog is
unchanged. Each target gets its hint in a later PR, after someone reads its
`idOf`. Measured: `chat:conversation` uses `${tenantId}:${id}` and
`campaign-orchestration:campaign` uses `${tenantId}::${id}`, so the separator
really does vary.

A resolvable reference that resolves NONE of ≥ 20 checked ids while the target
holds rows is reported `suspect`: the derived key scheme is probably wrong.
Those ids are not counted as orphans. This catches a target whose `idOf` is
composite even though its keying is not `id-prefix`, and the WF-SHARE-1 shape
of two handles with different `idOf` over one namespace (`media:asset`).

### D4 — `keep` references are reported, never counted

`onDelete: 'keep'` declares that dangling ids are allowed. Those references are
scanned, and their missing-target rows are reported as `dangling` (status
`kept`). They never enter `orphans` or `totals.orphans`.

### D5 — Ids only, never content

Per reference the scan reports `{ source, field, target, onDelete, status,
scanned, checked, orphans, dangling, crossTenant, skipped, sampleIds,
truncated, reason? }`. `sampleIds` holds at most five SOURCE row ids. No row
content is reported.

> **CORRECTED 2026-11-28 (PR review) — samples carried tenant ids.** A source
> row id can lead with its tenant (`id-prefix` keying), and the report row is
> host-global: tenant teardown and erasure never clear it. Rather than register
> it with teardown, the report now stores **no tenant id at all**
> (`sampleIdFor`): an `id-prefix` source with a `rowKey` hint is cut to the id
> after `<tenant><sep>`; one without a hint (scheme unknown) gives no sample; and
> any remaining id that still contains the row's `tenantId` gives no sample. The
> counts are unaffected. No other field of the report carries a tenant id
> (`crossTenant` is a count). `crossTenant` counts referenced rows that exist but carry a
different `tenantId` than the source row. A bare-id key cannot see this kind of
leak, so it is reported apart from orphans and not counted as one.

### D6 — Nightly, one lease, one row, Data Health

`runOrphanScanOnce` runs from the retention daemon's hourly tick, after the
integrity gauges. That tick already runs under the worker contract. The scan
runs once per UTC day across instances (a kv lease, the ADR 1104 shape).
`OPENWOP_ORPHAN_SCAN=false` turns it off. It logs one `orphan_scan_report` line
of totals with no ids, and stores a compact report in one kv row: totals, every
reference that is not clean, the `needsRowKey` list, and nothing else.

> **CORRECTED 2026-11-28 (PR review) — when and how it runs.** The first cut ran
> inline after the integrity gauges, BEFORE the retention sweep, and claimed the
> day before scanning, so an error mid-scan silently skipped the day. Now:
>
> - It runs in the tick's `finally`, after the sweep, on every path out of the
>   tick (the dry-run and sweep-disabled early returns included). It can no
>   longer delay the sweep.
> - Two instances never scan at once: a 30-minute in-progress lease
>   (`orphan-scan:lease`, CAS, expires on its own if the holder dies), released
>   when the pass ends either way.
> - The day-done marker (`orphan-scan:day`) is written only after the report and
>   the cursor are stored. A pass that throws marks nothing, so a later tick the
>   same day retries. The marker is re-read after the lease is taken, so an
>   instance that lost the race to a finished pass does not scan again. Data
Health (ADR 1167) shows it as the `orphans` check:

- `not-run` (info) when no report is stored yet.
- `clean` (ok) when no orphans were found.
- `found` (info) when orphans were found.

Every one of these says how many references could not be checked and whether
any count was sampled. `found` is deliberately `info`, not `attention`. Nothing
can clean orphans until REF-8, and `attention` fails `scripts/doctor.mjs`, so
an operator's pre-upgrade check would fail on old data they cannot act on yet.
REF-8 should raise it to `attention`.

> **CORRECTED 2026-12-03 (ADR 1222 D5):** REF-8 is ADR 1222 D5. `found` is raised to
> `attention` only after an install's first completed cleanup.

> **CORRECTED 2026-11-28 (grade-workflows P1) — a workflow id resolves the way
> the runtime resolves it.** The first cut resolved a `wfreg` reference by a
> stored `wfreg:<id>` row only. Chain-backed workflows (`host/chainBackedWorkflows.ts`)
> are registered in memory at boot and have no stored row, so their revision rows
> (`workflow:revision`, `onDelete: cascade`), budgets, eval sets, debug pins and
> ownership rows were all counted as orphans. Data Health showed false counts.
> A delete engine acting on that report would have deleted the revision rows a
> paused run needs to resume across a chain-version bump (grade-data D-1).
>
> Now a `wfreg` id is live if, in order: `getChainBackedWorkflow(id)` returns it
> (no read), the stored `wfreg:` row exists, or the host workflow catalog
> (`HostAdapterSuite.workflowCatalog.getWorkflow`, passed in by the retention
> daemon) resolves it. The catalog covers the host-pinned and fixture ids. The
> `suspect` guard applies to `wfreg` too: when none of ≥ 20 checked ids resolve
> while the registry holds workflows (a stored row or a chain-backed one), the
> reference is `suspect`, not orphans. Test: `test/adr1181-orphan-scan-workflows.test.ts`.
>
> **REF-2 must re-check every id at delete time through this same resolver.**
> The nightly report is evidence for a person, never a delete list: a workflow
> can be registered at boot, re-registered, or resolved by a source the report's
> instance did not have. A delete engine that trusts a stored report, or that
> resolves a workflow id any other way than the runtime does, deletes live data.

> **CORRECTED 2026-11-28 (grade-data ORS-1..4, OBS-2) — declarations the scan
> could never resolve, and cross-tenant hits reported as clean.**
>
> - ORS-1: `hostevent:binding.workflowId` pointed at `workflow:ownership`, which
>   is declared `indexed` but keys rows `${tenantId}:${workflowId}`, so a bare id
>   never resolved. It now points at `wfreg`, which is what the binding needs to
>   exist. No other reference targets `workflow:ownership`.
> - ORS-2: `canvas.ownerSubject` and `scheduler:job.ownerSubject` named an object
>   field, which the scan skips. Each is now `ownerSubject.id`, declared against
>   both `projects:project` and `roster` (a subject is a project or an agent), so
>   the scan reports it polymorphic instead of skipping it silently.
> - ORS-3: `review:decision.gateId` is an approval id or a runtime interrupt id.
>   It is declared against `approval` and `sql:interrupts` (polymorphic).
> - ORS-4 / OBS-2: a reference with cross-tenant hits and no missing ids reported
>   `clean`. It now reports `cross-tenant` (a reference with orphans stays
>   `orphans` and keeps its count). The totals gain `referencesCrossTenant`. Data
>   Health gains the `cross-tenant` code (info), and every `orphans` check carries
>   `crossTenant`, `crossTenantReferences` and `suspect` in its params, localized
>   in four locales. Tests: `test/adr1181-orphan-scan-cross-tenant.test.ts`, the
>   new declaration case in `test/adr1181-orphan-scan-catalog.test.ts`, and the
>   SPA case in `settings/__tests__/dataHealthPage.test.tsx`.
>
> Not done: a generic check (CAT-12) that each declaration's `tenantKey` matches
> how its `idOf` builds keys. The declaration does not carry `idOf`, so that
> check needs the collection registry, not the catalog.

## The plan over the in-repo catalog (measured 2026-11-28)

`test/adr1181-orphan-scan-catalog.test.ts` boots the app, then scans an empty
memory store with the real catalog. 607 stores, 363 declared references:

| | References |
|---|---|
| **Resolvable** | **263** (230 to other collections, 19 to `run`, 14 to `wfreg`) |
| Unresolvable: `id-prefix` target without `rowKey` | 84 |
| Unresolvable: polymorphic field | 9 (`advisory:board.contextRefs` → 2 targets, `comments:thread.resourceId` → 7 targets) |
| Unsupported: `sql:` target | 7 (`sql:user_agents`, `sql:byok_secrets`) |

On the empty store the scan reported 0 orphans, 0 dangling, 0 suspect and 0 rows
read. The test keeps every declared reference accounted for, and keeps
resolvable ≥ 263. That number is a floor, raised as hints land.

**The 20 targets that need a `rowKey` hint** (they cover the 84 references):
`agent-profile`, `brand:brand`, `campaign-brief:ad-angle`,
`campaign-brief:brief`, `campaign-intel:spend-cap`,
`campaign-orchestration:campaign`, `chat:conversation`, `chat:tool-summary`,
`chatwidget:config`, `chatwidget:thread`, `creative-briefs:brief`,
`kb:collection`, `kb:document`, `knowledge-sync:source`,
`podcast-episode-profile`, `podcast-speaker-profile`, `podcasts:show`,
`priority-matrix:list`, `roster`, `strategy:record`.

## Alternatives weighed

- **Probe both separators (and the bare id) and count a hit on any.** Rejected.
  A hit under the wrong key is unlikely, but a miss under the wrong scheme reads
  as an orphan, and REF-8 will act on these counts. A one-line hint per target
  is cheaper than a wrong cleanup.
- **Use the collection handle's `idOf`.** The registry does not hold handles,
  and `idOf` maps a row to its key, not a referenced id to a key.
- **Derive the scheme from sampled target rows** (`key === row.id`?). This works
  only when the target has rows, and it makes resolvability depend on the data.
  The plan has to be listable on an empty store. The runtime `suspect` check
  keeps the data-dependent part as a guard instead.
- **A separate daemon.** Rejected. ADR 0077 says there is one retention loop,
  and the integrity gauges already ride it.
- **Scan SQL tables generically.** There is no generic accessor. `user_agents`
  and `byok_secrets` can get point reads later if REF-2 needs them.

## What this does not do

- It deletes nothing (REF-2, REF-8).
- It declares no `rowKey` (follow-up, per target, after reading each `idOf`).
- It does not localize the Data Health `orphans` check in the SPA. The page
  falls back to the backend's English for an unknown `id/code`, and the
  `dhOrphans*` strings in three locales are a follow-up.
- It does not resolve polymorphic fields. That would need a discriminator field
  in the declaration.

## Tests

- `test/adr1181-orphan-scan.test.ts` (12 cases):
  - counts, ids only, cross-tenant hits;
  - `keep` reported as dangling, never in totals;
  - `id-prefix` unresolvable without `rowKey` and tenant-scoped with it;
  - SQL, polymorphic and unknown targets;
  - the row bound and `truncated`;
  - nothing written or deleted;
  - nested namespace rows excluded;
  - `suspect`;
  - dotted paths;
  - `rowKey` refused off `id-prefix`;
  - the nightly pass: daily lease, no ids in the log line, stored report, Data
    Health `not-run` → `found`, kill switch;
  - the compact form.

  Sabotage-checked: removing the nested-namespace exclusion reddens cases 1 and 7.
- `test/adr1181-orphan-scan-catalog.test.ts` (3 cases): the plan over the real
  catalog, above.
- `test/adr1181-orphan-scan-budget.test.ts` (7 cases, review): the read budget
  stops the pass with `truncated: 'budget'` and the unreached count, and the next
  night resumes from the cursor; the wall-clock budget stops it; a failure
  mid-scan writes no day marker, releases the lease, and a same-day retry runs;
  two concurrent ticks run one scan; a live lease keeps another instance out and
  an expired one does not; samples carry no tenant id.
- `test/adr1181-orphan-scan-tick.test.ts` (2 cases, review): on the daemon tick
  the scan runs after the sweep's last step, and still runs when the tick
  returns early.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | Report-only scan, nightly job, stored report, Data Health check, `rowKey` field | this PR |
| P1 review | Pass budget + rotating cursor, fan-out 4, runs after the sweep, lease + done-on-success marker, tenant-free samples | this PR |
| P2 | Declare `rowKey` for the 20 targets; raise the resolvable floor | **partly implemented 2026-12-25**: 11 of 20 hinted (`campaign-orchestration:campaign`, `chat:conversation` and `roster` before this; `brand:brand`, `campaign-brief:brief`, `knowledge-sync:source`, `podcast-episode-profile`, `podcast-speaker-profile`, `podcasts:show`, `priority-matrix:list`, `strategy:record` now). Floor 260 → 371 (measured). Left on purpose: eight keyed `tenant:org:id` or longer (`campaign-brief:ad-angle`, `campaign-intel:spend-cap`, `creative-briefs:brief`, `kb:collection`, `kb:document`, `chat:tool-summary`, `chatwidget:config`, `chatwidget:thread`), which a `tenant-id` hint would mis-parse and need a composite `rowKey` kind; and `agent-profile`, whose key goes through `agentStorageId` |
| P3 | SPA strings for the `orphans` check | follow-up |
| REF-2 | Delete engine honouring `onDelete` | separate ADR |
| REF-8 | Cleanup of what the scan finds; raise `found` to `attention` | separate ADR |

> **CORRECTED 2026-12-03 (ADR 1222 D5):** row REF-8: REF-8 is ADR 1222 D5. `found` is
> raised to `attention` only after an install's first completed cleanup.
