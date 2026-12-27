# ADR 0172 — Production Intelligence (Vendor Directory + AI production planning)

**Status:** implemented (Phases 1–5 + extension surface — 2026-07-01) · **Addition 2026-12-22: accepted, phases open** (production plan completion)
**Date:** 2026-06-30
**Track:** A (Software & App Architecture) — a host feature-package under
`/v1/host/openwop-app/*`. **Nothing touches the OpenWOP wire** (no run-event field,
capability flag, event type, endpoint contract, or normative MUST), so **no new
RFC** (CLAUDE.md § "A spec change needs an RFC"). It rides already-implemented host
seams only.
**Depends on:** ADR 0005 (Profiles — team capability data), ADR 0008 (CRM —
`Company` reference), ADR 0011 (KB/RAG — portfolio indexing), ADR 0014 (feature
workflow surfaces / `ctx.features.*`), ADR 0006 (RBAC), ADR 0015 (workspace-as-
tenant), ADR 0055 (host artifact-type registry), ADR 0083 (run-output artifacts).
**Consumed by:** ADR 0156 (Campaign Brief) / ADR 0158 (Campaign Studio
orchestration) — the primary caller of the production-plan node.
**Owner of production data:** a NEW feature-package
`backend/typescript/src/features/production/` (+ `frontend/react/src/features/
production/`). NOT `profiles`, NOT `crm`, NOT `kb`.
**Surface:** `/v1/host/openwop-app/production/*` (host-extension, NON-NORMATIVE) +
`ctx.features.production` (ADR 0014).
**Toggle:** `production` (default **OFF**, `bucketUnit: tenant`, category
`Business Tools`).
**Packs:** `feature.production.nodes`, `feature.production.agents`.

> **Port context.** This completes the MyndHyve **"Production Intelligence
> (CS-010)"** port that ADR 0005 began. ADR 0005 shipped only *Team Profiles*; the
> § "Out of scope" note in [ROADMAP.md](../../ROADMAP.md) explicitly deferred "the
> rest (Vendor Directory + `ProductionPlanService`) to a future ADR." This is that
> ADR. Baseline source: `/Users/david/dev/myndhyve/` —
> `src/core/workspace/types/vendor.ts`, `.../campaign-studio/types/productionPlan.ts`,
> `.../services/{ProductionContextBuilder,ProductionPlanService}.ts`.

---

## Context — boundaries & pre-existing-surface audit (done first)

A full boundaries audit (2026-06-30) proved every namespace this feature claims is
free and named the single owner of every concept it composes:

**Collision-free namespaces (verified):**
- **No existing `Vendor` / `contractor` / `agency` model, store, route, or type**
  anywhere in `backend/typescript/src`. Every `vendor` hit is an unrelated
  pack-namespace string (`vendor.myndhyve.*`, `vendor.openwop-app.*`) or English
  prose. The `Vendor` entity name is free.
- **No `/production` route prefix, no `ctx.features.production`, no
  `production.plan.*` node, no `production*` service/type.** Every `production` hit
  is the English word or `NODE_ENV === 'production'`. The `production` toggle id,
  the `/v1/host/openwop-app/production` route prefix, and `ctx.features.production`
  are all unclaimed.

**Single owners this feature COMPOSES (does not fork):**
- **Team capability data → Profiles (ADR 0005).**
  `profilesService` (`src/features/profiles/profilesService.ts`) already owns the
  `Profile` per `User.userId` with exactly the fields the ranker needs: `skills`
  (`{name, proficiency 1..5, endorsements}`), `equipment`, `availability`,
  `portfolioAssetTokens`, `interests`, and a `knowledge?: {collectionIds?}` binding
  (ADR 0042). `listProfiles(tenantId)` is the directory read the context-builder
  consumes. **Production adds ZERO team fields** — it reads the profile directory.
- **External company/org → CRM (ADR 0008).** `crmEntitiesService` owns the
  `Company { companyId, tenantId, orgId, name, domain, industry, … }` and exposes
  `getCompany`/`listCompanies` read-only on `ctx.features.crm`. A Vendor **references**
  a `companyId` (optional) rather than re-modelling the org.
- **Document indexing → KB (ADR 0011).** `kbService.ingestDocument(…)` +
  `KnowledgeCollection.managed?` is the managed-collection mechanism. The exact
  reuse exemplar is `features/strategy/strategyKnowledgeService.ts` (imports
  `createCollection`/`upsertDocument`/`deleteDocument` from `../kb/kbService.js`,
  owns a `managed` collection kept synced by stable entity id). Twin:
  `features/priority-matrix/priorityMatrixKnowledgeService.ts`.
- **Media bytes → the media-asset surface (RFC 0055).** Vendor portfolio samples
  are stored as media-asset **tokens** (like `Profile.portfolioAssetTokens`), never
  inline bytes.
- **Run-output artifacts → ADR 0055/0083.** `host/artifactTypes.ts` +
  `host/runArtifactStore.ts` are implemented; features register a type in
  `features/<id>/artifactTypes.ts` (campaign-studio, slides, code-exec already do).

**Architecture-contract mapping ([ARCHITECTURE.md](../../ARCHITECTURE.md) §
"Existing extension seams"):** every element maps to an existing seam row — product
feature → `src/features/production/`; composition → `BACKEND_FEATURES` /
`FRONTEND_FEATURES`; toggle → `host/featureToggles/`; workflow API →
`ctx.features.production` via `host/featureSurfaces.ts`; durable data →
`DurableCollection`; agents → `feature.production.agents`. **No seam is missing; no
parallel system is created.**

**One gap flagged (not a blocker):** Profiles has **no `ctx.features.profiles`
surface** today. The production surface therefore reads the profile directory
**directly** via `profilesService.listProfiles(scope.tenantId)` inside
`buildProductionSurface` (an in-package import of the profiles service, which is a
sibling *feature service*, not a core→feature up-dependency). Adding a
`ctx.features.profiles` surface to Profiles is a cleaner long-term option but is
out of scope here — noted in Open Questions.

## Decision

Ship a self-contained **`production` feature-package** (ADR 0001) that adds three
capabilities on top of the composed owners above:

1. **Vendor Directory** — a net-new `Vendor` entity (the one genuinely new store),
   tenant+org-scoped, CRUD behind RBAC, optionally referencing a CRM `companyId`.
2. **ProductionContextBuilder** — a pure ranking function that scores the profile
   directory + vendors against a brief's enabled channels → a token-capped AI-prompt
   context. Exposed read-only on `ctx.features.production`.
3. **ProductionPlanService** — generates a `ProductionPlan` (per-asset execution
   route internal/contractor/agency/hybrid, budget, timeline) **as a workflow run**,
   persisted as a durable feature entity **and** projected as a registered
   run-output artifact for preview.

### Port-not-clone corrections (the MyndHyve warts we do NOT inherit)

| MyndHyve shape | Correction here | Why |
|---|---|---|
| `ProductionPlan` is a Firestore doc **coupled to `CampaignBrief`** (`briefId`, `canvasDocId` required) | The plan is generated by a generic `production.plan.generate` **workflow node** whose inputs are an *asset list + a context bundle*; `briefId` is an **optional** provenance ref. Campaign Studio is the first caller, not the owner. | Decouples the reusable planning capability from one product surface (the ADR 0053/0082 "compose, don't fork" lesson). Makes it usable from any workflow. |
| Plan generation is a synchronous service call inside the brief pipeline | Generation is a **run** (`ctx.callAI` inside the node); the durable `ProductionPlan` is written from the run, and additionally emitted as a **run-output artifact** (ADR 0083) for chat/preview. | Replay/fork-safe (AI output recorded in-run, read verbatim on `:fork`); the recorded plan is the source of truth, not a re-resolved call. |
| Team + vendor data assembled by a bespoke `ProductionContextBuilder` reading Firestore directly | The builder is a **pure function** `buildProductionContext(channels, profiles, vendors, opts)` fed by the composed owners (`profilesService.listProfiles`, the vendor store), exposed via `ctx.features.production.buildContext`. | Testable in isolation; no second copy of team data; hard token cap preserved (1500). |
| `team-portfolio` / `vendor-portfolio` are ad-hoc media categories | Portfolio indexing is a **`managed: 'production'` KB collection** per the `strategyKnowledgeService` template; `contentTrust:'untrusted'` fencing + media-token ingest come for free. | Single KB owner; no new vector store; RBAC-protected managed collection. |

### The data model

```
Vendor {                                   // NEW — the one net-new store
  vendorId, tenantId, orgId,               // tenant+org key = CTI-1 isolation
  type: 'contractor' | 'agency',
  name,                                    // bounded text
  companyId?,                              // OPTIONAL ref → CRM Company (ADR 0008)
  contactEmail?, website?, region?,
  capabilities: { name, category, qualityRating?: 1..5 }[],
  priceRanges: { capability, min, max, unit:
                 'per-hour'|'per-project'|'per-month'|'per-word'|'per-asset' }[],
  pastProjects: { projectId, name, completedAt? }[],
  portfolioAssetTokens: string[],          // media-asset refs (bytes stay in Media)
  contractStatus: 'active' | 'inactive' | 'preferred',
  notes?, lastVerifiedAt?,
  createdBy?, createdAt, updatedAt
}

ProductionPlan {                           // durable feature entity + artifact
  planId, tenantId, orgId,
  briefId?, workflowRunId,                 // provenance (briefId OPTIONAL — decoupled)
  strategySummary,
  recommendations: ProductionRecommendation[],  // per-asset route + rationale + budget
  totalBudget: { min, max, currency, breakdown? },
  timeline: { estimatedDeliveryDate, milestones[] },
  capabilityAssessment: { strengths[], gaps[], overallRecommendation, confidence },
  status: 'draft' | 'approved' | 'in_production' | 'completed',
  generatedAt, updatedAt, updatedBy?
}
// ProductionRecommendation carries executionRoute, rationale, budget, timelineEstimate,
// and (route-dependent) internalMatch{suggestedMembers[],gaps[]} / outsourceSpec{matchingVendors[]}.
```

Both stores use `DurableCollection` keyed by the entity id, tenant+org enforced on
every read/write (the profiles/CRM IDOR pattern). **A vendor field confers no
authority** (the RFC 0087 §B invariant carried from ADR 0005): `qualityRating`,
`contractStatus`, and capabilities are descriptive — they never widen a scope.

### Authority model (composes ADR 0006)

- **Vendor read** — any tenant member with `workspace:read` in the vendor's org.
- **Vendor write/delete** — `workspace:write` (org-scoped); delete may be gated to
  admin (`host:members:manage`) — see Open Questions. Cross-tenant/cross-org access
  fails closed with `not_found` (no existence leak).
- **Production plan** — generated behind `workspace:write` + the `production`
  toggle; the plan's `status` transitions (`draft→approved→…`) require
  `workspace:write`; V1 is **advisory-only** (no PM/task side-effects), matching the
  MyndHyve `status: 'pending'` advisory posture.
- **Context builder** (`ctx.features.production.buildContext`) — read-only, gated by
  the toggle in the feature-surface `gate()` (off ⇒ `ctx.features.production`
  refused).

## Phased implementation plan

**Phase 1 — Vendor Directory (REST + store).** `productionService` +
`DurableCollection<Vendor>('production:vendor', v => v.vendorId, …, v => v.tenantId)`.
Routes under `/v1/host/openwop-app/production/vendors`: `GET` (org directory,
search/filter), `POST`, `GET/:id`, `PATCH/:id`, `DELETE/:id` (+ portfolio token
add/remove with image-content-type + same-tenant validation, the ADR 0005 Phase-2
rule). Optional `companyId` validated against `ctx.features.crm.getCompany` at write.
Feature-package wiring (`feature.ts` + append to `BACKEND_FEATURES`) + the
`production` toggle. Route-harness tests (authz + toggle gate + IDOR + collision
smoke on `/production`).

**Phase 2 — ProductionContextBuilder + `ctx.features.production`.** Pure
`buildProductionContext(...)` (channel→skill-category map, +2/skill +1/interest,
top-10 members / top-5 vendors, hard 1500-token cap). `buildProductionSurface(scope)`
exposes read-only `buildContext(args)` + `listVendors()` + `getPlan(id)` on
`ctx.features.production`; `surface: { id:'production', build }` in `feature.ts`
(auto-advertised as `host.sample.production` via the live registry — `discovery.ts`).
Reads `profilesService.listProfiles(scope.tenantId)` for the team side.

**Phase 3 — ProductionPlanService + node pack + artifact type.**
`feature.production.nodes` with `production.context.build` (deterministic — wraps the
Phase-2 builder) and `production.plan.generate` (`role:'action'` — runs `ctx.callAI`
with a Zod-validated response schema, writes the `ProductionPlan`, emits the
run-output artifact). Register a `production-plan` artifact type
(`features/production/artifactTypes.ts`, ADR 0055) for workbench preview. Plan-status
transition routes (`POST /production/plans/:id/approve` etc.). The node is
independently runnable AND dispatchable so ADR 0158's DAG can slot it post-merge,
pre-consistency-check.

**Phase 4 — Portfolio KB indexing.** `productionKnowledgeService.ts` (mirrors
`strategyKnowledgeService`): extend the KB `managed` union to include `'production'`;
create/keep-synced `managed:'production'` collections; a vendor's
`portfolioAssetTokens` (and team portfolios) `upsertDocument` by stable
`vendor:<id>`/`profile:<id>` doc id on write, `deleteDocument` on delete. The
context-builder's `portfolioKBContext` option is filled from a `ctx.kb.search` over
these collections. Managed collections are RBAC-protected + hand-edit-suppressed in
the FE (the ADR 0100 transparency pattern).

> **§Correction + completion (2026-07-12 fold-in).** The vendor half shipped in
> Phase 4; the **team-portfolio half was deferred** and is now DONE — but NOT as
> planned. The plan put `profile:<id>` docs *alongside* `vendor:<id>` in the
> per-org `mgd-production-<org>` collection; that is impossible cleanly because
> **profiles are tenant-scoped with no org** (ADR 0005) and profile CRUD carries no
> `orgId`. So team profiles index into a **distinct tenant-level collection**
> `mgd-team-<tenant>` under a reserved sentinel org `_team` (`createCollection`
> never validates org existence), via `features/profiles/profilesKnowledgeService.ts`
> (mirrors the vendor indexer: best-effort, gated on `production`, reusing
> `managed:'production'` so no managed-union/board-enumerator change). It indexes
> DESCRIPTIVE capability text only (skills/equipment/interests/jobTitle/bio —
> team-visible per ADR 0005, so no leak; contact/location PII + opaque
> `portfolioAssetTokens` excluded, the media-byte deferral unchanged). Wired at the
> profile-edit routes (`updateOwnProfile`/`setOwnSkills`) + a subject-eraser for
> GDPR removal. Empty profiles are unindexed, not stored as noise.

**Phase 5 — Agent pack + Frontend.** `feature.production.agents`: a **Production
Planner** agent (`persona: 'RESEARCH'`, `toolAllowlist` scoped ONLY to
`openwop:feature.production.nodes.*`) — the chat-drivable path (ADR 0058), no bespoke
panel. Frontend `src/features/production/`: a **Vendors & Contractors** admin page
(search/filter/add-edit/pricing editor) + a read-only **Production Plan** view
(recommendations, budget, capability gaps), registered in `FRONTEND_FEATURES` +
`FEATURES` (`frontend/react/src/chrome/features.tsx`). Canonical `npm run build` gate.

## Core-app extension surface (the "not just REST+UI" checklist)

- **`ctx.features.production`** (ADR 0014) — `buildContext`, `listVendors`,
  `getPlan`; toggle+RBAC gated; auto-advertised in `/.well-known/openwop`.
- **Node pack** `feature.production.nodes` — `production.context.build` (sensor/read),
  `production.plan.generate` (action). Signed via the registry pipeline; declared in
  `requiredPacks`.
- **Agent pack** `feature.production.agents` — the Production Planner (allowlisted to
  its own nodes only).
- **Artifact type** `production-plan` (ADR 0055) — run-output projection for preview.
- **Envelopes** — none new; plan generation is a workflow run, not a chat envelope
  (chat-drivability = agent + nodes, ADR 0058).

## Architectural constraints honored

- **Boundaries / single source of truth:** Production owns only the Vendor entity +
  the ProductionPlan; team data stays in Profiles, org identity in CRM, bytes in
  Media, vectors in KB. No parallel roster/identity/store.
- **No authority from description (RFC 0087 §B):** no vendor/plan field widens a scope.
- **Tenant+org isolation (CTI-1):** every read/write scoped; cross-scope = `not_found`.
- **Replay/fork:** the plan's AI output is recorded in-run and the durable
  `ProductionPlan` is read verbatim on `:fork` — never re-resolved.
- **No wire surface → no RFC:** entirely `/v1/host/openwop-app/*`; no capability flip,
  no event type. (Advertising `host.sample.production` is derived from the live
  feature-surface registry — not a wire-capability claim.)
- **Secret hygiene:** free-text (notes, capability names) scrubbed for secret-shaped
  tokens before persistence (the profiles/annotations redaction reuse).

## Alternatives considered

1. **Extend CRM `Company` with vendor fields (custom fields).** Rejected — a Vendor
   is a distinct concept (capabilities, quality ratings, price-range units, contract
   status) that `Company` doesn't model; bolting it on bloats the CRM entity and
   couples production churn to the sales pipeline store. Own the Vendor record in
   `production`, **reference** a `companyId` — the Profiles-references-media precedent.
2. **Clone MyndHyve's `ProductionPlan` bound to `CampaignBrief`.** Rejected — see the
   port-not-clone table; couples a reusable capability to one surface and puts a
   non-deterministic AI call outside the run/replay envelope.
3. **A new `production` RFC + `capabilities.production`.** Rejected — pure
   host-extension product surface, no cross-host/wire contract; CLAUDE.md is explicit
   that `/v1/host/openwop-app/*` never needs an RFC.
4. **Fold production into the campaign-studio package.** Rejected — the Vendor
   Directory + planning are useful beyond marketing (any asset-production decision);
   a standalone feature keeps campaign-studio from owning a second domain. Campaign
   Studio *consumes* the node.
5. **Add a `ctx.features.profiles` surface now to feed the builder.** Deferred — the
   in-package `profilesService.listProfiles` read is sufficient and lower-risk;
   promoting it to a `ctx` surface is a Profiles change, tracked as an Open Question.

## Implementation (phase → artifact)

| Phase | Shipped | Tests |
|---|---|---|
| 1 — Vendor Directory (REST + store) | `features/production/productionService.ts` (Vendor `DurableCollection`, tenant+org CTI-1, per-org cap, price-range normalization) + `routes.ts` (`/production/orgs/:orgId/vendors` CRUD + portfolio, `authorizeOrgScope`, CRM `companyId` IDOR-validation) + `feature.ts` + `production` toggle + `BACKEND_FEATURES` | `production-route.test.ts` (6: toggle/RBAC/IDOR/CRUD/companyId/plan) |
| 2 — ProductionContextBuilder + `ctx.features.production` | `productionContext.ts` (pure ranker: channel→category, skill-name inference, token cap, gaps) + `surface.ts` (`buildContext`/`listVendors`/`getVendor`/`listPlans`/`getPlan`/`savePlan`) | `production-context.test.ts` (6: mapping/ranking/gaps/token-cap) |
| 3 — ProductionPlanService + node pack + artifact type | `productionService.ts` (`ProductionPlan` store + advisory status transitions, untrusted-AI-output sanitizers) + `artifactTypes.ts` (`production.plan`, ADR 0055) + `packs/feature.production.nodes` (`context-build`, `plan-generate` role:action) | route test (plan read + status) |
| 4 — Portfolio KB indexing | `productionKnowledgeService.ts` (`managed:'production'` collection, best-effort/fail-open, wired into vendor CRUD) + kbService `managed` union extended | (rides KB suite) |
| 5 — Agent pack + Frontend | `packs/feature.production.agents` (Production Planner, allowlisted to own nodes) + `frontend/react/src/features/production/*` (page + client + routes + en/pt-BR/fr/es i18n), `FRONTEND_FEATURES` | `productionClient.test.ts` (6) |

Commits: `8696cac` (ADR + docs) · `74efa01` (backend Phases 1–4) · `c9f89b7`
(frontend Phase 5) · `8f9285c` (ux tones + FE test). Gates: backend `tsc` +
vitest green; frontend `npm run build` (tsc + i18n/token/CSS integrity + vite) +
eslint(0) + vitest green. Host-extension only — no wire, no RFC.

## Open questions

- [ ] **Vendor delete authority.** `workspace:write` vs admin-only
  (`host:members:manage`)? MyndHyve gated delete to admin+; default to `workspace:write`
  unless a consumer needs stricter, matching CRM entity deletes.
- [ ] **`ctx.features.profiles` surface.** Add a read-only profiles surface (cleaner
  than the in-package service read) or keep the direct import? Decide with the
  Profiles owner; not blocking.
- [ ] **Plan advisory → actionable.** V1 is advisory (`status` only). Wiring
  accepted recommendations to real work (task-deck ADR 0133 / assignments ADR 0049)
  is a future phase — do NOT invent a parallel task store.
- [ ] **Channel→skill map source.** Hard-coded (MyndHyve) vs tenant-configurable.
  Start hard-coded; make it data-driven only if a consumer needs it.
- [ ] **Portfolio asset TTL.** Same media-retention caveat as ADR 0005 Phase 2 —
  confirm portfolio tokens outlive the 7-day default or refresh.

## Correction note (PIC-2, 2026-08-29) — durable write is now REJECTING, not coercing

Phase 3 shipped the `ProductionPlan` write (`savePlan`) with **coercing**
sanitizers only: a non-array `recommendations` became `[]` (succeed-with-empty),
an unknown `executionRoute` became `'internal'`, an unknown vendor `type` became
`'contractor'` — invalid model output was silently normalised into durable state
(proved by probe P2/P3). That violates the repo non-negotiable *"invalid model
output is a typed failure, never success-with-empty."*

`savePlan` now runs `assertValidPlanContent(input)` **before** any coercion or
`plans.put`: a **semantic** violation (non-array `recommendations`, an
`executionRoute`/vendor `type` outside the SSoT enum constants
`EXECUTION_ROUTES`/`VENDOR_TYPES`, or a blank `strategySummary`) is a typed
`OpenwopError('validation_error', …, 422, { errors })` that blocks persistence —
inherited by all three callers (agent tool, plan-generate node, seed). The
boundary is **semantic only**: cosmetic issues (length caps, currency ISO
normalisation per PROD2-R2, numeric clamping, array truncation) are still
COERCED, and a legitimately-sparse plan (empty `recommendations`, absent
optionals) still persists. Keyed on the SSoT enum constants so it cannot drift
from the coercion sets or the `production.plan` artifact schema. Deterministic +
pure ⇒ replay/`:fork` safe; forward-only (already-persisted coerced rows are not
re-validated). Host-only — no wire, no RFC. Witness:
`test/production-plan-reject-invalid.test.ts` (born-red + sabotage-verified).

The gate rejects: a non-array `recommendations`, a **non-object** recommendation
entry (a primitive/null would otherwise be fabricated into a full placeholder
rec), a **present-but-invalid** `executionRoute`, and a blank/non-string
`strategySummary`. The `plan-generate` node (`packs/feature.production.nodes`)
catches the typed failure and returns `status:'failed'` (code `plan_invalid`)
rather than letting an uncaught throw escape — the PROD2-R4 lesson (a node that
throws instead of returning a status can take the campaign spine down).

**Source correction — 2026-11-21, PIC-8 (awaiting qualification):** the `production.plan` artifact
projects its existing five content fields from the normalized plan returned by
`savePlan`, after the durable write, rather than from the raw model reply.
The service remains the only cleaner/vendor-authority boundary. A missing or
malformed saved-plan acknowledgement returns the existing `plan_invalid` failure
without an artifact; no fallback reuses raw model content. The ordinary PIC-8
regression reads the persisted row and retains the USD/no-ghost-vendor oracles.
This source implementation awaits real-service native/causal/type/build/full-gate
and served qualification. Controlled-ACK node diagnostics do not prove service
cleaning, persistence, package selection or repair closure.

**Proposed clarification — 2026-11-22, PIC-7 (external source afterimage; architecture/code review and qualification UNRUN):** for NEW and DRAFT plan writes, a surviving matching vendor takes `name` and `type` from its current tenant+org directory record. The existing model-name presence filter and bounded model `matchReason` remain; unknown/foreign IDs still drop. Model type is advisory rather than a new whole-plan rejection. The historical PIC-2 wording above is not a new promise to reject vendor label types. No previously stored row is rewritten on read.

For an existing non-draft plan, directory labels are already a stored content snapshot. After ordinary validation and filtering, a candidate uses the same recommendation position and surviving-vendor position's stored labels only when the vendor ID also matches. This is not an ID-only lookup: duplicate/order-sensitive legacy snapshots remain distinct. Every other cleaned content field, including rationale, vendor ID and order, still passes the existing ADR0728 equality/refusal. A same-intent retry after a directory rename can succeed without silently refreshing that stored snapshot; changing actual cleaned content still refuses before the write. Returning the plan to draft explicitly permits current directory labels on the next save. Existing status/generatedAt/timestamp/retry bookkeeping, validation order and concurrency limitations are unchanged. No node-pack bytes/interface/version/app pin or publication change is proposed; PIC-8's acknowledgement projection is separate. This proposal supplies no real-service/native/type/build/gate/served or publication qualification.

**Residual (honest scope — a smaller follow-up):** an *absent* required per-rec
field (`assetType`, `executionRoute`, `rationale`) is still **soft-defaulted** by
the cleaners (`executionRoute`→'internal', `assetType`→'asset', `rationale`→'')
rather than rejected — the existing de-facto contract tolerates it (e.g. the
PROD2-R2 test saves recs without a `rationale`), so requiring presence is a
separate, wider change. `matchingVendors[].type` is likewise NOT gated: PIC-1
already drops hallucinated vendors and a directory-backed vendor's `type` is
advisory, so a hard plan-reject on it would regress PIC-1's drop-and-keep. So the
boundary is closed-world for **structure + present-value enums**, not yet for
absent-required-field presence.


## Correction — 2026-11-10: canonical generated content and artifact parity (1423)

Actual private run1415 completed with a model response whose budgets used
low/high and whose timeline used phases. The open nested generation schema
accepted that shape. The durable cleaners read min/max and milestones, silently
recording zero estimates and an empty timeline; the artifact retained raw values.
These are corrupted draft estimates, not evidence of free production or spend.

Supplied nonempty budget/timeline/assessment shapes now fail typed content
validation BEFORE cleaning or writing, rather than reinterpret unsupported keys.
Explicit finite zero remains valid. Currency cosmetic normalization and valid
range ordering remain existing policy. Generic absent/empty placeholder callers
remain compatible: required canonical record fields still contain defaults, which
are unknown placeholders and NOT verified free estimates. Omitting them would
require a separate backend/frontend record/schema/renderer compatibility change.
No old records are migrated or rewritten; the legacy UI ambiguity remains debt.

The production node independently requires complete canonical content for a
nonempty generated recommendation set: total/per-item budgets, timeline milestones
and assessment. A deliberate empty recommendation draft keeps the existing sparse
control, not a claim of useful full planning. Completeness and durable content
errors share ONE existing node-level repair budget. Only the typed
production_plan_content_invalid refusal can invite that repair; provider,
permission, storage and approved-content conflicts cannot. A malformed saved
acknowledgement fails without retry or rollback claim.

Artifact payload is projected only from the saved safe canonical content, making
plan/store/artifact estimates and timeline agree. Global shallow provider schema
checking and global typed-artifact downgrade policy are unchanged. Existing PIC-8
is made ordinary with original currency/ghost-vendor assertions intact and additive
canonical fixture completeness. PIC-7 directory-name integrity remains separate.
All new source tests are authored, NOT_RUN; no model-semantic compliance, gate,
deployment or live acceptance claim follows from a stubbed request-seam test.

Ship node-pack patch1.2.1 with the matching central feature pin and only this
pack's final two-file steward digest. Node port contracts remain1.0.0; no artifact
schema or OpenWOP wire fields change. The generator check and all exact-tree
qualification remain owed on a capable host. No registry publication, live pin-env
change or public deployment is authorized by this source proposal.

## Correction — 2026-11-10: recorded zero estimate presentation (1629)

The legacy ambiguity documented in the 1423 correction remains: an absent/empty
budget placeholder and an explicitly supplied zero can have identical persisted
`min: 0, max: 0` values. A plan's approval, date or optional workflow run ID does
not recover that lost origin. Neither a zero nor a warning proves that costs are
missing, free, corrupt or verified.

The existing plan detail now asks the reader to confirm whether each recorded
exact zero-to-zero estimate is intended or still needs a cost estimate. It keeps
the displayed amounts, estimate label, per-item timeline, status and approval
actions unchanged. Positive and mixed zero-to-positive ranges do not receive this
cue. This is localized informational presentation using the shared Notice, not
a new validation, readiness or approval gate. Sparse plans with no recommendations
do not gain an invented per-item estimate.

No read/API/type/schema/normalization/migration/provenance change is made. No
persisted amount or historical run output is rewritten, and the API/aggregate
legacy provenance ambiguity remains open. Distinguishing future supplied and
unknown values still needs a separately reviewed compatibility design. Focused
HTTP-boundary UI controls are authored only; all app/type/lint/build/full-gate
qualification remains unrun under the current local runtime guard.

### Addition: the plan dialog shows who and which vendors back each route (Campaign Studio PRO-03) — 2026-12-18

A saved plan records, per asset, `internalMatch` (suggested members with a reason,
matching skills, gaps) and `matchingVendors` (directory vendors with a reason). The
plan dialog showed the route and a rationale and none of that.

- **Shown.** Under each recommendation: the people suggested (name, role, reason),
  the skills that match, what is missing for the asset, and the vendors matched
  (name, type, reason). `frontend/react/src/features/production/PlanMatches.tsx`.
- **A check on the route, by arithmetic.** `routeConcerns` warns when an in-house
  or hybrid route names nobody, and when a contractor, agency or hybrid route
  matched no vendor on file. A blank name does not count. It reads only the saved
  plan; it makes no call and judges nothing.
- **What is and is not grounded, said on the screen.** A vendor is always a row of
  the org's directory (PIC-1 drops any other at save). A person's name is the
  model's and is not checked against the team, and the dialog says so.

Not built: refusing or repairing a plan whose route is not backed (the model still
chooses the route, and the save still accepts it); checking a suggested person
against the team's profiles; showing the ranked team and vendors the planner was
given, beside what it chose.

### Addition: the plan dialog warns where a plan asks for more than it has (Campaign Studio PRO-06, part) — 2026-12-19

`frontend/react/src/features/production/PlanScope.tsx`, under the estimate in the
plan dialog. Every warning is arithmetic on the saved plan, and for the last one
on the campaign brief the plan was made from (`plan.briefId`, read with the brief
client). A plan with warnings can still be approved.

| Warning | Rule |
|---|---|
| Skills | An in-house or hybrid item whose own match lists skills the team lacks |
| Items over the total | The items' lowest costs add up to more than the plan's highest total (one currency only) |
| Milestone after delivery | A milestone dated after the delivery date |
| Delivery passed | The delivery date is before today and the plan is not completed |
| Over the campaign budget | The plan's lowest total is more than the brief's whole budget (same currency) |

- A date written in words is not compared; only `YYYY-MM-DD` is.
- The brief's budget is in minor units; it is converted by the currency's own
  minor unit, so yen are not divided by 100.
- A budget that could not be read is said in the dialog and never passes as fine.

Not built: a launch date (the brief has none to compare with); skills compared
with the team's profiles directly, not through the plan's own list; a budget
set aside for production, as distinct from the campaign's whole budget; the same
warnings at the moment a plan is approved.

---

## Addition 2026-12-22 — finish the production plan: who does it, what it really cost, who else could

> Status: Accepted (2026-12-22, user direction: build all planned work).
> Requirements: PRO-01, PRO-02 (past-work files only), PRO-03, PRO-07 (R2), PRO-08 (R3), PRO-09 (R4). PRO-04 and PRO-06 are
> already on main (`PlanEstimate.tsx`, `PlanScope.tsx`), as are vendor contacts and past projects.

### Context and boundaries audit

| Need | Owner today | Evidence |
|---|---|---|
| People, skills, growth interests | profiles (`profiles:profile`) | `backend/typescript/src/features/profiles/profilesService.ts:93`; edited at `frontend/react/src/features/profiles/ProfilePage.tsx:584` |
| Ranking people and vendors | production | `backend/typescript/src/features/production/productionContext.ts` `rankMember`, `rankVendor`, `gaps` |
| Saving a plan | production (`production:plan`) | `productionService.ts` `savePlan`, `cleanRecommendations`, `transitionPlan` |
| Writing a plan | pack node, one repair | `packs/feature.production.nodes/index.mjs:198` |
| Route warnings on screen | production page | `frontend/react/src/features/production/PlanMatches.tsx` `routeConcerns` |
| Web search with a vendor key | host | `backend/typescript/src/host/webResearchSurface.ts` (`suitability: 'durable'`, ADR 0502) |

What is missing, read from code:

- The save accepts an in-house route when the category has nobody on file. Only the page warns.
- A growth interest adds 1 to a hidden score. `RankedMember` has no reason field, so nobody can see it.
- Nothing records what an item really cost or how long it took.
- `growthInterests` can be edited, but nothing asks a person to keep the profile current.
- Vendors can only come from what the team typed in.
- A vendor's past-work files have a route (`routes.ts:220`, `setVendorPortfolio`) and no screen.

### Decision

#### D1 — A route the team cannot staff is not saved as in-house (PRO-03)

`checkRoutes(plan, context)` in `productionContext.ts`, pure. For each recommendation it infers the
category with the existing `inferCategory`. When that category is in the context's `gaps` **and** no
ranked member matches it, `internal` is invalid; `contractor`, `agency` and `hybrid` are allowed.

- The plan-generate node calls the check through the surface before `savePlan`. A violation feeds the
  node's **existing** one repair, with the asset and the missing skill named. A second violation is a
  typed failure `route_not_staffed`. The host never rewrites the model's route: that would show a
  reason the model did not give.
- `savePlan` runs the same check for run-written plans, so another writer cannot skip it.
- A person editing a draft may keep an in-house route by adding `routeOverride: { reason }`. The page
  shows the reason. A person may know about a skill nobody recorded.
- An asset whose category cannot be inferred is not judged, and the page says "not checked".

#### D2 — Growth matches are named (PRO-07)

`RankedMember` gains `growthMatches: string[]`, filled only from `growthInterests`, never from the
`interests` fallback. The prompt section adds "wants to grow in: …". A suggested member in a saved plan
gains optional `stretch?: { interest: string }`, kept by `cleanRecommendations` only when the ranked
context holds that interest for that person. The page shows a "Stretch assignment" chip with the interest.

Suggested members also gain optional `userId`, kept only when it is a ranked member's. The page then
shows the real name from profiles at read time and stores no name. This closes the residual noted in
`productionService.ts`: `eraseProductionSubject` can now clear a suggestion by id.

#### D3 — Actual cost and time (PRO-08)

`ProductionRecommendation` gains a stable `itemId`, assigned at save. Actuals are a new field on the plan,
not a new store:

```ts
actuals?: Array<{ itemId: string; cost?: number; currency?: string; hours?: number;
                  deliveredOn?: string; vendorId?: string; note?: string; by: string; at: string }>
```

- Written by `PUT …/plans/:planId/actuals/:itemId`, allowed while the plan is approved, in production or
  completed. It is a CAS write that changes no approved content, so the ADR 0728 `plan_not_draft` guard
  and the approval hash stay as they are.
- `cost` is read and written only with `canSeeVendorPricing`. Others see hours and dates.
- Variance is arithmetic on one currency. A different currency shows both amounts and no percentage.
- `priorActuals(tenantId, orgId, categories)` gives the planner at most 20 past items per category as
  count, median cost and median hours. Under 3 items it returns nothing, and the plan says "no history".
  The priced half goes only into the prompt-only section, as `vendorSectionPriced` does today.

#### D4 — Keep profiles current (PRO-01)

`profiles` adds `isStale(profile)`: skills or availability confirmed over 180 days ago. "Confirm" on the
person's own profile stamps `capabilitiesConfirmedAt`. The production page shows "3 of 8 profiles are over
six months old". A person sees the prompt on their own profile page. No email, and no one is named to
colleagues.

#### D5 — Look outside for a vendor (PRO-09)

A "Search outside" button on the vendor directory, plus `openwop:production.find-vendors` on the existing
planner agent. Both call the host web search with `suitability: 'durable'`, so without a configured search
key the answer is a plain "not set up", never made-up results.

- Results are not vendors. Each shows its title, its address and "Found on the web, not checked".
- "Add to directory" opens the existing vendor form with name and website filled in. A person saves it.
  The row records `source: { kind: 'web', url, foundAt }`.
- The query is category and region only. No client name, brief text or budget leaves the app.
- Page text is fenced as untrusted before any model reads it (`host/untrustedContent.ts`).

Why one more agent tool: `openwop:production.get-vendors` reads the directory and must keep meaning that.
Mixing web results into it would present strangers as the team's vendors.

#### D6 — Past-work files on the vendor (PRO-02)

The vendor form gains "Past work files", using the app's existing media picker and the existing portfolio route. The vendor card shows
the pictures and file names, each opened through the media library's own access check. The route keeps only tokens the caller can read
in this org, so a guessed token from another client is refused.

### Matrix

| # | Item | Answer |
|---|---|---|
| 1 | Package | `features/production`, one field in `features/profiles` |
| 2 | Toggle | `production`, unchanged |
| 3 | Workflow surface | `ctx.features.production` gains `checkRoutes` and `priorActuals` |
| 4 | Node pack | `feature.production.nodes`, minor bump |
| 5 | Chat | the existing planner agent; one read tool (D5) |
| 6 | Agent pack | `vendor.openwop-app.production.agents`, allowlist only |
| 7 | Public surface | none |
| 8 | Access | `workspace:read` / `workspace:write`; money needs `canSeeVendorPricing` |
| 9 | Replay | the node records the context it used, so a fork reads the recorded one; search results are recorded run events |
| 10 | Frontend | `ProductionPage.tsx`, `PlanMatches.tsx`, `PlanEstimate.tsx`, `ProfilePage.tsx`; 4 locales |

**RFC verdict:** none. Host routes and packs only.

**Erasure and export.** `actuals.by` and `suggestedMembers.userId` join the `production:plan` PII list and both
subject functions. No new collection.

### Alternatives

- *Rewrite a bad route in code.* Rejected: the shown reason would then be false.
- *A separate actuals store.* Rejected: it would need its own erasure, export and cascade for one list.
- *A paid vendor marketplace API.* Rejected as a first step: no account exists. D5 leaves room for one.

### Phases (each one PR)

| Phase | Files | Accept when | Tests and sabotage |
|---|---|---|---|
| P1 routes and growth (D1, D2) | `productionContext.ts`, `productionService.ts`, `surface.ts`, the node pack, `PlanMatches.tsx` | an uncovered skill can only be saved with outside help or a person's reason; a stretch chip names a real interest | `production-context.test.ts`, `production-plan-reject-invalid.test.ts`, `planMatches.test.tsx`. Sabotage: skip the check in `savePlan`; take `stretch` from the model unchecked |
| P2 actuals (D3) | `productionService.ts`, `routes.ts`, `PlanEstimate.tsx` | variance shows; approved content and its hash do not move; a caller without pricing sees no cost | `production-route.test.ts`, `production-plan-approval-attests-content.test.ts`, `planEstimate.test.tsx`. Sabotage: return cost without the pricing check |
| P3 profile freshness and past work (D4, D6) | `profilesService.ts`, `profiles/routes.ts`, `ProfilePage.tsx`, `ProductionPage.tsx`, `production/routes.ts` | confirm clears the prompt; the production page shows a count and no names; files show on the vendor; another org's token is refused | `profiles-route.test.ts`, `production-route.test.ts`, `vendorContactPastWork.test.tsx`. Sabotage: any edit counts as a confirm; skip the token check |
| P4 outside search (D5) | `agentTools.ts`, `routes.ts`, `ProductionPage.tsx`, the agent pack | no key gives "not set up"; nothing is added without a person | `production-agent-tools.test.ts`. Sabotage: use `answer-only` suitability |

**Overlaps.** P1 and P2 both edit `productionService.ts`: run in order. The brief that goes to a contractor is
the ADR 0353 addition (brief terms and send). Vendor task cards are ADR 0958 P4.

### Open questions, with the default taken

- Stale after how long? **180 days.**
- May hours be recorded without cost? **Yes.**
- Convert currencies? **No.** Show both amounts.
