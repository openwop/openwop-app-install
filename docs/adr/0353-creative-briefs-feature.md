# ADR 0353 — Creative Briefs: the visual-brief entity (lifecycle, mood boards, sharing, PDF)

| Field | Value |
|---|---|
| **Status** | implemented (Phases 1–4, 2026-07-12 — see corrections) · **Additions 2026-12-22: accepted, phases open** (brief terms and send; brief comments and board) |
| **Date** | 2026-07-12 |
| **Feature** | **NEW feature package `creative-briefs`** — toggle `creative-briefs`, OFF, bucket `tenant`, category `Marketing` |
| **Closes** | `CSG-CB-1..4` ([gap register](../CAMPAIGN-STUDIO-GAP-FINDINGS.md)) |
| **Composes** | media selection + usage-refs (ADR 0352), comments (ADR 0334 seam), sharing resolver registry (ADR 0013), documents render pipeline (ADR 0057 — PDF), campaign-channels `creative_briefs` channel (ADR 0157), brand voice (ADR 0155) |
| **RFC verdict** | **Host-ext, no new RFC.** |

## Context (boundaries audit)

CS-005 intended a managed visual-brief **entity** — lifecycle, versions, comments, mood board, PDF,
external share — closing the messaging→production handoff. Today the only artifact is a transient
`creative_briefs` **channel draft** (`packs/feature.campaign-channels.nodes/index.mjs:57-64`:
scene/composition/messaging only). No brief entity anywhere (grep clean); sharing's `ResourceType`
has no brief kind (`sharing/sharingService.ts:44-47`); **route/toggle `creative-briefs` is free**
(collision grep clean). Notable shelf-ware: `packs/vendor.myndhyve.ads-studio-core/` ships a real
deterministic `CreativeBriefBuilder` (manual/extraction/merge), `VariantPlanService`, video QA, and
winner-synthesize (`pack.json:4-24`, `index.mjs:40-141`) — wired into **nothing**.

## Decision

A self-contained `src/features/creative-briefs/` package owning the `CreativeBrief` entity:

```
CreativeBrief {
  briefId, tenantId, orgId, campaignId?, briefRunArtifact?,   // provenance
  title, assetType, sceneDescription, composition,
  cameraAngle?, lighting?, brandPalette?: string[],           // the spec fields the draft lacks
  messagingIntent, platformSpec?: { platform, format, textRulePct? },
  directions: [{ label, rationale, ... }],                    // 2–3 creative-direction variants
  moodBoard: [{ mediaAssetId, note? }],                       // auto-assembled via media.select
  status: 'draft' | 'review' | 'approved',                    // lifecycle
  versions (capped, field-diffable), createdBy/updatedBy/At
}
```

1. **Entity + lifecycle + versions (CSG-CB-1).** CRUD org-scoped; status transitions validated;
   version snapshots (cap 50) with a computed field-level diff view (FE renders changed fields —
   the campaign-brief `BriefVersion` precedent, plus the diff the spec asked for).
2. **Mood board via media selection (CSG-CB-2).** On create/generate, `ctx.features.media.select`
   (ADR 0352 Phase 4) assembles candidate assets from the brief's product/persona/industry; the
   selection's terminal "needs new asset" fallback records the gap **inside the brief** ("go shoot
   this"). Assets stamp `creative-brief` usage-refs.
3. **Sharing + PDF (CSG-CB-3).** A `creative_brief` `ResourceType` in the sharing resolver registry
   — **approved-only** resolution (the documents precedent, `sharingService.ts` uniform-404), so an
   external designer executes from a tokened link without an account. PDF export reuses the ADR
   0057 markdown→PDF renderer over a deterministic brief→markdown projection (no new render stack).
4. **The channel upgrades; the pack gets wired or retired (CSG-CB-4).** The `creative_briefs`
   channel generator now **creates entities** through `ctx.features['creative-briefs'].create`
   (behind the toggle; falls back to today's transient draft when OFF — no hard coupling).
   **Decision on the shelf-ware:** port the `CreativeBriefBuilder`'s three deterministic modes
   (manual/extraction/merge) into `feature.creative-briefs.nodes` and **retire the vendor pack**
   rather than wiring it — one owner, our signing pipeline, no orphaned vendor namespace. Recorded
   as a correction: the pilot pack was a migration experiment, not a foundation.

## Correction (2026-11-06) — one title in creative PDF exports (CB-PDF-1)

The shared document PDF renderer intentionally uses its `title` option for both
PDF metadata and a visible heading. The creative projection also emitted its
own H1, so the authenticated PDF printed the same title twice consecutively.
The creative producer now omits only its Markdown H1 through an optional
`includeTitle: false`; the projection defaults to including it, preserving
self-contained shared Markdown. The renderer still receives the real title,
and all internal body content, mood-board notes and metadata remain governed
by the existing audience policy. The generic renderer and other document
exports remain unchanged. This is feature-local formatting on an existing host
export seam; there is no new wire field, API, capability or RFC requirement.

The actual HTTP export regression parses PDF text and metadata through the
existing patched PDF.js seam and checks one visible title, metadata Title and
representative authored/internal content. The public sharing regression keeps
its H1 and internal-note exclusions. Full release qualification remains the
canonical gate and deployed acceptance process.

## Phases

| Phase | Ships | Gaps |
|---|---|---|
| 1 | Entity + CRUD + lifecycle + versions/diffs + FE page (`/creative-briefs`, `?brief=` deep-link per ADR 0336) | CB-1 |
| 2 | Channel generator creates entities (toggle-gated); brief.build node (3 modes ported); vendor pack retired | CB-4 |
| 3 | Mood board via `media.select` + usage-refs | CB-2 |
| 4 | Comments (compose the comments feature — new resource kind) + sharing resolver + PDF export | CB-1 (comments), CB-3 |

## Matrix highlights

Toggle `creative-briefs` OFF/tenant. Packs: `feature.creative-briefs.{nodes,agents}` (brief.build,
brief.moodboard; a Creative Director agent verb driven through the ONE chat — deep-link, no new
panel). `ctx.features['creative-briefs']` surface (create/get/list/transition) behind toggle+RBAC.
Public surface: only via the sharing resolver (existing PUBLIC_PATH_PREFIXES, approved-only, uniform
404, rate-limited). RBAC: read=`workspace:read`, write=`workspace:write`, approve transition mirrors
documents' shareable-status privilege. Replay: generation outputs are node results; entity writes are
idempotent on `briefId`.

## Alternatives weighed

- *Extend `campaign-brief` instead of a new package*: rejected — the messaging brief and the visual
  brief are different entities with different lifecycles/consumers; overloading one store is the
  drift risk.
- *Wire `vendor.myndhyve.ads-studio-core` as-is*: rejected (above) — port + retire.
- *PDF via a new HTML renderer*: rejected — ADR 0057's pipeline is the render owner.

## As-built corrections (2026-07-12)

- **Vendor pack retired, modes ported**: `vendor.myndhyve.ads-studio-core` removed; its
  deterministic build modes live on as `validateBriefContent` / `mergeBriefContent` /
  `extractBriefContent` in the service (exposed as `mode: manual|extraction|merge` on create).
- **Share link excludes mood-board images** (open Q2 resolved conservatively): the public
  projection is markdown listing directions/specs; media serve tokens never ride the public
  wire. Revisit if designers need the visuals in-link.
- **Comments backend-only for now**: the `creative_brief` resource kind is registered (threads
  + inbox notify via the comments feature's own machinery); an embedded comments UI on the
  brief page is a follow-on (open Q1 answered yes at the seam level).
- **PDF export returns bytes directly** (the doc-editor export precedent) — no media-token
  indirection.
- **No node/agent packs in v1**: the channel generator composes `ctx.features['creative-briefs']`
  (surface), and chat drivability rides the existing Channel Generator agent's outputs; a
  dedicated Creative Director agent pack is deferred until a real conversational need shows.

## Phase → implementation record

| Phase | Ships | Evidence |
|---|---|---|
| 1 | Entity + lifecycle (draft→review→approved, PRIVILEGED approval, edit-demotes) + versions w/ field diffs + FE page (`/creative-briefs`, `?brief=` deep link) | `features/creative-briefs/*`; `test/creative-briefs-route.test.ts` |
| 2 | `mode: extraction|merge` create + ported validator · channel generator creates entities via the surface (toggle-gated, falls back to transient drafts) · vendor pack retired · channels pack 1.4.0 | same + `packs/feature.campaign-channels.nodes` |
| 3 | Mood board via `media.select` + `needsAssetNote` gap + `creative-brief` usage-ref stamping | same |
| 4 | `creative_brief` sharing resolver (APPROVED-only, demotion purges links, toggle-dark) + comments resource kind + PDF export (ADR 0057 renderer) | same |

### Addition: a brief PDF is written for its reader (Campaign Studio PRO-05, part) — 2026-12-19

The PDF route takes `audience`: `internal` (the default, unchanged), `contractor`
or `agency`. Anything else is a 400, never the team's copy by default.

| Section | internal | agency | contractor |
|---|---|---|---|
| Scene, subject, composition, camera, palette, platform spec | yes | yes | yes |
| Messaging intent | yes | yes | no |
| Directions | with reasons | with reasons | labels only |
| Mood board | names and selection notes | names | names |
| "Go shoot this" note | yes | no | no |
| "Prepared for" line | no | yes | yes |

An outside copy of a brief that is not approved says so in that line. The export
is not refused: the same authenticated member can already export the team's
copy, so refusing would only hide the warning. The public share page
(`audience: 'shared'`) is unchanged.

Not built: rights, deadlines and deliverable lists (the brief has no such
fields), and a send step.

---

## Addition 2026-12-22 — a brief carries its terms and can be sent (PRO-05)

> Status: Accepted (2026-12-22, user direction: build all planned work).
> Requirement: PRO-05 (R2). The three reader formats shipped 2026-12-19 (`creative-briefs/routes.ts:118`).

### Context and boundaries audit

The earlier addition lists what was not built: rights, deadlines, deliverables and a send step.

| Need | Reuse |
|---|---|
| Brief body, versions, approval | `creative-briefs` entity; an edit already returns an approved brief to draft and ends its links |
| Reader formats | `briefToMarkdown` with `audience` |
| A link for one person | `creative_brief` share resolver, approved only; `sharingService.ts` `createLink` with a recipient and a one-time code |
| The email | `host/transactionalEmail.ts` `sendTransactional`, a registered kind in four languages |
| A signed-in outsider | grant kind `creative-brief` (`creative-briefs/feature.ts:40`) |
| Who to send to | `production:vendor` `contactEmail` |

### Decision

**D1 — Terms on the brief.** An optional block, versioned with the brief and part of what is approved:

```ts
terms?: { deliverables: Array<{ name: string; format?: string; quantity?: number }>;
          dueOn?: string; rights?: 'work-for-hire' | 'licensed-perpetual' | 'licensed-term' | 'client-owned';
          rightsNote?: string; budget?: { amount: number; currency: string } }
```

The rights words are the ones intake already uses (`INTAKE_LICENSES` in
`campaign-ops/collaboration/intake.ts`, minus `stock`), so what was asked and what was delivered compare.
The app states what the team typed. It is not a contract, and the PDF says so.

| Section | internal | agency | contractor | public share |
|---|---|---|---|---|
| Deliverables, due date | yes | yes | yes | yes |
| Rights | yes | yes | yes | no |
| Budget | yes | only if ticked at send | only if ticked at send | no |

**D2 — Send.** `POST …/briefs/:briefId/send { audience, to: { vendorId } | { email, name }, includeBudget }`.

- Approved briefs only, else 409 `brief_not_approved`. The PDF export keeps its warning line.
- A person presses Send after seeing the exact text and the address. No agent tool and no workflow node can
  send. This is an email to a real person.
- It mints one recipient-bound share link that carries `audience` and `includeBudget`, so the page shows the
  same text as the PDF. The email holds the title and the link only.
- With no email connection, nothing is sent; the answer is `emailed: false` and the page offers "Copy link".
- Editing the brief ends the link, because `purgeLinksForResource` already runs on demotion.
- Limit: `takeShared`, 20 sends an hour per brief, fail closed.

**D3 — Record.** The link row is the record. `BriefSharePanel.tsx` lists who, when, which format, views and
revoke. No new store.

### Matrix

| # | Item | Answer |
|---|---|---|
| 1, 2 | Package, toggle | `creative-briefs`, unchanged |
| 3, 4 | Surface, node pack | `terms` readable; no send in either |
| 5, 6 | Chat, agent pack | the brief agent may draft `terms`; it cannot send |
| 7 | Public surface | the existing `/shared/:token` |
| 8 | Access | `workspace:write` to send; `vendorId` resolved in the same org |
| 9 | Replay | no send from a run, so a fork cannot repeat one |
| 10 | Frontend | `CreativeBriefsPage.tsx`, `BriefSharePanel.tsx` |

**RFC verdict:** none.

**Erasure and export.** The recipient's address lives on the share link, which `eraseSharingRecipient` and
`exportSharingSubject` already cover.

### Alternatives

- *Attach the PDF.* Rejected: a sent file cannot be withdrawn or corrected.
- *A contract with a signature.* Out of scope. `sign_request` exists for that.

### Phases (each one PR)

| Phase | Files | Accept when | Tests and sabotage |
|---|---|---|---|
| P1 terms | `creative-briefs` service, `routes.ts`, `CreativeBriefsPage.tsx` | terms version, diff and re-open approval; the table above holds in each format | `creative-briefs-route.test.ts`. Sabotage: print the budget for a contractor by default |
| P2 send | `routes.ts`, `shareResolver.ts`, a mail template, `BriefSharePanel.tsx` | only an approved brief sends; the page matches the format chosen; no connection gives a copyable link | `creative-briefs-route.test.ts`, `creative-briefs-rbac-purge.test.ts`. Sabotage: drop the approved check; ignore the link's audience |

P1 first. Vendor rows come from ADR 0172; nothing here writes them.

### Open questions, with the default taken

- Must the reader confirm with a code? **Yes**, the existing one-time code.
- Send one brief to several vendors at once? **No.** One person per send, so no one sees another bidder.

---

## Addition: comments on the brief (CRV-04) — 2026-12-22

Status: Accepted (2026-12-22, user direction: build all planned work). Requirement: CRV-04 (R1).

### State on `origin/main` `f3d6e28813`

Review states, approval that returns to draft on an edit, reader formats and the approved-only share link are
built. The comments **server** already accepts a brief (`creative_brief` in
`backend/typescript/src/features/comments/commentsService.ts:52`), with tenant and org checks and delete
cleanup. No brief screen shows them: `CommentsPanel`
(`frontend/react/src/features/comments/CommentsPanel.tsx:307`) is used by documents and slides, and a search of
`features/creative-briefs` for it finds nothing.

### D — Use the panel that exists

- `CreativeBriefsPage.tsx` gets a Comments tab that renders `CommentsPanel` with `resourceType="creative_brief"`.
  It is absent when the `comments` toggle is off. The tab shows the open count.
- A comment can point at one part of the brief (headline, visual, one mood board item). The comments anchor
  takes the text already used for documents. An anchor whose part has gone shows "This part was changed".
- **Ask for changes** moves an `in-review` brief back to `draft` through the existing `transitionBrief` and
  needs a comment. Both happen in one request, comment first. If the transition is refused, the comment stays.
- Approving with open change requests asks once, "2 change requests are open". It does not block, because the
  approver decides.
- A shared link shows no comments. Client comments belong to ADR 0958 and the GOV-04 addition.
- Notices, mentions and the inbox row come from the comments feature. The deep link opens the tab.

The mood board's visual similarity and licence status (CRV-03) are in the ADR 0352 addition and in
ADR 1312. Drag to arrange is built.

### Matrix and RFC changes

Frontend of `creative-briefs`, and one optional `comment` field on the existing transition route. No store,
toggle, node, agent, envelope or public surface. Access: comments use `host:comments:write` and the brief's
org; the transition keeps `workspace:write`. Replay: none. Erasure and export: comment authors are covered by
the comments eraser. **Host extension, no RFC.**

### Phase (one PR)

| P | Scope | Acceptance | Tests to extend | Sabotage |
|---|---|---|---|---|
| P3 | The above, 4 locales | Another org's brief thread is a 404; ask for changes returns it to draft with the comment; the tab is absent when comments are off; keyboard works | `creative-briefs-route.test.ts`, `comments-adr0881.test.ts`, FE `BriefLifecycle` | Drop the comment requirement; hide the count |

**Overlap:** PRO-05 edits `CreativeBriefsPage.tsx`; GOV-04 adds comment targets in `commentsService.ts`. This
phase changes neither the target list nor the share panel. Alternative refused: a note field on the brief, a
second comment system. Open questions: none.
