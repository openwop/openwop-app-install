# ADR 0162 — Campaign Studio: publish channel drafts to live page-builder / email

| Field | Value |
|---|---|
| **Status** | implemented (Phase 1, 2026-06-28) |
| **Date** | 2026-06-28 |
| **Feature(s)** | `campaign-channels` (ADR 0157) publish nodes over the `cms` (ADR 0009/0012/0064) + `email` (ADR 0019) feature surfaces |
| **Depends on** | ADR 0157 (channel generators), 0158 (orchestration + Strategist agent), 0014 (`ctx.features` workflow surface), 0058 (chat-drivability = agent + nodes), 0064 (CMS surface) |
| **RFC gate** | None — host work composing already-registered feature surfaces + node packs. **No new RFC.** |

## Context

ADR 0157/0158 explicitly deferred the **last mile**: a generated `landing_page` or
`email_sequence` draft is a run artifact, not yet a *publishable* entity. A user who
runs a campaign gets polished drafts but must hand-copy them into the page-builder /
email tool. ADR 0158 §Non-goals: *"Pushing channel drafts into page-builder/email as
live entities (follow-on)."* This ADR is that follow-on.

The owning features already model these entities and **already have write-capable
services** — only their workflow **surfaces** are read-only:

- **CMS** (`features/cms/cmsService.ts`) — `createPage({ tenantId, orgId, title, slug?, sections?, createdBy, baseLocale? })`
  creates a `draft`-status `Page`, running every section through `validateSections`
  (XSS/open-redirect sanitization, slug uniqueness). The `ctx.features.cms` surface,
  however, exposes only `listPages`/`getPage` ("Read-only by design", ADR 0064).
- **Email** (`features/email/emailService.ts`) — `createTemplate({ name, subject, body, createdBy })`
  + `createCampaign({ templateId, stage?, createdBy })`. The `ctx.features.email`
  surface exposes only `listTemplates`/`getTemplate`/`render` ("Read-only in v1 — the
  campaign `send` … is a follow-on").

So the gap is **not** a missing store — it is a missing *write seam* on two existing
surfaces. Standing up a second page/email store would be the exact "parallel surface"
anti-pattern this project forbids.

## Decision

**Each owning feature gains one narrow, draft-only write method on its surface that
delegates to its existing service; `campaign-channels` gains two publish nodes that map
a channel draft onto those calls; both nodes join the Campaign Strategist's
tool-allowlist** so publishing is chat-driven (ADR 0058) — no new UI, no parallel store.

1. **`ctx.features.cms.createDraftPage({ orgId, title, sections })`** → delegates to
   `cmsService.createPage(...)` with `createdBy = args.createdBy || scope.runId` and the
   service's default `status: 'draft'`. Returns `{ pageId, slug, status }`. The service
   owns all sanitization/uniqueness — the surface adds nothing but the call. **Draft-only:**
   the surface never sets `published`; promotion stays a human action in the CMS UI
   (fail-safe — generated content is never auto-published).
2. **`ctx.features.email.createDraftCampaign({ orgId, name, emails[], stage? })`** → for
   **each** email step, `createTemplate({ name, subject: subjectLines[0], body })` **and**
   `createCampaign({ templateId, stage })` — **one draft template + one draft campaign per
   step**. Returns `{ campaignIds[], templateIds[], steps }`. (The `Campaign` model holds a
   single `templateId`, so a 1-campaign-per-sequence mapping would *orphan* steps 2..N; per-step
   campaigns keep every step independently sendable — see Key design decisions.) **No `send`** —
   each campaign is inert until a human triggers the existing `sendCampaign` route (fail-safe;
   honours the email feature's "send is a follow-on" boundary). Drip *timing* (`sendDelayDays`)
   is not yet modelled — sequencing is a human/scheduler follow-on.
3. **`feature.campaign-channels.nodes` gains `publish-landing-page` + `publish-email-sequence`** —
   pure mappers from the ADR 0157 draft shapes onto the two surface calls:
   - `landing_page` `{ title, sections:[{type,heading,body,ctaText?}] }` → CMS sections:
     first section → `hero` (`{ heading, subheading: body, ctaLabel: ctaText }`), rest →
     `richText` (`{ heading, html: body }`), any `ctaText` without a hero → a `cta` block.
     The CMS `SectionType` enum is `hero|richText|image|cta|columns`; the map is small +
     deterministic, and `validateSections` is the backstop.
   - `email_sequence` `{ emails:[{position,subjectLines[],previewText?,body,ctaText?,sendDelayDays?}] }`
     → `createDraftCampaign` (one template per email, subject = `subjectLines[0]`).
4. **Strategist tool-allowlist** (ADR 0058) gains both nodes, so the agent can "publish
   the landing page" / "turn the email sequence into a campaign" conversationally — the
   honest chat-driven path, surfaced through the existing run/chat, not a dashboard.

### Key design decisions

| Decision | Choice | Rationale |
|---|---|---|
| Where the write lives | A new method on the **owning** surface (cms/email), delegating to its **existing service** | Single source of truth; the cms/email service stays the one writer. No second store (the "build ON orchestration" rule). |
| Draft / unsent only | `createDraftPage` never publishes; `createDraftCampaign` never sends | Fail-safe: AI-generated content needs a human gate before going live; honours each feature's own published/send boundary. |
| Tenant isolation | The write methods take `tenantId` from `scope` (closure-baked), only `orgId` from args | The cross-tenant guard — a run can never write into another tenant. Matches every existing write surface (`documents`, `campaign-orchestration`). |
| Replay/fork idempotency | Deterministic ids keyed on `runId:nodeId` — CMS via `createPage`'s `pageId` short-circuit; email via new optional `templateId`/`campaignId` short-circuits | A re-run or `:fork` from before the node reuses the existing entity instead of duplicating it (the `feature.documents.nodes` idempotency precedent). Nodes are `role:"action"`. |

> **CORRECTED 2026-11-19 (CMS2WF-6 / CCH-FORK-1) — the idempotency row above was
> false for a `:fork`.** A fork mints a new runId, so a key built on `runId:nodeId`
> is a different key, and the fork made a second draft page (`createPage`
> auto-suffixes the slug, so nothing refused it). The email node was fixed first,
> by ADR 0655 D7 (EMWF-10: node + brief). The landing-page node and the three ADR
> 0166 document nodes now key on `<nodeId>:<briefId>:<hash of what is written>`
> (`publishIdemBase`, node pack 1.20.0): a fork or retry of the same approved
> draft reuses the entity, and a different approved draft of the same brief gets
> its own. Witnesses: the `CCH-FORK-1` cases in `campaign-channels-publish.test.ts`
> and `campaign-channels-publish-docs.test.ts`, which were `it.fails` until now.
| Email sequence → entities | One template + one campaign **per step** (not one campaign over the first template) | The `Campaign` model has a single `templateId`; per-step avoids orphaning steps 2..N and keeps each independently sendable. |
| `createdBy` provenance | `scope.runId` (not `args.createdBy`) | Attribution is stamped by the run, not forgeable by a node arg. |
| Node vs. surface | The channel→entity **mapping** lives in the publish node; the **write** lives in the surface | The mapping is campaign-channel-specific (draft shapes are ADR 0157's); the write is generic CMS/email. Clean seam. |
| Surface, not cross-feature import | `campaign-channels` calls `ctx.features.cms` / `ctx.features.email` | `ctx.features` (ADR 0014) is the sanctioned cross-feature seam; avoids a feature→feature code import. |
| Chat-driven, no new UI | Wire as Strategist agent tools | ADR 0058; "build ON orchestration, not a parallel surface." Existing CMS/email pages already render the resulting draft/campaign. |

### Non-goals

- Auto-publishing pages or auto-sending email (deliberately a human gate — see above).
- A new "Publish" FE button/dashboard (the Strategist chat + existing CMS/email pages cover it).
- The `ad_variants` / `creative_briefs` / `social_posts` channels — no first-party
  "live entity" target exists for them in-app yet (those ride the connectors, ADR 0159).

## Phased plan

| Phase | Scope | Gate |
|---|---|---|
| **1** | `cms.createDraftPage` + `email.createDraftCampaign` surface methods (delegating to existing services) · `publish-landing-page` + `publish-email-sequence` nodes in `feature.campaign-channels.nodes` (draft→entity mappers) · Strategist tool-allowlist += both · unit/pack tests (mapper shape; surface delegates; draft/unsent invariant; IDOR via org scope) | backend tsc + tests; boot registers the two nodes |

Single phase (contained — two surface methods + two nodes + an allowlist line). `/architect`
before · `/code-review` after. `/ux-review` N/A (no new UI; the draft/campaign render
through the existing CMS/email pages).

## Alternatives considered

1. **A new `publish` feature with its own page/email store.** Rejected — duplicates the
   cms/email entities; two writers for one concept drift and disagree (the cardinal
   "parallel surface" violation).
2. **Cross-feature code import (campaign-channels imports cmsService directly).** Rejected
   — `ctx.features` is the designed cross-feature seam; a direct import couples two
   independently-toggled features.
3. **Auto-publish / auto-send on generate.** Rejected — AI-generated marketing copy must
   pass a human gate before going live; draft/unsent is the safe default.
4. **A FE "Publish" button.** Rejected for the primary path — the chat-driven agent tool
   is the ADR 0058 pattern; a button could be added later but isn't the seam.

## Consequences

> **CORRECTED 2026-11-19 (user decision: "Yes, create drafts") — publishing now
> follows approval IN THE CHANNEL CHAINS, not only in chat.** Until this date the
> publish nodes were agent tools wired into no chain (`WF-EM-16`), so approving a
> channel draft in a campaign run kept the draft and created nothing. The five
> `campaign-studio.channel.*` chains (`core.openwop.workflows.campaign-channels`
> 1.5.0) are now generate → approve → create, with the create step on the approve
> leg only: a rejected `core.approvalGate` fails (RFC 0223) and a skipped channel
> never reaches the gate. Landing page → `publish-landing-page` (a draft CMS page),
> email sequence → `publish-email-sequence` (draft campaigns, never sent), ad
> variants → `publish-ad-variants` (a PAUSED campaign when the run sets an ad
> account, else the ADR 0166 draft document; ADR 0167), social posts →
> `publish-social-posts` (a draft document). Creative briefs keep
> `create-creative-briefs` (ADR 1020 D14), which already creates the managed briefs
> after the approval; `publish-creative-briefs` is not added beside it, so the
> briefs are not created twice. Consequence: through the publish nodes' existing
> `nodeFeatureRequirements` declarations, the landing-page chain now requires `cms`,
> the email chain `email` and the social chain `documents` (optional for ad
> variants, whose document handoff is its fallback). That is expected. Witness:
> `campaign-channels-publish-after-approval.test.ts`.

- A campaign's drafts become real CMS pages + email campaigns in one chat turn — closing
  the ADR 0157/0158 last mile without a new surface.
- Establishes the "add a narrow write method to the owning surface, delegate to its
  service" pattern for future draft→entity bridges (e.g. social posts → a scheduler).
- `ctx.features.cms` / `ctx.features.email` are no longer strictly read-only; the write
  methods are draft/unsent-scoped, so the published-delivery + send boundaries are intact.

## Implementation log

| Phase | Status | Evidence |
|---|---|---|
| 1 | ✅ Done | `cms.createDraftPage` + `email.createDraftCampaign` surface methods (tenant from scope, `createdBy = runId`, draft-only, delegating to the existing `createPage`/`createTemplate`+`createCampaign`). `emailService.createTemplate`/`createCampaign` gained optional deterministic `templateId`/`campaignId` idempotent short-circuits (mirroring `createPage`'s `pageId`). `publish-landing-page` + `publish-email-sequence` `role:"action"` nodes in `feature.campaign-channels.nodes` (draft→entity mappers, org resolved from the brief, deterministic `runId:nodeId` idem keys). Strategist tool-allowlist + prompt updated. **`campaign-channels-publish.test.ts` 12/12** (mappers, fail-closed, end-to-end mapper→real-surface, draft/unsent invariant, replay idempotency, tenant isolation, invalid-stage rejection); `campaign-channels.test.ts` export assertion updated. tsc clean; full backend suite 3580 pass (only the 2 env-only WASI reds, unrelated). `/architect` (GO-with-fixes — all applied) · `/code-review`. |

### Proposed correction — 2026-11-22: replay classification is not a cross-run page key

> **Rescue note — 2026-12-01 (what actually landed).** This correction was written by Codex
> on 2026-11-22, before main's CMS2WF-6 rework (`cb0ed3527a`, 2026-11-23; publish-landing-page
> 1.1.0), and landed afterwards as a rescue. Main's page key is kept: the landing page is keyed
> on node + brief + approved content (`publishIdemBase`), so a `:fork` re-run reuses its draft
> page and a changed draft gets a new one. The **per-run pageId described below did not land**.
> What did land from this correction: the landing writer is declared `side-effect` +
> `side-effectful` (so the generated floor and replay classify it), `cms.createDraftPage`
> calls the ADR 0531 effect guard before its first durable write, and a known host
> `LeaseLostError` is preserved unchanged (R2 below, ADR 0585). The pack shipped as
> `feature.campaign-channels.nodes` 1.21.1, not the 1.19.3 named below.
> Codex's `campaign-channels-landing-replay.test.ts` asserted the selected-role replay decision's (openwop-app#6519) served-from-source
> replay classification (B9; David approved it, now landing as that PR) and per-run page ids, so it is
> held with B9 in the rescue refs (`refs/rescue/codex/a5c5feaf16`) rather than landed here.

The original replay/fork table above is retained as history, but its cross-run
claim and `role:"action"` prescription are contradicted by Accepted RFC 0140,
ADR 0341/0572/1151 and the actual executor. `runId:nodeId` deduplicates a retry
within one run. A fork has another runId. No accepted contract requires a branch
tail with changed landing content to overwrite or reuse the source's editable page.

The bounded source proposal keeps the publisher's per-run/node pageId, declares
the actual landing writer `side-effect` + `side-effectful` in its owning pack,
and uses the existing selected-module runtime floor/normal generated floor. A
`mode:replay` fork serves the genuine source node's recorded terminal output
(or fails `replay_source_missing`), with no publisher body or CMS write. A branch
cut before the publisher executes live under its own runId; a branch cut after
the publisher inherits its completed prefix and does not publish again.

This is coupled with `cms.createDraftPage` calling the existing ADR 0531 effect
guard after the unchanged translator refusal and before its first durable write.
The internal `cms-write` label, existing storage-kind seam row and sender inventory
are one same-owner correction; the label is not a new wire enum or capability.
The node rethrows only the known `replay_source_missing` refusal so its loader
retains that existing typed error; other errors remain `publish_failed`.
The generic feature-surface gate still owns access/toggles, not replay admission.
Other CMS write methods and document publishers are outside this bounded audit.

The old direct-call `it.fails` pin is replaced on its merits, not suppressed: two
independent successful calls retain distinct changed-intent pages. A new genuine
app/in-memory-SQLite/normal-packloader/:fork/executor fixture separately pins
recorded replay, missing-source refusal, branch tail, inherited prefix and the
unclassified-caller backstop. The missing-source source genuinely fails in a
PURE prerequisite before it reaches the publisher; replay executes the now-
passing prerequisite against current code, then refuses the absent publisher
terminal. No hand-built terminal or fixture-assigned `sideEffecting` flag can
satisfy it. All cases and causal witnesses are UNRUN.

The preview outer pack/default pin 1.19.3 is prospective and UNRESERVED. Fresh
registry/version-slot review, normal floor and steward generation, exact generated
diff review, types/native/causal/full gate and served-regression qualification
remain required before any implementation/release claim. This note does not change
the historical ADR status or claim a published version is available.

#### R2 source correction — 2026-11-22: retain trusted lease control

The preceding proposed known-replay-error rule also needs the existing host
lease-loss control signal. The pack transports only the current no-code CMS
candidate; the normal host loader validates the original LeaseLostError class,
matching current run and existing loss flag before preserving it unchanged.
A forged name/shape is not trusted; ENOENT and ordinary host errors retain their
failure boundary. ADR 0585's dated correction records the required known-loss
priority before scheduler terminal/pause/deadline handling. No per-run page key,
mode contract, authorization, generated trust or unreserved version rule changes.
All real lease/causal tests remain prospective and do not prove isolated-worker
class transport or real multi-instance reclaim.

##### R2 isolated-parent source addendum — 2026-11-22

The proposed in-process original-object path above is complemented by the
existing isolated parent reading only the current host run's known-loss flag at
four dispatch boundaries (ADR 0585 correction). That parent creates a host
LeaseLostError of kind dispatch; it does not trust or reconstruct worker class
text, and does not count an escaped effect. The worker ABI and CMS authorization
are unchanged. The controlled-adapter source tests do not qualify a real child,
pending host-call settlement, natural reclaim or every supported deployment mode.
All new behavior remains a reviewable source proposal with native execution0;
normal floor/steward generation and the unreserved release boundary still apply.

> **ADDED 2026-12-18 (Campaign Studio GEN-02): the draft page keeps its generated
> search description.** `createDraftPage` accepts an optional `metaDescription`.
> A page's search settings belong to `publishing`, which imports `cms`, so the
> write goes through a host hook (`host/draftPageDescription.ts`) that
> `publishing` registers at boot. It fills an empty slot only: a page past draft,
> or one that already has a search-settings row, is left as it is, so a replay
> never replaces a person's edit. The surface returns what happened (`set`,
> `kept`, `none`, `unavailable`, `failed`); a refused description does not fail
> the page. The description is not part of the page's idempotency key. Test:
> `backend/typescript/test/gen02-draft-page-meta-description.test.ts`.

### Addition: a published sequence keeps what it planned (Campaign Studio LIF-14) — 2026-12-18

The generator drafts, per email, three subject lines, preview text, a call to
action and a delay in days. `createDraftCampaign` made one template and one draft
campaign per email and kept only the first subject line and the body, so a
sequence arrived as unrelated drafts with its timing and its other subject lines
gone.

- **The record.** Each draft campaign now carries `sequence`: its `position`, how
  many emails the sequence had (`of`), `delayDays`, every drafted `subjectLines`
  entry (the one in use included, repeats once, at most six), `previewText` and
  `ctaText`. It is built by `email/sequencePlan.ts` `sequenceStepOf`.
- **Nothing is repaired.** A delay that is not a whole number of days from 0 to
  365 is left out, not rounded or clamped. A value that is not text, is empty, or
  is past its limit is left out. An absent field means "the draft did not say".
- **Set once.** The plan is written when the campaign row is created. A replay or
  fork of the publish node returns the existing row and does not rewrite it. A
  campaign made on the email page or by the email agent has no plan.
- **It schedules nothing.** Every send is still started by a person through the
  review gate. The email page says so next to the plan.
- **The page.** A campaign's row shows "Email 2 of 3" and the planned timing, the
  drafted preview text and call to action, and the other drafted subject lines.
  While the campaign is a draft, "Use this subject" saves that line to the
  template through the ordinary template save (a new version, the version guard).

Not built: sending on the planned timing (a journey that waits between emails);
turning a published sequence into a `campaign-journeys` chain; using the drafted
preview text in the sent email; testing the subject lines against each other.

