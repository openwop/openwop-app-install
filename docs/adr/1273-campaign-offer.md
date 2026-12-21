# ADR 1273 — The campaign offer (Campaign Studio CMP-05)

Status: implemented (P1; Campaign Studio CMP-05)

## Context

Campaign Studio requirement **CMP-05** (R1): "Offer builder: promise, price, bonuses,
guarantee, urgency and risk reversal". The gap analysis found no offer record, no
editor, and no generator that reads one. A brief had a value proposition, proof
points and a CTA strategy, but nothing that says *what is being offered*: the
copy models invented prices, discounts, deadlines and guarantees, and nothing
checked them.

Funnels already have post-purchase offer steps (`upsell`, `downsell`), but those are
a *page* in a funnel and say nothing about the campaign's terms. Commerce products
carry a price, but a campaign may sell something that is not a product in this app
(a service, a webinar seat, a consultation).

## Decision

### D1 — the offer is a field of the brief

`CampaignBrief.offer?: BriefOffer` (`backend/typescript/src/features/campaign-brief/types.ts`):

| Field | Shape |
|---|---|
| `promise` | text, ≤ 1000 |
| `price?` | `{ amountMinor, currency, note? }`: whole minor units, a currency the host's ISO 4217 table knows, a note ≤ 160 |
| `bonuses` | ≤ 10 × `{ name ≤ 160, valueMinor? }`; a value is in the price's currency, so it needs a price |
| `guarantee` | text, ≤ 1000 |
| `urgency?` | `{ note ≤ 1000, deadline? }`; the deadline is a real calendar date, `YYYY-MM-DD` |
| `riskReversal` | text, ≤ 1000 |

It lives on the brief, not in a separate collection, because it is campaign content
like the messaging: it is versioned with the brief, rides the autosaved draft (ADR
1246 D7), copies with *duplicate*, and is erased with the brief.

**Alternatives weighed:** a separate offer collection reusable across briefs (no
caller for reuse yet; a brief can be duplicated); reading the price from a
commerce product (does not cover services; a campaign price can differ from list).

### D2 — the write is closed-world

`sanitizeOffer` (`features/campaign-brief/offer.ts`) rebuilds the offer from known
fields. Unknown keys are dropped. A malformed field is a typed **400 that names it**
(`details.field = "offer.price.currency"`); text over its limit is refused, never cut
(the CC-BRIEF-2 rule the messaging fields follow). An empty bonus row is dropped. An
offer with nothing in it, or `null`, clears the field.

### D3 — a change marks the approved core message out of date

`offer` joins `PROTECTED_CONTENT_FIELDS`: changing it demotes a confirmed brief to
draft and marks the kernel stale (ADR 1020 D8), exactly as a competitor or grounding
change does. The core message was written for the old terms.

### D4 — every generator reads it through the campaign context

`assembleBriefContextText` appends an `## Offer` block after the messaging direction.
Every generator (the core message, the channels, angles, the copy bank) reads that
context, so they all see the same offer. The block ends with the rule: *state only
these offer terms; never invent or change a price, discount, bonus, guarantee,
deadline or scarcity claim; leave out any term not listed.*

Money is written as exact major-unit decimal strings computed from the ISO 4217
exponent (`majorString`), never by float division.

### D5 — the copy's offer terms are checked (a warning, not a gate)

The channels pack's quality report (`feature.campaign-channels.nodes` 1.25.0,
`offerTermIssues`) names, once per kind:

| Code | When |
|---|---|
| `offer_price_not_in_offer` | an amount with a currency sign or code that is neither the price, a bonus value, nor an amount the offer's own text states |
| `offer_discount_not_in_offer` | "N% off" / "N% discount" whose N% the offer's text does not hold |
| `offer_urgency_not_in_offer` | a push to act now ("today only", "only 3 left", "hurry") when the offer sets no urgency |
| `offer_guarantee_not_in_offer` | "money-back", "guarantee", "risk-free", "full refund" when the offer has no guarantee or risk reversal |

Each is a **warning** (5 points): the reviewer decides at the approval gate. A gate
would refuse legitimate copy the patterns misread ("guaranteed delivery").

The pack does **no money conversion**: the brief projection carries `presentOffer`
(the host's exact major-unit strings), so a currency's exponent is decided in one
place. *(Found while building: the first cut carried a small exponent table in the
pack, which would have warned falsely on any currency it missed.)*

### D6 — the editor and the agent's read

- **Editor:** an *Offer* group at the end of the Messaging section
  (`frontend/react/src/features/campaign-brief/OfferFields.tsx`). It is one form value
  in the editor, so Save, autosave and the unsaved-changes check treat it like any
  field. `formToOffer` builds exactly what the server stores; `sameOffer` compares
  with sorted keys, because Postgres `jsonb` does not keep key order and a plain
  comparison would show a saved offer as unsaved forever. An invalid field blocks
  Save and autosave. The review summary says whether an offer is set.
- **Agent:** `get-brief` returns the offer with `pricePresentation` and
  `bonusValuePresentation` (exact major-unit strings beside the stored minor units),
  the same treatment as `budgetPresentation`.
- **The agent cannot write the offer.** Prices and guarantees are commitments; a
  person sets them in the editor. A chat write path can be added later behind the
  same `sanitizeOffer`, if asked.

## Not in scope

- Taking the price from a commerce product or a Stripe price.
- Per-channel offers (one offer per campaign).
- Translating an offer: it is written in the campaign's language.

## Implementation record

| Phase | What | Where |
|---|---|---|
| P1 | type, closed-world write, protected field, context block, get-brief presentation | `features/campaign-brief/{types,offer,briefService,briefContext,agentTools,surface}.ts` |
| P1 | offer-terms check, pack 1.25.0 | `packs/feature.campaign-channels.nodes/index.mjs` |
| P1 | editor group, review chip, 28 keys × 4 languages | `frontend/react/src/features/campaign-brief/{OfferFields,BriefEditor}.tsx` |
| P1 | tests (cases in existing files) | `campaign-brief-brief`, `-kernel`, `-agent-tools`, `-kb-integration`, `campaign-generation-qa`; frontend `briefEditor` |
