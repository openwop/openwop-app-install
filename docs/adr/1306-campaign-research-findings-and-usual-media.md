# ADR 1306 — Competitor and market findings with sources and dates, and approved media by default

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirements: CMP-10 (competitor and market research with saved sources and dates, R2),
CMP-09 (reuse existing brand, persona and media by default, R2; brand and personas are
built, media is not).

Extends: ADR 0403 (market-intel pipeline), ADR 0156 (briefs), ADR 1272 (start a brief
from a source). Owner: `campaign-brief`.

## Context

Backend paths are under `backend/typescript/src/`, measured on `origin/main` @
`f3d6e28813`.

- A brief holds competitor **names** only (`competitors`, written by
  `features/campaign-brief/briefSeeds.ts` and the editor). Nothing says what was found
  about them, where or when.
- Customer quotes are saved with a real citation: `campaign-brief:voc-evidence`
  (`features/campaign-brief/vocService.ts:51`), whose `VocSourceRef` already allows
  `sourceKind: 'web'` and holds the document id or URL, a locator and a content hash. No
  writer produces a `web` row today.
- The web digest chain `market-intel.digest`
  (`examples/workflow-chain-packs/market-intel-digest/pack.json`) searches, fetches up to
  8 pages with `core.web.fetch`, extracts and scores. Its result stays in the run.
- `BriefUsualSetup.tsx` (`usualBriefSetup`) preselects the client's brand and personas
  from the last brief. It does not offer media. The campaign's media edge is
  `assetIds`, written by `attachCampaignAssets`
  (`features/campaign-orchestration/campaignService.ts:603`).

### Boundaries audit

| Need | Existing owner, reused |
|---|---|
| A sourced, dated finding | the `campaign-brief:voc-evidence` row, its limits (`VOC_LIMITS`), eraser and cascade |
| Search and fetch, with its address guard | `market-intel.ai-discovery`, `core.web.fetch` |
| "Is web search set up?" | `liveWebSearchConfigured` (`host/webResearchSurface.ts:257`) |
| Propose, then a person accepts | `briefSeeds.ts` and its chain `campaign-studio.brief-seeds` |
| Start once, not twice | `claimIgnition`, as in `runResearchRunTool` (`agentTools.ts:231`) |
| May this asset be used? | `assertCreativePublishable` (`host/creativePublishGate.ts:49`) |

**Conflicts found:** none. **Overlaps avoided:** a research feature, a competitor store,
a second crawler, a second approval screen.

## Decision

### D1 — A finding is an evidence row with a subject

`VocEvidence` gains optional fields. A row without `subject` is a customer quote, as now.

```ts
subject?: { kind: 'competitor'; name: string }    // one of the brief's names
        | { kind: 'market' };                     // absent = customer
topic?: 'price' | 'offer' | 'claim' | 'positioning' | 'channel' | 'audience' | 'trend';
summary?: string;         // one line in our words, at most 300 characters
observedAt?: string;      // when the page was read; set by the host for a web row
expiresAt?: string;       // default: 90 days after observedAt
publishedAt?: string;     // the page's own date, when the page states one
```

`quote` stays required and verbatim: a finding with no text from its source is refused.
For a web row `sourceRef.documentId` is the `https` address, and `observedAt` and the
content hash are required. `sentiment` becomes optional for a competitor or market row.

The names `subject`, `observedAt` and `expiresAt` are the ones
ADR 1348 D1 uses, so its citations read these rows.
**This ADR's P1 builds the fields; that ADR consumes them.**

**Why no new store:** the row already has what a finding needs (source, locator, hash,
brief key, PII class, eraser, deletion with the brief). A second collection would repeat
all of it, and the reader would have to merge two lists to answer "what do we know?".

Every existing reader of evidence is given customer rows only unless it asks for more, so
a competitor's claim can never be used as a customer's words. The filter is in the list
function, not in each caller.

### D2 — Research is a chain that proposes, and a person saves

A new chain, `campaign-studio.competitor-research`, in the existing campaign-brief chain
pack: `market-intel.ai-discovery` → `core.web.fetch` → `feature.campaign-brief.nodes.
extract-voc` with `mode: 'findings'` and a `responseSchema` generated from `VOC_LIMITS`.
Input is the brief id; the names and product come from the brief. It is registered by id
as its four siblings are (`intelWorkflows.ts`), so it appears in the builder and the
`/` picker.

The extract step drops any finding whose quote is not found, after whitespace is
normalised, in the text that was fetched, and counts what it dropped. None left is a
typed failure (`no_supported_findings`), not an empty success. Page text reaches the
model inside the `<UNTRUSTED>` fence.

The run does not write findings. The person sees the proposals (quote, summary, site,
date read) and ticks the ones to keep: `POST …/briefs/:briefId/findings/apply` with the
run id and chosen indexes, exactly as `…/seeds/apply` works. The host reads the text from
the recorded run output, never from the request. Saving is idempotent on (run, index).

A person may also add a finding by hand from a page they read: the address, the quote and
a topic. The host does not fetch it; the row is `sourceKind: 'manual'` and says so.

With no search key the screen says that web research is not set up and links to the
setting. The manual form still works.

### D3 — Findings are used, and they age

- The Brief step's research area gains "Competitors and market": findings by competitor,
  each with its link and "Read on 3 March". Past `expiresAt` it shows "May be out of
  date". Refresh runs the chain again; it proposes, and replaces nothing.
- The core-message and angle generators receive the newest 20 findings as context,
  marked as third-party statements that must not be repeated as our own claims. The
  existing claim check still judges what they write.
- A competitor removed from the brief keeps its findings, shown under "No longer listed".

### D4 — Approved media, preselected

`usualBriefSetup` gains a third group, "Pictures and videos from your last campaign":
the newest campaign of the **same client** that has `assetIds`, at most 12, newest first.
Preselected only when the asset still exists, belongs to the client's org and
`assertCreativePublishable` allows it. The rest are not listed, and a line says how many
were left out and why.

The chosen ids go with the brief's create call and are attached when the campaign row is
made (`ensureDraftCampaign`), checked again on the server by the same three rules. The
same preselection runs in the home's New campaign dialog, which today starts blank.

Reuse is a link, never a copy. Nothing is chosen across clients.

## Feature evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | `campaign-brief`. D4 also writes through campaign-orchestration's own function. |
| 2 | Toggle | Existing. |
| 3 | Workflow surface | The existing evidence reads gain `subject`. |
| 4 | Node pack | `extract-voc` bumped with a `findings` mode; one new chain in the existing pack. |
| 5 | AI exchange | Structured output from the generated schema; one bounded repair; typed failure. |
| 6 | Agent pack | The existing `research.run` tool gains `focus: 'competitors'`. No new tool. |
| 7 | Public surface | None. |
| 8 | RBAC | Read `workspace:read`, run and save `workspace:write`, on the brief's org. |
| 9 | Replay / fork | Search and fetch are recorded node outputs; a replay reads them and fetches nothing. Saving is a person's request outside the run. |
| 10 | Frontend | `IntelWorkspace.tsx`, `BriefUsualSetup.tsx`, the New campaign dialog; four locales. |

## RFC verdict

None. An additive chain in the RFC 0013 format as it stands, and host-extension routes.

## Authorization, tenancy, consent, erasure and replay

Rows stay keyed tenant then brief. `quote` and now `summary` are in the declared personal
fields, because a review can name a person. The eraser, the subject export and the
deletion with the brief already cover the collection; the new text field is added to
each. A finding quotes a public page; it stores at most 2,000 characters and links to the
source rather than copying the page.

## Alternatives weighed

- **Save every finding automatically.** Rejected: search results are noisy, and saved
  evidence is quoted later as fact. A person chooses.
- **Save pages as knowledge documents.** Rejected as the default: the knowledge base is
  the *approved* source for claims, and a competitor's page must not become one.
- **A scheduled competitor watch.** Later: the chain can already be scheduled by the
  tenant, and its proposals wait for a person.

## Phases

| Phase | Scope and files | Acceptance | Tests and sabotage |
|---|---|---|---|
| **P1** | D1: `vocService.ts`, routes, surface, eraser, exporter, `VOC_LIMITS` schema parity | Old rows read as customer quotes; a competitor row never reaches a customer-quote reader; a web row without an address or date is a 400 | Extend `campaign-brief-voc.test.ts`, `campaign-brief-erasure.test.ts`. Sabotage: drop the default subject filter (red) |
| **P2** | D2: the node mode, the chain, apply and manual routes, the tool input | An invented quote is dropped and counted; none left fails with its code; applying twice saves once | Extend `campaign-brief-intel-workflow.test.ts`, `campaign-brief-voc-routes.test.ts`, the campaign-brief prompt parity test. Sabotage: skip the verbatim check (red) |
| **P3** | D3: research area, ageing, generator context | Each finding shows a source link and a date; no search key is said, not shown as "no results" | Extend `briefEditor.test.tsx`, `campaign-brief-kernel.test.ts`. Sabotage: remove the third-party marking from the prompt (red) |
| **P4** | D4: `BriefUsualSetup.tsx`, `CampaignStudioHome.tsx`, brief create, `ensureDraftCampaign` | Another client's asset, a deleted one and a refused one are never attached, even when sent by hand | Extend `briefUsualSetup.test.tsx`, `campaign-asset-usage.test.ts`. Sabotage: drop the server's org check (red) |

## Dependencies and overlaps

- #7286 (KNO-04) edits the brief's knowledge fields; P3 lands after it.
- CMP-14 (ADR-1298, `feat/cs-cmp14-lessons`) adds past lessons to the same brief screen.
  P3 places findings beside lessons and lands after it.
- P4 edits `CampaignStudioHome.tsx`: after #7284.
- ADR 1348 P1 describes the same evidence fields.
  Build them once, here; its P1 then keeps only its own checks.

## Open questions, with defaults

1. Which search provider? **Default: the one the host has configured.** No new vendor.
2. Pages behind a login or that refuse automated reading? **Default: skipped, counted and
   named.** No workaround.
3. How long are findings kept? **Default: with the brief**, as customer quotes are.

## Corrections from building P1 (2026-12-22, PR #7303)

- P1 asks for a 400 on a bad web row, but the routes that save findings are in P2. The check is in the shared save
  function, so those routes inherit it.
- The eraser replaces author ids and does not touch quote text. `summary` follows that rule; it is not a separate eraser entry.
- **P2 must decide** how a second reading of an unchanged page renews its expiry: today the stored row comes back with its
  old read date. Default: a later reading moves `observedAt` and `expiresAt` forward and keeps the text.
