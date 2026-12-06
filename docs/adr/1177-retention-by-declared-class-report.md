# ADR 1177 — Retention by declared class, report only

Status: Accepted (2026-11-27). Phase P1 implemented in the PR that carries this
ADR. Data A+ plan Wave 2, WS9 tasks RET-2 and RET-4 (first step).

The retention dry run now reports, for every collection whose ADR 1182
declaration has a non-permanent retention class, how many rows were last
written before the class window. Nothing is deleted. Host-only: no wire change,
no RFC.

## Context

ADR 1182 made retention a declared fact per collection:

| Class | Window |
|---|---|
| `permanent` | none (needs a reason) |
| `operational` | N days |
| `event` | N days |
| `scratch` | N hours |

Today's purgers are written by hand per feature (ADR 0077). The plan replaces
them with one sweep by class. Its rule (RET-4) is two weeks report-only before
anything is deleted, so the first step is to measure what such a sweep would
remove.

## Decision

- `buildRetentionClassReport(storage, now)` walks the data catalog. For each
  declared non-permanent collection it counts the total rows and the rows whose
  `updated_at` is before `now − window`. Both counts run in the database
  (`kvCount`, new `kvCountOlderThan`). The cutoff is built in UTC, from the
  `toISOString` text the store already writes.

  > **CORRECTED 2026-12-03 (ADR 1221, Context):** `kvCountOlderThan` takes no legal hold,
  > so `pastWindow` counts a held tenant's rows, which no sweep may delete. ADR 1221 P2
  > replaces the count with one that shares the sweep's selection. Until then read
  > `pastWindow` as an upper bound.

- `reportRetentionDryRun` carries it as `classes`. The dry-run log emits one
  `retention_class_dry_run` line per collection with rows past its window, or
  with no age count available.
- `kvCountOlderThan` is optional on `Storage`. It is implemented for Postgres and
  SQLite in lockstep; a backend without it reports `pastWindow: null`.

The age test is the last write (`updated_at`). For a store whose rows carry their
own expiry (media), this is an approximation, and that store's own sweep stays in
charge.

## What this does not do yet

| Phase | What | Plan task |
|---|---|---|
| P2 | Index `updated_at`, or an `expires_at` column filled from the class, on `host_ext_kv` | RET-3 / DOC-2 |
| P3 | The sweep that deletes by class, honouring legal holds, after the report-only fortnight | RET-4 |
| P4 | Required classes on every namespace, as the ADR 1182 batches reach them | RET-2 |

> **UPDATED 2026-12-03 (ADR 1220 D4):** row P2: the `expires_at` option, written at the
> write seam, with a new `(ns, expires_at)` index.

> **UPDATED 2026-12-03 (ADR 1221):** row P3: the deleting sweep is ADR 1221. It selects by
> `expires_at`, deletes only where an operator confirmation covers the exact namespace and
> window, and never because a report-only period elapsed.

Without P2 the count scans the prefix's rows in the database. It runs only in
the dry run, at most hourly, so it is acceptable until P2.

## White-label and existing installs

No migration and no deletion. Operators who run `OPENWOP_RETENTION_SWEEP_DRY_RUN=true`
see the new lines.

## Tests

`backend/typescript/test/adr1177-retention-class-report.test.ts` (4 cases):

| Case | What it pins |
|---|---|
| 1 | past-window rows counted, fresh and permanent rows not |
| 2 | window units |
| 3 | the age count on real Postgres |
| 4 | the dry run carries the report |
