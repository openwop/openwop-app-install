# ADR 0941 — Campaign Studio program and the canonical campaign

Status: implemented (P0–P5 built 2026-10-20; PRs merge in order through the release queue)
Date: 2026-10-19

Program: **Campaign Studio** (ADRs 0941–0962). This ADR is the program charter
and the data-model keystone; ADR 0942 (per-campaign autonomy policy) is the
governance keystone. Net-new program from David's 2026-10-19 request ("think big,
but root it in OpenWOP"; "all features must be grounded in existing architecture,
not hard-coded workarounds"). Not a MyndHyve port. **Extends** existing features;
it adds no toggle of its own.

## Context

The ask is a campaign studio that takes a real product to market end to end:
landing pages and funnels, ads with governed budgets, multivariate tests,
behaviour analytics, auto-selection of winners, creative generated from real
product assets, email/SMS/social, lead capture and grading, agency multi-client
operations, and human review wherever a campaign needs it. Every step runs as a
workflow with a named agent per node.

Most of the parts already ship, built by different programs at different times
(ADRs 0153–0160, 0200, 0236, 0267, 0351–0357, 0410, 0852, 0905, 0907, 0921–0934).
They do not share a spine. The word "campaign" names five different records, the
hub and the canvas both claim `/campaign-studio`, three toggles are labelled
"Campaign Studio", and the one entity that should anchor everything —
`MarketingCampaign` — does not exist until the **last** node of the orchestration
run. Building 21 more features on that floor would multiply the drift. This ADR
fixes the floor first.

## Boundaries audit (state on `origin/main` at `74d5f18bc`)

Paths under `backend/typescript/src/` unless they start with `frontend/`,
`docs/`, `packs/` or `examples/`.

**A. Five "campaign" concepts.**

| # | Record | Where | Keyed by | Link to the others |
|---|---|---|---|---|
| C1 | `MarketingCampaign` | `features/campaign-orchestration/types.ts:14-47`, store `campaign-orchestration:campaign` (`campaignService.ts:25`) | `tenant::uuid` | `briefId`, `assetIds` (media ids, `:37-39`), `budget`, `utm` |
| C2 | Canvas campaign doc (`canvas.campaign`) | `features/campaign-studio/artifactTypes.ts:49-58` (channels / funnel / `assets[]` as free text) | canvas id | **none** |
| C3 | Email send ("`Campaign`") | `features/email/emailService.ts:97-122` | `campaignId` (its own) | `sourceBriefId` only (`:110-113`) |
| C4 | Ad dispatch | `host/adsAdapter.ts:221-233` `AdDispatchRecord` | `idemKey` | `briefId?`, `campaignName?`; **no `orgId`** |
| C5 | Campaign-ops asset / change request | `features/campaign-ops/types.ts:39-43` (`campaignId?`), #5022 `ChangeRequest.campaignId?` | asset/request id | an unvalidated string |

Attribution joins on yet another key, `utm.campaign` (`campaign-brief/types.ts:64`, `:124`,
`features/campaign-intel/attribution.ts`). The campaign→project binding (ADR 0852
D1) derives from `metadata.campaignOrchestration.briefId`
(`features/campaign-orchestration/agentTools.ts:174`).

**B. The campaign is born last, and not atomically.** `finalizeFromBrief`
(`campaignService.ts:142-157`) runs as the orchestration's final node
(`orchestrationWorkflow.ts:69-77`). It does `getCampaignByBrief` — an O(tenant)
`listByPrefix` scan (`:113-116`) — then `put` with a `randomUUID()` id (`:147`).
Two concurrent finalizes produce two campaigns for one brief (TOCTOU), and no run
before `finalize` can name the campaign it belongs to, so no per-campaign policy,
budget cap or experiment can bind to a running workflow.

**C. The product is free text.** `CampaignBrief.productName/productDescription`
(`campaign-brief/types.ts:115-117`). The commerce catalog (ADR 0410,
`features/commerce/commerceService.ts:241-250`) already holds `productId`,
`orgId` and `imageAssetTokens` — the real product imagery creative needs — and a
delete hook (`features/commerce/productLifecycleSeam.ts:28`).

**D. Route and label collision.**
- `/campaign-studio` = the `campaigns` console hub
  (`frontend/react/src/features/campaigns/routes.tsx:26`).
- `/campaign-studio/:canvasId` = the ADR 0153 canvas editor
  (`frontend/react/src/features/campaign-studio/routes.tsx:15`; framework
  `editorPath: '/campaign-studio'`, `campaign-studio/definition.tsx:60`). Any new
  one-segment child (`/campaign-studio/autonomy`) is either shadowed by
  `:canvasId` or shadows a canvas id; `/campaign-studio/new` is already the canvas
  "new" path.
- Three toggles labelled "Campaign Studio": `campaign-orchestration`
  (`features/campaign-orchestration/feature.ts:49`), `campaign-studio`
  (canvas, `features/campaign-studio/feature.ts:29`), `campaigns`
  ("…console", `features/campaigns/feature.ts:27`).

**E. Parallel checkers, spend math, approval lanes, adapters, brand.**
- Compliance: `features/brand/scoring.ts`, packs `vendor.myndhyve.ads-policy` and
  `vendor.myndhyve.ads-creative-validate`, and the campaign-channels generate-node
  checks. ADR 0933 D1/D7 defines ONE `host/contentRules/` (not yet on `main`).
- Spend: `campaign-intel/pacing.ts` (band alerts only), `budgetPlanner.ts` (pure
  goal engine), `intelligence.ts` (suggestions). The only budget WRITE is
  `adsAdapter.updateBudget` behind the spend gate (`host/adsAdapter.ts:1414-1417`,
  ADR 0357). `host/workflowBudgets.ts` / `host/runBudgetService.ts` are model/run
  cost budgets — a different concept with the same word.
- Approvals: `PendingApproval` kinds (`host/approvalService.ts:40-66`, incl.
  `campaign-spend`, `content-publish`, `email-campaign-send`; #5022 adds
  `campaign-change-set`) and `core.approvalGate` interrupts
  (`bootstrap/nodes.ts:953-1062`). ADR 0068 already projects both into one
  inbox read-side (`host/reviewProjection.ts:1-19`).
- Destinations: ADR 0922 `DestinationAdapter` (`campaign-ops/types.ts:89-100`) vs
  `adsAdapter` per-platform strategies (`host/adsAdapter.ts:1277`).
- Brand: per-org kit `features/brand` vs host white-label `host/brandAssets.ts`.
- Experiments: one bucketing (`host/variantAssignment.ts:1-12`, consumed by
  `cms/pageExperimentsService.ts`, `funnels/funnelsService.ts`,
  `campaign-journeys/surface.ts:12-17`) but **three** experiment records:
  `PageExperiment` (`pageExperimentsService.ts:61`), funnel `StepExperiment`
  (`funnels/funnelsService.ts:62-70`), CDP journey holdout (ADR 0267).

**F. Enforcement holes the program must not build on.**
- `vendor.myndhyve.ads-publish-meta` publishes to Meta with `net.outbound` +
  `ctx.secrets.resolve` (`packs/vendor.myndhyve.ads-publish-meta/pack.json`
  `runtime.requires`, node `ads.publish.meta`), i.e. outside the `adsAdapter`
  spend gate.
- `examples/connection-packs/meta-ads/pack.json:53` declares `apiHosts` with no
  `adapterOnly`, so the generic `core.openwop.http.fetch` can be credentialed for
  Meta (the `adapterOnly` rule, `host/connectionInjection.ts:164-171`).

## Decision

### D1 — `MarketingCampaign` is the single source of truth

Every campaign-scoped record in the program keys on `MarketingCampaign.id`, and
the campaign carries `orgId` = the **client org** (ADR 0921 D1). Owner:
`features/campaign-orchestration` (store unchanged). The model grows additively:

```ts
interface MarketingCampaign {          // existing fields unchanged (types.ts:14-47)
  briefId?: string;                    // D2: optional — ops/imported campaigns need no brief
  productRefs?: Array<{ productId: string; role: 'primary' | 'secondary' }>; // ADR 0410, same orgId
  // funnelIds — corrected 2026-10-20: NOT stored here; the funnel holds campaignId (ADR 0948).
  autonomy?: { policyId: string; version: number };  // ADR 0942 binding (null ⇒ org default)
  goal?: CampaignGoal;                 // D2b; frozen into each run at start
  // NOT here: experiments, variant sets, assets, sends, dispatches, caps.
}
interface CampaignGoal {               // owned here; consumed by 0952 caps, 0956, 0960, 0961 (0961 D5 does not redefine it)
  outcome: { metric: 'conversions' | 'purchases' | 'revenue' | 'leads' | 'qualified_leads'
                   | 'roas' | 'cpa' | 'cpl'; target: number; by?: string };
  mediaBudget?: { totalMinor: number; currency: string; dailyCapMinor?: number }; // plan; 0952 enforces caps
  guardrails?: Array<{ metric: string; op: '<=' | '>='; value: number }>;         // 0949/0950 read these
  version: number;                     // bumped on every edit; the frozen copy names it
}
```

**Child records point at the campaign; the campaign does not hold their lists.**
Experiments (0949), variant sets (0946), destination assets (0922), email sends
(0905), ad dispatches (0907/0952), social posts (0953), spend caps (0952) each
carry `campaignId` and are owned by their feature. `MarketingCampaign.assetIds`
stays the media edge it is (ADR 0922 rejected widening it). A read projection
`GET …/campaigns/:id/links` fans out to the owners' org-gated reads (the ADR 0570
D3 read-back rule: a failed read is reported, never shown as "unlinked").

Every child write validates `campaign.orgId === child.orgId` (uniform 404 on
mismatch, the ADR 0921 D3 loader); a dangling `campaignId` is refused, not stored.

### D2 — The campaign exists before its first run

- Deterministic id: `cmp_` + base32(sha256(`tenant`, `briefId`)) for a briefed
  campaign; `cmp_` + uuid for a brief-less one. A brief index row
  (`campaign-orchestration:brief-index`, `putIfAbsent`) replaces the
  `getCampaignByBrief` scan.
- `ensureDraftCampaign(brief)` runs at **ignition** (`runOrchestrationRunTool`,
  `agentTools.ts:147-176`, before `startWorkflowRun`), not at `finalize`.
  `finalize` becomes an update of that row. Concurrency: `putIfAbsent` on the
  index; the loser reads the winner.
- **Run stamp:** the host-written `campaignOrchestration` block (already
  caller-stripped, `host/runDispatch.ts:94-104`) gains `campaignId` and `orgId`.
  `briefId` stays for ADR 0852's project binding. Every Campaign Studio run is
  started by a feature service or tool that writes this block; a run without it
  is not a campaign run and no campaign policy applies to it.

### D2b — The campaign run tag, the run index and the frozen goal

- **Run tag.** The ADR 0941 run tag is the host-written block above:
  `campaignOrchestration = {campaignId, orgId, briefId?, goalVersion, role?}`, where
  `role` is `'spine' | 'stage' | 'optimizer' | 'report'` (set by the launching
  service; 0960 shows it, 0961 sets it; a fork is recognised by its `forkMode`). It is in
  `CAMPAIGN_ATTRIBUTION_KEYS`, so it is stripped from caller metadata
  (`host/runDispatch.ts:94-104`). Only campaign services and tools write it,
  through one helper (`stampCampaignRun`), and `:fork` copies it verbatim. That
  makes it non-spoofable. Every campaign-scoped read (0960 cockpit, 0942 policy,
  0952 caps) trusts **only** this tag, never a `campaignId` argument.
- **One tag, not several.** Program ADRs name this block "the run tag" and read
  the client from its `orgId`. They add no second campaign stamp (0960 D2 and 0961
  D4 use this one). ADR 0921's `openwop-app.campaignOps` client stamp
  (`bindRunToClient`) stays for client-scoped runs that belong to no campaign
  (campaign-ops change sets, MCP reads before a campaign is named). Where both
  are present they must name the same org, or the run is refused `wrong_client`.
- **Per-campaign run index.** `campaign-orchestration:run-index`, keyed
  `tenant::campaignId::startedAt::runId`, is written by the same helper at run
  creation (`putIfAbsent`; a fork writes its own row with `forkOf`). It is a
  point-lookup prefix, never a tenant scan, and it is what 0960 lists. It is
  cleared with the campaign by the ADR 0852 delete hook.
- **Frozen goal.** A run-start contributor stamps
  `run.metadata.campaignGoal` (a copy of `CampaignGoal` at that version), added to
  `RESERVED_RUN_METADATA_KEYS` (`host/runDispatch.ts:81`). It contributes nothing
  when `derivedFromRun`, and a child run copies its parent's goal. A goal edit
  affects only runs started after it, the same rule as the ADR 0942 policy stamp.

> **Corrected 2026-10-20 (P0 build, `/architect` review).** The code proved four
> details of D2/D2b wrong or underspecified:
> 1. **The race arbiter is the campaign row, not the index.** The id is derived
>    from (tenant, brief), so `campaigns.putIfAbsent` on that row decides the race
>    and the loser reads the winner. The brief index is then an idempotent `put`
>    of a value every caller computes identically. A crash between the two writes
>    self-heals: `getCampaignByBrief` also probes the derived id.
> 2. **Pre-0941 rows are indexed once per tenant.** The first index miss scans
>    the tenant's campaigns one time, writes an index row per brief and then a
>    marker row; after the marker a miss is authoritative. The live TOCTOU defect
>    means a brief can already have two campaigns; the backfill picks the oldest
>    (then the smaller id), deterministically. A row with no `ignitedAt` was
>    finalized when it was created, so finalizing it is a re-finalize.
> 3. **The run index is written by a post-insert hook, not by `stampCampaignRun`.**
>    The helper only composes the tag; the run id does not exist yet when it
>    runs, and `:fork` (core) and sub-workflow children never call it. A new core
>    seam, `registerRunInsertedHook` (`host/runInsert.ts`), fires after every
>    insert through `insertRunWithStartContext`, so starts, forks and children
>    all land in the index without core importing the feature. A fork row carries
>    `forkOf`, a child row `parentRunId`.
> 4. **Children inherit the tag and the frozen goal.** A sub-workflow child is
>    built fresh, so without this a channel child of the spine would leave the
>    campaign and escape its 0942 policy. A second seam,
>    `registerInheritedRunMetadataKey` (`host/inheritedRunMetadata.ts`), copies
>    registered host-written keys verbatim from the parent row. The goal
>    contributor stamps only when the campaign's goal version still equals the
>    tag's `goalVersion` (0 = no goal), so a child, or a run started while the
>    goal was being edited, never acquires a goal its parent was not started under.
>
> Also: `setCampaignGoal` assigns the goal version itself (previous + 1, and a
> cleared goal keeps a `goalVersionFloor`), so a version a run names is never
> reused. `readCampaignRunTag` is the one reader and throws `wrong_client` when
> the ADR 0921 client stamp names another org. Standalone channel runs started by
> `campaign-channels.generate` still carry only the `campaignChannel` block
> (campaign-orchestration imports campaign-channels, so the reverse import would
> cycle); P2 tags them through the back-link work.

### D3 — Product link to the commerce catalog

`productRefs` names catalog products of the **same org**; validated through
`ctx.features.commerce` reads, never by copying product fields. Brief free text
stays as a description. `onProductDeleted` (`productLifecycleSeam.ts:28`)
detaches the ref and flags the campaign `needs_attention` (no cascade delete of a
campaign). ADR 0945 owns how creative uses `imageAssetTokens`.

> **Corrected 2026-10-20 (P1 build, `/architect` review).**
> - `needs_attention` is a flag list, `MarketingCampaign.attention[]`
>   (`{reason:'product_deleted', productId, at}`, deduped, at most 20), not a
>   `status` value: status is the campaign's lifecycle, the flag is the system
>   asking for a person. A person clears it with `PATCH {attention: []}`.
> - The product-delete hook is a point lookup through a reverse index
>   (`campaign-orchestration:product-ref`, `tenant::productId::campaignId`). Its
>   rows are written before the campaign write and removed after, so a crash
>   leaves an extra row (the hook re-checks and prunes it), never a missing one.
> - **Every** writer of a campaign row now goes through one compare-and-swap
>   mutator (`mutateCampaign`). Before P1 every writer did read → put, so a rename
>   racing the product-delete hook could silently drop the flag. A CAS on the new
>   writers alone would have protected nothing.
> - **No `funnelIds` on the campaign** (agreed with ADR 0948, 2026-10-20). D1
>   listed `funnelIds?` "(owner: funnels)" while also saying children point up and
>   the campaign holds no child lists; two stored copies of one edge would drift.
>   The edge is the funnel's own `campaignId` (ADR 0948 P0), validated through
>   `assertCampaignRef`, and ADR 0948 adds the `funnels` section to the links read
>   through its `listFunnelsForCampaign` seam.
> - `autonomy` is typed but written only by ADR 0942. `briefId` stays required
>   until a brief-less creator exists (ADR 0959 or 0962); `cmp_`+uuid is that
>   creator's id rule.
> - The links read gates each section on its SOURCE feature (ADR 0820 G11):
>   commerce off → `products: unavailable`. It returns display fields only, never
>   product cost, inventory or download tokens. A product in another org reads
>   as `missing`, so the projection cannot be used to probe another client.

> **Corrected 2026-10-20 (P2 build, `/architect` review).**
> - **The plan link is a row, not a doc field.** P2 said "canvas doc `campaignId`
>   (validator + AJV + pack + agent tool together)". The canvas state is written by
>   six lanes (editor save, collab, restore, seed, the agent tool, the run lane)
>   through a synchronous validator (`features/canvasEditorRoutes.ts:73`), so a doc
>   field could only be shape-checked: "a dangling id is refused" would have been
>   false on five of the six lanes. The link is instead a campaign-studio-owned row
>   (`campaign-studio:plan-link`, plus a by-campaign index) written by ONE route,
>   `PUT …/campaign-studio/orgs/:orgId/canvases/:canvasId/campaign`. It requires
>   canvas write access and `workspace:write` on the path org. When the plan is
>   project-owned, the project must be in that org (a canvas has no `orgId` of its
>   own). Canvas delete and campaign delete clear it. No pack or AJV change was
>   needed, so the ADR 0570 lockstep rule does not apply.
> - **One seam for every writer:** `host/campaignRefs.ts`. `assertCampaignRef`
>   refuses a missing or other-org campaign with the same 404 and fails closed with
>   no resolver registered. The pure tag reader moved there beside the key's strip
>   list, so the ads adapter (core) reads the run tag without importing the feature.
> - **The ads and email back-links never come from an argument.** They come from
>   the publishing run's tag (`campaignForRun`), else from the brief through the
>   campaign owner (Q4: back-filled where the brief resolves). Rows written before
>   P2 read back by the campaign's brief and are flagged `legacy` in the links read.
> - Standalone channel runs now carry the run tag (role `stage`) when their brief
>   has a campaign (`CO941WF-2`).

### D4 — One owner per duplicated concept

| Concept | Single owner | Others become | Migration step |
|---|---|---|---|
| Campaign | `MarketingCampaign` (C1) | C2 canvas = the campaign's **plan document** (`campaignId?` on the doc); C3 = "email send" with `marketingCampaignId`; C4 dispatch gains `campaignId` + `orgId`; C5 `campaignId` validated | P2 (below) |
| Content/compliance checks | `host/contentRules/` (ADR 0933) | brand scoring, `ads-policy`, `ads-creative-validate`, channel checks become ruleSets or thin pack wrappers calling it | 0946 D5 (P2) extends 0933 D7 with `ruleSet:'channel-policy'`; no fifth checker |
| Spend writes | `adsAdapter` (the chokepoint) | pacing/planner/intelligence stay pure read models; reallocation = apply through the spend gate (ADR 0357) | 0952 adds caps + auto-pause at the same chokepoint |
| "Budget" word | media budget = `campaign.budget` + 0952 caps | `workflowBudgets`/`runBudgetService` renamed "run budget" in UI copy only | glossary |
| Approvals | the two existing lanes, one projection (ADR 0068) | no third lane; ADR 0942 owns the bridge | 0942 |
| Destinations | ADR 0922 `DestinationAdapter` | the ads destination **wraps** `adsAdapter`; never a second ads client | 0952 P0 |
| Brand | per-org `features/brand` by `campaign.brandId` | `host/brandAssets.ts` is never used for client creative | ratchet test in P4 |
| Experiments | ADR 0949's one record over `variantAssignment` | `PageExperiment`, `StepExperiment`, journey holdout become adapters | 0949 |
| Ads egress | `adsAdapter` + `adapterOnly` connection packs | `vendor.myndhyve.ads-publish-*` are refused in campaign chains until they call `ctx.ads` | P4 (below) |
| Agent memory | per **client org** (David, 2026-10-18) | never per agency | 0944 |

### D5 — Routes and labels

> **ADDED 2026-11-20 (ADR 1154 D9).** The guided workspace uses
> `/campaign-studio/campaigns/:campaignId/:step`, inside this rule. Its "Plan"
> step keeps the D8 meaning: it centres on the plan canvas.

- `/campaign-studio` stays the hub. **No new one-segment child** of
  `/campaign-studio`. New surfaces are two segments or more:
  `/campaign-studio/campaigns/:campaignId/*` (campaign detail; the 0960 cockpit
  lives here) and `/campaign-studio/clients/:orgId/*` (agency views).
- The canvas editor moves to `/campaign-studio/plans/:canvasId`
  (`editorPath: '/campaign-studio/plans'`); `/campaign-studio/:canvasId` stays as a
  redirect that accepts only canvas-id shapes and `new`. A route-table test
  asserts the only one-segment child is that redirect.
- **Toggle rule for the program.** A new capability inside an existing feature is
  a **sub-toggle**: an `extraToggleDefaults` entry of the parent feature with id
  `<parent>.<capability>` (precedents `creative-video.t2v`, `app-builder.deploy`,
  `service-desk.widget`). A sub-toggle carries no `dependsOn`, because ADR 0194's
  `dependsOn` is declared per `BackendFeature`. Its consumer checks the parent and
  any other required toggle in code (an AND-gate). Only a new feature package
  gets a new top-level kebab id with `dependsOn`. Existing kebab sub-toggles
  (`campaign-ops-client-portal`, `analytics-visitor-identity`,
  `email-approval-gate`) keep their ids.
- **Which parent.** Campaign-scoped work extends `campaign-orchestration`, the owner
  of `MarketingCampaign` (this ADR, 0942's campaign override, 0946, 0960, 0962).
  Client-scoped configuration extends `campaign-ops`, the owner of `ClientAccount`
  (ADR 0921): 0942's client default, 0943's agent bindings, 0944's client memory,
  0957, 0958. The split follows the record each feature owns, so it is coherent.
- Toggle **ids stay**: `campaigns`, `campaign-studio`, `campaign-orchestration`,
  `campaign-brief`, `campaign-channels`, `campaign-intel`, `campaign-connectors`,
  `campaign-journeys`, `campaign-ops`, `campaign-ops-client-portal`,
  `email-approval-gate`, `creative-briefs`, `brand`, `funnels`, `cms`. Only
  display labels change: `campaigns` → "Campaign Studio", `campaign-orchestration`
  → "Campaign Studio — orchestration", `campaign-studio` → "Campaign plans
  (canvas)" (4 locales).

> **Corrected 2026-10-20 (P3 build, `/architect` + `/ux-review`).**
> - The campaign detail's wayfinding parent is `/campaigns`, not `/campaign-studio`:
>   the hub is gated by the separate `campaigns` toggle (default OFF), so a back
>   link to it could land on a disabled page; `/campaigns` is reachable whenever
>   `campaign-orchestration` is on.
> - The redirect accepts `new` or `canvas-<id>` (the shape `host/canvasSurface.ts`
>   mints) and nothing else, so it can never swallow a reserved word.
> - Toggle display labels are server strings (`toggleDefault.label`, English
>   only); "4 locales" applies to the new page copy, not to the toggle labels. The
>   nav copy (`Campaign Studio` console, `Campaigns` list) was already right.

> **Corrected 2026-10-20 (P4 build, `/architect` review).**
> - **`adapterOnly` cannot be written into the four ads connection packs.** The
>   RFC 0095 manifest's `provider` object is closed
>   (`schemas/connection-pack-manifest.schema.json`, `additionalProperties: false`)
>   and has no such field, so the pack edit P4 named would have been a wire change.
>   Verified first, as P4 asked: `adapterOnly` is read only by the generic
>   credential injection (`host/connectionInjection.ts` `matchAllowedProvider`);
>   the ads adapter's `brokeredPost` / `brokeredFetch` never read it. So the flag
>   is a **host policy**: `host/governedWriteProviders.ts` names the four
>   ad-platform providers, and `connectionPackLoader.toProviderManifest` marks
>   them `adapterOnly` and drops `core.openwop.http` from their advertised
>   consumers. A portable `adapterOnly` would be an optional RFC 0095 revision;
>   it is recorded here and not authored.
> - **The ratchets pin the shipped corpus only.** A tenant-authored workflow or a
>   registry-installed chain can still place `ads.publish.*` or
>   `get-app-identity` in a campaign run. Refusing that at run time is ADR 0942
>   D6, so the two defect rows below stay open for the runtime half.

> **Corrected 2026-10-20 (P5 build, `/architect` review).** The matrix row 3
> said `getCampaign({campaignId})` and `.links({campaignId})`. Both campaign-scoped
> reads now take NO id: `campaignContext({})` and `links({})` resolve from the
> calling run's tag only (D2b), and return typed `not_a_campaign_run` /
> `campaign_not_found` / `wrong_client` instead of an empty campaign. The
> id-taking `getCampaign` / `attachAssets` refuse another client's campaign in a
> tagged run; an untagged run stays tenant-trusted as before. The node returns
> the goal FROZEN on the run, never the live one. The Strategist's read tool
> (`openwop:campaign-orchestration.get-campaign`) is pack-allowlisted, not part of
> the ADR 0315 default baseline, and has its LLM-EXCHANGE-AUDIT row.

### D6 — The program's differentiator, concretely

Positioning: *you see and sign off on every change; automation runs inside limits
you set; every decision can be replayed.* Each program ADR must name which of
these it uses and which competitor gap it closes (brief § Competitive scan):

| OpenWOP primitive (existing) | What it gives a campaign | Competitor gap it closes |
|---|---|---|
| Durable runs + `:fork` + replay (`routes/runs.ts`, `executor/forkInterrupts.ts`, `executor/replayDivergence.ts`, `executor/sideEffects.ts`) | "Why did this variant win / this budget move?" answered by replaying the run that decided it, with the policy it ran under (ADR 0942 stamp) | Meta Advantage+ silent swaps; Unbounce Smart Traffic and Braze "hard to trace"; Google "transparency without control". n8n has per-tool HITL but no replay. |
| A named, governed agent per node (`executor/agentRegistry.ts`, roster, ADR 0163 chain packs, sub-chains, ADR 0311 stacks) | Strategist → Creative Director → Media Buyer as accountable nodes with evals (ADR 0889), not a generic "AI step" | GHL AI step (60 s, free text), HubSpot "Run Agent" beta |
| Role-routed human gates inside runs (`approvalService`, `approverResolution`, `approvalSla`, `approvalDelegations`, `core.approvalGate`) | HITL dialled per campaign and per risk (ADR 0942) | Ziflow/Workfront gate assets, Klaviyo/Braze have one approve button; GHL Agent Studio has no approval node |
| Agency = `ws:` workspace, client = org (ADR 0921) | Per-client brand, connections, memory, spend caps and approvers in one control plane | No incumbent isolates agents/memory/brand/spend per client |
| Open protocol + MCP server/client | Campaign operations callable by outside agents under the same gates (ADR 0962) | Competitors use MCP only as an outbound data door |
| Honesty invariants (CLAUDE.md lanes) | Typed failure, closed-world validation, verified read-back (ADR 0925), real-product fidelity checks (ADR 0945) | Nobody verifies generated creative against the catalog product; no vendor auto-promotes with an audit trail |

### D7 — Program dependency tiers

| Tier | ADRs | Depends on |
|---|---|---|
| 0 — foundations | **0941** canonical campaign · **0942** autonomy policy · 0943 agent team + node assignment · 0944 client-scoped memory | 0921, 0852, 0410, 0036, 0068 |
| 1 — creative + pages | 0945 product-grounded creative + fidelity · 0946 variant factory · 0947 proofing + staged review · 0948 funnel builder + blueprints | Tier 0, 0933, 0410, 0411, 0924 |
| 2 — channels | 0952 paid media + spend control · 0953 social publishing · 0955 lifecycle journeys · 0954 lead intelligence | Tier 0–1, 0907, 0905, 0267 |
| 3 — measure + optimize | 0949 experimentation engine · 0950 governed auto-promotion · 0951 consent-gated behaviour analytics · 0956 attribution + incrementality | Tier 0–2, 0236, 0099 |
| 4 — agency scale | 0958 vendor/guest collaboration · 0957 client reporting + portal · 0959 playbooks + governed rollout | Tier 0–3, 0924, 0934 |
| 5 — capstone | 0960 command center · 0961 brief-to-launch autopilot · 0962 open agent interface (MCP/A2A) | everything above |

**Rule:** within a tier, ADRs are listed in build order. An ADR may depend only on
an ADR in an earlier tier or earlier in its own tier. A reference to a later ADR
is written "integrates with, not depends on": the earlier ADR ships without it
and gains the integration when the later one lands. Program review applied this
rule: 0947→0958, 0948→0949/0954/0955, 0942→0943/0945, 0950→0960, 0952→0956/0960,
0953→0956, 0955→0949/0950/0954 (0955's experiments waiting on 0949 is the known
soft dependency), and 0960→0961 are integrations. Tier 2 was reordered so 0954
follows 0955 (0954 uses 0955's eligibility function and inbound SMS); Tier 3 so
0951 follows 0949 (it files hypotheses into 0949's backlog); Tier 4 so 0957
follows 0958 (its portal identity is 0958's collaborator).

Hard sequencing: **nothing that creates an external effect (0948 publish, Tiers
2–3) ships before 0942 P3** (chokepoints consult the policy); 0950 needs 0949;
0961 needs 0943 + 0942 + one channel per lane.

### D8 — Glossary (binding on every program ADR and UI string)

- **Agency** — a shared `ws:` workspace (tenant); its root org is the agency's house account.
- **Client** — a non-root org in the agency workspace (ADR 0921). The isolation key.
- **Campaign** — a `MarketingCampaign` row: one client, one goal, one autonomy policy.
- **Plan** — the canvas document (ADR 0153) describing a campaign; not the campaign.
- **Email send** — a `features/email` `Campaign` row (the code name stays).
- **Variant set** — the concept-diverse group of creative/copy/page variants made together for one experiment (ADR 0946).
- **Action class** — a dotted id for an effect a campaign can cause (`ads.budget`, `email.campaign-send`), the ADR 0036/0028 namespace (ADR 0942).
- **Gate** — the point where a campaign's autonomy policy decides an action class's outcome: auto, notify-after, approve, or blocked (ADR 0942).
- **Playbook** — a versioned chain pack (or stack template) that instantiates a campaign for a client, rolled out under change control (ADR 0959).
- **Media budget** — money spent on platforms (campaign budget + caps). **Run budget** — model/compute cost of runs. Never one word for both.
- **Member** — one item of a variant set (copy, image, video, landing page or email), bound to a concept and a channel (ADR 0946). Never called an "asset".
- **Run tag** — the host-written `campaignOrchestration` block on a campaign run (D2b): `{campaignId, orgId, briefId?, goalVersion, role?}`. The one source of "which campaign and client is this run for".
- **CampaignGoal** — the campaign's outcome target, media budget and guardrails (D1), frozen into each run as `campaignGoal` (D2b).
- **External collaborator** — a vendor, freelancer or client stakeholder (ADR 0958): an ordinary user of their own home tenant holding per-resource grants, or a grant-backed sharing link. Never a member of the agency workspace and never a new principal kind.
- **Agent roles** — exactly ADR 0943 D1's ten: Strategist, Creative Director, Copywriter, Media Buyer, CRO Analyst, Lifecycle Marketer, Lead Qualifier, Compliance Reviewer, Reporting Analyst, Producer.

### D9 — Program-level wire facts

- **One wire-RFC dependency.** The chain-pack manifest schema is closed and has
  **no `agent` field** (`schemas/workflow-chain-pack-manifest.schema.json`), so a
  chain node cannot declare its named agent portably. v1 binds agents host-side
  after expansion (ADR 0943), which is host-only and frozen at run start. Making
  the binding portable needs an **RFC 0013 revision in `../openwop` via `/prd`**.
  It is the program's only wire-RFC dependency, and it gates nothing in v1.
  This ADR owns it; ADRs 0943 and 0961 cite it.
- **RFC positions across the program.** Every program ADR is a host extension.
  Beyond the one recommended RFC above: 0942's portable `actionClass` on
  `PackNode` is optional and not recommended; 0945's `referenceImages`/`seedImage`
  on the generator capabilities (the ADR 0411 P4 item) and 0959's slot marker or
  new RFC 0098 `ExportKind` are optional, deferred until a portable pack or a
  second host needs them; 0958 flags a conditional RFC only if an external person
  must resolve a run interrupt as themselves on the wire; 0962's A2A phase (P4)
  may need an RFC and is not built without `/prd`.
- **Sub-chain nesting has already landed**: RFC 0133 (workflow-chain composition)
  has been **Accepted** since 2026-07-23 (`../openwop/RFCS/0133-workflow-chain-composition.md:7-10`).
  The CLAUDE.md paragraph that calls nesting an unexpressed "additive RFC 0013
  extension" is stale. Program ADRs use nested chains (playbooks 0959, autopilot
  0961) without a new RFC. The lead corrects CLAUDE.md, not this ADR.
- **Two separate surfaces, not one.** The ADR 0926 operator inbox (cross-client
  campaign-ops change sets) and the ADR 0960 cockpit's Command tab (live run graph
  per campaign) stay separate. Both read the ADR 0068 review projection; neither
  owns approval state.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | No new package. Extends `features/campaign-orchestration` (model, ignition, links projection), `features/campaign-studio` (doc field, route move), `features/email`, `host/adsAdapter.ts`, `features/campaign-ops` (validation). Core edit: one key added to the host-written attribution block. |
| 2 | Toggle | **None new.** All ids in D5 stay stable; labels change only. |
| 3 | Workflow surface | `ctx.features['campaign-orchestration'].getCampaign({campaignId})` and `.links({campaignId})`, org-checked against the run stamp (ADR 0921 D3 style). |
| 4 | Node pack | `feature.campaign-orchestration.nodes.campaign-context` (role `read`): resolves the run's campaign, product refs and policy summary for downstream nodes. Pack version bump + registry republish. |
| 5 | Envelopes | None. |
| 6 | Agent pack | The Campaign Strategist (`vendor.openwop-app.campaign-orchestration.agents`) gains read tool `campaign-orchestration.get-campaign` (read before write; ADR 0308 `registerFeatureAgentTool`, sharing the route's access predicate). |
| 7 | Public surface | None. |
| 8 | RBAC | Unchanged predicates: read `workspace:read`, write `workspace:write` on the campaign's client org; child links validated same-org; uniform 404. |
| 9 | Replay / fork | The stamp's `campaignId` is host-written, reserved from callers, copied verbatim on `:fork`; `ensureDraftCampaign` is outside the run (no replay effect). |
| 10 | Frontend | D5 routes; campaign detail page shell at `/campaign-studio/campaigns/:campaignId`; links panel; product picker over the commerce catalog. 4-locale i18n. |

## RFC verdict

**Host extension, no RFC.** Every change is a host store, a host-written run
metadata key, or a route under `/v1/host/openwop-app/*`. Nothing is advertised.
Program-wide: the only wire dependency is the optional RFC 0013 revision for a
portable node→agent binding (D9). It does not block v1.

## Phased plan

| Phase | Scope | Exit criteria |
|---|---|---|
| **P0** | Deterministic id + brief index; `ensureDraftCampaign` at ignition; `finalize` → update; run tag via `stampCampaignRun`; per-campaign run index; `CampaignGoal` + frozen `campaignGoal` stamp | Route test: two concurrent ignitions produce one campaign; the run tag names it; a caller-supplied tag or goal is stripped; the index lists the run without a tenant scan |
| P1 | `productRefs`, `goal`, `autonomy` fields (funnels: see the P1 correction); same-org validation; product-delete hook; `GET …/links` projection | Wrong-org product ref → 404; deleted product → `needs_attention`; links shows a failed read as failed |
| P2 | Back-links: email `marketingCampaignId`; `AdDispatchRecord.{campaignId, orgId}` (reads fall back to `briefId`); canvas doc `campaignId` (validator + AJV + pack + agent tool together, the ADR 0570 rule); `CampaignAsset.campaignId` / `ChangeRequest.campaignId` validated | A dangling id is refused at every writer; legacy rows read back |
| P3 | Frontend: route rule + canvas move + redirect; label renames; detail shell; product picker | Route-table test; `npm run build`; 4 locales |
| P4 | Consolidation guards: ratchet tests that campaign chains contain no `vendor.myndhyve.ads-publish-*` node and no `host/brandAssets` read; `adapterOnly` on the four ads connection packs (verify the injection path first) | Sabotage-witnessed red for each ratchet |
| P5 | `ctx` surface, `campaign-context` node, Strategist read tool, prompt-catalog parity test | `promptCatalogParity` green; agent reads before it plans |

## Alternatives weighed

- **Make the canvas doc the campaign.** It already has channels/funnel/assets.
  Rejected: free text, no org-scoped child records, no versions of record; a plan
  is a view of intent, not the system of record.
- **A new `campaign-studio-core` entity.** Rejected: a sixth campaign concept;
  ADR 0922 and 0852 already chose `MarketingCampaign`.
- **Campaign holds child id lists.** Rejected: every owner would need a CAS on
  the campaign row to link; drift-prone hand-kept lists. Children point up.
- **Keep the campaign born at finalize.** Rejected: nothing in a running workflow
  can bind to it, which defeats per-campaign policy (0942), caps (0952) and
  experiments (0949).

## PRD-vs-architecture corrections

1. "Campaign studio" in the ask is a product, not a feature id: it maps onto
   existing toggles, and the name moves to the console label.
2. ADR 0158's "one campaign per brief, created at finalize" — **corrected**: one
   campaign per brief still holds, but it is created at ignition (D2). ADR 0158
   needs an inline correction note when P0 lands.
3. "Manage email campaigns" = email **sends** linked to a campaign, not a second
   campaign entity.

## Open questions

1. **(David)** Naming: may the canvas toggle's label become "Campaign plans" and
   the console take the "Campaign Studio" name?
2. **(David)** May a campaign exist without a brief (agency ops, imported
   campaigns)? Proposed: yes, `briefId` optional.
3. Multi-product campaigns: is `productRefs` with one `primary` enough, or does
   0946 need per-variant product binding? Proposed: per-variant in 0946.
4. `AdDispatchRecord` has no `orgId` today — back-fill from the brief's org, or
   leave legacy rows tenant-only and exclude them from client views? Proposed:
   back-fill where the brief resolves; exclude the rest.
5. Should `utm_campaign` values be minted from `campaignId` going forward
   (attribution stops depending on operator-typed strings)? Proposed: yes, in 0956.
6. ~~No `/architect` review has been invoked on this ADR yet.~~ Invoked per phase from 2026-10-20 (P0 findings folded into the D2b correction note).

## Owner decisions recorded

Decided by David on 2026-10-19 (all five recommended defaults approved). They unblock Tier 0.

| # | Decision | Recorded in |
|---|---|---|
| 1 | New clients start at **Guarded** ($500 / $2,000 daily spend, 50,000 audience thresholds); above Guarded needs passing evals | 0942 Q1, 0961 Q1 |
| 2 | Each client org settles through **its own Stripe Connect seller**; client checkouts refuse to publish until onboarded | 0948 Q1 |
| 3 | **CRM contacts are bound to their client org** app-wide before any agency pilot | 0954 Q1 |
| 4 | Autopilot **never launches or raises paid spend without client approval** unless the client opts in per campaign | 0961 Q2 |
| 5 | A run started by an outside agent over MCP **never causes an external effect without a named person** (a D10 floor) | 0942 Q7, 0962 Q1 |

## Corrections requested in other ADRs

Program ADRs found statements in ADRs outside 0941–0962 that this program
overturns. The owners apply each correction as an inline note when the program
phase lands. ADR 0924 belongs to a0, so this program does not edit it.

- **ADR 0924 D4** — `ClientAccount.approvalPolicy` becomes the `ApproverSpec` of the
  client's `campaign.change-set.apply` rule. Why: one per-client approval setting,
  not a second store beside the autonomy policy. Program ADR: 0942 D9.
- **ADR 0924 D5** — the separate `ClientApprover` token store is replaced by an ADR
  0958 `client-stakeholder` collaborator with a `decide` grant, reached through a
  grant-backed sharing link. Why: ADR 0448 D3 allows one home for link-shaped
  capabilities (sharing resolvers), and e-sign already lives there. Program ADRs:
  0958 D3, 0957 D5, 0947 D6.
- **ADR 0926** — its operator inbox and the ADR 0960 Command tab stay separate
  surfaces; 0926's copy denylist applies to the inbox only, and the inbox links to
  the Command tab. The "Campaigns needing you" home tile is one tile, owned by 0926.
  Why: the inbox is plain-language and cross-client, the cockpit is a per-campaign
  run view; both read the ADR 0068 projection. Program ADRs: 0960 D7, 0941 D9.
- **ADR 0158** — "one campaign per brief, created at finalize" becomes "created at
  ignition, updated at finalize". Why: no running workflow could bind to a campaign
  that does not exist yet. Program ADR: 0941 D2.
- **ADR 0294 Phase 6** — "the surface exposes NO publish verb" becomes "no chat tool
  and no `ctx.funnels` method can publish; a gate-only chain node can". Why:
  blueprint chains publish behind the 0942 gate. Program ADR: 0948 D3, Q6.
- **ADR 0297 (FM-8a)** — the deferral of webinar funnels is lifted: its revisit
  trigger ("a funnel-step kind + scheduler jobs + journey chains, no new engine")
  is met. Program ADR: 0948 D4, Q2.
- **ADR 0166** — "live social dispatch is RFC-gated" is stale; outbound posting rides
  Accepted RFCs 0045/0046/0047/0079/0095, as ADR 0167 showed for ads. Program ADR:
  0953 S1, D6.
- **ADR 0357 §3** — the promised "pause" recommendations and applied/skipped
  stamp-back were never built. Program ADR: 0952 P3 delivers both (D1, D3).
- **ADR 0905 D3** — the send-approval pin becomes a variant-set pin
  `{variantId → (templateVersion, contentHash)}` for email experiments. Program ADR:
  0955 D6.
- **ADR 0907** — the `meta-ads` connection pack authorizes against Graph `v19.0`
  while the adapter calls `v25.0`; filed against 0907, not fixed by the program.
  Program ADR: 0952 P7.
- **ADR 0236 / ADR 0294 P4** — the page and funnel-step `significant` flag is a
  fixed-horizon z-test read on every request (peeking). It gains warnings in 0949 P0
  and is replaced by 0949's engine. Program ADR: 0949 E-1.
- **CLAUDE.md** (not an ADR, owned by the lead) — sub-chain nesting and produced
  variables are expressed by RFC 0133 (Accepted 2026-07-23). Program ADRs: 0941 D9,
  0959, 0961.

## Defects found while writing the program

Live defects on `main`, found by program ADRs. Severity is **high** when money,
consent or authorization fails open.

| Defect | Where | Owning ADR | Severity |
|---|---|---|---|
| Ads spend gate fails open: a governance-policy read error is "treated as unset" and the live write proceeds | `host/adsAdapter.ts:348` | 0952 (P2) | high |
| Ads audience gate fails open the same way | `host/adsAdapter.ts:1320` | 0952 (P2) | high |
| `vendor.myndhyve.ads-publish-meta` publishes to Meta with `net.outbound` + `ctx.secrets.resolve`, outside the adsAdapter spend gate | `packs/vendor.myndhyve.ads-publish-meta/pack.json` | 0941 P4 (shipped chains: ratchet, **done**), 0942 D6 (runtime refusal: **open**) | high |
| `meta-ads` connection pack declares `apiHosts` without `adapterOnly`, so the generic `http.fetch` can be credentialed for Meta | `examples/connection-packs/meta-ads/pack.json:53` | 0941 P4 — **fixed** (host policy, all four ad packs; witnessed) | high |
| Consent toggle OFF makes `isAllowed` permit every non-strict category | `features/consent/consentService.ts:908-909` | 0951, 0955 | high |
| `marketing.sms` is not strict opt-in (only WhatsApp is) | `features/consent/consentService.ts:56` | 0955 (J3) | high |
| The generic `sms-send` node ignores consent and STOP; the adapter checks only the idempotency ledger | `packs/core.openwop.integration/index.mjs:184-193`, `host/smsAdapter.ts:47-108` | 0955 (J4) | high |
| An MCP caller can approve its own run's gate when the gate names no approver | `host/mcpSemantics.ts:282-323` | 0942 D10, 0962 D4 | high |
| Public funnel checkout accepts any active product as an order bump | `features/commerce/routes.ts:539-543` | 0948 (F3) | high |
| A client org's funnel checkout settles to the agency's Connect account (settlement keyed by tenant) | `features/commerce-connect/storefrontSettlement.ts:94` | 0948 (F5, D8) | high |
| Contacts are tenant-scoped, so every agency operator with CRM read sees every client's leads | `features/crm/contactsService.ts:79-120, 823` | 0954 (L1), blocker handed to 0941 + accessControl owner | high |
| Suppression is email-keyed and tenant-wide: one client's bounce suppresses another's | `features/crm/suppressionService.ts:113, 155` | 0955 (J2) | medium |
| Journey enrollment carries no client, so a client-A run can act on any contact | ADR 0222 enrollment key | 0955 (J9) | high |
| `promoteExperiment` reads no results: any running arm can be promoted, at 100%, at once | `features/cms/pageExperimentsService.ts:436-510` (`:446`) | 0949, 0950 | medium |
| A/B `significant` flag is a fixed-horizon z-test computed on every read (peeking); no SRM check | `pageExperimentsService.ts:602-612`, `features/funnels/funnelStats.ts:242-249` | 0949 (E-1, E-4) | medium |
| Funnel step results read only the newest 50,000 tenant events, silently | `features/funnels/funnelStats.ts:226` | 0949 (E-2) | medium |
| The agent runner ignores the node's `agent` pin (inputs → config → configurable only) | `host/agentRunnerNode.ts:65-98` | 0943 (F1) | medium |
| The run lane ignores `memoryScope`, so a `per-user` agent reads and writes the shared agent scope | `host/agentRunnerNode.ts:346-350` | 0944 (M2) | high |
| Lead score scans the whole tenant's events per contact and caps silently at 50,000 | `features/crm/leadScoreService.ts:36` | 0954 (L3) | medium |
| ADR 0357 promised "pause" recommendations and applied/skipped stamp-back; neither exists | `features/campaign-intel/routes.ts:117-145` | 0952 (P3) | low |
| Pacing joins spend to a campaign by name as a fallback | `features/campaign-intel/pacing.ts:75` | 0952 (P4) | medium |
| Spend-and-write generation nodes are `role:"action"`, so a `:fork` re-dispatches (and re-pays) them | `packs/feature.creative-video.nodes`, `feature.creative-briefs.nodes`, `feature.campaign-channels.nodes` (`render-concepts`, `publish-ad-variants`) | 0945 (G5), 0952 (P6) | medium |
| Provenance is lossy: the renderer's lineage is dropped by `cleanLineage`; prompts cut to 500 chars | `features/creative-briefs/render/renderService.ts:438`, `features/media/imageGenRoutes.ts:147, 279` | 0945 (G3) | low |
| Product image tokens are unvalidated strings that nothing ties to the product's org | `features/commerce/commerceService.ts:364` | 0945 (G2) | medium |
| A2A 0.3 card lists every installed pack agent as directly dispatchable, outside a run | `host/a2aCard.ts:91-97`, `host/a2aServer.ts:226-231` | 0962 (X3, D8) | medium (high if live tools are reachable, 0962 Q3) |
| Two `getCampaignByBrief` finalizes race (TOCTOU), producing two campaigns for one brief | `features/campaign-orchestration/campaignService.ts:142-157` | 0941 (D2) | low |
| The spine's `finalize` node is `role:"action"`, so a replay fork re-finalizes (version bump + a second `finalized` webhook) | `packs/feature.campaign-orchestration.nodes/pack.json` | 0941 P5 — **fixed** (`role:"side-effect"`, served by the fast path) | low |
| Doc rot: orchestration still documented as `builtinWorkflows`; toggle text says fan-out is sequential | `features/campaign-orchestration/orchestrationWorkflow.ts:2-5`, `feature.ts:50-52` | 0961 (A-G6) | low |

## Implementation record

| Phase | Commit / PR | Tests |
|---|---|---|
| P5 | branch `feat/0941-p5-campaign-context` (stacked on P4; PR pending) | `test/adr0941-p5-campaign-context.test.ts` (8 cases; five sabotage witnesses incl. the regenerated floor); `campaign-agent-tools`/`campaign-orchestration` allowlist rows, `safe-mode-baseline-census` + `schema-read-exemption-completeness` classify the new tool; floor 351→352, served 308→309 (generators); node pack 1.3.0, agent pack 1.3.0 |
| P5 (security) | same branch | `test/campaign-orchestration-org-scope.test.ts` (4 cases, real seam): `getCampaign`, `attachAssets` and `finalizeFromBrief` were tenant-only by id, so a client-A run in an agency workspace could read B's campaign, attach assets to it or finalize B's brief. Rows named by id now need the run's person in the ROW's org (writes at `workspace:write`, also declared in `orgPolicy.methodScopes`), the row must match a named `orgId`, refusals are the uniform not-found, the org-less list keeps only readable orgs; an actorless, causeless run stays tenant-trusted (the ADR 0832 seam rule). The campaign-brief fix's shape. Sabotage: no row check reds all four; the read bar on writes reds the write-bar case |
| P4 | branch `feat/0941-p4-consolidation-guards` (stacked on P3 for the ADR file only; the code is independent; PR pending) | `test/adr0941-p4-consolidation-guards.test.ts` (8 cases; four sabotage witnesses, each run red 2026-10-20) |
| P3 | branch `feat/0941-p3-campaign-routes` (stacked on P2; PR pending) | FE: `campaignStudioRouteTable.test.tsx` (route rule + redirect, three sabotage witnesses), `campaignDetailPage.test.tsx` (6 cases, five witnesses), the two detail tests moved onto the routed page; `npm run build` green (entry 128.7 kB of 129.0); toggle labels renamed |
| P2 | branch `feat/0941-p2-back-links` (stacked on P1; PR pending) | `test/adr0941-p2-back-links.test.ts` (7 cases; six sabotage witnesses, each run red 2026-10-20) + the back-link case in `ads-adapter-meta.test.ts`; `adr0886-canvas-write-gate-ratchet` gains the reviewed `campaign-studio/routes.ts` row |
| P1 | branch `feat/0941-p1-campaign-links` (stacked on P0; PR pending) | `test/adr0941-p1-campaign-links.test.ts` (10 route-level cases; five sabotage witnesses in its header, each run red 2026-10-20) |
| P0 | branch `feat/0941-p0-canonical-campaign` (PR pending) | `test/adr0941-canonical-campaign.test.ts` (16 cases; six sabotage witnesses listed in its header, each run red 2026-10-20); `run-metadata-copy-sites.test.ts` row re-justified |

## Planning rows

**ROADMAP (new "Campaign Studio program" section, Tier 0, order 1):**

| Order | Item | Toggle | Depends on | Pack slug | Wire / RFC gate | Status |
|---|---|---|---|---|---|---|
| 1 | **Program charter + canonical campaign** ([ADR 0941](docs/adr/0941-campaign-studio-program-and-canonical-campaign.md)): `MarketingCampaign` as SoT keyed by client org, created at ignition, product link to the catalog, child records point up, route/label collision resolved | *(extends `campaign-orchestration`; no new toggle)* | 0158, 0410, 0852, 0921, 0922 | `feature.campaign-orchestration.nodes.campaign-context` | Host extension | 🔵 Proposed |

**FEATURES "Future features" row:**

- **Campaign Studio program — canonical campaign (ADR 0941, Proposed 2026-10-19)** —
  every campaign-scoped record (plans, email sends, ad dispatches, assets,
  experiments, variant sets, caps) keys on `MarketingCampaign.id` and the client
  org; the campaign exists from the first run, links real catalog products, and is
  the anchor for ADRs 0942–0962. No new toggle (extends `campaign-orchestration`;
  labels only change). No RFC.

Recovery correction (2026-10-21, P2): plan links use their existing forward collection with host-only write identities and exact-row CAS clear markers. Reverse candidates are retained and forward-validated. A stale clear or campaign cascade cannot erase another attachment, including same-timestamp ABA writes. Post-write parent reads reconcile campaign/canvas deletion before the forward CAS by clearing only that written snapshot. Public reads hide clear markers.

Recovery correction (2026-10-21, P3): campaign detail route changes remount the detail state owner by campaign id. Prior campaign, parent, organization, links and edit state cannot carry into the next route; late responses settle only the unmounted prior instance. Deferred-response navigation witnesses cover primary and linked-product races.


### Recovery correction — 2026-10-21 (P5 live read authority)

A stored campaign tag freezes provenance and goal inputs; it grants no ongoing
client membership. Argument-free campaign context and link reads recheck the
actor or causing member through the existing run-org scope filter before reading
linked data. Revocation returns the same campaign-not-found shape. Truly
personless system runs retain the tenant-trusted behavior. Real feature-surface
revocation witnesses cover actor and cause; execution pending the next serialized
validation slot. Dispatch actor behavior is unchanged.
Recovery correction (2026-10-21, P1): product reverse-index rows are retained as forward-validated candidates. Post-CAS cleanup could delete a concurrent reattachment marker. The attach path also checks the product after writing and invokes the same detach/attention hook if deletion won before the forward CAS, returning the reconciled campaign. Stale reverse rows contain only tenant/product/campaign ids.


### Recovery correction — 2026-10-21 (P0/P1 identity retirement)

A deleted campaign identity is retired by CAS before cleanup and never reused.
Re-igniting the same brief remains supported: the winning retirement records one
opaque successor ID, and concurrent ignitions converge there. Only brief lookup
and ignition follow that chain; by-ID reads/writes/deletion remain exact. Legacy
UUID campaigns reserve their canonical brief index before retirement. The index
is retained as a reservation and updated conditionally, never removed by old
cleanup. Markers contain only structural IDs; all person-authored content is
removed. Traversal is bounded and corruption refuses writes.

This corrects D2's deterministic identity wording: the initial ID is deterministic;
a recreation gets a distinct, host-chosen identity so delayed old-ID versions,
projects and lifecycle hooks cannot damage the successor. It does not claim full
prevention of late old-ID sidecar orphans. Tagged mutations must bind their
original campaign ID; an old tag never authorizes following its brief to a new
generation. The finalizer now accepts that exact expected ID; P5 surface wiring
is required in the same integration component. Replay preflight precedes both
ignition reservation and campaign creation. Race, legacy, stale-index, corrupt
chain, exact-ID and replay witnesses are authored; execution pending the next
serialized validation slot.


P5 generation correction (2026-10-21): tagged finalization passes the exact
original campaign ID into the service CAS path. Tagged attachment reads that
exact active row and rejects mismatching campaign/brief arguments. Retirement
before or during either mutation returns not-found, never a successful null or
a write to the brief's successor. Untagged manual finalization still permits
re-ignition. Live and storage-interleaving witnesses are authored; execution
pending the next serialized validation slot.

> **ADDED 2026-12-18 (Campaign Studio CMP-01): the canonical campaign carries an
> owner.** `ownerUserId` is a user id of a member of the campaign's client (org),
> set and cleared on the campaign PATCH and refused (422 `owner_not_a_member`)
> for anyone else, in the same words for another client's member and for an
> unknown id. It is a label: no access rule reads it. `GET …/campaigns/:id/owner`
> returns the owner by name to a reader and adds the client's members only for a
> caller who can edit the campaign. Personal data: the field is declared on the
> store, the campaign eraser removes it (the campaign then has no owner), the
> subject export lists `campaignsOwned`, and the audit entry records only that
> the owner changed. Not built: start and end dates were already here; linked
> assets still carry no brief version. Tests: `cmp01-campaign-owner.test.ts`.

---

## Addition 2026-12-22 — completing the program: every planned requirement has an ADR and a place in the order

**Status:** accepted (user direction 2026-12-22: ground everything in the existing architecture, write the ADRs for all
planned work, then build it with little input). Not built, apart from the fixes named in wave 0.

All 324 requirements were checked against the code: 59 built, 14 in progress, 249 planned, 2 that depend on an outside
party. The list, with the ADR and phase of each, is
[`docs/research/campaign-studio-requirement-status.md`](../research/campaign-studio-requirement-status.md).
50 new ADRs (1299 to 1348) and 48 additions to 36 existing ADRs carry the planned work.

**RFC verdict for the whole plan: host only.** No area found a need for a run-event field, a capability, an event type
or an endpoint contract that an Accepted RFC does not already cover. So no RFC was written. A phase that finds one stops
and goes through the RFC process in `../openwop` first.

A number written with a hyphen, such as `ADR-1296`, is an ADR still in its own open pull request.

### Rules for every phase

1. Extend the owner named in the ADR's boundaries audit. A new store or package needs the reason written there.
2. One phase is one PR. Check the claimed gap in the code before building it. Two were already found to be wrong or half right.
3. No second chat, workflow engine, scheduler, approval queue, inbox, page editor, renderer, experiment engine, Stripe client or evidence store.
4. New switches start off. Real spend, real messages and live charges keep their approvals.

### Build order

| Wave | What | Waits for |
|---|---|---|
| 0. Fix what is wrong today | Booking email (ADR 1337 P1, the sending part); a quote that cannot be paid (ADR 1331 P1); erasure that leaves a subscription charging (ADR 1328 P1); stop a client (ADR 1300 P1); a client's email rule (0942 P7); CSV spend (ADR 1311 P1); social posts and the creative gate (ADR 1312 P2); the ad picture (0399 phase 6); audience removal (0217 P1); test limits lost on save (0949 P7) | Audience removal waits for #7270 |
| 1. In flight | The eight Campaign Studio branches, ADR-1290 to ADR-1298 | Checks |
| 2. Shared seams | `runPublishCheck` (0354 P6); evidence fields (ADR 1306 P1); media rights P1; claims library; `displayRules.ts` (ADR 1324 P1); 0933 P0; page working copy P1 and P2; text conversations P1 and P2; ad change log (0952 P8); `preflightSet` (0946 P4b) | Wave 1 files |
| 3. Daily work | Calendar, review and compare, consistency, copy review, contact page, lead screens, journeys and send limit, form answers and delivery, funnel rules, media library, knowledge library, settings index | Wave 2 |
| 4. Reach and revenue | Ad accounts and bulk edits, social completion, bookings and webinars, on-page overlays, subscriptions and offers, checkout recovery, reports and client home, tracking proof, factorial tests | Wave 3 owners |
| 5. Depth | Budget plans and forecasts, monitoring, page content rules, adaptive traffic, data-driven credit and media mix, co-editing, page import, CRM sync, takeout, sign-on, plans, phone answering | Earlier phases named in each ADR |

### Files that take one phase at a time

| File | ADRs |
|---|---|
| `frontend/react/src/features/cms/CmsPage.tsx` | every page ADR, ADR-1292 |
| `host/adsAdapter.ts` | 0217, 0952, 0956, ADR 1299, ADR 1310, ADR 1311, ADR 1312 |
| `features/email/emailService.ts` | 0354, 0942, 0955, ADR 1334, ADR-1293 |
| `middleware/customDomain.ts` | 0653 first, then ADR 1315 and 0948 |
| `host/autonomyPolicy/enforce.ts` | ADR 1300 P1, then 0942 P8, then ADR 1300 P2 |
| `features/crm/leadIntel/routing.ts` | 0954 P6 and P7, then ADR 1337 P5 |
| `features/commerce/commerceService.ts` | ADR-1296 first, then 0297 and 0877 |
| `packs/feature.campaign-channels.nodes` | one version bump at a time |

### Choices left to the owner (the default is in force until changed)

| Choice | Default |
|---|---|
| Recordings store their page, version and problems | No |
| AI phone answering; members-only accounts | Off; email code |
| Custom code, workspace sign-on, marketplace selling, saved-card charges without the buyer | Off |
| Block US and Canadian texts from existing numbers with no recorded registration | Warn only |
| Separate spender for ad approvals | Not required |
| Who resumes after a stop | A client admin |
| Older media with no rights record | Refused on ads and social, warned on pages |
| Count funnel visitors who refused tracking; device and source rules without consent | No |

Accounts, platform approvals, contracts, prices and legal wording are listed in the ADR that needs them.

### The new ADRs

| ADR | Decision |
|---|---|
| [1299](1299-campaign-activity-on-the-audit-chain.md) | Campaign activity on the audit chain, and how long decisions take |
| [1300](1300-campaign-agent-limits-and-ai-spend.md) | One place to limit campaign agents, one button to stop them, and an AI budget |
| [1301](1301-campaign-agent-roles-chat-parity-and-eval-gate.md) | Two missing campaign roles, chat that can do what the pages do, and tests before a change |
| [1302](1302-campaign-calendar-and-milestones.md) | Campaign calendar and milestones: every date read from its owner |
| [1303](1303-campaign-consistency-next-actions-and-package.md) | Campaign consistency check, ranked next actions and the campaign package |
| [1304](1304-campaign-monitoring-and-grounded-answers.md) | Campaign data that keeps itself current, warns when it breaks, and cites itself |
| [1305](1305-campaign-plan-forecast-and-outcomes.md) | Budget plans with limits, saved forecasts, and what actually happened |
| [1306](1306-campaign-research-findings-and-usual-media.md) | Competitor and market findings with sources and dates, and approved media by default |
| [1307](1307-campaign-review-comments-compare-and-client-package.md) | Review a campaign: comments everywhere, one compare view, and a client package |
| [1308](1308-brand-claims-library.md) | Brand claims library: approved wording, proof, regions, end date and disclaimer |
| [1309](1309-knowledge-library-for-marketers.md) | Knowledge library for marketers: who can open it, versions, owners, links, and where each document is used |
| [1310](1310-ad-accounts-structure-and-policy.md) | Ad accounts: picker, import, structure from the brief, policy check |
| [1311](1311-creative-level-results.md) | Results per creative: one ad-level store, fatigue with a sample size, and what the winners share |
| [1312](1312-media-rights-and-publish-enforcement.md) | Media rights and releases travel with the asset and are enforced at every publish edge |
| [1313](1313-video-checks-at-publish.md) | A video is measured, captioned and checked before it can be published |
| [1314](1314-competitor-ad-notes.md) | Competitor ad notes: what we saw, where and when, in our own words |
| [1315](1315-page-addresses-and-redirects.md) | Redirect management and a public address for every workspace |
| [1316](1316-page-checks-and-search-presence.md) | Server page checks, social preview and structured data |
| [1317](1317-page-co-editing-and-section-comments.md) | Editing a page together, and comments pinned to a section |
| [1318](1318-page-content-rules.md) | Page content rules: the right version for the right visitor |
| [1319](1319-page-dynamic-text.md) | Dynamic text on pages, from approved values only |
| [1320](1320-page-import-export-and-embed.md) | Bring in a page by address, download a page, embed a page |
| [1321](1321-page-working-copy-and-shared-block-history.md) | A working copy beside the live page, and history for shared blocks |
| [1322](1322-form-analysis-visit-paths-and-page-questions.md) | Form analysis, visit paths, funnel splits and page questions |
| [1323](1323-form-answers-consent-and-scored-results.md) | Forms: more answer kinds, versioned consent, combined conditions, contact mapping and scored results |
| [1324](1324-form-displays-popup-slide-in-embed.md) | Forms on the page: pop-up, slide-in and embed on other sites |
| [1325](1325-form-saved-progress-files-and-delivery.md) | Forms: saved progress, file answers, known visitors and lead-magnet delivery |
| [1326](1326-funnel-rules-versions-and-insight.md) | Funnels: rules by answer and visitor, kept visits, versions, numbers on the flow, suggestions, forecast and private test |
| [1327](1327-buyer-checkout-address-order-page-and-reorder.md) | Checkout address, honest paid status, tax settings and reorder |
| [1328](1328-buyer-subscriptions-and-payment-plans.md) | Buyer subscriptions, payment plans and easy cancel |
| [1329](1329-offer-stack-with-honest-value-claims.md) | Offer stacks with honest value claims |
| [1330](1330-abandoned-checkout-recovery.md) | Abandoned checkout recovery: consent, resume and results |
| [1331](1331-quote-purchase-order-and-invoice.md) | Quotes with purchase orders, payment terms and invoices |
| [1332](1332-crm-contact-page-and-account-records.md) | The contact page, buying groups, stage history, duplicates, segment rules and imports |
| [1333](1333-crm-external-records.md) | CRM records from outside: vendor sync, enrichment, intent and migration |
| [1334](1334-journey-events-starters-and-send-limits.md) | Events that name the person, starter journeys, one send limit, and drafted sequences |
| [1335](1335-text-conversations-and-visitor-push.md) | SMS set-up, text conversations, WhatsApp campaigns and visitor push |
| [1336](1336-email-audience-sync-and-connection-coverage.md) | Send an audience to an outside email tool, read Google Analytics, and warn before any connection ends |
| [1337](1337-booking-reminders-calendar-teams.md) | Booking reminders, calendar sync, deposits and team pages |
| [1338](1338-webinar-attendee-path-and-recorded-sessions.md) | Webinar attendee path and recorded sessions |
| [1339](1339-onsite-overlays-and-proof.md) | On-page overlays, testimonials with permission, and live activity notices |
| [1340](1340-gated-content-by-email-code.md) | Members-only pages and files, opened with an email code |
| [1341](1341-phone-answering.md) | AI phone answering and booking |
| [1342](1342-tracking-proof-internal-traffic-and-freshness.md) | Tracking proof, internal traffic, and freshness on every figure |
| [1343](1343-account-journeys-and-customer-value.md) | Account journeys, customer cohorts and lifetime value |
| [1344](1344-client-data-takeout-and-correction.md) | Take one client's data out in one file, and correct a person's record on request |
| [1345](1345-workspace-sign-on.md) | Each workspace can bring its own company sign-on |
| [1346](1346-agency-plans-and-client-packages.md) | Plan limits an agency can feel, and packages an agency can sell to its clients |
| [1347](1347-campaign-copy-review-and-labelled-versions.md) | Campaign copy: item review, labelled versions and one-change pairs |
| [1348](1348-comparison-regional-and-answer-ready-copy.md) | Comparison, regional and answer-ready copy |
