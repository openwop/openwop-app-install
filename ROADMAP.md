# ROADMAP.md — openwop-app feature port

Shared animated films are a net-new host program tracked in
[ADR 1075](docs/adr/1075-shared-html-film-timeline-and-presenter.md). The first
implementation covers deterministic cue evaluation, canvas persistence, manual
controls and a private presenter/audience split. Narration/performance tracks,
richer timeline authoring, public release/export, remote audience sessions and
AI authoring remain later increments; no protocol expansion is required for
this initial host-local feature.

The sequenced plan for porting key product capabilities from the **MyndHyve**
platform into openwop-app, as toggle-gated feature packages.

> **Source of truth for the port:** `/Users/david/dev/myndhyve/FEATURES.md`
> (§ references below point at its sections).
> **Target architecture:** every feature here is a self-contained package per
> [`docs/adr/0001-feature-first-package-architecture.md`](docs/adr/0001-feature-first-package-architecture.md)
> — backend `src/features/<id>/`, frontend `src/features/<id>/`, `feature.<id>.*`
> packs, gated by a server-authoritative toggle (see [`FEATURES.md`](FEATURES.md)
> § "How the feature-toggle system works").
> **How to read this:** the Overview table is the contract; the Build sequence
> shows what unblocks what; each ADR block carries the per-feature detail.
> **Net-new (non-port) programs are planned elsewhere:** **KickTodo** (branded
> distribution + `kicktodo-*` feature packages) lives in
> [`docs/kicktodo-prd.md`](docs/kicktodo-prd.md) §12 (wave plan) and ADRs
> 0412–0432 — intentionally absent from the port tables below;
> [`FEATURES.md`](FEATURES.md) remains the feature catalog of record.
> The **KickTodo experience/design layer** — the three-workspace IA + design law
> over those existing packages (participant / creator / admin), from
> [`docs/kicktodo-ux-ui-recommendation.md`](docs/kicktodo-ux-ui-recommendation.md)
> — is **ADRs 0436 / 0437 / 0438**. These are frontend/UX design decisions (no new
> toggle, pack, or wire), so they carry **no** `FEATURES.md` toggle row; each
> rides its composed packages' existing toggles and gates its polish on the §16
> UX-0 blocker remediation (the grade-D `KTFULL-B*` audit).
> The **original-intent gap closure** — from
> [`docs/kicktodo-original-intent-coverage.md`](docs/kicktodo-original-intent-coverage.md)
> §5 — is **ADRs 0443 / 0444 / 0445** (participant rhythm & planning; invite +
> coached-session loops; creator revenue share & payouts). All three are
> **extensions** of existing `kicktodo-*` packages (stable toggles, host-ext, no
> wire); 0445 composes the platform Commerce-Connect money lane and is the one
> that finally licenses real-currency earnings on the creator surface.

## Conventions for this roadmap

- **ADR number** — each feature gets its own Architecture Decision Record under
  `docs/adr/NNNN-<slug>.md`, authored **before/with** the implementation per
  CLAUDE.md § "Tracking architectural changes". Numbers are sequential and
  zero-padded; `0001` is taken (feature-first architecture), so this port starts
  at **0002**. Author each with the `/architect` skill — every feature here
  touches auth, RBAC, or replay/fork safety, which is exactly when an ADR matters.
- **Toggle id** — stable kebab id used by the feature-toggle registry; survives
  the move from this roadmap → `FEATURES.md` § "Current features".
- **Pack slug** — the `feature.<id>.*` pack(s) published to **`packs.openwop.dev`**
  (signed: SHA-256 SRI + Ed25519 over `pack.json` per the registry pipeline).
  Pack presence is decoupled from toggle state, so historical runs always resolve
  their nodes (FEATURES.md § "Replay-safe variant stamps").
- **Status legend:** 🔵 Planned · 🟡 In Progress · 🟢 Done · ⚪ Exists (extend)

## Per-feature workflow (applied to every ADR below — do NOT execute yet)

Each feature, when its turn comes, follows the same lifecycle. This roadmap only
*plans* the sequence; nothing here ships until its ADR is accepted.

1. **Author the ADR** (`docs/adr/NNNN-<slug>.md`, Status: Proposed) — decision,
   alternatives, phased plan, open questions. Use `/architect`.
2. **Build the package** — backend `src/features/<id>/` (service + routes gated by
   `resolveOne('<id>', subject).enabled`) + frontend `src/features/<id>/`, appended
   to `BACKEND_FEATURES` / `FRONTEND_FEATURES` (no edits to core route/nav code).
3. **Ship its packs** — `feature.<id>.*` under `packs/`, declared in `requiredPacks`,
   then **published to `packs.openwop.dev`** through the signed registry pipeline.
4. **Document it** — add a row to **this repo's** [`FEATURES.md`](FEATURES.md)
   § "Current features"; mark the ADR `implemented` (phase→commit/test table).
5. **Verify** — `( cd frontend/react && npm run build )` + `( cd backend/typescript && npm test )`.

---

## Overview

| ADR  | Feature                     | Toggle id  | Depends on        | Pack slug                | Status      | MyndHyve § |
|------|-----------------------------|------------|-------------------|--------------------------|-------------|------------|
| 0002 | Users & Authentication      | `users`    | —                 | `feature.users.*`        | 🟢 Done · 🟢 ADR 0617 (lifecycle events + nodes) + ADR 0621 (session epoch) implemented 2026-09-02 | Authentication & Identity |
| 0003 | Canonical identity + session binding | — (core auth) | 0002     | — (core auth)            | 🟢 Done     | (refines 0002; RFC 0048 owner) |
| 0004 | Org invitations (orgs/roles → accessControl) | `orgs` | 0002, 0003 | `feature.orgs.nodes` (ADR 0622) | 🟢 Done · 🔵 ADR 0622 (lifecycle events + invite node) + ADR 0564 (decline, Accepted) 2026-09-02 | Workspaces & Teams (via accessControl) |
| 0005 | User Profiles               | `profiles` | 0002              | `feature.profiles.*`     | 🟢 Done (full parity) · 🔵 ADR 0624 (honest `get` node + lifecycle events + completeness guidance) Proposed 2026-09-02 | Production Intelligence (Team Profiles) |
| 0006 | Roles & Permissions (RBAC) — extends `accessControl` (RFC 0049) | — (core) | 0003, 0004 | — | 🟢 Done (Phases 1–3) | Enterprise (RBAC), Admin Panel |
| 0007 | Media Library               | `media`    | 0004, 0006        | `feature.media.*`        | 🟢 Done     | Page Builder (Media), Feature Architecture |
| 0008 | CRM (full port)             | `crm`      | 0004, 0006        | `feature.crm.*`          | 🟢 Done (extended) · 🟢 ADR 0627 (fork-guarded writes + one-site events + tenant RBAC + PII tombstones + Gmail pin) implemented 2026-09-03 | CRM System |
| 0009 | CMS + Page Builder          | `cms`      | 0004, 0006, 0007  | `feature.cms.*`          | 🟢 Done     | CMS System, Page Builder |
| 0010 | Notifications (migrate + upgrade) | `notifications` | 0002, 0004, 0006 | `feature.notifications.*` | 🟢 Done (Phases 1–3) | Notifications |
| 0011 | Knowledge Base / RAG        | `kb`       | 0004, 0006, 0007  | `feature.kb.*`           | 🟢 Done (Phases 1–3) · 🟢 ADR 0643 (self-completing reindex + minimal write surface + KB lifecycle events + the port-binding witness) implemented 2026-09-04 | Knowledge Base (RAG) |
| 0012 | Publishing & SEO            | `publishing` | 0004, 0006, 0007, 0009 | `feature.publishing.*` | 🟢 Done (Phases 1–3) | Publishing & SEO |
| 0013 | Sharing (public links)      | `sharing`  | 0004, 0006, 0009, 0011 | `feature.sharing.*`      | 🟢 Done (Phases 1–3) | Sharing |
| 0017 | Forms (public builder → CRM contact) | `forms` | 0006, 0008, 0012 | `feature.forms.*` | 🟢 Done (Phases 1–3) | Forms |
| 0018 | Analytics (public-surface measurement) | `analytics` | 0006, 0012, 0020 | `feature.analytics.*` | 🟢 Done (Phase 1 + FE) | Analytics |
| 0019 | Email Marketing (campaigns over CRM) | `email` | 0006, 0008, 0020 | `feature.email.*` | 🟢 Done (Phases 1–2 + FE) | Email Marketing |
| 0020 | Consent & Compliance (enforcement gate) | `consent` | 0006 | `feature.consent.*` | 🟢 Done (Phases 1–3) | Consent & Compliance |
| 0021 | Collaboration / Comments    | `comments` | 0006, 0009, 0010, 0011 | `feature.comments.*` | 🟢 Done (Phases 1–3 + extension surface) | Collaboration & Presence |
| 0022 | Marketplace (browse + install packs) | `marketplace` | 0001, 0006 | `feature.marketplace.*` (composes signed registry) | 🟢 Done (Phases 1–4 + ADR 0014 surface — listings projection + superadmin-gated install delegating to `registryInstaller` + reviews/ratings store + `ctx.features.marketplace` + signed node/agent packs + FE page + 18 route tests) | Marketplace |
| 0023 | Executive Assistant / Chief-of-Staff — memory graph + scheduled perception/action loops + prioritization, **RAG via `kb`**. §Correction (2026-06-13): the capability is **decoupled from `roleKey`** → core, `agentProfile`-activated (ADR 0031); foundation of the 10-twin suite | `assistant` | 0024, 0025, 0014, 0001, 0015, 0006 | `feature.assistant.{nodes,agents}` (thin — graph/logic only) | 🟢 Done (graph + packs + prioritization + FE + capability decouple; loops deploy-gated) | (new product — not a MyndHyve port) |
| 0024 | Connections — generic per-user/org credential broker (Google/Slack/ServiceNow/Zoom) for the existing MCP/HTTP/integration nodes | `connections` (graduated always-on, §Correction) | 0002, 0003, 0006, 0015 | — (composes core node packs; reuses BYOK + RFC 0076/0079) | 🟢 Done (Phases A–D + §4 integration adapters: HTTP injection · Slack · email · SMS · push · MCP) | (host capability — net-new) |
| 0025 | User/Agent orchestration symmetry — auto-provisioned personal boards + polymorphic board owner; approvals via heartbeat/Notifications | (folds under `profiles`) | 0005, 0015, RFC 0086/0052 | — (generalizes `host.kanban`) | 🟡 In Progress (Phase 1 done — board owner + auto-provision) | (foundational — net-new) |
| 0030 | Outbound MCP client — per-user-authed external MCP tool calls (`ctx.mcp.{invokeTool,readResource,listTools}`); the consuming half of RFC 0020 | — (host capability) | 0024, 0027, 0028 | — (composes `core.openwop.mcp`; reuses RFC 0093/0079) | 🟢 Done (Phase 1 + 2a SSE/Streamable-HTTP; Phase 2b `subscribe-resource` deferred) | (host capability — net-new) |
| 0031 | **Rich `agentProfile` host-ext + seed-all-properties** — config params, permissions, HITL, escalation, channels, admin controls, risk/compliance, `requiredConnections`, metrics, `capabilities`, 4→3 autonomy map; `GET/PUT /host/openwop-app/agents/:id/profile` + view/edit UI | — (host-ext, non-normative) | 0023, 0024, 0025 | — | 🟢 Done | Enterprise Work-Twin suite |
| 0032 | **Work-twin persona reconciliation** — seed ONLY the 10 canonical twins; retire the legacy 5 (guarded migration); reuse Iris as the Chief-of-Staff twin; per-twin owner bindings (crm/csm/kb/…) | — (demo seed) | 0023, 0031, 0016, 0008, 0011 | composes the `tmpl.*` template pack | 🟢 Done | Enterprise Work-Twin suite |
| 0033 | **Work-twin connector reachability + day-1 honesty matrix** — `requiredConnections` activation gating (fail-closed / `supported:false`); RFC 0095 connection packs (m365/jira/salesforce/notion/workday); google/slack via brokered HTTP correction | — (host) | 0024, 0030, 0031 | RFC 0095 connection packs | 🟢 Done (day-1; external-event triggers + async A2A deferred = RFC-gated) | Enterprise Work-Twin suite |
| 0144 | **Access Hub — unified credentials & access console** — collapses the eight scattered `Access & data` nav entries into one `/access` tabbed console (Credentials: Keys·Connections·Voice·Endpoints / Identity: Orgs·People·Roles·Capability-firewall) with a **Workspace·Personal** scope pill (retires `/profile?tab=connections`). Frontend-only IA: the hub **projects from the existing `FEATURES` nav manifest** (a `hubTab` annotation + reuse of `resolveNav` gating — no second registry) + a new shared `ui/Tabs`; the pill is backed by a real `scope` prop on `KeysPage`/`ConnectionsManager` (BYOK `ws:`/`user:` tenant). No backend, no service, no wire. Per-project Sources stays in the project tab (pointer only). **§Correction 2026-06-26: graduated to always-on, toggle retired** (Connections/Users precedent) — the four subsumed entries dropped their standalone nav; backend toggle feature deleted. | — (graduated always-on) | 0001, 0006, 0015, 0024 | — (frontend shell; no pack) | 🟢 Done (graduated 2026-06-26) | (host IA — net-new) |
| 0153 | **Canvases & Projects program (umbrella) — incl. the `app-builder` visual editor** — canvas-as-artifact substrate + 5 canvas types (slides, **app-builder**, campaign-studio, drawings, cad): closed component catalog → agent prompt + palette + validation; run artifact seeded into an editable `host.canvas` working copy; full-screen editor at `/app-builder/:canvasId` (palette, screen tabs, outline select, property panel, optimistic save). *(Row added retroactively 2026-07-06 — the program had no ROADMAP row.)* | `app-builder` (OFF, tenant, Canvases) + one toggle per canvas type | 0055, 0056, 0046, 0058, 0083, 0152 | `feature.app-builder.{nodes,agents}` + per-canvas packs | 🟢 Done (Track 1 implemented; Track 2 FE-plugins deferred/RFC-gated → later shipped via ADR 0300) | App Builder (canvas) |
| 0172 | **Production Intelligence — Vendor Directory + AI production planning** — completes the MyndHyve "Production Intelligence (CS-010)" port that ADR 0005 started (0005 shipped Team Profiles only). Net-new **`Vendor`** entity (external contractors/agencies: capabilities · quality ratings · price ranges · contract status) owned by the `production` package, **referencing** a CRM `companyId` (not forking CRM `Company`); a **ProductionContextBuilder** ranking team (composes `profilesService.listProfiles` — no fork) + vendors by channel/skill into token-capped AI context; a **ProductionPlanService** recommending per-asset routing (internal/contractor/agency/hybrid) w/ budget/timeline. **Port-not-clone (audit 2026-06-30):** the plan is a **run-output artifact** (ADR 0083/0055) via a `production.plan.generate` node, NOT a doc bound to `CampaignBrief`; portfolio KB indexing **extends the KB `managed` union to `'production'`** (`strategyKnowledgeService` template — no new vector store); `production` toggle / route / `ctx.features.production` confirmed collision-free. Primary consumer: the Campaign Studio brief/orchestration DAG (0156/0158). **Gap:** Profiles has no `ctx.features.profiles` surface — the `production` surface reads profiles directly. | `production` | 0005, 0008, 0011, 0014, 0006, 0015 (+ consumes 0156/0158) | `feature.production.{nodes,agents}` | 🟢 Done (ADR 0172 implemented — Phases 1–5 + extension surface; Vendor Directory + ctx.features.production + node/agent packs + production.plan artifact + managed KB + FE; 2026-07-01) | Production Intelligence (CS-010) |
| 0173 | **Code Export (multi-framework)** — EXTENDS `app-builder`: server-side generation of framework-native source (React+Tailwind/styled, Vue+Tailwind, HTML/CSS) from the `canvas.app-builder` closed model → scrubbed ZIP as a **Media asset token**; first `ctx.features['app-builder']` surface + export node. **Port-not-clone:** server-side generate→Media (not client JSZip); RN/Flutter + GitHub-deploy deferred (Partial upstream). ⚠️ do NOT mutate the normative `canvas.app-builder.export[]` facet — host-ext route instead. | `code-export` (gates export route/UI; app-builder unchanged) | 0007, 0014, 0006, 0015 · extends app-builder | extends `feature.app-builder.nodes` (1.1.0 +export) | 🟢 Done (ADR 0173 implemented — Phases 1–3: generators + export route + ctx surface + node + editor UI; RN/Flutter deferred; 2026-07-01) | Code Export (Multi-Framework) |
| 0174 | **Market Intelligence (completion — a workflow-library, NOT a package)** — records the already-shipped 10 `vendor.myndhyve.market-intel-*` node packs + the live `market-intel.digest` chain (ADR 0149/0163); adds ONE net-new node `market-intel-shift-detect` (extends insights-suite `variance-compute`) + a scheduled shift-digest chain; closed-loop via ADR 0039 proposals/goals — **no Learnings store/dashboard** (ADR 0082 law). Connectors superseded by provider-native web search (0101). | — (no toggle; packs decoupled) | 0149, 0163, 0082, 0084, 0011, 0039, 0052, 0034 | `vendor.myndhyve.market-intel-*` (+1 shift-detect) + chains | 🟢 Done (ADR 0174 implemented — shift-detect node + shift-digest chain 1.1.0; closed-loop = ADR 0039 composition, no net-new store; 2026-07-01) | Market Intelligence |
| 0175 | **Messaging Gateway (Slack/Discord/Telegram) — a Connections+Triggers extension, NOT a package** — inbound leg already built (`connections/inboundWebhooks.ts`, Slack wired); adds Discord (Ed25519) + Telegram (secret-token) as additive `InboundProvider`s + host normalizers → RFC 0099 `TriggerEvent{source:webhook}` + ADR 0034 dispatch (`executeRun` already closes MyndHyve's M5 Partial); slash `/help /status /pair` host-local replies, `/run`→trigger→run. ⚠️ rejects first-class per-platform `TriggerEvent.source` (would need an RFC). | — (extends `connections`) | 0024, 0034, 0126 · RFC 0099/0083/0006 (Accepted) | RFC 0095 connection packs (discord/telegram) | 🟢 Done (ADR 0175 implemented Phases 1–3 — Discord+Telegram inbound, slash cmds, conversational resume via pickResumeInterrupt+resolveAndResume; 2026-07-01) | Messaging Gateway |
| 0176 | **Subscriptions & Billing (reverses the explicit cut, additively)** — new `billing` package: subscription/plan state + a NET-NEW prepaid **AI-token balance ledger** (drawn down BEFORE the managed daily-cap); Stripe host-side via BYOK, **demo-mode default** (no key ⇒ no-op); Stripe webhook = an additive `InboundProvider` on the connections-inbound seam. Plan-tier gating = ONE central `resolveEntitlements` + usage-LIMITS as `GovernancePolicy` (0106/0077) + one opt-in guard — **never per-feature edits** (the blast-radius trap). Seats = org membership. **R-1 (MyndHyve cutover): every existing Stripe integration works day-1 against the existing account — no re-provisioning** (config-driven price catalog / no baked price IDs · Stripe-id-preserving state importer · webhook event-parity + `event.id` idempotency · hosted portal/checkout on the live account). Live mode is Phase-1, not deferred; demo-mode is only the fresh-OSS default. | `billing` | 0015, 0006, 0024, 0106, 0077 (+ orgs, managedProvider) | — (host-ext; Stripe connection pack) | 🟢 Done (ADR 0176 implemented Phases 1–3 + R-1 — billing package, token-balance ledger, config catalog, idempotent Stripe webhook, id-preserving importer, entitlement resolver+limits+guard, balance-before-cap enforcement seam, checkout session, FE panel; live Stripe SDK = operator last-mile; 2026-07-01) | Subscriptions & Billing |
| 0177 | **E-Commerce (reverses the explicit cut, additively; Phase 1 = catalog + orders, payment demo-mode)** — new `commerce` package: Product (physical/digital/service + variants/SKU; images+downloads via **Media tokens**, the `/assets/:id/use` cap = the download-limit primitive), Order + lifecycle state machine (pending→paid→fulfilled→refunded→canceled + separate fulfillment axis) on real persistence, inventory decrement/restore. Customer = a CRM `contactId` link (no net-new Customer). Payment **demo-mode/external-intent** (`not_configured`, faithful — no capture). Coupons net-new. **Deferred:** affiliate/payout (1687 LOC), real Stripe capture+webhook, public storefront, multi-currency. | `commerce` | 0007, 0008, 0024, 0019, 0020, 0013, 0015, 0006 | `feature.commerce.{nodes,agents}` | 🟢 Done (ADR 0177 implemented Phases 1–3 — catalog + order lifecycle + inventory + CRM contact + demo-mode payment; ctx.features.commerce + node/agent packs + order-confirmation; coupons + public storefront; real-Stripe capture = operator last-mile; 2026-07-01. Live Stripe since 2026-10-06; trust boundaries hardened by ADR 0875, 2026-10-11) | E-Commerce |
| 0178 | **UCP (Universal Commerce Protocol) server adapter** — EXTENDS `commerce`: a UCP-conformant Shopping surface (https://ucp.dev) that PROJECTS the commerce catalog/cart/checkout/orders so external AI agents can transact against an openwop-app merchant. Identity = Connections OAuth 2.0 (0024); payment = AP2 mandate → the commerce/billing intent (demo-mode default); rides the **A2A server (RFC 0100)** + **inbound MCP server (RFC 0020)** as UCP's built-in agent transports (ADR 0087 pattern). Merchant stays Merchant of Record; tenant-from-resource public surface. **No parallel order/auth/payment/transport** — pure protocol translation over commerce. Server (merchant) side only; the UCP **client** (shop external merchants) is a separate future capability. | `commerce-ucp` (gates the UCP surface; commerce unchanged) | 0177, 0024, 0176, 0100, 0020, 0013, 0007 | (rides MCP; A2A = generic commerce-agent reachability, out of scope; UCP-client node pack is the future client ADR) | 🟢 Done (ADR 0178 — all 4 phases; MCP transport shipped; A2A closed out-of-scope per /architect; AP2 demo-mode, 2026-07-01) | UCP (ucp.dev — net-new, 2026-07-01) |
| 0188 | **UCP (Universal Commerce Protocol) buyer/client half** — EXTENDS `commerce` with the deferred outbound half of 0178: THIS host's agents/workflows **discover → search → cart → (HITL-approved) pay (AP2) → track** against **external** UCP merchants. **Composes, never builds:** the **outbound MCP client** (`host/mcpClient.ts` = RFC 0020's other half, `ctx.mcp.*`) for transport; **Connections** (the external merchant as a `reach:'mcp'\|'openapi'` provider manifest + BYOK credential, RFC 0095) for identity; the **tool-approval ledger + capability-firewall** (`mcpApproval:'always'` → `interrupt.approval`) as the mandatory HITL **spend gate** (NOT `managedBalanceHook` — that's AI-token metering); the **egress policy** (RFC 0079) for SSRF-guarded outbound. **Authors** typed AP2 `IntentMandate`/`CartMandate`/`PaymentMandate` beside the server's `ap2.ts`. **New `UcpPurchase` store** (buy-side — distinct direction from the sell-side `Order`, no fork). NO public surface (outbound/internal); NOT advertised on the OpenWOP wire. Highest-risk surface → money movement is **approval-gated + per-org capped, fail-closed**; live AP2 VC signing + settlement demo-mode-deferred. | `commerce-ucp-buyer` (OFF, tenant; independent of `commerce`/`commerce-ucp`) | 0177, 0178, 0024, 0176, 0010, 0007 · RFC 0020/0079/0093/0095 (Accepted) | `feature.commerce.buyer.{nodes,agents}` (discover/search/buildCart/checkout↯/trackOrder + Procurement concierge) | 🔵 Planned (ADR 0188 — Proposed; host-extension, no OpenWOP RFC) | UCP client (ucp.dev/AP2 — net-new, no MyndHyve baseline) |
| 0271 | **Commerce Merchandising Program (umbrella)** — the conversion layer over the commerce transaction spine (ADR 0177 series): 5 sub-ADRs (MERCH-A…E) composing the catalog + `resolvePrice` + `host/variantAssignment` bucketing/z-test + `priority-matrix/scoring` + CRM segments + the one chat. Records the 7 boundary rulings (one price resolver, one bucketer, one ranking engine, CRM owns segments, chat = agent+node pack, order-decisions snapshot) that keep it from becoming a second stack. Companion: `docs/research/commerce-merchandising-gap-analysis.md`. Carries no code itself. | — (umbrella) | 0177, 0224, 0225, 0236, 0059, 0211, 0058 | — | 🔵 Planned (ADR 0271 — Proposed; host-ext, no RFC) | Commerce Merchandising |
| 0272 | **Sales Territory Management** — the sales-org layer over CRM (ADR 0008/0208-0213). Layered **Type→Model→Territory** hierarchy where a **Model** has a **Planning→Active→Archived** lifecycle (one active per org drives access + forecast — a re-org is previewable before it bites). Filter-based auto-assignment (rules → materialized `Assignment`s), **per-territory + per-rep quotas** with hierarchy rollup (extends `reportService`, reuses the weighted-pipeline math), and **territory-scoped record visibility** — the first row-level ACL on CRM, enforced by **extending accessControl** (position→visibility, role→authority; honors ADR 0006's authority-from-roles invariant), the same host-side ACL class as `sharing` (ADR 0013). Reps **reference** accessControl members (no parallel people store); hierarchy reuses the org-chart **acyclic-validation pattern**, not its store (agents-only, RFC 0087 §B). Deferred: geo maps (concept 9), rep commissions (5), dealer/PRM (7/8). | `territories` (OFF, tenant) | 0008, 0208-0213, 0006, 0013, 0014, 0015 | `feature.territories.{nodes,agents}` | 🔵 Planned (ADR 0272 — Proposed; host-extension, **no OpenWOP RFC** — rides Accepted RFC 0049) | (net-new; sales-org deep-dive, no MyndHyve baseline) |
| 0273 | **MERCH-A — Recommendations + upsell/cross-sell + FBT** — full-funnel placements (PDP/cart/checkout/post-purchase), **margin-aware** ranking via retargeted `priority-matrix/scoring`, live CRM-segment targeting, per-placement holdout via `variantAssignment`. FBT = a derived co-occurrence cache mined from `Order` lines (ADR 0211 "derived cache, never authoritative"). Post-purchase settles via a fresh Stripe checkout (1-click no-reauth = logged fast-follow). | `recommendations` | 0177, 0059, 0236, 0211, 0018, 0058, 0073 | `feature.recommendations.{nodes,agents}` (Merchandiser agent) | 🟢 Done (ADR 0273 implemented — PRs #1316–#1331; status synced 2026-07-06) | Commerce Merchandising |
| 0274 | **MERCH-B — Promotions engine + loss-leader tooling** — a rules layer computing a discount **delta against `resolvePrice`** (threshold/BOGO/tiered/scheduled/stackable/segment), never a second pricing path; subsumes flat coupons as `type:'code'`. **Loss-leaders** = anchor/promote-the-SKU + **budget/quantity caps at the CAS choke point** + **attach-rate/basket-margin** added to `commerceSummary` (judged on basket margin, not SKU margin). Over-budget offers park in the ADR 0221 approvals inbox. | `promotions` | 0177, 0224, 0221, 0236, 0211, 0058 | `feature.promotions.{nodes,agents}` (Promotions Manager agent) | 🟢 Done (ADR 0274 implemented — PRs #1316–#1331; status synced 2026-07-06) | Commerce Merchandising |
| 0275 | **MERCH-C — Discovery: faceted + semantic search + collections + merch rules** — facets over typed `productFields`; semantic recall reusing the host `db.vector` (KB precedent, no second embedding store); collections (manual + rule-based/dynamic) + one-level taxonomy; **pin/boost/bury** merch rules over the ranked set with a **preview before activation** + holdout (the Algolia-Merchandising-Studio pattern). | `discovery` | 0177, 0257, 0011, 0059, 0236, 0211 | `feature.discovery.nodes` (+ shared Merchandiser agent) | 🟢 Done (ADR 0275 implemented — PRs #1316–#1331; status synced 2026-07-06) | Commerce Merchandising |
| 0276 | **MERCH-D — Bundles / composite products** — **extends `commerce` in place** (ADR 0224/0238 depth precedent — no new package/toggle): additive `Product.kind:'bundle'` + `components[]`, **component-weighted pricing** + **component inventory decrement** via the CAS stock ledger; fixed + mix-and-match. Bundle discount = a MERCH-B promotions reward. | — (rides `commerce`) | 0177, 0224, 0274, 0257 | extends `feature.commerce.nodes` (+`product.bundle.upsert`) | 🟢 Done (ADR 0276 implemented — PRs #1316–#1331; status synced 2026-07-06) | Commerce Merchandising |
| 0279 | **MERCH-E — Product subscriptions (subscribe-and-save)** — **extends `commerce` + composes `billing`** (no new package/toggle): a `Product.subscription` opt-in; checkout creates a Stripe subscription via the single `billing/stripeApi` client; each `invoice.paid` webhook → `createOrder` (Stripe is the only recurrence clock — no host tick). Switch-to-subscription upsell composes MERCH-A. | — (rides `commerce`; recommends `billing`) | 0177, 0176, 0224, 0274 | extends `feature.commerce.nodes` (+subscription verbs) | 🟢 Done (ADR 0279 implemented — PRs #1316–#1331; status synced 2026-07-06) | Commerce Merchandising |
| 0294 | **Funnel A — funnel entity + builder + per-step analytics + experiments** — the funnel spine of the Funnel Program (ADR 0293, closes the MyndHyve full-funnel migration residue: `docs/research/funnel-migration-gap-analysis.md`). Steps = CMS pages; routing pure-function; analytics on the CDP event spine; experiments via the shared `variantAssignment`. | new `funnels` package (thin composition) | 0009, 0012, 0236, 0269, 0222/0267, 0177 | `feature.funnels.{nodes,agents}` (Phase 6) | 🟢 Done (ADR 0294 implemented — all 6 phases 2026-07-06, PRs #1413/#1415/#1418/#1419/#1420/+P6; 0296→0295→0297 follow) | Funnel Program |
| 0295 | **Funnel B — custom domains for published content** — hostname-PK rows + TXT ownership verification + re-check sweep (disable-don't-delete), the fail-closed org-pinned public-only host guard, per-domain rate budgets; TLS/LB = operator infra (GCLB cert map, DEPLOY.md recipe). | new `custom-domains` feature + `host/customDomains` + `middleware/customDomain` | 0012, 0294, 0293 | — | 🟢 Done (ADR 0295 host-side implemented 2026-07-06; cert-map automation = follow-on) | Funnel Program |
| 0296 | **Funnel C — order bumps + one-click post-purchase upsell chains** — bumps priced into the single charge (route-derived origin, promotions whole-order), consent-saved payment methods (references only, seam-pruned), off-session one-click chains w/ SCA fallback + decline routing + depth/dup guards; env-gated OFF. | extends `commerce`/`billing` in place | 0294, 0177, 0176, 0274, 0273 | — | 🟢 Done (ADR 0296 implemented 2026-07-06; operator SCA review gates enabling) | Funnel Program |
| 0297 | **Funnel D — adjacent monetization rulings + the three IN builds** — D1 consent-gated pixels + hashed/deduped conversions relay (delivery transport = follow-on); D2 affiliate ref capture + payout CSV; D3 explainable lead scoring. OUT w/ revisit triggers: webinars, membership, booking, social proof, video studio, email-provider breadth. | campaign-connectors / commerce / crm growth | 0293, 0294, 0296, 0177, 0269 | — | 🟢 Done (ADR 0297 implemented 2026-07-06) | Funnel Program |
| 0305 | **App-Builder Editor Parity program (umbrella)** — closes the gap from the minimal 0153 editor to the MyndHyve baseline: **B** DnD + undo/redo (shared `createHistory<T>`) + screen CRUD + click-select · **C** catalog 14→~35 + style/action/responsive prop depth + generator parity (single-PR rule; parity test) · **D** interactive device preview + share via the `sharing` ResourceType seam · **E** version history on `host.canvas` (CMS 0206 snapshot pattern) · **F** screen templates + `feature.app-builder.workflows` chain · **G** GitHub publish (ADR 0306, `adapterOnly` governed) · **H** IDE-bridge scoping (ADR 0307). No wire RFC; `canvas.app-builder.export[]` facet untouched. | `app-builder` (stays OFF through G) | 0153, 0173, 0028, 0190, 0206 | `feature.app-builder.nodes` →1.2.0; `feature.app-builder.workflows` (new) | 🟢 Done (ADR 0305 Implemented 2026-07-07 — A–G landed PRs #1448–#1460, H scoped via ADR 0307; toggles `app-builder`/`code-export`/`code-publish` have since been flipped ON — code `status: 'on'`; the stale "remain OFF" note here corrected 2026-07-10 by the ADR 0342 audit) | App Builder (full editor) |
| 0342 | **App-Builder application-model & production-lifecycle program (umbrella)** — makes `canvas.app-builder` the COMPREHENSIVE application-design document + closes the remaining MyndHyve loops (`docs/research/app-builder-myndhyve-gap-analysis-and-remediation.md` §6, phases 0–8): **0** document-seam fixes (`coerceApp` preserves `themeColors`/`dataSources`; Image `src`→`mediaRef`) · **1** document facets — models/operations/typed bindings/closed actions/auth profile/env requirements/reusable layouts/lineage/sharePolicy (**ADR 0343**) · **2** shared-chassis mechanics (clipboard, hidden/locked, child constraints, inspector-tab slot, diff seam) · **3** safe interactive runtime (state + deterministic action interpreter, mocks, consented live mode, sanitized share) · **4** pack-native AI pipeline (`feature.app-builder.workflows` — closes the 0305 F promise; typed `app.prd/research/plan/audit` artifacts; clarification + repair + per-screen review) · **5** signed canvas-content kits + curated catalog growth · **6** production output contract (capability manifests, OpenAPI/backend gen + migrations, source preview/diff; Next.js target ALREADY shipped #1533 — depth only) · **7** governed deployment (+ ADR 0307 IDE-bridge trigger) · **8** collaboration (rides ADR 0335) + golden-journey hardening. Companion ADRs authored per phase. | extends `app-builder` (ON; new sub-toggles only for live preview + deploy) | 0305, 0306, 0307, 0310, 0323, 0325, 0337, 0173, 0335 | `feature.app-builder.nodes` →1.5+; `feature.app-builder.workflows` (new, signed); `feature.app-builder.agents` →1.3+; app-builder artifact-type packs (new); canvas-content packs (new); backend/deploy adapter packs (new) | 🟡 In Progress (ADR 0342 Accepted — Phases 0–4+6 implemented via ADRs 0343–0346/0348, P5 core landed [0347], P7 scoped-only [0349], P8 partial; deferrals carry triggers) | App Builder (application model) |
| 0363 | **Authored-Content Accessibility** — the MyndHyve `src/core/accessibility/` subsystem **reshaped by boundaries audit** (4 of 6 primitives already ship here — focus-trap = `ui/useFocusTrap`, announcer exists ×3, contrast = the build-time token gate + ADR 0171 solve, an `A11yIssue` model = ADR 0334). Net-new slice only: **AI alt-text for Media** (additive `MediaAsset.altText`; propose→apply mirroring `/assets/:id/autotag`, **composing** the ADR 0108 vision path under ADR 0106 budget — not a second dispatch), a **shared authored-content a11y checker** (`host/contentA11y.ts` generalized from `documentA11yIssues`; adopted by documents + `cms` + `app-builder`; `low-contrast` on **authored token** choices, NOT a live-DOM sweep), a **consolidated `announce()` hook** (unifies the fragmented chat/canvas/document `aria-live` regions; interops with `toast`/`Notice`), + a thin preferences store (P4). **Rejected:** a live-DOM WCAG auditor (parallels the build gate) + a dedicated a11y chat panel (single-chat rule). Extension surface: `ctx.features.accessibility` + `feature.accessibility.{nodes,agents}` (Accessibility Reviewer via existing chat, ADR 0058). | `accessibility` (OFF, tenant) | 0007, 0108, 0106, 0334, 0014, 0006, 0015 | `feature.accessibility.{nodes,agents}` | 🔵 Planned (ADR 0363 — Proposed; host-extension, **no OpenWOP RFC**) | Accessibility |
| 0368 | **Guided Tours — workflow-driven, watchable click-through automation** — the user presses Play and the app drives itself through a real multi-step flow (reference: Campaign Studio brief→campaign): each UI step is a `ui.tour.step` node raising an interrupt; the FE player performs the action (semantic **action registry**, never selectors) and resolves it; HITL steps (file upload) resolve only on real user action; pause/resume/reload = the durable run. Tours ship as `tmpl.*`-pipeline workflow defs tagged `tour`; Phase 5 replays them headlessly as e2e. Host-ext, **no new RFC** (rides runs/events/interrupts). | `walkthroughs` (renamed from `guided-tours`, ADR 0376; ON in prod via canary) | 0001, 0006, 0014, 0032, 0190 | host-registered engine primitives (gate/timer family — no pack by design; NODE-PACK-AUDIT 2026-07-17) | 🟢 Done (ADR 0368 implemented Phases 1–6 + deployed; renamed walkthroughs, ADR 0376) | net-new (in-conversation PRD 2026-07-15) |
| 0369 | **Transient ("dynamic") workflow lifecycle** — workflows spun up per-task (agent-composed DAGs, ADR 0368 record-mode tours) get a lifecycle: `definition.metadata.lifecycle` (`transient`/`generatedBy`/`archivedAt`), catalog-hidden by default via the ONE `listRegisteredWorkflows` filter (all 4 consumers incl. `mcpServerRegistry` inherit), archive/unarchive verbs, DELETE refuses while runs reference (replay/fork re-resolve by id — archive, never dispose). GC deferred until a run-retention policy exists. Turn-workflow pattern stays the front door for recurring dynamic work. Host-ext, **no new RFC**. | — (core seam, no toggle) | 0163, 0368 | — | 🟢 Done (ADR 0369 implemented, Phases 1–5, PRs #1837–#1843; GC deferred to the run-retention ADR) | net-new (in-conversation PRD 2026-07-15) |
| 0371 | **Run retention policy** — the named data program that closes the unbounded-run-growth gap and unblocks ADR 0369's GC: `runs.removal_at` stamped at terminal transition (Camunda shape — sweep = index range scan), ONE `ttlFor` resolver (run pin → `definition.metadata.retention` override → env default 30 d) + per-tenant count cap 10 k, pinned/legal-hold/non-terminal exemptions, opt-in NDJSON export-before-delete (Temporal Archival shape), quiet-window batched sweeper over the existing `deleteRun` cascade. Erasure stays pseudonymisation (orthogonal). Host-only, **no RFC**. | — (data seam; env-configured) | 0369 | — | 🟢 Done (ADR 0371 implemented, Phases 1–5, PRs #1859–#1864; env-gated OFF by default — OPENWOP_RUN_RETENTION_DAYS) | net-new (research: run-retention-and-tour-authoring) |
| 0374 | **Tours first-class surface (`/tours`) + guided tutorials** — moves tour AUTHORING off `/test` (wrong home) to a first-class `/tours` admin surface (record/list/play/promote, reusing the ADR 0368 engine + ADR 0369 lifecycle); `/test` keeps automated click-through TESTS only. Guided tutorials: `TutorialStep.tourId` → a 'Show me' that launches the tour via the player (tutorial stays authored data; tour is the active layer by reference). Three surfaces (tests/tours/tutorials), ONE engine — no new wiring. Resolves the P6c Tour-Author tool grant. Host-ext, **no RFC**. | extends `guided-tours`,`tutorials` | 0368, 0369, 0301, 0183 | reuses tour packs | 🟢 Done (ADR 0374 implemented Phases 1–3, 2026-07-15; surfaces renamed /walkthroughs, ADR 0376) | net-new (maintainer direction 2026-07-15) |
| 0375 | **Editable dashboard with customizable widgets (`/dashboard`)** — a per-(user,workspace) customizable **tile grid** at a NEW `/dashboard` nav surface (chat stays `/`). OWNS layout persistence + grid/customization UI + a tile-**registration seam** (a dashboard-owned `allTiles.ts` registry — NOT per-feature `registerDashboardTile()` calls, which would cycle chrome/features ⇄ DashboardPage; still inverts MyndHyve's core→feature widget import, ADR 0001); OWNS **no tile data** (every tile is a compact projection over an existing feature client — ADR 0082, no parallel store). **Role-tiered catalog:** work-hub tiles default-on for all; business-metrics tiles gated by role + their owning-feature toggle. Per-(user,workspace) layout (ADR 0015). Host-ext, **no RFC**. | `dashboard` (OFF, tenant) | 0001, 0006, 0015, 0082, 0311 | none (FE registration seam; composes feature clients) | 🟢 Done (ADR 0375 implemented, 2026-07-16, PRs #1889/#1891/#1892) | MyndHyve `src/core/dashboard` (editable widget grid) |
| 0378 | **Walkthrough experience program** — the deep-dive follow-on to 0368/0374/0376: correctness sweep (synthesis emits `ui.walkthrough.*`, ONE HITL resolve path, `select` verb); step position (def-fetch derivation) + a **non-modal steps slideout panel** (mirrors the notification drawer's visuals WITHOUT ui/Modal's focus trap — HITL needs the page; documented DESIGN.md carve-out) + **HITL beacon** (quiet=watch, pulse=act); **per-user progress** key (`tenantId:userId:wid`, dual-read, fixes the cross-member resume-hijack) + run-derived step funnels (no new store); **instrumentation packs** ×5 surfaces backing P0 manual-test cases + tutorials via `walkthroughId`; `check-orphan-classes` gate (the #1905 bug class). Host-ext, **no RFC**. | extends `walkthroughs` | 0368, 0369, 0374, 0376 | reuses walkthrough packs | 🟢 Done (ADR 0378 implemented 2026-07-16/17) | net-new (architecture deep-dive 2026-07-16) |
| 0384 | **SEO crawler prerender + JSON-LD** — bot-detecting (social unfurlers + AI crawlers) server-side render of published CMS pages: a semantic `SectionType`→HTML projection (pinned to `SectionRenderer` by a coverage + golden test), inline `<head>` + JSON-LD, composed from the existing `publishingService` projection (no cloaking — binding invariant + test). Humans keep the SPA. Closes ADR 0012's two named deferrals. | — (always-on; extends `publishing`; env kill-switch `OPENWOP_SEO_PRERENDER_DISABLED`) | 0012, 0027, 0295, 0064 | — (no pack) | 🟢 Implemented 2026-07-17 (ADR 0384 — host-ext, no RFC; platform-origin rewrite = deploy-time flip per DEPLOY.md) | Publishing & SEO |
| 0385 | **Commerce Connect — two-sided seller marketplace on Stripe Connect** — third-party sellers onboard via Connect Express; buyers pay by destination charge (platform keeps a 10–15% app fee); Notion-model gated v1 (native Stripe-paid behind operator/HITL approval); composes billing's `stripeApi.ts` + the single webhook endpoint via a registered `connectEventHook`, extends the `marketplace` `Listing` projection with optional pricing. Id-preserving MyndHyve-seller importer. | `commerce-connect` | 0176, 0022, 0177 | `feature.commerce-connect.nodes` | 🟢 Done (ADR 0385 implemented, Phases 0–5, 2026-07-17) | Marketplace / Commerce (Stripe Connect) |
| 0386 | **Entities — headless content-modeling** — user-defined content types (schema-defined fields), taxonomies + ordered terms, generic entity CRUD + server-filtered query, relationships + ER-style schema graph, and an authed entity REST API usable with project-scoped API keys. KV-blob stores (no SQL migration); reuses the ADR 0257 custom-field seam + `developer-keys` (0270). `ctx.entities` + `feature.entities.nodes` make every user-defined type readable/writable by the engine and the one chat. | `entities` | 0006, 0014, 0015, 0257, 0270 | `feature.entities.*` | 🟢 Done (ADR 0386 implemented, Phases 1–6, 2026-07-17) | Platform Core — Content Modeling (P1.1) |
| 0387 | **Environments — per-tenant dev/staging/prod config promotion + rollback + history** — an environment = a named, ordered, protection-tiered pointer to a content-hashed `ConfigSnapshot`; promote copies a verified snapshot up the chain, rollback = promote a prior hash, history = append-only ledger, drift = live-hash vs pointer mismatch. Config domains ride a `registerConfigDomain` inversion seam (v1 = toggle overrides + funnel/CMS publish pointers; v2 = connection refs + workflow-template pins). NOT infra (ADR 0015); secret VALUES never copied. Prod-promote admin-only fail-closed + optional HITL gate. | `environments` (OFF, tenant) | 0001, 0006, 0015, 0052, 0330 | `feature.environments.nodes` (read v1.0.0; promote node v1.1) | 🟢 Done (ADR 0387 implemented, Phases 1–5, 2026-07-17; publish-pointers=funnels v1, CMS+approval-card+node deferred) | Environments (P1.2 — net-new; MyndHyve MISSING/L) |
| 0388 | **CAD best-in-class program** (extends `cad`) — mesh interchange (STL/OBJ/GLTF import, STL/GLTF/PNG export via a new additive `mesh` solid kind), deterministic BOM/cutlist, a typed dimension system w/ tolerances, transform gizmos, a deterministic hand-rolled 2D-sketch constraint solver (fork/replay invariant), and PBR materials + library — all on existing envelope kinds (slides.design precedent), schema test-pinned. No new toggle (all CAD table-stakes). | extends `cad` (ON) | 0310, 0317, 0319 | reuses `feature.cad.{nodes,agents}` | 🟢 Done (ADR 0388 implemented 2026-07-17 — 5 PRs #1988/#1991/#1993/#1996/#1997; host-ext, no RFC) | Documents / CAD (P1.3) |
| 0389 | **Account security & secrets depth** (MFA enroll · break-glass · secrets-vault UI) — MFA enroll delegated to Firebase MFA / SSO IdP (host reads the 2FA claim, stores no seed); env-provisioned default-OFF break-glass minting a single-use short-TTL superadmin session (loud audit + ADR 0010 notify); secrets-vault UI (masked list / reveal-once+re-auth / rotate / delete-with-dependency-check) over the ONE `byok/secretResolver.ts` + `connections` + `developer-keys`; new append-only `host/securityAudit.ts` seam. | — (extends `users`/admin; Settings→Security + superadmin panels) | 0002, 0024, 0026, 0028 | — (composes existing) | 🟢 Done (ADR 0389 implemented 2026-07-17 — PRs #2000/#2007/#2012/#2015 + grade pass #2021; host-ext, no RFC) | Security cluster (gap §1.4) |
| 0390 | **Public podcast distribution** (episode pages + iTunes RSS) (extends `podcasts`) — a `PodcastShow` channel entity groups published episodes into a subscribable feed; show + per-episode `published` flags are the public gate (ADR 0012/0027, not Sharing tokens); public surface under the already-allowlisted `/…/public/:orgId/podcasts/*` (show/episode pages, `feed.xml` w/ `xmlns:itunes` + `<enclosure>`, Range-capable audio). Feed submittable to Apple/Spotify; episode-page `<head>`+JSON-LD ride ADR 0384. | `podcasts` (extends 0086) | 0086, 0012, 0007, 0384 | `feature.podcasts.*` (no new pack) | 🟢 Implemented 2026-07-17 (ADR 0390 P1/P2/P4 — P3 prerender integration deferred, recorded) | Publishing & SEO / Podcast (P1.5) |
| 0391 | **Public-site completion** (blog taxonomy + public pricing + marketing/legal seed) — post-type `kind:'page'`/`'post'` facet + category/author/tag archives + a `dc:creator`-enriched scoped `/blog/feed.xml`; public `/pricing` renders billing tier config via a `pricing` section (demo-honest when `OPENWOP_BILLING_PLAN_DISPLAY` unset — never a fabricated price); 8 marketing + 16 legal pages seeded as DRAFT system-site pages. No new package/toggle/migration. | — (rides always-on `cms`/`publishing`/`site` + `billing`) | 0009, 0012, 0027, `billing` | — (no new pack) | 🟢 Implemented 2026-07-17 (ADR 0391 — host-ext, no RFC) | Public-site completion (P0.4/P0.5/P1.6) |
| 0392 | **Product docs surface** (public CMS `/docs` + chat-RAG ingest + MCP docs tool + llms.txt) — docs authored as CMS pages in a `collection:'docs'` served published-only through the public `/docs` tier (SEO-able); a CMS publish/unpublish subscriber keeps a managed `docs` KB collection in lockstep so the ONE chat answers over RAG with citations to public `/docs` URLs; `docs.search`/`docs.get` MCP tools on the existing server (ADR 0087, auth+`docs`-gated, SSoT parity-pinned); `llms.txt` emitted by publishing. NO in-app docs browser (MYNDHYVE-DECISIONS §2). | `docs` | 0009, 0012, 0027, 0011/0351, 0087 (RFC 0020) | `feature.docs.nodes` | 🟢 Implemented 2026-07-17 (ADR 0392 — Phases 1–4; host-ext, no RFC) | In-App Documentation (MYNDHYVE-DECISIONS §2) |
| 0393 | **App-Builder external integration** (two-way GitHub sync + MCP control server) — makes ADR 0307's client-extension deferral PERMANENT. File lane: two-way GitHub sync on one active branch extending ADR 0306 publish — round-trips `app.model.json` (the ONLY round-trip artifact) + regenerated framework source (ignored inbound); inbound webhook → `validateAppDoc` → `surface.applyRepair` CAS; `[openwop-sync]` loop-prevent; conflict → `openwop-sync-<ts>` fallback branch. Agent lane: MCP control server (7 builtin one-node workflows over the ADR 0358 handlers) — NEVER file writes over MCP. Repo binding = workspace:admin; MCP = ADR 0087 gate. | extends `app-builder` (opt. `code-sync` sub-toggle OFF, tenant, Canvases) | 0306, 0307, 0358, 0342/0343, 0173, 0087, RFC 0020 | `feature.app-builder.*` (no node pack — adapterOnly preserved) | 🟢 Done (ADR 0393 implemented 2026-07-17, Phases 1–4; corrections: binding gate is `host:code-sync:manage` (no `workspace:admin` scope exists), outbound is ONE atomic Git-Data-API tree commit (not per-file create-or-update), the write tool is `app-builder-render-design` (not `send-build-prompt`), expose workflows are the 2-node ADR 0087 shape) | App Builder (external integration) |
| 0394 | **WhatsApp business messaging via the official BSP channel** (Meta compliance-first) — a NEW channel adapter on the ADR 0175 messaging-gateway seam: `whatsapp-twilio` + `whatsapp-cloud` additive `InboundProvider`s (signature-verified → RFC 0099 `TriggerEvent{source:webhook}` → executeRun) + a governed `whatsapp.send` node (`adapterOnly`) enforcing the template-vs-session + 24h-window rule + opt-out fail-closed; per-tenant number binding via `pairConnection`; consent ledger (`marketing.whatsapp`). Compliance-first: no-training across BYOK+managed keys, a SCOPED customer-service agent (ADR 0104/0324, not chief-of-staff), template/opt-in discipline, WABA quality/enforcement-ladder surface. iMessage/Signal/unofficial bridges = permanent non-goals. | `whatsapp` (OFF, tenant) | 0175, 0024, 0034, 0104, 0324, 0201, 0292, 0263, 0126 · RFC 0099/0083/0006/0095 | `feature.whatsapp.{nodes,agents}` + Twilio/Meta connection packs | 🟢 Done (ADR 0394 implemented 2026-07-17, Phases 1–4; corrections: the send node is a thin surface caller — every gate lives in `whatsappService` (the firewall-can't-see-node-calls invariant); egress rides the EXISTING `twilio` connection + a new `whatsapp-cloud` manifest (no second Twilio identity); v1 no-train enforcement = ONE tenant attestation gating inbound AI dispatch fail-closed (`registerInboundGate`), superseding the managed/BYOK split until a per-run model-policy seam exists; the demo relay gateway is a disjoint self-hosted lane) | WhatsApp Channel |
| 0395 | **Operator admin suite** (observability hub · system-health · webhook health · DLQ) — one `operations` hub console (ADR 0144 hub pattern) composing operator panels over EXISTING backends with no new collectors/stores: webhook-delivery health (attempts/backoff/dead-letter + manual retry), DLQ/pipeline dashboard (RFC 0017 `${subject}.dlq` + CDP replay), system-health (`/readiness` + SSE/pg-pool/rate-limit config, point-in-time honest), plus usage-analytics (ADR 0118) + runs inspector as tabs. Two-tier fail-closed gating (superadmin-env cross-tenant, tenant-admin own-tenant; toggle is NOT the auth boundary). | `operations` | 0118, 0144, 0130, 0318 | — (compose; no new pack) | 🟢 Done (ADR 0395 implemented 2026-07-17, Phases A–D + E-partial — sitemap/imagegen config panels deferred with trigger; DLQ backend-aware incl. durable fleet-shared replay; corrections in the ADR implementation record) | Platform Core §Operator-facing admin UIs |
| 0396 | **Personal settings consolidation** — a consolidated tabbed `/settings` page over a shell-owned panel registry (mirrors ADR 0375's `allTiles.ts`; import-boundary safe) that re-surfaces scattered surfaces (theme, a11y prefs, `/byok` keys, `/example-data`, dashboard customize, profile) as panels without moving any owning feature. Net-new: a General panel, Accessibility depth (ADR 0363 P4, ONE store), a personal AI Usage & Budget panel (per-USER daily token cap composing ADR 0178's `byokChatBudget` as `min(orgCap, personalCap)` — can only LOWER; `byok_personal_budget_exceeded` 429), an Agent Escalation panel (RFC 0030 directive override), and a Privacy panel (composes `consent`). | `settings-shell` (OFF, tenant) | 0001, 0006, 0015, 0139, 0375, 0363, 0178, 0118, 0030 | none (FE registry seam; core budget extension on `aiProviders/byokChatBudget.ts`) | 🟢 Implemented 2026-07-17 (ADR 0396 — Phases P1–P4; host-ext, no RFC) | Personal Settings (settings shell) |
| 0397 | **Capability-firewall depth** — default-deny mode + policy simulator + decision observability (extends ADR 0135) — (a) an opt-in per-org mode (`default-allow`→`shadow`→`enforce`) staged migration + `verdict:'allow'` carve-outs + a deny/require-approval middle tier on the existing HITL ledger; (b) a pure policy simulator (`explainComposition` + `POST …/simulate`, zero side-effects, `modeOverride` pre-flight); (c) decision observability wiring the declared-but-unwired `governanceDecisionLog` kind:`firewall` into a tenant decisions view. Chat-lane-scoped; fail-closed on enforce eval-error; mode joins the run.metadata provenance stamp. Adds a superadmin **platform baseline** (most-restrictive floor across tenants). | extends `capability-firewall` (always-on; per-org mode flag, not a toggle) | 0135, 0132, 0102, 0187, 0006, 0031; RFC 0078/0064 | — (governance posture; no pack) | 🟢 Implemented (ADR 0397 — host-ext, no RFC) | MyndHyve gap §governance (default-deny + simulator, M) |
| 0398 | **KB ingestion depth** — structural chunking + per-collection embedding-model pin/reindex + media→KB bridge (extends `kb`) — closes the genuine residue after ADR 0351 (parsing + provider-embeddings already shipped): structural heading-aware chunking (today a char-window), a per-collection learned-embedding pin (local/OpenAI/Google/**Cohere**) with a budgeted background reindex (today a hidden synchronous wipe-and-re-embed), and a media-collection→KB bridge. | extends `kb` | 0011, 0113, 0351 | reuses `feature.kb.*` | 🟢 Done (ADR 0398 implemented — all 3 phases; host-ext, no RFC) | Knowledge Base (ingestion depth, S/M) |
| 0399 | **Ad-Layout Renderer** — deterministic brief→composed static ad w/ platform safe-zones (extends `creative-briefs`) — headline/body/CTA/logo/product layers laid out per platform template (Meta feed/story, TikTok, LinkedIn, Google Display) at exact pixel dimensions, with per-platform safe-zone warnings, one-brief→N-format variant fan-out, brand-token application, and light per-layer nudge editing. Renders server-side in-process (SVG→PNG via @resvg/resvg-js — no Chromium), stores a hash-deduped media asset, attaches via the existing ADR 0223 media-upload leg. NOT a free-form canvas editor. | `creative-briefs` | 0353, 0352, 0115, 0223, 0155 | `feature.creative-briefs.nodes` (new — `brief.render`) | 🟢 Done (ADR 0399 implemented 2026-07-17 — all 5 phases; host-ext, no RFC) | Marketing (creative briefs / ad layout, M) |
| 0400 | **Documents export parity** — DOCX/EPUB/ODT (extends `documents`) — documents render to DOCX (editable Word), EPUB3 (reflowable, native MathML), and ODT alongside PDF/slides/sheet — deterministic in-process JS renderers (docx + jszip; no pandoc, no service) over the ADR 0350 markdown store, delivered as short-TTL Media downloads; exposed on the render route, the `render` surface op, and the `feature.documents.nodes.render` node. LaTeX deferred. | extends `documents` | 0350, 0057 | reuses `feature.documents.nodes` (`.render`) | 🟢 Done (ADR 0400 implemented 2026-07-17 — P1–P3 + export menu; LaTeX deferred w/ reason; host-ext, no RFC) | Documents (export parity, M) |
| 0401 | **AI image-gen reach** — editors + edit ops + Replicate + budget (extends `slides`/`drawings`/`media`) — wire the ADR 0115 dispatch into the slides & drawings editors, implement `callImageEditor`/`callImageUpscaler` (inpaint/generative-fill, background-remove, upscale — bg-remove is an `op` on image-edit, not a new node), add Replicate SDXL/FLUX, and converge the image budget onto ADR 0106 (retiring the separate daily-count counter). Raster lane per MYNDHYVE-DECISIONS §4 (no brush engine); no new toggle; editor mutations ride existing doc-validate persist (no new envelope kind). | `slides`/`drawings`/`media` (no new toggle) | 0115, 0106, 0108 | reuses `core.openwop.ai` image caps | 🟢 Implemented 2026-07-17 (ADR 0401 — P1–P4 + hardening; host-ext, no RFC) | Canvas (image-gen reach, M) |
| 0402 | **Booking links + e-sign** (CRM depth) (extends `crm`) — native public Calendly-style booking pages (tz-aware slots, idempotent claim on (link, slotUtc), ICS, reschedule tokens → CRM meeting activity + contact auto-capture) and native click-to-sign e-sign (SHA-256 content-hash binding, signer capability tokens, audit + PDF certificate). Both NATIVE (white-label rationale, ADR 0366/0367), not Calendly/DocuSign redirects; DocuSign `SignatureProvider` seam deferred P3. ESIGN/UETA tier — honest non-eIDAS notice. Two public prefixes; crm.nodes →1.8.0. | `crm` | 0008, 0366, 0367 | `feature.crm.nodes` →1.8.0 | 🟢 Done (ADR 0402 implemented 2026-07-17 — #2018, crm.nodes→1.8.0; host-ext, no RFC) | CRM (booking + e-sign) |
| 0403 | **Market-intel research pipeline** (VOC · ad-angles · targeting packs · hook bank) (extends `campaign-brief`) — purpose-built research NODES turning source material (KB docs · notebook transcripts · web-search) into typed marketing intelligence: `extract-voc` mines quotes→pain/desire/objection/praise w/ mandatory citation (contentHash-snapshotted → replay-safe); `generate-angles` produces positioning angles + hooks grounded in VOC proofRefs (empty proofRefs = typed failure); `build-targeting` emits platform-keyed audience/interest/keyword packs. Four `campaign-brief:*` KV stores + `feature.campaign-brief.artifact-types` pack; enriches personas, feeds ADR 0157 channels via `assembleContext`. Chat-driven by the existing Brief Strategist (allowlist +3) — no new agent/chat/envelope. | extends `campaign-brief` (no new toggle) | 0156, 0157, 0101, 0011, 0084, 0055 | `feature.campaign-brief.artifact-types` (new) | 🟢 Done (ADR 0403 implemented 2026-07-17 — all 4 phases: VOC/angles/hook-bank/targeting nodes + `campaign-studio.market-intel` chain + channels tested-hook echo + FE Intel tab; hook promotion route-only human gate) | net-new (MyndHyve gap — market-intel research pipeline) |
| 0404 | **Webinar connector (Zoom-first)** — connector, not native delivery: registration via forms/funnels → Zoom; attendance webhooks → CRM timeline + segments + journeys; a marketing-event reporting entity; RFC 0095 seam open for Livestorm/StreamYard. Outbound `webinar.register`/`webinar.sync` are `adapterOnly`. | `webinars` (OFF, tenant) | 0175, 0008, 0034 · RFC 0095 | `feature.webinars.nodes` | 🟢 Implemented 2026-07-17 (ADR 0404) | Marketing (webinar connector) |
| 0404 | **AI video provider nodes (HeyGen-class)** — avatar/script→video as `adapterOnly` provider nodes → media asset w/ provenance (modeled on `dispatchImages.ts`; MediaKind extended to `video`); ADR 0106 cost caps; optional frontier text-to-video (Veo/Sora-class) behind a nested `creative-video.t2v` sub-toggle. Replay pins the existing media asset id, never re-submits the paid job. | `creative-video` (OFF, tenant) | 0106 · RFC 0095 | `feature.creative-video.nodes` (`video.generate`, adapterOnly) | 🟢 Implemented 2026-07-17 (ADR 0404) | Canvas/Creative (AI video) |
| 0489 | **Adaptive walkthroughs — `already-satisfied` checkpoint + anchor coverage ratchet** — widens the checkpoint verdict from pass/fail to pass/**already-satisfied**/fail so a learner who has already done the work skips ahead with narration instead of hitting a redundant step or a **cancelled run** (today a failed checkpoint CANCELS). Adds the **anchor coverage ratchet** (nav-entry screens must expose `data-walkthrough` on page root + primary action; NO-GROWTH exemption list with reasons; proven red by sabotage) — the 31-anchor bottleneck that deferred ADR 0378's instrumentation sweep. Recorder emits `registerWalkthroughAction` stubs from Tier-2 `describe`. Host-ext, **no RFC** (node `config` is opaque to the wire; no new node type). | extends `walkthroughs` (unchanged, tenant, ON) | 0368, 0376, 0378, 0472, 0435 | reuses walkthrough packs | 🟢 Done (ADR 0489 P1–P5, 2026-07-25) | net-new (architecture deep-dive 2026-07-25) |
| 0488 | **Interactive tutorials — narrative in the content kernel + the tutorial↔chain binding** — ends the last hard-coded in-tree content registry (the ADR 0072 anti-pattern wearing a tutorials hat): the narrative moves to a `tutorials.lesson` system type in the **entities content kernel** (ADR 0408 — NOT cms; a tutorial is not a page), structured content rides a registered `tutorial-doc` extension kind, and the `localizable` flags make ADR 0406 overlays POSSIBLE (ADR 0490's content-localization follow-on stays OPEN — no overlay is written or read back yet). Each narrative step binds `run:{chainId,nodeId}` to an RFC 0013 walkthrough chain; **phase-granular sub-chains** give per-phase "Show me". Seed = **degraded-mode floor** when `entities` is OFF, so the reader is never toggle-gated. Server-side progress (walkthrough store discipline + own subject eraser); contextual "Teach me this"; **Tutor delegate** projection. Host-ext, **no RFC** — narrative deliberately NOT in the chain manifest (that would be normative wire). | — (always-on, access-hub posture — no toggle; composes `entities`) | 0490, 0386, 0408, 0406, 0368, 0378, 0472, 0435, 0308, 0473 | `feature.tutorials.agents` (new, P6) | 🟡 P0–P7 shipped 2026-07-25/26 (kernel lane repaired + chains registered post-grade); tenant EDIT + locale read-back still open | net-new (maintainer direction 2026-07-25 + `/architect` pass) |
| 0473 | **Composed-workflow proposals — propose → review → approve-to-run** (closes the ADR 0369 §6 intent gap): a `openwop:workflows.propose` core agent tool registers a transient draft + a `composed-workflow` `PendingApproval` (structurally CANNOT execute — no run-start dependency); the registered decide handler does hash-integrity check → CAS → `startWorkflowRun` (approve) or archive-with-note (reject); chat review card (kind renderer on the ADR 0068/0311 in-conversation reviews projection) with 4 verbs + per-node risk badges + validation evidence + staleness re-pin; builder proposal banner on `/builder/:id`; Workflow Architect pack grant; `compose-and-run` repositioned as the explicitly-granted autonomous lane; Phase 5 = read-only-class scoped auto-approval (operator-set, audited). Host-ext, **no new RFC** (approval kinds are host-local; NO new envelope kind). | — (core seam; default-deny grants are the switch) | 0369, 0072, 0068, 0311, 0469, 0104, 0315, 0163, 0371 | `feature.workflow-author.agents` (version bump — Architect gains propose) | 🟢 Done (ADR 0473 implemented Phases 1–5, 2026-07-23 — PRs #2440/#2442/#2443/#2445 + P5) | net-new (in-conversation PRD 2026-07-15, intent restated 2026-07-23) |
| 0773 | **Builder Pair Canvas — the AI edits the workflow on the sheet, you keep what it drew** (EXTENDS the core builder + ADR 0072 workflow author; composes ADR 0768 Dock density, 0764 run digests, 0770 CAS, 0481 collab, 0582 gates): the builder's right rail becomes Pair \| Inspect joined by the selection. The Architect reads the live draft + selection through `read-canvas` (flush-on-send via a new chat `beforeSend` seam) and returns a `WorkflowEditSuggestion` (typed ops, preimages, server-minted ids) through `suggest-edits`, which NEVER writes the workflow. Ghost layer on the sheet, J/K review, keep = one undo step through the ordinary CAS autosave, per-op conflict check, auto-keep only for config-on-selection and never near a gate. Retires the Create-with-AI drawer at P5. Host-extension, **no RFC** | `builder-pair` (OFF, `tenant`) | 0072, 0768, 0770, 0764 | — (chat-time tools `openwop:feature.builder-pair.nodes.{read-canvas,suggest-edits}`, allowlisted on the Workflow Architect agent pack) | 🟢 P1–P4 implemented, P5 partial · 🔵 P6–P10 gap closure planned (toggle OFF; graduation at P10) | — (net-new, design canvas) |
| 0785 | **Claude Code in the app — paired local agent host, terminal tab, runner the heartbeat can dispatch to** (composes ADR 0140 deck, 0270 developer keys, 0025 §4 one approval store, 0534/0535/0543 the ONE loop; amends 0539 D4; supersedes 0756 in part, for this path only, at the user's own risk): a `clients/agent-host` companion runs the user's own `claude` in a PTY and connects OUT (no localhost listener, no CSP change); a Claude Code tab in the chat deck + a drawer on builder/app-builder/run pages; Claude Code reaches this host over the existing MCP mount (tools as a chain pack); its permission prompts become `PendingApproval` cards; chain steps / kanban cards dispatch to it as RFC 0122 tool-dispatch steps. Host-extension + Accepted RFC 0122, **no new RFC** | `claude-code` (OFF, `user`; operator gate `OPENWOP_CLAUDE_CODE_AT_OWN_RISK`) | 0140, 0270, 0025, 0534, 0535, 0543, 0122(RFC) | `feature.claude-code.nodes`, `feature.claude-code.mcp-tools` (chain pack) | 🟢 Accepted · P1–P5 implemented (pairing, terminal tab, MCP tools, permission cards, app-dispatched tasks; double-gated OFF) · operator switch gated on the P1 residue + Q2 | — (net-new) |
| 0904 | **KB retrieval quality (MyndHyve port 1/4)** — operator default embedder (Vertex `gemini-embedding-001` via ADC, after BYOK, before local-hash; spend-capped, `anon:` excluded), query-aware embeddings (`RETRIEVAL_QUERY`/`search_query`, cache `embedVersion`), fair cross-collection RRF with a calibrated 0–1 `relevanceScore`, default `hybrid` gated on a new retrieval eval, structure-preserving DOCX/PDF parsing, opt-in Document AI Layout Parser, opt-in LLM contextual enrichment, Vertex reranker arm, persisted `tsvector` lexical index behind a size trigger; width stays 256 unless the eval shows ≥ 2 pts at 768. | — (`kb` always-on; operator env) | 0011, 0113, 0351, 0398, 0643 | `feature.kb.nodes` 1.3.0 | 🔵 Accepted (plan, 2026-10-17) — host-ext, no RFC; spend gates open for David | Knowledge base / RAG |
| 0905 | **Email: versioned templates + version-pinned send approval (MyndHyve port 2/4)** — immutable template versions with expected-version CAS, a campaign `sendPin` (mid-send edits can't change a send), the `email-campaign-send` kind on the ONE approvals queue (CMS pattern: repin, stale/closed 409, hoisted self-approval check, ADR 0075 org approver refs — no new scope), toggle `email-approval-gate`, agents submit but never approve/send; the commerce transactional seam hoisted to a 4-locale host template registry; opt-out subscription topics inside the consent seam. HMAC unsubscribe and SendGrid dynamic templates rejected. | `email-approval-gate` (new, OFF, tenant) | 0019, 0193, 0227, 0593, 0655, 0859, 0075 | `feature.email.nodes` 1.3.0 · `vendor.openwop-app.email.agents` 1.1.0 | 🔵 Accepted (plan, 2026-10-17) — host-ext, no RFC | Email marketing |
| 0906 | **Custom domains: automated edge certificates (MyndHyve port 3/4)** — `EdgeCertificateProvider` port (`manual` default, `gcp-certificate-manager` adapter over REST/ADC): per-project DNS authorization after TXT ownership, Google-managed cert + map entry, idempotent resume-after-crash, ordered release, `claimOnce`-fenced status sweep, pending-claim expiry; one-time LB codified as `scripts/custom-domain-edge.sh`; middleware fail-closed fix on resolution errors. | — (`custom-domains` unchanged; operator env) | 0295, 0424, 0836, 0851 | — (no pack; not a run surface) | 🔵 Accepted (plan, 2026-10-17) — host-ext, no RFC; LB spend + IAM + DNS open for David | Landing pages / custom domains |
| 0907 | **Ad metrics depth + server-side conversions (MyndHyve port 4/4)** — extends `campaign-connectors` (one ad-egress owner): retired Google Ads `v18` bumped + version-age tripwire, TikTok conversion auth/body fix, sandbox-verification harness, account-scope paged daily metrics with conversions/revenue + 7-day look-back + backfill, TikTok/LinkedIn readers (closes CSG-CON-1), Google `uploadClickConversions`, match-quality fields, hourly consent-rechecked dispatch chain, relay-row eraser. MyndHyve's `conversions-api`, dedup store and token store rejected. | — (`campaign-connectors` unchanged) | 0159, 0215, 0262, 0266, 0297, 0357 | `feature.campaign-connectors.nodes` 1.3.0 · `core.openwop.workflows.campaign-sync` 1.2.0 | 🔵 Accepted (plan, 2026-10-17) — host-ext, no RFC; sandbox ad accounts open for David | Ads / conversions |
| 0939 | **Real-AI Work-Twins** — the 44 mock `tmpl.*` stay frozen `internal` replay archives; a new `work-twins` chain pack (structural reads → one `agent-runner` judgment step as the twin, `offerTools: []`, dispatch `returnSchema` + typed failures → notify; domain writes gated) instantiated per tenant+twin and bound by a member-scoped portfolio re-point, switched on per entry by a CI fixture suite; runner gaps G0 `context` input, G1 return schema/escalation, G2 citations, G5 model class + BYOK; CRM/analytics `any` outputs (G3). Pilot Ezra `daily-summary` + Ava `risk-digest`. | — (no new toggle) | 0032, 0775, 0190, 0472, 0789, 0477, 0480, 0482, 0903 | `vendor.openwop-app.workflows.work-twins` (new) · `feature.crm.nodes` / `feature.analytics.nodes` minor | 🔵 Planned (Proposed 2026-10-19; user decisions recorded 2026-10-19: opt-in per twin, $0.50/day hard cap, Idris hourly, seeded schedules disabled, gallery-listed) — host-ext, no RFC; mock tmpl.* schedules on signed-in tenants paused 2026-10-19 | Enterprise Work-Twin suite |
| 1126 | **Campaign Studio film creative** (umbrella; with ADRs 1127 render + captions, 1128 narration + voice verification + clip reuse, 1129 creative assists, 1130 series, 1131 sole-admin self-approval). Upstreams DeckTalk's generic narrated-film pipeline: brief kernel + persona → story → verified narration → FilmSpec v1 (`films`, ADR 1075) → render per format (16:9/9:16/1:1) with posters + VTT/SRT/burned-in captions → named-approver review → export. Renderer per install: Cloud Run job and/or browser export. Re-homes copy rewrite + image gen onto the existing paths; retires the Creative Briefs reel after ship | `film-creative` (ON by default; turns `films` ON by default) | `films`, `media`, `brand` (recommends `campaign-brief`, `campaign-channels`; film sources are pluggable) | `feature.film-creative.nodes`, chain pack `examples/workflow-chain-packs/film-creative`, Film Director in `vendor.openwop-app.film-creative.agents` (ADR 1255) | 🔵 Accepted 2026-12-19 (user; browser-first on ADR 1240, refined by **ADR 1255**: waves W0–W7, film as a Campaign Studio channel + its own workspace, job deferred behind a trigger; one open question on batch render; host-ext, no RFC; TTS rides RFC 0105) | — (DeckTalk adopter upstream) |
| 1154 | **Campaign Studio guided flow** — one nav entry, a home (what needs you, every campaign and its step, a Library) and a per-campaign workspace on one path: Brief → Plan → Create → Review → Launch → Measure. The step is a server-side read over records the existing chains write; nothing new drives a campaign. Closes the record gaps that read needs: a campaign row from the first click, the run tag on brief runs, a channel outcome written by its chain, a campaign id on approvals, preflight readable without autopilot, results filtered by campaign. Launch is a chain run | `campaigns.guided` (retired 2026-12-22); extends `campaigns` + `campaign-orchestration` | 0200, 0941, 0960, 0961, 0158, 0157, 0139 | `feature.campaign-orchestration.nodes` (one op) · chain pack bumps: `campaign-channels`, `campaign-brief`, `campaign-autopilot` | ✅ implemented 2026-12-23 (live at d90517b38b) — host-ext, no RFC | net-new (in-conversation design 2026-11-20) |

> **ADR-0003 (Canonical identity & session binding) was inserted** as a
> foundational refinement of ADR-0002 — it makes `User.userId` the one subject
> identity, binds the session on login, and stamps a stable opaque `user:<userId>`
> run owner (RFC 0048). It shifted the product-feature ADR numbers +1; RBAC (0006)
> now depends on it (roles bind to the canonical subject). See
> `docs/adr/0003-canonical-user-identity-session-binding.md`.

> ⚪ **CRM already exists** as a *basic* toggle-gated feature (`crm`, contacts +
> contact triage, `feature.crm.nodes`; see FEATURES.md § "Current features").
> ADR-0008 **extends** it to the full MyndHyve CRM surface — it does not create a
> new toggle. Keep the `crm` id stable.

> ⚪ **Notifications already exist** — a comprehensive, production-ready subsystem
> (in-app inbox + bell, SSE live feed, Web-Push/VAPID, an email-webhook stub, and
> run-lifecycle emit hooks). But it is **core-bootstrapped** (`src/bootstrap/
> notifications.ts` + `src/notifications/` + core route modules), **always-on**,
> and **tenant-scoped** — it is NOT in the feature-package architecture (ADR 0001).
> ADR-0010 **migrates** it into `features/notifications/` (a `BackendFeature`,
> toggle-gated) and **upgrades** it (durable preferences) — it does not rewrite the
> working surface/storage/UI. A migration, not a greenfield build.

> 🟢 **CMS / Media / Publishing went always-on (ADR 0027, 2026-06-11).** The three
> content features (0007 / 0009 / 0012) dropped their toggles (retired from the
> catalog like Notifications) and moved from the workspace Sidebar to the admin-tier
> **Content** group. They now power a **public CMS-driven front page** at `/` for
> anonymous visitors (rendered above `AppGate`). Publishing's per-tenant "site
> online" toggle is gone — the CMS editorial `published` status is the sole public
> gate (Sharing covers private/draft). Toggle ids in the Overview table above are
> retained for historical reference.
>
> 🟢 **Super-admin-editable homepage (ADR 0027, 2026-06-12).** The homepage is the
> host-level **system site** — a normal CMS page in a RESERVED org `host-site`
> under a reserved tenant `host:site` (a `host:` prefix no real principal can hold),
> seeded + served at `/` and **ON by default** (`OPENWOP_FRONTPAGE_DEFAULT_ENABLED=false`
> to opt a fork out). A super admin edits it at **Admin → Content → "Front page"**
> via the `requireSuperadmin`-gated `/host/openwop-app/site-page` — host authority, so
> it's editable regardless of any tenant, without touching `requireOrgScope`.
> Mirrors MyndHyve's global admin-owned `cms_pages/home`. See
> `docs/adr/0027-cms-front-page-and-always-on-content.md`.

## Post-"day 1" follow-ups (proposed ADRs)

"Day 1" of the Enterprise Work-Twin suite (ADRs 0031/0032/0033) shipped: all 10
twins seeded, the rich `agentProfile`, the core/profile-activated assistant
capability, the pinned `tmpl.*` workflow-template pack, and `requiredConnections`
activation gating — twins run at **draft/recommend** over wired surfaces. The items
below were explicitly **deferred** during that work and are tracked here as
**proposed ADRs** to execute next. (RFC-gated rows cannot be done by an ADR alone —
they need an upstream OpenWOP RFC in `../openwop/RFCS/` first; see
[CLAUDE.md](CLAUDE.md) § "A spec change needs an RFC".)

> **§Status-drift correction (2026-06-30, verified against `docs/adr/`).** The
> `🔵 Planned` markers on the AI-chat competitive-analysis candidates below (rows
> 0112–0130) are **stale** — a bulk kickoff on 2026-06-24 advanced every one of
> them. **(Re-verified against CODE 2026-07-17: 0114 · 0115 · 0118 · 0122 · 0123 · 0125
> are now `implemented` with dated §Status-corrections in each ADR — the 'remaining'
> items had shipped via later programs.)** Verified from each ADR's `Status:` line: **0112, 0113, 0150, 0151 are
> `implemented`**; **0114 · 0115 · 0117 · 0118 · 0122 · 0123 · 0124 · 0125 · 0126 ·
> 0127 · 0128 · 0129 · 0130 are `in-progress` (Phase 1+)**; **0121 is `in-progress`
> but stays RFC-gated** (RFC 0108 Accepted, still needs the `compat`/local-provider
> wire claim). The individual cells were left as-authored (the "correct, don't
> rewrite history" ADR discipline) — this note is the authoritative status. **Net
> effect for the `/feature` port lifecycle: the planned queue is drained** — every
> candidate already has an authored ADR + at least Phase-1 code, so the next
> greenfield ADR is a fresh MyndHyve port (→ **ADR 0172 Production Intelligence**,
> Overview table above).

| ADR | Scope | Deps | Status | Source of deferral |
|---|---|---|---|---|
| 0034 | **External-event trigger ingestion** — wire `webhook` / `email` / `form` sources → run through the RFC 0083 trigger bridge (today only **cron + Kanban card moves** dispatch runs). Lets twins fire on "new case / document uploaded / stage change / NPS drop" instead of only schedules. | RFC 0083, RFC 0099, ADR 0033 | 🟢 Done (ADR 0034; rides RFC 0099 `Active` — `TriggerEvent` envelope + `POST /trigger-subscriptions` + `triggerBridge.ingestion`, SSRF/redaction/replay-safe) | ADR 0033 §Deferrals |
| 0035 | **Async / durable A2A tasks** — durable `A2ATaskState` persistence (via `DurableCollection`) on the existing A2A server: `message/send` persists the projected Task; `tasks/get` returns live state after disconnect; `tasks/resubscribe` re-attaches (read-only); `tasks/pushNotificationConfig/set` registers an SSRF-guarded push firing on the four terminal/blocking transitions. The `a2a` capability slot (RFC 0100 §1) advertises `durableTasks/streaming/push` **only when wired** (`OPENWOP_A2A_DURABLE_TASKS`); the synchronous round-trip is unchanged with it off. | RFC 0100 (Active), RFC 0093, RFC 0076, ADR 0033 | 🟢 Done (ADR 0035 — gating RFC 0100 now Active; persistence + resubscribe + push wired; long-running run-backed projection seam in place, deterministic-dispatch-terminal in the reference) | ADR 0033 §Deferrals |
| 0036 | **`agentProfile` policy enforcement** — enforce `permissions.never` + `hitl` + the `autonomous-within-policy` `withinPolicyActions` allowlist via a pure resolver (`host/agentPolicyResolver.ts`) composed at the heartbeat pick + assistant action enqueue, most-restrictive-wins with ADR 0033 readiness gating. (`permissions.read/write` positive allowlists remain advisory pending a per-tool-call `toolHooks` follow-on.) | ADR 0031, ADR 0028 | 🟢 Done (ADR 0036) | ADR 0031 §Open questions |
| 0037 | **Connector framework + remaining provider reach** — `connectorInvoker` is now a real broker-delegating impl (was a throw-on-use stub): resolves the acting user's provider Connection through the Connections broker + brokered egress, pins to the provider's `apiHosts`, fails closed when unconfigured; `host.connectors` advertised `supported:true` + resolvable as a pack peerDependency; ServiceNow `apiHosts` added. Per-provider packs still need **no ADR each**. Named-operation connector descriptors deferred. | ADR 0033, ADR 0024, RFC 0095 | 🟢 Done (framework wired; per-provider reach deploy-gated; descriptor catalog deferred) | ADR 0033 matrix (deploy-gated rows) |
| 0038 | **Per-agent knowledge & memory** (**always-on** — graduated off its `agent-knowledge` toggle 2026-06-16, like `profiles` / Personal Memory) — user-curated per-agent RAG: bind KB collections (cited docs) + private notes (auto-recalled); composed into dispatch retrieval; core `knowledge` capability activated per `agentProfile`. **Composes** kb (0011) + per-agent memory (RFC 0004) + agentProfile (0031) — a net-new per-agent store is FORBIDDEN (no-parallel-architecture). | ADR 0011, ADR 0031, ADR 0036 | 🟢 Done (ADR 0038 implemented — feature package + capability + dispatch composition + FE panel + route tests; toggle retired → always-on 2026-06-16; host work, rides RFC 0004/0080/0018, **no new RFC**) | net-new (per-agent memory PRD; not a deferral) |
| 0040 | **Board of Advisors** (toggle `advisory-board`, OFF, bucket `tenant`) — user-assembled councils of named digital-clone advisor agents, summoned together in one shared chat via `@@`; advisors address the user + each other by name, build on/challenge each other, then a moderator synthesizes. **Composes** roster + `agentProfile` persona (0031/0032), per-advisor RAG (0038, unchanged), the host multi-agent conversation seam (`conversationExchange`/`agentPromptScaffold`), the assistant moderator (0023), Sharing/RBAC (0013/0024/0006). New `AdvisoryBoard` entity under `/advisors/*` — explicitly **not** `host.kanban`'s board. Persona = `agentProfile`; capabilities stay core (David's law). | ADR 0031, ADR 0032, ADR 0038, ADR 0023, ADR 0025, ADR 0013 | 🟢 Done (Phases 1–5 — feature package + `@@` broadcast convene + per-advisor RAG + moderator synthesis + likeness governance + `ctx.features` surface + FE council chat + 8 route/orchestration tests; **phased RFC gate**: MVP rides Accepted RFC 0005/0002 §A8 as host-ext, **no blocking RFC**; non-blocking companion **RFC 0101** (Parked) upstreams normative multi-party — Phase 6 deferred. Node pack (`feature.advisory-board.nodes`), `@@`-handle chat envelope, and `advisorAgents` seed all shipped.) | net-new (board-of-advisors PRD; not a deferral) |
| 0041 | **Subject memory — agents + humans (digital twin)** (Personal Memory **always-on**; agent surface rides `agent-knowledge`) — generalizes per-agent memory (0038) to a subject-keyed primitive (`host/subjectMemory.ts`) serving agents (`agent:<id>`) AND humans (`user:<id>`); `agentMemoryAdapter` becomes a back-compat shim (no-fork). A person trains their OWN profile with personal memories toward a digital twin. Curated notes made DURABLE (DurableCollection source of truth + recall index). Visible Memory tabs on the agent workspace + My Profile. No new store, no `Profile` schema change (memory referenced by userId). | ADR 0038, ADR 0005, ADR 0031 | 🟢 Done (ADR 0041 implemented — subject seam + shim + durable notes + profile-memory feature + shared MemoryBrowser + agent/profile Memory tabs + unit/route tests incl. durability + cascade cleanup; Personal Memory graduated to always-on 2026-06-15; host work, rides RFC 0004/0048/0080, **no new RFC**) | net-new (digital-twin memory request; not a deferral) |
| 0042 | **Human knowledge binding (digital twin, #1)** (rides the always-on Personal Knowledge & Memory surface) — a person binds cited **documents** to their own profile, not just notes. Generalizes the agent retrieval composition to `resolveSubjectKnowledgeRetrieve` (agent path a thin wrapper, no-fork); adds `Profile.knowledge` (a reference, never content) + a self-service knowledge service over `kbService`; `retrieve` composes bound docs + personal notes into ONE twin corpus. | ADR 0041, ADR 0038, ADR 0011, ADR 0005 | 🟢 Done (ADR 0042 implemented — generalized composition + `Profile.knowledge` + profile-knowledge service/routes + "Knowledge" tab on My Profile + route test (docs+notes one corpus) + agent suites unchanged; host work, rides RFC 0011/0018/0004, **no new RFC**) | net-new (architect #1 follow-on to 0041) |
| 0044 | **Digital twin — cross-subject recall (#2)** (toggle `twin-recall`, OFF, bucket `tenant`) — a twin agent recalls its owner's `user:<id>` corpus under a **user-issued, revocable consent grant**. The first intra-tenant cross-principal read: LINK (`agentProfile.twin`, admin) ≠ GRANT (`TwinGrant`, only the linked user). §4 replay decided privacy-first (live-recheck on fork). Phase 1 = link + grant + RBAC + audit (no recall); Phase 2 = fenced additive recall via `resolveSubjectKnowledgeRetrieve`; Phase 3 = UI. | ADR 0041, ADR 0042, ADR 0038, ADR 0031, ADR 0006 | 🟢 Done (Phases 1–3) (host `twinService` + `twin` feature/toggle + `agentProfile.twin` + cascade cleanup; **Phase 2**: structural `borrowedRetrieve` fence + `twinRecallSurface` seam + live grant gate + per-recall audit + tests. §4 corrected — NO run-stamp (recall is a live read; revocation immediate everywhere). Phase 3 UI shipped — ProfileTwinGrantsTab + AgentTwinPanel). Host-only, rides RFC 0004; **no new RFC** (re-confirmed at Phase 2). | net-new (architect #2 follow-on to 0041) |
| 0045 | **The Subject model — unify agents, people, projects** (foundational refactor; no toggle) — name the owner abstraction (`Subject {kind, id}`) the codebase already reinvented 3× (`BoardOwner`, `MemorySubject`, the schedule owner XOR). A Subject OWNS work surfaces (board/workflows/schedules/memory/knowledge); cognition is a `capabilities[]` axis (not the base — folds `AgentCapabilityId`); authority stays `person`-only in `accessControl` (the hard boundary). Reframes "agent with `type[]`" → `Subject` + split `kind` (is) from `capabilities` (does). Phase 1–2 = name + re-key surfaces (this ADR, no migration); Phase 3 = `project` (ADR 0046); Phase 4 = person-as-subject (ADR 0047, security gate); Phase 5 = cognition/advisor as capability (ADR 0048, **AgentRef wire-gate**). | ADR 0041, ADR 0042, ADR 0044, ADR 0025, ADR 0006, ADR 0031 | 🟢 Done — all 5 phases (P1 `host/subject.ts` canonical `Subject`+`subjectScope`, `MemorySubject` folded; P2 `listBoardsForSubject`/`listJobsForSubject` canonical owner queries; P3 `project` kind **ADR 0046** — board via generic `ownerSubject`, memory free; P4 person-as-subject **ADR 0047** — recognition + security pass, `personSubject`/`rosterSubject` projections + authority invariant; P5 cognition/advisor capabilities **ADR 0048** — `AgentCapabilityId` widened, kind↔capability orthogonality). No migration, behavior-identical, replay-safe. **`AgentRef` wire-gate RESOLVED: no — subjects only own surfaces, runs stay agent-attributed ⇒ host-only, no RFC.** | net-new (subject-unification proposal; the logical endpoint of 0041/0042/0044) |
| 0049 | **Kanban card assignment to people** — assign a card to a person (or address a role); the card stays on its origin board while an addressed notification (ADR 0050) reaches the assignee's inbox and the card surfaces on the **"Assigned to me"** rail — a collapsible leftmost column on the assignee's personal board (correction #3, 2026-06-16; was a standalone `/my-work` page) — a derived view over the same records (completion/moves sync both ways, no copies). `KanbanColumn.terminal` + `completedAt` model completion (with a legacy done-name fallback); assignment confers **card-scoped** access (move/complete) without origin-board membership; assignee MUST be in-tenant (fail-closed). Extends the **core `host.kanban`** surface (no toggle) + composes Notifications. | ADR 0050, ADR 0025, ADR 0010, ADR 0006, ADR 0015 | 🟢 Done (Phases 1–6 + 6.1 — model + surface emit/withdraw + completion + mirror + card-scoped RBAC + FE "Assigned to me" personal-board rail / AssigneeControl / claim; service + HTTP-route tests; host-ext, **no new RFC**) | net-new (kanban-assignment request; not a deferral) |
| 0050 | **Per-recipient notification targeting** — `NotificationRecord.recipientUserId`: set = **addressed** (private to one user + tenant broadcasts), absent = **broadcast** (tenant-wide, unchanged). Inbox list/stream/mark-all-read honor a recipient filter + per-row privacy; Web-Push gains `push_subscriptions.user_id` so addressed pushes hit only the recipient's devices. Additive (sqlite mig 26/27, postgres mig 23/24); `recipientRole` deferred. Prerequisite for ADR 0049. Extends **core Notifications** (ADR 0010). | ADR 0010, ADR 0015, ADR 0006 | 🟢 Done (Phases 1–2; FE minimal — inbox server-filtered. Host-ext, **no new RFC**) | net-new (prerequisite for ADR 0049) |
| 0052 | **Versioned app releases + built-in migrations** (release engineering; no toggle) — move the demo/white-label app from the rolling `whitelabel` tag to **immutable `vX.Y.Z` releases** with a customer-applyable upgrade path. Decouples the **app SemVer** from the existing forward-only **schema counter** (`__schema_version`), which it composes (no fork, ADR 0001 §1.5); adds an app-version SSoT surfaced at `/readiness`, an `__app_meta` applied-version record, a boot-time **app-migration** runner (idempotent, forward-only), a Keep-a-Changelog `CHANGELOG.md` + "Upgrading from" operator contract, and a GitLab-style **required-stop** escape hatch (off by default). Reworks + renames `/publish-whitelabel` → **`/cut-app-release`** (semver compute, lockstep bump, notes gen, migration-integrity gate, versioned bundle + `latest` alias). Distinct from the spec-corpus `/release`. | the migration runner, `publish-whitelabel`, ADR 0001, ADR 0003/0010 (migration precedents) | 🟢 Done (Phases 1–5 — version SSoT + `/readiness` + `__app_meta` record + app-migration runner + `CHANGELOG`/`releases.json` + `/cut-app-release` skill + integrity/bump scripts + DEPLOY upgrade contract; tests green; **companion `publish-release.yml` change lands in `openwop-app-install`**; host-ext, **no new RFC**) | net-new (versioned-release request; not a deferral) |
| 0053 | **Documents & Templates** (toggle `documents`, OFF, bucket `tenant`) — versioned, provenance-stamped **business-document** instances (SOW/PRD/RFP/Epic-Brief/board-agenda; `markdown` native + `pdf`/`slides`/`sheet` as Media tokens) + a **template library** that *binds* the prompt-template (RFC 0027/0028, implemented) engine to named kinds, validating output against a template-owned `outputSchema`; agentic `generateFromTemplate` (assemble in-route, generate in-run per the KB §Correction lesson). **Documents are a Subject-owned surface** — `ownerSubject` (`project`/`user`/`agent`, ADR 0045/0046) over the generic owner + `subjectOrgScope` seams (no soft tag, no parallel owner). **Composes** Media bytes (0007), KB ingest (0011), Sharing (0013), Subject-Memory (0041). Artifact-types (RFC 0071/0075) are **not** implemented in this host → `artifactTypeId` opaque tag, typed `artifact.created` deferred to a future host artifact-type registry. Pack slug `feature.documents.*`. | ADR 0001, 0007, 0011, 0013, 0014, 0015, 0041, 0045, 0046 | 🟢 Done (Phases 1, 3, 4 — feature package + `ctx.features.documents` surface + `feature.documents.{nodes,agents}` packs + Sharing `document` resolver + KB-ingest compose + FE page + 5 route tests; Phase 2 markdown-only, rendering deferred; artifact-types deferred). Host work, **no new RFC** | net-new (documents/templates PRD; not a deferral) |
| 0054 | **Collaborative project** (**always-on** — graduated off its `project-collab` toggle 2026-06-16, rides the always-on `projects` surface) — turn the `project` Subject (ADR 0046) into a place people **and** agents work together, by COMPOSING existing systems (no parallel chat/auth/roster): a **charter** (`Project.charter` — goals/objectives/dates/status/health/milestones, additive), **descriptive membership** (`Project.members[]` — people `user:<id>` + agents `agent:<rosterId>` with a project-role *label*; authority stays org-scoped in `accessControl`, ADR 0045's "no authority of its own"), and a **project group chat** bound to `project:<id>` via a generic `ConversationMeta.ownerSubject` (generalizes the advisory `boardId` bind) + the ADR 0040 `@@` cohort convene for the project's agents. **Member-scoped visibility (DECIDED 2026-06-16 via /architect):** additive `Project.visibility: 'org'\|'private'` (default `'org'` — no migration); READ gains a membership dimension via a generalized `subjectAccess` seam (`subjectOrgScope` → `subjectAccess`) gating every project-owned surface (board/memory/knowledge/schedules/chat); WRITE stays org-scoped (visibility ≠ authority, ADR 0045 intact). Extends `features/projects`; pack slug **none** day-1 (collaboration surface, not AI-authoring). | ADR 0046, 0045, 0043, 0040, 0006, 0001 | ✅ Implemented (Phase 1 charter → 2 membership+visibility+`subjectAccess` → 3 group chat → 4 convene cadence: shared `host/turnPolicy.ts` + the advisory `planBoardroomTurns` primitive, moderator-must-be-a-member, cohort cap 8, D6). Toggle retired → always-on 2026-06-16 (§ Correction). Host-ext, **no new RFC** | net-new (collaborative-projects plan; extends the project subject) |
| 0058 | **Priority Matrix** (toggle `priority-matrix`, OFF, bucket `tenant`) — capture **ideas/requests** into freely-named **priority lists**, score them against a **configurable weighted criteria set** (1–10 slider weights; Weighted-Scoring engine + WSJF/RICE/ICE/Value-Effort presets), rank, and run a **planning session** that turns a selection into a meeting agenda. **An idea IS a `host.kanban` card** (statuses = free-form columns, `terminal` lanes, assignment — ADR 0049 reused, no parallel board); the feature owns only the **criteria sets + per-idea scores + planning sessions**. **Workspace-scoped by default; a `projectId` scopes it to a project** (board `ownerSubject` = project, ADR 0046). The agenda **composes Documents' `board-agenda`** (ADR 0053, generate-in-run) with an inline-markdown fallback when `documents` is OFF. Config-authority (criteria/weights) gated above plain `workspace:write`. Pack slug `feature.priority-matrix.{nodes,agents}`. | ADR 0001, 0006, 0014, 0015, 0046, 0049, 0053 | 🟢 Done (Phases 1–4 — feature package + scoring engine + `ctx.features` surface + **node/agent packs** (Prioritization Analyst, chat-drivable) + FE page + 18 tests (cross-org · Documents-compose · pack); per-list org-scoped RBAC; host-ext, **no new RFC**) | net-new (priority-matrix / corporate-strategy-board PRD; not a deferral) |
| 0059 | **Priority Matrix — multi-voter scoring** (extends `priority-matrix`; no new toggle) — a list opts into `votingMode: 'multi-voter'` (default `single`) + `voteAggregation: 'mean'\|'median'`: each member casts an independent per-criterion `IdeaVote`, ideas rank by the aggregate (one member can't overwrite another). Switching mode is config-authority gated; single-mode lists are unchanged (no migration; separate `IdeaVote` store). | ADR 0058, 0006 | 🟢 Done (votingMode/voteAggregation + `IdeaVote` + mean/median aggregation + branched score/rank + FE vote grid/votes-column + 3 route tests; host-ext, **no new RFC**) | net-new (ADR 0058 §open-question follow-on; caller-greenlit) |
| 0060 | **Priority Matrix — cross-list portfolio rollup** (extends `priority-matrix`; no new toggle) — a read-only workspace **Portfolio** view that merges + ranks ideas across every priority list the caller can read (`GET /portfolio`, per-org readability filter; `ctx.features.priority-matrix.listPortfolio`). Each row shows source list + in-list rank + scoring model (priorities aren't strictly comparable across lists — surfaced honestly, no invented normalization). **Intra-host only**; cross-*host* federation stays parked (the genuine wire-RFC case). | ADR 0058, 0006, 0015 | 🟢 Done (buildPortfolio + `GET /portfolio` + surface + FE Portfolio table + 3 route tests; host-ext, **no new RFC**) | net-new (ADR 0058 §open-question follow-on; caller-greenlit) |
| 0061 | **Priority Matrix — app↔app federated portfolio** (extends `priority-matrix`; no new toggle) — **Option A** cross-host: a per-tenant registry of peer openwop-app origins + `GET /portfolio/federated` merges the local portfolio with each peer's `/portfolio`, tagging each item with its `source`. Peer config is **non-secret** (bearer = deploy-time env secret); egress is **SSRF-guarded** (reuses the webhook egress guard); peer mgmt is **superadmin-gated**; a failing peer is **fail-soft**. Both ends run THIS host ⇒ non-normative host-extension route, no RFC. Cross-*vendor* (Option B / normative prioritization capability) stays parked. | ADR 0058, 0060, 0024, 0006 | 🟢 Done (federationService peer store + SSRF-guarded fetch + buildFederatedPortfolio + peer CRUD/`/portfolio/federated` routes + FE federated toggle/source-column/peers-admin + 5 unit+route tests; host-ext, **no new RFC**) | net-new (ADR 0058/0060 follow-on; caller-greenlit Option A) |
| 0064 | **CMS content localization** (extends `cms`; toggle `cms-localization`, **OFF**, bucket `tenant`) — add **RFC 0103 (Accepted)** localized content INTO the existing CMS rather than a second store: an additive `Section.localizations` sparse per-locale overlay map, a **core-shared** `host/i18n/` helper (`negotiateLocale` + byte-identical `resolveSection` exact→family→base), `Accept-Language`→`Content-Language` negotiation on the published `by-slug`/front-page read (`Vary`), per-org `ContentLanguageSettings` (`baseLocale ∉ supportedLocales`), and honest `capabilities.i18n` advertisement (derived from authored locales; `capabilities.content` deferred). Locale writes ride the existing page PATCH (embedded sections). §F: published-only, tenant/org IDOR, `Content-Language` not logged. Toggle OFF ⇒ authoring gated; CMS byte-identical **only when no locales are authored** (ADR 0064's own qualifier, restored by ADR 0668 D4 — no delivery path reads this toggle, so authored overlays keep serving). Phases: 1 backend · 2 editor locale-tabs + settings panel · 3 (later) BYOK AI-translate + normative `/content/*` projection + `ctx.content`/packs. Host-ext, **no new RFC** (rides Accepted RFC 0103). | ADR 0009, 0027, 0004, 0006, 0001, 0007 | 🟢 Done — **Phases 1–3 implemented** (`host/i18n` + `Section.localizations` + per-org settings + negotiated by-slug/public read + `capabilities.i18n` + `cms-localization` toggle + editor locale-tabs/settings panel + **AI translate-from-base** (managed provider, sanitized) + **normative `GET /content/*` projection + `capabilities.content`** [Open Q1 resolved: system-site projection]). backend tsc clean + full suite green; FE build green. **Phase-3 workflow surface ALSO shipped** (PR #428): `ctx.features.cms` read surface + `feature.cms.nodes` (`get-page`/`translate-section`) + `feature.cms.agents.localizer` (the chat-drivable path — no separate envelope seam, ADR 0058); public `/content/*` now negotiates over the host-advertised set (`OPENWOP_I18N_LOCALES`) + seeded es/pt-BR system-site overlays; en-route fix to the always-on feature-surface gate (ADR 0014 correction). ADR 0064 `implemented`. Host-ext, **no new RFC** | net-new (RFC 0103 Accepted; MyndHyve CMS localization baseline) |
| 0065 | **Frontend UI-string i18n (app-chrome localization)** (**core infra — no toggle, no pack**) — react-i18next + an `Intl` format layer + per-feature catalogs (each `src/features/<id>/` owns its strings) + a `LanguageSwitcher`; a `check-i18n` build gate (key-parity + formatting-ban + cross-locale parity). One active-locale store drives the UI chrome AND the `Accept-Language` ADR 0064 negotiates content against (behavior-preserving default `navigator.language`). English ships byte-identical; pt-BR (re-derived + native-reviewed) is a fast-follow gated by the declared-locale contract, not a toggle. Frontend-only, **no new RFC** (rides Accepted RFC 0103 `i18n.md`). | ADR 0065 · composes 0064 / RFC 0103, 0001, 0027 | ✅ Implemented (Phases 1–4 — `src/i18n/` + `check-i18n` gate + 50 ns/4270 keys + `LanguageSwitcher`; #419/#421. **pt-BR native-reviewed + promoted to `SUPPORTED_LOCALES` 2026-06-18** — switcher live + auto-negotiated; only an RTL-locale exercise is deferred until an RTL locale ships. Host-ext, **no new RFC**) | net-new (frontend UI i18n; closed PR #410 conventions + pt-BR catalog as reference/seed) |
| 0066 | **CMS interrupt-backed editorial approval** (extends `cms`; toggle `cms-approval-gate`, **OFF**, bucket `tenant`) — close the ADR 0009 deferred "interrupt-backed approval" gate by composing the host's **run-independent approval queue** (`host/approvalService.ts`, a `kind:'content-publish'` variant per the ADR 0025 §4 "no new approval store" precedent), NOT the run-scoped `core.approvalGate` (which would force CMS publish to become a workflow run). Toggle ON ⇒ `submit` creates a `PendingApproval` surfaced in the existing ApprovalsInbox; the decide path (`host:members:manage` + org IDOR) calls `transitionPage` approve/reject. No run ⇒ no replay/fork surface. Toggle OFF ⇒ CMS byte-identical. Phases: 1 queue variant + toggle · 2 CMS wiring + authz · 3 inbox row + editor state. Host-ext, **no new RFC**. | ADR 0009, 0025, 0006, 0001 | 🟢 Done — **all 3 phases implemented** (2026-06-18): `content-publish` approval variant + `cms-approval-gate` toggle + content-approval handler (org RBAC + IDOR) + toggle-gated submit/approve + inbox card group; backend tsc clean + full suite green; FE build green; `cms-approval-gate.test.ts` (5 cases). ADR 0066 `implemented`. | net-new (closes ADR 0009 follow-on) |
| 0072 | **AI workflow authoring (the workflow-builder brain)** (**always-on** — toggle retired 2026-06-19; rides the core builder surface) — the authoring brain the existing core builder (`frontend/react/src/builder/`) lacked: from a natural-language automation intent it reads the **live node catalog** (`GET /host/openwop-app/node-catalog`) as its closed-world menu of legal `typeId`s + JSON Schemas, plans a connected acyclic node/edge DAG, and **emits the canonical `WorkflowDefinition`** (`executor/types.ts`), persisting it through the **existing validated** `POST /host/openwop-app/workflows` route (same RFC 0022 §C `core.dispatch`/`core.subWorkflow` gate) so it opens in the xyflow canvas. Delivered as a **meta-workflow node pack** (`workflow-author.{draft,validate,persist}`, `draft→validate→persist` with an in-node repair loop) fronted by a thin `POST /host/openwop-app/workflow-author/draft` route the "Create with AI" builder entry calls. Shared extractions (one source): `host/nodeCatalogBuilder.ts` + `host/workflowDefinitionValidation.ts`. **Hard invariants:** closed-world typeIds (never invent — would `unknown_typeid` at run), schema-conformant config + port wiring, capability-gate honesty, schema-too-large (>8KB) nodes excluded + logged. §Correction (2026-06-19): graduated **always-on** (toggle removed); the meta-workflow is now a feature **built-in** via the new reusable `BackendFeature.builtinWorkflows` seam (hard-coded catalog source A, not the in-memory registry); closed-world check + run dispatch lifted to core (`host/nodeCatalogBuilder.ts`, `host/runDispatch.ts`). Host-ext, **no new RFC**. | ADR 0001, 0014, 0006, 0015 | 🟢 Done — **all 4 phases + always-on/core-seam follow-ups** (2026-06-18/19): feature package + `feature.workflow-author.{nodes,agents}` packs + `ctx.features['workflow-author']` surface + `draft`/`catalog` routes + FE "Create with AI" entry (en/pt-BR) + demo seed + eval harness + `builtinWorkflows` seam; validator/catalog/dispatch shared with core routes; backend full suite green (2017) + FE build green. ADR 0072 `implemented`. **§Correction 2 (2026-08-21, ADR 0596):** the `builtinWorkflows` seam named twice in this row is RETIRED — the `BackendFeature` field is gone, `host/builtinWorkflows.ts` is deleted, and this meta-workflow is now the chain pack `core.openwop.workflows.workflow-author` registered same-id (ADR 0472 P4). The June text above is left as the record of what shipped then. | net-new (workflow-builder meta-workflow plan; not a deferral) |
| 0076 | **Enterprise data connectors — BigQuery (read-only) + email-draft node** (packs; no toggle — extend Connections 0024/0037 + the `core.openwop.integration` node pack) — a BigQuery read-only connection pack (`bigquery.query`, SQL + `asOf` recorded in node-output provenance) + an `email.draft`-to-mailbox node (MS Graph / Gmail drafts — creates a draft, never sends). Reusable beyond the suite. Host-ext, **no new RFC** (credentials stay off the wire). | ADR 0024, 0037, 0030 | 🔵 Proposed (ADR 0076) | net-new (supplied product brief §System Context / User Flows) |
| 0077 | **Data classification, PII log masking & retention sweep** (core governance extension; env-gated daemon, no toggle) — a Public/Internal/Confidential-PII taxonomy + PII-field log masking (extends the secret scrub, not a replacement) + the **retention sweep daemon** the governance `retention` config always implied (calls the existing `subjectErasure` per-feature purge handlers — tombstoned + audited; time-based complement to on-demand GDPR erasure). Horizontal platform safety. Host-internal, **no new RFC**. | ADR 0028, 0020 | 🔵 Proposed (ADR 0077) | net-new (supplied product brief §Data Model / Threat Model / Compliance) |
| 0078 | **Insights & Drafting Agent Suite** (toggle `insights-suite`, **OFF**, bucket `tenant`; packs `feature.insights-suite.{nodes,agents}`) — assembles the scheduler (0052), triggers (0034), agent runtime (RFC 0070), KB "voice" exemplars (0011), the quorum **red-team** gate (0070), notifications (0050), PDF render (0057), and the `EmbeddedChatPanel` embed (0073) into one principal-scoped surface: a **Financial** (variance vs plan), **Communication** ("in-voice" draft, never auto-send), and **Talent** (9-box readiness) agent + scheduled/triggered meta-workflows + a dashboard. Composes, never forks. **Hard prereqs:** ADR 0076 (connectors), 0077 (governance). Host-ext, **no new RFC** (the "Verify Source" query-provenance is the one conditional RFC trigger). | ADR 0001, 0006, 0015, 0052, 0034, 0070, 0072, 0073, 0011, 0050, 0057 | 🔵 Proposed (ADR 0078) | net-new (supplied product brief) |
| 0079 | **Strategic Planning** (toggle `strategy`, **OFF**, bucket `tenant`, category `Business Tools`) — an executive **strategy portfolio** (narrative rationale + OKR-compatible objectives/key-results + initiatives + horizon `quarter\|half-year\|annual\|multi-year\|custom` + owner/accountable-exec + status/confidence/risk) that is the **connective tissue** across Priority Matrix, Projects, and Board of Advisors. New `Strategy` entity (`DurableCollection`, tenant-scoped) under `/host/openwop-app/strategy/*` (prefix audited clean); **scope** `user\|workspace\|org` (corrected to carry only `kind` + `orgId`, since `tenantId`/`createdBy` are always present — ADR 0015). **Links are canonical on the Strategy** (`StrategyLink` → project / priority-list / priority-idea / advisory-board / document) and read back via RBAC-filtered projection helpers — **no denormalized `strategyIds[]`** on consumer stores, **no overload of `Project.charter`**, **no reuse of `goals`** (judge-owned/execution-bounded, RFC 0097). Cross-feature touch = **projections, not forks**: `linkedStrategyIds` into `RankedIdea` (alignment ≠ score), strategy refs into the project `view()`, and `contextRefs[]` on `AdvisoryBoard` resolved **live** into the advisor prompt scaffold. `DELETE` = **soft archive** (story #10). Read-only `ctx.features.strategy` (`list`/`get`/`context`). Node/agent packs + chat-drivability **deferred** (ADR 0058 pattern; no bespoke chat panel). Host-ext, **no new RFC**. | ADR 0001, 0006, 0014, 0015, 0040, 0046, 0058 | 🟢 Done (ADR 0079 `implemented`, Phases 1–6 — feature package + CRUD/links/context + RBAC (orgId-mandatory scope §Correction) + FE portfolio/editor + Priority Matrix chips/align (**FE-composition, no PM backend coupling** — avoids a feature cycle) + Projects refs + Board-of-Advisors context via a **core resolver-registry seam** (`host/boardContextResolver.ts`) + `ctx.features.strategy` (read-only, user-drafts excluded). 16+ strategy/advisory/surface tests; backend suite 2079 green. Fixes: identifier secret-scrub, private-project context leak. Cross-host federation = the future wire-RFC case, out of scope) | net-new (Strategy Feature Plan, 2026-06-19; not a deferral) |
| 0080 | **Strategy Analyst + enrichment** (extends `strategy`; **no new toggle** — rides ADR 0079's) — the AI-driven follow-ons: (A) a live **health rollup** (`on-track`/`at-risk`/`off-track` + component signals) from a strategy's linked project health/milestones + priority rank, on the Portfolio + `GET /strategy/health`; (B) the `feature.strategy.nodes` pack (list/get/context/get-health read + a `create-board-memo` write that persists to **Documents**, never Strategy) + a new open-vocab `board-update` Documents kind; (C) the `feature.strategy.agents` **Strategy Analyst** (audits alignment gaps, drafts board memos; tool-allowlisted to its nodes, **no strategy-mutation tool**; chat-drivable, ADR 0058); (E) create-form **templates** (OKR / annual-operating-plan / portfolio-bet / working-backwards). The `ctx.features.strategy` surface stays **read-only**. | ADR 0079, 0053, 0058, 0046, 0054, 0001, 0006 · RFC 0003, 0076 | 🟢 Done (ADR 0080 `implemented`, Phases A–E — health rollup + getHealth surface + node pack (5 nodes) + Strategy Analyst agent + 4 templates; 17 strategy-health/nodes/agent tests; backend suite 2153 green. Read-only-strategy invariant held — agent writes Documents only. Host-ext, **no new RFC**) | net-new (ADR 0079 §Later Enhancements; caller-greenlit) |
| 0084 | **Research Notebooks** (toggle `notebooks`, **OFF**, bucket `tenant`, category `Business Tools`) — a NotebookLM-style research workspace (Sources \| Notes \| Chat three-panel) **ported from `lfnovo/open-notebook`** (product design only; its Python/LangGraph/SurrealDB code is not portable). The boundaries audit overturns the PRD's five-new-stores premise: **a notebook IS a `kind:'project'` Subject** (`facet:'notebook'`, additive field — ADR 0046/0054), **sources = one org-scoped KB collection** per notebook (`collectionId=notebook:<id>`, ADR 0011 ingest→embed→retrieve-with-citations), **notes = `project:<id>` subject memory** (ADR 0041), **chat = the one chat primitive** scoped to a **Research Analyst** agent via `EmbeddedChatPanel` (ADR 0043/0073 — no second panel), **transformations = Documents/Templates runs** (ADR 0053). Per-source **Full/Summary/Excluded** context level is a **host-side retrieval filter, not a wire field** (no RFC). "Ask" = a multi-query `ctx.kb.search`→synthesize agent turn (chat-drivability = agent+nodes, ADR 0058). **`ctx`-only correction:** transformations + Ask are **workflow runs**, never sync routes (ADR 0011). `ctx.notebooks` read surface + `feature.notebooks.{nodes,agents}`. Host-ext, **no new RFC** (rides KB/RAG + RFC 0005 chat + RFC 0018 vector). | ADR 0001, 0006, 0011, 0041, 0042, 0043, 0046, 0053, 0054, 0072, 0073 | 🔵 Proposed (ADR 0084) | net-new (open-notebook port, 2026-06-20) |
| 0085 | **Audio/video source ingestion + transcription** (extends `notebooks`; **no new toggle** — plumbing always-on, upload surface gated by `notebooks`) — drop an audio/video file (or a YouTube URL) as a notebook source. **The one missing piece is a constant:** `INPUT_MODALITIES` omits `"audio"` while the gate (`aiProvidersHost.ts:229`) + part-mapping (`:225`) already handle it — so advertise `aiProviders.input.modalities:[…,"audio"]` (de-duping the hardcoded `discovery.ts:463` literal) and a `notebooks.transcribe-source` node feeds bytes to a multimodal model via **`ctx.callAI` audio part** → transcript → KB document. Adds audio/video MIME types to the Media allowlist (`host/allowedUploadMime.ts:12-21`). YouTube = caption fetch via `ctx.http.safeFetch` (RFC 0076), STT-via-0091 fallback. **Rides Accepted RFC 0091 — no new RFC** (a dedicated `ctx.callTranscriber` w/ diarization/timestamps is the one future path that would need its own RFC). | ADR 0007, 0011, 0024, 0084 · RFC 0091, 0076 | 🟢 Implemented (ADR 0085 — `audio` modality + derived discovery, transcribe/youtube/ingest nodes, ingest-audio/youtube workflows, upload routes + FE) | net-new (open-notebook port, 2026-06-20) |
| 0086 | **Multi-speaker podcasts** (toggle `podcasts`, **OFF**, bucket `tenant`, category `Business Tools`) — generate **1–4-speaker** audio episodes (the differentiator vs NotebookLM's fixed 2) from a notebook's sources/notes. **EpisodeProfile** (outline+transcript models, 3–20 segments, language, briefing → a speaker profile) + **SpeakerProfile** (1–4 speakers w/ voiceId/backstory/personality) config + a **PodcastEpisode** run-tracking record. Pipeline = an **executor run** (NOT a new job queue): select content → outline → transcript → **per-speaker TTS** → mix → MP3 to Media. Schedulable ("weekly digest podcast" ≈ free). `feature.podcasts.{nodes,agents}` (a Podcast Producer agent). **⚠ BLOCKED on new RFC 0105 (speech-synthesis adapter `ctx.callSpeechSynthesizer`)** — the port's one genuine wire gap (the wire has image-gen, RFC 0091 audio-in, but no TTS). | ADR 0001, 0006, 0007, 0024, 0053, 0084 · **RFC 0105 (Accepted — `ctx.callSpeechSynthesizer` wired)** | 🟢 Implemented (ADR 0086 — feature-package + `ctx.features.podcasts` surface + 5-node pipeline + Studio UI; v1 mix = ordered clip list) | net-new (open-notebook port, 2026-06-20) |
| 0087 | **Notebooks as MCP tools** (inbound MCP server; rides `notebooks` toggle + env gate `OPENWOP_MCP_SERVER_ENABLED`) — expose notebook ops (list/get/search/**ask**/list-notes + gated writes) to external AI clients (Claude Desktop, Cursor) as MCP tools, so a user operates their research from their own AI client. **The inbound MCP server already exists in this app** — `routes/mcp.ts` (`POST …/mcp`, env-gated), `mcpServerRouter.ts`, declarative scan of the 8 `core.openwop.mcp.*` nodes, honest `capabilities.mcp.serverMount` (`discovery.ts:1090`). Net-new = the notebook **expose-tool** workflows (read-first), the **RFC 0078 `/tools` `ToolDescriptor`** HTTP projection (only an in-process one exists), Connections-based external-client auth (the `mcp-anonymous` fallback MUST NOT reach org data), and the registry tenant-scoping fix (`mcpServerRegistry.ts:14-23`). Each `tools/call` = an org-scoped run; inbound args **untrusted**; `sampling/createMessage` preserves the client's BYOK. **Rides Accepted RFC 0020 + 0078 — no new RFC.** | ADR 0024, 0030, 0084 · RFC 0020, 0078 | 🟢 Implemented (ADR 0087 — 6 READ + 2 HITL-gated WRITE tools (OQ-1 resolved) via `notebooks.mcp.*` workflows; `GET /tools` RFC 0078 projection + `capabilities.toolCatalog`; auth + `notebooks`-toggle gate, tenant-scoped; MCP registry now scans builtin workflows) | net-new (open-notebook port, 2026-06-20) |
| 0099 | **Tool-output compaction** (toggle `tool-output-compaction`, **OFF**, bucket `tenant`) — cut BYOK token spend on verbose tool outputs in the agent tool loop. A pure, deterministic, zero-dependency JSON compactor applied at the **typed tool-result boundary** (the host tool executor's `{content, isError}` return + the provider `tool_result` construction — `dispatchAnthropicTools.ts:176` + siblings + `agentDispatch.ts:823`; the point a string is *known* to be tool output, covering chat + pack-nodes + manifest dispatch. Two earlier seam picks were rejected across three `/architect` passes — a single `agentDispatch.ts:823` line (misses chat/workflow) and the AI-adapter message array (type-blind: `AiCallMessage.role`=user|assistant|system)), registered via the inversion seam (core never imports the feature): **lossless** (minify ONLY — information-preserving; **ADR 0604 corrected this**: it used to also drop structurally-empty `""`/`null`/`[]`/`{}`, which is where the advertised ~−52 % came from and which turned an honest `{"results":[]}` into `{"query":"q"}`. Measured: 0 of 336 agent-tool `JSON.stringify` sites indent, so minify-only saves ~nothing on real tool output) globally; **lossy** array-elision (`[…head, {_elided:N}, …tail]`, ~−95 %) **per-agent opt-in only** via `agentProfile.compaction` (ADR 0031). Non-JSON untouched; fail-open to identity (never breaks a run). **Rejects installing `chopratejas/headroom`** — its npm package is a no-op client to a stateful Python+Rust daemon (`localhost:8787` + local CCR cache + license/sync/beacon) hostile to stateless Cloud Run + BYOK. **Replay/fork:** tool content is *not* a recorded event (`agentDispatch.ts:815-822`), so no wire field is touched; the compaction decision is resolved **once at run-start** and stamped into `run.metadata` (the `trustBoundary` precedent, `executor/types.ts:176-177`), read verbatim on `:fork` so a run replays with the compaction it was born with (runless `/agents/:id/dispatch` has no replay surface). Optional Phase-3 `feature.tool-output-compaction.nodes.compact` explicit node + `ctx.features` stats. | ADR 0001, 0014, 0015, 0031, 0006 | 🟢 Done (ADR 0099 — implemented) | net-new (headroom evaluation, 2026-06-20 — build-our-own verdict) |
| 0100 | **Planning knowledge base** (extends `strategy` + `priority-matrix`; **NO new toggle** — always-on when `kb` + the feature toggle are enabled) — auto-index Strategy (0079/0080) and Priority Matrix (0058) into per-feature, per-org **KB collections** ("Strategy KB", "Priority Matrix KB"), kept fresh on **every CRUD** via a synchronous best-effort side-effect after the durable write (`delete + re-ingest` by stable entity id; archive/delete ⇒ remove). Agents reference it through the **existing** per-agent binding (`agentProfile.knowledge.collectionIds`, ADR 0038); **Boards of Advisors** via binding the collection to the advisor agents + a board-level "Shared knowledge" affordance (RAG needs a per-turn query — a static `kind:'kb-collection'` context-ref was rejected). **Composes, doesn't fork:** per-feature `…KnowledgeService.ts` modules calling `kbService` (the `projectKnowledgeService`/`profileKnowledgeService` precedent — 5 features already feed KB); no new vector store/embedder. **CRITICAL RBAC:** visibility-scope = collection-scope — **user-private strategies are NOT indexed** into the org collection. Backfill for pre-existing rows; content-hash guard skips no-op re-embed; fail-open (a KB error never breaks the CRUD). Non-run side-effect ⇒ replay-trivial. FE: a `managed`-collection synced badge + suppressed hand-edit, "Indexed for agents"/"Private" cues, the board section — all `ui/` primitives. Host-ext, **no new RFC** (rides ADR 0011 KB/RAG + RFC 0018 vector). | ADR 0011, 0038, 0040, 0058, 0079, 0080, 0006, 0015 | 🟢 Done — **all 5 phases implemented** (2026-06-21): strategy + priority-matrix indexers + kbService managed/upsert extensions + content-hash guard + backfill reindex routes + FE managed-collection transparency + board "Shared knowledge" affordance. ADR 0100 `implemented`. | net-new (planning-RAG request, 2026-06-21 — `/architect`+`/ux-review` resolved) |
| 0106 | **Media-generation cost governance** (core cost-governance extension; env-gated, **no toggle**) — a per-org **budget** for the paid media path (STT transcription via `ctx.callAI` audio + TTS via `ctx.callSpeechSynthesizer`, ADR 0085/0086) plus a **pre-flight cost estimate**, closing grade-code **MEDIA-7** ("no per-org transcription/TTS cost guard"). Today only a *per-call* cap exists (`MAX_SPEECH_CHARS`, the 32 MiB decode cap) + the managed-tier *LLM* daily cap — neither bounds aggregate per-org media spend. **Composes, never forks:** the managed daily-cap accounting pattern (`getManagedUsage`/`dailyTokenCap`), the `costEmitter` seam, the ADR 0077 governance admin route. Unit = TTS chars + STT decoded-bytes, daily-UTC roll-up; cap check fails-closed (`media_budget_exceeded`); estimate rejects an over-budget request synchronously at enqueue. Managed tier = always-on operator backstop; BYOK = opt-in per-org. **Host-internal, no new RFC.** | ADR 0077, 0085, 0086, 0024 | 🟢 Implemented (ADR 0106 Phases 1–3 — media_provider_usage store + mediaBudget module + TTS in-dispatch budget (429) + STT route pre-flight + superadmin read-only readout; editable per-org override deferred) | net-new (grade-code MEDIA-7, 2026-06-22) |
| 0109 | **Real-time voice session** (always-on host plumbing — **no toggle**, like ADR 0085) — live full-duplex voice on the existing chat: streaming STT (`ctx.callTranscriber` → `Promise<{finalText,…}>` at `turn_commit`, with interim / `speech_start` / `endpoint_candidate` / `turn_commit` as **`voice.*` run-events** on the durable log), the **streaming arm** of `ctx.callSpeechSynthesizer` (`stream:true` → `voice.synthesis_chunk` metadata-only events), barge-in, and a **`streamRef`** live-audio handle (`streamRef → mediaRef` finalize seam reusing ADR 0085 → 0007). **Rides the ONE chat** (RFC 0005 / `EmbeddedChatPanel`, ADR 0073 — no new panel); the **streaming counterpart** of ADR 0085 (audio-in) + the streaming arm on ADR 0086's TTS — exactly the dedicated `ctx.callTranscriber` ADR 0085's row foresaw. The **G7 reference-host arm for RFC 0118**. Host-impl reqs **C1** (Promise + `voice.*` single taxonomy, replay-safe per `replay.md` — the `callAI(stream:true)` emit-to-log idiom) + **C2** (clause-sized chunks < 256 KiB inline cap + per-session budget, RFC 0055); four **§F** live-ingress invariants. Advertises `aiProviders.realtimeVoice` DERIVED from what's wired (ADR 0085 advertise+accept-in-lockstep — honest under `OPENWOP_REQUIRE_BEHAVIOR`). | ADR 0001, 0005, 0007, 0024, 0073, 0085, 0086, 0106 · **RFC 0118 (Active — §B/§C amended openwop#745; this is its G7 host arm)** | 🟢 Implemented (ADR 0109 — P1 stub + P2 real finite-audio transcription #689 · P3 streaming synthesis #691 · P4 barge-in lifecycle #693 · ADR `implemented`/P5-finding #694. Advertises the FULL `aiProviders.realtimeVoice` surface (transcription/synthesis `streaming` + `turnDetection:semantic` + `bargeIn:supported`); every `voice.*` type exercised non-vacuously via the call-transcriber / call-speech-synthesizer(stream) / voice/barge-in seams. **Live `streamRef` streaming is host-internal per RFC 0118 §E** (a live streamRef → honest `transcription_unsupported`); **P5 mic UX already ships** in `ChatInput` (RFC 0091), so no duplicate built. Remaining = the steward Accept close-out → RFC 0118 `Active → Accepted`) | net-new (real-time-voice research + RFC 0118, 2026-06-23) |
| 0112 | **Conversation full-text search** (toggle `conversation-search`, OFF, bucket `user`) — FTS across the user's conversations + messages (today only KB-semantic + a title filter). Postgres `tsvector` over the ADR 0043/0102 message store first (Meilisearch a future swap); read-only `/host/openwop-app/chat/search`, owner/participant-scoped. | ADR 0043, 0102, 0006 | 🔵 Planned (ADR 0112 — competitive-analysis candidate B1) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0113 | **KB reranking + hybrid retrieval** (extends `kb`; **no new toggle**) — a BM25 lexical channel fused with dense cosine (RRF) + an optional reranker stage behind `resolveSubjectKnowledgeRetrieve` (ADR 0042); default reranker deterministic, external-reranker result recorded in-run to preserve the deterministic-embedder replay invariant (`/architect` open Q). | ADR 0011, 0042 · RFC 0018 | 🔵 Planned (ADR 0113 — candidate B3, **Critical**) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0114 | **Sandboxed code-execution node** (toggle `code-exec`, OFF, bucket `tenant`; pack `feature.code-exec.nodes`) — run model-generated code in an isolated sandbox (the `delegateProvider` shim shape), HITL-gated (ADR 0051), output projected into the artifact workbench (ADR 0069/0055) + streamed (ADR 0079); recorded output read on `:fork` (no re-exec). | ADR 0055, 0069, 0079, 0051, 0058 | 🔵 Planned (ADR 0114 — candidate B4; RFC **evaluate** — a normative execution-artifact type/capability would need an RFC) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0115 | **Image-generation node** (pack `feature.image-gen.nodes`) — implement the already-advertised-but-unimplemented `callImageGenerator` (`discovery.ts:471` `imageGeneration:supported:false`); providers via Connections (ADR 0024), output a Media token projected into chat (ADR 0069/0083/0007), cost-governed by ADR 0106 (reuse, don't fork). | ADR 0007, 0024, 0069, 0083, 0106 | 🔵 Planned (ADR 0115 — candidate B5; RFC **evaluate** — flipping `imageGeneration:supported:true` cross-host needs an Accepted RFC) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0116 | **Prompt library** (toggle `prompts`, OFF, bucket `tenant`) — shareable, RBAC-gated, versioned prompt templates, `/`-insertable in the composer with variable substitution; composes the existing prompt-template engine (ADR 0053 / RFC 0028/0029) + Sharing (ADR 0013). | ADR 0053, 0013, 0006 · RFC 0028/0029 | 🟢 Done (ADR 0116 — all phases: catalog + render + shareable + FE (merged into the prompt-library UI) + `ctx.features.prompts`) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0117 | **Conversation branching + multi-model compare** (core-chat; **no toggle/pack/ctx**, like ADR 0102) — fork a conversation from any message (mapping to the existing `:fork` run op) + a side-by-side compare mode (two `ConversationView`s, ADR 0073); replay/fork-safety of the branched message-tree is the central `/architect` concern. | ADR 0043, 0067, 0073, 0102 | 🔵 Planned (ADR 0117 — candidate B7) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0118 | **LLM observability — OpenTelemetry + per-turn tracing** (toggle `observability` for the dashboard, OFF, bucket `tenant`; OTel export env-gated) — instrument the run/dispatch path (the existing `observability/tracer.ts` infra), optional Langfuse sink, an admin usage dashboard (folds audit + analytics); spans redact BYOK/PII (ADR 0067/0077). | ADR 0029, 0088, 0067, 0077 · RFC 0026/0084 | 🔵 Planned (ADR 0118 — candidate B8) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0119 | **Conversation export + import** (markdown / JSON) — render the persisted transcript (ADR 0102/0043) to markdown/JSON, optionally a Document (ADR 0053)/Media (ADR 0007); import builds conversations via the existing open path; owner/participant-scoped. | ADR 0102, 0043, 0053, 0007, 0006 | 🟢 Done (ADR 0119 — all phases: renderer + export/import routes + as-Document + FE export/import in the chat deck) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0120 | **Chat memory auto-extraction** (toggle `memory-extraction`, OFF, bucket `user`) — an opt-in LLM pass extracts durable facts from chat into `subjectMemory` (RFC 0004/ADR 0041), consent-fenced like twin-recall (ADR 0044), opt-out + valid-key/limit guard; versioned + audited. | ADR 0041, 0044 · RFC 0004/0048 | 🟢 Done (ADR 0120 — extraction pipeline + the consent toggle & MemoryBrowser review UI) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0121 | **Local / OpenAI-compatible model provider** (provider config; **BLOCKED on a new openwop RFC**) — add a local/compat endpoint (Ollama/LM Studio/vLLM/base-URL) to dispatch (ADR 0067) + BYOK (ADR 0024), capability-probed; advertising the `compat`/local provider class in `aiProviders.supported[]` is a wire-honesty claim → **needs a new RFC ≥ Accepted FIRST** (`/protocol-prd`). | ADR 0067, 0024, 0110 · **new RFC required** | 🔵 Planned — **RFC-gated** (ADR 0121 — candidate B12; `/protocol-prd` next) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0122 | **Shared public conversation links** (toggle `chat-share`, OFF, bucket `tenant`) — snapshot a conversation to a revocable read-only public link via the Sharing resolver-registry (ADR 0013) + content-trust taint (ADR 0027) + `PUBLIC_PATH_PREFIXES`; tenant from the resource, uniform 404, rate-limited; owner-only mint/revoke. | ADR 0013, 0027, 0043, 0006 | 🔵 Planned (ADR 0122 — candidate B13) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0123 | **Eval / feedback leaderboard** (toggle `evals`, OFF, bucket `tenant`) — turn captured `MessageFeedback` (the ADR 0071 Phase-5 consumer) + health-indexing (ADR 0029) into an admin model-quality leaderboard (Elo/win-rate) + an optional A/B arena; admin-only, read-only aggregation. | ADR 0071, 0029 · RFC 0081 | 🔵 Planned (ADR 0123 — candidate B14) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0124 | **In-chat model/provider switch** (core-chat; small) — switch model/provider from the composer, capability-gated (`modelCapabilityProbe`/`Gate`); model already rides `run.inputs` (stamped → replay-safe). | ADR 0067 · RFC 0031 | 🔵 Planned (ADR 0124 — candidate B15) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0125 | **Recurring / scheduled agent chats** (toggle `scheduled-chats`, OFF, bucket `tenant`) — RRULE/cron-triggered agent chat turns → a conversation + run history; reuses the scheduler daemon's `claimIdempotency` fire-once (NOT a new job queue — the ADR 0107 Phase-3b lesson) + ADR 0089. | ADR 0025, 0089, 0103 | 🔵 Planned (ADR 0125 — candidate B16) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0126 | **Team channels / real-time messaging** (toggle `channels`, OFF, bucket `tenant`) — topic channels w/ membership + read-state on the conversation primitive (ADR 0043 group) + the SSE delivery seam (ADR 0088) + targeting (ADR 0050); per-channel RBAC. Deferred in ADR 0043. | ADR 0043, 0088, 0050, 0006 | 🔵 Planned (ADR 0126 — candidate B18; RFC **evaluate** — v1 local-host = no RFC; presence/typing/receipts or cross-host = new RFC, RFC 0101 Parked precedent). **⚪ Extend — ADR 0154** (Proposed): channels INTO the unified chat surface — rail section + shared `ConversationView`, retire the standalone `/channels` page, agents-in-channels (`@agent`→`chat.turn`); completes ADR 0126 §2/§4, supersedes ADR 0145 §4; no RFC | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0127 | **Public embeddable chat widget** (toggle `chat-widget`, OFF, bucket `tenant`) — a public, domain-allowlisted, rate-limited widget embedding the existing `ConversationView`/`EmbeddedConversation` (ADR 0073) behind a public gateway (ADR 0013 + `PUBLIC_PATH_PREFIXES`), scoped to a designated agent (ADR 0024/0058); does NOT reimplement chat. | ADR 0073, 0013, 0024, 0058 | 🔵 Planned (ADR 0127 — candidate B19) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0128 | **Interactive artifacts canvas** (extends the artifact workbench) — register interactive artifact types (html/react/mermaid/chart) via the host artifact-type registry (ADR 0055) + workbench (ADR 0069/0083), rendered in a strict CSP-sandboxed iframe (no same-origin, network-off); reuses the A2UI host-pinned-catalog discipline (ADR 0051). Folds inline chart artifacts. | ADR 0055, 0069, 0083, 0051 | 🔵 Planned (ADR 0128 — candidate; RFC **evaluate** — host-native artifact type = no RFC, normative cross-host type = new RFC; security `/architect`+`/browser`) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0129 | **Chat math + diagram rendering** (core-chat FE) — add KaTeX (`remark-math`/`rehype-katex`) + sandboxed Mermaid to the chat markdown renderer (`MessageRenderer.tsx` — today `react-markdown`+`remark-gfm` only); client-side render of existing turn text, sanitized. | ADR 0079 (renderer) | 🔵 Planned (ADR 0129 — candidate; pure-FE, no wire) | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0130 | **Rule-based per-turn model router** (toggle `model-router`, OFF, bucket `tenant`) — route each turn among already-advertised providers by rules (token/message/attachment + optional LLM-classification) w/ sticky cooldown + fallback (composes ADR 0110 default); the routing decision is stamped in `run.metadata` at creation, read verbatim on `:fork` (the ADR 0031 nondeterminism invariant). | ADR 0067, 0110, 0031 | 🔵 Planned (ADR 0130 — candidate) — engine implemented (Phases 1–3c); **FE config UI (Phase 5) is the remaining gap** | net-new (AI-chat competitive analysis, 2026-06-23) |
| 0132 | **Per-conversation capability scope + per-tool-call approval** (toggle `conversation-tools`, OFF, bucket `tenant`) — a per-conversation **narrowing** filter over the agent's permitted tools (ANDed into ADR 0102, never widens) + a per-tool **require-approval** flag that suspends the live loop with the existing HITL interrupt card (ADR 0089); driven by the RFC 0078 tool catalog; effective scope stamped in `run.metadata`, read verbatim on `:fork`. | ADR 0102, 0089, 0075, 0031; RFC 0064/0078 | 🟢 Done (ADR 0132 — all 5 phases, 2026-06-24) | net-new (third-party competitive analysis `compare.md`, 2026-06-24 — its #1 catch) |
| 0133 | **Run/task deck** (toggle `task-deck`, OFF, bucket `tenant`) — a **read-only projection** over runs + sub-runs (`subRunDispatcher`) bucketed `pending·running·blocked·delegated·completed·failed`; the **blocked** bucket reads the unified review (ADR 0068); one additive `run.metadata.parentRunId`/`delegatedBy` stamp groups children under parents. No tasks table ([[no-parallel-architecture]]). | ADR 0068, 0075, 0083, 0050, 0031 | 🟢 Done (ADR 0133 — all 4 phases, 2026-06-24; `ctx.tasks` deferred) | net-new (third-party competitive analysis `compare.md`, 2026-06-24) |
| 0135 | **Capability Firewall** (toggle `capability-firewall`, OFF, bucket `tenant`) — composition-aware risk: a tenant rule set over RFC 0078 tool **classes** (safetyTier/egress) evaluated INSIDE `runChatToolLoop` against the *combination* of capabilities a run has exercised (read-drive + send-email ⇒ deny/approve). ANDs after ADR 0132/0102; verdict rides the existing forbidden/approval seam; rule set stamped in `run.metadata`. | ADR 0132, 0102, 0036, 0075, 0031; RFC 0078/0064 | 🟢 Implemented (ADR 0135) | net-new (innovation strategy `openwop_ai_chat_innovation_strategy.md`, 2026-06-24 — strongest novel bet) |
| 0136 | **Intent Ledger** (toggle `intent-ledger`, OFF, bucket `tenant`) — a reviewable pre-flight mission contract (goal / allowed / forbidden / approvals / success-criteria / expiry) drafted only for complex/high-risk requests; **projects onto the ADR 0132 capability scope** (enforcement reused, not rebuilt) + adds success-criteria + a relative-TTL expiry + an authorized-vs-completed run summary. Resolved ledger stamped in `run.metadata`. | ADR 0132, 0036, 0075, 0130, 0135, 0031 | 🟢 Implemented (ADR 0136) | net-new (innovation strategy, 2026-06-24) |
| 0137 | **Ambient Work Graph** (always-on since 2026-06-24; the toggle was retired — *corrected 2026-10-18, ADR 0930*) — PERSONAL mining of the runs a person started (ADR 0930: per-owner rows, owner-only reads and decisions, a personal pause that stops processing, a DSAR eraser; it was tenant-wide until then) into deterministic **run signatures** → clustering → recurrence → a `WorkflowSuggestion`; accepting hands the candidate to the ADR 0072 workflow-author draft. Read-only projection over the run store (no new run model, no new queue — sweep on the scheduler daemon). Privacy: personal + pause + evidence + dismiss (ADR 0930; "opt-in" was never true after graduation). | ADR 0072, 0133, 0068, 0050, 0930 | 🟢 Implemented (ADR 0137, ADR 0930) | net-new (innovation strategy, 2026-06-24) |
| 0138 | **Live voice mode** (toggle `voice`, **OFF**, bucket `tenant`) — productizes the ADR 0109 real-time-voice arm into a **full-duplex spoken** experience on the ONE chat: a `src/features/voice/` package wiring a **real streaming-STT path** for a live `streamRef` (flips the honest `transcription_unsupported`, `aiProvidersHost.ts:344`), the full-duplex turn loop (committed `turn_commit` → conversation turn → **streaming-TTS spoken reply** + barge-in), and a **voice affordance on `EmbeddedChatPanel`** (no new panel/mic — ADR 0073/0058) scoped to a `feature.voice.agents` persona. Provider-agnostic `StreamingTranscriber` + transport-behind-`streamRef` (both **open questions** per the 2026-06-24 product decision). §F continuous-ingress invariants + the ADR 0106 per-session budget. Makes the existing `aiProviders.realtimeVoice` advertisement non-vacuous on the **live** path (no advertisement change). | ADR 0001, 0005, 0014, 0024, 0058, 0073, 0085, 0086, 0106, 0109 · **RFC 0118 (Active — live transport host-internal per §E)** | 🟢 Done (ADR 0138 — implemented) | net-new (real-time-voice productization, 2026-06-24) |
| 0149 | **Real-Work Workflow Library** — 20 substantive, multi-step `WorkflowDefinition`s (exec/CoS daily briefing & meeting prep, marketing campaign launch & ad-optimization loop, onboarding/offboarding, invoice→AP & close, account brief/renewal/RFP, incident triage) composing **existing primitives only**: `core.trigger.*` + the RFC 0052 scheduler daemon, shipped feature node packs (`feature.crm/kb/cms/email/forms/analytics.nodes`), `core.openwop.integration.*` outbound, RFC 0095 connection packs, `core.subWorkflow`/parallel edges/`core.approvalGate`. Pinned sibling pack to the ADR 0032 template catalog (NOT a new surface — [[build-on-orchestration-not-parallel-surfaces]]); demo-mode degrades to `mock-ai`+seed. Phase 1 lighthouse set (Lead Triage, Account Brief, Renewal Digest, RFP Assembly) needs **zero new connectors**; only Google/Meta Ads (#6) are net-new providers. **§Correction 2026-06-27:** the proper home is a **workflow(-chain) pack loader (RFC 0013)** — peer to node/agent/connection packs — which this host does not yet implement; an initial parallel pinned `lib.*` catalog + route was reverted. Landed: 3 connection packs (Google/Meta Ads, NetSuite). **Next:** architect the workflow-pack loader, then ship the 20 workflows as a signed workflow pack. | ADR 0032, 0058, 0133, 0010, 0137; RFC 0013/0052/0095 | 🟡 In progress (ADR 0149 — connection packs landed; workflow-pack loader is the next step, 2026-06-27) | net-new (real-work corpus vs. MyndHyve, 2026-06-27) |
| 0150 | **AI chat permission mode (safe / bypass)** (**core-chat — NO toggle**, like ADR 0102/0117; **per-conversation** switch in the composer toolbar, **default `safe`**) — generalize the recurring "Run code?" HITL into a per-chat user-controlled mode: **safe** honors the capability-firewall's `require-approval` (the existing `interrupt.approval` card); **bypass** treats `require-approval`→`allow` (the user pre-authorizes via the toolbar), while `deny`/RBAC/budget/sandbox still bind. **Composes** the ADR 0135 firewall + ledger + interrupt primitive — NO new HITL system. Carried **per-exchange** (like `model`/`webSearch`, ADR 0101/0124) ⇒ replay-deterministic. Classifies code-exec (+ file-write, egress) `require-approval` so safe mode **restores the code-exec gate dropped on the builtin tool path (#957)**. | ADR 0135, 0114, 0146, 0101, 0124, 0067 · RFC 0005 (Accepted) | 🔵 Planned (ADR 0150 — generalizes the code-exec HITL) | net-new (permission-mode request, 2026-06-27) |
| 0151 | **AI conversation auto-titling** (toggle `chat-autotitle`, **ON**, bucket `user`) — replace the FE `firstMessage.slice(0,60)` with a cheap, parallel, **in-language** LLM title call **once on the FIRST exchange** (LibreChat `immediate` + `completion` method — no tool-calling, for free-tier reliability), written to the existing `chat_sessions.title` + emitted as a non-normative `openwop-app.conversation.titled` host event; host-extension / **non-replay**, reusing the ADR 0120 memory-extract fire-and-forget seam + the managed/BYOK dispatch. Title-once (never auto-retitle), fail-closed, **never clobbers a manual rename** (`titleSource`), degrades to the first-message placeholder on any failure — also repairs the `messages.length===0` substring regression. | ADR 0043, 0102, 0120, 0130, 0067 · RFC 0005 (Accepted) | 🔵 Planned (ADR 0151 — LLM session-naming) | net-new (LLM session-naming deep-dive, 2026-06-27) |
| 0155 | **Campaign Studio — Brand & Guardrails** (toggle `brand`, OFF, bucket `tenant`, category `Marketing`) — the **net-new marketing layer's foundation**: a `Brand` entity (voice profile · formality 1–5 · tone registers · positioning · approved/banned phrases · per-channel voice rules) + a **compliance scorer** (deterministic banned-phrase/formality 60 % + LLM 40 %, 0–100) + a brand-voice resolver that injects rules into generation prompts. **Composes, never forks:** brand governance maps to `accessControl` (RFC 0049); voice rules feed the existing AI-envelope surface. Packs `feature.brand.{nodes,agents}` (`brand.compliance.check`, `brand.voice.resolve` + a Brand Steward agent). First of the **0155–0160 Campaign Studio cluster** ([`docs/campaign-studio-prd.md`](docs/campaign-studio-prd.md)). Host-ext, **no new RFC**. | ADR 0001, 0006, 0011 | 🟢 Done (ADR 0155 `implemented`, Phases 1–4 — `Brand` entity + CRUD/IDOR routes · pure compliance scorer + voice resolver · `feature.brand.{nodes,agents}` (compliance-check blends deterministic 60 % + LLM 40 %, Brand Steward) + `ctx.features.brand` · `/brand` FE page; 25 backend tests + FE build green) | net-new (Campaign Studio port — CS-006 Brand Guardrails) |
| 0156 | **Campaign Studio — Personas & Campaign Brief** (toggle `campaign-brief`, OFF, bucket `tenant`, category `Marketing`) — a marketing **`Persona`** (buyer stage · objections · pain points — a *content-targeting* abstraction, **distinct from a CRM contact**, composes `crm` segments for real people) + the **campaign brief** model/wizard + the **brief context assembler** (composes `kb` retrieval + brand + persona into one grounded prompt with `[src_N]` citation passthrough) + the **messaging kernel** generator (`{headline,supportingStatement,proofPoints,CTAs,tone,channelTones,sourceDocIds}`) + the asset-decision/setup gates (brand/persona/kb/media) and brief-creation gate. Packs `feature.campaign-brief.nodes` (`brief.validate`, `brief.kernel.generate`, the gates). Host-ext, **no new RFC**. | ADR 0155, 0011, 0008, 0007 | 🟢 Done (ADR 0156 `implemented`, Phases 1–4 — `Persona` + `CampaignBrief` entities/CRUD/validate · pure brief context assembler · `feature.campaign-brief.{nodes,agents}` (grounded `generate-kernel` composing brand voice + `kb.rag` + `ctx.callAI`, Brief Strategist) + `ctx.features['campaign-brief']` · `/campaign-brief` FE page; 16 backend tests + FE build green) | net-new (Campaign Studio port — CS-001/003/004 KB+Builder+Kernel) |
| 0157 | **Campaign Studio — Channel Generation** (toggle `campaign-channels`, OFF, bucket `tenant`, category `Marketing`) — the 5 grounded **channel generators** (landing page → page-builder · ad variants · email sequence → **emits drafts INTO `email` (ADR 0019), no parallel send** · creative briefs + AI **media-selection/mood-board** matcher over `media` *(correction 2026-07-12: the mood-board/selection matcher never shipped — audit `CSG-MED-2`/`CSG-CB-2`; it lands for real via ADR 0352/0353)* · social posts), each `generate → content.quality.check → brand.compliance.check → approval` with **per-item refine** (`itemsFrom`); the 5 **channel child workflow chain packs**, independently runnable AND dispatchable. Packs `feature.campaign-channels.{nodes,workflows}`. Host-ext, **no new RFC**. | ADR 0156, 0007, 0009, 0019, 0012 | 🟢 Done (ADR 0157 `implemented`, Phases 1–2 — one parameterized `generate` node (5 channel shapes, kernel+voice+`kb.rag` grounded, bundles quality+compliance) + `content-quality-check` + Channel Generator agent · 5 `campaign-studio.channel.*` child workflows via `builtinWorkflows` (per-item refine) + `campaign-channel.*` artifact-type pack; 10 tests + boot-registration green) | net-new (Campaign Studio port — CS-004/005 Content+Creative-Brief) |
| 0158 | **Campaign Studio — Composable Orchestration** (toggle `campaign-orchestration`, OFF, bucket `tenant`, category `Marketing`) — the **parent workflow chain pack** (`campaign-studio.campaign-orchestration`): asset-decision gates → kernel + approval → **parallel 5-channel fan-out** → merge → production-plan (skippable) → consistency-check (vs kernel, ≥80) → finalize → `MarketingCampaign`. The **Campaign Strategist** agent pack drives it through the ONE chat (deep-link/`EmbeddedChatPanel`, ADR 0058/0073 — no new panel). Channel skip = orchestrator chooses which `nextWorkerIds` to dispatch from `enabledChannels`. Artifact-type pack for kernel/drafts/plan/report. **Ships sequential-fallback NOW; flips to parallel via one config line once the host advertises `fanOutSupported`.** Packs `feature.campaign-orchestration.{nodes,agents,workflows}`. | ADR 0157, RFC 0013 · **RFC 0118 (Draft — parallel fan-out; sequential fallback until Accepted+wired)** | 🟢 Done — **sequential ships; parallel RFC-gated (P1.5)** (ADR 0158 `implemented`, Phases 1–3 — `MarketingCampaign` entity/finalize-upsert · `campaign-studio.campaign-orchestration` builtinWorkflow (validate→kernel→approve→5× sequential `core.subWorkflow`→consistency→finalize, briefId-keyed) · Campaign Strategist agent · `marketing-campaign`/`consistency-report` artifact types · `/campaigns` FE page; 26 tests + FE build green. Host validates `fanOutPolicy='parallel'` as unsupported → confirms the RFC 0118 gap) | net-new (Campaign Studio port — CS-008 composable workflow) |
| 0159 | **Campaign Studio — Live Connectors & Performance** (toggle `campaign-connectors`, OFF, bucket `tenant`, category `Marketing`) — Google/Meta/LinkedIn Ads **RFC 0095 connection packs** + a daily-**sync node** (15-min cooldown, dedup `platform\|campaign\|adSet\|date`, unified metrics spend/impr/clicks/conv/revenue → ctr/cpc/cvr/cpa/roas) + **CSV import** (column-mapping wizard, 9 platform templates, validation, computed fields) + a campaign **performance store** + KPI projection. Composes Connections (0024/0033/0037) + Analytics (0018); **day-1 honesty matrix** (advertise `supported:false` until brokered). Packs `vendor.*.connections.{google,meta,linkedin}-ads` + `feature.campaign-connectors.nodes` (`ads.sync`, `ads.import.csv`). Host-ext, **rides RFC 0095 — no new RFC**. | ADR 0024, 0033, 0037, 0018, 0158 | 🟢 Done (ADR 0159 `implemented`, Phases 1–3 — performance store (dedup natural-key) + pure CSV import (parse/map/validate/compute) + KPI projection · Google/Meta/LinkedIn Ads RFC 0095 connection packs + `import-csv`/`sync` (honest-off) nodes · `/campaign-performance` FE; 6 tests + connection-packs 8/8 + FE build green) | net-new (Campaign Studio port — CS-007/009 Intelligence-data+Live-connectors) |
| 0160 | **Campaign Studio — Campaign Intelligence** (toggle `campaign-intel`, OFF, bucket `tenant`, category `Marketing`) — KPI dashboard projection + **budget recommendation engine** (heuristic ROAS-marginal + AI scenarios) + **forecasting** (creative fatigue / scaling / outcome) + **NL queries** via the Strategist agent (`budget.optimize`/`performance.forecast` tools — not a bespoke analytics chatbox) + alert/digest rules over **Notifications (ADR 0010)**. Composes performance store (0159) + Analytics (0018). Packs `feature.campaign-intel.nodes`. Host-ext, **no new RFC**. | ADR 0158, 0159, 0018, 0010 | 🟢 Done (ADR 0160 `implemented`, Phases 1–2 — pure budget optimizer (marginal-ROAS reallocation) + forecaster (creative-fatigue + outcome projection) · `feature.campaign-intel.nodes` (`budget-optimize` w/ optional AI narrative, `forecast`) + Campaign Intelligence Analyst agent (NL queries) · `/campaign-intelligence` FE; 7 tests + FE build green. Scheduled alert/digest = follow-on) | net-new (Campaign Studio port — CS-007/010 Budget+Predictive) |
| 0170 | **Brand — app identity + marketing brands** (toggle `brand` **graduates to always-on/core**; was OFF / bucket `tenant` / `Marketing`) — extends ADR 0155's `Brand` with a visual-**identity** facet so ONE feature owns both the **white-label app identity** (a reserved `brand:host-app` brand **in the existing `host-site` org** drives logo/colors/fonts/favicon/title/theme at **runtime**, super-admin-edited via an Admin **Appearance** panel, served pre-auth on `/public-brand`, applied by injecting `:root` CSS vars — no rebuild) **and** tenant **marketing brands** (unchanged) — the CMS-owns-homepage pattern (ADR 0027). Build-time `VITE_BRAND_*` becomes the boot **seed**; clay-ramp made accent-derived; FOUC solved by serve-time `index.html` inlining. Host-ext, **no new RFC**. | ADR 0155, 0027, 0007, 0006, 0015, 0052 | 🟢 Done (ADR 0170 `implemented` Phases 1–7 + **deployed** 2026-06-29, #1016; Phase 8 asset-upload deferred) | net-new (white-label brand at runtime, 2026-06-29) |
| 0171 | **Customizable token-based theming** (extends ADR 0170; same `brand` feature) — replaces the single-accent + 3-preset identity with a **2-tier OKLCH-generative** system: store a small input set (accent/neutral seeds + typography + radius/density + contrast level) in `Brand.identity` and **generate the full light+dark token set deterministically** (hybrid: perceptual OKLCH ramp for brand fidelity + a contrast-solve on on-colors for guaranteed WCAG-AA; ports MyndHyve's `deriveDarkMode` AA-bump). Presets become named seed-sets; full per-token override + JSON import/export as the advanced tier. Reuses ADR 0170's `:root` `setProperty` injection. Two-tier editor (no-code + advanced) with live light/dark preview + inline contrast warnings. Functional/category colors stay semantic (DESIGN.md §3). Host-ext, **no new RFC**. | ADR 0170, 0007, DESIGN.md | 🟢 Done (ADR 0171 `implemented` Phases A–E, 2026-06-30 — generator + token tiers + input model + two-tier editor + contrast validation; FE build green, 22 theme tests) | net-new (customizable theming, 2026-06-30) |
| 0196 | **Enterprise posture — showcase & developer-tools gating** — the two-gate seam over the demo-DNA leak inventory (UX-ASSESSMENT 2026-07-02): `demoMode` hides showcase CONTENT (bundled prompts, Try-it-free, public demo chips, About-this-app, Load-example escape hatches, sign-in/banner copy forks); a new `developer-tools` toggle (OFF; demo-aware default ON on the showcase) governs the ENGINEERING surfaces (network inspector, envelope inspector, manual-test runner). Plus the enterprise identity posture: Privacy page demo/enterprise fork, admin-nav role filter over `/access/effective` (ADM-8), sign-in-first guidance. Host-ext, **no RFC** (`demoMode` is host-specific; discovery advert dropped — OQ-2 correction). | ADR 0001, 0170, 0188, 0006 | 🟢 Done (ADR 0196 `implemented` Phases 1–4, 2026-07-02 — see the ADR's phase→commit table; FE build + 841 FE tests + backend suite green) | net-new (enterprise-posture audit, 2026-07-02) |
| 0197 | **Schema-driven run-input forms** (toggle `run-input-forms`, OFF, bucket `tenant`) — when a workflow declares `inputSchema`, the run-launch surface renders a typed form (`ui/Field` controls, client Ajv validation, Edit-as-JSON escape hatch) instead of the raw `Inputs (JSON)` textarea; schema-less workflows keep the textarea; Phase 3 adds best-effort server-side Ajv 400s. Closes UX BLD-2 (the biggest 'dev playground' tell). Host-ext, **no RFC** (`inputSchema` already in the definition type; host courtesy validation only). | ADR 0196 (sequencing), runs surface | 🟢 Done (ADR 0197 `implemented` Phases 1–4, 2026-07-02 — renderer + launch wiring + toggle-gated server Ajv + GA flip; 16 tests, FE+BE gates green) | net-new (enterprise-posture audit, 2026-07-02) |
| 0199 | **Realtime-voice context awareness** — finishes ADR 0141 RT-2's persona half: session instructions composed from the SAME chat-context owner as a typed turn (`host/chatContext.ts` extraction) + spoken addendum + visibility-gated transcript digest; agent memory + work-snapshot preamble; the unscoped-mic agent picker. Host-ext, **no RFC** (provider egress, not the wire). | ADR 0141, 0138, 0148, RFC 0086 | 🟢 Done (ADR 0199 `implemented` Phases 1–3, 2026-07-03 — 27 voice + 133 conversation tests; FE 868 green) | net-new (voice context gap, 2026-07-03) |
| 0203 | **CMS editor surfacing** (extends the always-on `cms`/`media`) — surface what the backend already had: version-history UI + field-level diff + **snapshot-on-submit** (distinct-content dedupe), Outline/**Public** preview fidelity toggle, `Page.tags` + `?q=&tag=&status=` list filters, a **media usage-reference graph** (media-owned `media:usage`, save-time reconcile, "used by" + IDOR read) with the reusable `MediaPickerDialog`, and the localizer chat deep-link. **Bug fix:** `cleanString`'s secret-shape scrub silently destroyed every saved 40+-char CMS media serve token — new `cleanOpaqueToken` (charset-validated, unscrubbed) for reference fields. Host-ext, **no RFC**. | ADR 0009, 0007, 0064, 0058/0073 | 🟢 Done (ADR 0206 `implemented`, 2026-07-03 — gap-analysis Phase B; route tests + FE gates green) | net-new (CMS gap analysis Phase B, `docs/research/cms-gap-analysis.md`) |
| 0204 | **CMS orchestration composition** (extends the always-on `cms`) — `host.cms.page.*` lifecycle events through the ONE webhook pipeline (`deliverHostExtEvent` — explicit-tenant, run-less), **scheduled publishing** (admin one-shot + `publishSweep.ts` on the retention-daemon pattern; 409/fail-closed vs the approval gate), **preview links** via the Sharing token lifecycle (zero new token surface), **shared sections** (inherit-by-reference + impact-before-change + delivery-chokepoint resolution), `cms.*` audit rows (tenant-stamped, ADR 0028 store), and **governed node verbs** (`get-draft-page`/`update-section-draft`/`submit-page` — NO publish verb; packs → nodes 1.4.0/agents 1.1.1 + the `content-editor` persona) with the `vendor.openwop-app.workflows.cms` chain pack (`cms.localize-and-submit`, RFC 0013). `publish-on-event` deferred (needs an internal trigger source — an ADR 0034 extension). Host-ext, **no RFC** (vendor-pattern event types; enum untouched). | ADR 0206, 0013, 0028, 0034, 0152, 0066; RFC 0013/0103 | 🟢 Done (ADR 0204 `implemented`, 2026-07-03 — gap-analysis Phase C; 7 phase-C + 3 chain-pack tests; BE 96-test CMS sweep + FE gates green) | net-new (CMS gap analysis Phase C) |
| 0205 | **CMS locale governance** (rides `cms-localization`) — **translator locale grants** (`cms:localegrant`, an ADR 0132-style NARROWING filter over a member's CMS write: granted-locale overlays only; base data/chrome/structure/transitions/foreign locales 403 fail-closed via a server-side diff; admin-managed `/locale-grants`) + **per-locale publish state** (`Page.localePublishState`, absent-key=published compat; a `'draft'` locale is withheld from delivery and falls through the already-normative RFC 0103 chain — NO wire change; per-tab publish/withhold UI). Also records the Phase-D scope rulings: releases/personalization/FTS/renditions/hreflang DEFERRED, structured collections an explicit NON-GOAL, internal-event trigger source a Phase-D candidate ADR. Host-ext, **no RFC**. | ADR 0064, 0006, 0132, 0204 | 🟢 Done (ADR 0205 `implemented`, 2026-07-03 — gap-analysis Phase D1/D2; cms-locale-governance route tests; FE+BE gates green) | net-new (CMS gap analysis Phase D) |
| 0351 | **Campaign Studio parity — KB retrieval fidelity + strict grounding** (extends `kb`) — provider embeddings via the aiProviders seam (local-hash stays the labeled fallback) · `groundingPolicy: off/best-effort/strict` w/ server-side fail-closed refusal + `coverage` confidence · source revisions + KB-change→`kernelStale` staleness events · contextual chunk enrichment · URL ingest via `webResearchSurface` · external reranker honored. Closes `CSG-KB-1..8`. Host-ext, **no new RFC**. | ADR 0011, 0107, 0113, 0156 | 🟢 Done (ADR 0351 implemented 2026-07-12, #1714) | gap register ([CAMPAIGN-STUDIO-GAP-FINDINGS](docs/CAMPAIGN-STUDIO-GAP-FINDINGS.md)) |
| 0352 | **Campaign Studio parity — Media intelligence** (extends `media`) — typed marketing-metadata facet · `media.autotag` vision envelope (honest-off, suggest-confirm) · **deterministic weighted `media.select`** (40/25/20/10/5 + fallback chain → "needs new asset") · SHA-256 dedup + bulk upload + filename parse · crop **geometries** (16:9/1:1/9:16, no native image dep) · `campaign`/`creative-brief` usage-refs. Closes `CSG-MED-1..6`; makes the ADR 0157 "mood-board" claim real. Host-ext, **no new RFC**. | ADR 0007, 0156, 0353 | 🟢 Done (ADR 0352 implemented 2026-07-12, #1715) | gap register |
| 0353 | **Creative Briefs** (NEW feature `creative-briefs`, OFF, bucket `tenant`, category `Marketing`) — the managed visual-brief entity (scene/composition/camera/lighting/palette/platform-spec · 2–3 direction variants · draft→review→approved · versions w/ field diffs · comments) + mood board via `media.select` + `creative_brief` sharing resolver (approved-only, external designers) + PDF via the ADR 0057 renderer; the `creative_briefs` channel creates entities; ports + retires the unwired `vendor.myndhyve.ads-studio-core` pilot pack. Closes `CSG-CB-1..4`. Packs `feature.creative-briefs.{nodes,agents}`. Host-ext, **no new RFC**. | ADR 0352, 0013, 0057, 0157, 0155 | 🟢 Done (ADR 0353 implemented 2026-07-12, #1716) | gap register |
| 0354 | **Campaign Studio parity — Brand enforcement** (extends `brand`, always-on core) — `blockPublish: off/critical/threshold` enforced at the **adsAdapter gate + draft-handoff legs** via `requires_approval` (fail-closed on scorer error) · parent-brand **additive-ban cascade** (`resolveEffectiveBrandRules`) · persona voice dimension · append-only rule audit. Closes `CSG-BR-1..4`. Host-ext, **no new RFC**. | ADR 0155, 0170, 0167, 0162, 0166 | 🟢 Done (ADR 0354 implemented 2026-07-12, #1717) | gap register |
| 0355 | **Campaign Studio parity — Generation QA enforcement** (extends `campaign-channels`) — `PLATFORM_LIMITS` as data → response-schema `maxLength` + deterministic post-validate/regen · QA v2 (claim-level KB verify, embedding-cosine dedup, readability banding) · named iteration ops as gate payloads + **chat agent verbs** · per-persona fan-out via **RFC 0126 per-item dispatch** · labeled A/B pairs w/ hypothesis. Closes `CSG-GEN-1..6` (volume quota deliberately not ported). Host-ext, **no new RFC** (rides Accepted RFC 0126). | ADR 0157, 0351, 0354; RFC 0126 | 🟢 Done (ADR 0355 implemented 2026-07-12, #1718) | gap register |
| 0356 | **Campaign Studio parity — Workspace, setup gates, production-in-the-loop** (extends `campaign-brief` + `campaign-orchestration`; wires `production`) — `brief.extract` KB-seeding (propose-confirm) · `/campaigns/:id` aggregating **projection** (no second store) · `campaign.setup.gate` node (use-existing/create-new, auto-resolve — approvalService, no engine primitive) · semantic consistency (60/40 blend) · **`production.plan-generate` slotted post-merge** (the ADR 0172-designed slot; closes PRD OQ-6) · `growthInterests` + vendor-pricing redaction · wizard stepper. Closes `CSG-BLD-1..4`, `CSG-ORC-1`, `CSG-PRD-1..3`. Host-ext, **no new RFC**. | ADR 0156, 0158, 0172, 0351; RFC 0013 | 🟢 Done (ADR 0356 implemented 2026-07-12, #1719) | gap register |
| 0357 | **Campaign Studio parity — Goal budgeting, anomaly, apply-gate, resilience** (extends `campaign-intel` + `campaign-connectors` + `connections`) — deterministic `planBudget` ("$X → N conversions": feasibility/allocation/pacing/scenarios; LLM narrates, never computes) exposed as route + node + **Analyst chat tool** · rolling-stats anomaly detection → notifications · recommendation **apply → `ctx.ads.updateBudget` through the existing spend gate** · funnel/top-bottom/comparison/insights dashboard + A/B splits · 9 CSV presets · broker **circuit breaker** + TikTok/LinkedIn readers (honest-off→verified). Closes `CSG-INT-1..5`, `CSG-CON-1..2`. Host-ext, **no new RFC**. | ADR 0160, 0159, 0167, 0220, 0355 | 🟢 Done (ADR 0357 implemented 2026-07-12, #1720) | gap register |
| 0359 | **Canvas collaboration — chassis-core standardization + all-types rollout** (extends `realtime-collab`; **no new toggle**) — implements ADR 0335 Phases 3–4 and corrects Phase 2's wiring ownership (collab provisioning hoisted from `document-editor` into the canvas chassis): backend **collab-capable type registry** replaces the `canvas.document` pins (`document-collab` → `canvas-collab` path; pack types excluded v1, fail-closed) · chassis-owned resolve-once/seed/CAS-save-suppression via `EditorSurfaceProps.collab` · ONE generic **state-diff Yjs binding** for element/tree types (`Y.UndoManager` per-user undo; CRDT-layer element identity + selection remap — no synthetic ids in positional docs) · chassis presence cluster + throttled a11y announcements · **durable-authority parity** (`host.canvas` versions derived from CRDT snapshots + server-origin apply-into-room for external/AI writes) · rollout slides → app-builder → drawings → cad → campaign. Enable-gates inherited from ADR 0335 (browser/e2e two-client pass + pg connection budget). Host-ext, **no new RFC**. | ADR 0335, 0310, 0334, 0344, 0319 | 🟢 Done (ADR 0359 implemented 2026-07-12, PRs #1741–#1763 + e2e gate; toggle OFF — enable = product decision) | net-new (canvas-collab standardization plan, 2026-07-12) |

> **Per-twin product enhancements** (each twin's "Future Enhancements" in
> `~/Downloads/new_agents.md` — board-packet assembly, predictive renewal scoring,
> autonomous low-risk IT remediation, etc.) and the **platform future-state**
> (ABAC, per-tool ephemeral tokens, a simulation/eval harness, ALM ring
> deployments) are product-roadmap depth, not day-1 blockers. Group them under a
> later ADR cluster when prioritized; they compose the same seams (no parallel
> systems).

## Build sequence

```
0002 Users ─ 0003 Canonical identity ─┬─ 0004 Orgs ─ 0006 RBAC ─┬─ 0007 Media ─┬─ 0009 CMS + Page Builder
                                       │                         │              └─ 0011 Knowledge Base / RAG
                                       └─ 0005 Profiles          ├─ 0008 CRM
                                                                 └─ 0010 Notifications (migrate existing)

(RBAC + Orgs gate every product surface; Media feeds both CMS and the KB.)
```

| Tier | ADRs | Can build in parallel once deps land |
|------|------|--------------------------------------|
| 1 — Identity foundation | 0002, 0003 | 0003 (canonical identity) lands with/after 0002 |
| 2 — Identity build-out  | 0004, 0005 | 0004 ∥ 0005 (both only need 0002) |
| 3 — Authorization       | 0006 | needs 0003 (canonical subject) + 0004 |
| 4 — Shared services     | 0007 | needs 0004 + 0006 |
| 5 — Product surfaces    | 0008, 0009 | 0008 (CRM) ∥ 0009 (CMS); 0009 also needs 0007 |
| 6 — Post-core extensions | 0010, 0011, 0012, 0013 | 0010 (Notifications, migrate existing) ∥ 0011 (KB/RAG); 0011 needs 0007 (Media); 0012 (Publishing & SEO) needs 0009 (CMS) + 0007 (Media OG images); 0013 (Sharing) needs 0009 (CMS) + 0011 (KB) — the resources it links to |
| 7 — Growth & platform depth | 0017, 0018, 0019, 0020, 0021, 0022 | 0017 (Forms) ∥ 0018 (Analytics) — need only shipped surfaces; 0019 (Email) needs 0008 (CRM); 0020 (Consent) is authored alongside but **gates** 0018 + 0019; 0021 (Comments) ∥ 0022 (Marketplace) — independent depth tracks, each composing already-shipped infra. Detail in `docs/adr/0017`–`0022`. |

### Why this order (from MyndHyve's dependency graph)

MyndHyve's FEATURES.md § "Feature Dependencies" resolves into Foundation →
Platform Services → Product Surfaces. The same layering drives this port:

- **Identity before everything.** In MyndHyve, *Auth & Identity* (~15 dependents)
  and *Workspaces* underpin RBAC, billing, admin, and every product surface.
  openwop-app today only resolves a principal from the authenticated subject +
  `tenantId` (superadmin via `OPENWOP_SUPERADMIN_TENANTS`); there is no real user /
  org / profile management. So 0002–0005 are genuinely foundational here, not
  cosmetic.
- **Canonical identity before authorization.** ADR-0003 makes `User.userId` the
  one subject; RBAC (0006) binds roles to that subject, so it must land first
  (otherwise roles fragment per auth method — see the ADR-0003 `/architect`
  findings) → 0006 depends on 0003.
- **RBAC needs the canonical subject + Orgs.** MyndHyve permissions are
  org/workspace-scoped (owner/admin/editor/viewer); RBAC can't resolve a role
  without a stable subject and a tenant to scope it to → 0006 depends on 0003 + 0004.
- **CRM needs Orgs + RBAC.** MyndHyve CRM keys off persistence + role/audit; in
  this app CRM data is already `bucketUnit: 'tenant'`-scoped, so it must sit on top
  of formal Orgs + RBAC → 0008 depends on 0004 + 0006.
- **CMS needs Media (+ Orgs + RBAC).** MyndHyve § "Feature Dependencies": *CMS
  requires Page Builder, Media, Publishing, Collaboration, Enterprise(RBAC)*; *CMS
  ⇄ Page Builder* is an intended co-dependent pair that ships together. We bundle
  Page Builder into the CMS ADR and pull Media out as its own prerequisite (0007),
  because Media is independently useful and is the one hard upstream dep → 0009
  depends on 0004 + 0006 + 0007.

---

## Features

### ADR-0002 — Users & Authentication
**Toggle:** `users` · **Depends on:** none · **Pack:** `packs.openwop.dev/feature.users`
**Status:** 🟢 Done (Phases 1–5 shipped) · **MyndHyve §:** Authentication & Identity

The identity foundation. Today the app derives a principal from the authenticated
subject + `tenantId` with no first-class user records; this introduces durable,
tenant-scoped user accounts and the account lifecycle everything else authorizes
against.

**Scope (port from MyndHyve "Authentication & Identity")**
- [ ] User accounts — durable user records, account lifecycle (create/disable/enable)
- [ ] Email/password auth + password reset + email verification
- [ ] Session management — auth-state persistence, re-auth for sensitive ops
- [ ] (Defer) Google OAuth, break-glass/TOTP MFA → note as follow-on, not v1

**Notes / decisions for the ADR**
- Reconcile with the existing superadmin gate (`OPENWOP_SUPERADMIN_TENANTS`) — does
  a `users` row supersede or complement env-listed admins?
- Replay/fork safety: a run references its creating principal — confirm that survives
  `:fork` (mirror the `run.metadata` decision from ADR 0001).

---

### ADR-0003 — Canonical user identity & session binding
**Toggle:** — (core auth, not a feature pack) · **Depends on:** ADR-0002 · **Pack:** — (core)
**Status:** 🟢 Done (Phases 1–3 shipped; Phase 4 with ADR-0006) · **Refines:** ADR-0002

The foundational refinement that closes ADR-0002's identity seam: `User.userId` is
the ONE canonical subject. The session binds to it on login; the principal stamped
on runs is a stable, opaque `user:<userId>` (RFC 0048 — non-PII, fork-stable owner).
This unblocks RBAC (0006) — roles bind to the canonical subject. See
`docs/adr/0003-canonical-user-identity-session-binding.md`.

---

### ADR-0004 — Organizations (reconciled → org invitations)
**Toggle:** `orgs` · **Depends on:** ADR-0002, ADR-0003 · **Status:** 🟢 Done (reconciled)

> **Reconciled.** A route-test harness found the app already had a full
> Organizations / members / **roles** surface (`accessControl`, RFC 0049),
> always-on at `/host/openwop-app/orgs`. The initial org-as-tenant feature collided
> with and duplicated it. Per the `/architect` options review (option B),
> **accessControl is the single owner of orgs/members/roles**, and the `orgs`
> feature was reduced to the one additive thing it lacked: **email-token
> invitations** that delegate to accessControl (`createMember` with the invited
> RFC-0049 role, bound to `User.userId`). The org-as-tenant model, membership
> tier, active-org switch, and personal-org were removed. See
> `docs/adr/0004-organizations.md` § Correction.

**Shipped**
- [x] Email-token invitations (create / list / revoke / accept), 7-day expiry,
      single-use, email-ownership-gated, replacing stale tokens.
- [x] Delegation to `accessControl` (orgs/members) + RFC-0049 scope authz.
- [x] Route-test harness proving the end-to-end onboarding flow over HTTP.

**Owned by accessControl (not this feature)**
- Org CRUD, members, teams, groups, roles → `accessControlService` (RFC 0049).

**Deferred to ADR-0006 (RBAC) / ADR-0003 Phase 4**
- Multi-principal-tenant "workspace switch"; wiring RFC-0049 scopes onto the
  protocol runs/artifacts surface; explicit owner-member seeding.

**Notes / decisions for the ADR**
- Map MyndHyve's "personal workspace per user" concept — does every user get a
  default personal org?

---

### ADR-0005 — User Profiles
**Toggle:** `profiles` · **Depends on:** ADR-0002 · **Pack:** `packs.openwop.dev/feature.profiles`
**Status:** 🟢 Done (Phases 1–5 shipped) · **MyndHyve §:** Production Intelligence (Team Profiles)

Self-service per-user profile data. Parallelizable with Orgs — only needs Users.

**Scope (port from MyndHyve "Team Profiles" / "My Profile")**
- [x] Profile CRUD — display name, avatar, contact, bio
- [x] Self-service rule — a user edits their own profile; admins get read views
- [x] Profile completeness scoring (weighted by field importance)
- [x] Avatar + portfolio via Media-asset tokens (Phase 2); skills + peer endorsements (Phase 3)

**Notes / decisions for the ADR**
- MyndHyve enforces self-service via Firestore rules; here it's a backend-authority
  check in `routes.ts` (`resolveOne` + owner check). Confirm the owner predicate.

---

### ADR-0006 — Roles & Permissions (RBAC) — extends `accessControl`
**Owner:** `accessControlService` (RFC 0049 roles→scopes) · **Depends on:** ADR-0003, ADR-0004
**Status:** 🟢 Done (Phases 1–3 implemented) · See `docs/adr/0006-rbac.md`

> **Not a new feature.** A boundaries audit found `accessControl` already owns
> orgs / members / **roles** (RFC 0049 scopes, fail-closed). ADR-0006 **completes**
> it: subject = `User.userId`; authority membership-derived; advertise
> `capabilities.authorization` only when it's honestly enforced on the wire.

**Phase 1 (done)** — explicit, `userId`-bound owner member seeded at org creation
(removes the `tenant==principal` implicit-owner gap accessControl flagged;
composes with ADR-0004's userId-bound invited members). Additive + back-compat.

**Phase 2 (done)** — authority is the caller's own subject scoped to the org
(membership-derived); the implicit tenant-owner is gone (an authenticated
non-member gets zero scopes); two users in one tenant get distinct authority.
Create-org bootstraps on `requireAuthenticated`.

**Phase 3 (done, wire)** — enforces RFC-0049 scopes on the protocol
runs/artifacts surface + the `authorization/decide` seam, advertising
`capabilities.authorization` ONLY when conformance passes (no false oracle).
Gated on the deploy-time flag `OPENWOP_AUTHORIZATION_ENFORCEMENT` (default **off**);
turn it on where every caller is provisioned as an `accessControl` member. ADR
0015 added the wildcard-bearer escape hatch that makes enabling it safe alongside
operator-key / conformance callers — so flipping the demo on is a config decision,
not further implementation (see TODO § "enforcement posture").

---

### ADR-0007 — Media Library
**Toggle:** `media` · **Depends on:** ADR-0004, ADR-0006 · **Pack:** `packs.openwop.dev/feature.media`
**Status:** 🟢 Done (Phases 1–3 shipped) · **MyndHyve §:** Page Builder (Media) + Feature Architecture

Org-scoped asset store. Pulled out of CMS because it's the one hard upstream
dependency CMS/Page Builder need, and is reusable on its own.

**Scope (port from MyndHyve "Media Library")**
- [x] Asset upload / organize / search, org-scoped collections (+ per-org capacity caps, IDOR-guarded)
- [x] Usage tracking; storage adapter (demo-grade in-memory/blob `ctx.storage.blob`;
      real-backend swap is a one-file change)
- [ ] (Defer) image optimization (srcset/WebP/AVIF), Knowledge-Base indexing co-dep

**Notes / decisions for the ADR**
- MyndHyve has a *Media ⇄ Knowledge Base* co-dependency. Cut that here: Media ships
  standalone; KB is out of scope for this roadmap.

---

### ADR-0008 — CRM (full port) ⚪ extends existing feature
**Toggle:** `crm` (existing) · **Depends on:** ADR-0004, ADR-0006 · **Pack:** `packs.openwop.dev/feature.crm`
**Status:** ⚪ Exists (basic) → extend · **MyndHyve §:** CRM System

CRM already ships as a *basic* feature (contacts + contact triage, `basic`/`enriched`
variants, `feature.crm.nodes`). This ADR grows it toward the full MyndHyve CRM
surface, now sitting on formal Orgs + RBAC instead of bare tenant scoping.

**Scope (port from MyndHyve "CRM System", incrementally)**
- [ ] Entities beyond Contacts — Companies, Deals, Tasks, Activities (phase the rest)
- [ ] Pipeline management — custom stages, probability
- [ ] Custom fields per entity
- [ ] CSV/JSON import — column mapping, validation, dedup
- [ ] RBAC gating on every CRM route (consumes ADR-0006)
- [ ] (Defer) lead scoring, sequences, e-commerce-coupled entities, email event-bridge
- [ ] Preserve the existing replay-safe variant stamp (`run.metadata.featureVariant`)

**Notes / decisions for the ADR**
- MyndHyve "CRM hard-depends on E-Commerce types" — a *surprising/risky* edge. Do
  **not** inherit it: keep CRM entities self-contained so CRM ships without commerce.
- Keep `bucketUnit: 'tenant'` (CRM is a shared B2B surface).

---

### ADR-0009 — CMS + Page Builder
**Toggle:** `cms` · **Depends on:** ADR-0004, ADR-0006, ADR-0007 · **Pack:** `packs.openwop.dev/feature.cms`
**Status:** 🟢 Done (Phases 1–4 shipped) · **MyndHyve §:** CMS System + Page Builder

The content surface. MyndHyve treats CMS and Page Builder as an intended
co-dependent pair that ships together, so they're one ADR here. Needs Media for
assets and RBAC for editorial access.

**Scope (port from MyndHyve "CMS System" + "Page Builder", phased)**
- [x] Page model + section-based editor (5 core section types: hero, richText, image, cta, columns)
- [x] Page Builder — section CRUD, schema-driven forms, preview
- [x] Media integration (consumes ADR-0007)
- [x] Content versioning + editorial workflow (draft → in_review → published; version snapshots)
- [x] RBAC-gated CMS access (consumes ADR-0006)
- [x] Routing — slug generation, redirects
- [ ] (Defer) localization, personalization/A-B, search providers, comment moderation → follow-on ADRs
      (publishing/SEO shipped separately as ADR-0012)

**Notes / decisions for the ADR**
- MyndHyve's CMS workflow gate is unconditional (publish blocked unless stage is
  approved/published). Decide whether to port that always-on gate or make it a
  toggle variant from day one.
- Editorial approval is a natural fit for the existing OpenWOP interrupt mechanism
  (`approval` kind) rather than a bespoke gate.

---

### ADR-0010 — Notifications (migrate existing → feature architecture + upgrade)
**Toggle:** `notifications` · **Depends on:** ADR-0002, ADR-0004, ADR-0006 · **Pack:** `packs.openwop.dev/feature.notifications`
**Status:** 🟢 Done (Phases 1–3, PR #74) · **MyndHyve §:** Notifications · ⚪ **Exists (core-wired) → migrated**

Unlike every prior ADR, this is a **migration**, not a greenfield build. The app
already ships a comprehensive notifications subsystem — it just isn't in the
feature-package architecture (ADR 0001). The job is to lift it into `features/`
and upgrade the gaps, **without regressing the working surface**.

**What exists today (preserve):**
- In-app **inbox + bell + unread badge**, a notification **panel/drawer**, an
  inbox page, an approvals inbox, an SSE **live feed**, desktop (Web Notifications)
  toasts.
- **Web-Push (RFC 8030 / VAPID)** — real, env-gated (`OPENWOP_VAPID_*`); per-tenant
  multi-device `push_subscriptions`; 404/410 pruning.
- An **email/SMS webhook** delivery stub (`/host/openwop-app/messaging/notify`).
- **Run-lifecycle emit hooks** — interrupts (approval/clarification), run failure,
  run completion emit notifications via a backend seam (`setNotificationBackend`).
- Storage: `notifications` + `push_subscriptions` tables (sqlite + postgres),
  **tenant-scoped**; routes under `/host/openwop-app/notifications[/push]/*`.
- It is **core-bootstrapped** (`src/bootstrap/notifications.ts`, `src/notifications/`,
  core route modules in `registerAllRoutes`) and **always-on** — NOT a `BackendFeature`.

**Scope (migrate, then upgrade)**
- [ ] **Migrate** to `features/notifications/`: a `BackendFeature` manifest, its
      route registration moved off the core list into the feature, appended to
      `BACKEND_FEATURES` + `FRONTEND_FEATURES`. A `notifications` toggle, **default
      ON** (existing surface — ADR 0001 §6 "seed pre-existing surfaces as on"; do
      not regress current users).
- [ ] **Keep the emit seam.** Core run-lifecycle stays the trigger; the feature
      registers as the notification backend (`setNotificationBackend`) so core stays
      decoupled — the feature owns surface/storage/UI, not the run-event triggers.
- [ ] **Upgrade — durable preferences.** Per-(tenant, user) notification
      preferences (mute-by-type, quiet hours) are **localStorage-only** today;
      promote to a durable, server-backed store with a real preferences API/UI.
- [ ] (Defer) real email/SMS providers (keep the webhook stub), digests/batching,
      org-scoped routing (notifications stay tenant/user-scoped for v1).

**Notes / decisions for the ADR**
- **Migration constraint (the load-bearing one):** the existing tables, routes,
  and frontend must keep working — the feature WRAPS them; this is not a rewrite.
  Confirm the toggle defaults ON so existing deployments don't lose the bell.
- The Web-Push availability stays advertised via the existing
  `/notifications/push/config` (honest: enabled only when VAPID is set).
- Decide the toggle bucket: `tenant` (a shared surface, like the other features).

---

### ADR-0011 — Knowledge Base / RAG
**Toggle:** `kb` · **Depends on:** ADR-0004, ADR-0006, ADR-0007 · **Pack:** `packs.openwop.dev/feature.kb`
**Status:** 🟢 Done (Phases 1–3) · **MyndHyve §:** Knowledge Base (RAG)

The Media⇄Knowledge-Base pairing MyndHyve has — **cut from ADR-0007 on purpose**
(Media shipped standalone), now sequenced because Media (the source-document
store) exists. Org-scoped, RBAC-gated, a feature-package from the start.

**Scope (port from MyndHyve "Knowledge Base")**
- [ ] Org-scoped **knowledge collections** of documents; a source is a
      **Media-Library asset token** (consumes ADR-0007) or pasted text.
- [ ] **Ingest** — chunk + embed documents into a vector index (reuse the host's
      existing `host.db.vector` brute-force-cosine surface + embeddings provider;
      do NOT reinvent the store).
- [ ] **Retrieval** — semantic search over a collection (top-k with scores).
- [ ] **RAG query** — retrieve → augment → optional grounded answer via the host's
      AI-provider surface (BYOK), returning citations to the source chunks.
- [ ] RBAC: read/search = `workspace:read`; ingest/manage/delete = `workspace:write`.
- [ ] (Defer) re-ranking, hybrid (keyword+vector) search, incremental re-index,
      multi-modal sources, a citations-UI polish pass.

**Notes / decisions for the ADR**
- **Reuse the host vector/embedding surfaces** (`ctx.db.vector` /
  `inMemorySurfaces`) — the demo-grade store is the swap point, same pattern as
  Media's storage adapter. Don't build a parallel vector store.
- **Embeddings need a provider (BYOK).** Gate ingestion on a configured embeddings
  provider; degrade gracefully (clear error) when absent — honest capability.
- **Source = Media tokens** ties KB to ADR-0007; a KB doc references a media asset
  rather than re-storing bytes (the same boundary CMS sections use).
- The MyndHyve RAG co-deps (search providers, re-rankers) are deferred — start with
  the in-host vector floor.

---

### ADR-0012 — Publishing & SEO
**Toggle:** `publishing` · **Depends on:** ADR-0004, ADR-0006, ADR-0007, ADR-0009 · **Pack:** `packs.openwop.dev/feature.publishing`
**Status:** 🟢 Done (Phases 1–3) · **MyndHyve §:** Publishing & SEO

Sequenced after a re-evaluation of the MyndHyve catalog (2026-06-09): it was *not*
in the explicit cuts, and MyndHyve's own dependency graph lists **Publishing & SEO
as a requirement of the CMS** — the shipped ADR-0009 CMS could publish a page but
only org members could read it (no public web surface). Publishing completes that
value chain.

**Scope (composes CMS, does not modify it)**
- [x] A `publishing` feature-package owning per-page **SEO metadata** (meta + Open
      Graph + canonical + noindex; OG image = a Media token) in its own store keyed
      by pageId — so ADR-0009 needs no migration and the two stay independently
      toggleable.
- [x] A **PUBLIC, unauthenticated** surface `/host/openwop-app/public/:orgId/*`
      (page-by-slug, `sitemap.xml`, `robots.txt`, `feed.rss`): org→tenant via
      `getOrg`, gated on the org-tenant's `publishing` toggle (off = site offline),
      served **published-only**, `noindex` honored. One justified core edit — the
      `PUBLIC_PATH_PREFIXES` allowlist entry (same pattern as the media serve route).
- [x] Frontend `PublishingPage` (nav-gated): published pages + their public URLs +
      a per-page SEO editor.

**Notes / decisions**
- **Compose, don't modify** — Publishing READS `cmsService` + `getOrg` + Media
  tokens; CMS (0009) is untouched.
- **Deferred** (open questions): server-side HTML render with inline `<head>`
  OG/JSON-LD + critical-CSS (needs a section→HTML renderer); custom domains / SSL /
  static export; a `site` entity for multi-site-per-org slug scoping.

---

### ADR-0013 — Sharing (public links)
**Toggle:** `sharing` · **Depends on:** ADR-0004, ADR-0006, ADR-0009, ADR-0011 · **Pack:** `packs.openwop.dev/feature.sharing`
**Status:** 🟢 Done (Phases 1–3) · **MyndHyve §:** Sharing

The natural pair to ADR-0012: where Publishing serves an org's **published**
pages at a stable org-addressed URL, Sharing mints an **unguessable capability
link to a SPECIFIC resource** — including ones the public surface won't serve (a
**draft** page for stakeholder review, a knowledge collection shared read-only).

**Scope (composes CMS + KB; does not copy resource data)**
- [x] A `sharing` feature owning `ShareLink` records (token + `(resourceType,
      resourceId)` ref + label/expiry/revoke). A link stores a REFERENCE; a
      **resolver** for the type loads a read-only projection at resolve time, so
      edits/revocation/deletion reflect live.
- [x] A **pluggable resolver registry** — v1 ships `cms_page` (composes
      `cmsService`) + `kb_collection` (composes `kbService`); a new type is one
      map entry, no routing change (the altitude flagged in the 0012 review).
- [x] Authed mint/list/revoke (`authorizeOrgScope` — write/read) +
      **PUBLIC** `GET /host/openwop-app/shared/:token[/card]` (unauthed — the token
      IS the credential; tenant from the link; gated on the link-tenant's
      `sharing` toggle; uniform 404 on missing/revoked/expired/feature-off/gone).
- [x] Frontend `SharingPage` — resource picker → mint (label + expiry) → active
      links with copyable public URLs + revoke.

**Notes / decisions**
- **Extracted `publicBaseUrl`** into the shared `featureRoute` helpers (used by
  0012 + 0013) — the reusable public-origin policy the 0012 review called for.
- **Deferred** (open questions): QR codes + server-rendered social-card images
  (zero-dep host — no hand-rolled QR); snapshot/immutable shares; per-link access
  controls (password/view caps/audit); public search over a shared KB collection.

---

## Out of scope for this roadmap (explicit cuts)

To keep the port honest, these MyndHyve capabilities are **deliberately not**
sequenced here. They're noted so a future ADR can pick them up, not silently dropped:

- ~~**Billing / Subscriptions, E-Commerce** — CRM is decoupled from commerce on purpose.~~
  **§Reversal 2026-07-01:** picked up as **ADR 0176 (Billing)** + **ADR 0177 (E-Commerce)**,
  both `🔵 Proposed`, both **additive** (new packages, toggle OFF, Stripe demo-mode). The
  cut's real invariant — *CRM ships WITHOUT commerce* — is **preserved**: commerce depends
  on CRM/Media/Email, never the reverse.
- ~~**Connectors & Integrations, Messaging Gateway** — product surfaces beyond the
  current core; candidates for a Batch 3, not cut permanently.~~ **§Reversal 2026-07-01:**
  Connectors shipped as **Connections (ADR 0024)**; Messaging Gateway picked up as
  **ADR 0175** — but the audit found it is a **Connections+Triggers extension**, not a new
  gateway (the inbound leg already exists; it rides Accepted RFC 0099).
- **Accessibility audit infra** — MyndHyve lists it as a CMS dep, but it's cut to a
  minimal CMS v1; revisit if CMS needs it.
- **Production Intelligence completion** (Vendor Directory + `ProductionPlanService`)
  — ADR 0005 ported only Team Profiles; the rest is a future ADR.
- **Anything under MyndHyve § "Sunset / Do-Not-Use"** — never ported.

> **Promoted out of the cuts (now sequenced — Tier 7 / ADRs 0017–0022):**
> Notifications → **0010**, Knowledge Base/RAG → **0011**, Forms → **0017**,
> **Analytics → 0018**, **Email Marketing → 0019**, **Consent & Compliance → 0020**,
> **Collaboration/Comments → 0021**, Marketplace → **0022**.

## CDP program — Customer Data Platform (net-new, ADR 0262)

Not a MyndHyve port — a net-new capability built as a **composition program** over the
existing architecture (executor, trigger bridge, CRM, consent, connections, the one chat).
A five-track code-grounded audit ([`docs/research/cdp-gap-analysis.md`](docs/research/cdp-gap-analysis.md))
graded 74 sub-capabilities; the app is already ~65% of a CDP (the hard parts). The program
is **eight sequenced feature-package ADRs that extend existing owners** — never a parallel
engine/identity/egress/consent store (the ADR 0262 boundary rulings, from an `/architect`
review). Phase boundaries fall only at real gates (the three RFC-gated wire items).

| ADR | Sub-program | Extends / creates | Status | Wire |
|---|---|---|---|---|
| 0262 | **CDP program umbrella** — records the boundary rulings + indexes A–H | — (program ADR) | 🔵 Proposed | host-ext |
| 0263 | **CDP-A** Customer identity resolution — identifier graph + profile lookup | extends `crm`; thin `cdp` index/console | 🟢 Done (implemented; synced 2026-07-06) | host-ext |
| 0264 | **CDP-B** Probabilistic match + steward + reversible merge/unmerge | extends `crm` merge; rides `approvalService` | 🟢 Done (implemented; synced 2026-07-06) | host-ext |
| 0265 | **CDP-C** Behavioral segments + traits + insights + propensity | extends `crm`/`analytics`; reuses `priority-matrix` scoring | 🟡 In progress (synced 2026-07-06) | host-ext |
| 0266 | **CDP-D** Destination-sync hub + CDC + reverse-ETL write | new `destination-sync` (single egress owner) | 🟡 In progress (synced 2026-07-06) | host-ext (+ADR for warehouse write) |
| 0267 | **CDP-E** Journey runtime — timers + segment trigger + experiments + canvas | extends `executor`/`campaign-journeys` | 🟡 In progress (canvas FE: journey mode of the builder, ADR 1254 P0–P1 under way 2026-12-18) | host-ext |
| 0268 | **CDP-F** Purpose consent graph + field masking + label ACL + decision log | extends `consent`/`dataClassification`/`accessControl` | 🟢 Done (implemented; synced 2026-07-06) | host-ext + **1 RFC** |
| 0269 | **CDP-G** Event schema registry + collection SDKs + ingest PII + source-health | extends `analytics`/ingestion | 🟡 In progress (streaming gated on RFC 0127; synced 2026-07-06) | host-ext (+RFC for streaming) |
| 0270 | **CDP-H** Developer platform — scoped API keys + connector certification | extends `marketplace`/auth | 🟢 Done (implemented; synced 2026-07-06) | host-ext |
| 0280 | **Sales Commissions** — rep incentive comp: plans + accelerators tied to quota attainment (ADR 0272), statements per rep/period, approval + payout status | new `sales-commissions`; composes CRM deals + territories attainment; reuses `commerce/affiliate` accrual pattern | 🔵 Proposed | host-ext |
| 0281 | **Dealer Network + Outlets + PRM** — dealer records (ref a CRM company) + retail outlets + a capability-token partner portal (deal registration) | new `dealers`; composes CRM company + territories + Sharing | 🔵 Proposed | host-ext |
| 0282 | **Dynamic Sales Maps** — CSP-safe bundled-GeoJSON SVG choropleth of territories by attainment + dealer/outlet pins; geocoding via BYOK Connection | new `sales-maps`; composes territories + dealers; d3-geo (no external tiles) | 🔵 Proposed | host-ext |
| 0311 | **Agent commitment todos + conversation approvals** — chat promises file as cards in the agent's kanban todo column (the heartbeat's existing work-intake), the third ADR 0308 grounding path; approvals gain a chat link + inline chat card via the ADR 0068 projection; kanban gets a read-time "Needs review" lane (view, never a third owner) | extends core `host.kanban` + `approvalService` + the ADR 0308 tool family (no new package/toggle) | 🟢 Done (implemented 2026-07-07) | host-ext |
| 0313 | **Activate the autonomous work loop** — heartbeat default-on (`OPENWOP_HEARTBEAT_DEFAULT_MS`, explicit 0 opts out), bare todo cards on agent boards run as PROPOSED chat-turns (closes ADR 0311 OQ-5; explicit workflows keep their autonomy), and every silence explains itself (board heartbeat chip · card hint · schedules won't-fire warning) | extends `heartbeatService` + reuses the ADR 0309 turn-workflow + ADR 0311 P2 approval chain (no new store/daemon/toggle) | 🔵 Proposed | host-ext |
| 0330 | **Forms as a standalone capture primitive** — decouple Forms from CRM: submission-sink inversion seam (CRM registers `crm-contact`, forms drops its `../crm` import), `dependsOn: ['crm']` removed (ADR 0194 correction), re-home to `Author` (nav + toggle category), CRM-presuming copy rewritten ×4 locales, `feature.forms.agents` 1.1.0 / `.nodes` 1.1.1 | extends `forms` (toggle stable); CRM becomes an optional destination | 🟢 Done (implemented 2026-07-10) | host-ext |
| 0331 | **One form renderer: CMS `form` section + hosted fill page** — exported `PublicFormRenderer` (forms-owned), CMS `SectionType 'form'` (`{ formId }` reference; honest-empty on 404), public `/f/:formId` fill route (PublicShell), renderer convergence with the ADR 0197 `inputSchemaForm` engine (builder-palette mapper deferred) | extends `forms` + `cms`; zero backend change | 🟢 Done (implemented 2026-07-10) | host-ext |
| 0332 | **Funnel opt-in capture** — funnel-bound pages embed the 0331 form section; bounded `Submission.meta.context` (generic, forms stays funnel-ignorant); funnels register a no-write-back `funnel-attribution` sink emitting the existing `funnel.step_completed` CDP event (ADR 0296 shape); leads live in the forms inbox — no funnel lead store | extends `funnels` + composes 0330/0331 seams | 🟢 Done (implemented 2026-07-10) | host-ext |
| 0338 | **Email opt-in sink + submit-guard seam** — per-form explicit opt-in checkbox designation (`emailOptInField`) → the email feature's `email-consent` sink records the `marketing.email` grant (subject = the crm sink's contactId; latest-wins + preserve-analytics); `registerSubmitGuard` pre-persist seam (silent bot posture, fail-open) closes ADR 0017 alt-4 | extends `forms` + `email` on the 0330 seam (ordered sinks) | 🟢 Done (implemented 2026-07-10) | host-ext |
| 0339 | **SPA funnel viewer** — `/fn/:orgId/:slug` in the bare PublicShell: funnel public API + `fetchPublicPage` + `RenderSections('public')` + the forms embed seam (`FormEmbedProvider`); form submits auto-advance via `/next`, Continue CTA for non-capture steps; FunnelsPage dual-URL affordance | extends `funnels` (viewer) + `forms` (embed seam); zero backend change | 🟢 Done (implemented 2026-07-10) | host-ext |

**Delivery phases (ADR 0262 §Phased delivery):** Phase 0 foundations (CDP-E timer · CDP-A
index/lookup · CDP-C behavioral filters) → Phase 1 activation loop → Phase 2 trust/governance
→ Phase 3 intelligence → Phase 4 enterprise/scale (RFC-gated: warehouse write, streaming/CDC
sources, residency, purpose-propagation).

## Maintenance

- **Owner:** [PLACEHOLDER: assign]
- **Update cadence:** as each ADR lands — move its row's status, and on completion
  promote the feature into [`FEATURES.md`](FEATURES.md) § "Current features" (keep
  the toggle id stable) and mark the ADR `implemented`.
- **Source conflict:** when MyndHyve's FEATURES.md and this app's reality disagree,
  the openwop-app architecture wins — this is a *port*, not a clone.

## Future: email approvals

**To consider, not scheduled.** ADR 1009 stops capability links from deciding an approval in a run that read untrusted content, so those people must open the app. We need a new solution for email approvals that keeps the convenience of acting from an inbox without trusting link possession alone. It should cover proving who is deciding, showing what is being approved, and the send-approval flow (ADR 0862).

## Gap-sweep 2026-07 slate (ADRs 0416–0418)

Sourced by `docs/steward/GAP-SWEEP-2026-07.md` (post-port market-baseline pass) + the
2026-07-18 `/architect` batch review (which found the five "revive" candidates
already implemented and re-scoped these three to their genuinely-new cores).

| ADR | What | Toggle | Composes | Packs | Status |
|---|---|---|---|---|---|
| 0416 | **Trust center + tenant audit export** — a CMS system-site `trust` page (legal-suite seeder pattern, posture from `enterprisePosture()`) + CSV/JSONL export w/ hash-chain proof (`verifyChain`/`getAuditHead`) on the EXISTING governance/audit read + a tenant-admin `/export` variant sharing its access predicate. Assembly, not a system; GRC automation stays a BUY. | none (always-on operator surface) | 0301, 0389, 0391(c), RFC 0050 | — | 🟡 Proposed (2026-07-18) |
| 0417 | **BI copilot v1** — the semantic **metric catalog** (`bi:metric`, closed-world-validated against the entities type registry) + `runMetric` compiled to `entities.query` (never model-supplied filter ASTs), chat lane via `registerFeatureAgentTool` emitting `interactive.chart`, `feature.bi.nodes` for workflows, a `bi-metric` dashboard tile. Net-new = the catalog ONLY — query/rollups/charts all exist. | `bi` (OFF, tenant) | 0386/0406–0410 kernel, 0308, 0358, 0128 P4, 0377 | `feature.bi.nodes` (new) | 🟡 Proposed (2026-07-18) |
| 0418 | **Computer-use browser-agent nodes** — provider-API lane (Anthropic first; hosted browsers, no self-hosted Chromium), screenshot→action loop as recorded workflow steps; risk-tiered HITL through `core.approvalGate`/`core.interrupt` (commit-class actions gated w/ screenshot cards); egress via `brokeredEgress`; origin-allowlist fail-closed; artifacts as media assets w/ lineage; ADR 0106-family budget kind. No wire/capability advert in v1 ⇒ no RFC. | `computer-use` (OFF, tenant) | 0106, 0115, 0187, 0058 | `feature.computer-use.{nodes,agents}` (new) | 🟡 Proposed (2026-07-18) |
| 0422 | **Service desk** — tickets as kernel-backed system entities (`servicedesk.ticket`, the 0409/0410 pattern; customer thread ON the ticket — no subjectRef widening in v1); omnichannel intake via EXISTING seams (WhatsApp inbound observer, forms submission sink, phase-gated widget ticketing; email intake deferred w/ trigger); CRM attach (findContactByEmail + logActivity); governed agent lane (draft-reply tools NEVER send — `enqueueActionWithApproval` is the human gate); queue = task-deck-style pure projection; SLA via timer sweep + host events + notifications. | `service-desk` (OFF, tenant) + `service-desk.widget` sub-toggle | 0408-0410, 0394, 0330, 0308, 0133, 0417 | `feature.service-desk.{nodes,agents}` (new) | 🟡 Proposed (2026-07-18) |

---

## OpenWOP app A-grade readiness program (ADRs 0548–0556)

This is a core-host hardening program, not a MyndHyve feature port. It is listed
here because its phases block release and compatibility claims and therefore
need the same durable sequencing discipline as product work. The evidence basis
is [`docs/steward/OPENWOP-PROTOCOL-APP-INDUSTRY-ASSESSMENT.md`](docs/steward/OPENWOP-PROTOCOL-APP-INDUSTRY-ASSESSMENT.md).

No row creates a product toggle or a parallel feature package. Operator-facing
views compose ADR 0395 Operations; wire behavior waits for the named upstream
RFC to reach Accepted.

| Order | ADR | Gap closure | Existing owners | RFC gate | Status |
|---|---|---|---|---|---|
| 0 | 0549 | Cross-tenant idempotency, durable digest and reclaimable claims (OWP-A-001–003) | runs route + `Storage` | Current v1 immediately; RFC 0150 only for recipe v2 | 🔵 Proposed — release-blocking |
| 1 | 0550 | Blocking typecheck/conformance, profile evidence, deployment attestation and exact claims (004–006, 015, 017) | CI + conformance + ADR 0518 | 0148/0155/0156 | 🔵 Proposed |
| 2 | 0551 | Durable workspace, accepted-work outbox and multi-instance/multi-region qualification (007, 008, 014) | `Storage` + dispatch lease/sweeper | RFC 0150 for multi-region claim | 🔵 Proposed |
| 3 | 0553 | Authenticated MCP 2026-07-28 with explicit legacy profile (010, 011) | MCP client/router/route | RFC 0153 | 🔵 Proposed |
| 4 | 0552 | A2A 1.0 codec over the existing durable task service (009) | A2A server/task store/agents route | RFC 0152 | 🔵 Proposed |
| 5 | 0554 | Generic compensation obligations, reverse unwind and operator recovery (012) | executor + effect guard + DLQ | RFCs 0151/0150 | 🔵 Proposed |
| 6 | 0555 | Trust-tier execution routing and isolated untrusted packs (013) | signatures + pack loaders + sandbox adapters | RFC 0035 Accepted | 🔵 Proposed |
| 7 | 0556 | OTel metrics, SLOs, workload identity and assurance projection (016) | observability + auth context + Operations | RFC 0154 for identity | 🔵 Proposed |

### Program dependency flow

1. **Security floor:** ADR 0549 P0–P2 ships first because it corrects an existing
   tenant-isolation requirement and does not need a new RFC.
2. **Evidence floor:** ADR 0550 makes typecheck and a non-vacuous core profile
   blocking before any broader claim can graduate.
3. **Durability floor:** ADR 0551 replaces process-local workspace/dispatch
   acceptance and supplies the multi-instance evidence base.
4. **Current interop:** ADRs 0552/0553 land only after their protocol RFCs are
   Accepted; both preserve explicit legacy profiles without silent downgrade.
5. **Failure/security floor:** ADR 0554 depends on the corrected effect identity;
   ADR 0555 depends on signed run/effect context crossing its worker boundary.
6. **Qualification:** ADR 0556 instruments the seams; ADR 0550 binds their live
   evidence into the deployment attestation. ADR 0548 closes last.

### Graduation rule

The app may claim a specific OpenWOP profile only when the release artifact and
the deployed revision both have unexpired, machine-verifiable evidence for that
profile. “OpenWOP compatible”, “production grade”, “multi-region safe” and
“best in class” are not umbrella synonyms for partial or test-seam coverage.

---

## Collaborative orchestration program (ADRs 0829, 0831, 0852–0856)

This program closes the gap between what the app does today and the
"1000 micro interactions" model: a feature or campaign is a shared
understanding that people and agents rebuild through many small handoffs, so the
orchestrator's job is to keep that understanding coherent, not only to route
tasks. It is a net-new program, not a MyndHyve port. The four rows are the
items the blog draft marks as "Direction" (not shipped); the fifth gap it names,
independent certification, is protocol-side and lives in the `openwop` ROADMAP.

**What already exists and must be reused (no parallel stores):** team channels
with agent members and @mention dispatch (ADR 0126,
`features/channels/`), the per-conversation Intent Ledger and its
authorized-vs-completed reckoning (ADR 0136, `features/intent-ledger/`),
decision records (ADR 0233), inbound Slack/Discord/Telegram that start runs or
resume open interrupts (ADR 0175), HITL approvals and clarifications (ADR 0075),
the run handoff map (`frontend/react/src/runs/RunHandoffMap.tsx`), and the
meeting-ops templates (`tmpl.meeting-ops.*` in `host/workflowTemplates.ts`).

| Order | Item | What it adds | Extends | Wire / RFC gate | Status |
|---|---|---|---|---|---|
| 1 | **Structured handoffs** ([ADR 0829](docs/adr/0829-structured-handoff-record.md)) | Every transfer of work carries five fields: intent, decisions made, open questions, what was tried, confidence | `core.dispatch` loop, ADR 0075 interrupts, `RunHandoffMap` | Host extension first (`openwop-` prefixed keys, which the v2 event schema already admits); upstream RFC once the shape is proven | ✅ Shipped, always on (no toggle, 2026-10-07), incl. approval handoffs and channel cards; upstream RFC waits on its evidence bar |
| 2 | **Team intent ledger** ([ADR 0831](docs/adr/0831-team-intent-ledger.md)) | A ledger scoped to a feature or campaign, shared by everyone on it, that agents read before acting and that decisions write back to | ADR 0136 ledger, ADR 0233 decision records, ADR 0126 channels | Host extension; no wire change | ✅ Shipped, always on (no toggle, 2026-10-07): projects, campaigns (linked project), features (labelled projects), channel and strategy views ([ADR 0852](docs/adr/0852-project-as-collaboration-container.md)) |
| 3 | **Decision capture from informal channels** ([ADR 0853](docs/adr/0853-decision-capture.md)) | Decisions made in channel threads, Slack, and meeting notes land in the team ledger with a link to where they were made | ADR 0126, ADR 0175, `tmpl.meeting-ops.*` | Host extension; no wire change | ✅ Shipped, incl. the watching suggester (#4558; eval met 2026-10-09) and `Decision:` lines in project documents (#4708) |
| 4 | **Drift detection and re-sync checkpoints** ([ADR 0855](docs/adr/0855-drift-detection-and-resync.md)) | Flags work that has moved away from the recorded intent and calls a realignment when enough change piles up | ADR 0136 P4 reckoning, item 2 | Host extension; advisory only | 🟡 Re-sync and drift check shipped (#4564; eval met 2026-10-09 on a Sonnet-class model); pull-request checks shipped (#4710; eval met 2026-10-12, 5/5 flagged, 0/5 false flags) |

### 1. Structured handoffs

**Intent.** When work moves from one participant to another, the receiver
should not have to reconstruct why it looks the way it does. Today
`agent.handoff` records only who passed to whom and an optional free-text
reason, and a human picking up an escalation sees the run but not a summary of
it.

**Build.**
- A `HandoffRecord` with `intent` (one or two sentences), `decisions[]` (each
  with who decided and a link to its source), `openQuestions[]`, `tried[]`
  (approaches attempted and why they were dropped), and `confidence` (0 to 1,
  plus a short basis).
- Emit it on agent-to-agent handoffs (as `openwop-handoff` on the
  `agent.handoff` payload), on agent-to-human escalations (attached to the
  clarification or approval interrupt), and on human-to-human reassignment of
  a card or approval.
- Agents produce the record from their own run context; a human handoff gets a
  prefilled draft the person edits before sending.
- Show it in `RunHandoffMap`, on interrupt cards, and as a channel card when the
  handoff crosses to a person.

**Done when.** A reviewer who picks up an escalated run in a channel can act
without opening the event log, and the record survives `:fork` and replay
unchanged (stamped, never recomputed).

> **CORRECTED 2026-10-05 (ADR 0829).** Two statements above did not match the
> code. (1) There is no production `agent.handoff` emission to extend: only
> `bootstrap/conformanceMockAgent.ts` emits it. The real supervisor → worker
> transfer is the `core.dispatch` loop, which ADR 0829 makes emit
> `agent.handoff` when the worker resolves to an agent. (2) The record cannot be
> "attached to the clarification or approval interrupt": `interrupt.requested`
> and every per-kind `data` def are closed with no extension hatch. An
> escalation's record rides `node.suspended` (hatched) instead, and the missing
> field on the interrupt request goes to the upstream RFC.

**Upstream.** Once two real workflows use it for 30 days without shape changes,
propose an RFC to give `agent.handoff` an optional structured `context` (RFC
0002 originally sketched a free-form `context` field that v2 does not carry).

**Status 2026-10-07 — shipped.** ADR 0829 P1–P4 are on `main`, the
feature is always on with no toggle (2026-10-07), and the browser lane
`frontend/react/e2e/handoff-ledger.spec.ts` covers the card note (#4487). The
items left open earlier the same day are closed:
- **Confidence on a person's note** — the card handoff dialog asks for low /
  medium / high (#4528).
- **Approval handoffs** — "Ask someone else to decide" on one approval, only to
  a person already eligible to decide it; a handoff never grants authority
  ([ADR 0854](docs/adr/0854-approval-handoffs-and-handoff-cards.md) P1, #4563).
- **Channel card** — one card in the project's chat and bound channels when a
  handoff reaches a person (ADR 0854 P2, #4559).

Still open: the **upstream RFC (ADR 0829 P5)**, which waits on two real
workflows using the record for 30 days without shape changes. Usage evidence
toward that bar is now measured from real records (superadmin
`/structured-handoffs/evidence`, #4535).

### 2. Team intent ledger

**Intent.** ADR 0136 gives one conversation a mission contract. Real work spans
many conversations, runs, and people. The team ledger is the single living
record of what the feature or campaign is now, why, and what changed.

**Build.**
- A ledger entity bound to a project, feature, or campaign (not a conversation),
  with: a current intent statement, scope, success criteria, a decision log
  (reusing ADR 0233 decision records, never a second store), open questions,
  and an append-only change log of deltas with author and source.
- **Read before act:** agents working on a bound run receive the current
  ledger snapshot in context, and the snapshot version is stamped in
  `run.metadata` so replay is deterministic.
- **Write back:** resolved approvals and clarifications, handoff records (item
  1), and confirmed decisions (item 3) append deltas. Agents may propose a
  delta; a named owner accepts it.
- Per-mission ledgers (ADR 0136) inside the bound scope inherit its
  constraints and can only narrow them.
- A ledger panel in the project, campaign, and channel views, showing the
  current state and what changed since you last looked.

**Done when.** A new participant can read one page and know the current
intent, the last five decisions and why, and the open questions; and every
agent run on the feature shows which ledger version it acted on.

> **CORRECTED 2026-10-05 (ADR 0831).** For a project, the "current intent
> statement" and success criteria are the project CHARTER's `goal` and
> `objectives` (ADR 0054), which already existed; the ledger versions them
> rather than holding a second goal. The ledger adds the version, the change
> log, decision references, open questions and scope. P1 binds to projects only;
> features and campaigns wait until a project has used it.

**Status 2026-10-07 — shipped.** ADR 0831 P1–P4 are on `main`, the
feature is always on with no toggle (2026-10-07), and handoff notes propose their
new open questions as ledger deltas (#4500). The items left open earlier the
same day:
- **Feature and campaign scope** — decided in
  [ADR 0852](docs/adr/0852-project-as-collaboration-container.md): the project
  stays the one collaboration container, so there is no second ledger kind. A
  campaign gets a linked project created with it (#4538), a feature is a project
  labelled as one (#4544), and a strategy initiative rolls up its linked
  projects' ledgers (#4541).
- **Ledger panel in campaign and channel views** — the campaign page shows its
  project's ledger (#4539); a channel can be bound to a project and shows its
  ledger (#4540).
- **Approvals and clarifications as write-back sources** — a resolved approval
  becomes a decision suggestion, and an answer to one of the ledger's open
  questions proposes closing it; the owner decides (ADR 0853 D5, #4555).
- **Confirmed decisions as write-back** — delivered by item 3 below.
- **Per-mission ledgers inherit the team ledger (ADR 0831 D6)** — rebuilt as an
  optional tool policy on the team ledger that can only take tools away or put
  a person in front of them, enforced in the project's chats and bound channels
  after a security review
  ([ADR 0856](docs/adr/0856-team-ledger-tool-policy.md), #4562). A mission
  drafted in a project chat or bound channel starts from the team ledger's goal
  and tool restrictions and can only narrow them; dropping one is refused
  (#4709).
- Also shipped: the ledger rides into project chat context (#4530), and "what
  changed since you last looked" is kept on the server (#4532).

Still open: **protocol evidence (ADR 0831 P5)**, which waits on real use;
measured at superadmin `/team-ledger/evidence` (#4535).

### 3. Decision capture from informal channels

**Intent.** Most decisions are made in chat and meetings, not in tickets. If
they never reach the ledger, the agents work from stale intent.

**Build.**
- A "Record as decision" action on any channel message (including messages that
  arrived through ADR 0175 Slack/Discord/Telegram), which opens a prefilled
  decision entry linked to the message.
- An agent that watches bound channels and suggests "this looks like a
  decision". A person always confirms; nothing is written silently.
- Meeting-ops templates (action extraction, post-meeting follow-up) write
  their extracted decisions as proposed ledger deltas.
- Out of scope for this item: a live meeting bot.

**Done when.** A decision made in a channel thread reaches the ledger and the
agents on the next run within one confirmation step, with a link back to the
original message.

**Status 2026-10-11 — shipped.**
[ADR 0853](docs/adr/0853-decision-capture.md):
- **Record as decision** on any chat or channel message opens a prefilled
  decision linked to the message; the owner can accept it in the same step
  (#4552).
- **Possible decisions** on the Ledger tab collect what automatic sources
  noticed; nothing is a decision until a person records it (#4554). Sources:
  inbound `decision:` messages on a project-linked Slack / Discord / Telegram /
  WhatsApp connection (#4556), resolved approvals and clarifications (#4555),
  and any project run whose output reports `decisions` (#4557).

- **The watching suggester** ("this looks like a decision") offers a person's
  message in a project chat or bound channel as a possible decision; nothing is
  recorded until someone does (#4558). Its eval merge gate was met on
  2026-10-09 on Haiku 4.5: precision 0.94, recall 1.00 against ≥ 0.8 / ≥ 0.5.
  Always on; the per-workspace daily budget is the cost control.

- **Meeting notes** — a line that starts with `Decision:` in a project's
  documents is offered as a possible decision, linked to the document (ADR 0853
  D7, #4708). Model-free. The meeting-ops templates stay frozen replay archives
  (ADR 0775 P2); a run that reports `decisions` also feeds in (#4557).

### 4. Drift detection and re-sync checkpoints

**Intent.** When the work and the recorded intent disagree, the team needs to
know whether that was a decision or a mistake. Today nothing tells them.

**Build.**
- A drift check that compares produced artifacts (PR diffs, generated assets,
  campaign copy) against the ledger and classifies each difference as
  **explained** (linked to a decision entry) or **unexplained**.
- Unexplained drift posts a card in the bound channel to the owner of the
  affected decision, with "accept as a decision" and "send back" actions.
- A re-sync checkpoint fires when unreviewed deltas pass a configurable
  threshold, posting a short "what changed" summary and asking the named roles
  to confirm the current intent.
- Advisory only: it never blocks a run. It reuses the ADR 0136 P4 reckoning
  pattern (pure, projected over runs and events).

**Done when.** In a seeded SDLC scenario, a change made without a recorded
decision is flagged to its owner, and a change that cites a decision is not.

**Status 2026-10-12 — re-sync, the drift check and pull-request checks shipped.**
[ADR 0855](docs/adr/0855-drift-detection-and-resync.md):
- **Re-sync checkpoint** — when a project's members fall 5 accepted changes
  behind, or 10 proposals wait, the project chat gets one "what changed" summary,
  at most once a day (#4560).
- **Drift check** — after a project run, compares what it produced with the
  ledger at the version it acted on; a difference is explained only if it cites
  a decision that really authorized the change; a decision the work breaks never
  explains it. Unexplained ones become possible decisions the owner can record,
  dismiss with a reason, or send back to whoever started the run (#4564). The
  eval merge gate (seeded launch scenario: flag ≥ 0.9 of undecided changes,
  ≤ 0.1 false flags) was met on 2026-10-09: 9/9 flagged, 0/9 false flags on a
  Sonnet-class model. Running it for real found a bug (a contradicted decision
  counted as an explanation) that the model-injected tests could not see; Haiku
  could not meet the false-flag bar, so the check runs on the workspace's own
  model (ADR 0855 § implementation record). Always on; the daily budget is the
  cost control.
- **Pull requests** (ADR 0855 P5) — *Check a pull request* on the Ledger tab
  reads a PR's title, description and diff through a new read-only GitHub
  connection and runs the same check; nothing is posted to GitHub. Its own eval
  (10 pull-request cases, one with an injection in the PR description, same
  bar) was met on 2026-10-12: 5/5 flagged, 0/5 false flags (#4710). Using it
  needs a GitHub token with read access to pull requests and contents.

### Sequencing

Items 1 and 2 can start in parallel. Item 3 depends on item 2 (it writes to the
ledger). Item 4 depends on items 2 and 3, since drift is measured against a
ledger that captures real decisions. Each item gets its own ADR, authored with
`/architect` before implementation, following the per-feature workflow above.

## Agency campaign operations program (ADRs 0921–0928, 0933, 0934)

A net-new program (not a MyndHyve port) from the PRD
`AGENCY-CAMPAIGN-OPS-PRD.md` (2026-10-17). It helps a marketing agency make
client-approved campaign changes and shows which updates were actually verified.
The first workflow changes a webinar date and registration link on one CMS
landing page and one unsent email draft. It lives in the **Campaign Studio**
family: a new `campaign-ops` feature package, `feature.campaign-ops.nodes`, the
`campaign-ops` chain pack, and a `change-planner` agent in the existing
`vendor.openwop-app.campaign-studio.agents` pack.

**What already exists and must be reused (no parallel stores):** orgs and roles
(`accessControl`, tenant = agency, org = client by owner decision 2026-10-18),
the one approval queue (`host/approvalService`, a new `campaign-change-set`
kind), the in-app CMS as the first destination (owner decision 2026-10-18; an
external CMS is a later phase), ADR 0905 email template versions for the email
draft, the connections broker with pinned per-client credentials, billing
bundles and plan limits, ADR 0889 agent eval suites, and the example-data seeder
registry.

| Order | Item | Toggle | Depends on | Pack slug | Wire / RFC gate | Status |
|---|---|---|---|---|---|---|
| 1 | **Client accounts and isolation** ([ADR 0921](docs/adr/0921-campaign-ops-agency-client-accounts.md)) | `campaign-ops` | 0015, 0832 | `feature.campaign-ops.*` | Host extension | 🔵 Proposed |
| 2 | **Asset registry and destinations** ([ADR 0922](docs/adr/0922-campaign-ops-asset-registry-and-destinations.md)) | `campaign-ops` | 0921, CMS 0009, email 0905 | `feature.campaign-ops.nodes` | Host extension | 🔵 Proposed (email half waits on ADR 0905 P1) |
| 3 | **Change request and change set** ([ADR 0923](docs/adr/0923-campaign-ops-change-request-and-change-set.md)) | `campaign-ops` | 0921, 0922, 0463 | `feature.campaign-ops.nodes`, `vendor.openwop-app.campaign-studio.agents` | Host extension | 🔵 Proposed |
| 4 | **Version-bound approval and client portal** ([ADR 0924](docs/adr/0924-campaign-ops-version-bound-approval-and-client-portal.md)) | `campaign-ops`, `campaign-ops-client-portal` | 0923, 0862, 0845 | `feature.campaign-ops.nodes` | Host extension (public portal under `/host/openwop-app/public/…`) | 🔵 Proposed |
| 5 | **Execution, read-back verification, resolution queue** ([ADR 0925](docs/adr/0925-campaign-ops-execution-verification-resolution.md)) | `campaign-ops` | 0922–0924 | `feature.campaign-ops.nodes` | Host extension | 🔵 Proposed |
| 6 | **Operator inbox and preview-only onboarding** ([ADR 0926](docs/adr/0926-campaign-ops-operator-inbox-and-preview-onboarding.md)) | `campaign-ops` | 0921–0925, 0375 | — | Host extension | 🔵 Proposed |
| 7 | **Scenario pack, demo tenant, model evaluation** ([ADR 0927](docs/adr/0927-campaign-ops-scenario-pack-demo-tenant-model-eval.md)) | — | 0921–0925, 0889 | eval suites in the change-planner pack | No RFC (test and seed infra) | 🔵 Proposed |
| 8 | **Plans, metering, delivery cost** ([ADR 0928](docs/adr/0928-campaign-ops-plans-and-metering.md)) | — (bundle `agency-ops`) | 0921, 0925, 0419 | — | Host extension | 🔵 Proposed |
| 9 | **Content rules on every change set** ([ADR 0933](docs/adr/0933-campaign-ops-content-rules.md)): MyndHyve trust, regulated-category and link rules ported, plus brand, cross-asset consistency and KB claim checks | `campaign-ops` | 0923, 0924, brand 0155 | `feature.campaign-ops.nodes.check-content` | Host extension | 🔵 Proposed (after the pipeline P0s) |
| 10 | **Shared rate limits for public token surfaces** ([ADR 0934](docs/adr/0934-shared-rate-limit-for-public-token-surfaces.md)) | — | 0640 | — | Host extension | 🔵 Proposed (gates 0924 P1) |

**Nov 2 demo slice** (the P0 rows of each ADR): one client in `live` mode, one
landing page and one email draft, an ordinary change confirmed by read-back, a
stale approval refused, and a partial failure (page confirmed, email already
sent). Order: 0921 P0 → 0922 P0 (+P0b once ADR 0905 P1 merges) → 0923 P0 →
0924 P0 → 0925 P0 → 0926 P0 → 0927 P0. ADR 0928 and the client portal (0924 P1)
come after the demo, matching the PRD's priority tiers.

**Later phases (recorded, not built):** a second destination (an external CMS
such as WordPress or Webflow over the connections broker), external email
platform drafts, recurring maintenance jobs, approved execution requested by
other tools over an API or MCP, cross-client reporting for agency owners, and a
standalone scenario pack for teams building marketing agents.

## Campaign Studio program (ADRs 0941–0962)

A net-new program (not a MyndHyve port), requested by the owner on 2026-10-19:
finish Campaign Studio as the place an agency sets up campaigns for products,
launches landing pages and funnels, runs ads with real budget control, tests
everything, promotes winners, generates creative from real product assets,
runs email, SMS and social, grades and routes leads, and reports to clients,
all as OpenWOP workflows with a named agent on each step and as much or as
little human review as each campaign needs. It builds on the agency campaign
operations program above (agency = workspace, client = org) and on the
in-flight MyndHyve ports 0904–0907.

**Why this wins (the competitive thesis, ADR 0941).** A scan of about 40
products (2026-10-19: Meta Advantage+, Google PMax and AI Max, TikTok
Symphony, Smartly, Pencil, Typeface, Adobe GenStudio and Workfront,
GoHighLevel, ClickFunnels, HubSpot Breeze, Salesforce Agentforce, Unbounce,
Instapage, Optimizely, VWO, Statsig, Clarity, Contentsquare, Klaviyo, Braze,
n8n, Gumloop, Ziflow and others) found the same five complaints everywhere:
AI edits that ship without consent, spend you can see but not steer, creative
that invents product details, no record of who or what approved a change, and
rigid automations with one generic AI step that break across clients. None of
them can replay or fork an agent run, none auto-promotes an A/B winner under
honest statistics, and none governs many clients from one agency workspace.
OpenWOP already has the primitives that fix each one: durable, replayable,
forkable runs; a named, governed agent on each node of a workflow chain or
kanban stack; role-routed human gates as real run steps; per-client-org
tenancy; and an open protocol with MCP. Every block below uses them rather
than standing up a parallel system.

**What already exists and must be reused (no parallel stores):**
`MarketingCampaign` (`campaign-orchestration`, the one campaign record),
campaign-ops client accounts, assets, change sets and approvals (0921–0925),
the one approvals queue and `core.approvalGate`, `host/variantAssignment.ts`
bucketing, CMS page experiments, funnels, the commerce catalog (0410) and
settlement resolver (0877), media and brand kits, creative briefs and video
generation (0411), `host/adsAdapter.ts`, campaign-intel pacing, planner and
intelligence, email (0905), `host/smsAdapter.ts`, forms, CRM lead scoring,
triage and booking, analytics and consent, dashboards, sharing and capability
tokens, comments, channels and presence, structured handoffs and the team
ledger (0829–0856), the scheduler, kanban stacks (0311), workflow-chain packs
with sub-chain nesting (RFC 0013 / RFC 0133), agent eval suites (0889) and the
MCP server router.

**Duplicates resolved before building (ADR 0941 P0).** Five "campaign"
concepts converge on `MarketingCampaign.id`. Four compliance checkers converge
on the one content-rules library (0933). Spend math stays in campaign-intel
(reallocation becomes a gated action on `intelligence.ts`). The two approval
lanes are bridged by one gate node (0942), never a third lane. The ads
destination wraps `adsAdapter`.

| Tier | Order | Item | Toggle | Depends on | Pack slug | Wire / RFC gate | Status |
|---|---|---|---|---|---|---|---|
| 0 Foundations | 1 | **Program charter + canonical campaign** ([ADR 0941](docs/adr/0941-campaign-studio-program-and-canonical-campaign.md)): `MarketingCampaign` as the one record, keyed by client org, created at ignition, linked to catalog products; campaign run tag and `CampaignGoal` | extends `campaign-orchestration` | 0158, 0410, 0852, 0921, 0922 | `feature.campaign-orchestration.nodes.campaign-context` | Host extension | 🟢 Implemented (P0–P5, PRs #5050/#5052/#5053/#5056/#5058 + P5; merge pending) |
| 0 | 2 | **Campaign autonomy policy** ([ADR 0942](docs/adr/0942-campaign-autonomy-policy.md)): per-campaign human review by action class and risk (auto, notify-after, approve by role, blocked), client default + campaign override, frozen at run start, one gate over both approval lanes, hard floors no preset can relax | `campaign-orchestration.autonomy` (sub-toggle, OFF, tenant) | 0941, 0075, 0198, 0478, 0924 | `feature.campaign-orchestration.nodes.autonomy-gate` | Host extension | 🟡 In progress (built 2026-10-20: P0 model + routes, P1 run stamp, P2 gate node, P3a chokepoints, P4a SLA + notify-after + digest, P5 editor + timeline badge, P6 Strategist read tool + eval, P4b veto window; open: P3b) |
| 0 | 3 | **Campaign agent team + per-node assignment** ([ADR 0943](docs/adr/0943-campaign-agent-team-and-node-assignment.md)): ten roles as agent manifests with eval suites, node-pinned agents honoured, per-client overrides frozen at run start, agents assignable on kanban cards | extends `campaign-ops` | 0941, 0942, 0889, 0829, 0311 | `vendor.openwop-app.campaign-studio.agents` | Host extension (portable node→agent binding needs an RFC 0013 revision; v1 binds host-side) | 🔵 Proposed |
| 0 | 4 | **Client-scoped agent memory + context** ([ADR 0944](docs/adr/0944-client-scoped-agent-memory.md)): `memoryScope: 'per-org'`, one memory per client, the run path honours scope, frozen per-client context block | extends `campaign-ops` | 0921, 0941, 0943, 0041, 0442, 0904 | `feature.campaign-ops.nodes` | Host extension | ✅ Implemented 2026-10-20 (P0–P4; no toggle, rides `campaign-ops`) |
| 1 Creative + pages | 5 | **Product-grounded creative + fidelity** ([ADR 0945](docs/adr/0945-product-grounded-creative-and-fidelity.md)): products depicted only from catalog images, a fidelity check against the source, provenance on every generated asset, AI-disclosure rules | `creative-briefs.product-grounded` (sub-toggle) | 0941, 0942, 0943, 0410 | `feature.creative-briefs.nodes`, `feature.creative-video.nodes` | Host extension | Recovered P0–P5; safety repairs and validation pending |
| 1 | 6 | **Creative variant factory** ([ADR 0946](docs/adr/0946-creative-variant-factory.md)): concept-diverse variant sets, one channel-spec table, brand locks in the renderer, pre-flight via content rules | `campaign-orchestration.variant-factory` (sub-toggle) | 0945, 0933 | chain `campaign-studio.variant-factory` | Host extension | 🔵 Proposed |
| 1 | 7 | **Creative proofing + staged review** ([ADR 0947](docs/adr/0947-creative-proofing-and-staged-review.md)): pinned annotations, review stages as 0942 gates, AI checklist with human override, version compare, client review via the 0924 link | rides `comments` + 0946 | 0942, 0946, 0924 | chain `campaign-studio.creative-review` | Host extension | 🔵 Proposed |
| 1 | 8 | **Funnel builder + blueprints** ([ADR 0948](docs/adr/0948-funnel-builder-and-blueprints.md)): funnels linked to the campaign, server-validated checkout offers, webinar and application steps, blueprints as chain packs, agent-generated draft funnels | extends `funnels` | 0941, 0942, 0943, 0933 | `feature.funnels.nodes`, `feature.cms.nodes` | Host extension (per-client settlement is an owner decision) | 🔵 Proposed |
| 2 Channels | 9 | **Paid media operations + spend control** ([ADR 0952](docs/adr/0952-paid-media-operations-and-spend-control.md)): gated launch, pause always allowed, hard caps (platform ceiling + fail-closed watchdog), one approved reallocation plan, TikTok/LinkedIn writers, catalog feeds | extends `campaign-intel` | 0941, 0942, 0907 | `feature.campaign-intel.nodes`, `feature.campaign-connectors.nodes` | Host extension | 🔵 Proposed |
| 2 | 10 | **Social publishing + scheduling** ([ADR 0953](docs/adr/0953-social-publishing-and-scheduling.md)): `socialAdapter` on brokered egress, scheduled one-shot jobs, content-hash-bound approval, cross-channel calendar | `social-publishing` (new, OFF, tenant, dependsOn `campaign-channels`) | 0941, 0942, 0945, 0933 | `feature.social-publishing.nodes` | Host extension | 🔵 Proposed |
| 2 | 11 | **Lifecycle journeys (email + SMS)** ([ADR 0955](docs/adr/0955-lifecycle-journeys-email-sms.md)): one eligibility check per channel for every sender, strict SMS opt-in, inbound STOP, quiet hours as durable waits, explainable send-time rule, per-client sender circuit breaker | extends `campaign-journeys` (+ `campaign-journeys.sms`) | 0941, 0942, 0905, 0222, 0267; integrates with 0949 | `feature.campaign-journeys.nodes` | Host extension | 🔵 Proposed |
| 2 | 12 | **Lead intelligence + qualification** ([ADR 0954](docs/adr/0954-lead-intelligence-and-qualification.md)): per-client versioned scoring models and A–F grades, an evidence-citing grading agent that never sets the grade, routing with round robin and capacity, speed-to-lead SLA, the Lead Concierge on the one chat | `crm.lead-intelligence` (sub-toggle) | 0941–0944, 0955, 0297, 0402 | `feature.crm.nodes`, `crm-ops` chain pack | Host extension (client binding for contacts is an owner decision) | 🔵 Proposed |
| 3 Measure + optimize | 13 | **Unified experimentation engine** ([ADR 0949](docs/adr/0949-unified-experimentation-engine.md)): one model across pages, funnels, ads, email, social; Decide (pre-registered, sequential + FDR, CUPED, SRM) vs Optimize (Thompson, floors); frozen at run start | `experiments` (new, OFF, tenant, dependsOn `analytics`) | 0941, 0942, 0236, 0294, 0267, 0099 | `feature.experiments.*` | Host extension | 🔵 Proposed |
| 3 | 14 | **Governed auto-promotion** ([ADR 0950](docs/adr/0950-governed-auto-promotion.md)): promotion chain with eight recorded gates, 50→90→100 ramp, holdout, veto window, auto-rollback, hash-chained decision log, replay to explain | `experiments.auto-promote` (sub-toggle) | 0949, 0942, 0933 | `feature.experiments.*` | Host extension | 🔵 Proposed |
| 3 | 15 | **Consent-gated behavior analytics** ([ADR 0951](docs/adr/0951-consent-gated-behavior-analytics.md)): aggregate heat maps + masked session replay under strict opt-in, blob storage with budgets, DSAR, logged playback; insights agent files hypotheses | `analytics.heatmaps`, `analytics.session-replay` (sub-toggles, need `consent`) | 0860, 0857, 0464, 0949 | `feature.analytics.*` | Host extension | 🟡 Accepted, P0–P1 built (privacy machinery; identifier-free heat maps) |
| 3 | 16 | **Attribution + incrementality** ([ADR 0956](docs/adr/0956-attribution-and-incrementality.md)): multi-touch models beside last-click, lift tests as 0949 experiments, offline conversions, one tracked-URL builder + UTM policy, AdMap, ROAS reconciliation | extends `campaign-intel` (+ `campaign-intel.multi-touch`) | 0907, 0949, 0952 | `feature.campaign-intel.*` | Host extension | 🔵 Proposed |
| 4 Agency scale | 17 | **Vendor + guest collaboration** ([ADR 0958](docs/adr/0958-vendor-and-guest-collaboration.md)): no new principal kind; vendors use their own accounts with expiring per-resource grants checked on every use, grant-backed review links, inert asset intake until accepted, vendor cards on kanban | `campaign-ops.external-collab` (sub-toggle) | 0921, 0941, 0942, 0013, 0448, 0887 | `feature.campaign-ops.nodes` | Host extension (a conditional wire flag, avoided by this design) | 🟡 Accepted — P0–P3 + P5 deployed 2026-10-28 (toggle OFF; ClamAV service not stood up); agency Collaborators panel built (#5341); P4 open |
| 4 | 18 | **Client reporting + portal** ([ADR 0957](docs/adr/0957-client-reporting-and-portal.md)): frozen, hashed report snapshots of metrics the app already computes, narratives whose numbers come only from placeholders, publish behind the 0942 gate, one client portal extending 0924 | `campaign-ops.client-reports` (sub-toggle) | 0921, 0924, 0934, 0942, 0958 | `feature.campaign-ops.nodes` | Host extension | 🔵 Proposed |
| 4 | 19 | **Agency playbooks + governed rollout** ([ADR 0959](docs/adr/0959-agency-playbooks-and-governed-rollout.md)): versioned playbooks, layered per-client overrides that survive upgrades, diff, ringed rollout behind approval, rollback, pinning | `campaign-playbooks` (new, OFF, tenant) | 0921, 0923, 0924, 0941–0943, 0948, 0889 | `feature.campaign-playbooks.*` | Host extension | 🟡 P0 implemented |
| 5 Capstone | 20 | **Campaign command center** ([ADR 0960](docs/adr/0960-campaign-command-center.md)): live run graph per campaign, who is on each step, gates and owners, spend vs cap, experiments, alerts, replay this decision, fork from here | extends `campaign-orchestration` | 0941–0943, 0926, 0831, 0855, 0949, 0952 | — | Host extension | 🟡 Accepted — P0 (command snapshot route) built |
| 5 | 21 | **Brief-to-launch autopilot** ([ADR 0961](docs/adr/0961-brief-to-launch-autopilot.md)): the top-level campaign chain of block sub-chains, a named agent per node, the 0942 autonomy dial, goals and budget, scheduled optimize and report runs, evals as the release gate | `campaign-autopilot` (new, OFF, tenant) | 0941–0960, 0889, 0927 | `feature.campaign-autopilot.*`, chain `core.openwop.workflows.campaign-autopilot` | Host extension; recommended RFC 0013 revision (node `agent` field) | 🟡 Accepted — P0 (preflight + launch) built |
| 5 | 22 | **Open agent interface (MCP)** ([ADR 0962](docs/adr/0962-campaign-studio-open-agent-interface.md)): Campaign Studio operations as read and request tools on the existing MCP server, every effect behind 0942 gates with named approvers, per-client scoping | rides `campaign-orchestration` (+ per-client `externalAgents`) | 0941–0944 | chain pack `campaign-studio.mcp` | Host extension (MCP); an A2A phase may need an RFC | 🟡 In progress (built 2026-10-20: P0 MCP campaign-gate refusal + A2A exclusion; P1 six read tools + externalAgents; P2 campaign_request_change; P2 campaign_propose_budget_change built 2026-11-19; creative and experiment tools wait on 0946/0949) |

### Completion plan (2026-12-22): ADRs 1299–1348 and 48 additions

Accepted, planning only; wave 0 fixes are in open PRs. Every requirement's status is in
[the requirement list](docs/research/campaign-studio-requirement-status.md): 59 built, 14 in progress, 249 planned, 2 with an
outside party. The build order, the shared-file order and the owner's open choices are in
[ADR 0941](docs/adr/0941-campaign-studio-program-and-canonical-campaign.md), addition of 2026-12-22. Host work only, no RFC.

### Build sequence

Each tier needs the one before it; items inside a tier can run in parallel.

1. **In flight now (prerequisites, not part of this program):** ADR 0904
   search, 0905 email, 0906 and 0940 custom domains, 0907 ads, and the
   campaign-ops pipeline 0921–0925 + 0933 + 0934.
2. **Tier 0 — foundations.** 0941 first (one campaign record and the
   duplicate consolidation), then 0942, 0943 and 0944 in parallel. 0942 is the
   keystone: every later block declares its action class and is gated by it.
3. **Tier 1 — creative and pages.** 0945 → 0946 → 0947 in order; 0948 in
   parallel.
4. **Tier 2 — channels.** 0952 and 0953 in parallel with 0955; 0954 after
   0955 (it qualifies leads over SMS). 0955's email experiments integrate with
   0949 when it lands.
5. **Tier 3 — measure and optimize.** 0949 first, then 0950, 0951 and 0956
   in parallel. 0950 also needs 0942.
6. **Tier 4 — agency scale.** 0958 first (the external-collaborator model
   0957's portal and 0947's client review use), then 0957 and 0959.
7. **Tier 5 — capstone.** 0960, 0961 (it composes every block as a
   sub-chain) and 0962. 0962's P0 hardening (named approvers on
   every gate, no self-approval) lands with 0942. *(Corrected 2026-10-20: P0
   refuses every MCP resolution of a gate on a campaign run instead; named
   approvers on the nine open content gates follow P1's client stamping, D4.1b.)*

**One wire dependency.** Chain-pack manifests have no node `agent` field, so
"a named agent per node" is bound host-side after expansion in v1 (0943). A
portable binding needs an RFC 0013 revision in `../openwop` (author with
`/protocol-prd`). It is recommended, not blocking.

**Defects found while writing these ADRs (27 rows, with severity, in ADR
0941; fix each ahead of the tier that needs it).** The `adsAdapter` spend gate allows the live write when the
governance read fails (`adsAdapter.ts:348`), and
`vendor.myndhyve.ads-publish-meta` publishes outside the gate; page and
funnel A/B results show a live "significant" flag with no fixed horizon;
`promoteExperiment` reads no results; with `consent` OFF, `isAllowed` permits
everything; the agent-runner node ignores node-pinned agents and the run path
ignores `memoryScope`; an MCP client can approve a gate on its own run when
the gate names no approvers; funnel checkout accepts any product as an order
bump; client-org checkouts settle to the agency's Connect account. Each is
recorded in the owning ADR.


## Competitive platform gap-closure program (ADR 0970)

Status: Proposed (2026-10-24); planning only. [ADR 0970](docs/adr/0970-platform-competitive-gap-closure-program.md) and the [12-section plan](docs/plans/platform-gap-closure-2026-10-24/README.md) cover 28 audit gaps,31 categories and all 229 inventoried feature-directory rows. Extends existing owners/readiness ADRs rather than replacing them. [Coverage ledger](docs/plans/platform-gap-closure-2026-10-24/coverage.json) keeps implementation/evidence open. Strict host-event replay/resync is gated on upstream Draft RFC 0250 becoming Accepted; unrelated host repairs need no protocol hold. No new feature toggle or pack is declared by this program.

## Channels and surfaces program (ADRs 1041–1045)

Status: Accepted 2026-11-03 (David: "do the full implementation of all of these
features in waves"); wave 1 done (2026-11-04); wave 2 P1 and P1b done (2026-11-05); the hosted channels (P2a–P2c) wait on accounts. [ADR 1041](docs/adr/1041-all-surfaces-channels-program.md)
is the program record. Open items and progress are tracked in
[`docs/steward/TODO.md` § Channels and surfaces](docs/steward/TODO.md).

**Goal.** Every surface the app talks through is production grade, supported the
way OpenClaw does it: a hosted gateway for channels with an official API, a device
relay on the user's own machine for personal accounts, and one channel core both
feed into the main chat.

**Decisions (2026-11-03, David).**
1. Support every surface, in waves.
2. Reverse MyndHyve decision 6(e) for an opt-in personal device lane (WhatsApp
   through Baileys, iMessage, Signal): the user's own machine and accounts only,
   never operator numbers, risk shown at setup, business WhatsApp stays official.
3. Start wave 1 now.
4. Channel turn scope (ADR 1042 D9): "Owner full, others narrow". The owner's own
   linked account gets full tools. Approved outsiders, groups and relay contacts
   get only reviewed read tools (none today), with no memory. All channel text is
   fenced as untrusted.
5. Relay contact approvals (ADR 1043 D9, 2026-11-04): "Per-device, owner
   approves". The device's owner approves each contact; a stranger is held pending
   and never sent an automatic pairing message.
6. Relay delivery-log retention (ADR 1043 RELAY-LOG-RETENTION-1, 2026-11-05): ship
   the 7-day window, and let the first sweep delete the older production rows.

Every new surface ships off by default. Accounts, secrets, spend and production
enables stay the user's decision, recorded in each phase's ADR.

| Wave | Phase | Scope | ADR | Needs from the user | State |
|---|---|---|---|---|---|
| 1 | P0 | Channel core: provider registry entries (Telegram, Discord, WhatsApp via Twilio), sender pairing, reply transport, inbound dedup, per-connection rate limit, ingress into main chat, channels settings page, Teams provider fix | [1042](docs/adr/1042-channel-core-ingress-and-replies.md) | nothing | merged #5543 (b595fda72) and #5558 (df995f5bc, the settings page), deployed OFF |
| 1 | P5 | SKILL.md import into the signed marketplace; scripts refused or sandboxed | [1044](docs/adr/1044-skill-md-import.md) | nothing | deployed OFF 2026-11-03 (#5530, 94422afb8) |
| 1 | P6 | MCP and A2A server hardening (A2A auth, tenant binding, rate limit, stubs), then production enable | [1045](docs/adr/1045-mcp-a2a-server-hardening.md) | the production enable | LIVE 2026-11-03 (#5531, #5552) |
| 2 | P1 | Device relay to production: token lifecycle, offline marking, reconnect and watchdog, outbound retries, batching, typing, installer, live checks | [1043](docs/adr/1043-device-relay-production.md) | nothing (each user links their own accounts) | server LIVE: #5567 (a93b7d443) and P1b #5573 (4df908ae4, live 3c1ebe770, 2026-11-05); client `@openwop/cli` 2.0.0 published 2026-11-04; delivery-log retention #5589 LIVE (aaf127ac1, 2026-11-05); live check per channel waits on the user's accounts |
| 2 | P2a | Telegram two-way | extends 0175 | a Telegram bot token | planned |
| 2 | P2b | Slack conversational replies | extends 0175 | a Slack app | planned |
| 2 | P2c | WhatsApp two-way customer service (official) | extends 0394 | a Meta WhatsApp Business account or Twilio sender | planned |
| 3 | P2d | Discord free-text with a gateway worker | extends 0175 | a Discord app; approve an always-on worker | planned |
| 3 | P2e | Teams bot | extends 0198 | an Azure Bot and Teams app | planned |
| 3 | P2f | Google Chat | new | a Google Chat app | planned |
| 3 | P3 | Computer use: hosted remote CDP and the user's own Chrome through the relay | amends 0418 | a hosted browser provider and its spend | planned |
| 3 | P4 | Phone calls (Twilio Calls, TwiML, Media Streams into realtime voice), filling `ctx.voice` | new; RFC 0101 check | Twilio voice numbers and per-minute spend | planned |
| 4 | P7 | Signed desktop app that hosts the relay; iOS node with TestFlight | amends 0181 | Apple Developer account; Windows signing certificate | planned |

**Out of scope.** Running personal-messenger bridges in the cloud (ADR 1041
alternatives), and adopting OpenClaw itself as the gateway.

## CMS site studio program (ADRs 1361–1370)

A net-new program (not a MyndHyve port), planned 2026-12-23 from the refreshed CMS market
study and gap analysis (PR #7489). First customer: a small marketing team and its agency.
It extends the one CMS; no second store, chat or workflow engine. Umbrella:
[ADR 1361](docs/adr/1361-cms-site-studio-program.md). Each row says what is built; the ADR has the detail. No RFC.

| Phase | ADR | Child | Toggle id | Depends on | Pack slug | Status |
|---|---|---|---|---|---|---|
| 0 | [1361](docs/adr/1361-cms-site-studio-program.md) D6 | Five defect fixes, first the draft that overwrites newer live edits | — | — | — | 🟢 Built |
| 1 | [1362](docs/adr/1362-one-site-renderer.md) | One site renderer | `custom-domains.designed-pages` (existing) | — | — | 🟢 Built |
| 1 | [1363](docs/adr/1363-site-styles.md) | Site styles | `custom-domains.designed-pages` (existing) | 1362 | — | 🟢 Built |
| 1 | [1364](docs/adr/1364-on-page-editing.md) | On-page editing | `cms-inline-editing` | 1362 | — | 🟢 Built |
| 1 | [1365](docs/adr/1365-composed-components-and-design-limits.md) | Composed components and design limits | `cms-components` | 1363, 1364, 1046 | `feature.cms.nodes` | 🟢 Built |
| 1 | [1370](docs/adr/1370-site-delivery-speed.md) | Delivery: fresh, light, measured | — | — | — | 🟢 Implemented |
| 2 | [1366](docs/adr/1366-site-releases.md) | Site releases | `cms-site-releases` | 1370 P1, 1321 P5 | `feature.cms.nodes` | 🟡 P1–P6 built; shared sections, SEO and menus as items wait for drafts of their own |
| 2 | [1367](docs/adr/1367-collection-content-on-pages.md) | Collection content on pages | `entities` (existing) | 1362, 0653 | `feature.entities.nodes` | 🟡 Built, except `blocks` for authors (P4) |
| 3 | [1368](docs/adr/1368-assistant-on-the-open-page.md) | Assistant on the open page | `cms-page-assistant` | 1364 | `vendor.openwop-app.cms.agents` | 🟢 Built |
| 3 | [1369](docs/adr/1369-content-workflow-packs.md) | Content workflow packs | — | 1366, 1368, 1316 | `feature.cms.nodes`, `vendor.openwop-app.workflows.cms` | 🟢 Built |

## Reviewed film playback — ADR 1162 (2026-11-25)

Films extends rehearsal with explicit saved-take review, immutable audience-safe
automatic playback and source-authorized links. Shared stage/clock and existing
Documents/CAS own it; no new pack, feature toggle or protocol. Implementation and
remote exact-tree qualification are in progress; public release, audio and
rendered delivery remain separate.
