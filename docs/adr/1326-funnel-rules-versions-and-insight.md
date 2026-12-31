# ADR 1326 — Funnels: rules by answer and visitor, kept visits, versions, numbers on the flow, suggestions, forecast and private test

Status: Accepted (2026-12-22, user direction: build all planned work)
Date: 2026-12-22
Feature: `funnels` (extends ADR 0294, 0559, 0948, 1023, 1277, 1281). No new package, toggle or agent tool.
Requirements: FUN-03 (R1, visit half), FUN-04 (R2), FUN-07 (R1), FUN-09 (R2), FUN-10 (R2), FUN-11 (R3), FUN-12 (R2)

## Context

The funnel, its pure router, its flow editor, clone, templates, structure check and path
test exist. What is missing is all about the same row and the same router, so it is one ADR.

### Boundaries audit (origin/main `f3d6e28813`; paths under `backend/typescript/src/features/funnels/` unless given)

| Seam reused | Where | Today |
|---|---|---|
| Router: pure, first matching rule wins | `funnelRouting.ts:18`, `:70` (`resolveNextStepVia`) | outcome and one link tag |
| Server-read outcomes | `stepOutcome.ts:27` | webinar, upsell, downsell |
| Structure check | `funnelStructure.ts:55` | knows only outcome and tag |
| Path test | `funnelTestRun.ts:51`; `routes.ts:295` | outcome and tag |
| Step served or not | `funnelsService.ts:1015` (`publicFunnelStep`) | null, so a 404, when the page is unpublished |
| Edit | `funnelsService.ts:738` (`updateFunnel`) | changes a live funnel at once |
| Publish gate, digest, approval | `:827`, `:881`, `:924`; `funnelPublishApproval.ts:93` | |
| Step tests and their promotion | `:1202` (`attachStepExperiment`), `:1246`; `experimentSurface.ts` | |
| Step counts | `funnelStats.ts:122`, `:319`; table in `FunnelDetailPage.tsx:806` | not on the flow, not per branch |
| Step events, consented only | `routes.ts:399-480` | carry tags and outcome, not the rule |
| Flow picture | `frontend/react/src/features/funnels/FunnelFlowCanvas.tsx` | no numbers |
| Suggestion chain | `examples/workflow-chain-packs/funnels/pack.json:12` | free text |
| Device class | `features/analytics/botTraffic.ts:37` (`deviceClassOf`) | not used by funnels |
| Return to defaults | `host/experiments/serveDefaults.ts:72` | tag rules ignored while on |
| Versions precedent | `features/cms/cmsService.ts:2976` (`cms:pageversion`), `:3145`, `:3264` | funnels have none |
| What-if precedent | `features/campaign-intel/budgetPlanner.ts:212` (`scenarioShift`) | |

Done, not re-planned: flow editor (FUN-01), templates (FUN-05), structure check (FUN-06),
clone, period filter, resume link, link tags reaching the router.

## Decision

### D1 — Rules (FUN-04)

```ts
StepRule.when gains (all given parts must hold):
  answers?: FieldWhen[];                       // of this step's form, max 5, the forms condition grammar
  resultBand?: string[];                       // band ids of the step form's scoring
  device?: Array<'mobile'|'tablet'|'desktop'>;
  tags?: string[];                             // contact tags, any of
FunnelStep.whenUnavailable?: string;           // a stepId
```

- **Where facts come from.** The browser sends the submission id, as today. The server
  reads the answers and the band from that stored submission, after the webinar arm's
  checks: right form, right funnel and step, not held. A query parameter is never an answer.
- **Device** is `deviceClassOf` of the request. **Tags** need a consented session linked to
  a contact by `email-click` (`verifiedContactForSession`, from
  ADR 1325 D3). A self-typed address must not reveal, by
  the branch taken, how a client tagged that person. No proof means the rule does not match.
- The router stays pure: the route collects a `RoutingContext`, the router compares. It
  gains no store, clock or schedule. Purchase and attendance rules are the existing outcomes.
- While `servingDefaults` is on, device and tag rules are ignored like link-tag rules.
  Answer and band rules are the funnel's own flow and still apply.
- **An unavailable step.** If a target's page is not published, the visitor goes to
  `whenUnavailable`, else to the next available step in order, each step tried once. A
  checkout, upsell, downsell, application or booking step is **never skipped by default**:
  with no named target it answers 404, so no one reaches a paid result unpaid. The skip is
  logged and shown on the flow.
- **The decision is recorded.** `funnel.step_completed` gains
  `route: { rule: number|'next'|'unavailable', to: stepId, version: number }`. No answer,
  tag or device value goes into the event. Unconsented visitors are routed and not recorded.
- `funnelStructure.ts` treats a rule as "always" only if `when` has no part at all, and
  `currentOfferStep` (`offerDecisions.ts`), which walks the same rules after payment, passes the same context. Both
  are in P1, or the publish gate and the buyer's offer would disagree with the router.

> **CORRECTED 2026-12-25 (P1, #7327) — what shipped differs from the text above.**
> - A checkout **refuses** a named fallback (`checkout_not_skippable`), so nothing can send
>   a visitor round a payment. An upsell, downsell or application step may name one. There is
>   no booking step kind.
> - The first step takes no fallback (`first_step_no_fallback`): visitors enter there.
> - `route` is `{ rule, to }`. It has no `version`; versions arrive with P2.
> - `resultBand` and `tags` are not built. The band waits for form scoring (form P5), tags
>   are P8.
> - The event also carries the visit's link tags and device class, as every step event does
>   (ADR 1322 D3). `route` itself still holds no answer, tag or device.
> - A returning visitor who consented is routed by the submission their kept visit names (D2).
> - A multiple-choice answer is a list, so a rule on one takes only `contains`, with one of
>   its options (`answer_takes_several`). Form conditions follow the same rule.

### D2 — A kept visit (FUN-03)

With analytics consent, the server keeps one row per funnel and visitor:
`{ visitorKey, funnelId, version, stepId, submissions: {stepId: submissionId}, utm, updatedAt, expiresAt }`,
30 days. A later visit offers "Continue where you stopped" and keeps the tags and the
branch. Without consent nothing is stored and today's behaviour stays. The public resume
link stays tokenless and carries only the step: it never carries a visit.

**New store `funnels:visit`.** `cdp:collected-event` holds the events, but finding a
visitor's place means scanning a tenant's events on a public request, and ADR 0294 forbids
state in the router. Rows are deleted on consent withdrawal, on subject erasure (sessions
of the contact through `sessionsForContact`, `identityLinkService.ts:254`), with the funnel,
and by age. The row holds ids, never answers.

### D3 — Working copy and versions (FUN-10)

- A published funnel's edits go to `Funnel.working?: { steps, name, completionCta, basedOn,
  updatedAt, updatedBy }` on the same row. Visitors see the live steps. A draft funnel is
  edited in place as today. `requestFunnelPublish` pins the digest of the working copy, and
  approval makes it live in one CAS. "Discard changes" deletes it.
- Slug, domain, campaign link and resume switch are settings, not content: they still apply
  at once, with a warning on a live funnel. Archive and unpublish are unchanged.
- Running step tests belong to the live step. `attachStepExperiment` and
  `reconcileStepPromotion` write the live step and, if a working copy still has the old
  page for that step, that copy too. Otherwise the next publish would undo a winner.
- **New store `funnels:version`**: one row per publish, `{ versionId, funnelId, n, snapshot,
  pages: [{pageId, version}], digest, publishedBy, at }`, newest 50. The funnel row cannot
  hold 50 snapshots, and `cms:pageversion` is keyed to a page. The working copy follows the
  model of ADR 1321.
- Compare shows steps added, removed, moved, and changed rules, offers and pages, in words.
  **Restore** copies a version into the working copy; it goes live through the same publish
  gate. "Go back to the previous version" does both in one dialog for a person allowed to
  publish. Page content is not rolled back: the dialog lists pages edited since, with links
  to their own history. A version that names a deleted page or product fails the gate with
  the name.
- Share: a client reviews a funnel through the existing approval request; no new link type.

### D4 — Numbers on the flow (FUN-07)

- `FunnelStepDayStat` gains `routes?: Record<string, number>` (rule or next, with target),
  rebuilt from events like the rest.
- Splits by source and device are ADR 1322 D3 (area
  analytics). The flow's source filter reads that split; this ADR builds no second one.
- Each step shows visitors and percent completed; each arrow shows how many took it. Under
  30 visitors the percent is grey and says "Few visitors". No number means "Not measured",
  never 0. The table stays, as the text form of the picture.
- `Funnel.countAllVisits?: true` adds a plain daily count of step views for visitors who did
  not consent: a number per step and day, no key, no address, no order of steps. It is shown
  apart and is never used in a rate. Default off, because the analytics intake promises that
  an unconsented caller leaves no trace (`features/analytics/routes.ts:137`).
  The count needs its own rows (**store `funnels:visit-count`**): `funnels:stat` is erased
  and recomputed from events, and these visits have no event by design.

### D5 — A suggestion you can compare and accept (FUN-09)

- `funnels.optimize-step` uses `core.ai.structuredOutput`, as the pack's other chains do: the step,
  the reason with the numbers it used, and up to 5 changes, each
  `{ changeId, sectionId, field, from, to }`, or `not_enough_data`. The text output stays.
  One bounded repair, then a typed failure.
- The panel shows each change beside the current text. A person ticks changes and chooses
  "Make a draft page" or "Test against the current page". `POST …/funnels/:id/suggestions/:runId/apply`
  re-reads the run's output on the server, checks the run belongs to this org and funnel,
  checks `from` still equals the page, and applies through the CMS writer to a **copy** of the
  page, id derived from run and step. A stale change is refused by name.
- A test is created as a **draft** experiment through the existing engine. A person starts
  it. Nothing changes a live page. The proposal lives in the run; there is no new store.
- Copy passes the brand and claims checks the page already has at publish.

### D6 — What if (FUN-11)

`funnelForecast.ts`, pure: measured entry visitors, each step's rate and branch shares,
average order value per currency, then the same with the changed values. It answers orders and
revenue as a range, from a 95% Wilson interval on each measured rate
(`wilsonLowerBound`, `features/evals/leaderboard.ts:54`, moved to `host/`; the upper end is its mirror). Under 100 visitors to a
step it says the estimate is weak; under 30 it asks for a typed rate and calls it an
assumption. Two currencies are never added. It is read-only: nothing is saved, and the
panel says "An estimate, not a promise".

### D7 — Private test (FUN-12)

The path test accepts answers, result band, device, tags and purchase result, and works on
the working copy. "Walk through it" shows the draft pages in order to a signed-in member,
using the page renderer, with a banner "Test. Nothing is saved." The form is drawn with a
no-send submit; checkout and booking are replaced by "Paid / Not paid" and "Booked / Not
booked". The test calls no public route, so it can write no event, contact, order or mail.

## Matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | `features/funnels` |
| 2 | Toggle | `funnels`. None new |
| 3 | Workflow surface | `get` returns `hasWorkingCopy`; `setSteps` stays draft-only |
| 4 | Node pack | `feature.funnels.nodes` `step-stats` gains routes; chain pack minor version |
| 5 | AI chat | No new tool; the suggestion chain is started from `/` or the page |
| 6 | Agent pack | Funnel Architect prompt names the new rule parts, generated from the validator's list |
| 7 | Public surface | Same routes; one field on the entry response for "continue" |
| 8 | RBAC | Edit, restore, apply: `workspace:write` on the org; publish keeps its approval |
| 9 | Replay / fork | A fork reads the suggestion's recorded output; apply is a person's request with a derived id |
| 10 | Frontend | `FunnelDetailPage.tsx` tabs Flow, Results, Versions; four locales; keyboard as in ADR 1281 |

## RFC verdict

Host-extension. No RFC. Collected events are host records, not run events.

## Alternatives

- Let the browser send answers to the router: anyone could pick a branch. Refused.
- Copy a funnel to edit it, then swap: breaks step ids, stats and running tests. Refused.
- Keep the visit in a signed cookie: not erasable by us, and absent on another device.

## Phases (each one PR)

| Phase | Scope and files | Acceptance | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | D1 answers, band, device, fallback, record: `funnelRouting.ts`, `funnelStructure.ts`, `stepOutcome.ts`, `routes.ts`, rule editor | An answer picks the branch; a forged query does not; a checkout is never skipped | `funnels-phase2.test.ts`, `funnel-structure-check.test.ts`, `adr0948-p2c-money-steps.test.ts`. Read an answer from the query; skip a money step. Shipped in #7327 without the band: see the correction in D1 |
| P2 | D3 working copy and versions: `funnelsService.ts`, `funnelPublishApproval.ts`, Versions tab | An edit to a live funnel changes nothing until publish; restore works; a promoted winner survives | `funnels-phase1.test.ts`, `adr0950-funnel-promotion-receipt.test.ts`, `adr0948-p1b-request-publish.test.ts`. Serve the working copy; drop the promotion write to it |
| P3 | D4: `funnelStats.ts`, `FunnelFlowCanvas.tsx` | Arrow counts add up to completions; source filter works | `funnels-phase3.test.ts`, `funnel-stats-period.test.ts`, `adr1023-funnels-honesty.test.ts`. Count an unconsented visit in a rate |
| P4 | D7: `funnelTestRun.ts`, `FunnelTestRunPanel.tsx` | A draft walk writes no event, contact or order | `funnel-test-run.test.ts`, `testRunPanel.test.tsx`. Submit the form for real |
| P5 | D2 kept visit, erasure | Withdrawal and erasure remove the row; no consent, no row | `funnels-phase2.test.ts`, `FunnelViewerPage.test.tsx`. Store without consent |
| P6 | D5: chain pack, apply route, compare panel | A stale change is refused; the live page is unchanged | `adr1023-funnels-honesty.test.ts`, `funnels-packs.test.ts`. Trust `from` and `to` in the request body |
| P7 | D6: `funnelForecast.ts`, panel | The base case equals the measured numbers | `funnels-phase3.test.ts`. Add two currencies |
| P8 | D1 tags, after form P4 (known visitor) | A `form-submit` link never matches a tag rule | `funnels-phase2.test.ts`. Accept that link |

P1's band part needs form P5 (scoring); ship P1 without it if that is late.

## Dependencies and overlaps

- Area experiments-routing: EXP-02 (PR #7282) and whole-funnel tests (EXP-03) edit the step
  test path and `experimentSurface.ts`; land P2 after #7282. RTE-01 page rules use the same
  facts; it should reuse the context reader of P1, not write another.
- Area analytics owns the source and device split (its D3, ANL-04), and both edit
  `funnelStats.ts`: land its split first, then P3 draws it.
- Area pages: the working-copy wording and dialog are shared.
- the ADR 0948 addition P7 and P4b edit `stepOutcome.ts`; land P1 first.

## Open questions (default chosen)

1. Count visitors who did not consent? Off by default. A person turns it on per funnel.
2. Rules by CDP segment? Not now: tags cover the need, and segments change by themselves.
3. Move visitors who are mid-funnel to a new version? Yes, by step id; if their step is
   gone, they start at the first step.
