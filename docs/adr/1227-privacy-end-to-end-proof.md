# ADR 1227 — Privacy, proven end to end: a whole-app export–erase–export test driven by the data catalog, a business-export coverage ratchet, and a browser sign-out test

Status: Accepted (2026-12-10). P1, P4, P7 implemented; the rest open

Date: 2026-12-03

Plan tasks: PRV-5, PRV-7 (Data A+ plan, Wave 2 / WS8) and CLI-5 (WS7). Records how PRV-1, PRV-2 and
CLI-4 were actually built, where that differs from the plan.

Host-only: no wire change, no RFC.

## Context

The pieces of subject rights exist. What does not exist is one test that shows they add up, and a
ratchet that stops a new feature from being left out.

Measured on the `docs/data-aplus-adr-breakdown` worktree:

| Thing | Measured | Where |
|---|---|---|
| Subject erasers | 166 `registerSubjectEraser(` call sites under `src/` | `host/subjectErasure.ts:145` is the seam |
| Subject exporters | 158 `registerSubjectExporter(` call sites | `host/subjectExport.ts:56` |
| Eraser → exporter ratchet | `UNCOVERED_ERASER_CEILING = 0`, with 4 named exemptions (`EXPORT_EXEMPT_ERASERS`) | `test/adr1170-subject-export.test.ts:32-40, 150-166` |
| What ADR 1170 says the ceiling is | 134 (D6), and ADR 1178 repeats "stays at 134" | `docs/adr/1170-…md` D6; `docs/adr/1178-…md` D5 |
| Data catalog | 609 namespaces, all declared; **359 declare PII fields**: 320 with `erasure: 'eraser'`, 39 with `erasure: 'tenant-only'`; 96 owners | `docs/data-catalog.json`; `host/dataCatalog.ts:60-90` |
| What a declaration links to | Nothing. `erasure: 'eraser'` says an eraser exists; it does not name the eraser or an exporter. | `host/dataCatalog.ts:66-71` |
| Export / erase tests | Per exporter and per feature (`adr1170-subject-export`, `*-subject-erasure`, `subject-erasure-coverage`, `sql-table-erasure-classification`). No test seeds one person across the app and checks the round trip. | `backend/typescript/test/` |
| Export format | One JSON document streamed from the backend. No zip, no signed link (ADR 1170 P3 not built). | ADR 1170 "What P1 does not do yet" |
| Business (workspace) export | 17 features registered: 16 with `registerFeatureDataExporter`, commerce with the paged form | `host/featureDataExport.ts:32, 51`; one call in each of 17 `features/*/feature.ts` |
| Business export door | `GET /host/openwop-app/export/features[/:featureId]`, `host:billing:manage`, read-only, served when the feature is enabled or refused only by the plan | `features/portability/routes.ts:112-160` (ADR 0820 §7) |
| Sign-out sweep | `sweepPersonalStorage` removes `content` and `ref` keys not marked `keepOnSignOut`, from both storage areas | `frontend/react/src/platform/storage.ts:425-452` |
| Sign-out tests | One vitest file, 5 cases, including the ratchet `DIRECT_STORAGE_MODULES_CEILING = 53`. No browser test. | `frontend/react/src/platform/__tests__/signOutSweep.test.ts:22, 92` |
| Lint rule for direct storage access | Not built (ADR 1171 P4). | `frontend/react/eslint.config.*` has no such rule |
| Playwright lane | Runs in the **default** gate, not only `ci:full` (ADR 0509). It boots a backend with the test seams and signs in through the `test/login` cookie seam. | `frontend/react/e2e/README.md:3-13`; `e2e/support/session.ts`; `scripts/ci.sh:1155-1166` |
| Erasure under a legal hold | `eraseSubject` throws `RetentionHoldError` before any eraser runs | `host/subjectErasure.ts:263-276` |

The brief for this ADR counted 33 business-export registration sites. The 34 matching lines are an
import and a call in each of 17 files; the number of registered features is 17.

### Boundaries audit

| Concept | The one owner | Reused, not rebuilt |
|---|---|---|
| Erasure fan-out and key resolution | `host/subjectErasure.ts` | The test calls the real doors; no test-only eraser. |
| Subject export | `host/subjectExport.ts`, the two doors of ADR 1170 D5 | Same. |
| What holds personal data | `host/dataCatalog.ts` declarations and `docs/data-catalog.json` (ADR 1182) | The seed ratchet reads the catalog. No second list of PII stores. |
| SQL tables outside the catalog | `test/sql-table-erasure-classification.test.ts` | Its classes (ERASED, TORN_DOWN, EXEMPT) are reused for the scan's allowed residue. |
| Request log | `dsar:request` (ADR 1178) | The test reads it; it is the one store expected to answer after erasure. |
| Business export | `host/featureDataExport.ts` + the portability door (ADR 0820 §7) | The ratchet reads `exportableFeatureIds()`. No second door. |
| Browser storage registry | `platform/storage.ts` `STORAGE_KEYS`, `STORAGE_PREFIXES`, `isSweptOnSignOut` (ADR 1171) | The Playwright spec imports the registry's own classifier. |
| Browser tests | the Playwright lane (ADR 0509) | One more spec; no new lane. |
| Real-Postgres tests | `scripts/pg-live-lane.sh` (ADR 1200 SEC-6) | The Postgres twin is a `*-postgres-live` file. |
| Operator view | `features/data-health/service.ts` | One more check. |

## Decision

### D1 — PRV-5: one test seeds a person, exports, erases, scans the whole store, and exports again

`backend/typescript/test/adr1227-privacy-end-to-end.test.ts` boots the app once and runs this
sequence against the real doors:

1. **Seed.** A fresh subject (a user id, an email, and a random run tag) is written into the app by
   *seeds*: small functions, one file per owning feature under `test/privacy-seeds/`, that create
   rows about the subject through the feature's own service functions, so indexes and linked keys
   are real. Each seed declares the catalog namespaces it covers. In each covered namespace the
   seed puts a **canary** in a PII field: a string built from the run tag and the namespace
   (`PRV5-<tag>-<namespace hash>`).
2. **Seed check.** For every covered namespace the test reads the raw rows and requires the
   namespace's canary to be there. A seed that wrote nothing fails here.
3. **Export** through the admin door. Required: `failed` is 0, nothing is truncated, and the
   document contains the canary of every covered namespace whose declaration says `eraser`. The
   canary is what ties a namespace to "an exporter returns it" without a namespace→exporter map,
   which the catalog does not have.
4. **Erase** through the consent erase door. Required: `failed` is 0.
5. **Scan.** The test reads **every** row the tenant has, not only the seeded namespaces: all
   feature-store rows of the tenant and every row of every SQL table, as text. It searches for the
   three markers (the user id, the email, the run tag). Required: no marker anywhere, apart from
   the residue D2 allows. Scanning everything means the proof does not depend on the catalog being
   complete.
6. **Export again.** Required: `failed` is 0 and every section is empty, apart from the sections D2
   allows.
7. **Other tenant.** The same subject seeded in a second workspace is untouched there (erasure does
   not cross the tenant axis, WF-TWIN-3), and that workspace's rows never appear in the first's
   export.

The 39 `tenant-only` namespaces are seeded too. Step 5 expects their canaries to **remain** after
a subject erasure, by name, and a final step tears the tenant down and requires them gone. That
pins the stated gap as a gap instead of hiding it.

Vector, blob and agent-memory stores are outside the feature store and SQL. P1 covers them only
where an existing eraser test already reaches them (`personal-memory-vector-erasure`,
`kb-vector-tenant-teardown`); extending the scan to them is P2.

> **NOTE 2026-12-10 (P1, decisions where this section is silent):**
> - **Evidence.** A namespace whose PII fields are all identifiers of the subject
>   (`subjectRef`, `ownerUserId`) has no field that can hold a canary text. Such a seed
>   returns `subject` evidence instead: the row must hold the user-id marker AND a random
>   *probe* (not a marker) in a non-PII field, and the export must contain the probe. A
>   canary is never placed in a non-PII field, where it would survive a correct erasure.
> - **What "the whole store" is.** The test boots on a SQLite *file*, and the scan reads
>   every row of every table of every SQLite database under the data directory (the main
>   store with the feature store, and any per-tenant `host.db.sql` file) plus every other
>   file there as text (`test/privacy-seeds/scan.ts`). A feature-store row without an
>   `ns` column (a `hostextidx:` tenant-index marker) is placed in the longest declared
>   namespace its key starts with.
> - **Placing a hit in a workspace.** By its `tenant_id` column, else by which workspace's
>   tenant id or canary it names (the second workspace's canaries carry `-o`). A hit that
>   cannot be placed counts as the erased workspace's: residue is never explained away.
> - **Step 7b, host-global records.** Pack revocations, pack tombstones and the site
>   config belong to no workspace and are erased and exported only from a tenant listed
>   in `OPENWOP_SUPERADMIN_TENANTS` (`host/operatorAttributionErasure.ts`). They run in a
>   separate case from a third, superadmin workspace, after the main scan.
> - **A reviewed export exemption.** `runner-dispatch-result` is erased and never exported
>   (ADR 1170 P2 exemption of `eraseSubjectRunnerDispatches`). Its evidence carries
>   `exportExemptBy`, and step 3 accepts it only while the live coverage report lists
>   that eraser as exempt.
> - **KMS.** The harness configures the local AES test KMS client in `beforeAll`, because
>   storing a BYOK or connection secret in a signed-in workspace needs one.

### D2 — What "empty after erase" excludes

Each entry is a named constant in the test with its reason. The list is fixed by review, not a
ratchet.

| Store | What may remain | Why |
|---|---|---|
| A tenant under legal hold | Everything. Erasure throws `RetentionHoldError`; the test has a separate case that asserts the typed refusal, that nothing was deleted, and that the export still answers. | GDPR Art. 17(3)(b)/(e); `subjectErasure.ts:263-276` |
| `audit_log` | Rows about the subject's actions, holding the opaque user id only. The email and the run tag must not appear. | The audit trail survives deletion by design (ADR 1165 D5). What its rows hold for a seeded subject was **not measured**; if P1 finds an email there, that is a finding to fix, not an exclusion to add. |
| `dsar:request` (the request log) | The rows for this test's own export and erasure, with the tenant-salted hash and no subject key. The second export **does** return them (`exportSubjectDsarRequests` matches by hash), so that one section is allowed to be non-empty. | The record of an answered request is the controller's proof (ADR 1178 D5). |
| SQL tables classed `EXEMPT` or `TORN_DOWN` | Rows with no marker. They hold no subject data, so the scan still applies to them and must find nothing. | `sql-table-erasure-classification.test.ts` |
| `tenant-only` namespaces | Their canaries, until teardown (D1). | Declared gap, ADR 1182 D2. |
| Analytics warehouse files | Not scanned. Run-event rows carry `run:` subjects and no payload; file erasure is ANA-7 (ADR 1192 D8). | Out of this ADR. |
| Backups and the operator's object-store versions | Not reachable by the app. | ADR 1201; stated in RESTORE.md, not tested here. |

Any other store that keeps a hash or an aggregate after erasure (the consent ledger is a likely
one; not verified) passes the scan as long as no raw marker is in it. A store that must keep a raw
identifier needs an entry here with its legal basis, in the PR that adds it.

> **NOTE 2026-12-10 (P1, the measured list).** What P1 found and the test names, each a
> constant in `test/adr1227-privacy-end-to-end.test.ts` with its reason:
>
> | Constant | Store | What may remain | Why |
> |---|---|---|---|
> | `D2_AUDIT_LOG_TABLE` | `audit_log` | the opaque user id only | as above; P1 found no email or tag there (step 5 fails on one) |
> | `D2_OPAQUE_ID_NAMESPACES` | `users:user` | the account row under the opaque id (id, principal, status) | `userEraser` scrubs email and display name; the consent DSAR erases data in a workspace, deleting the sign-in is the users erase door (ADR 0833 D3) |
> | `D2_OPAQUE_ID_NAMESPACES` | `access-members` | the membership row under the opaque subject key and role | redacted in place "for org integrity" (ADR 0464) |
> | `D2_EMAIL_KEPT_NAMESPACES` | `crm:suppression` | the subject's email (the row key) only: never the user id (`actor` is redacted), never the note | keeping the suppression record is what honours the unsubscribe (`features/crm/erasure.ts:25-32`); GDPR Art. 17(3), Art. 21(3). Follow-up below |
> | `D2_OPEN_VETO_WINDOWS` | `autonomy:veto`, status `open` | the opaque user id in the frozen `notify.subjectRefs` | an open window's notify spec is who may veto it (`mayVeto`, campaign-orchestration routes); stripping the only named vetoer would let the step proceed at its deadline unstoppable. After the window closes the id is kept until a repeat erasure request, the campaign's deletion, or tenant teardown; no automatic pass scrubs it (review ruling 2026-12-10; follow-up below) |
> | `D2_SECOND_EXPORT_ALLOWED` | `exportAutonomyPolicySubject.autonomyVetoWindowsNamed` | the open windows above, as id, campaign and status | the same reason |
> | `D2_SECOND_EXPORT_ALLOWED` | `exportSubjectDsarRequests.dataSubjectRequests` | the request log | this section's own entry |
> | `D2_SECOND_EXPORT_ALLOWED` | `exportConsentSubject.consentErasure` | the erasure tombstone (`erasedAt`, hash-keyed) | stops a re-grant without a new opt-in (ADR 0657 D7, ADR 0849 D3) |
> | `D2_SECOND_EXPORT_ALLOWED` | `exportAmbientWorkGraphSubject.workGraphPause` | an `erased` suppression row, hashed principal | written first so the next sweep does not mine the person's runs again (ADR 0930 D5/A1) |
> | `D2_SECOND_EXPORT_ALLOWED` | `userExporter.account`, `exportSubjectAccessControl.orgMemberships` | the two kept rows above | their personal fields are gone; the step asserts no email and no tag in the second export |
>
> The consent ledger (open question 2) held no raw marker after erasure.
>
> **FOLLOW-UP 2026-12-10 (review ruling):** store the `crm:suppression` address hashed,
> so the record still blocks the address without keeping it in clear. Not done in P1: it
> changes the row keys every egress lookup uses, which is a migration, not a test change.

### D3 — A new PII collection cannot be silently missing: the seed ratchet

Every catalog namespace with a non-empty `pii` list must be in exactly one of three sets, checked
against `buildDataCatalog()` on the booted app:

- **SEEDED**: some seed covers it. D1 then proves it.
- **SEED_DEBT**: a committed list of names. Shrink-only: the test fails if a name is added, and
  fails if a listed name is now covered (so the list cannot go stale).
- **SEED_EXEMPT**: a name with a reason a reviewer accepted, for a store that cannot hold a
  subject-keyed row in a test (for example a host-global registry that records an operator's
  email).

A namespace in none of them fails the test. So a feature that declares a PII collection after this
lands must add a seed, and the seed must survive the round trip, in the same PR. The starting size
of SEED_DEBT is 359 minus what P1 seeds; it is written into this ADR when P1 lands. "Every feature"
in the plan's exit test is true when SEED_DEBT is empty.

A fourth check closes the catalog side: a namespace declared with `pii: []` whose raw rows hold a
marker after the seeds ran is reported as **under-declared**. That is how a PII field missing from
a declaration is found.

> **NOTE 2026-12-10 (P1 landed).** On the booted catalog: 362 PII namespaces. **SEEDED 109**
> (by 75 seeds, 3 of them run from the superadmin workspace), **SEED_DEBT 245** (the
> ceiling, `SEED_DEBT_CEILING`), **SEED_EXEMPT 8**: four stores that hold only hashes
> (`experiments:first-exposure`, `crm:sender-health-seen`, `crm:lead-rr`,
> `crm:lead-sla-rung`), base64 file bytes deleted with their seeded metadata row
> (`collab:attachment-bytes`), two legacy stores nothing writes (`crm:company`,
> `crm:deal`), and a burned break-glass token with no subject key
> (`security:breakglass-burn`). The under-declared check found one field: `autonomy:veto`
> kept the subject in `notify.subjectRefs`, which its declaration did not list; fixed (see
> the implementation record).

### D4 — PRV-1 and PRV-2: what stands

- **PRV-1.** The plan wanted the exporter registry generated from the manifest. ADR 1170 D1
  registers exporters by hand, each naming the erasers it mirrors, and a ratchet holds uncovered
  erasers at 0. That stands. A declaration says *that* a store holds personal data; it cannot say
  how to project one person's rows (ADR 1170's conversation exporter masks other participants and
  drops the DM key). The catalog-level check ADR 1170 listed as not done is D1 step 3 and D3.
- **PRV-2.** The plan wanted a zip in object storage behind a signed link. ADR 1170 streams JSON,
  bounded to 25 workspaces, 60 seconds and 10,000 rows per section, and reports what it left out.
  That stands, and it stays the path on an install with no object store. The zip is still ADR 1170
  P3 and is not redecided here. The D1 test asserts `truncated` is empty for the seeded subject, so
  it does not prove large exports.

### D5 — PRV-7: a business-export coverage ratchet over catalog owners

"Every feature with business rows" is defined from the catalog: an owner other than `host` that
owns at least one declared collection whose `tenantKey` is not `host-global` and whose retention is
not `scratch`. Each such owner is in exactly one of:

- **EXPORTED**: a `FeatureDataExporter` is registered for it. The test checks
  `exportableFeatureIds()`, through a small alias map where the exporter id is the toggle id and
  not the owner (`twin-recall` for `twin`).
- **EXPORT_DEBT**: a committed, shrink-only list of owner names. It starts at the measured count:
  96 owners, 17 exporters registered, so at most 80 (fewer once owners with no business rows are
  classified).
- **NO_BUSINESS_ROWS**: a name with a reason (the owner holds only caches, settings or operational
  state).

A new owner in none of them fails the test. Within an EXPORTED owner, completeness is checked the
same way as D1: one business row with a canary per non-scratch namespace, exported through the real
door (`GET …/export/features/:featureId`, walking its pages), and every canary must come back.
Namespaces an exporter leaves out go on a per-owner shrink-only list.

> **NOTE 2026-12-10 (P4 landed, measured on the booted app):** 92 owners hold business
> rows. **EXPORTED 16**: 17 exporter ids, of which `twin-recall` is aliased to `host`.
> The catalog has no `twin` owner; `twin-recall` exports the host-owned `twin-grant`,
> and `host` is outside D5. **NO_BUSINESS_ROWS 19**, each with its reason in the test:
> settings, caches, operational state, and credentials, which an export must never hand
> out (`connections`, `developer-keys`). **EXPORT_DEBT 57** (the ceiling). The alias map
> must name a registered exporter, and every exporter id must resolve to a catalog owner.

The door and its authority do not change: `host:billing:manage`, read-only, tenant-scoped, served
when the feature is enabled or refused only by the plan. No "export everything" route is added; a
client walks `GET …/export/features`.

### D6 — CLI-5: a Playwright spec proves the sweep in a real browser; the ratchet, not a lint rule, is the tripwire

`frontend/react/e2e/sign-out-sweep.spec.ts`, in the default gate's Playwright lane (and therefore
in `npm run ci:full`), parallel pass:

1. Sign in through the `test/login` seam, open the chat and the surfaces that write server-backed
   caches, and type an unsent draft.
2. **Before sign-out**, read `localStorage` and `sessionStorage`. Required: at least one key the
   registry classes as swept is present. Without this the next step could pass on an empty store.
3. Reload. Required: the draft is still there (the plan's third exit line).
4. Sign out from the account menu.
5. Read both areas again and classify every key with the registry's own `isSweptOnSignOut`,
   imported from `src/platform/storage.ts`. Required: no swept-class key remains; no remaining
   value contains the user's id or email unless its key carries `keepOnSignOut` (browser-only
   data, kept with a reason, ADR 1171 D3); the session cookie is gone.
6. Required: every key present is known to the registry or is on a short named list of
   third-party keys measured in P6. An **undeclared key** written during the flow fails the spec.
7. A second case forces a server refusal (`session_revoked`) and requires the same result; a third
   expires the session and requires that nothing was swept (ADR 1171's correction).

IndexedDB and Cache Storage: the sweep does not touch them, and three modules mention IndexedDB
(`auth/useAuth.ts`, `auth/finalizeSession.ts`, `chrome/rootRoute.ts`). What they keep after
sign-out was **not measured**. The spec lists database and cache names after sign-out and fails if
one holds the user's id or email; P6 records what it finds.

**The lint rule.** ADR 1171 P4's ESLint rule is not built, and the plan's exit line "the lint rule
goes red on an ad-hoc key" has no rule to go red. The tripwire is two tests: the vitest ratchet
(the number of modules that touch browser storage directly, ceiling 53, may only go down) and step
6 above. The ESLint rule stays optional and is not an exit condition.

### D7 — Data Health

One check, `subject-rights`, on the cheap pass, read from the live registries and the request
watch's stored summary; also printed by `scripts/doctor.mjs`:

| Code | Status | When |
|---|---|---|
| `clean` | ok | every registered eraser has an exporter or a named exemption, and no request is past day 20 |
| `uncovered` | attention | `subjectExportCoverage().uncovered` is not empty (an operator's own feature added an eraser with no exporter); params: the count |
| `requests-due` | attention | open requests past day 20 or overdue, across workspaces; params: counts only (ADR 1178 D4's watch already computes them) |
| `tenant-only` | info | N stores hold personal data that is removed only when the workspace is deleted; params: the count from the catalog (39 today) |
| `unreadable` | unknown | the registries or the summary could not be read |

Counts only: no subject key, tenant id or email. Strings in en, es, fr and pt-BR.

### D8 — Installs, databases and flags

- No migration, no new flag, no default change. Everything in D1–D6 is test code; D7 is read-only.
- SQLite and Postgres: the D1 test runs on the gate's storage (SQLite/memory), and
  `adr1227-privacy-end-to-end-postgres-live.test.ts` runs the same sequence in the opt-in
  real-Postgres lane, where a skip fails the file. That is the plan's "PRV-5 passes on real
  Postgres".
- An operator's own feature: its PII collection shows up as SEED_DEBT-or-fail in *their* copy of the
  test, and as `uncovered` on Data Health if it has an eraser without an exporter.

## Alternatives weighed

| Option | Why rejected |
|---|---|
| Generate the seeds from each declaration's row schema | Only a handful of the 609 namespaces carry a schema (ADR 1182 P5 ratchet), and a row written straight into a collection skips the feature's indexes and linked keys, which is where erasure usually fails. |
| Assert per namespace through a namespace→eraser→exporter map in the catalog | It would add two fields to 359 declarations and still prove only that the map is consistent, not that data is gone. The canary and the whole-store scan prove the outcome. |
| Scan only the seeded namespaces after erasure | A copy the seed did not know about (a search index, a denormalised name in another feature's row) would pass. Scanning every row is what finds it. |
| Require an empty second export with no exclusions | False: the request log must answer (ADR 1178), and the test's own export and erasure create its rows. |
| Run the browser test as a vitest/jsdom test | That is the existing `signOutSweep.test.ts`. It cannot see keys written by the real app at runtime, cookies, or IndexedDB. |
| Build the ESLint rule first | 53 modules would need an allowlist on day one. The ratchet already stops growth, and the Playwright spec catches an undeclared key at runtime. |
| One exporter that dumps every catalog collection for a workspace | Bypasses each feature's read rules and would hand out other features' internal state and secrets. ADR 0820's contract is a feature-owned, read-only exporter. |

## Phased plan

| Phase | Scope | Test, and the sabotage that reds it | Rollback |
|---|---|---|---|
| P1 | D1–D3: the harness, the markers and canaries, the whole-store scan, the three sets, the first seeds (host-owned stores and the features that already have an erasure test), the D2 list measured | The test itself. Sabotage, each run once: unregister one seeded feature's eraser ⇒ step 5 reds; unregister its exporter ⇒ step 3 reds; make a seed write nothing ⇒ step 2 reds; add a PII namespace with no seed ⇒ the ratchet reds. | Test code only. |
| P2 | Seeds by owner, in batches, each PR shrinking SEED_DEBT; the scan extended to vector, blob and agent-memory stores | The shrink-only list. Erasure or export defects a new seed finds are fixed in the same PR. | Test code, plus any fix. |
| P3 | `adr1227-privacy-end-to-end-postgres-live.test.ts` | `npm run ci:pg-live`. **Blocked on a quiet machine** (no gate running); zero spend. | Remove the file. |
| P4 | D5 owner ratchet: EXPORTED, EXPORT_DEBT, NO_BUSINESS_ROWS, the alias map | Sabotage: remove CRM's `registerFeatureDataExporter` ⇒ red; add an owner to the catalog ⇒ red. | Test code only. |
| P5 | D5 completeness canaries, and new business exporters by batch, shrinking EXPORT_DEBT | Per batch: the door returns every canary; a plan-lapsed workspace can still export; a stranger and a non-admin are refused. Sabotage: drop one section from an exporter ⇒ red. | Revert the exporter; the door refuses a feature with none. |
| P6 | D6: the Playwright spec, the measured third-party key list, the IndexedDB and Cache Storage finding | The spec in the gate's Playwright lane. Sabotage: remove the `sweepPersonalStorage()` call from the account menu's sign-out ⇒ step 5 reds; write an ad-hoc `localStorage` key in the chat ⇒ step 6 reds. | Remove the spec. |
| P7 | D7: the `subject-rights` check, doctor, 4 locales | Service test per code; page test for `requests-due`. Sabotage: report `clean` without reading the coverage ⇒ red. | Revert; read-only. |

Nothing here needs cloud spend or production data. The 20-day alert is exercised with seeded
dates (ADR 1178's tests do this already), not by waiting.

## Implementation record

> **ADDED 2026-12-10.** P1 and P4 landed in one PR (branch `feat/adr1227-privacy-proof`),
> with the defects P1's seeds found fixed in the same PR, as P2 prescribes.

| Phase | What landed | Test | Sabotage (each run once, 2026-12-10) |
|---|---|---|---|
| P1 | The harness (`test/adr1227-privacy-end-to-end.test.ts`), the seed kit, canaries and probes, the whole-data-directory scan (`test/privacy-seeds/`), 75 seeds over 109 namespaces, the three sets, the under-declared check, the measured D2 list, a superadmin case for host-global stores (7b) | 11 cases, green | Unregister `eraseSubjectFeedback` ⇒ steps 4 and **5** red (the feedback row keeps its canary). Unregister `exportSubjectFeedback` ⇒ step 3 red (`chat:message-feedback`). A seed that writes nothing ⇒ step 2 red. A new PII namespace with no seed ⇒ step 9 red (`prv5-sabotage:row`) |
| P2 (batch 1) | `test/privacy-seeds/priority-matrix.ts`: two seeds over the six `priority-matrix` stores, written through the feature's own collections (the `brand-rule-proposal.ts` precedent; the service paths provision a kanban board first). Every PII field there is a user id, so each namespace takes `subject` evidence with the row's id or card id as the probe. The list, session and peer rows carry their tenant and are seeded in both workspaces. The score, vote and schedule rows carry no tenant id, so the harness cannot place them and would read the other workspace's copy as residue at home (`placeOf` fails closed, which is right). They are seeded at home only (`otherTenant: false`), and their cross-tenant scoping stays with `priority-matrix-honesty.test.ts` "does NOT touch another tenant's child rows". SEED_DEBT 245 → 239. No erasure or export defect found | `adr1227-privacy-end-to-end` 11/11 | the eraser skipping schedules ⇒ steps 5 and 6 red, naming the schedule row |
| P4 | The D5 owner ratchet (`test/adr1227-business-export-coverage.test.ts`): EXPORTED from `exportableFeatureIds()`, `EXPORTER_ALIASES`, EXPORT_DEBT (57, shrink-only), NO_BUSINESS_ROWS (19) | 4 cases, green | Remove CRM's `registerFeatureDataExporter` ⇒ red (`crm` in none). Add an owner to the catalog ⇒ red (`prv7-sabotage`) |
| P5 (batch 1) | Business exporters for `goals`, `prompts` (entries and every published body version) and `proposals`, each registered from its own `feature.ts`, read-only, tenant-scoped through `listForTenantIndexed` plus a tenant re-check. EXPORT_DEBT 56 → 53. Decision taken without asking: the completeness canaries (one row per namespace through the real door) are not built yet; this batch proves tenant scope with a direct exporter case, and the canaries stay owed for P5. | `adr1227-business-export-coverage` (the ratchet, and a new case: tenant A's export holds A's rows and none of B's). Sabotage: the goals exporter lists every tenant ⇒ red |
| P5 (batch 2, #7928) | Business exporters for `forms` (definitions and submissions), `recommendations` (placements; the affinity cache is left out, it is rebuilt from orders), `structured-handoffs` (approval handoffs) and `team-intent-ledger` (ledgers, deltas, suggestions). Same shape as batch 1. EXPORT_DEBT 53 → 49 | A two-workspace case: A's export holds every exported section's A rows and nothing of B's | The forms exporter reading every workspace's rows ⇒ the batch-two case red (2026-12-27) |
| P5 (batch 3, #7935) | Business exporters for `podcasts` (shows, episodes, episode and speaker profiles), `csm` (accounts) and `scheduled-agent-chats` (org and channel rows). The prefix-keyed stores read `<tenant>:` and re-check the tenant on each row. EXPORT_DEBT 49 → 46 | A three-workspace case, one of them `exp3-a:x`, whose rows share the `exp3-a:` key prefix: A's export holds none of it | Dropping the row re-check from the podcasts exporter ⇒ red (see the PR) |
| P5 (batch 4, #7942) | Business exporters for `environments` (environments, config snapshots, promotions, settings; snapshots carry no secret values, ADR 0387), `evals` (arena matches) and `manual-tests` (runs), each read through the tenant index and re-checked per row. `EXPORT_DEBT_CEILING` 46 → 43. | A batch-four case in `test/adr1227-business-export-coverage.test.ts` seeds two workspaces and asserts A's export holds only A's rows. Sabotage: the environments exporter reads `list()`, so B's rows leak and the case reddens. |
| P5 (batch 5) | Business exporters for `consent` (records, the policy, client channel grants, topic opt-outs; erasure tombstones are left out, they record an erasure, not workspace data) and `projects` (projects, client thread entries, memory proposals). The prefix-keyed consent records are re-checked per row. `EXPORT_DEBT_CEILING` 43 → 41. | A batch-five case seeds two workspaces and a tenant id sharing the key prefix (`exp5-a:x`). Sabotage: drop the consent record re-check; the longer tenant's record leaks and the case reddens. |
| P5 (batch 6) | Business exporters for `notebooks` (source levels and source summaries), `chat-widget` (widget configs without their embed token, and visitor threads) and `whatsapp` (conversations and the workspace's compliance attestation). Each export re-checks the tenant on every row, because the stores are prefix-keyed. `EXPORT_DEBT_CEILING` 41 → 38. | A batch-six case in `adr1227-business-export-coverage.test.ts` seeds workspaces `exp6-a`, `exp6-b` and the look-alike prefix `exp6-a:x`, and asserts each export holds only its own rows and never the widget token. 10/10 green with tsc clean. |
| P5 (batch 7) | Business exporters for `discovery` (collections and merchandising rules; the embedding re-index queue is derived state and stays out) and `cad` (mesh records without their serve token, which is a credential; STL bytes stay in object storage and the record carries its `storageRef`). `dashboard` moves to `NO_BUSINESS_ROWS`: its rows are one person's layout, briefing choice and note, which reach that person through the subject export, never a workspace export. `EXPORT_DEBT_CEILING` 38 → 35. | A batch-seven case in `adr1227-business-export-coverage.test.ts` seeds two tenants and a look-alike id prefix in all three stores, and asserts own rows only and no token in the output. |
| P5 (batch 8) | Business exporter for `brand`: brands, their change history (`brand:audit`), rule proposals, custom fonts with their bytes (at most 2 MiB each, and the row is the only copy) and the workspace identity pointer. Keys begin with the tenant id and tenant ids contain colons, so every row's tenant is re-checked. `EXPORT_DEBT_CEILING` 35 → 34. | A batch-eight case in `adr1227-business-export-coverage.test.ts` seeds two tenants and a look-alike tenant id in all five stores and asserts own rows only. |
| P5 (batch 9) | Business exporter for `sharing`: the workspace's share links, each with its per-frame view counts. Left out, as in the subject export: the token digest (a credential), the recipient and its hash (another person) and the verification state. `voice` moves to `NO_BUSINESS_ROWS`: live call sessions (the words are in the chat conversation, which chat exports), hour-long realtime bindings and one config row holding a credential reference. `EXPORT_DEBT_CEILING` 34 → 32. | A batch-nine case in `adr1227-business-export-coverage.test.ts`: three tenants, including `exp9-a:x`; only the tenant's own link comes back, with its frame views in order, and no digest, recipient or recipient hash. |
| P5 (batch 10) | Business exporter for `social-publishing`: every social post of the workspace, across its orgs (a post holds a connection id, never a credential). Keys begin with the tenant id, so each row's tenant is re-checked. `EXPORT_DEBT_CEILING` 32 → 31. | A batch-ten case in `adr1227-business-export-coverage.test.ts`: posts in two orgs for each of three tenants, including `exp10-a:x`; only the tenant's own two come back. |
| P5 (batch 11) | Business exporter for `intent-ledger`: the workspace's mission ledgers, one per conversation, registered beside the ledger's subject exporter. `service-desk` moves to `NO_BUSINESS_ROWS`: its rows are reply delivery state, SLA timers, the intake config and the widget intake key, and the tickets are entity-kernel rows that `entities` owns and will export. `EXPORT_DEBT_CEILING` 31 → 29. | A batch-eleven case in `adr1227-business-export-coverage.test.ts`: three tenants, including `exp11-a:x`; only the tenant's own ledger comes back. |
| P5 (batch 12) | Business exporter for `agent-deployments`: each agent version's deployment record and each agent's stored promotion policy (tombstones included). The pending-approval claims stay out: each points a version at an open run, operational state. `EXPORT_DEBT_CEILING` 29 → 28. | A batch-twelve case in `adr1227-business-export-coverage.test.ts`: three tenants, including `exp12-a:x`; only the tenant's own record and policy come back. |
| P5 (batch 13) | Business exporter for `conversation-tools`: the workspace's tool approvals, one per conversation and tool, registered beside the ledger's subject exporter. `sealedInput` stays out (KMS ciphertext bound to this host; the shown input is exported). `agent-author` and `ambient-work-graph` move to `NO_BUSINESS_ROWS`: their rows are one person's stashed draft, pause and mined suggestions, which go back to that person through the subject export, as `dashboard` does. `EXPORT_DEBT_CEILING` 28 → 25. | A batch-thirteen case in `adr1227-business-export-coverage.test.ts`: three tenants, including `exp13-a:x`; only the tenant's own approval comes back, with no sealed input. |
| P5 (batch 14) | Business exporter for `assistant`: the workspace's commitments, decisions, meetings and stakeholder profiles, read through each store's tenant index (complete by construction, COS-4) with the tenant re-checked on every row. The two commitment index stores are derived and stay out. `EXPORT_DEBT_CEILING` 25 → 24. | A batch-fourteen case in `adr1227-business-export-coverage.test.ts`: four stores, three tenants including `exp14-a:x`; only the tenant's own rows come back. |
| P5 (batch 15) | Business exporter for `production`: the workspace's vendors and production plans, read through each store's tenant index with the tenant re-checked on every row. `EXPORT_DEBT_CEILING` 24 → 23. | A batch-fifteen case in `adr1227-business-export-coverage.test.ts`: two stores, three tenants including `exp15-a:x`; only the tenant's own rows come back. |
| P5 (batch 16) | Business exporter for `creative-video`: the workspace's generation jobs (the spend record and replay anchor of each generation; the produced video is a media asset, exported by `media`) and its likeness-consent affirmations (the workspace's standing for each avatar and voice). Tenant re-checked on every row. `EXPORT_DEBT_CEILING` 23 → 22. | A batch-sixteen case in `adr1227-business-export-coverage.test.ts`: two stores, three tenants including `exp16-a:x`; only the tenant's own rows come back. |
| P5 (batch 17) | Business exporter for `channel-ingress`: each channel lane's settings, its approved senders and the external chats mapped to conversations. Left out: senders not yet approved (people outside the workspace who only wrote in), the derived conversation markers and sender-thread index, and replies still owed (operational). The messages are chat conversations, which chat exports. `EXPORT_DEBT_CEILING` 22 → 21. | A batch-seventeen case in `adr1227-business-export-coverage.test.ts`: three tenants including `exp17-a:x`; only the tenant's own lane, sender and thread come back, and no pending sender. |
| P5 (batch 18) | Business exporters for `campaign-journeys` (journey enrollments in every key form, and each client org's send windows) and `campaign-studio` (each plan canvas's link to its campaign, cleared ones included; the reverse index is derived and `writeId` is a write-race token, so both stay out). Tenant re-checked on every row. `EXPORT_DEBT_CEILING` 21 → 19. | A batch-eighteen case in `adr1227-business-export-coverage.test.ts`: ungrouped and group enrollments, send windows and plan links for three tenants including `exp18-a:x`; only the tenant's own rows come back, without `writeId`. |
| P5 (batch 19) | Business exporter for `campaign-playbooks`: drafts, published versions, agency config layers, installations per client org, content-slot apply state and rollouts. The installed-workflow index is derived from the installations and stays out. Tenant re-checked on every row. `EXPORT_DEBT_CEILING` 19 → 18. | A batch-nineteen case in `adr1227-business-export-coverage.test.ts`: six stores and the index, three tenants including `exp19-a:x`; each section holds only the tenant's own row, and the index is absent. |
| P5 (batch 20) | Business exporter for `campaign-intel`: attribution settings, saved budget plans and forecasts, reallocation plans, spend caps, UTM policies and UTM aliases. Left out as operational state: the last pacing alert band per campaign and each cap's per-period state. Tenant re-checked on every row. `EXPORT_DEBT_CEILING` 18 → 17. | A batch-twenty case in `adr1227-business-export-coverage.test.ts`: six exported stores and the two operational ones, three tenants including `exp20-a:x`; each section holds only the tenant's own row, and no operational row appears. |
| P5 (batch 21) | Business exporter for `campaign-connectors`: daily ad performance rows, catalog feed settings, ad pixel configs and sync settings. Left out: the conversion relay queue (site visitors' hashed contact data waiting to be sent: people outside the workspace, and a queue, not a record) and the operational state the next sync rewrites (cooldowns, backfill progress, the catalog push ledger, the last reported delivery state). Tenant re-checked on every row. `EXPORT_DEBT_CEILING` 17 → 16. | A batch-twenty-one case in `adr1227-business-export-coverage.test.ts`: four exported and four left-out stores, three tenants including `exp21-a:x`; each section holds only the tenant's own row, and no left-out row appears. |
| P5 (batch 22, closes `EXPORT_DEBT`) | Business exporters for the last fifteen owners. `cms` (page versions, reusable sections, translator grants, components and versions, redirects, releases and frozen pages, proposals, simulated visits; schedule markers, release timers and the read-dark legacy rows left out). `documents` (documents, versions, templates; the canvas map is derived). `kb` (collections, documents with full text, revisions; embedding and context caches, reindex jobs and daily counters left out). `email` (templates and versions, campaigns, sends, engagement events, topics, settings, schedules, bounce webhook registrations; link tokens are credentials, the per-contact copy and due index are derived, bounce streaks, liveness and test sends are operational). `marketplace` (reviews, imported-skill provenance). `publishing` (page SEO). `media` (folders, library assets without the serve token, usage edges). `profiles` (profiles, the directory opt-ins). `bi` (metric definitions). `users` (the workspace's accounts without session epoch or revoked token families). `billing` (subscription, token balance, bundles, coupons, invoices; checkout sessions carry hosted payment URLs, Stripe dedup is host-global; nothing calls Stripe). `commerce-connect` (seller accounts, payouts, paid listings and dissolution records, purchases, sales, disputes; the counterparty's workspace id and the dissolving operator's id are removed; reverse indexes, webhook dedup and operator fee config left out). `entities`, `analytics` and `cdp` use the PAGED form: entities sends the schema first and then each type's rows in key order; analytics sends definitions, events in the retention window, session-to-contact links and the daily aggregates; cdp sends event schemas, the purpose vocabulary and live collected events (tombstones, the visitor index and receipts, segment snapshots left out). `campaign-ops` (clients, jobs, requests, change sets, assets, decisions, approvers, agent bindings, client context, note proposals, intakes, reports; approval links are credentials, held intake bytes are unaccepted uploads, report-link send records and idempotency claims left out). Two host helpers: `DurableCollection.listForTenantIndexedPage` and `phasedPagedExporter`. `EXPORT_DEBT` is empty and its ceiling 0. **Still open:** the bytes behind media assets and session replays need a byte manifest the door can stream; the export carries their rows, not their bytes. **Found, not fixed here:** `listForTenantIndexed` lists a longer tenant id's markers (`a` lists `a:x`'s) and heals them away as foreign; the page form skips them. | `test/adr1227-business-export-coverage.test.ts` (batches 22–33 cases, three tenants each, paged exports walked at limit 2) |
| P7 | The `subject-rights` check (`features/data-health/service.ts` `subjectRightsCheck`), on the cheap pass: `uncovered` (attention) from `subjectExportCoverage().uncovered`; `requests-due` (attention) from `dsarDueCounts` (`host/dsarRequestLog.ts`, the watch's own rule: open requests past day 20 or overdue, across workspaces); `tenant-only` (info) from the catalog's `erasure: 'tenant-only'` declarations that list PII; `clean` (ok) only when none of those; `unreadable` (unknown). Counts only. Alerts `data.privacy.uncovered-erasers` and `data.privacy.requests-due` (ticket on small-team and production) with runbook sections; `doctor.mjs` prints it with the other checks; 13 strings in en, es, fr and pt-BR. Decisions taken without asking: the request counts are read from the log at page load (the watch's own read) instead of a stored summary, so the check cannot lag the log; `clean` is shown only when no store is workspace-only, otherwise `tenant-only` reports the count. | `adr1178-dsar-request-log` case 2b (due and overdue counted, counts only, `tenant-only` before any request is due), `dataHealthPage.test.tsx` (every code localized), `adr1242-alert-coverage` (two new attention pairs). Sabotage: `dsarDueCounts` returns zeros ⇒ 2b red |

> **NOTE 2026-12-27 (batches 2 and 3, review finding).** Each exporter guards the tenant twice:
> the store's tenant read and the row re-check. The batch-two witness removed both at once,
> so neither layer is shown on its own there; batch three's `exp3-a:x` case is what makes the
> row re-check observable for the prefix-keyed stores. The per-batch evidence P5 lists beyond
> isolation (completeness canaries through the door, a plan-lapsed export, a stranger and a
> non-admin refused) is still owed for batches 1 to 3. `exportFormsData` reads all of a
> workspace's submissions at once; the door caps a response at 2,000 rows, and the paged
> exporter (ADR 1110 P3) is the shape to move to if a workspace grows past that.

**The first eraser sabotage found a harness hole.** Step 4 asserted before it took the
post-erasure scan, so a failed erasure left step 5 reading an empty scan, and step 5
passed. The scan now runs before step 4's assertions, and steps 5, 7 and 8 refuse an
unset scan. Re-run after the fix: step 5 red, as the table says.

**Defects the seeds found, fixed here** (each with its witness: revert the fix ⇒ red):

| Defect | Where | Fix | Witness |
|---|---|---|---|
| The subject's Gmail syncs were erased by user id but never exported: `exportCrmSubject` returned `{}` for a user-id key | `features/crm/erasure.ts` (`exportCrmSubject`; the eraser's leg 5) | A user-id lane read before the contact lookup: `gmailSyncs` | step 3 red, `crm:gmailsync` |
| Signature records (`typedName`, signing metadata) were erased but never exported | `features/crm/erasure.ts` (`exportCrmSubject`) | `signatureRecords` section for the person's signer entries | step 3 red, `crm:signature-record` |
| The per-org content-language settings were re-attributed but never exported | `features/cms/cmsService.ts` (`exportCmsSubject`), `host/contentLocales.ts` | `cmsLanguageSettings` section, read by `contentLanguageSettingsUpdatedBy` | step 3 red, `cms:langsettings` |
| A collaborator's portal conversation and attachments (name, text) were erased by the collaborator erase hooks but never exported. `externalCollaborators.ts` excluded them as "those features' own", an ownership reason, not a privacy one | `host/externalCollaborators.ts`, `host/collaboratorTurnMemory.ts`, `host/collabAttachments.ts` | `CollaboratorExportHook`, the export mirror of the erase hook. The collaborator's own messages (not the agent's replies), and each file's metadata and read text (not the bytes) | step 3 red, `collab:turn:memory`, `collab:attachment`, `collab:attachment-text` |
| A veto window kept the subject's id in its frozen `notify.subjectRefs`, a field the declaration did not list; and the export did not show the person the windows that name them | `host/autonomyPolicy/veto.ts` (`eraseVetoSubjects`, `vetoWindowsNaming`, the `autonomy:veto` declaration), `host/autonomyPolicy/erasure.ts` | On a CLOSED window the subject is dropped from `subjectRefs` and other recipients are kept; an OPEN window is left as it is (see the correction below); `notify` is declared PII; a new `autonomyVetoWindowsNamed` export section returns each window naming the person (id, campaign, status; never the other recipients) | step 5 red, `autonomy:veto` `[userId]`; step 3 for the open-window seed, whose probe is the window id only that section returns |

> **CORRECTED 2026-12-10 (review of #6753, blocker).** The first veto fix stripped the
> subject from `notify.subjectRefs` on every window, open ones included. `mayVeto`
> (`features/campaign-orchestration/routes.ts`) reads who may veto from that list, so an
> open window naming only the subject would have had no eligible vetoer and proceeded at
> its deadline. Now only closed windows are scrubbed; an open one keeps its spec, and after
> it closes the id is kept until a repeat erasure request, the campaign's deletion, or tenant teardown; no automatic pass scrubs it (`D2_OPEN_VETO_WINDOWS`; second review, 2026-12-10, found the
> earlier wording promised a pass that does not exist). Tracking erased subjects so
> the close itself scrubs them was weighed and not done: the erasure tombstone lives in
> the consent feature, which a host module may not import (ADR 0001). A new seed opens a
> window naming only the subject, so the open path is exercised.
> `test/adr1227-veto-eligibility-erasure.test.ts` pins the property: after erasure, an open
> window naming only the subject still names them in `notify.subjectRefs` and is still
> `open` (so `mayVeto` still has its vetoer); a closed one drops the subject and keeps its
> other recipients. Sabotage: removing the `r.status !== 'open'` guard reds its first case.

> **FOLLOW-UP (2026-12-10): scrub a veto window when it closes.** When `eraseVetoSubjects`
> skips an open window, write a host-owned pending-scrub row (the vetoId and hashes of the
> subject's key forms); `closeVetoWindow` and `castVeto` apply it. It needs no consent-module
> import (ADR 0001). Until then the residue is the opaque user id only; email and the run tag
> are still forbidden by step 5.

**Ratchets, tightened in review (2026-12-10):** SEED_DEBT and EXPORT_DEBT are asserted
EQUAL to their ceilings (not `<=`), so seeding or exporting one must lower the ceiling in
the same change. SEED_EXEMPT (8) and NO_BUSINESS_ROWS (19) are pinned by their exact set
of names, so an added entry fails until the pinned list is changed in review.

**List sizes when P1 and P4 landed:** SEED_DEBT **245** (ceiling), SEED_EXEMPT **8**,
SEEDED **109** of 362 PII namespaces; EXPORT_DEBT **57** (ceiling), NO_BUSINESS_ROWS **19**,
EXPORTED **16** of 92 owners with business rows.

**Known limits of the harness, recorded in review (2026-12-10), not fixed here:**
- The subject signs in with no display name (the test-login seam is called without one),
  so no store that copies a display name AT SIGN-IN carries one, and those copies are not
  exercised. The display-name scrubs are exercised only where a seed writes a canary into
  the field afterwards (`users:user` and `access-members`).
- The subject's OIDC principal (`oidc:test-<hash>`) is not one of the three markers, so a
  store that keeps the principal after erasure is not found by the scan.
- The scan matches markers as plain text; an email stored URL-encoded (`%40`) or otherwise
  escaped is not found.
- Step 3 ties a namespace to the export by a substring match on the canary or probe, so a
  probe that also appears in another section (or another namespace's row) can satisfy it.
  Probes are random and per-namespace, which makes a false match unlikely, not impossible.

**Still open:** P2 (seeds for the 245, and vector, blob and agent-memory stores in the
scan), P3 (the Postgres twin), P5 (completeness canaries in exported owners, shrinking
EXPORT_DEBT), P6 (the Playwright spec), P7 (the Data Health check), and the
`crm:suppression` hashed-address follow-up (D2 note).

## A+ exit test

From the plan, corrected:

1. PRV-5 passes in the gate on SQLite and in the opt-in lane on real Postgres, and SEED_DEBT is
   empty. *(Plan: "seed one person across every feature". The ratchet is what makes "every" a
   checked statement.)*
2. Removing one feature's exporter reds two tests: the ADR 1170 eraser→exporter ratchet (ceiling
   0) and D1 step 3. Removing its eraser reds D1 step 5.
3. A request open for more than 20 days raises `dsar_request_due` (ADR 1178 D4, built) and shows on
   Data Health as `requests-due`. *(Plan: "an alert fires". The app emits the log line and the
   check; wiring a pager to the log is the operator's.)*
4. The second export is empty apart from the request log, and the whole-store scan finds no marker
   apart from the D2 residue. *(Plan: "an empty result". Not literally empty, by ADR 1178.)*
5. EXPORT_DEBT is empty: every owner with business rows has an exporter that returns every
   non-scratch namespace. *(Plan: "from 16 features to every feature". Measured start: 17.)*
6. CLI-5 passes in the Playwright lane, in the default gate.
7. A new module that touches browser storage directly reds the vitest ratchet, and an undeclared
   key written at runtime reds the Playwright spec. *(Plan: "the lint rule goes red on an ad-hoc
   key". There is no lint rule.)*
8. An unsent draft survives a page reload while signed in (D6 step 3).

## Evaluation matrix

| Question | Answer |
|---|---|
| Feature package / owner | Host infrastructure: tests over `host/subjectExport.ts`, `host/subjectErasure.ts`, `host/featureDataExport.ts`, `host/dataCatalog.ts`. New business exporters live in their own feature packages and register through the existing seam. `data-health` for the check. |
| Toggle or flag | None. The lanes use existing switches (`OPENWOP_PG_TEST_DSN` for the Postgres twin). |
| Workflow / node pack / agent pack / chat | None — host infrastructure. A seed may start a run where a feature's rows only exist after one. |
| Public surface | No new route. Existing doors only: the two ADR 1170 export doors, the consent erase door, the portability export door. |
| RBAC and tenant isolation | Unchanged, and asserted: the admin export and erase doors need `host:members:manage`, the business door `host:billing:manage`; strangers are refused; erasure does not cross tenants. Data Health is superadmin-only, fail-closed, counts only. |
| Replay / fork safety | No executor or event change. Erasure's effect on recorded runs is unchanged (ADR 0464). |
| Postgres and SQLite | Both, by the gate file and its `-postgres-live` twin. |
| Install profiles | The same proof on both. The zip export (ADR 1170 P3) is the only part that needs object storage, and it is not in this ADR. |
| Frontend | One Playwright spec and one Data Health row with `ui/` primitives. No new page, no chat UI. |

## RFC verdict

Host-extension only, no RFC. Tests, registrations through existing host seams, and one read-only
check. Nothing on the OpenWOP wire is read or changed.

## Plan-vs-architecture corrections

1. **PRV-1** generated registry → hand registration with a ratchet at 0 (ADR 1170, D4 here).
2. **PRV-2** zip and signed link → streamed JSON; the zip is ADR 1170 P3, still open.
3. **PRV-5 "an empty result"** → empty apart from the request log, with a named residue list.
4. **PRV-7 "from 16 features"** → 17 measured, against 96 catalog owners.
5. **CLI-4 / the WS7 exit line** → no lint rule exists; the ratchet test and the Playwright spec are
   the mechanism.
6. **WS7 said "No ADR" and named `chat/lib/storageKeys.ts`** → ADR 1171 exists, and the registry is
   `platform/storage.ts`.
7. **The Playwright lane** is in the default gate (ADR 0509), not only `ci:full`.
8. **The catalog is not the whole store.** SQL tables, vectors, blobs and agent memory are outside
   it, so the "empty" proof is a scan of the stores, and the catalog drives only the seed ratchet.

## Amendments this ADR makes

- **ADR 1170, D6**, add:
  > **CORRECTED 2026-12-03 (ADR 1227):** the ceiling in `test/adr1170-subject-export.test.ts` is
  > **0** (`UNCOVERED_ERASER_CEILING`), with four named exemptions (`EXPORT_EXEMPT_ERASERS`:
  > `eraseCliLoginSubject`, `eraseNotebookSourceStateSubject`, `eraseReplayToggleWriteSubject`,
  > `eraseSubjectRunnerDispatches`). The 139 and 134 above are history. A new eraser needs an
  > exporter or a reviewed exemption in the same change.
- **ADR 1170, "What P1 does not do yet", the catalog-check bullet**, add:
  > **NOTE 2026-12-03:** done as behaviour, not as a declaration field, by ADR 1227 D1 and D3: every
  > PII-declared collection is seeded, must appear in the export and must be gone after erasure, or
  > is on a shrink-only list.
- **ADR 1178, D5, "The ADR 1170 coverage ceiling therefore stays at 134"**, add:
  > **CORRECTED 2026-12-03 (ADR 1227):** the ceiling is 0 now; see the note on ADR 1170 D6. Also:
  > because this log answers by hash after erasure, a subject's export is not empty after their
  > erasure. ADR 1227 D2 lists it as the one allowed non-empty section.
- **ADR 1171, Phases, P4**, add:
  > **NOTE 2026-12-03 (ADR 1227 D6):** the ESLint rule is not built and is no longer an exit
  > condition. The tripwire is the ratchet in `signOutSweep.test.ts` plus the Playwright spec
  > `e2e/sign-out-sweep.spec.ts`, which fails on an undeclared key written at runtime.
- **ADR 1182, "What this PR does not do yet", the bullet on `pii` for subject export**, add:
  > **NOTE 2026-12-03:** ADR 1227 D3 is the consumer: the seed ratchet reads `pii` from the catalog.

## Open questions

Assumptions made instead of asking:

1. `audit_log` rows hold the opaque user id and not the email. Not measured; P1 measures.
2. The consent ledger keeps only a hash after erasure. Not verified; the scan decides.
3. The Playwright lane's backend can produce chat state without a real model (the spec needs
   server-backed cache keys to exist before sign-out, not a model answer). If it cannot, the spec
   visits other surfaces that write swept-class keys; step 2 keeps it honest either way.
4. 166 and 158 are call sites, not registered ids at boot; ADR 1170 counted 142 registered erasers
   on 2026-11-27. The booted count was not re-measured (no test may run during the gate).
5. The size of SEED_DEBT and EXPORT_DEBT after the first batches is written into this ADR by P1
   and P4.

> **ANSWERED 2026-12-10 (P1, P4):** 1 — `audit_log` held no email and no run tag after
> erasure (step 5 fails on either). 2 — the consent ledger held no raw marker. 5 —
> SEED_DEBT 245, EXPORT_DEBT 57 (implementation record).

