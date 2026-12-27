# ADR 1347 — Campaign copy: item review, labelled versions and one-change pairs

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: GEN-02 (R1), GEN-04 (R1), GEN-05 (R1), GEN-06 (R1), GEN-07 (R2), GEN-08 (R2),
GEN-10 (R2), GEN-11 (R2). Owners: `campaign-channels` (drafts), `campaign-brief` (hook bank),
`campaign-orchestration` (campaign page, variant sets). No new package, toggle or store.

## Context

### Already built, not repeated here

| What | Where |
|---|---|
| Counted copy bank (GEN-01) | ADR 1270, `features/campaign-brief/hookBankService.ts:135` `emitCopyBankLines` |
| Closed platform names, limits, hashtags and buttons counted (GEN-03) | `packs/feature.campaign-channels.nodes/platformLimits.mjs:31`, `:49` |
| Five named checks per draft | `features/campaign-orchestration/channelChecks.ts:26` |
| Retry with six refine operations and a persona | `features/campaign-orchestration/channelRetry.ts:74`, `:82` |
| Stock phrases, distinct count, similarity | `host/contentRules/similarity.ts:19`, `:39`, `:115` |
| Page description kept on the draft page | `packs/feature.campaign-channels.nodes/index.mjs:1041` |

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| A stored line with a status | `campaign-brief:hook`, `hookBankService.ts:40` `Hook` | Extend the row |
| Lines fed to later drafts | `campaign-brief/surface.ts:163` sends `tested` lines; fenced at `index.mjs:343` | Extend the read |
| A draft and its gate | `generate`, `core.approvalGate@1.0.0`, `publish-*` in the `campaign-channels` chain pack | Reuse. The pack's `itemsFrom` has no reader (`channelWorkflows.ts:17`) and stays unused |
| Versions with concept labels | `variants/types.ts:33` `Concept`, `variantSetService.ts:331` `createVariantSet` | Pairs are variant sets |
| A test of two versions | the one engine, `host/experiments/adapters.ts:65`, ADR 0949 and ADR-1290 (#7282) | Hand over, never assign traffic here |
| SMS bodies | email template store, format `sms` (`features/email/emailService.ts:50`); body rules in `host/smsText.ts` | The SMS draft lands there |
| Search articles | chains `seo.keyword-brief`, `seo.draft-for-review` | Start them from the brief |
| Persona pains, stage, tone | `campaign-brief/types.ts:30` `painPoints`, `:153` campaign stage, `:102` `channelTones` | Read as options |

## Decision

### D1 — One line record, with a verdict and labels

`Hook` gains optional fields. A row without them reads as today.

```ts
status: 'candidate' | 'tested' | 'rejected' | 'retired';      // 'rejected' is new
verdict?: { reasonCode: RejectReason; note?: string; decidedBy: string; decidedAt: string };
lastRejectedAt?: string;                                     // never cleared
labels?: { channel?: CampaignChannel; personaId?: string; buyerStage?: BuyerStage; pain?: string; tone?: string; locale?: string };
outcome?: { result: 'won' | 'lost' | 'no_clear_difference'; experimentId: string; at: string };
```

- `RejectReason` is closed: `off_brand`, `unsupported_claim`, `sounds_generic`, `wrong_audience`,
  `too_similar`, `legal_risk`, `other`. `note` is at most 200 characters.
- Transitions: `candidate → rejected`, `rejected → candidate` (reconsider), and the existing ones.
- The id stays `deterministicHookId`, computed on the full text. Text over 300 characters is stored
  shortened, so an email or a post can carry a verdict without a second store.
- `decidedBy` joins `tombstoneHookActors`. `note` joins `declarePiiFields` beside `text`.

### D2 — Review by item, before the gate

The review panel lists each item: an ad variant, an email, a post, a page section. A reviewer accepts
or rejects one, or several at once with one reason. Verdicts are written when clicked. The existing
gate still decides the draft: approve publishes what was not rejected, reject ends the run.

- Route: `POST /host/openwop-app/campaign-brief/orgs/:orgId/hooks/verdicts`, at most 100 items, in the
  existing hook route family and with its access check. It returns one result per item.
- Every `publish-*` node asks the surface `draftVerdicts({ orgId, texts, draftedAt })` first. An item
  is left out when its line is `rejected`, **or** when `lastRejectedAt` is later than `draftedAt`. So
  reconsidering a line after approval cannot publish it from that draft; it needs a new one.
- The read fails closed: verdicts unreadable is a typed failure, and nothing is published.
- All items rejected is a typed `all_items_rejected`, not an empty success.
- The node reports `leftOut: [{ path, reasonCode }]`. The idempotency key covers the items kept.

### D3 — Reasons guide the next draft

`assembleContext` adds up to 20 of the client's newest rejected lines with their reasons. `generate`
and `generate-copy-bank` place them in a fenced block headed "Lines this client rejected, and why".
Notes are untrusted text, as tested hooks already are. A candidate that repeats a rejected line, or is
near it by `findNearDuplicates`, is dropped and counted like any duplicate. Only the same org's lines
are read.

### D4 — Versions by persona, stage, pain and tone

`generate` takes `buyerStage`, `pain` and `tone` beside `personaId`. Each is closed: a stage from
`BuyerStage`, a pain copied from one of the brief's personas, a tone from `brief.channelTones` or a
fixed list of six. A value outside the list is a typed failure before the model call. The draft
records `labels`, and lines written to the bank carry them. The start and retry routes, the ad, email
and social chains and the chat tool pass them through one parser, exported beside `campaignPersonas`.

### D5 — Checks that block

Check findings gain an action from `host/contentRules/findings.ts:22` (`block`, `needs_review`,
`info`). Blocking in v1:

| Finding | Blocks when |
|---|---|
| Claim with no source, or not in its source | the brief's grounding is `strict`, or a person set "block unsupported claims" on the brief |
| Brand banned phrase | always |
| Text over a published hard limit | always; it is already cut, so this fires only if a cut was impossible |

A block belongs to an item. The item is not publishable until it is rejected, edited or its claim gets
a source. `publish-*` enforces it with the same exclusion as D2; the panel only shows it. The five
check names stay; stock phrases and pair shape become visible findings under `duplicates`.

### D6 — Pairs that change one idea

A pair is a variant set version with two `copy` members. The set's `plan` (ADR 0946 addition D8) already
holds the hypothesis and what is held constant. This adds one optional field to it:
`changes?: { axis: 'angle' | 'hook' | 'headline' | 'cta' | 'proof'; from: string; to: string }`.
`checkPair` (pure, `host/contentRules/creative/pair.ts`) verifies the claim: only the fields that axis
owns may differ, the others must be equal after normalising, and the concepts may differ in that axis
alone. A failing pair is not saved (`pair_not_isolated`, naming the fields).

"Test this pair" creates an experiment **draft** with the set id, the hypothesis and both arms, each arm
naming its member (`setId@version#memberId`, ADR 0946 addition D11). A page
or email pair uses the surface the engine already has; a headline on a live page uses ADR-1290's
one-change version. An ad pair is ledgered as two ads (ADR 1310 D4) and compared in reports,
because the ad platform, not this app, splits that traffic. The screen says so.

### D7 — Replace near-duplicates once

When `distinctTextCount` is below the requested count, or a stock phrase is found, `generate` makes one
extra model call asking only for the missing items, quoting the ones to avoid. Replacements pass the
same checks. What is still short is reported as `shortfall`. Never a second repair: the closed-world
repair and this call are the only extra calls.

### D8 — The bank as an org page view

`/campaign-brief?view=copy-bank` lists the client's lines with filters (kind, angle, persona,
status, language) and the matrix of angle by persona. A cell shows the line count and Won, Untested,
Lost or Gap. It is another read of `campaign-brief:hook`. "Fill this gap" opens the one chat scoped to
the campaign agent with the angle and persona filled in; no second generator.

**Status from results.** When a test reaches a verdict, the sweep behind `experiments.split-watch` calls
`recordHookOutcome` for each `copy` member that matches a bank line. It writes `outcome` and moves
`candidate → tested`. The value comes from the engine's read, never from a request or a model. Only
won lines are sent to drafts as proven; a line a person marked `tested` with no outcome still is.

### D9 — SMS and search copy

- **SMS** becomes the sixth `CampaignChannel`, `sms`. Chain `campaign-studio.channel.sms`:
  `generate → approve → publish-sms`. The draft is one to three messages, each checked with
  `smsBodyProblem` and showing its segment count. `publish-sms` saves a template of format `sms`. It
  sends nothing: a journey sends it, through the consent, quiet-hours and STOP checks in
  `campaign-journeys/smsSend.ts`.
- **Search** is not a channel. The page channel already writes the title and description. The campaign's
  Create step gains "Write a search article", which starts `seo.keyword-brief` and then
  `seo.draft-for-review` with the topic, voice and campaign run tag from the brief.

### D10 — "More like this"

An item action. It starts `retryChannel` with `more-like-this` and `priorDraft` set to that item, read
by the server from the recorded run, never from the request. It is allowed only for an ended run, like
every retry.

## Feature evaluation matrix

| Row | Answer |
|---|---|
| Package | Existing three. No new package |
| Toggle | `campaign-channels`, `campaign-brief`, `campaign-orchestration`; SMS also needs `campaign-journeys.sms` to send |
| Workflow | One chain added to the `campaign-channels` pack; inputs added to three |
| Node packs | `feature.campaign-channels.nodes`, `feature.campaign-brief.nodes`: version and pin bumps |
| Chat and agents | Existing campaign agent; existing start and retry tools gain the label inputs. No new tool |
| RBAC and tenancy | Hook routes' scope on the brief's org; ids of another client answer 404 |
| Replay | Verdicts are read in a side-effect node whose output is recorded. Keys have no run id |
| Data | Optional fields on `campaign-brief:hook` and `campaign-orchestration:variantset`; catalog schemas updated |
| Frontend | Existing pages, `ui/` kit, four locales |
| Governance | Gates unchanged. A verdict can only remove an item |

**RFC verdict:** host-extension only, no RFC. The approval interrupt's payload is not changed; that is
why verdicts are stored on lines rather than sent in the gate's answer.

## Consent, erasure, export

No contact data. Erasure keeps lines and tombstones `createdBy` and `decidedBy`. Export
(`listHooksAuthoredBy`) returns verdicts the person made. Client off-boarding deletes lines by org
prefix, as today.

## Alternatives

- **A review store per draft.** Rejected: it duplicates the bank and loses the reason when the same
  line comes back in the next draft.
- **Verdicts inside the gate's answer.** Rejected: it changes a wire-shaped payload.
- **Client memory notes for reasons (ADR 0944).** Kept for facts a person writes. A rejection is about a
  line, and memory has no line to match against.
- **A pair store.** Rejected: variant sets are already immutable, hashed and referenced by tests.

## Phases

| Phase | Files | Accept when | Tests to extend; sabotage |
|---|---|---|---|
| P1 Verdicts (D1–D3) | `hookBankService.ts`, brief `routes.ts`, `surface.ts`, `briefContext.ts`; both node packs; `ChannelChecksPanel.tsx` | A rejected item is not published; the next prompt holds its reason | `campaign-brief-hooks-routes`, `campaign-generation-qa`; drop the verdict filter → red |
| P2 Labels (D4) and more like this (D10) | `generate`, chain pack, `channelRetry.ts`, `ChannelRetry.tsx`, channel tool | An unknown stage, pain or tone fails before the model call; labels reach the bank | `agt03-channel-retry`; accept any pain → red |
| P3 Blocking checks (D5) and replacement (D7) | `platformLimits.mjs`, `index.mjs`, `channelChecks.ts`, `BriefEditor.tsx` | A blocked item is never published; at most one extra call | `gen05-channel-checks`, `campaign-generation-qa`; downgrade block to review → red |
| P4 Pairs (D6) | `variants/*`, `host/contentRules/creative/pair.ts`, `CampaignVariantsSection.tsx` | A pair that changes two fields is refused; hand-off makes a draft, never a running test | `campaign-orchestration`; ignore the second field → red |
| P5 Bank view and outcomes (D8) | brief `routes.ts`, `AngleMatrix.tsx`, `CopyBankSection.tsx`, experiments sweep | Won and Lost come only from a decided test | `campaign-brief-angles`, brief FE tests; write outcome from the request → red |
| P6 SMS and search (D9) | `campaign-brief/types.ts`, `channelWorkflows.ts`, chain pack, `preflight.ts`, `email/surface.ts`, brand and brief clients | An approved SMS draft is a template and nothing is sent | `campaign-limits-hashtags-cta`, `preflight-channel-features`; skip `smsBodyProblem` → red |

Order: P1 first. P2, P3 and P4 can follow in any order. P5 needs P2 and P4.

## Dependencies and overlaps

- **ADR-1290 (#7282)** owns one-change page versions; P4 uses them. P4 follows P4a of the ADR 0946
  addition, which adds `plan`.
- **ADR-1292 (feat/cs-pag03-page-from-brief)** moves the claim detector to `host/contentRules/claims.ts`
  and edits both `generate` and the page publish node. P1 and P3 land after it.
- **ADR-1298 (feat/cs-cmp14-lessons)** edits `briefContext.ts` and `campaign-brief/surface.ts`. Rebase
  P1 on it. Lessons are about results; verdicts are about lines.
- P6 touches every `CampaignChannel` table. Land it alone.

## Open questions, with the default taken

1. May an agent record a verdict? **No.** The route needs a person, like `promoteHook`.
2. Does one reviewer's rejection bind another? **Yes,** until someone reconsiders it.
3. Should unsupported claims block for every client? **No:** strict grounding or the brief's setting.

## Corrections from building P1 (2026-12-22, PR #7328)

- The host decides what counts as an item, so the review list and the publisher cannot disagree.
- An item that contains a rejected bank line, such as a rejected headline, is left out too.
- With Campaign Brief off, publishing runs and reports `verdictsChecked: false`. Any other unreadable verdict publishes nothing.
- **Owed:** `generate` does not yet drop near copies of a rejected line. Three open branches edit that function.

## Corrections from building P2 (2026-12-24)

- **A pain belongs to the persona named.** When `personaId` is given, the pain must be one of that
  persona's own pain points. With no persona, it may be any of the brief's personas' pains. D4 said
  only "copied from one of the brief's personas", which let a draft for the CFO lead with the
  operations lead's pain.
- **The six tones are `professional`, `friendly`, `confident`, `playful`, `urgent` and
  `empathetic`.** They are offered next to the kernel's tone and its per-channel tones.
- **The parser lives in `campaign-brief/channelLabels.ts`**, not beside `campaignPersonas`.
  `campaignPersonas` is gone: `GET …/campaigns/:id/personas` now answers with the personas (with
  their pains), the stages and the tones, from the same function the parser uses. The routes check
  the form first (a malformed value is a 400), then the parser (a value the brief does not offer
  is a 422 naming the field).
- **The chat tool is the orchestration pack's `start-channel` node.** It now forwards the four
  labels. The channel pack's `generate` checks them again against `labelOptions`, which the brief
  surface's `assembleContext` now returns. A host that sends labels without that list gets
  `host_capability_missing`, never an unchecked label.
- **Labels reach the bank through the verdict items, and are checked for form only.** The
  review list sends the draft's `labels` with each rejection. The bank does not re-check them
  against the brief, because the brief may have changed since the draft was written. A label of
  the wrong form refuses the item.
- **The stage is said in the prompt; the pain and tone are fenced** as untrusted data, like the
  rest of the brief.
- **D10's item is the server's `draftWithOnlyItem`:** the draft with one item kept, read from the
  ended run's own outputs. The request names it by path only. A path the draft does not hold
  (`item_not_found`), a rejected item (`item_rejected`) or a draft that cannot be read (`no_draft`)
  is refused before a run starts. `priorDraft` is now fenced in the prompt, and `more-like-this`
  with no prior draft fails `prior_draft_required` before the model call.
- **One change at a time:** a retry may not ask for a refine operation and "more like this" at
  once (`one_change_at_a_time`).
- **Generate and "Run again" share one set of fields** (`ChannelLabelFields.tsx`), so both offer
  the same choices.
