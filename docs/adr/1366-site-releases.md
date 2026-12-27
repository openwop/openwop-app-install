# ADR 1366 — Site releases

Status: implemented (P1–P4, P6, and P5 for the site styles; shared sections, SEO and menus wait for drafts of their own)
Date: 2026-12-23
Program: ADR 1361. Reverses ADR 0205 D3. Extends ADR 0066, ADR 0836, ADR 1280 and ADR 1356
RFC verdict: none

## Context

A launch is four pages, a menu change and a restyle. Today each goes live on its own. Nobody can preview, approve, schedule or undo them together, and a failure halfway leaves the site half launched.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Draft of a live page | ADR 1356: `openLiveDraft`, `cmsService.ts:3504` | A release item points at it |
| Writing live content | `writeLiveContent`, `cmsService.ts:3451`: blockers, size, compare-and-swap, history | Reuse for each page |
| Shared-section drafts | ADR 1321 P5 | Prerequisite for that item kind |
| Style drafts | ADR 1363 D4 | Reuse |
| Approval, inbox, quorum | `content-publish` in `BE/host/approvalService.ts` and `contentApproval.ts` | One new subject on the same kind |
| Timer | `BE/features/cms/publishSweep.ts` | Extend |
| Several edits as one hash, stale detection | `BE/features/campaign-ops/changeSetService.ts` | Copy the approach. A change set is a proposal for one client request; it does not switch a site |
| Client-facing review package | ADR-1307 (PR #7293) | Separate. It reviews a campaign and may list a release |
| Promotion between environments | `BE/features/environments/` | Not used. It leaves out the CMS, and a release stays inside one site |

**The hard part:** storage swaps one row at a time. There is no transaction across rows.

## Decision

### D1 — A release is a list of drafts with one state

```ts
interface SiteRelease {
  releaseId: string; tenantId: string; orgId: string; name: string; version: number;
  state: 'draft' | 'in_review' | 'approved' | 'scheduled' | 'switching' | 'live' | 'undone' | 'failed';
  items: { kind: 'page' | 'new-page' | 'unpublish' | 'shared-section' | 'site-style';
           targetId: string; draftId?: string; baseVersion: number; draftVersion?: number }[];  // at most 50
  contentHash?: string;      // set on submit, over every frozen item
  scheduledAt?: string; undoOf?: string;
}
```

New collection `cms:release`, plus `cms:releaseitem` for frozen content, one row per item. Bodies never sit in the release row: one page may be close to the row size limit.

Each kind registers with `host/releaseItems.ts` how to read its base, freeze, check, lock, apply and describe itself. So `cms` does not import `publishing` or `brand`, and SEO settings, which `publishing` owns, travel as an attachment of the page item.

An item sits in at most one open release. A page's own "Publish changes" is refused while it does, with a link to the release.

### D2 — One write switches the site

A **site state** row per organisation holds `contentSeq` (ADR 1370 D1) and, while a release is going live, `activeReleaseId`.

1. **Check.** Every item is read again: base version unchanged, blockers clear, size fits, addresses free. Any failure stops here, listing every item that failed. Nothing has changed.
2. **Lock.** Each target gets `releaseLock: releaseId`, compare-and-swap against its base version. If one fails, all locks are removed and the release returns to its earlier state. Every live write refuses a locked target with 409 `release_switching`.
3. **Switch.** One compare-and-swap on the site state row sets `activeReleaseId` and raises `contentSeq`. This is the moment of launch.
4. **Settle.** Each item is written into its normal row through its own owner, which also makes the history entry, then unlocked. When all are done, `activeReleaseId` is cleared.

Public reads load the site state row first. While `activeReleaseId` is set, an item of that release is served from its frozen row. So a visitor sees all of the old site or all of the new one, whichever server answers.

Settling is repeatable. The sweep finishes any release left in `switching`. Locks older than ten minutes with no switch are removed.

**If the site state row cannot be read,** pages are served from their normal rows and the error is logged. For the few seconds of a switch that can show old content. It never shows a draft.

### D3 — Undo is a release too

**Undo this release** builds a new release from the version each item replaced, with `undoOf` set, and runs D2. If an item was edited since, the person sees which, and chooses to leave that item out or replace it. Undoing a release that added a page unpublishes the page.

### D4 — Preview the whole site

A preview link shows the site with the release applied: menu, styles and links between its pages. It uses the existing sharing tokens with a new `cms_release` kind, draws through ADR 1362 D3, and is `noindex` and `no-store`. It expires and can be revoked. A frozen release previews its frozen items, so reviewers see what they approve.

**Compare** lists every item as added, changed or removed, and opens two pages side by side in ADR-1307's compare view.

### D5 — One approval for the whole release

Submitting freezes the items and computes `contentHash`. The existing `content-publish` approval gets `contentSubject: 'release'` and stores the hash. Approving requires the same hash. Any change to an item makes the review stale, as it does for a page now. Self-approval is refused as today, and quorum rules apply.

- With the approval gate on, only an approved release can switch.
- A rejection returns the release to `draft` with the reason. It never goes live.
- An agent or a run may build and submit a release. **No tool, node or agent can switch one.** Approval runs the switch.

### D6 — An approved release can be timed

Today scheduling is refused while the gate is on, because the content could change after approval. A release's content is frozen and hashed, so an approved one may be scheduled. At the set time the sweep runs D2 from step 1. A failed check cancels it, leaves the site unchanged and tells the people who submitted and approved it.

### D7 — Audit and events

- Audit rows for creating, changing, submitting, deciding, scheduling, switching, settling and undoing a release. In the same phase, the missing rows for ordinary page edits, page creation and deletion, shared sections and SEO are added. Rows carry ids and field names, never content.
- Two host events, `host.cms.release.submitted` and `host.cms.release.published`, with `orgId`. They are added to `BE/host/hostEventTypes.ts`, the operator catalogue and `ORG_CARRYING_EVENT_TYPES`.
- The existing page events already carry `orgId` (`recordCmsAction`, `cmsService.ts:3637`), so they join that list too and can start a client's workflow.
- Settling fires the normal page events once per page.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `cms`: `releaseService.ts`, `releaseSwitch.ts`. Core seam: `host/releaseItems.ts`, `host/siteState.ts` |
| 2 | Toggle | New `cms-site-releases`, off, `tenant`. Turned off mid-switch, settling still finishes |
| 3 | Workflow surface | `ctx.features.cms`: `createRelease`, `addToRelease`, `getRelease`, `submitRelease`. No publish |
| 4 | Node pack | The same four as nodes, in ADR 1369 |
| 5 | Chat | The same four as tools for the content editor. Reads fail empty without an acting user |
| 6 | Agent pack | Existing content editor |
| 7 | Public surface | Page routes unchanged. Preview by token, uniform 404 |
| 8 | RBAC | Build and submit: `workspace:write`. Switch, schedule, undo: the page-publish right, today `host:members:manage`, then `host:content:publish` |
| 9 | Replay | Create and add nodes use a run-derived id, so a replay finds the same release. A fork makes its own. Submit is not repeated |
| 10 | Frontend | Release list and detail in the CMS, "Add to release" in the editor, four locales |

## Privacy and erasure

`createdBy`, `updatedBy`, `submittedBy` and `publishedBy` are personal fields on both collections. The CMS eraser redacts them, and the export lists them. Frozen rows are deleted 90 days after a release is live or undone; page history remains.

## Alternatives weighed

- **A storage transaction across rows.** The simplest to reason about. Rejected: the storage port has none, it would need both adapters changed, and 50 pages of up to a megabyte make a very long transaction.
- **A permanent "current release" pointer that readers always follow.** One write to launch and to undo, for good. Rejected: every editor, tool and check reads the page row today, and each would need to know about releases. Here the pointer lives for seconds.
- **Publish items one after another and undo on failure.** Rejected: visitors see a half-launched site, and undo can fail too.
- **Full branches of a site.** Rejected: merging is hard for marketers, and nothing in the research shows this customer asking for it.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 and D7's missing page audit rows; `releaseItems` with pages only; API, no switch | An item cannot sit in two open releases; edits leave audit rows | `cms-route.test.ts`, `cms-phase-c.test.ts`. Drop the audit call: red |
| P2 | D2 for pages, `siteState`, sweep | A crash after each step ends either all old or all new; a direct edit during the switch is refused | `cms-optimistic-concurrency.test.ts`. Switch before locking: red. Skip the frozen read: red |
| P3 | D5, D6 | An edit after submit makes approval stale; a rejection leaves the site unchanged; a failed timed release changes nothing | `cms-approval-gate.test.ts`, `cms-gate-bypasses.test.ts`. Ignore the hash: red |
| P4 | D3, D4, screens | A person launches and undoes three pages without the API | `CmsPage.test.tsx`, one browser flow |
| P5 | Shared sections, styles, SEO and menu fields as items | A restyle and a page launch together | Site-brand and publishing tests. Apply styles outside the switch: red |
| P6 | D7 events, surface operations and tools | A client's workflow starts on a release | `cms-host-event-binding.test.ts`, `cms-agent-tools.test.ts`. Offer a publish tool: red |

P2 needs a run on real Postgres (`npm run ci:pg-live`), because the swap is the whole safety argument.

## Implementation record

| Phase | What landed | Tests |
|---|---|---|
| P1 | `releaseStore.ts`, `releaseService.ts`, `releaseRoutes.ts` behind `cms-site-releases`; audit rows for page, shared-section and SEO edits | `cms-approval-gate.test.ts` § ADR 1366, `adr1185-iso10-cross-tenant-routes.test.ts` |
| P2 | `releaseSwitch.ts`, `host/siteState.ts`, `pagesForVisitors`, the sweep | the crash case: the server is stopped after every storage write of a launch in turn, and visitors find the old site or the new one, never a mix |
| P3 | One approval over the frozen hash, timed launch, `failed` with a notification | the approval and timer cases |
| P4, screens | `ReleasesPage.tsx` (`/cms/releases`), `PageRelease.tsx` in the editor, release links on approval cards and tiles, a `cms.release-failed` notification | `cmsWorkspace.test.tsx` § ADR 1366, `contentReviewCard.test.tsx`, `gradeFixes.test.tsx`. No browser flow yet |
| P4, D4 | `cms/releasePreview.ts` (the `cms_release` share link), `publishing/releasePreviewRoutes.ts` (`GET …/shared/:token/site`), `ReleaseLinks.tsx`, `SharedReleaseView.tsx` with Compare | `cms-approval-gate.test.ts` "is seen before launch by anyone with its link", `sharedViewerUpgrade.test.tsx` § ADR 1366 D4. Sabotaged: the live menu, the old words, any page id, a live release, a kept link, another workspace's release, closed pictures, a cacheable answer. No browser flow yet |
| P6 | `host.cms.release.submitted` and `.published`; page and release events can start an organisation's workflow. Four surface operations, nodes and assistant tools that prepare a release and send it for review | `cms-host-event-binding.test.ts`, `cms-nodes.test.ts`, `cms-agent-tools.test.ts` |

### Corrections made while building

1. **D1, `host/releaseItems.ts` is not built.** Only pages can be items, so a registry would have one entry. P5's second kind did not need it either: the look is one field of the release, not a list.
2. **D2, the site row keeps the release's id.** The row holds `switchedReleaseId`, which is never cleared, and `settling`. Clearing it had a gap: a reader who listed the pages before the last one settled, and read the site row after the clear, would have shown old content for that page.
3. **D2, a launch that stalls is fenced.** The plan removed old locks after ten minutes. A slow launch could then have switched after its locks were gone. Giving up now raises `switchFence` on the site row, and a switch is refused unless the fence is the one it read at its start. A stalled launch is picked up after two minutes.
4. **D2, readers do not load the site row on every request.** The lock is on the page row, so only a locked page costs the extra read.
5. **D5, a draft changed after approval does not block the launch of what was approved.** The frozen content goes live. The draft keeps the later edit, and the release shows it.
6. **D3, an undo goes through review when the gate is on.** It changes live content like any other release.
7. **P5 is built for the site styles (2026-12-24).**
   - **One look per release.** It is kept on the release's own row, and the reviewer's hash covers it. A release may hold a look and no pages.
   - **The same switch.** Before the switch the look is copied to the site's brand row (`host/siteBrand.ts`, `release.going`). Visitors get it from the write that names the release on the site's row, the one that also turns the pages. Storing it for good comes after, and can be repeated: a new brand gets an id made from the release, so a crash cannot make two.
   - **Held.** While an open release has the look, it cannot be published or undone alone (409 `in_release`). The draft can still be edited; a release already sent then says `stale_review`.
   - **The brand's lock is asked of the person** who adds, sends, launches or undoes it. A workflow passes only for an unlocked brand. If the brand's lock or colours change after sending, the launch stops.
   - **Every server at once.** The compiled look was cached a minute per server, by time alone. It is now also keyed by the site's content number (ADR 1370), so all servers change together.
   - **Not items yet:** shared sections (no draft until ADR 1321 P5), page SEO and menu fields. These are edited live, with nothing for a release to hold. They can join when they have drafts.
8. **P6, a run is not a person.** The member who caused a run may not approve what it sent, and the run itself is not named as the submitter.
9. **D3, an undo that is not live yet can be deleted.** Without that, a rejected or unwanted undo held its pages for good. Deleting it closes its open approval.
10. **D4, Compare is in the link's own viewer,** not ADR-1307's compare view, which is on an open branch and compares campaign assets. The viewer lists each page as changed, new or taken down, and puts a changed page beside the page as it is now.
11. **D4, a link stops showing pages once the release goes live or is undone.** The site itself shows them then. Deleting a release removes its links.
12. **D5, shared sections and SEO of a waiting release are held (2026-12-24, review of #7556).** They are read when a page is served and move no page version, and a page in a release keeps the status `draft`. So someone who could edit but not publish could change them after the approval, and the launch showed words nobody approved. From being sent for review until it is live, a release now makes its pages gated like a page in review, and live-tier when no approval is needed. The check also reads the frozen content, because a draft edited after the approval may no longer name the shared section that will launch. They are still not release items (P5): a release cannot carry a change to one.
13. **D5, stopping an approved or timed launch needs the right to publish.** Taking back a release still in review does not.
14. **D2, a page taken down while a launch starts stops the launch.** Taking it down moves no version, so the lock now reads the page's state as well.
15. **D4, the link opens the pictures of the release's pages,** and only while it works. The pictures of a page that is not live yet are private, so the preview would have had holes.
16. **D1, a translator neither builds nor sends a release (2026-12-25, review of #7597).** ADR 0205 D1 keeps a translator to locale overlays, and the run surface refused it, but the HTTP routes did not. Every release write now asks `denyIfTranslator`, as the page routes do. So does keeping a draft over a newer live page.
17. **D2, a timed launch survives a server that stops right after taking the timer.** The claim was for the whole life of the timer, so the release stayed `scheduled` past its time with no notice. A claim now covers ten minutes, and the state swap still lets only one launch start. The sweep also reads the timer again, because a second server's older list could have stopped a launch that had just begun.
18. **D5, a launch checks that the frozen content is what was prepared,** and so what was approved, before anything switches.
19. **Known: turning `cms-site-releases` off** does not stop a launch that was already timed, and its pages stay held, because the routes that would free them are off too. Take a timed release back first, or turn the feature on again to do it.
20. **An organisation with a launched release could never be deleted (2026-12-25).** A launched release has no delete, and the delete guard counted it. A published site look (ADR 1363) had the same effect. So did a release's reviews and preview links. Releases with both, components (ADR 1365), the look and the design setting now go with the organisation, by the hooks they already had. Reviews and links share their collections, so the hook says which rows are its own and the guard skips them in the read that counts; subtracting a second count could cancel out a page and lose it. Its pages still stop the delete.

**Run once on real Postgres 15 (2026-12-24), by hand, not in a lane.** The crash case ran against a scratch database, driven through the services because the sign-in test seam refuses a Postgres store: the server was stopped at each storage write of a launch in turn, and visitors found all old or all new each time. Of three launches of one release at once, one won and two were refused. The concurrent half is now a case in `adr1180-kv-version-cas-postgres-live.test.ts` (`npm run ci:pg-live`): three launches at once while a visitor reads. The stop-at-every-write half stays an in-memory case in `cms-approval-gate.test.ts`.

## Open questions, with the default used

1. Collection records in a release? **Later.** Records have a live or draft state and no draft beside a live row.
2. Redirects? **Added when ADR 1315's rules are served.**
3. Two releases at once? **They can be prepared together. Only one can switch at a time,** and the site state row enforces it.
