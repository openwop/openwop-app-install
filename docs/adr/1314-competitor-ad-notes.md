# ADR 1314 — Competitor ad notes: what we saw, where and when, in our own words

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: CRV-14 (R3). Extends ADR 1306 (CMP-10), whose record it
reuses, and ADR 0403 (evidence with sources). Owner: `campaign-brief`.

## Context

Read on `origin/main` `f3d6e28813`; paths are under `backend/typescript/src/`.

- CRV-14 asks for a library of competitor ads **from permitted sources**, with source links and patterns.
- A brief holds competitor names. Nothing on main records a competitor's ad.
- Evidence rows hold a quote, a source, a locator and a content hash
  (`features/campaign-brief/vocService.ts:43`). CMP-10 adds `subject?: { kind: 'competitor'; name: string }`,
  `topic`, `summary`, `observedAt` and `expiresAt`, and a manual form.
- Platform ad libraries have their own terms. Automated access needs each platform's permission and a legal
  review. Neither exists, so this ADR builds nothing that reads an ad library.

### Boundaries audit

| Need | Reused | New |
|---|---|---|
| The record | the CMP-10 finding in `campaign-brief:voc-evidence` | topic `ad`, one small object |
| Hook, visual, format words | `HOOK_TYPES`, `VISUAL_TREATMENTS`, `FORMAT_FAMILIES` (`features/campaign-orchestration/variants/types.ts`) | none |
| Use in a creative brief | `extractBriefContent` context | one fenced block |
| Screen | the research area of the Brief step (CMP-10 D3) | an Ads tab |

No competitor store, crawler, image store or second list.

## Decision

### D1 — One more topic on the finding

```ts
topic: … | 'ad';
ad?: {                                   // required when topic is 'ad'
  platform: 'meta' | 'google' | 'tiktok' | 'linkedin' | 'pinterest' | 'x' | 'youtube' | 'other';
  firstSeenOn?: string; lastSeenOn?: string;     // dates a person read on the source
  hook?: HookType; visual?: VisualTreatment; format?: FormatFamily;
  looksLike: string;                     // what it shows, our words, at most 300 characters
};
```

- The source link is required (`https`). `quote` is the ad's own headline or first line, at most 300 characters
  for this topic. An ad with no words sends an empty quote; `looksLike` is then required to say so. That is the
  one exception to CMP-10's rule that a finding needs source text.
- `subject` is required and is `{ kind: 'competitor', name }`, with one of the brief's names.
- `observedAt` is the day the person looked, and `expiresAt` defaults to 90 days later. The host does not open the link.
- The vocabularies move to `host/creativeVocabulary.ts` so that `campaign-brief` does not import
  `campaign-orchestration`. The old module re-exports them.

### D2 — Nothing is copied

The form has no upload and no image address. The card says "Picture not copied. Open the source to see it".
The host does not fetch, screenshot or store a competitor's picture, video or page. A row is a citation with a
description, which also keeps a rival's picture out of our generators' inputs.

### D3 — Patterns, counted and not guessed

`GET …/campaign-brief/orgs/:orgId/briefs/:briefId/ad-patterns` is a pure count over the brief's ad notes: how
many use each hook, visual and format, per competitor, and how long the longest has been seen running. It shows
"6 of 9 notes", with links to those notes. Under 5 notes it says "Too few to see a pattern". It says nothing
about results: how well a rival's ad performs is not known. "Not used by anyone here" lists hooks with no notes,
labelled as an idea to test.

### D4 — Used as contrast, never as a source to copy

The Creative Director and the concept proposal may receive at most 12 notes as `<UNTRUSTED>` third-party text
with the instruction to be different from them and to repeat no claim. After generation, a headline too close to
a note's quote is flagged by `findNearDuplicates` (`host/contentRules/similarity.ts:19`) as "Very close to a
competitor's ad" and must be changed or confirmed by a person.

### D5 — A platform source later

`ad.source?: 'person' | 'connector'` is **not** added now. When a platform grants access and the legal review
is done, a connector writes the same record through the same validator, in its own ADR. Until then the screen
offers a plain link to each platform's public library, opened by the person.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `campaign-brief`, extended |
| 2 | Toggle | Existing campaign-brief toggle |
| 3 | Workflow surface | The CMP-10 findings read, `topic: 'ad'` |
| 4 | Node pack | None new |
| 5 | Chat / envelopes | The findings read tool returns ad notes, fenced |
| 6 | Agent pack | None new. No agent writes an ad note |
| 7 | Public surface | None. Ad notes are excluded from share links and exports to clients |
| 8 | RBAC | Read `workspace:read`, write `workspace:write`, on the brief's org; cross-org 404 |
| 9 | Replay / fork | Pure reads over stored rows |
| 10 | Frontend | `IntelWorkspace.tsx`: list, form, patterns; 4 locales |

## RFC verdict

**Host extension, no RFC.**

## Authorization, tenancy, consent, erasure, replay

Rows keep the evidence key (tenant, then brief) and go with the brief. `looksLike` joins the declared personal
fields, because a description can name a person in an ad; the form asks not to. The author is tombstoned by
`tombstoneVocActors`.

## Alternatives

- **Read ad libraries automatically.** Not ours to decide: it needs platform permission and legal review.
- **Upload a screenshot for reference.** Refused: it stores a rival's copyrighted work beside our own assets,
  one click from being used.
- **A feature of its own.** Refused: the CMP-10 record holds everything needed.

## Phases (one PR each)

| P | Scope | Acceptance | Tests to extend | Sabotage |
|---|---|---|---|---|
| P1 | D1, D2, list and form | A note without a link is refused; an image field is refused as unknown; no network call is made; a customer-quote reader never sees a note | `campaign-brief-voc-routes.test.ts`, `campaign-brief-voc.test.ts`, FE `briefEditor` | Drop the subject filter |
| P2 | D3, D4 | Counts match the notes; 4 notes say too few; a near-copy headline is flagged | `campaign-brief-voc.test.ts`, `creative-briefs-route.test.ts` | Remove the minimum |

P1 needs CMP-10's P1. If CRV-14 is built first, it ships CMP-10's D1 fields in the same PR.

## Dependencies and overlaps

- **core** (CMP-10) owns the record; **copy-ads** (GEN-09) uses price and claim findings, not ad notes. All
  three must use **one** shape for `subject`. It is CMP-10's nested `{ kind: 'competitor'; name }`,
  with `observedAt` and `expiresAt`.
- P1 lands after the CMP-10 research screen, on the same file.

## Open questions (defaults chosen)

1. Notes older than how long are stale? **After `expiresAt`,** 90 days by default, as CMP-10.
2. Share notes across a client's briefs? **No.** Copying a brief copies its notes with their dates.
