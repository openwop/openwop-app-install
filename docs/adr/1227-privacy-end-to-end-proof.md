# ADR 1227 — Privacy, proven end to end: a whole-app export–erase–export test driven by the data catalog, a business-export coverage ratchet, and a browser sign-out test

Status: Proposed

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
