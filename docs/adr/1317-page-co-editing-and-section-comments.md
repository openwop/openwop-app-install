# ADR 1317 — Editing a page together, and comments pinned to a section

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: PAG-16 (R2).

## Context

Two people editing one page today meet as a conflict message on save. Comments on pages exist, and
the server already accepts a pin on a section, but the page editor shows no comments and the shared
panel cannot make or show a pin.

### Boundaries audit

| Need | Existing owner, reused | Verdict |
|---|---|---|
| Live document transport, rooms, seeding, snapshots, leases | `backend/typescript/src/host/collab/collabRoom.ts`, `collabServer.ts` | Extend |
| A resource that is not a canvas | `host/collab/workflowCollabResource.ts` (ADR 0481) `registerCollabResourceDriver` | The pattern copied by registration, not by code |
| Browser binding, presence | frontend `canvas/collabDocBinding.ts`, `canvas/CollabPresence.tsx`, `builder/collab/workflowCollabSession.ts` | Reuse; extract the session's shared half |
| Saving a page | `features/cms/cmsService.ts` `updatePage`, and the working copy (ADR 1321) | The only writers |
| Comments, mentions, resolve | `features/comments/commentsService.ts:69` `CommentAnchor`, `:256` `cms_page` target, frontend `CommentsPanel.tsx` | Extend the panel |

## Decision

### D1 — A page is the third collab resource

`RoomMeta.resource` gains `'cms-page'`, the socket path pattern gains `page-collab`, and the room id is
`pg:<pageId>` so it can never equal a canvas or workflow room. `features/cms/pageCollab.ts` registers
the driver and the two routes, `POST …/page-collab/:orgId/:pageId/ticket` and `…/claim-seed`.

The socket server learns about pages through an **authorizer registry** (`resource → authorize`),
which the workflow branch also moves onto, so core does not import `features/cms`.

### D2 — Who may join

Joining is writing, so a ticket needs what a page save needs: `workspace:write` in the page's org, and
write in the client that org belongs to. Refusals are the uniform 404. A translator with a locale
grant cannot join, because a room cannot enforce field-level limits; while a room is live they see the
page read-only with the reason. The cookie lane makes the same check at the socket.

`realtime-collab` (default off) is the switch. No new toggle: pages have no toggle of their own, and
with it off nothing changes.

### D3 — The room writes through the page's own save

Each browser keeps a `content` value in the document, the page's editable content as the solo editor
would send it. The driver reads it, validates it with the normal save, and writes:

- the draft row, for a page never published;
- the **working copy**, for a live page. A room never writes live content.

A save that fails validation is skipped and reported to the room; the last good save stays. Editing
is merged per field: two people in different fields or sections both keep their work, and in the same
field the last one wins. Order of sections merges as a list.

Rooms today write their resource at most every five minutes and at close. `CollabResourceDriver` gains
an optional `deriveFloorMs`; pages use 10 seconds.

### D4 — One writer while a room is live

While `hasLiveRoomGlobal(pg:…)` is true, page saves from elsewhere (the save route, an agent's
section edit, restore) get 409 `page_room_live` with a message naming the reason. Three acts end the
race instead of being refused:

- **Submit, publish, schedule.** The browser writes a fresh `saveMark` into the document and waits
  until the stored row carries it, then calls the normal route with that version. No mark within
  20 seconds is a clear failure, never a publish of older content.
- **Rollback and unpublish** act on the live page and are allowed.
- **Delete** closes the room, and its snapshot and seed claim are removed (the workflow lane's rule).

An agent edit during a room is refused rather than merged. The agent is told who is editing.

### D5 — Presence

The editor shows who is here and which section each person is in ("Sam is editing the form"), by
display name from the org member list. Presence is not stored.

### D6 — Comments in the editor

- `CommentsPanel` gains `anchor` and `subjectVersion` props and an anchor filter. Each section shows a
  count and opens its thread; a new comment there is pinned with the existing `element` target.
- A pin names a section and the version it was made on. The server today refuses any version but the
  current one, so with autosave a comment typed for a minute would always fail. For `cms_page` the
  rule becomes: the version is not newer than the page's, and the section exists now in the page or
  its working copy. This corrects ADR 0947 D2 for pages only; media keeps the strict rule.
- If the section is later removed, the thread stays, listed under "On a section that was removed".
- Comments keep their visibility: `internal` by default, `shared` for clients.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `features/cms/pageCollab.ts`, `features/comments`; host gains a registry entry |
| 2 | Toggle | `realtime-collab`, existing, default off |
| 3–4 | Surface, nodes | None new; the write node returns `page_room_live` as a typed failure |
| 5–6 | Chat, agents | Existing tools return the same refusal |
| 7 | Public surface | None |
| 8 | RBAC | D2. Comments keep `host:comments:write` |
| 9 | Replay | No run joins a room. A replayed write meets the lock like any other |
| 10 | Frontend | `CmsPage.tsx`, shared session module, `CommentsPanel.tsx`, four locales |

**RFC verdict:** none. The socket is host-private, as for canvases and workflows.

**Privacy and erasure.** The room snapshot holds page content in the existing collab stores, and is
pruned on page delete and when the page's org is deleted. The save records `updatedBy` as the member
whose change was saved last when the ticket names them, else `system:cms-collab`; both are covered by
`eraseCmsSubject`. Because several people may have written the content, separation of duties compares
**submitters**, as it does now (ADR 0859 D4); that is unchanged and stated in the review.

## Alternatives

- **Turn pages into a canvas type.** Rejected: ADR 0408 made the content kernel their one store.
- **Section locks instead of merging.** Rejected: a closed laptop holds a lock, and the transport
  already exists.
- **Letting a room write the live page.** Rejected: readers would see half-typed sentences.

## Phases (one PR each)

| Phase | Scope and files | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | Section comments: panel props, counts, the version rule, removed-section list | A pinned comment survives later edits; a section of another page is refused | `adr0947-proofing-comments.test.ts`, `comments-route.test.ts`, `commentsPanelAdr0881.test.tsx`. Accept any section id: red |
| P2 | Authorizer registry; workflow lane moved onto it with no behaviour change | Every existing collab test passes unedited | `collab-authboundary.test.ts`, `collab-room-namespace-collision.test.ts`. Skip the write check: red |
| P3 | Page driver, routes, `deriveFloorMs`, the lock on every page writer, pruning | A viewer and a translator cannot join; a live page's readers see nothing; an outside save is 409 | `collab-derive.test.ts`, `collab-seed.test.ts`, `cms-optimistic-concurrency.test.ts`. Write the live row: red |
| P4 | Editor session, presence, submit with `saveMark` | Two browsers edit two sections and both survive; submit sends what is on screen | `CmsPage.test.tsx`, `e2e/collab.spec.ts`. Submit without waiting: red |

> **BUILD NOTE 2026-12-22 (P1, #7355).** The working copy (#7349) is a separate page, not a
> version of the live one. It has its own comment thread, and publishing deletes the copy and
> that thread. Follow-up once #7349 is on main: move the threads to the live page, and warn on
> the copy until then. Translators and the front page get no comment controls in P1.
>
> Comments moved from a copy to the live page are marked "from the draft". When a reviewer's approval publishes the
> page and the copy has to be kept, that is written to the log only.

P1 is independent and can ship first. P3 needs the working copy (its P2).

## Dependencies and overlaps

- ADR 1321 P2 and P4 (same editor file).
- The approvals and proofing area also uses `CommentsPanel` and ADR 0947 anchors: P1 is additive there.

## Record: saving at the same time (2026-12-25)

A refused save reads the page again and merges field by field and section by section (`mergePage.ts`). Where the
two people changed different things, both are kept, a message says so, and nothing is sent until the next save, so
a live page never changes unseen. One section changed by both, a section one removed and the other changed, or two
different arrangements still ask which version to keep. Undo starts again after a merge, or it would take the other
person's words out. This is not co-editing: nobody sees another person typing.


## Open questions (defaults chosen)

1. Merge letter by letter inside one field? **No**: last writer wins per field, with presence to avoid it.
2. How many people in one page? **The existing tenant connection cap.**
