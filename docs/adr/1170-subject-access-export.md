# ADR 1170 — Subject access export (right of access)

Status: Accepted (2026-11-27). Phase P1 implemented in the PR that carries this
ADR. Data A+ plan Wave 2, WS8.

A person can download a copy of the data the app holds about them, and a
workspace admin can export it for a data-subject request. Each store that keeps
rows about a person registers a read-only **subject exporter** beside its
subject eraser. `exportSubject` resolves the person to every linked key with the
same resolvers erasure uses, calls every exporter, and returns one document with
a per-exporter outcome. Host-only: no wire change, no RFC.

## Context

The app has an erasure fan-out over 142 registered erasers (ADR 0464, 0657), with
a manifest, timeouts, and honest failure counting. It had no way to show a person
their data first. GDPR Art. 15 (right of access) and Art. 20 (portability)
require that, usually within one month, and the data-architecture review graded
subject rights below B for it.

The ADR 0820 workspace exporter (`host/featureDataExport.ts`) is a different
thing: it returns a whole workspace's rows to an admin after a plan downgrade,
not one person's rows.

## Decision

### D1 — A registry that mirrors the erasure seam

`registerSubjectExporter(fn, { mirrors })` in `host/subjectExport.ts`. The
exporter must be a named function (its name is the id an operator sees, the
WF-CONS-2 rule). `mirrors` lists the erasers whose data it returns.

The contract: read only; scoped to the tenant it is given; the subject's own
rows only; no secrets.

### D2 — Same key resolution as erasure

`resolveLinkedSubjectKeys` is the erasure seam's two-hop resolver, exported. An
export therefore reaches exactly the keys an erasure would delete. A row reached
through two linked keys is listed once.

### D3 — Honest outcome

The rules copied from erasure:

- an exporter that throws or exceeds its budget (15 s per key,
  `OPENWOP_SUBJECT_EXPORT_TIMEOUT_MS`) is counted in `failed` and named in
  `failedExporters`;
- a resolver failure counts too;
- `foundNothing` is true only when every exporter answered with no rows.

Each section is capped at 10,000 rows. A cut section is named in `truncated`,
never cut silently.

### D4 — Secrets are dropped twice

Exporters must not return credentials. As a second line, `scrubSecrets` drops
fields whose names are credential-shaped (exact names, so `tokenCount`
survives) and the document reports how many it dropped. The users exporter is an
explicit allowlist: the session epoch, revoked token families and IdP trust
bindings are security state, not the person's data.

### D5 — Two doors

| Door | Who | Tenants | Key |
|---|---|---|---|
| `GET /host/openwop-app/account/data-export` | the signed-in person | personal workspace plus every shared workspace they belong to | the authenticated caller |
| `GET …/consent/orgs/:orgId/subjects/:subjectKey/export` | workspace admin (`host:members:manage`), the DSAR console's lane | this tenant only | caller-supplied |

The self-serve door may read several tenants because its key is the
authenticated caller, never a supplied one, and each exporter returns only that
person's own rows. The admin door does not cross the tenant axis, for the same
reason erasure does not (WF-TWIN-3).

Both answer `Content-Disposition: attachment` and `Cache-Control: no-store`, and
record a governance `access` decision with a pseudonymous subject hash
(`subject_export_self` / `subject_export_admin`). The self-serve door allows one
export a minute per person per instance (429 with `Retry-After`). That is a
brake on an expensive read, not a security boundary.

The SPA account menu gets **Download my data** (four locales). A partial export
still saves, and the toast says it is partial.

### D6 — Coverage ratchet

`subjectExportCoverage()` lists registered erasers that no exporter mirrors.
`test/adr1170-subject-export.test.ts` caps that count at the measured **139** (of
142) and it may only go down.

> **P2 (same PR, 2026-11-27):** five more exporters mirror their erasers, and the
> ceiling drops to **134**:
>
> - conversations, with other participants' refs replaced by a neutral marker and
>   the DM key left out;
> - message reactions;
> - read markers;
> - approval-email preferences;
> - personal memory (notes and forgotten-memory tombstones). Every declared mirror must name a registered
eraser.

> **CORRECTED 2026-12-03 (ADR 1227):** the ceiling in
> `test/adr1170-subject-export.test.ts` is **0** (`UNCOVERED_ERASER_CEILING`), with four
> named exemptions (`EXPORT_EXEMPT_ERASERS`: `eraseCliLoginSubject`,
> `eraseNotebookSourceStateSubject`, `eraseReplayToggleWriteSubject`,
> `eraseSubjectRunnerDispatches`). The 139 and 134 above are history. A new eraser needs
> an exporter or a reviewed exemption in the same change. Verified at
> `backend/typescript/test/adr1170-subject-export.test.ts:35` and `:40`; the same holds
> for the 139 and 134 in "What P1 does not do yet" and Phases row P2.

> **CORRECTED 2026-11-27 (end-of-wave code review, same PR).**
>
> - **Throttle:** the self-serve brake was a per-process `Map` that was never
>   pruned, so each instance had its own. It is now the shared counter
>   (`takeShared`, scope `account.data-export`, 1 per minute per person, `open`
>   failure posture).
>
>   > **CORRECTED 2026-12-07:** the posture is now `closed` (a 503 with
>   > `Retry-After` when the shared count cannot be checked), because this export
>   > returns personal data from every workspace. Reason and details: ADR 0934 D2
>   > correction. Test case 12.
> - **Bounded request:** at most 25 workspaces, personal first, and a 60-second
>   budget for the whole request. Workspaces left out are listed in
>   `skippedWorkspaces` and counted in `failed`, so the export is never reported
>   as whole.
> - **Isolation test:** case 11 seeds two people in one shared workspace plus a
>   second workspace. It asserts each export holds only its owner's rows, masks
>   the other participant, and omits the DM key.

## What P1 does not do yet

- Exporters for the other 139 erasers (P2 onward, by feature, lowering the
  ceiling).
- A zip in object storage behind a signed, expiring link for large exports
  (P3). P1 streams JSON from the backend, which keeps it inside the CSP the
  Wave 1 review asked for and needs no new store.
- The DSAR request log with a deadline alert, and a request button in the
  consent console (P4).
- A catalog check, once ADR 1182 declarations carry `pii`: a store with PII
  fields needs an eraser and an exporter.

  > **UPDATED 2026-12-03 (ADR 1227 D1, D3):** done as behaviour, not as a declaration
  > field, by ADR 1227 D1 and D3: every PII-declared collection is seeded, must appear in
  > the export and must be gone after erasure, or is on a shrink-only list.

## Alternatives weighed

- **Extend the ADR 0820 workspace exporter with a subject filter.** Its
  exporters return workspace-wide rows and are reachable while the feature is
  plan-refused. Filtering after the fact would read every row of every feature
  for one person, and a missing filter would leak other people's data.
- **Generate the export from the erasers.** An eraser deletes; it cannot list.
- **Async job from day one.** Needs the request log and object storage first.
  The synchronous export is enough for the stores covered so far and the
  document format stays the same when P3 moves it behind a link.

## White-label and existing installs

No migration and no operator action. The routes and the menu item ship with the
release. An operator's own feature gets an exporter by calling
`registerSubjectExporter` beside its eraser.

## Tests

`backend/typescript/test/adr1170-subject-export.test.ts` (10 cases):

| Case | What it pins |
|---|---|
| 1 | linked keys followed; tenant honoured |
| 2, 3 | throw, timeout and resolver failure counted and named |
| 4 | secrets dropped |
| 5 | dedupe and row cap |
| 6 | anonymous exporter refused |
| 7 | boot registry and coverage ratchet |
| 8, 9 | self-serve door: own data, throttle, anonymous refused |
| 10 | admin door: admin allowed, stranger refused |

`frontend/react/src/auth/__tests__/downloadMyData.test.ts` (4 cases).

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | Registry, `exportSubject`, both doors, SPA menu item, 3 exporters, ratchet | this PR |
| P2 | Exporters by feature; lower the ceiling (first batch of 5: this PR, 139 → 134) | Wave 2 |
| P3 | Zip to object storage, signed expiring link | Wave 2 |
| P4 | DSAR request log, 30-day deadline alert, console button | Wave 2 |
