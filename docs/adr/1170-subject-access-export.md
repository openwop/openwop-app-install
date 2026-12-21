# ADR 1170 — Subject access export (right of access)

Status: Accepted (2026-11-27). Phase P1 implemented in the PR that carries this
ADR. Data A+ plan Wave 2, WS8. P3 implemented 2026-12-19, off by default (see
the P3 note at the end).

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
| P3 | Zip to object storage, signed expiring link | Implemented 2026-12-19 (user decision, session 76), off by default; see the P3 note below |
| P3b | The admin door behind the same link | Implemented 2026-12-19 (user decision, session 76), same flag, off by default; see the P3b note below |
| P4 | DSAR request log, 30-day deadline alert, console button | Implemented by ADR 1178 (`8c86858fb8`, console `f187d47d99`); see the P4 note below |

> **IMPLEMENTED 2026-12-19 — P3 (user decision, release-manager session 76, recorded
> in the ADR-triage decisions as "BUILD 1170 P3 (zip-to-storage)").**
>
> - **Off by default.** `OPENWOP_SUBJECT_EXPORT_DELIVERY` is `stream` unless an
>   operator sets it, and `stream` is the P1 behaviour, unchanged. `auto` stores the
>   export only when a durable blob backend is selected (`OPENWOP_SURFACE_BLOB=gcs|s3`);
>   `link` always does, even on `memory` (tests and single-node evaluation). The same
>   three-way switch as `OPENWOP_MEDIA_BYTES` (ADR 1168).
> - **The document is unchanged.** The zip holds one file, the exact JSON the stream
>   door sends, under the same file name (`openwop-data-export-<date>.json`).
> - **Storage.** The install's existing blob adapter at its own host root,
>   `__openwop_subject_exports__` (`subjectExportBlob()` in `host/inMemorySurfaces.ts`),
>   the way media bytes and analytics files use theirs. No new client and no new
>   credentials. Key: `subject-export/<personal tenant>/<tenant-salted subject hash>/<expiresAtMs>.<random>.zip`
>   (`host/subjectExportLink.ts`). There is no second store: the expiry is in the key.
> - **Scoped to the subject and tenant.** The self-serve door answers
>   `{ delivery: 'link', linkId, expiresAt, download }` in place of the document.
>   `GET …/account/data-export?link=<id>` (the same route, no new route) derives the
>   object's prefix from the session, so another person's id is a 404. An expired id
>   is a 410. Only then does it hand out a presigned URL, valid at most 60 s and never
>   past the link's expiry. That URL is the one bearer step. The SPA opens it as a
>   navigation, so the storage host never enters the CSP.
> - **Kept only as long as needed.** The link lives `OPENWOP_SUBJECT_EXPORT_LINK_TTL_S`
>   (default 3600 s, clamped to 60–86,400 s). An expired object is deleted on the
>   person's next export, and by the ADR 1178 hourly DSAR watch, which now also runs
>   `sweepExpiredSubjectExports` on the same tick (no second daemon). A subject
>   erasure deletes the person's stored exports in that tenant at once
>   (`eraseSubjectExportLinks`, in the expected-erasers manifest; the host eraser count
>   goes from 45 to 46). Its exporter `exportSubjectExportLinks` lists only that a stored
>   copy exists and when it expires, never the contents or a link, so the uncovered
>   ceiling stays 0.
> - **Account deletion and legal hold** (review of #7128, 2026-12-19). `DELETE …/account`
>   walked every tenant store but not this blob root, so an export made just before the
>   delete survived it until expiry. The delete route now runs `purgeTenantSubjectExports`
>   on the personal tenant (the whole `subject-export/<tenant>/` prefix; that tenant is the
>   person's alone). A copy it cannot delete is reported as `storedExportsFailed` (a
>   count) in the reply and the `account.delete` audit payload, beside
>   `vectorBackendsFailed` (KB-2 R2: a failure named only in a server log is false to
>   the person). When the listing itself throws, `purgeTenantSubjectExports` returns
>   `failed: 1`, which means "at least one, unknown how many", not an exact count. The hourly sweep skips a tenant under legal hold (ADR 0657 D8), and
>   both lanes are rows in the destructive-lane census.
> - **A failed store loses nothing.** If the put fails, the door streams the document
>   as in P1 and logs `subject_export_store_failed`.
> - **Not in P3:** the admin door (`…/consent/orgs/:orgId/subjects/:subjectKey/export`)
>   still streams; it is single-tenant and smaller. Known edge: a stored export lives
>   under the person's personal tenant, so an erasure run in a shared workspace does not
>   reach it. It holds at most one TTL (default 1 h), and only its owner can open it.
>
>   > **UPDATED 2026-12-19 (P3b, user decision): the admin door now uses the link
>   > too,** and follows `OPENWOP_SUBJECT_EXPORT_DELIVERY` exactly like the self-serve
>   > door: `stream` (default) streams, `link` links, and `auto` links when a durable
>   > blob backend is selected and streams on the memory one. (A first draft said
>   > `auto` kept the admin door streaming; the code never did, and the user's
>   > decision was "the same link, the same setting", so the text was corrected.)
>   > Same route, so the ISO-10 census is unchanged: `…/export?link=<id>`
>   > answers the signed URL, after the same org check and admin tier as the export.
>   > - **Whose key.** The copy is stored under the REQUESTING admin's prefix in that
>   >   workspace, tagged with the exported person's hash:
>   >   `subject-export/<tenant>/<hash(tenant, admin)>/about/<hash(tenant, subject)>/<id>.zip`.
>   >   The lookup builds the prefix from the session's admin and the path's subject,
>   >   so a second admin of the same workspace, the same admin in another workspace,
>   >   or the same id under another subject's path gets 404.
>   > - **Erasure.** The person's erasure in that workspace deletes every admin's copy
>   >   about them (`eraseSubjectExportLinks` matches the `about/<hash>` segment for
>   >   each linked key form), and the admin's own erasure deletes the copies they
>   >   made (they sit under the admin's prefix). The person's export lists such a
>   >   copy as `madeBy: 'workspace-admin'` (never its link); the admin's own export
>   >   does not count it as theirs. `purgeTenantSubjectExports` and the hourly sweep
>   >   cover it unchanged (same root).
>   > - **Account deletion** (review of #7145). `DELETE …/account` also deletes the
>   >   leaver's prefix in every shared workspace they belong to
>   >   (`purgeTenantSubjectExportsOf`): the admin copies they made there hold other
>   >   people's data. Failures add to `storedExportsFailed`. A workspace under legal
>   >   hold is skipped, the hourly sweep's rule (ADR 0657 D8): its copies stay until
>   >   the hold is lifted and the sweep deletes them at expiry. They are not a
>   >   failure; the reply and the `account.delete` audit count them as
>   >   `storedExportsHeld` (a count, like `storedExportsFailed`; no workspace id in
>   >   either), so the retention is visible without reading server logs (KB-2 R2).
>   >   The lane is a row in the destructive-lane census.
>   > - **Still open (stated, not closed):** the shared-workspace edge above. A
>   >   self-serve copy lives under the person's personal tenant, so an erasure run in
>   >   a shared workspace still does not reach it. Closing it needs the erase lane to
>   >   know the person's personal tenant id from a workspace subject key, which this
>   >   module does not have; the copy holds at most one TTL and only its owner can
>   >   open it.
>   > - **Also open (stated):** copies OTHER admins made ABOUT the leaver are not
>   >   deleted by account deletion. They sit under those admins' prefixes in the
>   >   shared workspaces, and the account route erases the leaver's own prefixes
>   >   only; the subject eraser (a DSAR erasure run in that workspace) does reach
>   >   them. Each expires within one TTL (default 1 h) and the sweep deletes it;
>   >   only the admin who made it can open it.
>   > - **Witness:** cases 14–16 of `adr1170-subject-export.test.ts` (16: account
>   >   deletion and the held workspace; 15: the flag), case 6 of
>   >   `downloadMyData.test.ts` (the console follows only its own door's link).
> - **Witness:** case 13 of `backend/typescript/test/adr1170-subject-export.test.ts`
>   (same document in the zip, another tenant's 404, the 410 after expiry, erasure, the
>   sweep, and the stream fallback when the store fails), and case 5 of
>   `frontend/react/src/auth/__tests__/downloadMyData.test.ts`.

> **CORRECTED 2026-12-19 — P4 was already built, as ADR 1178.** The user's decision
> of 2026-12-19 asked for P4 ("the DSAR log"). Checked on `6fd507557c`, every part of
> it shipped under ADR 1178 (data-subject request log and deadline watch), so this
> phase row was stale rather than pending:
>
> - **The log:** `dsar:request` (`host/dsarRequestLog.ts`), already classified for
>   erasure (`eraseSubjectDsarRequests`) and export (`exportSubjectDsarRequests`);
>   commit `8c86858fb8`.
> - **The deadline alert:** the hourly `startDsarDeadlineWatch` logs
>   `dsar_request_due` for each request open past day 20 or overdue at day 30. The
>   alert is that log line, which an operator alerts on. Nothing in the app notifies
>   an admin; that would be a new decision.
> - **The console button:** the consent page's Data-Subject Requests card logs an
>   emailed request, and the subject card's **Export Data** is this ADR's admin
>   door; commit `f187d47d99`.
>
> No code was needed for P4. The one open choice is whether the alert should also
> reach admins in the app (for example, an inbox notification from the same hourly
> tick). That needs no new daemon, but it is a product decision, not built here.
