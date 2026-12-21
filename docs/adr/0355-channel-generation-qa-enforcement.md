# ADR 0355 — Channel generation QA: enforced platform limits, real fact-check/dedup/readability, persona lens, iteration ops

| Field | Value |
|---|---|
| **Status** | implemented (Phases 1–5, 2026-07-12 — see corrections) |
| **Date** | 2026-07-12 |
| **Feature** | extends **`campaign-channels`** (ADR 0157) — toggle id stable |
| **Closes** | `CSG-GEN-1..6` ([gap register](../CAMPAIGN-STUDIO-GAP-FINDINGS.md)) |
| **Composes** | strict grounding + `kb.rag` claim verify (ADR 0351), brand scorer (ADR 0155/0354), RFC 0126 data-parallel dispatch (per-persona fan-out), `localEmbedding` (dedup similarity), approval-gate refine loop, the ONE chat (iteration ops as agent verbs) |
| **RFC verdict** | **Host-ext, no new RFC.** Per-persona fan-out rides the already-Accepted RFC 0126. |

## Context (boundaries audit)

Generation covers all 5 channels with variants and in-loop compliance scoring, but the spec's rigor
is prompt-hope: **no `maxLength` in any response schema** and char limits as prose
(`packs/feature.campaign-channels.nodes/index.mjs:42,44,52,66,68`); QA length check is
`JSON.stringify(draft).length` (`:162`); fact-check = citation-presence −20 (`:160-161`); no
readability (despite ADR 0157 claiming one — correction recorded), no similarity dedup, no
per-persona loop (`briefContext.ts:15-35` folds personas into one prompt), no named iteration ops
(only the generic refine loopback, `channelWorkflows.ts:31-56`), variants unpaired (`:44,52,60`).
Single owner confirmed: the parameterized `generate` node + `CHANNEL_SPEC` in the channels pack.

## Decision

1. **Platform spec table as data (CSG-GEN-1).** A `PLATFORM_LIMITS` module (named constants:
   Google 30/90, Meta 40/125/250, LinkedIn 70/150/600, per-platform social caps) that (a) injects
   `maxLength` into the per-channel **response schemas** so the model is constrained up front, and
   (b) drives a **deterministic post-validate**: any over-limit field triggers one bounded
   regeneration of just that field (`ctx.callAI`, field-scoped), then hard-truncates at
   word-boundary with a `truncated` flag — never ships an over-limit ad. Unit-tested table ↔
   schema parity (the `capParity.test.ts` pattern).
2. **QA v2 (CSG-GEN-2).** `content.quality.check` becomes a real gate:
   - **Claim-level fact-check**: extract factual claims (envelope, budget-capped) → verify each via
     `kb.rag` (`minScore` per ADR 0351) → `claims: [{text, verdict: supported|unsupported|uncited}]`;
     under `groundingPolicy:'strict'` an `unsupported` claim fails the draft (fail-closed node
     output).
   - **Similarity dedup**: pairwise cosine over `localEmbedding` vectors across variants; pairs
     above threshold flagged + one regenerated (the hash embedder is adequate for near-dup
     detection even while ADR 0351 upgrades retrieval).
   - **Readability**: deterministic Flesch-Kincaid banding per persona seniority (pure fn).
3. **Persona lens (CSG-GEN-3).** Optional `perPersona: true` on the channel run: the child workflow
   fans one generation per persona via **`core.dispatch` + RFC 0126 per-item input**
   (`personaId` as the item), joined deterministically — the segment-winback pattern applied to
   generation. Output drafts carry `personaId`; the approval gate's `itemsFrom` reviews them
   per-persona.
4. **Iteration ops (CSG-GEN-4).** Named refine verbs — `more-like-this`, `add-urgency`,
   `more-technical`, `simplify`, `shorten` — as (a) structured refine payloads on the existing
   approval-gate loopback and (b) **agent tools** on the Channel Generator agent, so "make the ad
   set more technical" works in the ONE chat (AI-first; no new panel). Each op is a prompt
   transform + re-run of the field-scoped generate; results re-enter the same QA gate.
5. **A/B pairing (CSG-GEN-5).** Ad/subject variants become labeled pairs
   `{ variantA, variantB, hypothesis }` (the hypothesis is generated, e.g. "benefit-led vs
   fear-of-loss") — feeding ADR 0357's performance attribution. Volume stays quality-first: no
   100-piece quota (deliberate deviation from the source spec; recorded — variant breadth scales by
   `variantsPerPlatform` config, not a piece count).
6. **Competitor differentiation (CSG-GEN-6).** Optional `competitors[]` on the brief (names +
   claimed strengths, manually entered or KB-extracted via ADR 0356's extraction envelope); when
   present, a differentiation instruction block + a QA check that drafts don't parrot competitor
   claims.

## Phases

| Phase | Ships | Gaps |
|---|---|---|
| 1 | `PLATFORM_LIMITS` + schema maxLength + post-validate/regen/truncate | GEN-1 |
| 2 | QA v2: claims verify + dedup + readability (strict-mode fail-closed) | GEN-2 |
| 3 | Iteration ops (gate payloads + agent tools) | GEN-4 |
| 4 | Per-persona fan-out (RFC 0126) | GEN-3 |
| 5 | A/B pairs + hypothesis; competitor block | GEN-5, GEN-6 |

## Matrix highlights

Toggle `campaign-channels` (stable). Packs: `feature.campaign-channels.nodes` major bump (schemas
change shape for pairs — artifact-type pack versioned accordingly). Replay: QA verdicts, claims,
dedup pairs, and regen outcomes are node outputs; per-persona fan-out merges deterministically (RFC
0118 §G ordering). RBAC unchanged. AI-first: every new op reachable via chat agent verbs.

## Alternatives weighed

- *Enforce limits by truncation only*: rejected — silent truncation ships broken copy; regen-first,
  truncate-with-flag last.
- *LLM-judge for dedup/readability*: rejected — deterministic is cheaper, replayable, and adequate;
  the LLM budget goes to claim extraction.
- *The spec's 100–200 piece volume target*: deliberately not ported (quality>volume; breadth is a
  config knob). Recorded as a correction to the source spec.

## As-built corrections (2026-07-12)

- **Dedup = token-Jaccard (0.8), not embedding cosine**: packs are standalone .mjs with no
  backend imports; a deterministic Jaccard over word sets serves the near-dup purpose with
  zero dependencies (open Q1 superseded).
- **Per-persona fan-out shipped as the NODE capability** (`personaId` input → a focused
  generation), which is exactly what a `core.dispatch` per-item child passes (RFC 0126 — the
  segment-winback pattern); the chain-pack fan-out SHAPE is composed by callers, not baked
  into the spine (a per-persona campaign is a caller decision).
- **A/B pairs are additive** (`abLabel` on variants + set-level `hypothesis`) so the ads
  publish path's `variants[]` contract is untouched.
- **Iteration ops live on the generate node** (`refineOp` + `priorDraft`) — reachable from
  the approval-gate refine loop AND as agent tool inputs through the ONE chat; unknown ops
  fail loudly.
- Readability ships as an informational band on the report (not a scored gate) until a
  persona-level readability target exists.
- **Decision 2's claim-VERDICT verification SHIPPED (Option A, 2026-07-12, pack
  1.9.0)**: per-claim verdicts (`supported|unsupported|uncited`) are computed by the
  pure `verifyClaims(claimTexts, contexts)` (`platformLimits.mjs`) against the
  grounding retrieval's ALREADY-retrieved `kb.rag` contexts — no second retrieval;
  the generate node retains `r.contexts` (previously discarded) and threads it to
  `scoreQuality`, which rides the verdicts on the report (`qualityReport.claimVerdicts`).
  A conservative token-overlap threshold stands in for embedding cosine (packs are
  standalone .mjs, zero backend imports): a cited claim is `unsupported` only when its
  quantified proof token (`%`/`×`) appears in NO retrieved chunk (the strongest
  un-grounded signal); superlative-only claims fall back to salient-token containment.
  `uncited`/`unsupported` stay WARNING findings by default (score penalty as before);
  under `groundingPolicy:'strict'` any `unsupported` claim FAILS the node closed
  (`grounding_insufficient`) — this only bites when coverage exists but a specific
  claim doesn't match (coverage:none already fails earlier). Per-CLAIM retrieval
  (a distinct `kb.rag` round-trip per claim) is deferred as a recall enhancement.
- **Decision 6's competitor-parroting QA check shipped as prompt guidance only
  (BRAND-CODE-6 grade note)**: the COMPETITORS block instructs differentiation, but no
  deterministic "draft parrots a competitor claim" detector exists yet (deferred — it
  needs the competitor claimed-strengths corpus from ADR 0356 extraction to match
  against).
- **Grade-pass hardening (2026-07-12, pack 1.7.0)**: limit findings carry the platform
  SET index and truncation targets by index, so duplicate same-platform sets can't be
  mis-cut (QA-CODE-1); A/B pair shape is validated (WARNING finding, never node-failing)
  when pairing metadata is present (QA-CODE-4); the ad_variants schema maxLengths derive
  from `AD_FIELD_SCHEMA_MAX` with a table↔schema parity test (QA-CODE-5); the prompt
  solicits TikTok, which was validated but never asked for (QA-CODE-6); strict grounding
  floors `kb.rag` at `STRICT_MIN_SCORE = 0.25` (KB-CODE-2 mirror); managed creative-brief
  creation is idempotent on (campaignBriefId, title) with a `briefCreateErrors` count
  (CB-CODE-5).

> **Correction 2026-12-15 (platform names).** Limits were matched on the exact name, so a
> set the model called "Google Ads" or a post called "Twitter/X" had no length check, and
> nothing said so. Names now resolve through one table
> (`host/contentRules/platformNames.json`, generated into the pack), for ads and for posts
> separately. A platform that is unknown, or has no limits on record, is listed in
> `draft.limitsNotChecked` and warned about (`limits_not_checked`). The social prompt's
> limits are generated from the table, and the post composer's `TEXT_LIMITS` reads it too.

> **Correction 2026-12-19 (Campaign Studio KNO-07): withhold, not fail.** After the one
> repair, strict used to fail the whole draft on any claim that still failed, so one bad
> sentence threw away a page of good copy, and the reviewer never saw the rest. Now each
> such claim is **withheld**:
> - it is taken out of its field, sentence by sentence (`withoutSentences`);
> - it is listed on the draft as `withheldClaims: [{ field, claim, reason, evidenceNeeded }]`.
>   `reason` is `unsupported` or `uncited`. `evidenceNeeded` names what would let the claim
>   stand: a passage stating the figure, or a `[src_N]` citation;
> - the quality report gains a `factCheck` warning (`claims_withheld`, each claim as an item, so
>   the campaign page's claims check shows them) and loses 10 points. A warning, not an error:
>   the draft the reviewer sees no longer holds them.
>
> The draft then goes to the approval gate as usual. The verdicts in the report are taken on
> the draft the reviewer sees, so nothing left in it fails. The draft still **fails closed**
> when leaving a claim out would leave a field the draft needs with no words (an ad headline,
> a section body, an email body, a subject line, a post, a brief's message), and the error
> names those fields (`details.emptied`). An optional field (an email's preview text, a
> page's meta description) is dropped instead.
>
> The fields walked (`strictClaimFields`) are pinned to the fields checked
> (`claimTextsOf(…, true)`) for every channel. Best-effort and off never withhold.
> Witnesses: cases (j), (k) and (l) and the field-parity case in
> `campaign-generation-qa.test.ts`.

> **Correction 2026-12-15 (strict grounding).** Decision 2 let an `uncited` claim pass
> strict with a warning, so leaving the citation out was the way past the check. Under
> `strict`, a claim with no source now fails like an unsupported one, and the error names
> it. The model first gets one repair that lists the failing claims. Discounts ("Save 20%
> this week"), price terms ("0% interest") and promises ("100% committed") are offers, not
> claims; "Save 40% on picking costs" is a claim. An offer counts only where it opens the
> sentence or follows an instruction ("Order now and save 20%"): after a subject
> ("Retailers save 25% this year") the same words are a claim, in every language. So is an
> offer followed by anything but a time limit or a purchase, such as "20% off running shoes"
> or "Save 20% through automation", and one after a label that does not announce an offer
> ("Results: save 40%"). Draft text is read in linear time.
> An ambiguous phrase is a claim: a false alarm costs one repair, a missed claim gets
> published. Calls to action and a creative brief's
> scene description are not scanned. A marker counts only when it names a retrieved source.
> One real marker is enough beside an invented one, and that source must still support the
> claim. A length cut keeps every citation in its own sentence. Best-effort and off are
> unchanged. The knowledge block numbers its sources `[1]`, so `[N]` is read as `[src_N]`
> when that source was retrieved.
>
> Source markers are for the review. An exit matches only `[src_N]`; other spellings a
> model uses are rewritten to it at generation. SMS and social approvals are matched on the
> text as it was approved, markers included. `stripSourceMarkers`
> (`host/contentRules/sourceMarkers.ts`) removes them where content leaves it: the publish
> nodes, the published page read, the email render, and the SMS, social and ads adapters.
> Idempotency keys still hash the approved draft, so a re-run finds what it made before.
> Documents created earlier, and the WhatsApp adapter, are not covered.

## Phase → implementation record

| Phase | Ships | Evidence |
|---|---|---|
| 1 | `platformLimits.mjs` (limits AS DATA) + schema `maxLength` + prompt tables + deterministic post-validate → ONE regen → word-boundary truncate + flag | `packs/feature.campaign-channels.nodes/{platformLimits,index}.mjs`; `test/campaign-generation-qa.test.ts` |
| 2 | QA v2: per-field charLimit ERRORs, claim-level `[src_N]` check (the vendor pack's proof patterns), near-dup pairs, readability band | same |
| 3 | Named iteration ops (`more-like-this`/`add-urgency`/`more-technical`/`simplify`/`shorten`) | same |
| 4 | `personaId` focused generation (the RFC 0126 per-item input) | same |
| 5 | A/B pairs + hypothesis · brief `competitors[]` (validated, FE input, prompt block) | same + `campaign-brief` |

### Addition: stock phrases and the variety shortfall on the quality report (Campaign Studio GEN-11) — 2026-12-18

- **A maintained list.** `host/contentRules/similarity.ts` `GENERIC_PHRASES`
  (English, 34 entries) holds stock phrases that make copy read as written by
  nobody in particular: multi-word phrases and a few coined words. Ordinary words
  a real product may need ("robust", "seamless", "leverage") are left out on
  purpose. Packs read the generated copy (`scripts/gen-content-rules.mjs`).
- **The finder.** `findGenericPhrases` matches whole words in any case, reads
  hyphens and curly apostrophes as plain, counts every occurrence, and returns
  the most frequent first. Pure, so replay-safe.
- **On the report.** `scoreQuality` reads every copy field of the channel (source
  markers removed first) and adds one `genericPhrasing` warning with
  `code: 'generic_phrasing'`, up to eight `{ phrase, count }` entries and a
  sentence naming the first five. It costs 2 points a phrase and 10 at most, so it
  cannot fail a draft on its own.
- **Variety.** The near-duplicate warning now says the shortfall: `distinct` of
  `total` variants are really different (`distinctTextCount` groups duplicates
  transitively).
- Channels pack 1.23.0.

Not built: replacing a stock phrase or a near-duplicate automatically (one more
model call per draft, and a regenerated variant can duplicate another); lists for
other languages; a per-brand list (a brand's own avoid phrases already do that
through the brand check); showing the quality report on a screen.

