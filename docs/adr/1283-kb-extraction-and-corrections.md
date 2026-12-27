# ADR 1283 — Document structure by page, and corrections that keep pages (Campaign Studio KNO-03)

Status: implemented

Date: 2026-12-21

## Context

Campaign Studio KNO-03 asks to "extract headings, tables, facts and page references; let
users correct them". The gap: "No fact extraction, and users cannot correct extracted
text: there is no edit route or edit screen."

What the knowledge base already does (on `origin/main`, 2026-12-21):

- **The parsers keep structure as markdown inside the stored text.**
  - Document AI (PDF, PPTX) and DOCX (mammoth) emit `#` headings and `|` tables.
  - PDF keeps `pageOffsets`.
- **The chunker cites the same structure.** `chunkStructured` splits on those headings
  and pages, and never cuts a table. Every chunk carries `headingPath` and
  `pageNumber`, and retrieval cites both.
- **Nothing shows that structure to a person.** The reader (`DocReader`) renders plain
  text.
- **Nothing can change a document's text** short of re-ingesting it. The only document
  PATCH edits labels and dates (ADR 1250).
- **The internal replace path (`upsertDocument` with `resolved`) dropped page offsets:**
  `resolved` carried `{text, source}` only.

## Decision

### D1 — a structure read, from the stored text

`features/kb/documentStructure.ts` `extractStructure(text, pageOffsets)` is pure. It
reads the same markdown the chunker splits on:

- **headings:** level, text, offset and page;
- **tables:** offset, page, the heading above, the rows (capped at 60 rows × 20
  columns, with `truncated`);
- **statements that carry a figure:** a sentence outside a heading or table, with a
  percentage, an amount of money (including "4 million euros"), a date or year, or
  another number. Each has its kinds, offset, page and the heading above.

Sentences end at `.`, `!` or `?` followed by whitespace, so `3.5%` never splits one.
Each list is capped and the response says how many there were.

These are found **by pattern, not by a model**. They are candidates for a person to
check: the numbers a model will quote when it answers from this document. A
model-based extraction would add cost, a provider dependency and a second source of
error to the thing meant to catch errors.

Route: `GET …/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/structure`.

- **Access:** `workspace:read` and the mounted collection subject guard, behind
  `getDocument`'s content gate.
- **Response:** the structure plus `revision`, `title` and `corrected`.

### D2 — corrections: exact passages, against the revision read

`POST …/documents/:documentId/corrections` takes `{ edits: [{find, replace}],
expectedRevision }` and needs `workspace:write`. A managed collection is refused, like
every document write.

- **Exact passages:** each `find` must occur **exactly once** in the text as it stands
  when that edit applies, so an edit cannot land where the person did not see it.
- **Typed refusals:**
  - 409 `edit_not_found` or `edit_ambiguous`, naming the edit's index;
  - 400 `edit_invalid` (shape, caps, or a no-op edit) or `edit_empties`;
  - 409 `revision_conflict` with `currentRevision`.
- **Page offsets move with the text:**
  - a boundary after an edit shifts by its length change;
  - one inside a replaced passage moves to the end of the replacement;
  - a page whose whole text is removed merges into the page before.
- **The replace runs through `upsertDocument`** with the document's own source, trust
  label (an untrusted text document stays untrusted; non-text sources are always
  untrusted) and source URL. `resolved` now carries `pageOffsets`. So:
  - citations keep their pages;
  - the chunks and vectors are rebuilt (changed chunks only);
  - the revision moves, the staleness seam fires and `document.updated` is emitted,
    all as for any other replace.
- **Labels and dates** (ADR 1250, KNO-10) carry across, as for every replace.
- **The row records `corrected: {count, lastAt}`.** Who corrected goes to the tenant's
  audit chain (`kb.document.corrected`), not the row, so no new personal-data field
  is added.
- **A re-sync replaces the text, corrections included:** a URL refresh (KNO-02) or a
  re-upload. The marker goes with it, and the screen says so.

### D3 — the screen

Under the reader, a **Headings, tables and figures** panel. It loads when opened,
because a document is usually opened to read it. It shows:

- the page count and revision, and a "corrected N times" chip;
- the headings outline;
- each table, with its heading and page;
- the figure-bearing statements, each with its kinds, heading and page.

Correcting needs write access in the org and an unmanaged collection:

- **"Correct"** on a statement opens its sentence for editing. The sentence itself is
  the passage sent.
- **"Correct a passage"** takes any passage and its replacement.
- **Refusals are said in words:**
  - the document changed (the panel re-reads; the editor keeps the person's text);
  - the passage is gone;
  - the passage repeats;
  - it would empty the document;
  - no write access.
- **A correction re-reads the panel and the reader.**

## Alternatives weighed

- **Extract facts with a model** (an agent and a node pack). Rejected for this
  requirement: the point is a person checking the figures the model will quote, and
  a model-made list would need its own checking. The structure read is deterministic,
  free and testable. A model can still read it later through a tool.
- **A full text editor** (replace the whole text). Rejected: on a 400k-character PDF a
  whole-text save cannot keep page offsets honestly, and it invites an accidental
  overwrite. Exact passage edits keep pages exact and make the change reviewable.
- **Store corrections as an overlay** re-applied after each re-sync. Deferred: a
  re-sync means the source changed, and a stale overlay could silently re-introduce
  a figure the source has since fixed. The screen says a re-sync replaces corrections.
- **Store extracted structure on the row.** Rejected: it is cheap to derive from the
  stored text, which stays the one source of truth.

## Limits

- **Structure is as good as the parser's markdown.** Plain-text formats (PPTX without
  Document AI, XLSX, RTF) have no headings or tables to show.
- **Only PDFs have pages.**
- **A figure statement is a pattern match.** It can list a sentence whose only number
  is incidental ("Chapter 3 covers …"), and it misses figures written in words.
- **Tables are corrected through "Correct a passage",** not cell by cell.
- **A re-sync (URL refresh, re-upload) drops corrections.**

## Implementation record

| Decision | Where | Witness |
|---|---|---|
| D1 | `backend/typescript/src/features/kb/documentStructure.ts` (`extractStructure`), `kbService.ts` (`documentStructure`), `routes.ts` | `kb-structural-chunking.test.ts` "KNO-03 — extractStructure"; `kb-route.test.ts` "KNO-03 structure and corrections" |
| D2 | `documentStructure.ts` (`parseEdits`, `applyCorrections`), `kbService.ts` (`correctDocumentText`, `resolved.pageOffsets`, `corrected`), `routes.ts` | `kb-structural-chunking.test.ts` "applyCorrections"; `kb-url-refresh.test.ts` "KNO-03 — correcting a document"; `kb-route.test.ts`; `adr1185-iso10-cross-tenant-routes.test.ts` "kb corrections" |
| D3 | `frontend/react/src/features/kb/DocumentStructurePanel.tsx`, `kbClient.ts`, `KnowledgeBasePage.tsx`, four locales | `urlRefresh.test.tsx` "KNO-03 — the structure panel" |

Sabotage:

- **18 backend breaks, all red:** the source kept, pages carried, the revision check,
  the correction count, the managed refusal, the empty refusal, the offset shift and
  the inside-passage clamp, the ambiguity, the edit cap, no-op edits, page numbering,
  the table heading, tables read as facts, percent detection, the fact cap, decimal
  splitting, and the write scope.
- **14 frontend breaks, all red.**

Wider runs:

- **Backend:** 140 KB-related files, 1455 tests pass. ISO-10 passes (154 with the
  chunking file).
- **Frontend:** 28 KB files, 442 tests pass. ESLint, i18n (four locales),
  `check-css-tokens` and `check-tsx-color-literals` are clean.

## Open questions

None for the user.
