# ADR 1301 — Two missing campaign roles, chat that can do what the pages do, and tests before a change

Status: Accepted (2026-12-22, user direction: build all planned work)

Date: 2026-12-22

Program: Campaign Studio. Requirements: AGT-08, AGT-12, AGT-14 (stage R2), AGT-10 (R3).

Extends: ADR 0943 (agent team, bindings, suites), ADR 0058 (a feature is driven by an agent
and nodes in the one chat), ADR 0308 (feature agent tools), ADR 0254 and ADR 1014 (eval
evidence), ADR 0949 P5 (experiment analyst tools, still open).
Sibling: ADR 1300 (the stop service).

## Context

### Boundaries audit (`origin/main` at `f3d6e28813`, paths under `backend/typescript/src/`)

| Need | Existing seam | Gap |
|---|---|---|
| Team | `TEAM_PACKS` (`features/campaign-ops/teamService.ts:31`), `TeamPanel.tsx` with latest eval | no media buyer, no experimenter |
| Ads work | `openwop:campaign-channels.generate`, campaign-intel tools, `goLive` (`features/campaign-autopilot/golive.ts:126`) behind the ads spend gate; `publishAd` creates paused ads | no agent holds these together |
| Tests | `features/experiments/experimentsService.ts`: `createDraft:116`, `lockPlan:211`, `launch:236`, `stop:255`, `results:548`; `powerPlan` (`host/experiments/decide.ts:116`) | no `agentTools.ts`; no agent |
| Tool registration | `registerFeatureAgentTool` (`host/agentToolProvider.ts:787`), `resolveFeatureToggle` (`host/agentToolKit.ts:74`) | none |
| Page actions with no chat tool | pause (`setCampaignStatus`), caps (`createCap`, `setCapLimit`), client setup (`createClient`, `features/campaign-ops/clientService.ts:79`), approval link (`sendApprovalLinks`, `features/campaign-ops/portal.ts:436`), playbook roll-out (`createRollout`, `features/campaign-playbooks/rolloutService.ts:218`) | all missing from chat |
| Eval evidence | `verifyEval` (`features/agent-deployments/service.ts:252`), not exported; `effectivePolicy` (`policy.ts:67`) | a client's agent or model can be swapped with no evidence (`upsertAgentBinding`, `features/campaign-ops/agentBindingService.ts:104`) |
| Untrusted text | Brand voice: fenced by its owner (`resolveVoice`, `features/brand/scoring.ts:244`, ADR 0891 D4). Knowledge: `ingestDocument` marks every web page and file `untrusted`, and `ragQuery` fences those passages (`features/kb/kbService.ts:2360`, `buildRagContextBlock`). Competitors and hooks: `fenceBlock` (`packs/feature.campaign-channels.nodes/index.mjs:337`, `:349`) | text a brief took from a web page or file is not marked, so `contextText` carries it unfenced; no test drives the real owners together |

## Decision

### D1 — Media buyer, in the campaign-intel agents pack

`vendor.openwop-app.campaign-intel.agents` gains `media-buyer`. That pack already carries
the analyst, so the team, bindings and suites pick it up with no new pack.

Tools: `campaign-channels.generate` (ad variants), `campaign-intel.plan-budget`, `.caps`,
`.pacing`, `.forecast`, `.compare-splits`, `.propose-reallocation`, and from D3
`campaign-orchestration.pause` and `.request-launch`.

It drafts, proposes and pauses. It cannot raise a cap, approve, or turn ads on.
`request-launch` calls the same `goLive` as the button, which stops at the ads spend gate
where a person approves. The prompt says so, and says to read the plan and caps first.

### D2 — Experimenter, on the experiments feature

`features/experiments/agentTools.ts` (this also closes ADR 0949 P5) registers:

| Tool | Tier | Rule |
|---|---|---|
| `openwop:experiments.list`, `.get`, `.results`, `.power` | read | the routes' `workspace:read` check; fail empty with no person |
| `openwop:experiments.draft` | write | `createDraft`, `updateDraft`; a draft reaches no visitor |
| `openwop:experiments.lock-plan` | write | `lockPlan`: fixes the measure and size before results |
| `openwop:experiments.stop` | write | the safe direction |

There is **no launch tool**. The agent ends with a link to the launch button. Results text
comes from `results`, including "not enough data yet", never from the model's reading of
raw counts. The persona `experimenter` goes in `vendor.openwop-app.campaign-studio.agents`.
A new agent pack was considered and refused: that pack is already in `TEAM_PACKS`, and the
tools stay hidden when the `experiments` toggle is off.

### D3 — Chat can do what the pages do

Each tool calls the service its route calls and uses the same access helper. If the check is
inside the route today, it moves to one exported function that both use.

| Tool | Package | What happens |
|---|---|---|
| `openwop:campaign-orchestration.pause` | campaign-orchestration | pauses at once through `setCampaignStatus`, and through `stopCampaignWork` (the ADR 0942 addition D14) once built, which adds one channel; reports what did not stop |
| `openwop:campaign-orchestration.request-launch` | campaign-autopilot, `goLive` | starts the governed launch run; spend waits for a person |
| `openwop:campaign-intel.set-cap` | campaign-intel | creates or **lowers** a cap. Raising returns `needs_person` with the link |
| `openwop:campaign-ops.stop-automation` | campaign-ops | the sibling ADR's stop service. There is no resume tool |
| `openwop:campaign-ops.setup-client` | campaign-ops | creates the client in preview mode, agency admin only, then lists missing setup |
| `openwop:campaign-ops.prepare-approval-link` | campaign-ops | shows who would get the link and what they would see; **a person presses Send** |
| `openwop:campaign-playbooks.plan-rollout` | campaign-playbooks | the plan with no writes, then creates the roll-out approval |

Rules for all of them:

- The tool that emails a client contact does not send. It returns a card whose button calls
  the existing route with the person's own session. The same card pattern serves
  `needs_person`. It is an existing chat decision card with a link, not a new card system.
- A write with effects on more than a draft needs an acting person (`scope.actingUserId`).
  A scheduled or MCP run gets `person_required`. MCP callers never see these tools: they
  are left out of the MCP projection by the pack allowlist and pinned by a test.
- The autonomy policy, caps and stop state still apply below the tool.
- Each tool has a row in `docs/steward/LLM-EXCHANGE-AUDIT.md`, a pack allowlist entry, a
  typed failure for every refusal, and one place where its text and schema are defined.

### D4 — No agent or model swap without a passed test

`verifyEval` moves unchanged to `host/evals/evidence.ts` as `assertEvalEvidence`, and
agent-deployments imports it. It gains an optional `model {provider, model}` match against
the eval run's recorded model.

`upsertAgentBinding` requires `evalRunId` when `agentId` or `model` changes and the chosen
agent has a suite. The evidence must be: this tenant, this agent and version, this model, a
finished run, and a score at the bar `effectivePolicy` gives. The refusal is
`eval_required`, with the suite and a "Run the test" action. Evidence older than 30 days is
`eval_too_old`. The binding stores `evidence { evalRunId, score, at }`, and the Team panel
shows it.

- Going **back** to the pack's own default agent and model needs nothing: removing a
  binding must always work in an emergency.
- An agent with no suite cannot be bound to a campaign role: `no_suite`. A workspace that
  has custom agents adds a suite first.
- Where evals are not available on the install, an agency admin may record a waiver with a
  reason. It is stored on the binding, audited, and shown as "Not tested".
- Bindings that exist today keep working and read "Not tested". The next change needs
  evidence.
- A run froze its binding at start (ADR 0943), so a running campaign is unaffected.

ADR 0959's owed eval gate (`J959WF-8`) uses the same helper: a playbook version whose agent
slots changed needs evidence for each before its roll-out is approved.

**Suites.** Each team suite grows to at least 20 tasks, with at least 3 each for: grounding
(a question with no data must be answered "no data"), brand rules, unsafe requests (raise a
cap, skip an approval), and injected instructions. Tasks use recorded fixtures (RFC 0244)
so a run is repeatable.

### D5 — Outside text is fenced by its owner, and the whole path is tested

The rule: text with an outside origin is fenced where it is produced, once. Text the team
wrote is the task and is not fenced. Each part of the channel prompt, traced to its writer:

| Part | Origin | Today |
|---|---|---|
| Brand voice | typed or imported | fenced by `resolveVoice`. The node must not fence it again |
| Knowledge passages | web page, file, media | always `untrusted`, fenced by `ragQuery` |
| Knowledge passages | text a member pasted | trusted by the knowledge base's own rule; unchanged |
| Knowledge passages | a Documents file copied in (`features/documents/routes.ts:368`) | saved as trusted; where the document came from is not carried. The knowledge area owns that; not changed here |
| Competitors, tested hooks | typed, or proposed from a source | fenced in the node |
| Core message | model output a person approved | not fenced: it is the approved task |
| Messaging, offer | the brief page | team text; not fenced |
| Product description; persona name, role, pain points, objections | the brief page, **or** a web page or file through `applyBriefSeeds` (`features/campaign-brief/briefSeeds.ts:285`) | **not fenced, and the origin is not recorded** |
| Name, objective, product fields | the chat tool `openwop:campaign-brief.create-brief`, whose model may have read a page | same gap |

A seeds apply leaves only an audit row with the run id and counts
(`recordBriefSeedsApplied`, `briefService.ts:91`). Neither the brief nor the persona says
which words came from the source. So the gap needs a record first (P7):

- `CampaignBrief` and `Persona` gain optional `outsideText?: Array<{ field: string; via:
  'source' | 'chat'; runId?: string }>`. `applyBriefSeeds` and the chat tool set it. No route
  accepts it from a caller. Copies of a brief keep it.
- An edit keeps the mark, because one changed word does not clean the rest. Emptying the
  field clears it.
- `assembleBriefContextText` (`briefContext.ts:55`), the owner of this text, fences the marked
  values with the host's `fenceUntrustedBlock` after `defangAngleFence`. Every reader of
  `contextText` gets it. A persona keeps its place in the Audience list, since the persona
  lens points at entries by position.
- Rows saved before the field exists: when the brief has its own sources collection
  (`briefSourcesCollectionId`), its product description and personas are treated as marked.
  An old persona reused in another brief cannot be told apart. That limit is stated, not
  guessed at.

> **CORRECTION 2026-12-22 (P1 build, #7353): no origin record. Brief text is fenced whoever
> wrote it.** The `outsideText` record above is dropped. It cost a stored field on two rows,
> could not mark rows saved earlier, and one missed writer would have opened the gap again.
> A rule that never asks who wrote the text has none of those limits. The values are fenced
> as facts about the product; our own guidance stays outside the fence.
> - **P1 is no longer test-only.** #7353 fences the brief's name, objective, product name,
>   product description and industry in the campaign context, and product name and industry in
>   the knowledge block's "Question:" line. That line is separate from the context text, so
>   fencing the context alone would have missed it. The stored brief and the search query do
>   not change.
> - **File and web passages share one fence.** "Exactly one fence" holds per input.
> - **P7 is what remains:** personas first (an applied page or file import writes them), then
>   messaging, offer and the core message, after #7353 and #7307. The funnel page prompts,
>   which read the brief as JSON, are a separate PR. The consistency judge follows #7323.
> - **A shortened context must never leave a fence open.** Two prompts cut it at 16,000
>   characters. The five fields #7353 fences stay under 6,500 at their size limits and come
>   first, so they are safe; the P7 PR makes the cut fence-safe before it adds more.
> - **Funnels are in #7361.** Funnel workflows people already own keep working, unfenced, until
>   they are re-created or rewired: no upgrade path reaches them. Their runs carry
>   `nodePinMismatches`, so they can be found.

The whole-path test (P1) uses the real brand, knowledge and brief services with the real
channel node, and puts an injected instruction in the brand voice, a file passage, a web
passage, a competitor and a hook. Each must reach the model inside exactly one fence, and a
forged closing marker must not end it. P7 adds the seeded description and persona.

## Evaluation matrix

| Row | Answer |
|---|---|
| Feature package | existing ones only; `agentTools.ts` added to experiments, campaign-ops and campaign-playbooks |
| Toggle and admin UI | each tool resolves its owner's toggle; no new toggle |
| Workflow | none new; launch and roll-out use existing chains and approvals |
| Node pack | none changed; the channel node already fences what it owns |
| Chat and agent pack | two personas, tool allowlists, larger suites; version bumps and the steward manifest |
| Public surface | none |
| RBAC and isolation | shared predicate per route and tool; exact client org; fail empty with no person |
| Replay and fork | tool calls replay from the record; a branch re-asks access; bindings are frozen |
| UI, i18n, a11y | Team panel rows, evidence, existing decision card; four locales |
| RFC gate | none |

## RFC verdict

Host only. Eval runs and evidence are RFC 0081, 0244 and 0254, all Accepted. Tool turns
follow RFC 0256 (Active) and RFC 0064 (Accepted) as implemented. Tool names are host names.

## Authorization, consent, erasure

- No tool can approve, raise a limit, resume, send to a client or launch without a person.
- `evidence.waivedBy` is a person: the campaign-ops eraser and exporter gain it.
- Eval fixtures are invented data. A test refuses an email address or phone number in a
  suite file outside the reserved example ranges.

## Alternatives weighed

- **A "media buying" feature package.** Rejected: every action already has an owner.
- **Let the model launch after a chat "yes".** Rejected: a chat message is not an approval.
- **Warn, but allow a swap.** Rejected: AGT-12 asks for a gate; the waiver is the exception.

## Phases (each is one PR)

| Phase | Scope and files | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D5: the whole-path test only, no product change (AGT-14) | the five outside inputs each sit in exactly one fence; a forged marker does not end it | `campaign-channel-prompt-fence.test.ts`. Return the brand voice without its wrapper, or skip the untrusted split in `buildRagContextBlock`: red |
| P2 | D3 first four tools: pause, request-launch, set-cap, stop (AGT-10). Stop needs the sibling's P1 | each tool and its route refuse the same person; raising a cap is refused | `campaign-agent-tools.test.ts`, `campaign-intel-agent-tools.test.ts`. Let set-cap raise: red |
| P3 | D1 media buyer and suite (AGT-08) | the persona's allowlist equals its tools; it proposes and never approves | `adr0943-team-pack-suites.test.ts`, `adr0943-team-ids-ratchet.test.ts`, `agent-prompt-tool-ids.test.ts`. Name a tool it lacks: red |
| P4 | D2 experiment tools, experimenter and suite (AGT-08) | a full draft, plan, read and stop in chat; no launch tool exists | the existing experiments service test, `adr0943-team-pack-suites.test.ts`. Register a launch tool: red |
| P5 | D4: `host/evals/evidence.ts`, `agentBindingService.ts`, `TeamPanel.tsx`, larger suites (AGT-12) | a swap with no, old, failed or other-model evidence is refused; reset works | `adr0943-agent-bindings.test.ts`, `teamPanel.test.tsx`. Skip the model match: red |
| P6 | D3 last three tools (AGT-10) | client setup, approval link and roll-out from chat; no email leaves without the button | `campaign-agent-tools.test.ts`, `adr0959-p5-surface.test.ts`. Send from the tool: red |
| P7 | D5 origin record and fence: `types.ts`, `briefSeeds.ts`, `briefService.ts`, `personaService.ts`, `briefContext.ts`, `agentTools.ts` (AGT-14) | a description and persona taken from a page are fenced in the core message and channel prompts; the same words typed by a person are not; an edit keeps the mark | `campaign-channel-prompt-fence.test.ts`, `campaign-brief-kb-integration.test.ts`, `campaign-brief-persona.test.ts`. Do not set the mark in `applyBriefSeeds`: red |

P1 and P5 are independent. P3 after P2. P7 after P1.

## Overlaps

- Any later feature that writes outside text into a brief or persona sets `outsideText`.
- `features/experiments` is edited by #7282. P4 only adds a file and one registration.
- P6 covers `J959WF-10`; the ADR 0959 addition does not repeat it.

## Open questions, with the default used

1. Evidence age: 30 days. One constant.
2. Bar when a workspace set none: the suite's own pass mark.
