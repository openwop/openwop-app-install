# ADR 1356 — draft changes beside the live page

Status: implemented

> **Renumbered 2026-12-23: this decision was first numbered 1350.** The navigation-rail decision (#7346, #7374) was given 1350 too; both were reserved within five seconds of each other on 2026-12-22. This one moved because one PR cites it (#7349) and two cite the other.

Campaign Studio requirement **PAG-07** ("draft changes beside the live page").
Builds on ADR 1280 (PAG-07: every live edit kept, one-step rollback that stays
live), ADR 0066 / 0593 / 0859 (the content-publish approval), and GOV-02 (a
client's autonomy policy can turn the approval gate on).

## Context

A published page could only be changed in place. With the approval gate off,
every save went to visitors at once (ADR 1280 keeps each as a version, but there
was no way to work on a change before showing it). With the gate on, a live page
could not be edited at all: the refusal said "unpublish this page before editing
it", which takes the page off the site for the whole review.

## Decision

- **D1 — a draft is a page.** "Edit as draft" (`POST …/pages/:pageId/draft`,
  `workspace:write`) copies a live page's title and sections into an ordinary
  draft page with `draftOf` naming the live page. Every editor, the section AI
  bar, comments and preview links therefore work on it unchanged, and visitors
  keep seeing the live page. Slug, SEO, navigation and tags stay on the live page
  and are edited there.
- **D2 — one draft per live page.** Its id is fixed (`<pageId>~draft`) and the
  write is create-only, so a second click, or a second person, opens the same
  draft. A draft has no draft of its own, and only a live page has one.
- **D3 — publish INTO the live page.** "Publish changes"
  (`POST …/pages/:draftId/publish-draft`, `host:members:manage`, like a direct
  publish) writes the draft's title and sections into the live page through the
  same write ADR 1280's rollback uses (`writeLiveContent`). The publish blockers
  and the size cap run before it, the page stays live, the content becomes a new
  version kept in history, a pending review of the old content is closed, and the
  lifecycle re-fires. The draft is then removed. The call is pinned to the draft
  version the publisher read (`expectedVersion`).
- **D4 — under the approval gate, through review.** Publish-draft answers 409 with
  `gate: 'cms-approval-gate'`. The draft is submitted with the ordinary submit
  route, and **approving it publishes its changes into the live page**: the
  approval handler calls the D3 write instead of `transitionPage('approve')`,
  pinned to the version the reviewer read, after the same checks (stale pin,
  blockers, size, separation of duties). Reject sends the draft back to draft.
  The header approve answers with the live page, since the draft is gone.
  The live-edit refusal now says to edit as a draft.
- **D5 — a draft never goes live at its own address.** `transitionPage` refuses to
  publish a page with `draftOf` (`reason: 'draft_of_live'`), and scheduling one is
  refused. Deleting a live page deletes its draft. Publishing a draft whose live
  page has left the site is refused (`reason: 'live_page_gone'`).

## Alternatives weighed

- **Pending content stored on the live page row.** One row, but every editor and
  AI tool writes `sections` directly, so each would need a "write to the pending
  copy" mode, and every write to the pending copy would bump the live page's
  version, which is what approvals pin. Rejected.
- **Turning off live edits when a draft exists.** Considered for the gate-off
  case. Not done: ADR 1280 made direct live edits a kept, rollback-able action,
  and some workspaces want them. A draft is the way to stage a change, not a
  replacement for the quick fix.

## Limits

- A draft copies title and sections only. A change to the slug, SEO, navigation or
  tags is still made on the live page directly.
- Locale publish state and promotion receipts are not copied, and a section
  experiment running on the live page is not carried into the draft.
- There is no merge. *Corrected 2026-12-23 (ADR 1361 D3, D6):* this said that
  publishing a draft overwrites edits made to the live page since it was opened. It
  no longer does so silently. The draft stores what the live page said when it was
  opened (`draftBase`: the version and a digest of title and sections). If that
  content changed, publish, submit and approve answer 409 `live_moved`. The author
  either discards the draft or keeps it (`POST …/pages/:draftId/keep-draft`,
  `workspace:write`, naming the live version they were shown), which gives the draft
  a new version, so a review of the older one cannot approve it. A reviewer cannot
  choose for the author: they reject, and the draft goes back. Drafts opened before
  this change carry no base and publish as before.
- The protocol lane (`contentProtocolRoutes.ts`) keeps its "unpublish first"
  refusal; it has no draft route.

## Verification

| What | Where | Witness (break → red) |
|---|---|---|
| D1–D3 open, one draft, live untouched, editor refused, pin, publish-in, draft removed, kept version | `test/cms-approval-gate.test.ts` "ADR 1356" case 1 | publish-draft editor allowed, no draft pin, draft not removed, second draft allowed, live content written from live |
| D5 never at own slug, no schedule, not-live, is-draft, live gone, delete cascade | case 2 | draft publishable at own slug, draft schedulable, draft of non-live, no live-gone check, no delete cascade |
| D4 gated publish refused, approve publishes into live, stale approve refused | case 3 | publish-draft not gated, approve publishes draft at own slug, approve answers 404 |
| Cross-tenant: both routes refuse another tenant's page | `test/adr1185-iso10-cross-tenant-routes.test.ts` | (ISO-10 harness) |
| Editor: Edit as draft, the notice, no plain Publish, pinned publish, gate message | `frontend/react/src/features/cms/__tests__/CmsPage.test.tsx` | no edit-as-draft, no draft notice, plain publish shown, unpinned publish, gate message lost |

18 breaks, all red; each restored and re-checked.
