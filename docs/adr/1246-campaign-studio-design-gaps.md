# ADR 1246 — Campaign Studio: close the gaps to the guided-flow design

Status: implemented (2026-12-22; P1–P8 merged and live, production walk on f31ea526a8). Accepted 2026-12-14, user decisions in session.

Extends: ADR 1154 (Campaign Studio guided flow). Composes: ADR 0001 (feature
packages), ADR 0058 (chat-drivable = agent + nodes), ADR 0073 (`EmbeddedChatPanel`),
ADR 0159 (performance store), ADR 0160 (campaign intelligence), ADR 0907 (honest
unreported metrics, conversion health), ADR 0952 (reallocation plans, spend caps),
ADR 0956 (UTM policy).

Design input: the Design canvas "Campaign Studio — one guided flow"
(https://claude.ai/artifact/66y1rAStDwhP6rwMp5erp6), compared screen by screen with
`origin/main` on 2026-12-14. That comparison found 26 gaps; this ADR closes them.

RFC verdict: **host work only.** Every new route is a host extension under
`/host/openwop-app/*`. No run-event, capability or endpoint-contract change. No
schema migration: new fields ride existing rows.

## Context

ADR 1154 shipped the guided flow's skeleton: one sub-toggle (`campaigns.guided`), the
step derived by `foldProgress`, step addresses, the step rail, the D3–D8 backend and
the P5 step panels. Walking it against the design showed what is still missing:

- **Home**: needs-you items are generic (no count, step or reason); the campaign list
  has no filters, no archived view, no "Updated", no "Step N of 6"; the library is a
  plain list that also re-adds five old hub pages; no "Ask the Strategist".
- **Overview**: no next-step card, no "Decided so far", no "Still ahead", no activity;
  linked work sits on the Plan step.
- **Brief**: a link out to `/campaign-brief`, not an editor in the campaign; no
  section nav, Back/Next, autosave or Strategist panel.
- **Create**: a status list. No core-message banner, no channel cards, no
  Preview/Edit, no way to start a channel.
- **Launch**: two checklists and two launch buttons (Autopilot and Go Live); checks
  unsorted, no fix actions, no pixel / spend-cap / tracking-tag checks, no scheduled
  launch.
- **Measure**: no numbers at all (ADR 1154 open question, "gap 8"): the frontend
  intel client never passes `campaignId`, and `campaign-intel` is off in production.
- **Names**: agent labels and statuses differ from the design.

## Boundaries audit (measured on `origin/main`, 2026-12-14)

- **Raw results have one owner: `campaign-connectors`.** `performanceService.listRecords
  (tenantId, orgId, campaignId?)` is the performance store; `kpiSummary(…, campaignId?)`
  (`performanceService.ts:171`) already totals it per campaign, with ADR 0907's honest
  handling of unreported conversions/revenue, and `GET …/campaign-connectors/kpi`
  serves it.
- **`campaign-intel` reads the same store** (`import { listRecords } from
  '../campaign-connectors/performanceService.js'` in seven files). Its `/overview`
  returns `funnelByPlatform` + `topBottomPerformers`. **`funnelByPlatform`
  (`budgetPlanner.ts:254`) re-adds impressions/clicks/conversions per platform in a
  private loop**, the one duplicated result computation. Its sums equal
  `kpiSummary`'s today (adding an unreported conversion as 0 gives the same total as
  skipping it), so the risk is two arithmetics that can drift, not a wrong number now.
- **Import direction:** `campaign-connectors` and `campaign-intel` import
  `campaign-orchestration/campaignService`. So orchestration must never import them.
  The established seam for "siblings plug into a campaign without orchestration
  importing them" is a keyed host registry: `host/campaignLifecycle.ts`
  (`onCampaignDeleted`).
- **Tracking health and freshness exist:** `conversionHealth` (`conversionDelivery.ts:100`,
  `GET …/orgs/:orgId/conversions/health`), `getSyncStatus` (`syncService.ts:78`),
  `POST …/sync`.
- **Preflight is a fixed list** (`campaign-orchestration/preflight.ts`, six checks,
  `CHANNEL_NODE` map). Pixel, spend-cap and tracking-tag facts live in connectors and
  intel, which preflight may not import.
- **Pacing** (`campaign-intel/pacing.ts` `buildPacing`) is org-wide; it computes per
  campaign rows, so a campaign filter is a row filter.
- **Launch** is the D8 chain (`campaign-studio.campaign-launch`, `/launch-plan`,
  `/go-live`). Autopilot (`AutopilotSection`) draws its own checklist and launch.
- **Cloning:** `duplicateBrief` (frontend) and `setCampaignParent`
  (`campaignService.ts:423`) exist; nothing clones a campaign.

## Decision

### D1 — Plan keeps its own page (user decision 2026-12-14)

The Plan step stays a page: it is where the goal and budget split are decided. The
linked-work list (`LinkedWork`, `CampaignDetailPage.tsx`) moves to the overview, where
the design draws it ("Everything in this campaign"). Rejected: folding Plan into the
overview, which would turn the read-only summary into a form and leave a rail step with
no page of its own.

### D2 — Measure: one results read, two layers, one arithmetic (user decision 2026-12-14: "both, the most robust solution")

- **D2.1 A results-section registry in `host/campaignResults.ts`**, the sibling of
  `campaignLifecycle.ts`. A feature registers a keyed section
  `{ featureId, read(ctx) }`. Keys are typed by module augmentation of
  `CampaignResultsSectionMap`, so each section's shape is declared by its owning
  feature and the host imports no feature types. Registrations are keyed, so a
  repeated boot overwrites rather than stacks.
- **D2.2 One route:** `GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/results`.
  It loads the campaign with `loadCampaignScoped(req, 'workspace:read')` (tenant + org
  IDOR guard as every other step read), then reads every registered section in
  parallel. Each section comes back as exactly one of:
  - `{ status: 'ok', data }`;
  - `{ status: 'unavailable', reason: 'feature_off' }` when its feature is off for
    the caller (the same `isEnabled` predicate the progress and links reads use);
  - `{ status: 'failed', error: 'read_failed' | 'timeout' }` when it threw or ran past
    its bound (5 s). One section's failure never fails the read or blanks another
    section. This is ADR 1154's `unknown` / `unavailable` read-back rule.
- **D2.3 Base layer, owned by `campaign-connectors`:**
  - `performance`: `kpiSummary(tenantId, orgId, campaignId)`: totals, by platform,
    date range, currency honesty, unreported counts;
  - `tracking`: `conversionHealth` + `getSyncStatus` for the campaign's org, labelled
    as org-level.
  Measure therefore shows numbers whenever connectors is on, whether intel is on or off.
- **D2.4 Intel layer, owned by `campaign-intel`:** `pacing` (this campaign's row of
  `buildPacing`), `anomalies` (campaign-filtered), `reallocations` (this campaign's
  plans, approve in place), `funnel` (campaign-filtered).
- **D2.5 One arithmetic.** The pure aggregation inside `kpiSummary` is extracted as
  `summarizePerformance(records)` in `performanceService.ts`. `kpiSummary` and intel's
  `funnelByPlatform` both use it. A parity test pins the
  funnel's per-platform impressions/clicks/conversions to `kpiSummary`'s `byPlatform`
  on the same records, and is sabotage-witnessed: reinstating a private sum turns it red.
- **D2.6 Turning `campaign-intel` on in production** is a separate toggle change that
  needs the user's yes. It no longer blocks Measure. It is asked for when P1 ships.

Rejected:
- intel-only, where Measure is empty wherever intel is off;
- a copy of the totals in orchestration, which would be a second owner of the same
  numbers and drift.

### D3 — Create may start a channel's existing chain (user decision 2026-12-14)

A channel that has not started shows **Generate**. It starts that channel's existing
chain pack with the campaign run tag (ADR 1154 D4 / `campaignRunTag.ts`) through the
normal run-start lane: workspace write access, the autonomy policy, and the channel's
chain exactly as finalize starts it. No new orchestration. Drafts still go to Review;
ads still start paused. It is also reachable from chat (`startChannel`, D8). This
reverses the P5 behaviour where the Create board only linked to runs and Review (see
the correction note in ADR 1154).

> **AS BUILT 2026-12-19 (P5 backend):** `POST …/campaign-orchestration/campaigns/:id/
> channels/:channel/start` (`channelRetry.ts` `startChannel`). It is the retry's
> sibling and shares its one run-start site (`dispatchChannelRun`): the same chain
> (`campaign-studio.channel.<channel>`), the inputs `{ briefId }`, and the campaign
> run tag (role `stage`), so the ADR 0942 contributor freezes the review policy into
> the run. The bar is the retry's: the toggle, `workspace:write` and `runs:create`
> on the client, and the channel's own feature, checked before anything is claimed.
> The channel's entry is claimed by compare-and-swap (`claimChannelStart`, only while
> there is none), so two clicks start one run and the second is `already_started`
> (409, with the entry's state). A campaign whose channel runs the host cannot see
> (finalized before outcomes were recorded, `progress.ts` `channelOutcomesUnknown`,
> now the one rule both use) is `outcomes_unknown`: its channel may have run. A run
> that does not start gives the claim back (`releaseChannelStart`, only while the
> entry is still this claim's); a refusal from the run starter keeps its own code.
> Witness: `adr1246-p5-start-channel.test.ts`, and the route's ISO-10 row.

### D4 — "N waiting in Review", not "Send N to Review" (user decision 2026-12-14)

The channel chains already put each draft up for review (ADR 1154 D4/D5), so there is
nothing to send. Each Create card shows how many of its drafts wait in Review and links
to the Review step. Rejected: a send step, which would change every channel chain and
add a manual step people forget.

> **AS BUILT 2026-12-19 (P5 frontend):** the Create step is one card per enabled
> channel (`CampaignStepPanels.tsx` `CreateBoard`), each drawing the state its chain
> recorded, never one derived in the browser. A channel the server calls
> `not-started` offers **Generate** (`ChannelGenerate.tsx`): it asks first, because
> it spends the workspace's AI key like "Run again", then `POST`s
> `…/channels/:channel/start` (#7017, which must ship first). A refusal keeps the
> dialog open with the words for the server's reason; `already_started` also
> re-reads the board. No Generate is offered while the create step reads
> `unknown` (drafts made before outcomes were recorded). A running channel links
> to its run as "Watch the run". The footer says "N waiting in Review", from the
> review step's `waiting`, and links there; nothing is sent. Above the cards:
> "N of M channels are drafted" (awaiting review, approved or published, and not
> ended), "Ask the Creative Director" (the one chat, scoped to
> `campaign-studio.agents.creative-director`), and the core-message banner from
> the one workspace read (the message kernel's headline, else the brief's primary
> value proposition) with "Change in Brief" to the Brief step. Not built:
> Preview/Edit per card, because no read names a per-channel draft page yet; the
> draft is opened from its run and decided in Review. Witnesses:
> `createWorkspace.test.tsx`, plus the existing `campaignStepDepth`,
> `channelRetry` and `channelChecksPanel` tests.

### D5 — Launch is one screen; preflight becomes a check registry

- One checklist and one launch action. Go Live (D8) is the launch. Autopilot becomes
  an "after launch" setting and no longer draws a checklist or a launch button.
  > **CORRECTED 2026-12-17 (P2, user decision):** Autopilot is not a setting. Its
  > launch (ADR 0961) drafts every channel AND launches, in one run: it is an
  > alternative to the guided path, not a step of it. So Autopilot leaves the guided
  > Launch step entirely. It stays on the campaign page when the guided flow is off,
  > and in chat. The guided Launch step shows one checklist and Go Live. Go Live's
  > blocking reasons now sit under its button.
  >
  > Also as built: the built-in items stay in `runPreflight`'s fixed list (the go-live
  > run and the frontend type the closed id set). The registry's checks arrive in a
  > separate, additive `checks` list. They are non-blocking by contract and never
  > change `ready`. A check whose feature is off is left out, rather than shown as
  > "unavailable". A read that fails is a `warn` with `read_failed`. The pixel check's
  > id is `pixel`.
- `preflight.ts`'s fixed list becomes the first registrant of a check registry
  (`host/campaignPreflight.ts`, same keyed pattern as D2.1). Connectors registers
  `pixel-fired` (from `conversionHealth`); intel registers `spend-cap` (`/caps`) and
  `tracking-tag` (UTM policy). Each check carries a source step (`brief` | `plan` |
  `create` | `launch`) and an optional fix action (a step address or a deep link). A
  check whose feature is off is `unavailable`, never passed.
- Failing checks sort first; passed checks show their source step.
- **Scheduled launch:** `launchAt` on the campaign row. The existing scheduler
  starts the same D8 launch chain at that time. The autonomy policy and preflight are
  evaluated when it fires, not when it was scheduled. Cancel and reschedule clear or
  replace `launchAt`.
  > **CORRECTED 2026-12-18 (P2, scheduled launch, as built):** the time lives on the
  > scheduler job, not on the campaign row. A copy on the row could disagree with the
  > job that actually fires; the job is read by its fixed id
  > (`campaign-launch:<tenant>:<campaign>`), a point lookup. It is a one-shot job on
  > the existing scheduler (`ONE_SHOT_CRON`), not a run that waits: the scheduler
  > already gives a fixed run id per fire (a retry cannot launch twice), skips a
  > deactivated person, and has fire gates (ADR 0908 D8). The campaign-autopilot
  > gate makes Go Live's checks when the job is due: both toggles, the campaign
  > (there, not closed, not live, no launch run going), the launch plan, and the
  > scheduler's `workspace:write` on the client org. A refusal records
  > `launch-not-ready` or `client-access-lost` before any run. Go Live cancels a
  > pending schedule, deleting the campaign removes it, and the job's id prefix is
  > reserved so the generic scheduler routes cannot rewrite it. Routes:
  > `PUT`/`DELETE …/campaign-autopilot/campaigns/:id/launch-schedule`; the
  > launch-plan read returns `scheduled`. The run tag is stamped when the launch
  > is scheduled, so a goal edited after that is not frozen onto the launch run
  > (the launch nodes do not read the goal). The `scheduleLaunch` workflow-surface
  > op and node (D8) ship with `startChannel` in P5.

### D6 — The overview reads, never stores

- `readCampaignProgress` gains a typed **reason code** per step (e.g.
  `brief_missing_audience`, `create_waiting_review`, `launch_check_failed`), turned
  into text by the UI through `t()`. Home's needs-you uses the same code, so the two
  can never disagree.
- Sections:
  - a next-step card with "Continue in <step>";
  - "Decided so far" (from `/workspace`);
  - "Still ahead";
  - "Everything in this campaign" (`LinkedWork`, moved, with counts and an Open link
    on every item);
  - recent activity from the existing team ledger.

> **CORRECTED 2026-12-18 (P3, reason codes as built).** The codes are one closed
> list, `REASON_CODES` in `campaign-orchestration/progress.ts`, set by the PURE
> fold: every step that is not `done` carries exactly one, a `done` step none. The
> home list maps the same fold, so the two read the same code for the same records
> (test-pinned). The example `launch_check_failed` is NOT a code: the launch checks
> are detail (`readCampaignProgress`), not fold inputs, and putting them in the fold
> would make the home list run every campaign's preflight. The launch reason says
> `launch_ready` (every earlier step done) or `launch_earlier_steps`; the overview
> takes the failing-check count from `detail.preflight`. Per-field brief codes
> (`brief_missing_audience`) are likewise one code, `brief_incomplete`, with the
> fields in the step's existing `missing` list. Witness: the ADR 1246 D6 block in
> `backend/typescript/test/adr1154-p2-campaign-progress.test.ts`.

### D7 — Home and Brief

- **Home:**
  - "New campaign" is the primary action, beside "Ask the Strategist" (a deep link to
    the chat scoped to the orchestrator agent).
  - Needs-you items carry a count, a step chip and the D6 reason, and link to that
    step. Only decisions link to Review.
  - The campaign list gets filters (All / In progress / Live / Archived) with
    server-side counts. The home read returns archived campaigns only when asked,
    still as one read.
  - Each row shows "Step N of 6", "Updated", and "Goal not set yet" when there is no
    goal.
  - The library shows five described cards and drops the old hub pages.
  - Back from a campaign goes to the Studio home, with a breadcrumb.

  > **AS BUILT 2026-12-18 (P4).** The home read takes `?view=all|in-progress|live|archived`
  > (`all` = not archived, the default; `in-progress` = `draft`; `live` = `active` or
  > `paused`; a `completed` campaign is in `all` only). It returns `view`, `counts` taken
  > over every readable campaign before the filter, and `goalSet` per row; the mapping is
  > the pure `homeViewsOf` (`campaign-orchestration/homeViews.ts`), so counts and list
  > cannot disagree. A filter re-reads only the list: "Needs you" and the counts stay on
  > the unfiltered read. Briefs with no campaign show under All and In progress only.
  > The five Library cards are Brand, Personas, Playbooks, Clients and team, and
  > Connections, as the design names them; Personas and Playbooks show only while their
  > hub route is visible. A "Needs you" item opens the first step the server marks
  > needs-you, or Review when a decision waits, and reads "<campaign>. <why>": the why
  > is that step's D6 reason code in the workspace's own words (`stepReason.ts`
  > `useStepWhy`, shared with the overview so the two cannot say different things),
  > or the step's state from a server that sends no reason. Witnesses: the `?view=` case in
  > `adr1154-p2-campaign-progress.test.ts`, `campaignStudioHome.test.tsx`, and the
  > breadcrumb case in `campaignGuidedFlow.test.tsx`.

  > **CORRECTED 2026-12-19 (ADR 1154 P6, user decision "Both"): "drops the old hub
  > pages" left three with no way in.** Operations, Performance and Intelligence
  > had no Library card and no link from the flow, and their nav entries are
  > hidden while `campaigns` is on, so in production they could be reached only
  > by URL. The Library gains three cards, each shown while its hub route is
  > visible: "Client requests" (`/campaign-ops`), "Import and sync results"
  > (`/campaign-performance`) and "Cross-campaign intelligence"
  > (`/campaign-intelligence`). Each page also has a link where its work is:
  > client requests waiting on the agency in "Needs you" and the Review step, and
  > Measure's "Import results", "Connect a platform" and "Budget across all
  > campaigns". The full record is the D9 correction in ADR 1154.
- **Brief:**
  - `CampaignBriefPage` (962 lines) is split. A `BriefEditor` is rendered by both the
    Brief step and `/campaign-brief`: one editor, never two.
  - It has a section nav with done states, Back/Next, inline persona add, "Edit in
    Library" next to Brand, a Strategist side panel (`EmbeddedChatPanel`, ADR 0073)
    and Confirm on the step.
  - **Autosave writes a draft revision only.** It never unpins an approved core
    message; confirming stays one explicit act. This is tested with a sabotage
    witness.

  > **CORRECTED 2026-12-19 (P6, as built).**
  > - **Where the draft lives.** The update route could not take autosave: a
  >   content edit to a validated or confirmed brief demotes it to draft, marks the
  >   kernel stale and pins a revision. Autosave writes `brief.draft = { fields,
  >   baseVersion, savedAt }` through its own route (`PUT|DELETE
  >   …/campaign-brief/briefs/:id/draft`), by compare-and-swap, copying the brief's
  >   content, status, version and kernel unchanged. The fields go through the
  >   update's sanitizers (`applyBriefContent`). Save is the existing update with
  >   `draft: null`, which clears the draft in the same write. The draft sits on
  >   the brief row: no new collection, PII field, teardown or erasure surface. The
  >   test (`adr1246-p6-brief-draft`) is sabotage-witnessed by routing the draft
  >   through the update.
  > - **A draft written against the current version opens in the form.** Confirm
  >   is then not offered until it is saved. A draft written before the brief
  >   changed (another editor, the Strategist) is offered ("Load my draft"), never
  >   applied silently.
  > - **Sections stay on one page.** The design shows one section at a time. The
  >   editor keeps every section on the page, with the nav (done marks,
  >   `aria-current`) and Back/Next moving focus between them. This keeps the
  >   validator's jump links, the `#section` deep links from the campaign and every
  >   field reachable, as eleven existing test files assert.
  > - **One editor.** `BriefEditor.tsx` is rendered by `/campaign-brief` and, through
  >   `BriefStepEditor`, by the campaign's Brief step under its status summary. The
  >   Strategist panel opens the shared `EmbeddedChatPanel`, lazy-loaded, with
  >   starters that fill the composer. "Edit in Library" links to `/brand`, and a
  >   persona added inline is created for the brief's client and ticked.
  > - **Not built.** The editor's form does not reload when the Strategist changes
  >   the brief while it is open. The draft then reads as written against an older
  >   version, and is offered rather than applied.

### D8 — Chat reachability, follow-ups, names

- `scheduleLaunch`, `startChannel` and `startFollowUp` join the campaign-orchestration
  workflow surface with nodes, as its existing ops do (ADR 0058).
  > **CORRECTED 2026-12-19 (P5 backend, as built):** `scheduleLaunch` joins the
  > **campaign-autopilot** surface, not orchestration's: autopilot owns the launch
  > job (`scheduledLaunch.ts`), and orchestration importing it would invert the
  > feature dependency (autopilot `dependsOn` orchestration). Node:
  > `feature.campaign-autopilot.nodes.schedule-launch` (pack 1.4.0). `startChannel`
  > is on orchestration's surface with `feature.campaign-orchestration.nodes.start-channel`
  > (pack 1.9.0). Both take the campaign only from the calling run's tag and need
  > an **acting** person: a causing member is a narrowing floor, never someone a run
  > may start work or schedule a launch for (ADR 0832 D3), so a cause-only run is
  > `no_acting_user`. `startChannel` also needs `workspace:write` and `runs:create`;
  > `scheduleLaunch` needs `workspace:write`, as its route does. Re-entry: the
  > surface derives the channel run's id from (tenant, calling run, channel)
  > (`channel-start-<sha256/32>`), and an entry already holding that id returns
  > `resumed`, so a re-entered node never starts a second run; a replay fork serves
  > the node's recorded result (role `side-effect`). The claim's compare-and-swap
  > alone would have refused the re-entry as `already_started`, failing a node whose
  > work had in fact been done. `startFollowUp` ships with P7.
- **Follow-up campaign:** a route that duplicates the brief, links the parent
  (`setCampaignParent`) and carries over audience and message.
- **Suggested experiment:** through the existing experiments engine
  (`host/experiments`, `campaign-journeys/experimentSurface.ts`).
  > **CORRECTED 2026-12-19 (P7 backend, as built):**
  > - **Follow-up.** `POST …/campaign-orchestration/campaigns/:id/follow-up`
  >   (body `{ name? }`) and the surface's `startFollowUp`
  >   (`feature.campaign-orchestration.nodes.start-follow-up`, pack 1.10.0) share
  >   one function and one access predicate (`followUp.ts`: `workspace:write` on
  >   the parent's client). It copies the parent's brief as a DRAFT
  >   (`followUpBrief`), keeping audience, messaging and the approved core
  >   message (`kernel`: the "winning message"); confirming it stays the person's
  >   explicit act. Then `ensureDraftCampaign` and `setCampaignParent`. Nothing is
  >   generated, launched or spent, so no autonomy class applies (`none`); every
  >   later step keeps its own gates. The surface derives the brief id from
  >   (tenant, calling run) and answers `resumed` only when that brief already
  >   existed (the #7106 lesson), finishing the idempotent link either way.
  >   Typed failures: `no_acting_user`, `not_a_campaign_run`,
  >   `campaign_not_found`, `wrong_client`, `feature_disabled`, `brief_missing`,
  >   `follow_up_conflict`.
  > - **Suggested experiment.** Audit: the engine (`host/experiments`) has three
  >   surfaces, `cms.page`, `funnel.step` and `journey.split`; a campaign links to
  >   its landing pages only through its funnels (`Funnel.campaignId`, ADR 0948
  >   D1), and none of them stores a "why visitors leave" figure. So the
  >   suggestion is a results section `experiment` (registered by `funnels`,
  >   owned by `experiments`, `unavailable` when either is off; `alsoRequires` is
  >   added to the registry for this), from records only: `suggest` the first
  >   step of the campaign's newest published funnel; `active` when an engine
  >   experiment is proposed, draft, running or promoting on one of its steps (or
  >   a legacy step split exists); `none` with `no_funnel` or `not_published`.
  >   Setting it up is the engine's own create form, prefilled. No second
  >   experiments system, no store, no writes. The design's sample reason ("most
  >   visitors leave before the price section") is not claimed: no record holds it.
- **Names:** agent labels match the design (Strategist, Brief Strategist, Creative
  Director, Analyst). One analyst agent keeps the "Analyst" label; the choice is
  recorded in P8. An active campaign shows "Live". All new copy ships in the four
  locales.
  > **ADDED 2026-12-19 (P7 frontend, as built):** the Measure step draws the
  > results read's `experiment` section as a card (`CampaignNextMoves.tsx`):
  > `suggest` names the funnel's first page and "Set up the experiment" opens
  > the Experiments page's own create form prefilled
  > (`/experiments?org=…&kind=funnel.step&target=<funnelId>:<stepId>`; the
  > person still names it and picks variant B); `active` shows the experiment
  > and opens it; `none` says why; `unavailable` draws nothing and `failed` is
  > named in the results failure notice. "When this campaign ends" → "Start a
  > follow-up campaign" calls the follow-up route and opens the new campaign's
  > Brief step; a refusal says why (no write, brief gone). Shown only while
  > Campaign Brief is on. Copy in en, es, fr, pt-BR. Tests:
  > `campaignResultsPanel.test.tsx` (P7 cases), `experimentsCreate.test.tsx`
  > (deep-link prefill).
  > **AS BUILT 2026-12-19 (P8, code half):**
  > - **Labels, not ids.** Only `label` changed (and the Creative Director's
  >   `persona`, which the studio pack uses as its display name). Agent ids, pack
  >   ids and prompts are unchanged, so deep links, conversations and evals keep
  >   resolving. Campaign Strategist → **Strategist** (orchestration agents 1.4.4),
  >   Campaign Brief Strategist → **Brief Strategist** (brief agents 1.3.5),
  >   Campaign Creative Director → **Creative Director** (studio agents 1.2.2),
  >   Campaign Intelligence Analyst → **Analyst** (intel agents 1.4.1).
  > - **The Analyst is `campaign-intel`'s intelligence analyst.** The design's
  >   Analyst is the one that suggests a budget move on Measure ("Suggested by the
  >   Analyst … Approve the move"), which is intel's reallocations section, and
  >   Measure's "Ask the Analyst" already scopes the chat to
  >   `vendor.openwop-app.campaign-intel.agents.intelligence-analyst`
  >   (`CampaignResultsPanel.tsx`). The other analysts keep qualified labels
  >   (Campaign Reporting Analyst, Campaign CRO Analyst, Strategy Analyst). A test
  >   pins the four labels and that no other vendored agent is labelled "Analyst".
  > - **"Live" is display only.** `status_active` reads Live (en) and No ar (pt-BR,
  >   matching the home's existing Live filter); es and fr keep Activa/Active, which
  >   already read as a running campaign and match their home filter. The stored
  >   status stays `active`.
  > - **Copy pass.** The guided-flow namespaces (campaigns, campaign-orchestration,
  >   campaign-brief, campaign-studio, campaign-intel, campaign-connectors,
  >   campaign-autopilot, campaign-ops, campaign-playbooks, creative-briefs,
  >   experiments, funnels) have no missing keys in any locale. In es, fr and pt-BR
  >   the leftover English "kernel" is now the design's "core message" (mensaje
  >   central, message central, mensagem central), the agent names use one form
  >   per locale, the UTM field labels are translated, and pt-BR says "espaço de
  >   trabalho", "recurso" and "briefing". The en copy still says "messaging kernel"
  >   in older strings; renaming it to "core message" touches test literals and is
  >   left for a separate change.

## Feature evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | Extends existing packages (`campaign-orchestration`, `-connectors`, `-intel`, `-brief`, `-autopilot`, `campaigns`). Two keyed host registries (D2.1, D5), the `campaignLifecycle.ts` pattern. No core route or nav edits beyond the ADR 1154 entries. |
| 2 | Toggle | `campaigns.guided` (existing). No new toggle. Intel sections honour `campaign-intel`. |
| 3 | Workflow surface | `scheduleLaunch`, `startChannel`, `startFollowUp` (D8). |
| 4 | Node pack | The three ops as nodes in the campaign-orchestration node pack. |
| 5 | AI exchange | Chat deep links and one `EmbeddedChatPanel`; no new chat, no new envelope. |
| 6 | Agent pack | Existing agents; labels only (D8). |
| 7 | Public surface | None. |
| 8 | RBAC | Results, overview, home: `workspace:read` via `loadCampaignScoped`. Generate, schedule, follow-up: `workspace:write` + autonomy policy. Approving a budget move keeps ADR 0952's gate. |
| 9 | Replay / fork | Generate and scheduled launch start ordinary chain runs. Nothing new on `run.metadata` beyond the existing campaign run tag. |
| 10 | Frontend | Inside the `campaign-orchestration` / `campaigns` feature packages; shared `ui/`; tokens; dark-mode parity; four locales. |

## Phases

Each phase is one or two PRs. Each must pass the per-PR bar (targeted tests, ratchets
and census, tsc, `ci:quick`, frontend build) and is sent READY to the openwop-app
release machine. Backend ships before frontend.

| Phase | What | Gate |
|---|---|---|
| P1a | `host/campaignResults.ts`; `summarizePerformance` extracted; `funnelByPlatform` on it; connectors + intel sections registered; `GET …/campaigns/:id/results`; parity test (sabotage-witnessed) | backend |
| P1b | `CampaignResultsPanel` on Measure: four tiles (spend vs budget + pace, orders vs goal, cost per order vs target, return on ad spend), by-channel table, tracking line, Sync now, Ask the Analyst, approve / "Not now" on budget moves; frontend intel client passes `campaignId`. "Not now" needs no new route: Approve and Not now decide the plan's own Inbox approval (`approval:<approvalId>`) through the shared review store, and a rejection already withdraws the plan (ADR 1022) | after P1a deployed |
| P1c | Turn `campaign-intel` on in production | user yes |
| P2 | Preflight check registry + pixel / spend-cap / tracking-tag checks; one Launch screen; `launchAt` + scheduled start | backend then frontend |
| P3 | Progress reason codes; overview sections; `LinkedWork` moved | — |
| P3 (0570 follow-up) | Plan↔campaign link UI: "Part of campaign X" with Link / Change / Unlink in the plan editor; "Link a plan" on the Plan step | backend then frontend |
| P4 | Home: header actions, needs-you detail, filters + archived, rows, library, breadcrumb | — |
| P5 | Create workspace: banner, cards, Preview/Edit, Generate (`startChannel`), "N waiting in Review", Creative Director link | backend then frontend |
| P6 | `BriefEditor` split; Brief step in the campaign; autosave as draft revision | — |
| P7 | Suggested experiment; follow-up campaign (`startFollowUp`) | backend then frontend |
| P8 | Names and statuses; four-locale copy pass; production browser walk; mark implemented | — |

ADR 1154 P6 step 3 (retire the six tabs and old nav entries) stays under ADR 1154.

### Implementation record

| Phase | PR | Merge commit | Tests |
|---|---|---|---|
| P1a results read | #6819 | `6be45148d0` | `backend/typescript/test/adr1246-campaign-results.test.ts` |
| P1b Measure results panel | #6851 | `ab78f2bbd9` | `frontend/react/src/features/campaign-orchestration/__tests__/campaignResultsPanel.test.tsx` |
| P1c `campaign-intel` on in production | — (toggle, user yes in session 87; ON at `/feature-toggles`, `campaign-intel.multi-touch` left off) | — | seen live on the walk below ("Budget across all campaigns" on Measure) |
| P2 launch-check registry (backend) | #6852 | `076f9a41ae` | `backend/typescript/test/adr1246-p2-preflight-checks.test.ts`, `backend/typescript/test/preflight-channel-features.test.ts` |
| P2 one Launch screen (frontend) | #6857 | `29518f0dff` | `frontend/react/src/features/campaign-orchestration/__tests__/campaignStepDepth.test.tsx` |
| P2 "Launch later" / scheduled start | #6963 | `4e624d2618` | `backend/typescript/test/adr1246-p2-scheduled-launch.test.ts` |
| P3 reason codes | #6967 | `5ded64596a` | `backend/typescript/test/adr1154-p2-campaign-progress.test.ts` |
| P3 overview reads, never stores | #6968 | `257c244fab` | campaign-orchestration overview cases |
| P3 (0570 follow-up) plan↔campaign link UI | #7034 | `70b08809ec` | `backend/typescript/test/adr0570-plan-link-routes.test.ts`, `frontend/react/src/features/campaign-studio/__tests__/planCampaignLink.test.tsx`, `frontend/react/src/features/campaign-orchestration/__tests__/campaignPlansSection.test.tsx` |
| P4 Home view filter and counts (backend) | #7015 | `3bf9e9a0a5` | campaign-orchestration home cases |
| P4 Home as designed (frontend) | #7016 | `a5f502426a` | `frontend/react/src/features/campaigns/__tests__/campaignStudioHome.test.tsx` |
| P5 Generate, `startChannel` + `scheduleLaunch` surfaces (backend) | #7017 | `bee1af8d0c` | `backend/typescript/test/adr1246-p5-start-channel.test.ts` |
| P5 Create workspace (frontend) | #7018 | `25e9218ec5` | `frontend/react/src/features/campaign-orchestration/__tests__/createWorkspace.test.tsx` |
| P5 follow-up: a re-entered start is `resumed` only once its run exists | #7106 | `7c14747eb8` | `adr1246-p5-start-channel.test.ts` (7b, 8) |
| P6 brief draft beside the brief (backend) | #7020 | `0bfa2714f3` | brief draft cases (autosave never demotes a confirmed brief; viewer refused) |
| P6 one shared BriefEditor, Brief step in the campaign (frontend) | #7071 | `c794fd9e85` | `frontend/react/src/features/campaign-brief/__tests__/briefEditor.test.tsx` |
| P7 follow-up campaign + suggested experiment (backend) | #7123 | `bdb3dd2688` | `adr1246-p5-start-channel.test.ts` (P7-1..5, P7-2b: a stale parent core message stays stale), `adr1246-campaign-results.test.ts` (P7 cases), `adr0942-p2-action-classes.test.ts` |
| P7 cross-tenant coverage for the follow-up route | #7158 | `6169485064` | `backend/typescript/test/adr1185-iso10-cross-tenant-routes.test.ts` |
| P7 Measure's suggested experiment and follow-up (frontend) | #7119 | `dc7b7d38cf` | `campaignResultsPanel.test.tsx`, `experimentsCreate.test.tsx` |
| P8 names, Live status, four-locale copy pass | #7126 | `3641488e5b` | `backend/typescript/test/campaign-orchestration.test.ts` ("guided-flow names … exactly one Analyst"), `campaignGuidedFlow.test.tsx` ("an active campaign shows Live") |
| P8 copy finish: "core message" everywhere, honest campaign chip | this PR | — | `briefEditor.test.tsx` (linked-campaign chip cases) |
| ADR 1154 P6: homes for Operations, Performance, Intelligence | #7160, #7159 | `b17eee8f18`, `ad46370188` | `backend/typescript/test/adr1154-p2-campaign-progress.test.ts` (attention cases), Home / Review / Measure cases |
| ADR 1154 P6 step 3: six tabs retired | #7211 | `ead53947ee` | hub and guided-flow cases (under ADR 1154) |

**Production walk (P8), 2026-12-22, live commit `f31ea526a8`**, from a signed-in
browser on app.openwop.dev:
- the Home shows Needs you with a client request (an Open request link) and the
  campaigns on the six-step path, and the Library with the Playbooks, Client
  requests, Import and sync results, and Cross-campaign intelligence cards;
- the campaign page's step rail works, Brief through Measure;
- Measure shows Import results (`/campaign-performance?…&open=import`), Connect a
  platform (`&open=sync`) and Budget across all campaigns
  (`/campaign-intelligence?org=…`);
- Start a follow-up campaign made a draft follow-up whose approved core message
  carried over; it opened on its Brief step with the inline editor and appeared on
  the Home at Brief, step 1 of 6;
- the old `/campaign-studio?tab=campaign-ops` link opened `/campaign-ops`;
- no console errors.

Two copy defects found on the walk are fixed in the PR that marks this ADR
implemented: the Brief step's core-message card still read "Messaging kernel", and
the brief's campaign chip said "Finalized →" on a draft campaign (every brief has a
draft campaign from ignition, ADR 0941), now "Campaign →" unless `finalizedAt` is set.

> **DECIDED 2026-12-19 (user, release manager session 76): ADR 0570 is superseded
> by ADR 0941 + this ADR (P3/P5), and its one missing piece is built here under P3.**
> The plan↔campaign route (`PUT/GET/DELETE …/campaign-studio/orgs/:orgId/canvases/:canvasId/campaign`,
> ADR 0941 P2) had no frontend caller, so a marketer could not link a plan from the
> product. Now:
> - the plan editor shows "Part of campaign X" (a link to the campaign) with Link,
>   Change and Unlink (`campaign-studio/PlanCampaignLink.tsx`, the type's
>   `ToolbarExtras` slot; write controls follow the editor's write access, which the
>   slot now receives as `writeAccess`);
> - the Plan step lists the campaign's plans with Open and Unlink, and "Link a plan"
>   picks from the org's plans (`campaign-orchestration/CampaignPlansSection.tsx`);
> - both pickers are the shared `ui/Combobox`; a failed read is a failure, never
>   "not linked" (ADR 0570 D3, as `campaignLinks.ts` already does).
>
> Backend, host-extension only (no wire, no RFC): `GET …/campaign-studio/orgs/:orgId/plans`
> lists the caller's readable plans in that org (never another org's project plan)
> with each plan's campaign, and `loadPlan` now refuses an org-owned plan reached
> through another org's path (uniform 404, ADR 1160 D2), closing a cross-client link
> that a person with write in both orgs could make. Re-open criteria for a
> plan-node-level link stay in ADR 0570's supersession note (PR #7022).

## Risks

| Risk | Mitigation |
|---|---|
| Generate and scheduled launch spend money unattended | Existing chains only; autonomy policy and preflight evaluated when they fire; ads start paused. |
| Autosave unpins an approved message | Draft revision only; sabotage-witnessed test. |
| Home read slows with filters and archived | Still one read of campaign + brief rows; counts on the server; no per-campaign event replay. |
| A slow section stalls Measure | Per-section 5 s bound; `failed: timeout` for that section only. |
| Section shapes drift from their owners | Each owner declares its own section type (module augmentation); the parity test pins the shared arithmetic. |
| Splitting the brief page breaks `/campaign-brief` | One component on both pages; existing brief tests stay green. |

## Addition 2026-12-22: the Studio menu, goal start and the step screens

User decision: the design's eight menu sections appear only inside Campaign Studio, and the design's look goes to the whole app (that half
is an addition to ADR 1267).

**Studio menu.** Studio is a per-browser-tab mode. A campaign page enters it, pages in the shared section list keep it, and "Leave
Campaign Studio" or any other page ends it. Reload keeps it; a shared link follows its address. The menu is a `studio` projection of
`resolveNav`, drawn by the one `Sidebar`. It ignores `hiddenWhenFeature` only: toggles, plan locks, permissions, admin tier and hidden
entries still apply. The command palette stays app-wide.

- From 840px the labelled rail is the default, as drawn, and Studio remembers its own expanded choice. A section with several entries
  opens them below it in the rail (`NavRailSection`), one section at a time; a section with one entry is a plain link.
- An admin does not see the second admin menu on Pages, Media or Knowledge while in Studio. The access check does not change, and one
  visible way to the admin area stays.
- The section list is one module, shared with the "All pages" page and its Campaign Studio filter.

**Goal start.** The goal box opens the one chat, scoped to the Brief Strategist, with the text filled in and not sent. `create-brief`
gains an optional, validated goal number, budget and dates, and returns a link to the campaign. No new agent, chain or chat.

**Drawn but not built; no control is shown for these.**

- Plan: ten-week timeline, "Confirm plan", budget split by channel (no screen lets anyone enter a split).
- Create: Pictures card, "Draft everything left".
- Review: claim marks, version compare, one-click fixes.
- Launch: test event, launch without one channel.
- Draft run: stop all, budget cap.
- Setup: test event.

Lessons and review comments are covered by #7307 and #7309.

## Open questions

- [x] Which analyst agent keeps the "Analyst" label (P8): Campaign Intelligence
      Analyst (decided in P8; see the D8 as-built note).
- [x] `launchAt` scheduler: the existing scheduler, as a one-shot job with a fire
      gate (decided in P2; see the D5 correction note).

## P9 — Material 3 layout of the shared frame (added 2026-12-22)

Status: Accepted (2026-12-22, user direction). Layout only: no route, read, permission
or stored field changes, and every action that was on these pages is still on them. It
sits here, not in ADR 1267, because it decides how the studio is arranged; the look
comes from ADR 1267's tokens, and no token is added.

- **Step track.** `ui/StepRail` keeps its props and its semantics (a named `nav` of
  links). It is now one connected track. All five server states stay visible, in words
  and with one glyph each: the drawing has only three, and drawing "needs you" or
  "unknown" as "not started" would hide them.
- **Header.** `CampaignDetailPage` uses `ui/PageHeader`. On a step the title is the step
  and the campaign is named under it and in the breadcrumb.
- **Closing bar.** `StudioActionBar` ends every guided page. It holds the "Next" line
  that sat under the rail, plus links to the step before, the overview and the step
  after. Those links are plain navigation to pages the track already reaches. The bar is
  not sticky: a fixed bar would cover focused fields and the chat launcher.
- **Overview.** The next step leads; linked work sits beside what is decided, what is
  ahead and activity. Each decided row has a "Change" link to the step that settles it.
- **Home.** A start card, "Needs you" as tinted cards, the campaigns as a list of cards
  (it was a table that scrolled sideways on a phone) and the Library with icons.
- **The start card asks for a name, not a goal.** The drawing asks "What do you want to
  achieve?" and offers "Draft the campaign". Nothing drafts a campaign from a sentence,
  and `POST …/campaigns` takes only a client, a name and a product, so a typed goal
  would be lost or misfiled. The card fills in the existing "New campaign" dialog.

Not built, because the feature behind it does not exist: "Start from a page or file" and
"Copy a past campaign" on the home, and a Pause button (the status menu does it). The
phone drawing's floating "New campaign" button is left out: the chat launcher already
holds that corner.

Tests: `StepRail.test.tsx` (five glyphs), `campaignGuidedFlow.test.tsx` (step title,
closing bar with and without a progress read), `campaignOverview.test.tsx` ("Change"
links), `campaignStudioHome.test.tsx` (start card, list rows).
