# ADR 1367 — Collection content on pages

Status: implemented (P1, P2, P3, P5 and D5; authors' `blocks` in P4 remain)
Date: 2026-12-23
Program: ADR 1361. Reverses ADR 0205 D4. Extends ADR 0386, ADR 0406, ADR 0407 and ADR 0408
RFC verdict: none, while collections stay off the protocol `/content/*` routes

## Context

Teams keep events, team members, case studies and locations as records and show them on pages. The content kernel already has types, references, delete rules, drafts and translation. On pages it is thin: a list shows a title and one line of text, there is no long text, and anything over 120 characters is cut without a word.

ADR 0205 D4 called structured collections a non-goal. They shipped anyway through ADR 0386. This makes the direction official and sets its limit.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Types, records, references, drafts | `BE/host/contentKernel/entitiesService.ts` | Extend. No second store |
| Field kinds | `BE/host/customFields/index.ts`: seven built in, plus `registerFieldKindValidator` | Extend |
| Section content as a field value | The `blocks` kind, registered by the CMS (`cmsService.ts:607`), stored in `EntityRecord.ext`. Not offered to authors | Offer it |
| Public read | `readPublicEntities`, `readPublicEntity`, `BE/features/entities/publicRead.ts` | Stays the one judge of what is public |
| List and detail sections | `entityList`, `entityDetail`, `cmsService.ts:1163` | Extend |
| A page for each record, its address and quality limits | ADR 0653 and its addition (PR #7293): `Page.recordBinding`, `{{record:field}}`, `href` | **Not here.** This ADR gives it better fields |

## Decision

### D1 — Never cut text silently

A value over its limit is a 400 `value_too_long` with the field, limit and length. This applies to every use of `validateFieldValues`, including products and contacts. Imports report it by row. It is also defect 5 in ADR 1361 D6 and may ship first.

Stored values are untouched. Text already cut cannot be recovered.

### D2 — Three new authoring choices

| Kind | Holds | Limit | Stored in |
|---|---|---|---|
| `string` | One line | 120 now, up to 500 when the type says so | `values` |
| `longText` | Paragraphs in the CMS text format | 20,000 characters | `values` |
| `blocks` | CMS sections, so images, quotes and components can sit inside an article | 20 sections, and the record size limit | `ext`, as today |

- `longText` is a new built-in kind. It can be translated. It cannot be sorted or filtered on.
- `blocks` is offered to authors of organisation types only when the CMS has registered it. Section types that load other collections are refused inside it, so records cannot nest without end.
- Validation is `buildSectionData`, as for a page. Its output goes through the same renderers, so there is no new HTML path.

`publicRead` serves `ext` values only for `blocks` fields on a type that is public and published, and only through the page projection that hides withheld languages.

### D3 — Lists people would choose

`entityList` gains optional fields; without them it renders exactly as before.

- `layout`: cards, rows or table.
- `imageField`, `metaFields` (at most 3), and `linkField` or the record's own page.
- `filters`: up to 3, joined by "and", each checked against the type. The single `filterKey` still works.
- `pageSize` and paging by `?<sectionId>_page=2`, as real links that work without script. Pages past the last are a 404 only for that list: it shows "Nothing more", and the page stays up.
- An empty list shows the author's text or hides the section.

`ResolvedContentItem` gains `image`, `meta` and `href`, filled only by the entities resolver from the public read. A link to a record's page appears only when ADR 0653 says that page is served.

### D4 — Changing a type shows what it breaks

Before a field is removed, renamed, made required or changed in kind, the screen and the API both return how many records and which pages use it. The API refuses without `confirm: <count>`. A changed count is a 409. Renaming keeps the machine key, so nothing breaks.

### D5 — Editing records

The record form uses ADR 1364 D2's field description and its rich text editor. In the canvas, a list item links to its record rather than editing it on the page: one record may appear on many pages, and the author should see that.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `entities` and the content kernel; section fields in `cms` |
| 2 | Toggle | Existing `entities`, off, `tenant`. Translation keeps `entities-localization` |
| 3 | Workflow surface | `ctx.features.entities` accepts the new kinds through the same validation. No new operation |
| 4 | Node pack | `feature.entities.nodes`: schema text and a version bump |
| 5 | Chat | Existing entity tools; type descriptions are generated from the stored type |
| 6 | Agent pack | None new. The CMS content editor may read public types |
| 7 | Public surface | Same routes and gate: published type, `publicRead`, live record. `neverPublic` types stay blocked |
| 8 | RBAC | Existing entity scopes. D4's counts show only pages the caller may read, plus a total |
| 9 | Replay | No change. Values are validated on write and read as stored |
| 10 | Frontend | Type editor, record form, list settings, four locales |

## Privacy and erasure

No new store and no new attribution field. The entity eraser redacts who wrote a record and leaves its values alone on purpose: only the organisation knows which fields describe a person, and it erases that person by deleting the record (`test/entities-subject-erasure.test.ts`). Long text and sections follow the same rule. Deleting a record deletes its `ext` with it.

## Alternatives weighed

- **A separate collections store in the CMS.** Rejected: a second content model, which ADR 0408 removed once already.
- **Free HTML fields.** Rejected: ADR 0009 and ADR 1046 keep stored markup out.
- **Turn each record into a page row.** Rejected by ADR 0653 for good reasons.
- **Lists that filter in the browser.** Rejected: they ship every record and hide content from readers without script.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 | A 121-character value is refused with its field named | `entities-feature.test.ts`. Slice again: red |
| P2 | D2 `longText`, per-field length | An article body is saved, translated and served | `entities-localization.test.ts`, `entities-public-read.test.ts`. Allow sorting by it: red |
| P3 | D3 | The same list renders in both renderers; page two works without script | `cms-entity-sections.test.ts`, `entities-prerender-d3.test.ts`. Resolve through the signed-in read: red |
| P4 | D2 `blocks` for authors, D5 | A record's sections render; a draft record's never do | `entities-public-projection.test.ts`. Serve all of `ext`: red |
| P5 | D4 | Removing a used field needs the right count | `entities-feature.test.ts`. Ignore the count: red |

P3's links wait for ADR 0653's phase C. Everything else in P3 does not.

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `value_too_long` in `validateFieldValues` (with ADR 1361's fixes) | `entities-feature.test.ts` |
| P2 | `longText` and `maxLength` in `host/customFields`, `excerpts` on the public read, the form and table | `entities-localization.test.ts` "a long text is saved", `entities-prerender-d3.test.ts` "a long text is paragraphs" |
| P3 | `entityListResolver`, `GET /host/openwop-app/public-entities/:tenantId/list`, `listPagesOf`, both renderers, the list settings | `entities-prerender-d3.test.ts` "lists people would choose", `cms-entity-sections.test.ts`, `publicSectionFailedRead.test.tsx` |
| P5 | `host/entityUsagePort.ts`, `pagesShowingType`, `updateEntityType({ confirmImpact })`, the warning in the type editor | `entities-feature.test.ts` "needs the count that was shown", `entitiesPageUx.test.tsx` "says what it breaks" |
| P4 (D5) | The page editor's rich text box in the record form, and a link from a page's list to its records | `entitiesPageUx.test.tsx` "uses the page editor's text box", "opens on the type a page linked to" |

> **CORRECTED while building (2026-12-23).**
> - **D5 has no inline link on each item.** The link stands in the section's settings, once, because a list shows many records and an item in the preview has no id. The record form keeps its own fields and borrows only the rich text box.
> - **D1 does not cover built-in types yet (2026-12-25).** Products, companies, deals, tickets, pages and tutorials store their own fields through the same check, and refusing there would have stopped saves that work today. They still cut a one-line value at 120 characters, as before. The custom fields a workspace adds to them do refuse one, which is new.
> - **D3, a record shows only a picture its writer can open (2026-12-25, review of #7597).** A live record of a public type makes its pictures public, so a member could have opened another organisation's picture to everyone by naming it. Every write of a record (create, save, import, and a run) now refuses a new picture its writer cannot open, for drafts and closed types too. A run nobody started opens no private project's picture, and only the organizations of whoever set it up; with nobody behind it, only the workspace's own. Pictures a record already held stay, and the first backfill opens those of records that are public today, as it did for pages. That changes nothing for visitors until `OPENWOP_ASSET_ACCESS` is `enforce`, because until then every picture address opens.
> - **`blocks` for authors waits.** Formatted text, a picture field and a link field now cover articles, people, talks and case studies. The case left is a picture in the middle of an article. That needs the public read to serve `ext` for the first time, which is a larger change to what anyone can read than the case is worth today.
> - **P5 has one refusal, not two.** "Not confirmed" and "the count moved" are the same 409, and it always carries today's count. The screen sends the save, shows the count it gets back, and sends it again with that count.
> - **P5 counts what readers lose.** A record counts when a value served today would stop being served, or when it lacks a value that becomes required. Changing a field back counts nothing.
> - **One answer, two renderers.** The app used to read records and build the list itself, and the server built it again. Both now draw from `entityListResolver`; the app asks for it at the new `list` address. It has the same public gate as the other anonymous reads.
> - **`pageSize` is the existing `limit`,** with `paged: true` to split the list. A later page is drawn fresh and never put in the shared cache, because a visitor writes the address.
> - **A page past the end** shows "Nothing more" with a link back. The page itself is a normal 200.
> - **A long text in a list** shows its first paragraph as plain words, up to 200 characters. The whole text shows on the record.
> - **Pictures needed permission.** ADR 1122 lets anyone read an image only while a public surface shows it, and records were not such a surface. They are now, while the record is live and its type is public.
> - **Filters compare in the field's own kind.** The older single filter compared text, so it never matched a number or a yes/no field. It does now.
> - **Details** can be text, number, yes/no, date or choice. References and images are left out: they hold an id, not words.
> - **The node pack did not change:** its text names no field kinds.
> - **Links to a record's own page** still wait for ADR 0653 phase C.

### Record: one record on its own (2026-12-25)

`entityDetail` takes `imageField` and up to three `metaFields`, with the list's rules. The app's page now asks the
server for the drawn record (`GET …/public-entities/:tenantId/record?section=`), as it does for a list, so the two
pages cannot differ.


## Open questions, with the default used

1. "Or" between filters? **No.** Two lists do it, and the query stays cheap.
2. Records on the protocol content routes? **No.** That needs an RFC.
