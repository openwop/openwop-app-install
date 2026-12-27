# ADR 1344 — Take one client's data out in one file, and correct a person's record on request

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: PLT-16 (R3), PLT-12 (R3). Extends ADR 0820 (export seam), ADR 1110 (paged form), ADR 1170 and ADR 1178 (a person's
requests). It adds no new owner.

## Context and boundaries audit

Read on `origin/main` `f3d6e28813`.

| Need | Owner | Evidence |
|---|---|---|
| Per-feature export | host seam, read by portability | `backend/typescript/src/host/featureDataExport.ts:32`; doors in `features/portability/routes.ts:112`, `:129` |
| Who may export | `requireExportAdmin`, `exportAccess` | `features/portability/routes.ts:44`, `:53` |
| Export after a plan lapses | ADR 0820 | `test/adr0820-lapsed-feature-export.test.ts` |
| A zip behind a short-lived link | a person's access export | `host/subjectExportLink.ts` |
| Export screen | billing | `frontend/react/src/features/billing/YourDataPanel.tsx` |
| Request log with due dates | consent and host | `host/dsarRequestLog.ts` `DsarKind`, `openDsarRequest`, `completeDsarRequest` |
| What is held about a person | subject exporters | `host/subjectExport.ts:189` `exportSubject` |
| Why data is kept | data catalog | `host/dataCatalog.ts` |

**Gaps.** Pages, media, email, forms, campaign-ops, campaign results, experiments and brand have no exporter. Exporters take a
workspace, so one client's data cannot be separated. There is no single file. A person can ask for a copy or for erasure, but not for
a correction, and an erasure answer does not say why something was kept.

## Decision

### D1 — Exporters can answer for one client

`registerFeatureDataExporter` gains an optional third argument, `{ perOrg?: (tenantId, orgId, page) => Promise<FeatureDataPage> }`.
Every exporter that a client's data can sit in declares it. One that cannot (workspace-wide data) declares
`orgScope: 'workspace-only'` with a reason. A test fails for a registered exporter that declares neither.

New exporters, each in its owner's package and reading through the owner's own list functions:

| Feature | Sections |
|---|---|
| cms | pages, published versions, shared sections, redirects |
| email | templates, campaigns with counts (not recipient addresses) |
| forms | forms, submissions, paged |
| media | asset rows, collections; bytes by D2 |
| campaign-ops | client record, assets, facts, requests, change sets with decisions, report definitions and published reports |
| campaign-connectors | daily results as stored, with source and quality |
| experiments | plans, readings, learning |
| brand | brands and versions |

> **Addition (2026-12-22, from reading the code before the knowledge base phase):** the table above and the gap list both missed the
> knowledge base. `kb` is in EXPORT_DEBT and asking for it answers 404, so a takeout as first planned would leave a client's
> knowledge out without saying so. P2b below adds it:
>
> - **In:** collections; each document's full stored text, title, folder, tags, source address, dates, brands, restricted flag,
>   revision and trust label; the saved test questions.
> - **Out, and named in the answer:** the original files (the knowledge base keeps only text, and no link to a file; files in Media
>   belong to the media exporter), auto-managed collections, which are copies, and workspace-level areas that belong to no client.
>   Embeddings, index signatures, caches, jobs, counters and share tokens are never exported.
> - **Pages end by size,** about 8 MB of text or 200 rows, with a cursor. Nothing is cut.
>
> **Correction to the ADR 0820 contract:** an exporter there never learns who is asking. The knowledge base has restricted documents,
> so its exporter receives the requester and applies the same access rules as `/kb`. A document the requester cannot open is
> counted, never named, and so is a test question that expects one. A workspace admin who is not a member of the client gets
> counts only, and is told that a member can export it (owner question 19). That rule lives in one function.

**Never exported:** secrets, connection tokens, share tokens and their hashes, one-time codes, model prompts, and another client's
rows. `scrubSecrets` (`host/subjectExport.ts:118`) runs over every section as a second defence.

### D2 — One file for one client

`POST /host/openwop-app/portability/takeout { orgId }` starts a build and `GET …/takeout/:id` answers its state.

- It walks the per-org exporters into one zip: `manifest.json` (features, row counts, what was left out and why, build commit), one
  JSON file per section, and `media/` with the original files.
- **Every feature that has no exporter is listed as not included,** in the manifest and on the page, derived from the registry and
  not from a hand-kept list (added 2026-12-22, built in P3).
- The browser download stopped after 5,000 pages and saved the file as if it were complete. It fails with a message instead
  (added 2026-12-22, built in P3).
- It runs as a background job on the existing daemon pattern, page by page, with a saved cursor. The request does not wait.
- Limits: 2 GB of media and one build per client at a time. Over the limit, the manifest lists the files left out and the page says so.
- The file is stored and fetched as a person's export is: the blob adapter, a 60-second signed address and a sweep. The link
  lasts 24 hours. Object keys sit under a new root, `client-takeout/<tenant>/<org>/`.
- **A failed section fails the takeout as a whole** in the manifest and on the page. A partial file is never called complete.
- Building one is refused where no durable blob store is configured; the per-feature download stays.

One new collection, `portability:takeout`: `{ id, tenantId, orgId, requestedBy, status, cursor, manifest, objectKey, expiresAt }`.
No existing row can hold it: `dsar` requests are about a person and are kept as legal records, and a run would put client data in
the event log. It is deleted with its object after 7 days.

### D3 — Export before a client leaves

Deleting a client org shows "Download everything first", with the last takeout's date. It informs; it does not block.

### D4 — Correction requests

`DsarKind` gains `correction`. A privacy admin opens it on the existing data requests page with the person's identifier and what
they say is wrong. It has the same 30-day due date and the same reminder watch.

- "Find what we hold" runs `exportSubject` and lists sections and counts, with a link to the owning page for each store that has one.
- The admin corrects the data **in the page that owns it**. There is no generic row editor: each owner has its own checks,
  history and claims, and a side door would skip them.
- Completing it needs, per section, `corrected`, `already right` or `refused` with a reason. The request text and identifier are
  dropped on completion, as `subjectKey` is now. The sections and answers stay.
- A correction refused is a legal decision; the page says to record who decided it.

### D5 — An erasure answer says what was kept, and why

Each line of the erasure result gains `kept?: { reason, until? }`, filled by the store's catalog entry (retention reasons exist
there today) or a legal hold. The receipt the admin sees, and the text they can send, list kept items in plain words. A store with a
kept row and no reason is reported as a failure, not as success.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Package | `features/portability`, `features/consent`; one registration per owner |
| 2 | Toggle | none; a person's and a customer's own data is never behind a plan |
| 3 | Workflow surface | none |
| 4 | Node pack | none |
| 5 | Chat | none; an agent cannot export a client or complete a request |
| 6 | Agent pack | none |
| 7 | Public surface | none; the file address is signed and lasts 60 seconds |
| 8 | Access | takeout: `requireExportAdmin` and membership of that org; corrections: the existing request permission |
| 9 | Replay | no run |
| 10 | Frontend | `YourDataPanel.tsx`, the client page in Operations, the data requests page; 4 locales |

## RFC verdict

None. Host-extension routes only.

## Tenancy, erasure and export

- Org and tenant come from the authorized scope. Each exporter gets both and must filter by both.
- Every takeout writes an audit row: who, which client, sections and counts.
- **Erasing a person deletes the client files that could hold them**: any live takeout for a client whose data the eraser touched is
  deleted and marked `superseded`. A legal hold keeps it, as it keeps a person's own stored export.
- Deleting a client or the workspace deletes its takeouts. The new collection registers in the data catalog.

## Alternatives weighed

- **Reuse the bundle export in portability.** Rejected: that is configuration for install elsewhere, and it omits records by design.
- **Email the file.** Rejected: it holds personal data and cannot be withdrawn.
- **A generic field editor for corrections.** Rejected in D4.

## Phases (one PR each)

| Phase | Scope | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 seam and cms, email, forms, brand | One client's call returns only that client's rows; every exporter declares a scope | `adr0820-lapsed-feature-export.test.ts`, `plt02-two-client-separation.test.ts`. Drop the org filter in one exporter |
| P2 | D1 media, campaign-ops, campaign-connectors, experiments | as P1; no token or secret in any section | same files. Return a share row's token hash |
| P2b | D1 knowledge base (`kb`). Starts after the P3 PR (#7322) and #7357 are on `main` | Only this client's knowledge; a document the requester cannot open is counted, never named; the answer says "text only" | `adr0820-lapsed-feature-export.test.ts`, `plt02-two-client-separation.test.ts`. Drop the requester check |
| P3 | D2, D3 takeout | A build resumes after a restart; a failed section is named; the link expires; erasure removes the file | `portability.test.ts`. Mark a build with a failed section complete |
| P4 | D4, D5 | A correction closes only with an answer per section; a kept row has a reason | `adr1178-dsar-request-log.test.ts`, `consent-dsar-ungated.test.ts`. Close with one section unanswered |

P1, then P2, then P3, then P2b. P4 is independent.

## Dependencies and overlaps

P1 and P2 add one file and one line in `feature.ts` to packages owned by the pages, email, media, CRM and analytics areas. A new store
in any other ADR of this program should add its section to its owner's exporter in the same PR.

## Open questions, with the default taken

1. May a client's own stakeholder start a takeout? **No.** The agency does.
2. Which legal words go in a "kept" reason? A lawyer decides. **Default: the plain reason in the catalog.**
3. Which US state and EU deadlines apply? **30 days for all**, the shortest already used.
