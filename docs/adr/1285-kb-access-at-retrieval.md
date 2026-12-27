# ADR 1285 — Knowledge access by role and brand, applied at retrieval (Campaign Studio KNO-13)

Status: implemented

Date: 2026-12-21

## Context

Campaign Studio KNO-13 asks for "access control by document, collection, brand and
client, applied at retrieval". The gap: "No access rule per document or per brand. A
client is covered only by being its own organization."

What exists on `origin/main` (2026-12-21):

- **Client.** Every knowledge route and run surface is org-scoped. A client is its own
  org (ADR 0942), so client separation holds: `assertOrgScope`, `assertRunScopeOrg`,
  and `tenantRetrieve`'s org filter.
- **Collection.** A collection bound to a private project is readable only by the
  project's members (`boundSubject`, `subjectReadAllowed`, ADR 0054 / KBC-1). There is
  no other per-collection rule.
- **Document.** No per-document rule. Anyone who can read the org reads every
  document, and so does every run acting for them.
- **Brand.** A campaign brief names a brand and a collection. Grounding retrieves from
  the whole collection, so a brief for Brand A can ground on Brand B's facts.

## User decisions (2026-12-21)

1. **Restricted documents and collections name allowed roles** (built-in or custom).
   Owners and admins always read. The rule applies everywhere text leaves the store.
2. **A run with no acting person reads only unrestricted documents,** and records how
   many it skipped.
3. **Documents and collections may name brands.** A branded brief grounds on its
   brand's documents plus untagged ones, never another brand's. A brief with no brand
   sees what it saw before.

## Decision

### D1 — the restriction and who may read

A collection row and a document row each gain an optional `restrictedTo: string[]`:
role ids, built-in (`viewer`, `editor`) or the org's custom roles.

- **Absent:** unrestricted, which is today's behaviour.
- **Present:** restricted. An empty list means owners and admins only.

A caller may read a restricted item when they are a person in the org and one of
these holds:

- their effective roles (`resolveEffectiveAccess`, direct and group roles) include
  `owner` or `admin`;
- their basis is the tenant owner;
- their roles meet `restrictedTo`.

A document in a restricted collection must pass both.

Who counts as the caller is `SubjectCaller.subject`:

- **`subject` absent:** no person, so restricted items are refused (D2). This covers
  a schedule-fired run, an inbound webhook, and an omitted caller.
- **`preAuthorized` without a `subject`:** not a person either. `preAuthorized`
  answers a different question (a project-membership door already checked). It
  never stands in for a role.
- **The KB's own maintenance caller** (`KB_MAINTENANCE_CALLER`, by identity):
  re-embedding and reindex rebuild vectors and return no text to anyone. This is the
  one exception.

### D2 — applied where text leaves the store

One predicate (`kbReadGate`) is resolved once per call and applied:

- **Collection reads** (`readableCollection`): a restricted collection is invisible to
  a caller who may not read it. It gets the same uniform not-found as a private
  project's collection, and is absent from listings.
- **Document reads:** a restricted document gets not-found on read, structure,
  revisions and every by-id write. It is absent from the document list and the bulk
  label result.
- **Retrieval** (`searchInScope`, so `search`, `searchDetailed`, `ragQuery` and
  `tenantRetrieve`):
  - Restricted documents the caller may not read are left out of the document-id set
    both channels rank. This is the mechanism ADR 1250 filters and KNO-10 expiry
    already use, so a restricted chunk is never scored, reranked or cited.
  - The collection carries `hasRestricted` (set on the first restriction, never
    unset), so an unrestricted collection pays nothing.
  - The response counts what was skipped as `skippedRestricted`, beside
    `skippedExpired`. That gives a run with no person (decision 2) its record.
- **Every other exit** found in the survey (§ Survey) goes through one of the reads
  above.

### D3 — brands

A collection row and a document row each gain an optional `brands: string[]` (brand
ids of the org).

- **A document's effective brands** are its own; when it has none, the collection's;
  when that has none, it is untagged.
- **A retrieval with a `brandId`:**
  - ranks documents whose effective brands include it, plus untagged documents;
  - never ranks a document tagged only with other brands;
  - counts those as `skippedOtherBrand`.
- **A retrieval without a brand** is unchanged.

`brandId` is a new optional retrieval argument on `search`, `rag` and `retrieve`, on
the run surface and the REST doors. The campaign channel nodes pass the brief's
`brandId` when they ground a draft (`packs/feature.campaign-channels.nodes`).

Brand is a grounding scope, not an access rule. Anyone who may read a document still
reads it in the reader whatever its brand. Hiding documents from people is D1's job.

### D4 — who sets them

- **Restriction:** `PUT …/collections/:id/access` and `PUT …/documents/:id/access`
  take `{ restrictedTo: string[] | null }` and need `host:members:manage`, the scope
  that manages roles. Each role id must be a built-in non-owner role or a custom role
  of that org. `owner` and `admin` are implied and refused as entries.
- **Brands:** `PUT …/collections/:id/brands` and `PUT …/documents/:id/brands` take
  `{ brands: string[] | null }` and need `workspace:write`, like labels (ADR 1250).
  Each id must be one of the org's brands.
- **Managed collections and their documents are refused** (a feature writes them),
  like every document write.
- **Every change goes to the audit chain:** `kb.access.changed` and
  `kb.brands.changed`, with before and after. Rows hold no actor.
- **A role or brand deleted later** stays in the list as an id that grants nothing.
  The screen shows it as removed so an admin can clear it. Nothing widens when a role
  goes away.

### D5 — the screen

- **Collection settings** gain **Access** (Everyone in the workspace / Only these
  roles, with a role picker; owners and admins always) and **Brands** (a brand
  picker).
- **The document reader** gains the same two controls.
- **Lists** show a lock chip on restricted items and brand chips.
- **Retrieval tests and search results** say how many results were left out as
  restricted or for another brand.

## Alternatives weighed

- **Named people per document.** The user chose roles, because a list of people per
  document goes stale.
- **A run reads as the workflow's owner.** The user chose unrestricted-only: restricted
  text never reaches a model or an email without a person who may read it.
- **Brand as a hard access rule.** Rejected: brand separates grounding, not people.
  Within one client, members routinely work across that client's brands. Where people
  must be kept apart, D1 does it.
- **Filtering hits after ranking.** Rejected. It leaks through scores and counts, and
  under-fills `topK`. Excluding documents before ranking is the existing ADR 1250 and
  KNO-10 mechanism.

### D6 — the org's brands through a host seam

The knowledge base checks brand ids, but it must not import the brand feature. A
distribution may leave brand out, and ADR 1106's import-closure check
(`distribution-import-closure.test.ts`) refuses that edge. So
`host/orgBrandDirectory.ts` holds a lister, and the brand feature registers it at boot.

With no lister, an org has no brands. Any brand id is then refused as unknown, and
grounding is never narrowed by a brand that cannot exist.

## Survey (2026-12-21, read-only, before the change)

Every place a document's title, text or existence leaves the store goes through one of
four reads:

1. `readableCollection` (collection by id);
2. `filterReadable` (listings, and `tenantRetrieve`'s fan-out);
3. `readableDocumentRow` (by id);
4. `searchInScope`'s document-id set (all retrieval).

| Exit | Path | Covered by |
|---|---|---|
| REST doors | `kb/routes.ts`: list, read, revisions, labels, refresh, delete, search, rag | 1, 3, 4 |
| Run surface | `kb/surface.ts`: search, rag, retrieve, listCollections | 1, 2, 4 |
| `ctx.knowledge`, agent tools, chat `openwop:knowledge.search`, RAG retriever tools, voice | `tenantRetrieve` | 2, and 4 with the real caller's gate (it searches as the maintenance caller) |
| Agent and subject knowledge composition | `agentKnowledgeComposition.ts`, `PREAUTHORIZED_CALLER` when no caller | 2 and 4: preAuthorized is not a person, so unrestricted only |
| Notebooks, projects, twin recall, chat context | `PREAUTHORIZED_CALLER` | Same: unrestricted only (see Limits) |
| Public share links | `shareResolver.ts` `load` and `card` with `PREAUTHORIZED_CALLER` | 1 and the list filter: a restricted collection is not found; restricted document titles are not listed |
| Revisions | `listDocumentRevisions`, through `getDocument` | 3 |
| Chunk text in vector and lexical stores | Read only through `searchInScope` | 4 (excluded before ranking) |
| Data-subject export | `exportSubjectKb` (the person's own documents) | Not gated: it is the subject's own data, by right |
| Managed sync services | `KB_MAINTENANCE_CALLER` | Managed collections cannot be restricted (D4) |

Parent-org (agency) roles are not inherited into a client org
(`resolveEffectiveAccessDirect` matches the exact org row). The gate uses the same
resolver as `requireOrgScope`, so a person who may open the client org is judged by
their roles there.

## Limits

- **Lanes that pass `PREAUTHORIZED_CALLER` with no person do not see restricted
  documents,** even when a person is behind them: notebooks, project knowledge, twin
  recall and the chat context's subject knowledge. This fails closed (decision 2). A
  lane can opt in later by passing `{ preAuthorized: true, subject }`.
- **A restriction names roles in that org.** An agency member with no membership in
  the client org cannot be granted access by an agency role.
- **Brand narrows grounding, not reading.** A person who may read a document reads it
  whatever its brand.
- **Retrieval resolves the gate once per search, and once per org** in
  `tenantRetrieve`. A role change takes effect on the next search, not mid-search.
- **`hasRestricted` and `hasBrands` are never unset.** A collection that once used
  either keeps reading its document rows at retrieval, like `hasExpiry`.

## Implementation record

| Decision | Where | Witness |
|---|---|---|
| D1 | `backend/typescript/src/features/kb/readGate.ts` (`kbReadGate`, `NO_PERSON_GATE`, `MAINTENANCE_GATE`) | `kb-subject-gate-doors.test.ts` "ADR 1285 (KNO-13) — a restricted document" (six callers × list, by-id, search, rag, tenant retrieve) |
| D2 | `kbService.ts`: `readableCollection`, `filterReadable`, `readableDocumentRow`, `documentGate`, `searchInScope`, `tenantRetrieve`, `ragQuery` | Same file: "a restricted collection is invisible …" |
| D3 | `readGate.ts` (`effectiveBrands`, `brandAllows`), `searchInScope`, `routes.ts`, `surface.ts`, `packs/feature.campaign-channels.nodes` 1.26.0, `packs/feature.campaign-brief.nodes` 1.9.0 | Same file: "ADR 1285 (KNO-13) — brands" |
| D4 | `kbService.ts` (`setCollectionList`, `setDocumentList`, `accessOptions`), `routes.ts` (4 PUT routes and `access-options`) | Same file (scopes, validation, audit); `adr1185-iso10-cross-tenant-routes.test.ts` (5 rows) |
| D5 | `frontend/react/src/features/kb/AccessAndBrands.tsx`, `KnowledgeBasePage.tsx`, `KbViews.tsx`, `kbClient.ts`, `useKbOrgAccess.ts`, four locales | `__tests__/orgAccess.test.tsx` "ADR 1285 (KNO-13)" (6 cases) |
| D6 | `host/orgBrandDirectory.ts`, `features/brand/feature.ts` | `distribution-import-closure.test.ts` |

**Sabotage:**

- **20 backend breaks, all red:**
  - **the gate:** admins not always, a caller with no person reading, preAuthorized
    reading, the role not checked;
  - **reads:** the list, by-id, search, tenant retrieve, the collection gate, the
    listing gate;
  - **brands:** the brand filter, collection-brand inheritance, untagged documents
    excluded, brand validation;
  - **marks and writes:** the `hasRestricted` mark, the access route's scope, implied
    roles, the audit write, delete and labels ungated, rag's skipped count.
- **12 frontend breaks, all red.**

The frontend tests caught one real bug, which is fixed. A cleared restriction came back
with no field, and spreading the saved row kept the old value on screen.

**Runs:**

- **Backend:** 223 related files, 2357 tests pass. The one red was the import-closure
  check, fixed by D6. After D6, 47 brand, distribution, gate and ISO-10 files pass
  (673 tests).
- **Frontend:** 28 KB files, 450 tests pass. ESLint, i18n in four locales,
  `check-css-tokens` and `check-tsx-color-literals` are clean.
- **Not run on this machine:** backend `tsc`, the frontend build, `npm run ci`.

## Open questions

None for the user. The three policy questions were decided on 2026-12-21.
