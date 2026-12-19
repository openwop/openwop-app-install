# ADR 1250 — Knowledge documents get a folder and grouped tags, and retrieval filters by them before it ranks

Status: Accepted

Date: 2026-12-16

Requirement: KNO-04. Builds on: ADR 0011 (knowledge collections), ADR 0113 (hybrid
retrieval), ADR 0351 (embedding and reindex), ADR 0904 (retrieval quality), ADR 1184
(embedder identity).

Host-only: no wire change, no RFC. Routes stay under `/host/openwop-app/kb`.

## Context

A knowledge document has a title, a source and text. It has no folder and no tags, so a
collection of a few hundred documents can only be narrowed by a title search in the browser,
and a search cannot be limited to one product or industry at all. There is also no route that
edits a document: the only writes are create, stable-id upsert and delete.

What the design has to respect:

- **Chunks are derived.** The document row is the source of truth. `hydrate` rebuilds the
  vectors, and the keyword channel reads chunk text from the document
  (`features/kb/kbService.ts`). Every vector already carries `metadata.documentId`.
- **The vector surface has three backends**: `memory` (`host/inMemorySurfaces.ts`), `durable`
  (`host/durable/durableData.ts`) and `pgvector` (`host/vector/pgVectorVector.ts`). None
  takes a filter. Each returns the top 24 for fusion, so filtering what comes back would
  return few or no hits whenever the wanted documents rank below that.
- **The document row has other writers**: the enrichment cache (compare-and-swap), the
  re-chunk count (compare-and-swap, one try) and the stable-id upsert (delete, then create).

### Boundaries audit

| Concept | The one owner | What this ADR does |
|---|---|---|
| Tag cleaning | `host/boundedStrings.ts` `cleanTagList` (media, CRM, CMS use it) | Reused for trim, secret scrub, lowercase and dedupe. |
| Folder | None exists in the app (media has collections, not folders) | One optional string on the document. No folder table. |
| Document row | `kb:document` in `kbService.ts` | Two optional fields. No second store. |
| Retrieval | `kbService.search` / `ragQuery` / `tenantRetrieve` | One optional filter argument. No second ranker. |
| Access | `requireOrgScope`, the collection subject guard, `refuseManagedCollection` | The same three on the new routes. |

## Decision

**D1 — Fields.** `KnowledgeDocument` gains `folder?: string` and `tags?`, an object with the
five groups `product`, `industry`, `persona`, `type` and `campaign`, each a list. A folder is
one name of at most 80 characters, kept in the case it was typed and compared without case. A
tag is lowercase, at most 40 characters, at most 20 per group. Input over a limit, or an
unknown group, is refused with a 400: a label that is silently cut is a label the user cannot
find again. Both fields are absent on old rows and absent means "none", so there is no migration.

**D2 — Writes.** Both can be set at create. `PATCH …/documents/:documentId` sets them on one
document: a group that is sent replaces that group, `folder: null` clears. `POST
…/documents/labels` changes up to 200 documents: set or clear the folder, add tags, remove
tags, with a result per document. Each write applies a change to the freshly read row and
commits with compare-and-swap, up to 8 tries, then a 409. It never embeds, never bumps the
content revision and is not blocked by a reindex, because nothing the index holds changes. The
other writers are made safe against it: the re-chunk count retries on a lost swap, and a
stable-id upsert carries the labels of the row it replaces.

**D3 — The filter runs before ranking.** A filter is `{ folder?, tags? }`: every dimension
must match, and inside one group any listed tag is enough. It is resolved against the durable
document rows, at query time, to a set of document ids. That set goes into the retrieval
channels, not onto their output:

| Store | What happens |
|---|---|
| `memory`, `durable` | Rows outside the set are dropped before the sort and the cut. |
| `pgvector` | A separate statement adds `metadata->>'documentId' = ANY(…)` inside the scan, and ranks exactly. The approximate index is not used: it filters after it has picked candidates, which is the thin result this rule exists to prevent. |
| Keyword | BM25 over the chunks of the matching documents only. The persisted Postgres keyword index has no document predicate, so a filtered search does not use it. |

The result set is checked against the same id set once more before it is returned. No matching
document returns no hits: an unknown tag never widens to everything. A filter that was sent but
is empty after cleaning is a 400, for the same reason.

Labels are never copied into chunk or vector metadata. A label change therefore applies to the
next search with no re-embedding, and vectors written before this ADR filter correctly.

**D4 — Who can filter.** The list, search and answer routes, the knowledge retrieve call, and
the `feature.kb.nodes` pack (`folder` and `tags` inputs, 1.4.0). The built-in
`openwop:knowledge.search` chat tool does not take a filter: a model has no way to learn which
tags exist, and a guessed one returns nothing.

**D5 — Exposure.** Folder and tag names are served only where the document itself is. There is
no tenant-wide or organization-wide list of names; the page derives its filter choices from the
documents it has loaded. A public share of a collection still lists only ids and titles. The
subject export includes both fields; erasure deletes them with the row.

> **ADDED 2026-12-18 (Campaign Studio KNO-10): a review date and an expiry date.**
> A document can carry `reviewBy` and `expiresAt`, both calendar days
> (`YYYY-MM-DD`, UTC), each the last good day (`features/kb/documentLifecycle.ts`).
> They ride this ADR's one writer (`commitLabels`) and its one route
> (`PATCH …/documents/:id`), are kept on the document row only, and survive a
> source re-sync, exactly as the folder and tags do.
>
> - **Expiry has teeth.** Past its expiry day a document is left out of
>   retrieval, by the same means as the D3 filter: it is not in the set of
>   document ids either channel may rank. That covers search in every mode, the
>   answer prompt, the workflow surface, notebooks and tenant retrieve, so
>   nothing generated from the collection quotes it. Search says how many it
>   left out (`skippedExpired`).
> - **Nothing is deleted or re-embedded.** The document, its index and its
>   revision are kept. Clearing or moving the date brings it back at once.
> - **A review date only warns.** A document past it is still used.
> - **Cost.** Finding expired documents needs the document rows, which an
>   unfiltered dense search did not read. So a collection is marked
>   (`hasExpiry`, set before the first expiry date is written and never unset)
>   and only a marked collection pays that read.
> - **The page** shows the two dates in the edit dialog, a chip on each
>   document that is expired, expiring or due for review, and a warning list
>   above the documents.
>
> Not built: an owner per document (a person on the row is personal data and
> needs an erasure path and a member picker), a reminder sent to anyone when a
> date passes, setting dates at upload or in bulk, a warning list across
> collections, and the dates on managed (synced) collections, whose documents
> refuse hand edits.

## Alternatives

- **Copy labels into vector metadata and filter there.** Every label edit becomes a vector
  write on three backends, existing vectors need a backfill, and a missed write is a leak
  across the filter. Rejected.
- **Ask for more results and filter afterwards.** Still thin for a rare tag, and the size that
  is safe is unknown. Rejected.
- **A folder table with ids and nesting.** Nothing asks for rename-in-one-place or nesting.
  A name can be promoted to a row later. Rejected for now.
- **Free tags without groups.** The requirement names the groups, and a filter by industry
  needs to know which tags are industries. Rejected.

## Cost

A filtered search reads the organization's document rows (the read the keyword channel already
does) and, on pgvector, scans the matching chunks exactly. On a very large collection a broad
filter is slower than an unfiltered search. If that is measured to matter, the fix is an index
on the document id expression, not a return to filtering late.

## Plan

| Phase | Content |
|---|---|
| P1 | Fields, limits, create, PATCH, bulk, compare-and-swap, upsert carry-over, export |
| P2 | Retrieval filter on the three vector backends and the keyword channel; routes, surface, pack 1.4.0 |
| P3 | The page: filters, single and bulk editing, four languages |

All three land together.

## Open questions

- [x] Who may edit: `workspace:write`, as for the other document writes.
- [x] Managed collections (notebooks, planning): refused, as for the other hand edits.
- [ ] Should chat agents get the filter? Default: no, until there is a way to show a model the
  tags that exist.

### Addition: where a document is used (Campaign Studio KNO-12, part) — 2026-12-19

`frontend/react/src/features/kb/DocumentUsedIn.tsx`. Frontend only.

- **Source.** A campaign brief already records the documents its generated
  messaging kernel cited (`kernel.sourceDocIds`, ADR 0351 P3). The knowledge base
  page reads the org's briefs once through the brief client's own org-scoped list
  and filters them. No new route and nothing new stored: a person sees only briefs
  they could already list.
- **Shown.** An open document lists the briefs that cite it, each a link to the
  brief, with a mark when that brief's messaging is out of date. A document in the
  list carries a count chip when the count is known and not zero.
- **Honest reads.** A failed brief read says it could not be read and adds no
  chip; it never reads as "not used". A workspace without the Campaign Brief
  feature is told nothing.
- **Stated limit, on screen.** Only briefs are listed. Pages, ads and emails are
  not tracked.

Not built: use by pages, ads and emails (nothing records which document a page or
an email was written from); a usage record written at retrieval time, which is
what those would need.

