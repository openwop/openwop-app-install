# ADR 1262 — Share links: disclose "live" at mint, and pin CMS links to a published version

Status: Accepted (decided 2026-12-19). Not yet built.

Date: 2026-12-19

Supersedes: ADR 0560 (snapshot-vs-live as a mint-time choice, with a stored copy
per link). Builds on: ADR 0122 (the conversation share is a `snapshotAt` marker, not
a copy), ADR 0593 C3 (only published CMS versions are servable), ADR 0817 (seed
versions), ADR 0531 (replay effect suppression). Steward tracker:
`docs/steward/UX_UPGRADE-sharing.md` SH-R2-4.

> **DECIDED 2026-12-19 (user, release manager session 76):** the architect decided
> and the user delegated the call: do not build ADR 0560 as written. A NEW ADR
> replaces it. **P1:** tell the person minting a share link whether it is live or a
> snapshot, in the share form, and rename the owner-list status chip "Live" to
> "Active". **P2:** for `cms_page` only, an optional pin to a published version;
> pinned versions are exempt from the 50-version cap. **No per-link stored copies.**

The architect's decision record is
`.git/probes/adr-triage/0560-architect-decision.md` in the release manager's
checkout (2026-12-18, read at `5fa1b842bf`; not part of the repo). This ADR carries its plan; the facts below were re-checked on
`origin/main` @ `6fd507557c`.

## Context

- **The viewer is told; the minter is not.** `SharedSharePage.tsx:94-96` labels every
  shared page "Snapshot from {when}" or "Live view — the owner can still change this
  content", in four locales. The mint form's copy (`features/sharing/i18n/en.ts`:
  `mintTitle` :27, `createLink` :35, `linkMintedOnce` :47) never says the link is
  live.
- **"Live" means two things.** The owner list's chip (`SharingPage.tsx:52`,
  `statusLive: 'Live'` at `en.ts:142`) means *not revoked* (`isLinkLive`,
  `:365-366`), next to a viewer label where "Live" means *content still changes*.
- **Only the conversation is a snapshot, and it is a marker.** `resolveShared`
  (`sharingService.ts:1176-1228`) returns `snapshotAt` only for `conversation`
  (`:1225`); `coreShareResolvers.ts:18-21` filters messages to
  `createdAt <= link.createdAt`. No copy exists.
- **Exposure differs by type.** Already published-only: `document`
  (`publicVersionIdOf`, `documentsService.ts:945`), `creative_brief` (approved only),
  `prompt` (published body, `@version` pins), `commerce_order` (a frozen projection).
  System-minted action and portal links (`booking_manage`, `sign_request`, campaign
  approval, client report, `collab_invite`) are not published content. **Live
  working copies:** `cms_page` (the resolver at `features/cms/shareResolver.ts:178-200`
  serves `getPage`'s current, possibly draft, sections), `kb_collection`,
  `app_builder_canvas`, `slides_canvas`.
- **The resolver contract has no mode.** `ShareResolver`
  (`shareResolverRegistry.ts:34-89`) has `toggleId`, `expiredAsNotFound`, `validate`,
  `load`, `card`, `entitlement`; nothing declares live vs snapshot vs published.
- **CMS already keeps published versions.** `PageVersion` (`cmsService.ts:2896-2934`)
  holds `snapshot: { title, slug, sections }` and `origin?: 'publish' | 'submit' |
  'seed'` (`:2929`; a submit row is promoted to `publish` in place, `:3055-3056`).
  `capPageVersions` (`:3002-3007`, `MAX_VERSIONS = 50` at `:3018`) keeps the newest 50
  non-baseline rows per page and skips baselines only; it has no link check.
- **The link row has no pin.** `ShareLink` (`sharingService.ts:59-108`, collection
  `sharing:link` at `:116`) has no version field. `hasActiveLinkForResource`
  (`:753`) exists; its only outside caller is `app-builder/canvasRetention.ts:75`.
- **No in-run mint exists.** Backend `createLink` (`sharingService.ts:557`) callers are
  HTTP routes and domain services (`sharing/routes.ts:76`, commerce `:2060`, CRM sign
  `:116` and booking `:204`, campaign-ops portal `:498`, report links `:207`,
  collaboration `:115`, `routes/externalCollaborators.ts:318`). No pack mints a link
  (grep of `packs/`). Frontend mint callers: `SharingPage.tsx:216`,
  `chat/hooks/useConversationActions.tsx:170`, `cms/CmsPage.tsx:914`,
  `slides/definition.tsx:513`, `app-builder/definition.tsx:279`,
  `creative-briefs/BriefSharePanel.tsx:44`.

**Market (from the architect's cited survey).** Google Docs publish-to-web, Notion,
DocSend, Pitch and Gamma default to live. Where products freeze, they pin a publish
point or a named version (Docs' "automatically republish" checkbox, Figma's version
links); none keeps a per-link copy. The two user mistakes are editing private content
into a live link, and expecting a frozen copy from a live one. Both are best fixed by
**disclosure at the moment of sharing**, plus a version pin where a publish history
already exists.

## Decision

### P1. Mint-time disclosure, one mode table, and "Active"

- **`ShareResolver.shareMode: 'live' | 'snapshot' | 'published'`** becomes a
  required field, so a new resolver must declare it. The frontend reads it through
  one helper, `shareModeOf(resourceType)`, served with the registered types (never a
  hand-kept frontend list).
- **A mode line under the resource picker** in every mint surface listed above,
  changing with the type, through `t()` in four locales:
  - live (`cms_page`, `kb_collection`, `app_builder_canvas`, `slides_canvas`):
    "**Live link.** Anyone with it sees this {type} as it is now *and every change you
    make later*. You can revoke it at any time."
  - `document`, `creative_brief`: "Shows the approved version. Later drafts stay
    private; the link stops working if it goes back to draft."
  - `prompt`: "Shows the published version."
  - `conversation`: "Shows the conversation up to now. Messages after you share stay
    private."
- **Owner list:** the status chip "Live" becomes **"Active"**, and each row gains a
  muted mode tag: *Live*, *Up to {date}* or *Published version*.

### P2. `cms_page`: pin to a published version

- The mint body gains `pin?: 'latest-published'`, accepted for `cms_page` only (400
  `validation_error` naming `pin` for other types). At mint the host resolves the
  page's newest `PageVersion` with `origin === 'publish'`; a `submit` or `seed` row is
  never pinnable (ADR 0593 C3). The link stores `pinnedVersionId`.
- The CMS resolver's `load` and `card` take `opts.pinnedVersionId` and serve that
  version's `snapshot` through the same `resolveSharedRefs` → `cmsSectionsToMarkdown`
  path. A missing row returns null: an honest resource-gone link, never a fallback to
  the live draft.
- `resolveShared` returns `pinnedVersion: { version, publishedAt }`; the viewer shows
  "Published version {n} · {date}" where it now says "Live view".
- **Retention:** `capPageVersions` skips any version a non-dead link pins. Without
  this the 51st publish would make a pinned link go dark silently.
- **Erasure:** nothing new. The pin references an existing `PageVersion` row, which
  the CMS eraser already owns (`eraseCmsSubject`, `cmsService.ts:4357`, anonymises
  `publishedBy` and keeps the row), and `eraseSubjectSharing` (`:1318`) already
  revokes the eraser's links. No copy exists, so no eraser can miss one. A pinned
  version outlives the cap only while a live link holds it; revoking, expiring or
  erasing the link releases it to the next cap pass.
- **Mint UI** (CMS only): a radio defaulting to **Live (updates as you edit)**, with
  **This published version (later edits stay private)** as the alternative, disabled
  with its reason when the page has never been published.

### Recorded rule (no phase)

If a node or tool ever mints a share link inside a run, it is effectful and must go
through the ADR 0531 effect guard, and a pinned or snapshot link minted in a run must
record the `versionId` or `snapshotAt` it bound in its effect result, so a replay
never mints again.

## Phased plan

| Phase | Scope | Tests and witnesses |
|---|---|---|
| **P1** | `shareMode` on every resolver, `shareModeOf`, mode lines in the six mint surfaces, "Active" chip and mode tags. Frontend, plus the new `shareMode` field on each resolver, served to the frontend with the registered types. | Registry exhaustiveness: every registered type declares `shareMode`. **Sabotage:** drop one resolver's `shareMode` and the test goes red. Parity: `resolveShared` returns `snapshotAt` iff `shareMode === 'snapshot'`. Frontend tests per mode line; i18n parity in four locales; frontend `npm run build`; `/ux-review`. |
| **P2** | `pin` on the mint body, `pinnedVersionId` on `ShareLink`, the pinned resolver path, `pinnedVersion` on `resolveShared`, the cap skip, the CMS mint radio and viewer label. | A pin serves version N after an edit and after publishing N+1; a submit-only or seed version cannot be pinned; a non-CMS pin is a 400; a deleted page or version is a resource-gone 404. **Sabotage:** remove the cap skip and the pinned link goes dark at the 51st publish, red. Viewer copy in four locales. |

Nothing here is enabled by default in a way that changes behaviour: P1 adds copy, and
P2's pin is opt-in per link with Live as the default.

## Alternatives weighed

| | Leak risk addressed | New storage or erasure surface | UX | Effort |
|---|---|---|---|---|
| (a) Withdraw, keep today's | viewer side only | none | the minter stays uninformed | 0 |
| (b) ADR 0560 as written, a copy per link | all types | **large**: retention cascade from the link row; erasure keyed on the snapshot's subject, not `createdBy` (0560's own correction 3) | a mostly meaningless choice on every mint | high |
| **(c) disclose + CMS version pin (chosen)** | where it sits (CMS drafts); canvases and KB are disclosed | **none** | one sentence at mint, an honest label at view | small |
| (d) an on-demand "freeze now" copy | as (b), per click | as (b) | fine | medium-high |

(d) is rejected because a copy made on demand is still a copy and inherits (b)'s
erasure keying and retention cascade.

## Open questions

1. **OQ-1. Re-opening per-link copies.** Only with evidence that either a user or
   adopter needs to freeze a type with no revision history (canvas, KB) *and* a
   version history for that type is rejected, or a legal need for an immutable record
   of what a recipient saw (`commerce_order` already covers receipts; e-sign has its
   own record). Each would need a new ADR.
2. **OQ-2. Pin a named version, not only the latest.** P2 pins "latest published".
   Picking an older version from history is a small extension; wait for a request.
3. **OQ-3. Slides and app-builder canvases** have no revision history. Disclosure is
   their answer here; a version history for them is its own decision.

## RFC gate

**No RFC.** Share links are host extension under `/host/openwop-app/sharing/*` and
the public share viewer; `shareMode`, `pin` and `pinnedVersion` are host-ext fields.
No run-event, capability or normative contract changes.
