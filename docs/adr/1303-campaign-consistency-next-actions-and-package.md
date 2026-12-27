# ADR 1303 — Campaign consistency check, ranked next actions and the campaign package

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: CMP-07 (consistency across page, ads, email and social, R2), CMP-13
(next-best-action list ranked by impact, effort, confidence and urgency, R2), CMP-15
(campaign package export, R2).

Extends: ADR 0158 (orchestration nodes), ADR 1020 (channel fan-out), ADR 1154 and 1246
(guided flow), ADR 1273 (offer), ADR 1274 (core message). Owner: `campaign-orchestration`.
The three share one thing: each is a read over records other features own, and none
stores anything.

## Context

Backend paths are under `backend/typescript/src/`, measured on `origin/main` @
`f3d6e28813`.

- **Consistency.** `consistencyCheck`
  (`packs/feature.campaign-orchestration.nodes/index.mjs:42`) calls a draft consistent
  when it contains any one word of more than four letters from the core message. A page
  at one price and an ad at another pass. The score sits in the run's output and no
  screen shows it. The checker reads drafts only, never the page that is live.
- **Next actions.** The home gives one next step per campaign (`NEXT_ACTIONS`,
  `features/campaign-orchestration/progress.ts`) and an unranked "Needs you" list.
- **Package.** Only a whole-workspace export exists
  (`features/campaign-orchestration/dataExport.ts:11`).

### Boundaries audit

| Need | Existing owner, reused |
|---|---|
| A channel's newest recorded draft, checked to belong to the campaign | `readChannelOutputs`, `foldChannelChecks` (`channelChecks.ts`) |
| What the campaign promises | `BriefOffer` through `features/campaign-brief/offer.ts`; the core message on the brief |
| A draft made from an older core message | `channelOutOfDate` (`progress.ts`) |
| Live page and email content | `getPage` (cms), `getTemplateVersion` (`features/email/emailService.ts:721`) |
| Blocking a launch | `runPreflight` (`preflight.ts`) |
| Ranking | `rankByPriority`, `computePriority` (`host/weightedScoring.ts`) |
| Candidates for the list | the home read (`routes.ts:688`), `readCampaignAttention` (`host/campaignAttention.ts:95`) |
| Zip | JSZip, as in `features/app-builder/export/exportService.ts:144` |
| Linked records of a campaign | `readCampaignLinks` (`campaignLinks.ts`) |

**Conflicts found:** none. **Overlaps avoided:** a scorer beside `weightedScoring`, a
stored suggestion list, a second launch gate, an export store.

## Decision

### D1 — One consistency fold, used by the node and the screen

A new pure file, `consistency.ts`:

```ts
type ConsistencyAspect = 'price' | 'offer' | 'deadline' | 'claim' | 'cta' | 'promise';
type AspectState = 'match' | 'differs' | 'missing' | 'not-checked';
interface ConsistencyRow {
  aspect: ConsistencyAspect;
  expected?: string;                                   // from the offer or the core message
  assets: Array<{ asset: 'page' | 'ads' | 'email' | 'social'; source: 'live' | 'draft';
                  ref: string; state: AspectState; found?: string[];
                  contradicts?: true;                   // set only on the asset that blocks
                  unanswerable?: true }>;               // nothing can ever answer this aspect here
  severity: 'blocks' | 'warns' | 'none';
}
```

- **Price, deadline and guarantee** are compared by value. Money is parsed to minor
  units and a currency; the word "free" is read as a zero amount. An amount that is
  neither the offer's price nor written in the offer's own text (a bonus value, a
  "was" price in `price.note`) or the brief's proof points is `differs`, and so is a
  deadline that is not the offer's.
- **`differs` warns unless the copy clearly contradicts the offer.** It `blocks` only
  when a whole sentence states another price or end date for this offer and nothing
  else: "Now $49", "Widget: $49", "Offer ends Nov 5". An amount or date with anything
  else around it ("Free shipping", "$10 shipping", "$5 off your first order", "Ships
  by November 12") is usually about something else, so it warns. "Free", a zero amount
  and another currency never block. Unless the product is named, a sentence also only
  warns when the asset states the right value elsewhere, or when the text before it is
  a question or is about something else. A missed contradiction may warn; ordinary
  copy must not block. The cell that blocks carries `contradicts: true`.

  > **Correction 2026-12-22 (PR #7323, before merge):** this section first said that
  > any other price is `differs` and that `differs` blocks. Review found that this
  > stopped launches on ordinary wording such as "Free shipping".
- **CTA** is compared on the named CTA field of each draft or section, trimmed and
  case-folded. A different CTA warns.
- **Claims** come from the recorded claim evidence of the channel checks (KNO-06): a
  claim that one asset states and the brief's claims do not contain warns.
- **Promise** is meaning, so the existing AI judge leg keeps it, as a warning only. It
  never decides `blocks`. With no provider it is `not-checked`.
- An asset that could not be read, or has no field to compare, is `not-checked`. It is
  never `match`.

A live page or template is read when one is linked to the campaign, and the row says
which of `live` and `draft` it describes.

The node calls the same fold through the campaign-orchestration workflow surface and
keeps its output shape (`report.score`, `divergences`, `passesThreshold`), adding `rows`.
The four-letter-word rule is removed. The node version is bumped with its pack.

### D2 — It is shown, and a wrong price stops a launch

`GET …/campaigns/:id/consistency` returns the rows. The Review step shows "Same message
everywhere": one row per aspect, one column per asset, with the text found.

`runPreflight` gains the item `consistency`:

- any `blocks` row (a sentence that clearly states another price or end date for this
  offer) fails;
- warnings, and anything `not-checked`, make it advisory and say what was not checked;
- no offer and no core message: not applicable.

The checklist leaves out what nothing can ever answer there: the promise, the claims of a linked page or email,
and the call to action of an email template or a social post. The comparison itself still shows them as not checked.

A person clears a failure by fixing the asset or the offer. There is no "launch anyway":
a wrong price in a live ad is a promise to a customer, and the offer is one field to edit.

### D3 — Next actions are a ranked view of what the home already reads

`nextActions.ts`, pure, turns home-read facts into candidates. Sources: each campaign's
`next` and its reason code, attention items, unconfirmed ad pauses (`adPause`), channels
that are out of date, a goal or end date that is near, and at-risk milestones when the
calendar seam is present. A sibling adds a source by registering an attention key; there
is no new registry.

Ratings come from one fixed table by action code, 1 to 10 for impact, effort and
confidence. Urgency is computed from dates (overdue 10, due in two days 8, this week 5,
otherwise 2). Ranking is `rankByPriority` with `weighted-sum` and effort as a cost.
Stopped-campaign and running-ads items always come first: they are money, not advice.

Each item shows its reason in words ("Ads are waiting on you, and the campaign starts on
Friday") and a "Why this order" disclosure with the four ratings. The list is at most 10,
belongs to the caller's readable campaigns only, and is returned in the home read as
`actions`. A source that failed is named. Nothing is stored, and nothing is dismissible
in v1: an item goes when its cause does.

### D4 — The campaign package

`GET …/campaigns/:id/package` streams one zip:

```
manifest.json        what is in it, what is not and why, versions and content hashes
brief.json  brief.md the brief, offer, core message
copy/<channel>.json  the newest recorded draft of each channel, with its run id
pages/<slug>.json    linked pages (the current version and its number)
emails/<name>.json   linked templates
specs.json           channel limits, targeting, tagged-link settings
settings.json        goal, dates, budget, channels
media/<name>         linked media bytes
```

- `workspace:read` on the campaign's org is the floor. Each section is read through its
  owner with the caller's own access. A section the caller may not read is listed as
  `not-included: no-access`; a failed read is `failed`. Neither is silently absent.
- **Never included:** contacts, form answers, customer quotes, connection or ad-account
  ids, approver addresses, comments, tokens. People appear as roles, not names.
- Media is capped at 200 files and 100 MB. Anything over is listed in the manifest with
  its size. Assets that `assertCreativePublishable` refuses are listed and not included.
- File names are cleaned, so no entry can escape its folder.
- One audit row, `campaign.campaign.package-exported`, records who and which sections.

It is made on request and never stored, so there is no copy to erase.

## Feature evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `campaign-orchestration`; three new pure files and two routes. |
| 2 | Toggle | The existing campaign-orchestration toggle. |
| 3 | Workflow surface | The consistency fold, for the existing node. |
| 4 | Node pack | `feature.campaign-orchestration.nodes`, consistency node bumped. No new node. |
| 5 | AI exchange | The existing judge call with its `responseSchema`; a failed judge is `not-checked`. |
| 6 | Agent pack | The campaign read tool gains `consistency` and the campaign's top three actions. No new tool. |
| 7 | Public surface | None. The package needs a session. |
| 8 | RBAC | Reads: `workspace:read` through the loader the other campaign routes use. |
| 9 | Replay / fork | The node's output is recorded and served on replay. The package and ranking are never read in a run. |
| 10 | Frontend | Review step, Launch checklist, home; four locales. |

## RFC verdict

None. Host-extension routes and an additive output field on a host node.

## Authorization, tenancy, consent, erasure and replay

All reads are tenant and org scoped by their owners. No new store. A run started before
this ADR has no `rows`; the screen computes them from the recorded drafts.

## Alternatives weighed

- **Let the AI judge decide price mismatches.** Rejected: a number is comparable exactly,
  and a model that misses one costs money.
- **A stored, assignable task list.** Rejected: the kanban board already holds work a
  person takes on. An action row links to the screen where it is done.
- **A signed download link for the package.** Rejected: it would be a bearer token over a
  client's plan. The route streams to the signed-in person.

## Phases

| Phase | Scope and files | Acceptance | Tests and sabotage |
|---|---|---|---|
| **P1** | D1, D2 backend: `consistency.ts`, `surface.ts`, `routes.ts`, `preflight.ts`, the node and its pack version | An ad at 49 against an offer of 39 blocks the launch; an unreadable page is `not-checked` and does not read as a pass | Extend `campaign-orchestration.test.ts` and `adr1246-p2-preflight-checks.test.ts`. Sabotage: return `match` for an unread asset (red); restore the word rule (red) |
| **P2** | D2 screen: Review section, Launch item | The found text is shown per asset; `not-checked` is worded | Extend `channelChecksPanel.test.tsx`. Sabotage: draw `not-checked` as a tick (red) |
| **P3** | D3: `nextActions.ts`, home read, home section | Running ads on a stopped campaign rank first; a near date outranks a far one; another client's campaign never appears | Extend `adr1154-p2-campaign-progress.test.ts` and `campaignStudioHome.test.tsx`. Sabotage: drop the readable-org filter (red) |
| **P4** | D4: `campaignPackage.ts`, route, "Download package" on the overview | The manifest lists every section with a state; a caller without media access gets `no-access`, not a smaller zip with no note | Extend `adr0941-p1-campaign-links.test.ts`. Sabotage: add a customer quote to the brief section, and the denylist test is red |

## Dependencies and overlaps

- P2, P3 and P4 touch the home, Review and overview: land after #7284.
- P1 reads the offer of ADR 1273 and the claim evidence of ADR 1286; both are merged.
- ADR 1308 adds approved claims (`listUsableClaims`). Once it lands, the
  claim row compares with those as well as the brief's; P1 does not wait for it.
- Area GEN also reads `channelChecks.ts`. P1 adds a file beside it and does not edit it.

## Open questions, with defaults

1. Should a different CTA block? **Default: no.** Channels often need different buttons.
2. Do the ratings need an editor? **Default: no.** One reviewed table in code.
3. Package as PDF? **Default: no.** `brief.md` is readable as it is.
