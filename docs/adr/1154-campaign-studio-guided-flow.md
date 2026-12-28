# ADR 1154 — Campaign Studio guided flow

Status: implemented (2026-12-23; every phase built and live, the last in #7363 at d90517b38b; see "Implemented" under the implementation record. the follow-up questions were closed the same day, see the 2026-12-23 correction)

Date: 2026-11-20. Extends `campaigns` (ADR 0200) and `campaign-orchestration`
(ADRs 0158, 0941, 0960). Source: an in-conversation design, drawn at
https://claude.ai/artifact/66y1rAStDwhP6rwMp5erp6 and reviewed with `/plan`,
`/architect` (track A, options mode) and `/feature-refinement`. Net-new; not a
port. Host extension only: **no RFC**.

## Context

Campaign Studio is nine toggled features and about twenty screens. A marketer
has to know which screen holds which part of the work, and nothing tells them
what comes next.

Measured on `origin/main` at `155d2fd85c` (frontend paths under
`frontend/react/src/`, backend under `backend/typescript/src/`):

- **The single console is off by default.** The `campaigns` toggle is `off`, so
  the Marketing nav group shows up to twelve separate entries. With it on, the
  console opens on its first tab, Operations (`hubTab.order` 0 in
  `features/campaign-ops/routes.tsx`).
- **There is no campaign home.** `CampaignStudioHubPage.tsx` owns no data and
  renders six tabs. `CampaignDetailPage.tsx` is one scroll of about eleven
  sections. Opening a campaign leaves the hub, and "back" goes to `/campaigns`.
- **Nothing computes a campaign's position.** `CampaignStatus` is
  `draft|active|paused|completed|archived`, written by exactly one caller, the
  `PATCH` in `features/campaign-orchestration/routes.ts`. No node or service
  moves it. The only "what is missing" checklist, `runPreflight`
  (`features/campaign-autopilot/preflight.ts`), is reachable only through a
  route that needs the default-off `campaign-autopilot` toggle.
- **Links between screens point at the wrong place.** The brief's "Finalized"
  chip goes to the campaign list, not the campaign. Launch state sends creative
  briefs to `/documents`. The brief's knowledge field links to `/kb`, an
  admin-tier page a marketer cannot open.
- **The trackers do not record this.** `docs/steward/UX_UPGRADE-campaigns.md`
  grades the hub's information architecture A, and no tracker names the
  cross-screen flow as a gap.

The work itself is already orchestrated. `campaign-studio.campaign-orchestration`
runs validate → kernel → gate → five channel child runs → production plan →
consistency → finalize, and every run carries the ADR 0941 run tag and is in the
per-campaign run index. The problem is presentation and a few missing links
between records, not a missing engine.

## Decision

Campaign Studio becomes **one nav entry, one home, and one path every campaign
follows**: Brief → Plan → Create → Review → Launch → Measure.

### D1 — The step is derived, never stored

A campaign's step and next action are a **server-side read** folded from records
the existing chains already write. There is no `stage` field, no transition
table and no new driver. The executor, the chain packs, the approval gates and
the run tag stay the only things that move a campaign forward.

`CampaignStatus` stays a stored field. It is changed by hand, or by a node in a
launch run. A read never writes it.

### D2 — What each step reads

| Step | Meaning | Existing owner it reads |
|---|---|---|
| Brief | Who, what and the core message | `CampaignBrief.status`, `validateBrief`, `setupOf`, the kernel and its review; chain `campaign-studio.messaging-kernel` |
| Plan | The plan canvas, production plan, goal and media budget | `campaign.goal`, `productionPlanId`, plan links (`listPlansForCampaign`), `planBudget` |
| Create | Each enabled channel's draft | channel child runs from the run index; the stored channel outcome (D4) |
| Review | Everything waiting on a person | open interrupts on tagged runs, pending approvals with a campaign id (D5), open review windows (`listOpenVetoes`) |
| Launch | Ready to go live, and what went live | preflight (D6), the ads dispatch ledger, the stored channel outcome, `campaign.status` |
| Measure | Results and suggested moves | `listRecords(…, campaignId)`, `kpiSummary`, budget, anomalies, reallocation plans (D7) |

"Plan" keeps the ADR 0941 D8 meaning: the step centres on the plan canvas. When
`campaign-studio` (the canvas feature) is off, the canvas part of the step reads
as unavailable and the rest still works.

Create is driven by `campaign.channels`, not a fixed list of five, so a channel
added later (ADR 1126 film) appears without a change here.

Every section of the read returns `ok`, `unknown` or `unavailable`, the way
`readCampaignLinks` already does. A section that cannot be read is shown as
unknown. It is never shown as not started or as done.

### D3 — A campaign exists from the first click

"New campaign" creates the brief and its draft `MarketingCampaign` together, so
the workspace has one id from the start. Today the row appears only when a run
starts (`ensureDraftCampaign`) or on finalize. Briefs that predate this have no
campaign; the home read lists them at the Brief step and the row is created when
one is opened. No backfill migration.

Brief-step runs (`messaging-kernel`, `market-intel`) are stamped with the run tag
through `stampCampaignRun`, role `brief`, when the brief has a campaign. They
then appear in the run index like every other campaign run.

### D4 — A channel's outcome is written by its chain

Whether a channel draft was approved, rejected or published is not stored today.
It exists only as an interrupt resolution and run events, and the command
snapshot folds events for live runs only.

Each channel chain gains a step after its gate that records the outcome through
a new op on `ctx.features['campaign-orchestration']`. The campaign row gains
`channelState`, keyed by channel: `{runId, state, at}` where `state` is
`drafting|awaiting-review|approved|rejected|published`. The write is keyed by
run id and channel, so a replay or fork writes nothing new. This is the same
shape as `finalize` and `attachAssets`: a node in the run writes host state
through the feature surface.

Campaigns whose channels ran before this have no `channelState`. Their Create
and Review steps read `unknown` until a channel is run again.

> **Correction, 2026-11-27 (the chain step).** Three things differ from the text
> above, each because of what the chains and the executor are.
> - **The node is in the channel pack**, `feature.campaign-channels.nodes.record-outcome`,
>   not in `feature.campaign-orchestration.nodes`. A node of the orchestration
>   pack requires the orchestration feature at run admission, and a channel
>   chain must still run with orchestration off. The channel pack already reads
>   the orchestration surface as optional. With orchestration off, or in a run
>   that is not a campaign run, the node records nothing and succeeds.
> - **A chain notes two states**: `awaiting-review` once a draft exists (a step
>   beside the approval, feeding nothing into it, so the approval card is
>   unchanged) and `approved` after the post-approval step has created the draft
>   in its tool. `published` is left for D8, when something goes live.
>   The first note feeds the second. A node with no outgoing edge is a
>   terminal, and a run with any completed terminal ends `completed`
>   (`inspectDisposition`), so a terminal first note would have let a rejected
>   draft's run end `completed`. The checks caught exactly that.
> - **A chain cannot note `rejected`.** A rejected `core.approvalGate` fails the
>   run, and a chain has no step that runs after a failure. So the read does
>   two things. The fold treats `awaiting-review` as a waiting decision only
>   while a review is in fact waiting; with none waiting the step is in
>   progress. And the per-campaign detail checks each unsettled note against its
>   own run (one point read per channel) and names the channels whose run ended:
>   `rejected` when the run failed with `approval_rejected`, `stopped` otherwise.
>   The home list does not make that read, so it shows such a campaign as in
>   progress, and the `redo-rejected` next action is not reached from a chain.

> **CORRECTED 2026-12-26 — a rejected draft is now recorded (D4).** `rejected` was in the
> closed set of channel states and nothing wrote it: a rejected gate fails its run, and a
> chain has no step after a failure. So Create never said "Redo the rejected drafts", and
> the launch plan reported the channel as waiting for review. The host now records it from
> the run-end seam (`channelRejection.ts` `onChannelRunTerminal`), on the channel whose
> newest run ended that way. The seam is best effort and older rejections predate it, so
> the campaign page, the home list, the chat status tool and the launch plan read channel
> state through one helper (`withRejectedChannels`) that asks the run itself. It writes
> nothing, and while any review waits on the campaign it reads no run, so the home and the
> page still agree.

### D5 — Approvals carry the campaign

`ReviewRequest` gains an optional `campaignId`, and `listReviews` gains a
`campaignId` filter. `creative-publish-review` stores the id it already checks;
`campaign-spend` stores it beside `briefId`. Access is unchanged: the filter
narrows what the caller could already see.

There is no second inbox. `/inbox` stays the one queue. The home's "Needs you"
list and the Review step are filtered views of it, and a gate is resolved with
the existing interrupt card.

### D6 — Preflight moves down one package

The pure checks in `runPreflight` move into `campaign-orchestration`, with a
read route under that toggle. `campaign-autopilot` imports them, which keeps the
existing import direction (autopilot already imports orchestration). The launch
action stays behind `campaign-autopilot`.

> **Correction, 2026-11-21 (P1).** The preflight was the only autopilot code
> that imported `campaign-brief`, so moving it left autopilot's declared
> `dependsOn: campaign-brief` with no import behind it, which ADR 0439's
> parity test refuses. The brief is now a `recommends` on `campaign-autopilot`,
> as it already is on `campaign-orchestration`. The effect: a workspace can turn
> the brief feature off while autopilot stays on. Autopilot still refuses a
> campaign with no brief (`brief_missing`).

### D7 — Results filter by campaign

`GET /anomalies`, `/overview`, `/attribution` and `/reallocations` in
`campaign-intel` gain an optional `campaignId`, joined with the existing
`campaignJoinKey`.

### D8 — Launch is a run

"Launch campaign" starts a chain run. It adds a `launch` stage to
`AUTOPILOT_STAGES` beside `drafts`: activate the paused ad dispatches through
the existing spend gate, publish each approved draft through its channel's
publish step, then set `status: 'active'`. No route fans out publishes itself.

This depends on publishing an approved channel draft, which is on
`feat/channel-publish-after-approval` and not on `main`. Until it lands, the
Launch step ships as preflight plus an honest launch state. Social posts never
publish (ADR 0953); the step says they are handed to the user.

> **Correction, 2026-11-27 (D8 built).** Three parts of D8 did not survive the
> code read.
>
> - **There is no publish step to call, and a run may not publish or send.**
>   Every channel chain already runs its post-approval step inside the channel
>   run, and each one makes a draft: a draft CMS page, draft email campaigns,
>   PAUSED platform ad objects, managed creative briefs, a social calendar
>   document. The cms and email surfaces deliberately let a run draft and
>   submit, never publish or send (`cms/surface.ts`, `email/surface.ts`). So
>   launch publishes and sends **through the review a person decides**:
>   `launch-pages` submits each drafted landing page for review (in the CMS,
>   approving a submitted page publishes it), and `launch-emails` submits each
>   draft email campaign for send review marked `sendOnApproval`. That flag is
>   new (user decision, 2026-11-27: "Launch should also publish landing pages
>   and send emails"): approving such a review also sends the campaign, through
>   the same `assertSendAllowed` → brokered connection → `sendCampaign` path as
>   the Send button, under the approver's own connection. The flag is part of
>   the review digest and the card says so, so the approver approves a send
>   they were shown. A send that cannot happen leaves the campaign `approved`
>   for a person to send from Email. The run does not wait on these reviews:
>   nothing resumes a run on a content or email decision, and adding that
>   would reverse the same design choice. Social posts stay a document to post
>   (ADR 0953).
> - **Not an `AUTOPILOT_STAGES` entry.** A stage is started by the autopilot
>   spine, and the spine completes as soon as the drafting stage starts, days
>   before any draft is approved. Launch is a person's decision at the Launch
>   step. It is its own chain, `campaign-studio.campaign-launch` (in the
>   autopilot chain pack, 0.3.0), started by `POST
>   …/campaign-autopilot/campaigns/:id/go-live` the way the spine is started:
>   tagged by the one tag writer (role `stage`), one live launch run per
>   campaign, refused typed `launch_not_ready` with its blockers.
> - **Turning ads on is the only spend step, and it is gated twice.** The chain
>   is `launch-check` (read), `launch-ads`, `launch-pages`, `launch-emails`,
>   then `mark-active`.
>   `launch-ads` calls `ctx.ads.setDeliveryStatus(active)`, which the adapter
>   gates as `ads.launch`: caps first, then the spend approval (approval by
>   default). The run waits on that approval. The live status writer is still
>   not sandbox-verified, so today every ad reads `unsupported` and stays
>   paused, and the step reports it (`notActivated`). A refusal or failure fails
>   the step, so the campaign is not marked active. `mark-active` is the only
>   writer of `status: 'active'` besides the status menu, and the surface allows
>   it only from the launch run.
>
> A channel no run has recorded (D4) does not block: the plan cannot tell it
> from an approved one, so it shows as `unknown`. D4's `published` state is
> still unwritten, because publishing happens at a review, not in the run. The
> frontend (the Launch step's button and plan) lands after P5.

### D9 — Routes, navigation and the toggle

- Workspace routes are `/campaign-studio/campaigns/:campaignId/:step`, with no
  nav entries (ADR 0941 D5: two segments or more).
- `/campaign-studio` renders the home when the sub-toggle `campaigns.guided` is
  on (off by default, tenant-bucketed), and the six tabs when it is off.
- The Library (Brand, Personas, Playbooks, Clients and team, Connections) links
  to the existing pages. Operations and Playbooks are client-scoped, not
  campaign-scoped, so they live there and not on the path.
  > **CORRECTED 2026-12-19 (ADR 1154 P6, user decision "Both"):** Operations was
  > never given that Library link, and neither were Performance and
  > Intelligence. With `campaigns` and `campaigns.guided` on (the production
  > default since 2026-12-01) the hub shows the home instead of the tabs and the
  > standalone nav entries are hidden, so all three pages could be reached only
  > by typing their URL. The audit for P6 step 3 found this and stopped the tab
  > retirement. Each now has a way in where its work is and a Library card:
  > - **Operations:** client requests that wait on the agency (the planner asked
  >   a question, or a change is ready to send) are listed in the home's "Needs
  >   you" and in the campaign's Review step, each opening the request in
  >   Operations (`/campaign-ops?org=&request=`). A change already sent for review
  >   is one of the Review step's own cards: its approval row now carries the
  >   request's campaign (D5). Library card "Client requests".
  > - **Performance:** Measure links "Import results" and "Connect a platform"
  >   (`/campaign-performance?org=&open=import|sync`). Library card "Import and
  >   sync results".
  > - **Intelligence:** Measure links "Budget across all campaigns"
  >   (`/campaign-intelligence?org=`). Library card "Cross-campaign intelligence".
  >
  > The client-request items come through a new keyed seam,
  > `host/campaignAttention.ts` (the sibling of ADR 1246's `campaignResults.ts`),
  > so orchestration imports nothing from campaign-ops. campaign-ops registers the
  > source and decides access with its own predicate (`clientScopeChecker`, which
  > every client route now decides through) at `workspace:write`, the scope
  > answering and sending need: "Needs you" lists what the caller can act on. A
  > source that is off is `unavailable` and one that failed is `failed`; neither
  > reads as "nothing waiting". Each card shows only while its hub route is
  > visible, so the page's toggle stays the gate. Tab retirement (P6 step 3)
  > follows once this is live.
- The six legacy paths stay reachable (ADR 0200), so saved menu overrides
  (ADR 0139) keep working.
- The Campaign Studio nav entry is shown whenever any campaign feature is on,
  not only when `campaigns` is on.
  > **CORRECTED 2026-12-22 (user decision: "ask the architect and review what is
  > the best UX, move it if needed"):** `campaigns` is KEPT, as the menu layout
  > only. Retiring it would take Campaign Studio out of the sellable Marketing
  > bundle (an always-on frontend-only feature cannot sit in a bundle), drop it
  > from distributions that pick Marketing, and delete the stored "off" of every
  > tenant that chose one entry per page. What changed instead:
  > - **ON:** one Campaign Studio entry, shown only while at least one campaign
  >   page is visible (`nav.requiresHubMember: 'campaigns'`, read through the same
  >   `visibleHubRoutes` the home uses). Before, `campaigns` (default ON) showed
  >   the entry in a workspace with every campaign feature off, onto an empty home.
  > - **OFF:** each campaign page has its own Marketing entry, an operator choice.
  > - **A page's own entry hides only while the entry that replaces it is usable**
  >   (visible, not locked by the plan, allowed by authority). Before, on a plan
  >   without Marketing, the locked Campaign Studio entry still hid Operations and
  >   Playbooks, which no bundle sells, so they had no menu entry at all.
  > - **The campaign page is always guided**, whatever `campaigns` says; the
  >   toggle decides only where its breadcrumb leads (the Studio home, or the
  >   campaigns list). Autopilot, an alternative path and not a step (ADR 1246
  >   D5), is on the campaign overview.
  > - **`campaigns.guided` is retired** (user decision 2026-12-20): no default,
  >   and listed in `RETIRED_TOGGLE_IDS`, so its stored overrides are deleted at
  >   boot. Nothing had read it since P6 step 3.
- A shared step-rail primitive is added to `ui/` with its rule in `DESIGN.md`.
  It is presentation only and takes the server's read.

### D10 — Chat

No new chat surface and no new agent. Buttons deep-link the one chat with
`/?agent=`. The Strategist's existing `openwop:campaign-orchestration.status`
tool returns the same read as the route, through one shared helper, and returns
nothing without an acting user. One of the two agents both labelled "Campaign
Strategist" is relabelled.

> **Decided 2026-11-26 (user).** The orchestrator
> (`vendor.openwop-app.campaign-orchestration.agents`) keeps "Campaign
> Strategist". The canvas author (`vendor.openwop-app.campaign-studio.agents`,
> agent `default`) is now "Campaign Planner", pack 1.2.1. Its agent id, prompt
> file name and tools are unchanged, so deep links and saved lineups still
> resolve. `backend/typescript/test/agent-pack-labels-unique.test.ts` refuses a
> shared label across every vendored agent pack.

## Corrections to the design

The canvas was drawn before the mechanisms were read. Three things on it are
wrong and are not built:

- **"Send 3 to Review"** — there is no such transition. A channel's gate opens
  inside its own chain. Review is the list of open gates.
- **Status follows the path** — it does not. See D1.
- **"Everything approved" as a preflight check** — it can only be true where D4
  has recorded an outcome; otherwise it reads unknown.

## Alternatives weighed

| Option | Cost now | Debt it leaves | Verdict |
|---|---|---|---|
| A. Derive the step in the browser from today's endpoints | Smallest | N+1 reads per campaign on the home; the frontend becomes the authority; approvals stay unfilterable | Rejected |
| B. Store a `stage` field with transitions | Medium | A second orchestration beside the executor that drifts from the runs | Rejected (`ARCHITECTURE.md` contract) |
| C. Server-derived read plus write-backs from chain nodes | Largest | None new; closes real record gaps | **Chosen** |

What would change this: if channel outcomes could be recovered from the run
index in bounded reads without D4, D4 would be dropped. Today that needs each
finished run's event log, which is unbounded across runs.

A new `campaign-workspace` feature package was also rejected: the home belongs
to the existing console (`campaigns`) and campaign-scoped work belongs to
`campaign-orchestration` (ADR 0941 D5).

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Extends `campaigns` (home, shell) and `campaign-orchestration` (read, write-back, preflight). Touches `campaign-brief`, `campaign-channels`, `campaign-intel`, `campaign-autopilot` and `host/reviewProjection.ts`. No new package. |
| 2 | Toggle | Sub-toggle `campaigns.guided`, off, tenant. No other new id. |
| 3 | Workflow surface | One new op, `recordChannelOutcome`, on `ctx.features['campaign-orchestration']`. |
| 4 | Node pack | The op's node (in `feature.campaign-channels.nodes`, see the D4 correction); chain pack bumps for `campaign-channels`, `campaign-brief` and `campaign-autopilot`. |
| 5 | Chat | Existing tools; `.status` returns the D1 read. A row in `docs/steward/LLM-EXCHANGE-AUDIT.md`. |
| 6 | Agent pack | None new. One label change. |
| 7 | Public surface | None. |
| 8 | RBAC | Every read through `loadCampaignScoped`; the home read applies it per campaign; `workspace:read` for reads, `workspace:write` for the write-back's route equivalents. |
| 9 | Replay / fork | The write-back is idempotent by `runId` + channel. Nothing reads the toggle inside a run. |
| 10 | Frontend | D9 routes; existing section components re-homed under steps; four-locale i18n; ADR 0941 D8 glossary; the ADR 0926 denylist stays on the ops namespace. |

**RFC verdict:** host extension under `/host/openwop-app/*`. Rides RFC 0013
(chains) and RFC 0118 (parallel dispatch) as today. No capability is advertised.

## Phases

| Phase | What ships | Gate |
|---|---|---|
| P0 | This ADR, the correction notes on ADRs 0200, 0941 and 0960, the ROADMAP and FEATURES rows | Accepted |
| P1 | D3, D4, D5, D6, D7, each with route-level tests | `npm run ci`; backend deploy |
| P2 | `GET …/campaigns/:id/progress` and one aggregated home read; the list uses point reads on campaign and brief rows only; `.status` parity | `npm run ci`; backend deploy |
| P3 | `campaigns.guided`, the step rail, the workspace routes and overview; existing sections re-homed unchanged | frontend build; frontend deploy after P2 |
| P4 | Home (Needs you, campaigns, Library); nav entry rule; wrong-target links; knowledge "Manage" link shown to admins only; label unification; the guided tour updated for both modes | frontend build |
| P5 | Step depth: Brief section nav, Create board, Review with interrupt cards, Measure with approve in place, Launch preflight, then D8 | D8 waits on channel publish |
| P6 | Sub-toggle on for the demo; acceptance pass in a browser; make it the default; retire the tabs and re-pin their tests; mark this ADR implemented | acceptance pass |

P1–P2 and P3 can run in parallel once the shape of the P2 read is fixed.

### Implementation record

| Decision | Built in P1 (2026-11-21) | Still owed |
|---|---|---|
| D3 | `POST …/campaign-studio/campaigns` creates a brief and its draft campaign together; `POST …/campaigns/for-brief` creates or returns the campaign for an existing brief; brief research runs carry the campaign run tag with role `brief`. The existing brief route is unchanged. | — |
| D4 | `channelState` on the campaign row; `recordChannelOutcome` on the workflow surface. The campaign and run id come from the run tag only, never from an argument; the same run and state writes nothing. | Built 2026-11-27, after channel publish landed (#6200): the `record-outcome` node and two steps in each of the five channel chains. See the correction under D4. `published` waits for D8. |
| D5 | `campaignId` on `ReviewRequest`; `GET /reviews?campaignId=`. A workflow gate takes its id from the run tag. `creative-publish-review` stores it. A `campaign-spend` approval stores it when a campaign run's policy asked for it, or when a reallocation plan was made for one campaign (added 2026-11-21; a label only, never part of the spend key). | A `campaign-spend` approval raised outside a campaign run (the threshold gate, brand compliance, audience upload) carries none: that code knows only the brief. |
| D6 | `runPreflight` lives in `campaign-orchestration`; `GET …/campaigns/:id/preflight` works with autopilot off; autopilot re-exports it. See the correction under D6. | — |
| D7 | `campaignId` on `/anomalies`, `/overview` and `/reallocations`. On `/attribution` it keeps only that campaign's row, after the whole client's join (added 2026-11-21); the client-level sections are unchanged. | — |

Tests: `backend/typescript/test/adr1154-p1-campaign-records.test.ts` (15 route-level
cases). Sabotage-witnessed red on four mechanisms: the review filter, the run-tag
read, the overview filter and the same-run no-op.

**P2 (built 2026-11-21).** `campaign-orchestration/progress.ts` holds the pure
fold (`foldProgress`) and the per-campaign detail read. Two routes use it:
`GET …/campaigns/:campaignId/progress` and `GET …/home`. The status tool returns
the same fold for a `campaignId`. The current step depends only on the campaign
row, the brief row and the count of waiting reviews, so the home list and the
workspace read cannot disagree. Detail sections (launch checklist, plan links,
review windows, run count) read `ok`, `unknown` or `unavailable` and never
change a step. Measure detail stays with the campaign-intel routes.

Until a channel chain calls `recordChannelOutcome` (owed from D4), the Create
step reads `not-started` for a draft campaign and `unknown` for a finalized one.

**D4 chain step (built 2026-11-27).** Node pack `feature.campaign-channels.nodes`
1.21.0 adds `record-outcome`; chain pack `campaign-channels` 1.6.0 calls it twice
in each channel chain. `progress.ts` gains the `channelRuns` detail and the
waiting rule in the fold. A campaign whose channels ran before this still reads
`unknown` or `not-started` on Create until a channel runs again.

Tests: the node cases in `adr1154-p1-campaign-records.test.ts`, the notes in
`campaign-channels-publish-after-approval.test.ts` (each chain, approve, reject
and skipped), the chain shape in `campaign-channels.test.ts`, and the fold and
detail cases in `adr1154-p2-campaign-progress.test.ts`.

Tests: `backend/typescript/test/adr1154-p2-campaign-progress.test.ts` (13 cases).
Sabotage-witnessed red on four mechanisms: the other-client brief rule, the
`unknown` state for a finalized campaign, the per-campaign waiting count on the
route, and the same count in the status tool.

**P3 (built 2026-11-22).** The sub-toggle `campaigns.guided` (default OFF, bucket
`tenant`) is declared in the `campaigns` feature. The campaign page shows the
guided flow only when both `campaigns` and `campaigns.guided` are on; with
either off the page is unchanged and reads no progress.

- **Step rail.** `ui/StepRail.tsx` is a named `nav` holding an ordered list of
  links. It is not a tablist: each step has its own address, the current one
  carries `aria-current="step"`, and each link says its state in words. The rule
  is in `DESIGN.md`.
- **Routes.** `/campaign-studio/campaigns/:campaignId/:step` beside the existing
  campaign route. An unknown step segment shows the overview.
- **Page.** `CampaignDetailPage` reads `GET …/campaigns/:id/progress` through
  `progressClient.ts`. The overview shows the rail and a "Next" link to the
  current step, or to Review when a decision is waiting. A step address shows
  only that step's sections. The existing sections are re-homed, not rewritten.
  A failed progress read is a failure with a retry, never an empty rail, and a
  step the server calls `unknown` is drawn as unknown.

Tests: `ui/__tests__/StepRail.test.tsx` (4 cases) and
`features/campaign-orchestration/__tests__/campaignGuidedFlow.test.tsx` (6 cases).
Sabotage-witnessed red on three mechanisms: the current-step mark, the
two-toggle rule and the step-only sections.

Not in P3: the home, the nav entry rule and the tour (P4); no browser pass yet
(P6).

**P4 (built 2026-11-22).** Behind the same sub-toggle. With `campaigns.guided`
and `campaign-orchestration` both on, `/campaign-studio` is the home and not six
tabs:

- **The home** (`features/campaigns/CampaignStudioHome.tsx`) is one read,
  `getCampaignHome`. It shows what needs the user (linked to Review, with the
  inbox link), each campaign on its six steps with the server's states and a
  Next link, briefs that have no campaign yet, and the Library. A section the
  server calls `unknown` is drawn as a failure with a retry, and a failed read is
  a failure, never an empty home.
- **The Library** is projected from the same hub routes the tabs are, plus Brand,
  Clients and team, Connections, and Personas (a tab of the brief page, linked as
  `/campaign-brief?tab=personas` when that page is one of the hub's routes).
- **Wrong-target links.** The brief's "Finalized" chip opens the campaign. The
  brief's knowledge "Manage" link is shown to admins only. On Launch, creative
  briefs open the Creative Briefs page, where an approved draft becomes managed
  briefs (ADR 1020 D14), and carry no link when that feature is off. Social
  posts still open Documents; which surface holds them was not re-read here.
- **The tour runs in both modes.** Its three brief steps now run on
  `/campaign-brief`, the brief's own page, which has the form whether
  `/campaign-studio` is the hub or the home. Its last step targets the Campaigns
  tab in the hub and the campaigns list on the home. Cost: the recorder no longer
  maps a click on the brief form inside the hub's first tab to these actions.

Tests: `features/campaigns/__tests__/campaignStudioHome.test.tsx`,
`features/campaign-brief/__tests__/knowledgeBinding.test.tsx`, the launch case
in `campaignGuidedFlow.test.tsx`, and the both-modes block in
`walkthroughs/__tests__/walkthroughCoverage.test.ts`.

> **Correction (P4, 2026-11-22) — two P4 parts moved.**
> - **The nav entry rule moves to P6.** D9 says the entry shows whenever any
>   campaign feature is on. Today the entry is gated on `campaigns` alone, and
>   with `campaigns` off each campaign feature keeps its own Marketing entry
>   (ADR 0200, `hiddenWhenFeature`). Showing the hub entry beside those would
>   list every campaign feature twice. The rule only makes sense once the hub is
>   the default and the standalone entries retire, which is P6, where the pinned
>   hub tests change on purpose.
> - **The agent label (D10) is not in P4.** Two agent packs label their agent
>   "Campaign Strategist" (`vendor.openwop-app.campaign-orchestration.agents`
>   and `vendor.openwop-app.campaign-studio.agents`). Which one keeps the name is
>   still the open question below, and the change is a pack edit, not a frontend
>   one. It ships as its own change once that is answered.

Not in P4: no browser pass yet (P6).

**P5, the step panels (built 2026-11-27).** Behind the same sub-toggle; no
backend change. Each step address draws its own panel from the progress read:

- **Review** (`CampaignReviewsSection.tsx`): the review queue filtered by
  campaign (`GET …/reviews?campaignId=`, D5) on the shared `ReviewCard`, decided
  through the shared review store, as the inbox and the board lane do. After a
  decision the list and the campaign's steps are read again. Loading, a failed
  read and "nothing is waiting" are each said.
- **Create** (`CreateBoard`): one row per enabled channel with the state its
  chain recorded (D4), a link to Review for a waiting draft and to the run. A
  run that ended before approval (`detail.channelRuns`) shows `Rejected` or
  `Stopped before approval` in place of the stale state. The field is optional,
  so the board also draws against a server that predates it.
- **Launch** (`PreflightChecklist`): the D6 checklist from the progress read,
  shown when the autopilot section is not on the page. Autopilot draws the same
  checklist beside its launch action, so the two are never shown together.
- **Brief** (`BriefStepLinks`): what the brief still lacks, each item linked to
  its section of the brief page. The brief page now focuses a section named in
  the URL hash (`#product`, `#audience`, `#channels`, `#messaging`).
- **Measure**: the reallocation plans panel takes a `campaignId` (D7) and shows
  only this campaign's plans, with its existing approve action.

Tests: `features/campaign-orchestration/__tests__/campaignStepDepth.test.tsx`.

Not in P5 yet: D8 (launch as a run). No browser pass yet (P6).

> **CORRECTED 2026-12-14 (ADR 1246 D3, user decision):** the Create board no
> longer only links to runs and Review. A channel that has not started gets
> **Generate**, which starts that channel's existing chain with the campaign run
> tag through the normal run-start lane (write access + autonomy policy). No
> new orchestration. The design's "Send N to Review" is not built: the chains
> already put drafts up for review, so each card shows "N waiting in Review"
> (ADR 1246 D4).

### D8 backend (2026-11-27)

| Part | Where | Test |
|---|---|---|
| Launch plan, go-live start | `features/campaign-autopilot/golive.ts`, `routes.ts` (`GET …/launch-plan`, `POST …/go-live`) | `adr1154-d8-launch-run.test.ts` |
| Surface ops `launchPlan`, `markLaunched` | `features/campaign-autopilot/surface.ts` | same |
| Nodes `launch-check`, `launch-ads`, `launch-pages`, `launch-emails`, `mark-active` | `feature.campaign-autopilot.nodes` 1.3.0 | same |
| Surface reads `cms.listPagesCreatedBy`, `email.listCampaignEmails`; `autopilot.campaignRunIds` | `cms/surface.ts`, `email/surface.ts`, `campaign-autopilot/surface.ts` | same |
| Send on approval (`emailSend.sendOnApproval`, in the review digest) | `email/sendApproval.ts`, `EmailSendReviewContext.tsx` | `adr1154-d8-email-send-on-approval.test.ts` |
| Chain `campaign-studio.campaign-launch` | `core.openwop.workflows.campaign-autopilot` 0.3.0 | same |
| Action classes (`launch-ads` is `ads.launch`) | `host/autonomyPolicy/actionClasses.ts` | same |

Not in it: the Launch step's frontend (after P5), and a run that waits on the
page and email reviews (see the D8 correction).

#### Correction 2026-12-04 — the first browser pass (production)

A walkthrough on app.openwop.dev (Campaign Studio QA-CC workspace,
`campaigns.guided` set to Beta host-wide that day by the user's decision) took
one new campaign from Brief to Review. It found five defects; four are fixed
here and the fifth by the D8 backend (#6486).

| # | What the pass saw | Cause | Fix |
|---|---|---|---|
| 1 | The Brief step stayed "In progress" with "Confirm the brief", and no screen could confirm one | `briefStep` waits for `status: 'confirmed'`; only seeds and API callers ever set it | The brief page offers **Confirm brief** when the step's rule is otherwise met (validated, a current approved kernel, none waiting, no unsaved edits). It confirms through the existing update path, which pins the confirmed revision. The step links to it (`#confirm`). **Decision:** finalizing does NOT count as confirming. Confirming is the one explicit act that pins the approved revision, and a finalized brief can still be edited back to draft. |
| 2 | "Approve the message" opened a Brief step with nothing to approve | The kernel's approval was drawn only in the inbox and the chat | While the Brief step needs a decision, it draws the same review cards the Review step draws (`CampaignReviewsSection`) |
| 3 | The approval card's Preview, on the Review step and in chat, read "Linked artifact: <id>" | A gate review's only asset is its gate-preview binding, with no content, and `ReviewCard` previewed assets only | `ReviewCard` renders `GateEvidence` (the inbox card's component) for an artifact-only review, in place of the blind Preview (ADR 0600 §2: one component) |
| 4 | A campaign finalized minutes earlier showed "drafts were made before drafts were recorded" on Create | `createStep` treated *any* finalized campaign with no outcome as predating D4, and finalizing is how every campaign is made | Unknown only when finalized before `CHANNEL_OUTCOMES_RECORDED_SINCE` (2026-12-01T12:00Z; D4 reached main 2026-11-30T18:51Z via #6308, and that night's deploy shipped it). It is a constant, so the fold stays pure. |
| 5 | Go live: "The launch plan could not be loaded." | The D8 frontend (`7968eab61a`) shipped before its backend: no `/launch-plan` or `/go-live` route exists on main | **Fixed by the D8 backend (PR #6486), merged into this branch** — the `/launch-plan` and `/go-live` routes above. |
| 6 | (Found 2026-12-05, once #6637 let the Brief step finish on production.) "Set the goal" opened a Plan step with no way to set one, so Plan could not finish | `planStep` needs `campaign.goal`; the campaign PATCH accepted `goal` (ADR 0941 D2b, `parseCampaignGoal`) and no screen sent it | The Plan step draws a **Campaign goal** panel (`CampaignGoalSection.tsx`): metric from the closed `CAMPAIGN_GOAL_METRICS` (pinned to the backend `GOAL_METRICS`), target and optional date, sent on the same `updateCampaign` PATCH; an edit keeps an existing media budget and guardrails, and Clear sends `null`. "Set the goal" links to `#goal`. Test: `campaign-orchestration/__tests__/campaignGoalSection.test.tsx`, and the Plan case in `campaignStepDepth.test.tsx`. |

Tests: `backend/typescript/test/adr1154-p2-campaign-progress.test.ts` (D4
zero-runs case and its boundary),
`frontend/react/src/features/campaign-brief/__tests__/briefConfirm.test.tsx`,
`frontend/react/src/features/campaign-orchestration/__tests__/campaignStepDepth.test.tsx`
(the Brief confirm link and in-place approval), and
`frontend/react/src/chat/reviews/__tests__/reviewCardGateArtifact.test.tsx`.

#### P6 pilot walk (production, 2026-12-10)

The P6 acceptance pass, on app.openwop.dev at `1de9b912fb` (#6645 and #6644
live), in the user's workspace with `campaigns` and `campaigns.guided` already
on. It walked Brief → Measure with a new campaign, a brief with no campaign and
the 2026-12-04 test campaign, which it launched (no ads, so nothing was sent or
spent).

Passed: "Start a brief" creates the brief and its draft campaign together and
opens the Brief step (D3); opening a campaign-less brief creates its campaign;
the Brief step's missing list names each item once; Launch refuses a thin brief
("Still needed: Brief is complete", the D8 preflight blocker); the Plan step's
goal panel (defect 6); the launch run marked the campaign active, and progress
read Launch done, Measure in progress, Review done once Create was done.

Two gaps:

| # | What the pass saw | Cause | Fix |
|---|---|---|---|
| 7 | After **Launch campaign**, the page kept "Draft" and Launch "Not started" until a reload, though the server already read the campaign active | `GoLiveSection`'s `onStarted` re-read progress once, when the run *started* | While a launch run is settling, the page re-reads progress every 3 s (at most 2 min) and stops once Launch is done or waits on a person; the existing status re-read then fixes the header. Test: the two launch cases in `campaignGuidedFlow.test.tsx`. |
| 8 | Measure on a live campaign showed only the team ledger | The step's results panel is the reallocation plans list, which needs `campaign-intel` (off in production); and no panel shows the campaign's results at all, though D7's filtered reads exist | **Open, decided 2026-12-10 not to block P6** (the user chose to record it). See the open question below. |

#### P6 step 3 — the tabs retired (2026-12-20)

Once every tab's work had a way in from the guided flow (the D9 correction, #7160
and #7159, live 2026-12-20), the six tabs were retired:

| Part | Where | Test |
|---|---|---|
| `/campaign-studio` is always the home when `campaign-orchestration` is on; no tabs, no lazy panel | `features/campaigns/CampaignStudioHubPage.tsx` | `campaignStudioHome.test.tsx` (the orchestration-on case) |
| With `campaign-orchestration` off there is no campaign list: the page says why and lists every campaign page that is on, ahead of the Library, so the briefs page still has a way in | same; `HomeLibrary` extracted from `CampaignStudioHome.tsx` | the orchestration-off case |
| An old `?tab=<id>` link opens that tab's own page with the rest of its query; the embedded brief page's `section` becomes its standalone `tab` (CC-HUB-1) | `oldTabTarget` in the hub page | the old-link case |
| The campaign page's guided flow follows `campaigns` alone; `campaigns.guided` is read nowhere | `CampaignDetailPage.tsx` | `campaignGuidedFlow.test.tsx` (the console-toggle case) |
| The hub left the ADR 0715 panel-boundary population, with a case that it renders no lazy panel | `hubPanelErrorBoundary.test.tsx` | same |
| The e2e hub boundary spec no longer lists the campaigns hub | `e2e/hub-suspense.spec.ts` | — |

Each old tab's page keeps its path (the D9 rule, ADR 0200). Briefs and Campaigns
are the home itself; Playbooks, Operations, Performance and Intelligence are
Library cards and links where their work is.

**Not done here, and why (open questions below):**

- **The nav entry rule.** D9 says the Campaign Studio entry shows whenever any
  campaign feature is on, and the P4 correction moved that rule, with retiring the
  standalone entries, to P6. Doing it leaves the `campaigns` toggle with nothing to
  decide, and `campaigns` is a feature of the sellable Marketing bundle
  (`distributions/bundles.json`). Retiring it, or keeping "console off ⇒ one menu
  entry per campaign page" as an operator choice, is a product decision, so the
  standalone entries (shown only with `campaigns` off) stay for now.
- **`campaigns.guided` itself.** It decides nothing now; its label says "retired".
  Removing it means adding it to `RETIRED_TOGGLE_IDS`, which deletes every stored
  override of it at boot. Left for that decision.

#### P6, the toggles (2026-12-22)

| Part | Where | Test |
|---|---|---|
| The Campaign Studio entry shows only while a campaign page is visible | `nav.requiresHubMember` in `chrome/featureTypes.ts`, read in `chrome/navConfig/resolveNav.ts`; set in `features/campaigns/routes.tsx` | `resolveNav.test.ts` (requiresHubMember), `adr0200-campaign-hub.test.ts` (no campaign page on) |
| A page's own entry hides only while its replacing entry is usable (visible, not locked, allowed) | `resolveNav.ts` (`locked` input, `subsumed`); `NavConfigProvider.tsx` passes `useFeatureLocked` | `resolveNav.test.ts` (locked, authority), `adr0200-campaign-hub.test.ts` (a plan without Marketing) |
| The campaign page is always guided; the breadcrumb leads to the Studio home or the campaigns list; Autopilot on the overview | `features/campaign-orchestration/CampaignDetailPage.tsx` | `campaignGuidedFlow.test.tsx`, `campaignStepDepth.test.tsx` |
| `campaigns.guided` retired; `campaigns` describes the menu layout | `features/campaigns/feature.ts`, `features/index.ts` | `adr1154-p2-campaign-progress.test.ts` (retired case) |

#### Implemented (2026-12-23)

Every phase in the table above is built and live in production at `d90517b38b`
(landing batch #7431, backend and frontend both serving it, checked 2026-12-23):
P1–P2 (2026-11-21), the D4 chain step and D8 (2026-11-27 and 2026-11-30), P3–P5,
the P6 browser passes (2026-12-04, 2026-12-10), the orphan-page homes (#7160,
#7159), the tabs retired (#7211) and the toggles settled (#7363). The guided flow
was walked again in production on 2026-12-22 for ADR 1246 (recorded there).

Left open, not blocking: a campaign-less brief's eager row (D3 says when opened),
and whether `/pacing` and `/forecast` filter by campaign. D5's one gap stands as
recorded: a `campaign-spend` approval raised outside a campaign run carries no
campaign id.

> **CORRECTED 2026-12-23 — the three follow-ups are closed.**
>
> - **`/forecast`** already filtered by campaign: `campaign-intel/routes.ts`
>   passes `?campaignId=` to the org-scoped `listRecords`, as `/budget` does.
>   **`/pacing`** did not. It now takes `?campaignId=` and narrows the
>   per-campaign rows only, after the client-wide read, the D7 `/attribution`
>   rule; `unplanned` stays the client's count. Test: the pacing case in
>   `adr1154-p1-campaign-records.test.ts`.
> - **D5.** The threshold gate and the brand-compliance approval in
>   `host/adsAdapter.ts` now label a `campaign-spend` approval raised outside a
>   campaign run with its brief's campaign (`spendLabelCampaign`, through the
>   `campaignForBrief` seam). Only that brief's own campaign, and only when it
>   belongs to the client org the adapter acts for. A workflow run's adapter acts
>   for the tenant (`orgId: run.tenantId`, `executor/executor.ts`), so a run gets
>   no org check, only the tenant-scoped brief lookup. That matches the dispatch
>   ledger, which already attributes a run's dispatch to its brief's campaign the
>   same way (`campaignForRun` in `host/campaignRefs.ts`), so the label agrees with
>   where the spend is counted. It is read after the spend key is fixed and is never part of it
>   or of any gate check; a failed read leaves the label off. The audience
>   upload names no brief, so its approvals still carry no campaign. Test: the
>   D5 case in `campaign-governance.test.ts` (B3).
> - **The eager row** stays as D3 decided: a brief gets its campaign when it is
>   opened, not on the first home load, because a home read must not write.

## Risks

- **Pinned tests.** `adr0200-campaign-hub.test.ts`, `adr0145-rehoming.test.ts`,
  `cscon-grade-probe.test.tsx`, `features.test.ts`,
  `campaignStudioRouteTable.test.tsx` and `e2e/hub-suspense.spec.ts` pin the
  six-tab hub, and the first-brief tour clicks a tab by id. P3 keeps the tab
  metadata so they stay green. P6 changes them on purpose.
- **Home read cost.** It must not fold run events per campaign. It reads only
  campaign rows, brief rows and one filtered approvals query.
- **Untagged runs.** A run started from the `/` picker on a tenant copy of a
  chain carries no run tag and will not appear in the workspace.
- **Overlap.** ADR 0570 (plan to execution linking, Proposed) touches the Plan
  step. ADR 0957 is owned on the other machine.

  > **CORRECTED 2026-12-19: 0570 superseded by 0941 + 1246.** There is no live
  > overlap with ADR 0570 any more: its link model is ADR 0941's plan-link row and
  > route, and its status surfaces are ADR 1246 P3/P5. The Plan step's "Link a plan"
  > section, and "Part of campaign X" in the plan editor, landed under ADR 1246 P3.

## Open questions

- [x] Should a campaign-less brief get its row eagerly on first home load, or
      only when opened (D3 says when opened)? **SETTLED 2026-12-23:** when opened,
      as D3 says. A home read must not write rows.
- [x] Does the Review step need its own filter for client approvals from
      `campaign-ops`, whose `campaignId` is optional? **SETTLED 2026-12-19 (P6,
      user decision "Both"):** no second filter. A change sent for review stamps
      its request's campaign on the approval row, so the existing
      `campaignId` filter lists it; requests waiting on the agency come through
      the attention seam (see the D9 correction). A request with no campaign shows
      in the home's "Needs you" only.
- [x] `GET /pacing` and `/forecast`: whether they already filter by campaign was
      not read. Check in P1. **SETTLED 2026-12-23:** `/forecast` already did;
      `/pacing` now does (rows only, the `/attribution` rule).
- [x] Measure (gap 8 of the P6 walk): turn `campaign-intel` on wherever the
      guided flow is on, or give the step a results panel of its own over the
      D7 campaign-filtered reads (`/overview`, `/attribution`, `/anomalies`).
      The second is the step the design drew; the first only adds the plans list.
      **SETTLED 2026-12-14 (ADR 1246 D2, user decision "both"):** one results read
      over a keyed section registry. The connectors base layer (`kpiSummary`,
      tracking health) always shows. Intel sections (pacing, anomalies, budget
      moves, funnel) show when `campaign-intel` is on. Both use one aggregation.
- [x] Which agent keeps the "Campaign Strategist" label (D10). The orchestrator; see the note under D10.
- [x] (P6 step 3, 2026-12-20) The nav entry rule and the `campaigns` toggle: show
      the one Campaign Studio entry whenever any campaign feature is on and retire
      the standalone entries (D9 as written), which leaves `campaigns`, a Marketing
      bundle feature, deciding nothing; or keep `campaigns` off ⇒ one menu entry
      per campaign page as an operator choice. Then remove `campaigns.guided`
      (`RETIRED_TOGGLE_IDS`) or keep it. This ADR is implemented once that is done.
      **SETTLED 2026-12-22:** keep `campaigns` as the menu layout, show its entry
      only while a campaign page is visible, never let a locked entry hide a page,
      make the campaign page always guided, and retire `campaigns.guided`. See the
      D9 correction and the "P6, the toggles" record.

## Correction — launch and a paused campaign (2026-12-15)

`markLaunched` moved a paused campaign to `active`, so a launch run still going when someone
paused undid the pause. It now refuses (409 `campaign_paused`), decided inside the write. The
launch plan also blocks a paused campaign: resume it, then launch.

Added 2026-12-16: `launch-ads` reads the plan again and turns on nothing unless it is `ready`, so
a campaign completed after the check launches no ads (`launch_not_ready`). An ad that may be
running, also because the platform gave no clear answer, is reported as that
(`ads_may_be_running`), not as one that could not be turned on. When
an approval marked "send on approval" cannot send, or sends only part of the list, the approver
and the submitter get a notification with the reason. The email stays `approved` (or `sending`)
on the Email page.

## Addition, 2026-12-18 — retry one ended channel from the campaign page (Campaign Studio AGT-03)

> **Decided by the user, 2026-12-18:** the campaign page may start a workflow
> run to retry one channel, through ONE server route. D4 said the channel board
> only reports what the chain recorded; that still holds for reads. The one
> write is this route.
>
> - `POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/channels/:channel/retry`
>   (`campaign-orchestration/channelRetry.ts`). The caller needs `workspace:write`
>   and `runs:create` on the campaign's org; an unreadable campaign is the same
>   404 as a missing one (`loadCampaignScoped`).
> - Retryable means exactly what the board calls ended: `channelRunEnd`, the one
>   predicate the progress read and the route share. A channel that is running,
>   approved or never run is refused (`not_retryable`), as is a closed campaign.
> - The retry is a NEW run of the same channel chain from the brief, not a fork.
>   It carries the campaign run tag (role `stage`), so the ADR 0942 contributor
>   freezes the campaign's review policy into it as for any fresh campaign run.
>   No approval, draft or posture is inherited, and the ended run is kept.
> - One at a time, with no time window: `claimChannelRetry` moves the channel's
>   recorded run to the new run by compare-and-swap against the ended run. A run
>   that fails to start gives the claim back (`releaseChannelRetry`).
> - The channel chains stay gated on `campaign-channels`; the route refuses
>   before the claim when that feature is off or not in the plan.
> - Each retry spends model usage on the workspace's own key. The page says so
>   in the confirmation before it starts one.
>
> This is also the first half of AGT-04 (a rerun button for one rejected or
> stopped channel). Not built here: AGT-04's second half, resuming a run from
> its failed step (a retry starts the channel from the brief again), and the
> refine buttons (GEN-06).
> Tests: `backend/typescript/test/agt03-channel-retry.test.ts`,
> `frontend/react/src/features/campaign-orchestration/__tests__/channelRetry.test.tsx`.

## Addition, 2026-12-18 — a retried draft can be asked to differ in one named way (Campaign Studio GEN-06, part)

> Built on the retry route above. The generate node has taken a `refineOp`
> since ADR 0355 P3, but no chain passed one and no screen offered one.
>
> - The five channel chains (pack v1.7.0) take an optional `refineOp` parameter
>   and hand it to generate. Unset is a plain draft, as before.
> - The retry route accepts an optional `refineOp` from a CLOSED list:
>   `simplify`, `shorten`, `more-technical`, `add-urgency`, `add-proof`,
>   `change-angle`. Free text never reaches the prompt from this route, and any
>   other body field is a 400. The list is test-pinned to the node pack's
>   `ITERATION_OPS` table, less `more-like-this`, which works from the existing
>   draft: a retry starts from the brief and carries no draft over.
> - `add-proof` and `change-angle` are new operations in that table. Both tell
>   the model to stay inside the kernel and the knowledge sources and to invent
>   nothing; the node's existing claim and limit checks still run on the result.
> - The page offers the choice in the "Run again" confirmation. Nothing is
>   preselected.
>
> Not built: refining a draft that is still waiting for review (it must be
> rejected first), `more-like-this`, free-text instructions, and refine buttons
> on ads, email and social items one at a time.

> **ADDED 2026-12-18 (Campaign Studio GEN-04): a retry can be written for one
> persona.** The retry route takes an optional `personaId`, which must be a persona
> the brief lists and the campaign's client owns; `GET …/campaigns/:id/personas`
> returns that list. Each channel chain hands `personaId` to its generate node
> (pack 1.8.0). **Corrected with it:** the ADR 0355 P4 persona lens named the
> persona's id in the instruction, but the brief context lists personas by name
> only, so the lens pointed at nothing. The brief projection now carries
> `personaOrder` and the instruction points at the audience entry by position.
> Not built: several drafts per channel kept side by side. Tests:
> `agt03-channel-retry.test.ts` cases 8 to 10.


> **CORRECTED 2026-12-26 — two texts described a flow that no longer exists.** The Plan
> step's goal panel said the step finishes once there is a goal; `planStep` also needs
> `productionPlanId`, so a person who set the goal was told they were done and the step
> stayed open. The Campaign Studio walkthrough's last step said a confirmed brief becomes
> a running campaign on a Campaigns tab, which P6 retired; the step points at the home's
> campaign list, and now says what that list shows. Both in four locales.

> **CORRECTED 2026-12-27 — D3 made the campaign before its brief had any content, and
> nothing brought it up to date.** The draft campaign copies the brief at creation, when
> every channel is off. Confirming the brief changed only the brief, so in the guided flow
> (New campaign, fill in, Confirm) Create said "No channels enabled.", the overview said
> the campaign has no channels, and the ad account card never appeared. Only "Finalize a
> brief" or an orchestration run copied the channels. Seen live on `app.openwop.dev`.
> `updateBrief` now calls `onBriefConfirmed` handlers whenever it saves a confirmed brief,
> and campaign-orchestration refreshes the draft (`refreshDraftFromBrief`): channels,
> personas, brand, knowledge collection, budget, UTM, objective and a current core
> message. The name is kept, `version` does not move, and a finalized campaign is left
> alone. A campaign already in this state is fixed by confirming its brief again.
