# ADR 1291 — Import brand rules from a guide or website, with review

Status: implemented

Campaign Studio requirement **BRD-02** ("Import from a guide or website, with human
review"). Gap analysis: the brand feature needs an import from a guide file or a website
that proposes rules with their source, for a person to accept or reject.

## Context

A brand's rules (voice, positioning, key phrases, bans) are typed in by hand in the
brand editor. Most teams already have them written down, in a brand guide PDF or on
their own website. Every part this needs exists elsewhere in the host:

- the SSRF-guarded website reader (`createWebResearchSurface().fetchBatch`);
- the bounded file-text reader (`extractFileText`: PDF, Word, PowerPoint, OpenDocument,
  text);
- the headless AI dispatch with one error-fed repair (`cms/rewrite.ts` is the shape);
- the brand's own edit path, `updateBrand`, with its sanitizers, compare-and-swap and
  audit trail.

The risk is the usual one for model output reaching durable state (CLAUDE.md, "AI↔app
information exchange"): a model that invents a rule, cites a passage the source does not
have, or writes a field it should not touch (governance, the lock).

## Decision

**D1 — A proposal store, not a direct write.** Import creates rows in a new
`brand:rule-proposal` collection, one per proposed rule: field, value, the passage it
quotes, the source (address and page title, or file name), status, who imported it and
who decided it. Nothing on the brand changes until a person accepts a proposal.

**D2 — Closed world, from one map.** `IMPORT_FIELDS` in `features/brand/ruleImport.ts` is
the only list of fields an import may propose. The prompt's field list is generated from
it, the validator reads it, and the accept path reads it. It holds the voice (one line),
guidelines (appended as a paragraph), the formality level (1–5), on-brand and avoided
phrases, the tagline, the elevator pitch, the competitive frame, differentiators,
approved taglines, value propositions, product descriptors and banned phrases. Visual
rules, channel rules, tone registers and governance are not importable.

**D3 — Every rule quotes its source, and the quote must be there.** A proposal's quote
(8–400 characters) must appear in the source text after case, curly quotes, dashes and
runs of space are made uniform. A proposal without one is dropped and counted. This is
what stops an invented rule from reaching review dressed as the guide's own words.

**D4 — One repair, then a typed failure.** A reply that is not `{"proposals":[…]}` gets
one error-fed repair. A second bad reply is `502 brand_import_invalid`, never an empty
success. No AI configured is `503 host_capability_missing`. Proposals that parse but
fail D2 or D3, repeat a phrase the brand already has, or pass 40 per import are dropped
and returned as counts (`dropped: {invalid, unquoted, duplicate, overLimit}`), so the
person sees that something was left out.

**D5 — Accept is a brand edit.** Accepting claims the row (`pending → deciding`, CAS; a
second decision is a 409), merges the value into the brand's current facet (a list item
is appended unless present, a guideline is appended as a paragraph, a text or level is
replaced), and saves through `updateBrand` with `expectedUpdatedAt`. So the sanitizers,
the concurrency check and the audit trail apply exactly as for a hand edit. If the
sanitizers drop the value (a full list, an over-long text), the accept is a 409
`not_applied` and the row goes back to pending. Any failure puts the row back to pending.

**D6 — Same authority as editing the brand.** Import, accept and reject take
`loadBrandScoped(req, 'workspace:write')` and `requireGovernanceAuthority` (the brand's
lock level), as `PATCH /brands/:id` does. Import spends AI for the brand, so it is a
write. Listing proposals is a `workspace:read`.

**D7 — Data lifecycle.** The collection is declared in the data catalog (owner `brand`,
PII `createdBy`, `decidedBy`, `quote`, `value`; eraser; cascade from `brand:brand`).
`deleteBrand` deletes a brand's proposals. Subject erasure tombstones the importer and
decider and replaces a quote or value that names the person. Subject export returns the
proposals a person imported or decided (ids, field, status, times) and, mirroring the
eraser, the quote and value of any proposal that names them. A brand holds at most 200
pending proposals (a 409 asks for review first) and 400 rows in all; past that the
oldest decided rows are deleted.

**D8 — Sources.** A website is read with the guarded fetch (http/https only; no text is
a 422). A file is base64 in JSON, one of the document types above (no images: no OCR
spend for this), at most 10 MiB, checked as base64 before decoding; the one import path
takes a 15 MB JSON body (`scopedBodyParsers.ts`). The model sees at most 60,000
characters of source, fenced in `<source>` tags and labelled untrusted; a longer source
is cut and the reply says so (`truncated`).

## Alternatives weighed

- **Write accepted rules straight from the model, with an undo.** Rejected: model output
  would reach durable state without a gate, against the house rule.
- **Drive it through the main AI chat with an agent pack.** Possible later (the read-
  before-write tools exist for brand), but the job is a one-shot extraction with a
  review list, and a chat transcript is a poor review surface for 30 quoted rules.
- **Run it as a workflow chain.** No branching, no long wait and no reuse elsewhere;
  a host route keeps the review store and its authority in one feature.
- **Let the model fill visual rules (colours, fonts) too.** Deferred: colours and fonts
  read from a page are layout, not stated rules, and the quote check cannot verify them.

## Limits

- Visual rules, channel rules and tone registers are not imported.
- One page per website import; the import does not follow links.
- The quote check proves the passage exists, not that the rule is a fair reading of it.
  The dialog says so, and each rule shows its passage next to it.
- A scanned PDF with no text layer reads as no text (422).

## Implementation record

| Part | Where |
|---|---|
| Store, closed-world validation, AI call with one repair, accept and reject | `backend/typescript/src/features/brand/ruleImport.ts` |
| Routes: `POST brands/:id/import`, `GET brands/:id/proposals`, `POST brands/:id/proposals/:pid/accept\|reject` | `features/brand/routes.ts` |
| Delete cascade; erasure and export | `features/brand/brandService.ts`, `features/brand/erasure.ts` |
| 15 MB body on the import path | `middleware/scopedBodyParsers.ts` |
| Error code `brand_import_invalid` | `types.ts` |
| Import dialog, "Import rules" on each brand row | `frontend/react/src/features/brand/BrandImportDialog.tsx`, `BrandPage.tsx`, `brandClient.ts`, four locales |
| Tests | `backend/typescript/test/brand-route.test.ts` (BRD-02 describe), `frontend/react/src/features/brand/__tests__/brandCheckDialog.test.tsx` (cases 9–13), ISO-10 rows |

## Verification record (2026-12-22, MacBook-Pro-4)

- Backend: `test/brand-route.test.ts` 24 pass (4 BRD-02 cases); the related set (brand,
  data catalog, erasure and export, error codes, body parsers; 238 files) passed except
  `test-seam-export-ratchet`, red on `main` from #7251 and fixed separately in #7283.
  `subject-eraser-manifest`, `adr1169-data-catalog` and ISO-10 then pass (196 tests).
- Frontend: the brand feature's 9 files, 65 tests pass; lint and the i18n, token, colour,
  class, ARIA and breakpoint checks are clean.
- Sabotage, each red: backend 14 of 14 (a field outside the list, a quote not in the
  source, a phrase the brand has, a hand-written field list, no repair, an empty success
  after the repair, a second accept, a reject that applies, no lock check on import or on
  decide, no read check on the list, no delete cascade, an accept that skips
  `updateBrand`); frontend 9 of 9 ("accept all" without a stop, the saved brand not
  passed up or not shown, no size check, a rule decided elsewhere kept, no "no AI"
  message, reject sending accept, the file type dropped, the source line hidden).
  The first run left the `updateBrand` bypass green; the case now reads the saved brand
  and its audit row back.
- Review of #7288 (non-blocking): a decision's last write copied the row read before the
  decision, so an erasure landing mid-accept could be undone. Each final write is now
  built from a fresh read and compare-and-swapped from `deciding`. Not witnessed: the
  route test cannot pause a decision between its claim and its last write.
- Not run here: tsc, the frontend build, `npm run ci` (Pro-48).
