# ADR 1321 — A working copy beside the live page, and history for shared blocks

Status: Accepted (2026-12-22, user direction: build all planned work)

> **Correction, 2026-12-23 (ADR 1361 D3, accepted by the owner).** ADR 1356 has since shipped the draft
> of a live page as its own page row, and that row stays. D1 to D3 of this ADR (the `working` version
> row) are dropped. What remains to build, on ADR 1356's row: autosave, the header and the compare view
> (P1 to P4), and P5 (shared-block history and staging) unchanged. The base version and the 409
> `live_moved` shipped with ADR 1356's own correction.

Requirements: PAG-01 (R1, autosave and undo on live pages, browser test), PAG-05 (R2, shared
blocks), PAG-07 (R1, draft changes beside the live page). Rollback and snapshots of live edits
are done (ADR 1280). A public address for a workspace with no domain is
ADR 1315.

## Context

A page row holds one body. Once it is published, Save changes the site at once, so the editor
does not autosave it (`frontend/react/src/features/cms/CmsPage.tsx`, "Autosave, drafts only").
With the approval gate on, a live page cannot be edited at all until it is unpublished
(`refuseLiveEdit`). Restoring an old version takes a live page off the site. A shared block
goes live on every page the moment it is saved, and keeps no history.

### Boundaries audit (all paths under `backend/typescript/src`)

| Need | Existing owner, reused | Verdict |
|---|---|---|
| Page body and versions | `features/cms/cmsService.ts:468` `Page`, `:2911` `PageVersion`, `:2976` store `cms:pageversion` | Extend the version row. No new store |
| Replace a live page's content in one write | `cmsService.ts:3343` `rollbackLiveVersion` | Extract its body, call it from both |
| Snapshot of what readers got | `cmsService.ts:3052` `snapshotPage` | As is |
| Edit authority on a live page | `features/cms/contentApproval.ts:76` `refuseLiveEdit`, `:183` `isApprovalGateOn` | As is |
| Review of a page | `contentApproval.ts:473` `queueContentApproval`, `decideContentPublish`; `host/approvalService.ts:1567` `createContentApproval` | Same kind, same inbox, one new subject field |
| Shared blocks | `cmsService.ts:3786` `SharedSection`, `:3862` `updateSharedSection`, `:3982` `listPagesUsingSharedSection` | Extend |
| Rendering a block edit before it is stored | `cmsService.ts:4054` `resolveSharedRefs(page, pending)` | As is |
| Publish blockers | `cmsService.ts:3571` `assertNoPublishBlockers`, `:3553` `assertResolvedPageFits` | As is |
| Agent edits | `features/cms/agentTools.ts` `openwop:cms.get-draft-page`, `openwop:cms.update-section-draft`, `openwop:cms.submit-page` | Same tools, wider reach |

## Decision

### D1 — The working copy is one `cms:pageversion` row

`PageVersion.origin` gains `'working'`. A live page has at most one such row, with a
deterministic `versionId` derived from tenant, org and page id (hashed, as `reviewApprovalId`
does), so two first saves converge on one row.

```ts
origin?: 'publish' | 'submit' | 'seed' | 'working';
/** Working copy only. */
working?: {
  revision: number;        // bumped on every save; the save's compare-and-swap pin
  baseVersion: number;     // the live Page.version it was started from
  fields?: Pick<Page, 'tags' | 'kind' | 'category' | 'authorId' | 'siteNav' | 'docsNav'>;
  reviewCycle?: number;
};
```

`snapshot` holds title, slug and sections as today. `publishedBy` and `publishedAt` read as
"last saved by" and "last saved at", which the row's own comment already allows.

Every reader of the store must exclude the row: `snapshotPage`'s newest-row lookup, `listVersions`,
`capPageVersions`, the heat-section labels, and `assertVariantSnapshotReviewed`
(`features/cms/pageExperimentsService.ts`), which **refuses** it as an experiment arm. That
function returns early for any origin except `submit`, so without an explicit arm it would
let unreviewed content reach visitors.

A page that has never been live keeps today's model: its row is the draft.

### D2 — Saving and publishing it

- `saveWorkingCopy(tenant, org, page, patch, actor, { expectedRevision })` validates with
  `validateSections` and stamps source digests exactly as `updatePage` does, then swaps the row.
- `publishWorkingCopy(…, { expectedRevision })` applies it to the live row through one helper,
  `replaceLiveContent`, extracted from `rollbackLiveVersion`. Blockers and resolved size are
  checked before the write; the page never leaves the site; a slug change writes the redirect as
  `updatePage` does. The working row is deleted after the page write commits.
- If the live page moved since `baseVersion` (a rollback or another live edit), publishing is a
  409 `{ reason: 'live_moved' }`. The editor shows the comparison (`sectionDiff.ts`) and the
  person either keeps their copy, which sets the new base, or discards it.
- Restoring a version of a **live** page fills the working copy instead of unpublishing the page.
  The experiment promote lane (`opts.republishing`) is unchanged.
- Unpublish, archive and delete: an unpublished page takes its working copy as its draft content;
  delete removes it with the other versions.

### D3 — Review of a working copy

With the gate on, the page stays `published` while its working copy is reviewed.
`PendingApproval` gains `contentSubject?: 'page' | 'working-copy' | 'shared-section'` (absent =
`page`) and `workingRevision?`. `decideContentPublish` branches on it after its org, authority and
self-approval checks:

- approve requires the row's revision and base to match what was submitted (else 409
  `stale_review`, row left pending), then calls `publishWorkingCopy`;
- reject leaves the working copy for the author to fix;
- a page that is no longer live closes the review with a reason, as today.

There is still one open review per page. Autosave **continues** during review and makes the review
stale; the editor says so before the first such edit, and Submit re-pins it (existing behaviour).

### D4 — Shared blocks: the same history and the same staging

A shared block's versions live in `cms:pageversion` too, with `subject: 'shared-section'` and the
owner id in `pageId`. Page reads filter on `subject`, so a block's row can never appear in a
page's history even if ids matched. The 50-row cap applies per block.

- A block edit saves to a `working` row. Nothing changes on any page.
- `GET …/shared-sections/:id/impact` returns the pages using it, each with its status and the
  section before and after, resolved with `resolveSharedRefs(page, pending)`.
- Publishing a block writes through `updateSharedSection`, which becomes a compare-and-swap on
  `version` (it is a plain `put` today), and records a snapshot. Rolling back is publishing an
  older snapshot.
- With the gate on, publishing a block queues a `content-publish` review with subject
  `shared-section`. Pages `in_review` that use the block still refuse the change, with their
  names, because their pin cannot see it.

### D5 — The editor

- Autosave also runs on a live page, into the working copy. The header reads "Version 4 draft.
  Version 3 is live", with **Publish changes** or **Send for review**, **Compare** and **Discard**.
- Undo stays in memory within a session. After a reload the person can step back through saved
  versions; a persistent keystroke history is not built (see Alternatives).
- The block editor shows every affected page before and after, using the page's own preview.

## Data model and migration

Additive optional fields on two stored JSON rows; update their stored-row schemas and the data
catalog entry of `cms:pageversion` (owner id may name a shared section). No migration. A
**rolling deploy** matters: an old instance would list a working row as history, so P1 ships the
filters and the refusal before P2 writes the first row.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `features/cms` only |
| 2 | Toggle | None new. CMS is always on; the gate is `cms-approval-gate` or the client policy |
| 3 | Workflow surface | `ctx.features.cms` `getDraftPage`, `updateSectionDraft`, `submitPage` read and write the working copy on a live page |
| 4 | Node pack | `feature.cms.nodes`: no new node; description text changes, so a version bump |
| 5 | Chat | The three existing tools. No envelope (ADR 1007) |
| 6 | Agent pack | `vendor.openwop-app.cms.agents`: prompt says live pages are edited through a working copy |
| 7 | Public surface | None. A working copy is never served publicly |
| 8 | RBAC | Save: `workspace:write` plus translator narrowing. Publish: `host:members:manage`, as a live edit today |
| 9 | Replay | A replayed write node that already saved is classified as today (`cms-node-replay-classification.test.ts`); the revision pin makes a second apply a conflict |
| 10 | Frontend | `CmsPage.tsx`, `cmsClient.ts`, four locales |

**RFC verdict:** none. Routes are under `/host/openwop-app/cms/…`. The `/content/*` façade (RFC
0206) keeps reading and writing the page row and does not expose the working copy.

## Authorization, privacy, erasure

- Every route loads the page through the org-scoped read first; a foreign id is the uniform 404.
- `eraseCmsSubject` already rewrites `publishedBy` on every version row with a plain `put`. A
  working row is written concurrently, so that loop must re-read and swap for it, or an erasure
  could undo an edit. `exportCmsSubject` reports the row as "draft saved", without content.
- A share link of a live page keeps showing the live content. A preview of the working copy uses
  the existing `cms_page` share type with an explicit `working` option.

## Alternatives

- **A second page row for the draft.** Rejected: slugs, references, experiments and comments key on
  the page id, and the two rows would drift.
- **A `draft` field on the page row.** Rejected: a body may be 975 kB, so two would double the row,
  and every autosave would contend with live writes.
- **Persistent undo.** Rejected for now: autosave plus versions covers loss; a stored edit log is
  large and holds text the author removed.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | Types, schemas, filters in every reader, experiment refusal, `replaceLiveContent` extraction. `cmsService.ts`, `pageExperimentsService.ts`, `heatSectionLabels.ts` | No behaviour change; a hand-placed working row is invisible and refused as an arm | `cms-experiment-snapshot-gate.test.ts`, `cms-route.test.ts`. Remove the refusal arm: red |
| P2 | Save, publish, discard, restore into the copy; routes `GET/PUT/DELETE …/pages/:id/working`, `POST …/working/publish`; erasure | Saving does not change the public read; publishing does, with no gap; a moved base is 409 | `cms-optimistic-concurrency.test.ts`, `cms-erasure.test.ts`, `publishing-route.test.ts`. Make save write the page row: red |
| P3 | Review of a working copy; agent tools and node text | Gate on: edit, submit, approve, live, without unpublishing; an edit after submit is refused as stale | `cms-approval-gate.test.ts`, `cms-gate-bypasses.test.ts`, `cms-agent-tools.test.ts`. Drop the revision check: red |
| P4 | Editor: autosave, header, compare, discard. One browser test: edit, autosave, preview, publish by keyboard | The live page is unchanged until Publish | `CmsPage.test.tsx`; add the flow to `e2e/ce12-smokes.spec.ts`. Point autosave at PATCH: red |
| P5 | Shared blocks: history, staging, CAS, impact route, review subject, block editor | Before and after shown for each page; rollback works; two editors conflict instead of overwriting | `cms-gate-bypasses.test.ts`, `cms-bound-snapshot-delivery.test.ts`, `CmsPage.test.tsx`. Replace the swap with `put`: red |

P1 → P2 → P3 → P4; P5 after P3.

## Dependencies and overlaps

- ADR 1317 writes the working copy: after P2.
- ADR-1292 (PAG-03, in flight) edits `CmsPage.tsx` and adds `draftSection.ts`: P4 rebases on it.
- The experiments area reads `cms:pageversion`; it must treat `working` as not selectable.

## Open questions (defaults chosen)

1. May a working copy be scheduled? **Not in this ADR.** Scheduling stays for pages not yet live.
2. How long is an untouched working copy kept? **Until published or discarded**; the list marks it.
