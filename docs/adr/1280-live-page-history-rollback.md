# ADR 1280 — Live page history and a rollback that stays live (Campaign Studio PAG-07)

Status: implemented

Date: 2026-12-21

## Context

Campaign Studio PAG-07 asks for "a snapshot of every live edit" and a "one-step rollback
that stays live". Mapped on `origin/main` (2026-12-21):

- **No path that changes a live page in place kept a snapshot.** On a `published` page,
  `updatePage` bumps `version`, re-runs the publish blockers, writes, and re-fires the
  `published` lifecycle. It never called `snapshotPage` and never moved
  `publishedVersion`. So the History panel missed every live edit, and
  `publishedVersion` named content readers no longer saw. Only `transitionPage`
  (publish, approve) took a snapshot.
- **Every way back took the page offline.** `restoreVersion` always lands the page in
  `draft`, and ADR 0836 D8 records the `unpublished` lifecycle for it. The only lane that
  restores and republishes is the internal experiment-promote lane
  (`republishing: true`).
- **Under the approval gate, a live page cannot be edited in place**
  (`refusePublishedEditUnderGate`, 409), and a direct publish is refused the same way
  ("publish this page from the Approvals inbox"). GOV-02 extends that gate to every
  client whose autonomy policy needs approval (`clientPolicyGatesPublish`).

## Decision

### D1 — every live edit is kept, and is the published version

When `updatePage` writes a `published` page, it sets
`next.publishedVersion = next.version`. After the commit point it calls
`snapshotPage(next, actor, 'publish')`. As in `transitionPage`, a snapshot failure after
the write is logged, never thrown: the write is committed, and history is derived state.

- It reuses the existing dedupe (a version already captured is skipped), the 50-version
  cap and the metadata index. There is no new store and no new row shape.
- Draft edits are unchanged. They are not served, so they are not kept.
- Every lane that writes a live page through `updatePage` gets this: the page PATCH,
  confirm-source, the protocol section upsert, and the campaign-ops page adapter.

### D2 — `POST …/pages/:pageId/rollback/:versionId` keeps the page live

`rollbackLiveVersion` puts a stored version's title and sections back on a **live** page
in one compare-and-set:

- **Checks.**
  - The page must be `published`. Otherwise the reply is 409 `not_live`, and its message
    names restore as the alternative.
  - The version must belong to this page, tenant and org, and must not be an internal
    promotion baseline. Otherwise the reply is 404.
  - An optional `expectedVersion` pin, in the same shape as restore and PATCH, gives a
    409 on a mismatch.
  - The publish blockers and the resolved-size cap run before the write. A version that
    can no longer be served is refused, for example one whose shared section has since
    grown too large, and the live page is untouched.
- **The write.**
  - The page stays `published`.
  - `version` goes up by one and `publishedVersion` follows it, so history only grows.
    The rollback itself gets a snapshot, so you can roll forward again.
- **Schedules and reviews.**
  - A pending scheduled publish is dropped, because it was set against other content.
  - A pending unpublish (the end of an embargo) still applies to the live page, and stays.
  - A pending review of the pre-rollback content is closed with a note, as restore does.
- **Events.**
  - The rollback is recorded as the existing `restore` action with
    `{ restoredVersion, live: true }`. This reuses `host.cms.page.restored` rather than
    adding a new `host.cms.page.*` type, which would be an operator-catalog change under
    ADR 0617 D4.
  - The `published` lifecycle is fired again, as for a live edit, so the docs knowledge
    base and other derived stores follow.

**Who may roll back, and when.** It needs `host:members:manage` (admin), as publish and
restore do. It is refused with 409 `{gate: 'cms-approval-gate'}` whenever the approval
gate is on, including for a client whose policy needs approval. The reason: a rollback
puts content in front of readers without a review, exactly as a direct publish does. The
gated path is unchanged: restore into the draft, then submit.

### D3 — the History panel

- On a live page, the row readers see is marked **Live**. It is marked only when the
  page's `publishedVersion` equals its `version`. A page edited live before D1 can carry
  a stale `publishedVersion`, and marking an older row Live would be false.
- Every other row gets **Roll back**, beside Restore, for admins on live pages only. The
  confirmation is not the danger tier: nothing goes offline and nothing is lost.
- A gate refusal gets its own translated message, which names restore-and-submit. A stale
  page gets the existing "reload" message.
- The strings are in all four locales.

## Alternatives weighed

- **Make restore keep live pages live.** Rejected. ADR 0836 D8 made "restore lands in
  draft" the deliberate, tested behaviour (the safe way to stage an old version for
  review), and the experiment-promote lane depends on it.
- **Allow rollback under the gate, because the content was already approved.**
  Rejected. The version may never have been approved: it could be a live edit made while
  the gate was off. The gate's promise is that nothing reaches readers now without a
  review.
- **Keep live edits in a separate history.** Rejected. One history, one cap, one index:
  a heat map (BEH-09) or a compare must find the version readers saw in the same list.
- **A new `host.cms.page.rolled-back` event.** Deferred. It would be an operator-catalog
  change, and `restored` with `live: true` carries the same meaning.

## Trade-offs and limits

- **Shared sections.** A version stores section references, not the shared section's
  content. Rolling back restores which sections the page uses. A shared section that was
  edited since then renders as it is now, as it already does for publish and restore. A
  shared section edit also takes no per-page snapshot.
- **History churn.** Each live save is a version. The 50-version cap still applies, so a
  page edited live many times keeps its most recent 50 (promotion baselines excepted).
- **Pages edited live before this change** keep a stale `publishedVersion` until their
  next live save or publish. Until then the panel shows no Live mark rather than a wrong
  one.
- **The campaign-ops page adapter** writes live pages with no gate check. That predates
  this change and is out of its scope (left for a GOV-02 follow-up). Its writes now at
  least leave a version behind.

## Implementation record

| Decision | Where | Witness |
|---|---|---|
| D1 | `features/cms/cmsService.ts` `updatePage` | `cms-route.test.ts` "a live edit is kept…" goes red when the snapshot or `publishedVersion` is dropped |
| D2 | `cmsService.ts` `rollbackLiveVersion`, `routes.ts` rollback route | `cms-route.test.ts` rollback cases and the `cms-approval-gate.test.ts` gated case. 11 backend breaks, all red |
| D3 | `frontend/react/src/features/cms/CmsPage.tsx`, `cmsClient.ts`, four locales | `CmsPage.test.tsx` "roll a live page back (PAG-07)". 10 frontend breaks, all red |

Wider runs:

- **Backend:** 122 CMS-related files (1133 tests) pass.
- **Frontend:** 135 files that use the CMS client (1189 tests) pass.
- **With BEH-09 (heat maps by page version) merged in:** its heat-version cases pass too, and visits made
  after a live edit keep their version.

## Open questions

None for the user. The approval-gate rule follows the existing direct-publish rule (user
decision on GOV-02, 2026-12-19: "when the client's policy says so").
