# ADR 1348 — Comparison, regional and answer-ready copy

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: GEN-09 (R2), GEN-12 (R3), GEN-13 (R2). Owners: `campaign-brief` (facts),
`campaign-channels` (drafts), `cms` and `publishing` (pages). No new package, toggle or store.

## Context

The three items share one rule: copy may say only what a recorded fact allows, in the place it will
be read.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| A sourced, dated competitor fact | `campaign-brief:voc-evidence` (`features/campaign-brief/vocService.ts`), extended by CMP-10 | Read it |
| Competitor names | `brief.competitors`, fenced at `packs/feature.campaign-channels.nodes/index.mjs:335` | Keep |
| Approved claims, regions, expiry, disclaimers | ADR 1308 (BRD-07) | Consumed. Never copied here |
| Claim detection | `strictClaimVerdicts`, `claimEvidence` in `platformLimits.mjs`; moving to `host/contentRules/claims.ts` in ADR-1292 | Reuse |
| Translation call, JSON-preserving, one repair | `features/cms/translate.ts` (`buildTranslationPrompt`) and chain `cms.localize-and-submit` | Pages stay there |
| Typed FAQ sections and FAQ markup | `features/cms/cmsService.ts:1566`, `features/publishing/prerenderService.ts` `jsonLdBlocks` | Reuse |
| Page checks | ADR 1316 | Add three advisory rules |

What is missing: a comparison cannot cite anything, ads, emails and posts cannot be translated, no
check knows a region, and no page reports whether an answer engine could read it.

## Decision

### D1 — A competitor fact is a saved finding

The record is owned by ADR 1306 (CMP-10): a
`campaign-brief:voc-evidence` row with `subject: { kind: 'competitor', name }`, `topic`, the verbatim
quote, the source, `observedAt` and `expiresAt`. A person saved it. This ADR adds no field and reads
those rows through one function, `comparisonFacts(brief, competitor, asOf)`, which matches
`subject.name`. A row is current until its `expiresAt`, which the owner sets to 90 days after
`observedAt` by default. An expired row, or one without a date, cannot support a comparison until it is
read again.

### D2 — Comparison copy cites those facts, or is not written

`generate` takes `comparison: { competitor }`. It is refused with `no_competitor_facts` unless at least
one current fact and one of our own proof points exist. The prompt then replaces "never repeat their
claims" with a fenced, numbered fact list and the rule that every sentence naming the competitor cites
one. After drafting, `comparisonFindings` (pure, `host/contentRules/comparison.ts`):

- finds each sentence that names the competitor or uses a comparative ("faster than", "unlike");
- needs a marker for a current fact of **that** competitor, whose text supports the sentence by the
  existing evidence rule;
- otherwise reports `block`.

The check runs on **every** channel draft whose brief lists competitors, not only on requested
comparisons, so an unasked comparison is caught too. The block is enforced by the publish nodes
(ADR 1347 D5). It is re-run at publish against today's date, so
an expired fact blocks an old approved draft. A comparison always goes to a person: under ADR 0942 the
gate cannot resolve to `auto` for it. Facts used are listed beside the draft with source and date.

Whether a comparison is lawful in a country is a lawyer's question. The review panel says so, and the
app makes no legal claim.

### D3 — A regional version of an ad, email, SMS or social draft

A new node, `localize-draft`, in `feature.campaign-channels.nodes`, and a chain
`campaign-studio.channel.localize` in the existing chain pack: `localize-draft → approve → publish-*`.
Inputs: `sourceRunId`, `channel`, `locale` (BCP 47) and `region` (ISO 3166-1).

- The source is an **approved** channel draft of the same campaign, read by the server.
- One model call with the CMS prompt's rules: same keys, no translated links or variables. The reply
  goes through the channel's own schema check with one repair, then the target platform's limits.
- Numbers, currencies, product names and source markers are compared with the source. A changed number
  is `block` (`localized_number_changed`).
- The draft records `locale`, `region` and `sourceRunId`; bank lines carry `labels.locale`.
- Pages keep using `cms.localize-and-submit`. This node refuses `landing_page`.

### D4 — Regional claims fail closed

BRD-07's claims library (ADR 1308) owns approved wording, regions, end dates and
disclaimers. This ADR stores none of it:

- `localize-draft` asks `listUsableClaims` for the region and gives the model that wording and its
  disclaimer to use as written.
- `checkClaimLibrary` runs with the draft's `region` in the node and again in each publish node. Its
  blocks (ended, refused, wrong region, missing disclaimer) stop the item.
- **Added here:** in a localised draft, a sentence the claim detector finds that matches no usable claim
  is `needs_review`. The reviewer confirms each one and the confirmation is recorded on its line. An
  empty library, an unreadable one or an unknown region gives the same result: every claim is reviewed.
- The CMS translate path (`features/cms/translate.ts`) returns the same findings with its overlay.

### D5 — Page readiness for answer engines

The page check runner of ADR 1316 is the one place a page is judged, and it
already warns on inconsistent entity names. Three rules are added to it, all `warn`, never blocking:

| Rule | Passes when |
|---|---|
| `answer.direct` | the first text section says what the product is in 60 words or fewer |
| `answer.questions` | a typed `faq` section exists, so `jsonLdBlocks` emits its markup |
| `answer.facts` | no figure on the page lacks a source by the claim detector, and any stated price equals the catalogue price |

No route, store or second checklist is added.

### D6 — Generated FAQs become FAQ sections

`landingDraftToSections` (`index.mjs:991`) maps a drafted section with question and answer items to the
typed `faq` section, validated by the CMS. ADR-1292 does this for its own chain; this extends it to the
approval-gated channel chain by calling the same `sectionAuthoring` contract. A list that is not
question and answer stays text; nothing is invented to fit.

## Feature evaluation matrix

| Row | Answer |
|---|---|
| Package | `campaign-brief`, `campaign-channels`, `publishing`; pure rules in `host/contentRules` |
| Toggle | Existing ones |
| Workflow | One chain in the `campaign-channels` pack |
| Node packs | One node added; version, pin, steward manifest and served-set updates |
| Chat and agents | The channel start tool gains `comparison`; localising is a chain in the `/` picker. No new tool |
| RBAC and tenancy | Brief routes' check; `sourceRunId` must carry this campaign's run tag, else 404 |
| Replay | Pure checks; model output is recorded; publish keys include the locale and region |
| Data | `locale`, `region` and `sourceRunId` on draft outputs. No stored field |
| Frontend | Brief intel page, review panel, CMS checklist; four locales |
| Governance | Fails closed on missing facts, unknown regions and expired sources |

**RFC verdict:** host-extension only, no RFC.

## Consent, erasure, export

Competitor facts are about companies. A quote can still hold a person's name, so the row keeps its PII
declaration, eraser and export. No contact is messaged.

## Alternatives

- **A competitor store in this area.** Rejected: CMP-10 owns research records, and evidence rows
  already hold a quote, a source and a hash.
- **A second translator for pages.** Rejected: CMS has per-locale publishing and translator grants.
- **A claims table or a region seam here.** Rejected: BRD-07 owns approved wording and its check.
- **Blocking a page on readiness.** Rejected: it is advice about reach, not about truth.

## Phases

| Phase | Files | Accept when | Tests to extend; sabotage |
|---|---|---|---|
| P1 Comparison (D1, D2) | `vocService.ts`, `briefContext.ts`, `host/contentRules/comparison.ts`, `scripts/gen-content-rules.mjs`, `generate` and publish nodes | A sentence naming a competitor with no current fact never publishes | `campaign-generation-qa`, `campaign-brief-angles`; accept any marker, whichever competitor → red |
| P2 Readiness and FAQ (D5, D6) | `features/publishing/pageChecks.ts`, `index.mjs` | A drafted FAQ emits FAQPage markup; a wrong price is named | `publishing-route`, `campaign-channels-publish-after-approval`; map FAQ to text → red |
| P3 Localised drafts (D3) | channels node pack, chain pack, `channelWorkflows.ts`, `ChannelGenerate.tsx` | A changed number blocks; limits are those of the target platform | `cms-translate`, `campaign-limits-hashtags-cta`; skip the number comparison → red |
| P4 Regional claims (D4) | `localize-draft`, publish nodes, `features/cms/translate.ts` | With an empty library, each claim needs a person | `campaign-generation-qa`, `cms-translate`; treat no match as allowed → red |

P1 follows P3 of ADR 1347. P2 follows ADR-1292
and P1 of the page checks ADR. P1 follows the findings phase of the research ADR. P4 follows P4 of the
claims library.

## Dependencies and overlaps

- **core (CMP-10)** owns the competitor row; **knowledge-brand (BRD-07)** owns claims and their checker;
  **pages** owns the check runner.
- **pages (PAG-03, ADR-1292):** owns `sectionAuthoring.ts` and the claim detector move.
- **Not ours:** legal review of comparisons and of regional wording.

## Open questions, with the default taken

1. How long is a competitor fact good for? **Until the row's `expiresAt`,** 90 days by default,
   which is also when its screen warns.
2. May a comparison run as a paid ad? **Yes,** with the same block. The platform's own policy check
   (ADR 1310) also applies.
3. Which regions at first? **Any ISO region.** With no approved claim for it, everything is reviewed.
