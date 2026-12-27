# ADR 0354 — Brand guardrails: publish-blocking enforcement, brand hierarchy, persona voice, rule audit

| Field | Value |
|---|---|
| **Status** | implemented (Phases 1, 3–5; P2 folded into P1 — see corrections) — 2026-07-12 · **Addition 2026-12-22: accepted, phases open** (publish checks inheritance persona) |
| **Date** | 2026-07-12 |
| **Feature** | extends **`brand`** (ADR 0155, always-on core per ADR 0170) — no toggle change |
| **Closes** | `CSG-BR-1..4` ([gap register](../CAMPAIGN-STUDIO-GAP-FINDINGS.md)) |
| **Composes** | `host/adsAdapter.ts` gates (ADR 0167), approvalService, publish last-mile paths (ADR 0162/0166), campaign-brief personas (ADR 0156) |
| **RFC verdict** | **Host-ext, no new RFC.** |

## Context (boundaries audit)

The scorer is real (hybrid 60% deterministic / 40% LLM-judge, banned-phrase caps ≤30 —
`brand/scoring.ts:57-135`, `packs/feature.brand.nodes/index.mjs:61-142`) and injected into every
generation prompt (`resolveVoice`, `scoring.ts:149-186`). But compliance is **explicitly
non-blocking** (`packs/feature.campaign-channels.nodes/index.mjs:138-151`); `governance.
requireApproval` is advisory (`brand/types.ts:101-102`); `parentBrandId` exists with no cascade
(`types.ts:184`, deferred at ADR 0155:54); voice resolves by channel/register only (`scoring.ts:149`);
rule edits are unaudited. Enforcement chokepoints already exist and are the right owners: the
**adsAdapter spend/audience gates** (`adsAdapter.ts:279-322,963-996` — the single point node calls
can't bypass) and the publish last-mile handoffs.

## Decision

1. **Publish-block policy (CSG-BR-1).** `Brand.governance.compliance` gains
   `blockPublish: 'off' | 'critical' | 'threshold'` (+ `blockThreshold`, default 60). Enforcement
   lives at the **existing gates**, not in generation:
   - `adsAdapter.publishAd`/`updateBudget`: alongside the spend gate, a compliance gate — under
     `critical`, a banned-phrase (score-capped) result **forces `requires_approval`** through the
     same approvalService flow the spend gate uses (never a silent block; a human can override with
     the approval). Under `threshold`, score < `blockThreshold` does the same.
   - The draft handoff legs (CMS/email/document publishes, ADR 0162/0166) apply the same policy
     before promoting a draft.
   - **Fail-closed:** if scoring errors while `blockPublish != 'off'`, treat as non-compliant →
     `requires_approval` (mirrors the audience-gate default-deny posture).
   Generation itself stays non-blocking (drafts always land for iteration) — the gate is at the
   *edge where content leaves the tenant*, which is where the money/reputation risk is.
2. **Brand hierarchy cascade (CSG-BR-2).** `resolveEffectiveBrandRules(brandId)`: walk
   `parentBrandId` (cycle-guarded, depth ≤ 5); **banned phrases and avoid-lists are additive down
   the chain** (a child can extend, never remove); voice/tone fields override nearest-wins. Scorer +
   `resolveVoice` consume the effective set. Pure function, unit-tested.
3. **Persona voice dimension (CSG-BR-3).** `ChannelVoiceRule` gains optional `personaId`;
   `resolveVoice({ channel?, register?, personaId? })` prefers the persona-specific rule, falling
   back to the channel rule. The brief context assembler (ADR 0156) passes the brief's persona ids.
4. **Rule audit trail (CSG-BR-4).** Append-only `brand:audit` rows (who/when/field-level before →
   after) written by the brand service on every rule mutation; listed read-only on the brand page.
   Compliance *decisions* remain replay-safe node outputs (unchanged).

## Phases

| Phase | Ships | Gaps |
|---|---|---|
| 1 | `blockPublish` policy + adsAdapter compliance gate (requires_approval path) + fail-closed | BR-1 |
| 2 | Draft-handoff legs honor the policy | BR-1 |
| 3 | Effective-rules cascade (pure fn) wired into scorer + resolver | BR-2 |
| 4 | Persona voice rules + assembler passthrough | BR-3 |
| 5 | Rule audit rows + FE list | BR-4 |

## Matrix highlights

Feature stays always-on core (ADR 0170); the *policy* defaults `blockPublish:'off'` so behavior is
unchanged until a tenant opts in. Packs: `feature.brand.nodes` bump (`compliance-check` reads
effective rules). Replay/fork: gate outcomes ride the approvalService rows (fork-stable keys, the
spend-gate precedent). RBAC: policy edits = the existing brand governance surface (`accessControl`);
audit rows read = `workspace:read`.

## Alternatives weighed

- *Block at generation time*: rejected — kills the iterate-on-drafts loop; the leak risk is at
  publish/dispatch, so the gate belongs at the adsAdapter/handoff chokepoints.
- *Hard block with no human override*: rejected — `requires_approval` keeps a governed escape hatch
  and reuses the existing approval UX instead of a new refusal surface.
- *Score-cascade across brands via duplication*: rejected — effective-rules resolution keeps one
  source of truth per rule.

## As-built corrections (2026-07-12)

- **P2 folded into P1**: the draft-handoff legs (CMS/email/document drafts) are the
  ITERATION space — blocking them contradicts this ADR's own edge principle. The one real
  egress edge is ads dispatch; drafts keep their attached compliance reports. No handoff-leg
  gate shipped (deliberate).
- **Host/feature boundary**: adsAdapter (host) gates via a REGISTERED checker seam
  (`setAdsComplianceChecker`) — the brand feature builds the checker
  (`buildAdsComplianceChecker`), resolving brief→brand lazily through campaign-brief. A
  non-allow verdict reuses the SAME campaign-spend approval machinery (`cmpl:`-prefixed
  fork-stable key) — one approval UX.
- **Fail-closed split**: POLICY evaluation failures fail closed inside the checker
  (requires-approval); a checker TRANSPORT crash in adsAdapter logs + allows (a missing
  brand binding must never block unbranded dispatch).
- `critical` covers banned phrases only (open Q1: as suggested). Audit cap 500/brand (Q2).
- **FE policy knob deferred**: the compliance policy is a governance field (API/agent-set);
  a brand-page select ships with the next brand-UI pass.
- **Unbriefed dispatches — tenant-default brand policy SHIPPED (BRAND-CODE-6)**: a
  `publishAd` call with no `briefId` has no brief→brand binding. Rather than leave it
  ungoverned, the checker now consults a **tenant-default brand compliance policy** —
  **Option A**: an additive optional field on the existing host `GovernancePolicy`
  (`brandCompliance: { blockPublish; blockThreshold?; defaultBrandId? }`), NOT a parallel
  store. When it is present, `blockPublish !== 'off'`, and it names a `defaultBrandId`,
  the unbriefed path loads that brand and runs the **same** deterministic scorer the
  briefed path uses (refactored into one shared `scoreBrandCompliance` helper — one
  scorer, two legs). It degrades to `allow` (fail-open) when no policy / `off` / no
  `defaultBrandId` / the default brand row is gone (a configured-but-missing default logs
  a warn — a real misconfig signal), preserving the pre-0354 open posture for unbriefed
  dispatch. Tenant-scoped; an **org-level** default is deferred. Set via the superadmin
  governance route (`PUT …/governance/policy`, `brandCompliance` field); the field
  round-trips through the `GovernancePolicy` Pick allowlist + the GET.
- **Grade-pass hardening (2026-07-12)**: the compliance gate RE-CREATES its approval when
  the mapped `cmpl:` row points at an approval that no longer loads (pruned resolved rows
  must not fall the gate open — BRAND-CODE-1); the checker fails CLOSED on any
  brand-load/scoring crash once a brandId is resolved (fail-open remains only on the
  brief→brand resolver leg — BRAND-CODE-2); the gate scores copy VALUES, not the JSON
  envelope (BRAND-CODE-5); parent-cascaded bans also flow through the
  `ctx.features.brand` surface ops (`checkComplianceDeterministic`/`resolveVoice`), so
  packs see the same effective rules as the dispatch edge (BRAND-CODE-4).

## Phase → implementation record

| Phase | Ships | Evidence |
|---|---|---|
| 1 (+2) | `governance.compliance` policy + `setAdsComplianceChecker` seam + publishAd gate → spend-approval flow | `host/adsAdapter.ts`, `brand/brandService.ts`, `brand/feature.ts`; `test/brand-enforcement.test.ts` |
| 3 | `resolveEffectiveBrandRules` — additive-ban cascade (cycle-guarded, depth ≤5) + scorer `extraBannedPhrases` | same |
| 4 | `ChannelVoiceRule.personaId` + persona-preferred `resolveVoice` + surface/pack passthrough (channels pack 1.5.0) | same |
| 5 | `brand:audit` append-only guardrail diffs (cap 500) + GET `/brands/:id/audit` | same |

### Addition: a brand check a person can run, with each match located (Campaign Studio BRD-05) — 2026-12-18

The scorer's report reached workflows and the brand agent, and no screen. A
writer could not ask "does this draft break this brand's rules, and where?".

- **Located issues.** Each `ComplianceIssue` now also carries `rule` (`banned`,
  `banned-inherited`, `avoid`, `channel-avoid`, `casual`, `length`), the `phrase`
  or `words` it names, and `spans`: `[start, end)` offsets into the checked text,
  in order, at most 50 per issue. Matching is `phraseSpans`, the same rule as
  `containsPhrase` (whole words when the phrase starts and ends in a word
  character, any case). The length rule's span is the part past the limit. The
  fields are additive: `category`, `severity`, `description` and the score are
  unchanged, so a workflow or an agent reading an older shape reads the same.
- **Alternatives are the brand's own.** An avoid-phrase issue lists up to three
  of the brand's sample phrases, and its `suggestion` names them. A brand with no
  sample phrases gets the old sentence and no list. Nothing is generated.
- **The route.** `POST /host/openwop-app/brand/brands/:brandId/check` with
  `{ content, channel? }` answers `{ report, checked }`. It is a read: the brand
  GET's gate (`loadBrandScoped(req, 'workspace:read')`, a uniform 404 otherwise),
  no audit row, no write. It scores over the effective rules, a parent brand's
  bans included, exactly as `checkComplianceDeterministic` does for a workflow.
  `checked` says which channel was applied, whether the brand has a rule for it,
  and how many bans were inherited. Text is capped at 20,000 characters.
- **The screen.** "Check a draft" on a brand's row opens a dialog: paste text,
  choose a channel, and read the verdict, the score, the text with each match
  marked, and one line per rule. Editing the text or the channel takes the answer
  down. The dialog states that the check does not judge tone or accuracy.

Not built: showing a workflow run's own `complianceReport` beside the asset it
produced (the channel node still returns it and no screen reads it); the model
leg of the score; a generated rewrite of the flagged sentence.

---

## Addition 2026-12-22: checks at every publish edge, with a reasoned override (Campaign Studio BRD-06)

### What exists, and what Decision 1 still owes

Decision 1 said the policy applies to ads and to "CMS/email/document publishes". Only ads were built: `setAdsComplianceChecker` (`host/adsAdapter.ts:438`), `buildAdsComplianceChecker` (`brandService.ts:762`), and a `campaign-spend` approval keyed `cmpl:<idem>`. "P2 folded into P1" (§ As-built corrections) covered drafts, not publishing. So a page or an email with a banned phrase goes out with no check. Approving a flagged ad asks for no reason.

The edges that exist, each already the one door for its kind:

| Asset | Door | Approval |
|---|---|---|
| Page | `cmsService.ts` `transitionPage` (`:3585`), `rule.to === 'published'` | `content-publish` (`cms/contentApproval.ts`) when the org uses it |
| Edit of a live page | `updatePage`; shared-section and locale writes | `refuseLiveEdit` when the gate is on |
| Email campaign | `email/sendApproval.ts` `submitForReview`; `emailService.ts` `assertSendAllowed` | `email-campaign-send` |
| Ad | `adsAdapter.publishAd` | `campaign-spend` |
| Social post | None in this repository yet (`social-publishing/postService.ts:9`) | the ADR 0953 addition |

### E1 — One publish check, in the host

`host/publishCheck.ts`:

```ts
interface PublishCheckInput {
  tenantId: string; orgId: string; asOf: string;
  asset: { kind: 'page' | 'email' | 'ad' | 'social'; id: string; version: string };
  fields: Array<{ path: string; text: string; locale?: string }>;
  structure?: unknown;                 // ADR 0933 D2
  brandId?: string; personaIds?: string[]; region?: string;
}
registerPublishCheckProvider(key, fn: (input) => Promise<{ family: string; version: string; findings: FindingDraft[]; matched?: Record<string, string[]> }>)
runPublishCheck(input): Promise<ContentRulesReport & { failed: string[]; matched: Record<string, string[]> }>
```

It is a runner over the ADR 0933 frame (`toFinding`, `normalizeFindings`, `rulesetVersionOf`, `reportDigest`), not a new rule engine. Brand registers `brand`; ADR 1308 registers `claims`; ADR 0933's pure families run inside it (the ADR 0933 addition). A core module cannot import a feature, hence the registry. No model is called.

The brand provider maps the existing scorer: a banned phrase, own or inherited, is `block` when the brand's `compliance.blockPublish` is `critical` or `threshold`; a score below the threshold is `block` under `threshold`; other issues are `info`. Under `off`, everything is `info`. The policy stays where it is, on the brand.

**Which brand?** In order: the asset's `brandId`; its campaign's brand (an email by `marketingCampaignId`, a page by the run that created it through `campaignForRun`, an ad by its brief); the org's only active brand; the tenant's `GovernancePolicy.brandCompliance.defaultBrandId`. Two or more active brands and none named: the check says `brand_not_chosen` (info). `Page.brandId?` is a new optional field, validated in the org, stamped by `createDraftPage` when the run has a campaign, and editable on the Page tab.

> **Correction (2026-12-22, from the code read before P6):** for a page, the site's chosen brand (`getSiteBrandId`) comes before "the
> org's only active brand". Without it, an org with several brands and no workspace default would get no check on its site at all.
> The input also gains an optional `channel`, which a brand's length and avoid-phrase rules need, so a social post can use the same
> check. If the brand or its rules cannot be read, publishing is refused with a typed error; it is never let through.
>
> **Second correction (2026-12-22, while building P6a, #7368):**
>
> - **Pages get their own rule, off until someone sets it.** This ADR had pages follow `compliance.blockPublish`. But `main` ships that
>   setting as "Hold ads for approval" with the words "This rule covers ads only" (`8ab470c89a`), so a brand that turned it on for ads
>   would have started blocking pages without being asked. Nothing is copied from the ads rule (owner question 20).
> - **An edit to something already live is judged only on what it adds.** The input gains `previous` and `group` for this. An old phrase
>   does not stop an unrelated fix.
> - **Rollback is free only to a version that was live before.** A version that never was is checked like any publish.
> - Not covered: product and record lists filled in when the page is shown, and content already live when a rule is turned on.

**Fail closed.** A provider that throws or passes 5 s is `failed`. Once a brand with a non-`off` policy is known, or cannot be read, `failed` counts as `block`. The ads adapter's "checker crashed — proceeding" branch changes to `requires-approval` for the same reason.

### E2 — Pages

`transitionPage` runs the check next to `assertNoPublishBlockers`, on the page as readers get it (`resolveSharedRefs`, every published locale). A block uses the refusal every lane already handles: `422 validation_error`, `reason: 'publish_blocked'`, with a new blocker `{ rule: 'content', finding }`. So the routes, approval decide, schedules, experiment promotion, campaign-ops writes and the run lane all meet it. `updatePage`, a shared-section edit and a locale release on a **published** page check only what they introduce (`introduced`, ADR 0933 D4), so an old problem does not stop an unrelated fix. A scheduled publish that is blocked cancels the schedule and notifies its author, like a changed page today. Rollback to an earlier live version (ADR 1280) is always allowed and is checked as information only: taking a bad page back must never be harder than publishing it. The reserved system site is exempt, as in `liveEditGateActive`.

### E3 — Emails and ads

- **Email.** `submitForReview` runs the check on the pinned template version and puts `emailSend.contentCheck { digest, findings }` on the approval row, inside `reviewHash`, so the approver decides on what they saw. `assertSendAllowed` runs it again before a new send (approval on or off) and refuses `content_blocked`. A send already under way continues on its frozen bytes.
- **Ads.** The checker calls the same brand provider. The compliance approval stores the findings, and approving one needs a reason.

### E4 — The override

A blocked publish can go ahead only when a person with `host:org:manage` in the org says why.

- `publish`, `approve` and the email send and approval routes take `contentOverride: { digest, reason }`; the reason is 10 to 500 characters. The digest must equal the report just computed, else 409 `content_check_changed` with the new findings.
- Recorded on the asset's own row: `contentCheck: { digest, rulesetVersion, at, blocked: ruleId[], claimIds?, override?: { by, at, reason } }` and with `appendAudit(tenantId, 'content.publish_overridden', { asset, digest, ruleIds, by, reason })`. For ads it is the approval's `decidedBy` and `note`; `registerApprovalVoteHooks('campaign-spend', …)` refuses an approve of a compliance row without a note, `400 override_reason_required`.
- An override covers one asset version and one digest. Any edit, or any rule change, needs a new one. Schedules and runs can use a recorded override that still matches; they can never make one. No agent tool can override.
- A person without the authority is offered "Send for approval" when the org uses approval, else is told who can decide.
- `override.by` is erased and exported by the page and email owners' existing erasers.

### E5 — Default

Existing brands keep their stored rule (absent means `off`). The editor starts a **new** brand at `critical`, visibly, and the client setup check (ADR 1278) shows "Brand rules only advise" when it is `off`. The control's help text now names pages, emails and ads.

## Addition 2026-12-22: what a child brand inherits (BRD-09)

`resolveEffectiveBrandRules` (`brandService.ts:634`) returns inherited bans and avoid phrases, and every caller uses only the bans. Decision 2 said the scorer and the voice use the whole effective set.

- **Always inherited, additive:** banned and avoid phrases. The avoid list now reaches the scorer and the voice block.
- **Inherited by choice:** `Brand.inherits?: Array<'voice' | 'positioning' | 'channels' | 'visual' | 'checks'>`. Absent means none, so no existing child brand changes. For a group that is on, a field the child left empty comes from the nearest parent that has it. Channel rules combine by (channel, persona), nearest first. `visual` fills `creativeLocks` field by field, and a parent's required disclaimer is kept unless the child sets its own. `checks` takes the stricter rule of the two.
- One function `resolveEffectiveBrand(tenantId, brandId) → { brand, from: Record<field, { brandId, name }> }`, with today's cycle, depth and org guards, replaces the per-caller merging in `surface.ts`, `routes.ts`, `scoreBrandCompliance`, `campaign-ops/clientContext.ts` and the creative renderer's lock read. The stored row is never written with inherited values.
- `BrandParentField.tsx` gains the group switches and shows each inherited value with the brand it comes from.
- `inherits` joins `AUDIT_FIELDS`. Changing it needs the governance-change authority, because it changes the rules.

## Addition 2026-12-22: persona rules and the remaining editor fields (BRD-01, BRD-03, BRD-05)

- The channel rule editor (`BrandPage.tsx:408`) gains a persona choice (from the campaign-brief personas route; the brand feature does not import it) and may hold one generic rule and one per persona for a channel. A rule for a deleted persona is shown as such and is never applied.
- `POST …/check` takes `personaId`, and `checked.channelRule` reports the rule `channelRuleFor` chose. It now says "some rule exists for this channel" even when that rule is another persona's.
- Value lines, product descriptors, differentiators, sample phrases and approved taglines become editable lists with the server's own caps. They were agent-only.
- A brand that cannot be loaded for a channel draft is already reported (`campaign-brand-not-applied.test.ts`); no change.
- "Suggest a rewrite" on a finding opens the one chat, scoped to the brand agent, with the sentence and the rule. There is no second editor and no automatic rewrite.

## Matrix changes

| # | Dimension | Change |
|---|---|---|
| 1 | Feature-package | `features/brand`; `host/publishCheck.ts` |
| 2 | Toggle + admin UI | None; the brand's own rule is the control |
| 3 | Workflow surface | `checkComplianceDeterministic` and `resolveVoice` return effective values; run lanes get the typed refusal |
| 4–6 | Packs, chat, agents | No new node, tool or agent |
| 7 | Public surface | None |
| 8 | RBAC | Override `host:org:manage`; findings need the asset's read gate |
| 9 | Replay / fork | `asOf` is an input. The publish step's recorded result is replayed; a fork that publishes is checked again |
| 10 | Frontend | `PublishChecklist.tsx`, email review, approvals inbox, brand editor, 4 locales |

RFC: none. The refusals reuse `validation_error` and `conflict` with `details.reason`.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and sabotage |
|---|---|---|---|
| P6a | E1 and E2 for pages: the check, the brand rules, and a block at every way a page goes live (publish, approve, schedule, run, A/B test start and winner, an edit to a live page, shared section or translation) | A banned phrase in a shared section or a translation blocks; an approve, a schedule and a run cannot pass it; rollback works; a new go-live path without the check fails a test | `brand-enforcement.test.ts`, `cms-approval-gate.test.ts`, `cms-scheduled-publish-closes-review.test.ts`. Sabotage: check own sections only ⇒ red |
| P6b | E4 for pages: the override with a reason; `Page.brandId` and its picker | An override covers one version and one digest; a schedule or run can use one but never make one | same files. Sabotage: accept a stale digest ⇒ red |
| P7 | E3 and E4 for email and ads | The approver sees the findings; an ad override with no reason is refused; a checker crash asks for approval | `email-campaign-send.test.ts`, `adr1154-d8-email-send-on-approval.test.ts`, `ads-spend-gate-fail-closed.test.ts`. Sabotage: leave the check out of `reviewHash` ⇒ red |
| P8 | Inheritance | Each group fills only empty fields; another org's parent gives nothing; no switch, no change | `brand-enforcement.test.ts`, `brand-surface.test.ts`, FE `brandParent`. Sabotage: let the parent win over a set field ⇒ red |
| P9 | Persona choice, `/check` persona, list editors, chat link, E5 | Another persona's rule never applies; a save keeps fields the form does not show | `brand-scoring.test.ts`, `brand-route.test.ts`, FE `brandEditorsAdr0891`, `brandCheckDialog`. Sabotage: restore `.some(channel)` ⇒ red |

## Dependencies and overlaps

PR 7288 first (`BrandPage.tsx`, `brandService.ts`, `routes.ts`). Pages area: `cmsService.ts`, `PublishChecklist.tsx`. CRM-lifecycle area: `emailService.ts`, `sendApproval.ts`. Copy-and-ads area: `adsAdapter.ts`. Social publishing (the ADR 0953 addition) must call `runPublishCheck` in its first publish phase.

**P6 was split on 2026-12-22.** Until P6b ships there is no override, so a blocked page needs its text or the brand's rule changed. Blocking pages has its own setting, off for a brand until an admin turns it on. PR #7349 gives rollback and "publish draft" one shared write: whichever of it and P6a lands second must add the check to draft publish and leave rollback free. The override that ADR 0953 P2a wants at submit waits for P6b.

**One hard stop on pages.** Several additions add a rule to the page door: media rights (`mediaPublishBlockers`), onsite proof and webinars (`publishBlockers`), and this one (`content`). All of them stay in the one `publish_blocked` refusal and its one blocker list; none adds a second door. ADR 1316 stays advisory. Only `content` blockers can be overridden: a TODO marker, a size limit or a missing right cannot.

## Open questions (defaults chosen)

1. Turn blocking on for existing brands? **No.** An admin does it; the setup check asks. This changes only if the user says so.
2. May the author of the content override? **Yes, if an org admin**; the record shows both names. Orgs that need two people turn on approval.
