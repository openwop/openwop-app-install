# ADR 1308 — Brand claims library: approved wording, proof, regions, end date and disclaimer

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement (Campaign Studio): BRD-07 (R2). Also gives GEN-12 (proof for claims), COM-07 (offer claims) and CMP-02 (choose claims in the brief) the record they need.

Owner: `features/brand`. Proof is owned by `features/kb`.

## Context

A marketing claim ("cuts set-up time by 40%") has approved wording, evidence, places it may be used, an end date, and sometimes a disclaimer. Today a brand holds plain text lists: `BrandKeyPhrases.approvedTaglines` and `valuePropositions` (`features/brand/types.ts:91`), `BrandPositioning.differentiators`, and a brief's `proofPoints`. None has evidence, a region or an end date, and nothing can say which live asset uses a claim that has ended.

### Boundaries audit (state on `origin/main` `f3d6e28813`)

| Need | Existing owner | Decision |
|---|---|---|
| Rules of a brand, who may change them | `brand/routes.ts` `requireGovernanceAuthority`, `requireGovernanceChangeAuthority` | Reuse both bars |
| History of rule changes | `brand:audit`, `recordBrandAudit` (`brandService.ts`) | Reuse; claims write to the same trail |
| Evidence passages | `kbService.ts` `documentPassage` (`:2221`) and `passageFingerprint` (`:2191`); ADR 1286 citation refs | A proof IS an ADR 1286 ref. Read through `host/knowledgePassages.ts`, extended |
| "The source changed" | `host/knowledgeLifecycle.ts` | Brand becomes a consumer |
| Finding a phrase in text | `brand/scoring.ts` `phraseSpans` (`:46`) | Reuse |
| Checking generated numbers against sources | `verifyClaims` in the campaign-channels pack; moves to the host under ADR 0933 D7; `ctx.claims` under ADR 1261 | **Not rebuilt.** Those judge whether a source supports a sentence. This ADR stores what a person approved |
| Findings at publish | `host/contentRules/findings.ts` rule set `claims`; the publish check of the ADR 0354 addition | Contribute findings, do not add a gate |
| Used in | `host/knowledgeUsage.ts` (ADR 1309 D6) | Register a `claim` provider |
| Timed notices | `host/timerSweepPasses.ts` `onTimerSweep` | Reuse |

### Why one new store, and why it belongs to brand

No package, toggle, route family or agent is added. One collection is: `brand:claim`. What was tried first:

- **A list on the brand row.** The whole row goes into every voice block, every permission projection and every audit before/after image. Claims are edited one at a time by several people and can number in the hundreds; one row would make every edit conflict and every history entry carry all of them.
- **A knowledge document per claim.** A claim is not evidence, it cites evidence. In the knowledge base it would be retrieved as a source and so support itself.
- **A content-kernel entity.** Kernel rows are read under entity scopes and bring publishing, slugs and localisation. A claim must follow the brand's lock level and be removed with its brand.

## Decision

### D1 — The record

```ts
interface BrandClaim {
  id: string; tenantId: string; orgId: string; brandId: string;
  wording: string;                       // 3–500 chars, the approved sentence
  variants?: string[];                   // other approved wordings, max 10
  proof: Array<{ collectionId: string; documentId: string; chunkIndex: number; fingerprint: string }>; // max 5
  regions: string[];                     // ISO 3166-1 alpha-2; [] = everywhere
  validUntil?: string;                   // YYYY-MM-DD, last good day, UTC (the documentLifecycle rule)
  disclaimer?: string;                   // max 1,000; must appear in the same asset
  productIds?: string[]; personaIds?: string[];
  status: 'draft' | 'approved' | 'do_not_use';
  approval?: { by: string; at: string; digest: string };
  proofChangedAt?: string;
  createdBy: string; updatedBy: string; createdAt: string; updatedAt: string; version: number;
}
```

Key `${tenantId}:${brandId}:${id}`; max 500 per brand; every write is compare-and-swap on `version`. `declareCollection('brand:claim', …)`: owner brand, PII `createdBy`, `updatedBy`, `approval.by`, erasure by the brand eraser.

**State is derived, never stored**: `ready`, `ending_soon` (30 days), `ended`, `no_proof`, `proof_changed`, `draft`, `do_not_use`. One pure function `claimState(claim, asOf)` in `host/contentRules/claims/claimState.ts` serves the screen, the generator and the check.

### D2 — Approving

A claim is approved by a person who passes `requireGovernanceChangeAuthority` (an org admin). Approval needs at least one proof passage the approver can read now, and stores a digest over wording, variants, proof fingerprints, regions, end date and disclaimer. **Any change to one of those returns the claim to `draft`.** Anyone who may edit the brand can draft, edit and mark `do_not_use` (stricter is always allowed). No model may approve, and no agent tool approves. The product records that a named person approved; it does not say the claim is lawful, and the screen says so.

### D3 — Proof follows the source

`host/knowledgePassages.ts` gains `registerKnowledgePassageReader(fn)`: given refs and a caller, it returns title, current fingerprint and an excerpt for each readable one. Brand registers `onKnowledgeDocumentChanged('brand', …)`: for claims citing the document it re-reads the fingerprint. Same fingerprint at the cited chunk: nothing. Changed or gone: set `proofChangedAt`; the claim is not usable until a person confirms the passage or picks another. The passage may have moved to another chunk; the re-read looks for the same fingerprint across the document first, and then updates `chunkIndex` only.

A viewer without access to the source sees "Proof on file; you cannot open this document".

### D4 — Generating with claims

`ctx.features.brand.listUsableClaims({ brandId, orgId, region?, productIds?, personaIds? })` returns only `ready` and `ending_soon` claims, with wording and disclaimer. The brief and channel generators put them in the fenced voice block as "approved claims: use this exact wording, and include its disclaimer". The brief can name `claimIds` (max 20); then only those are offered. A read failure is recorded in the draft's quality report as `claims_unavailable`, never dropped. The list a run used is in its recorded output, so a fork replays it.

### D5 — Checking copy

`host/contentRules/claims/claimLibrary.ts`, pure: `checkClaimLibrary({ fields, claims, asOf, region? }) → FindingDraft[]`, rule set `claims`.

| Rule | When | Action |
|---|---|---|
| `claims.ended` | wording of an ended claim is present | block |
| `claims.do_not_use` | wording of a refused claim is present | block |
| `claims.disclaimer_missing` | a claim is present and its disclaimer is not in the asset | block |
| `claims.proof_changed`, `claims.not_approved` | present, but in that state | needs review |
| `claims.region` | the asset names a region outside the claim's list | block |
| `claims.region_unknown` | a region-limited claim, and the asset names no region | needs review |

Matching is `phraseSpans` over whitespace-normalised text. It finds the approved wording and its variants, not a paraphrase; the screen says so, and paraphrases stay with `verifyClaims` and ADR 1261. The rules run in the publish check of the ADR 0354 addition, so pages, emails, ads and posts meet the same gate, override and record. With no claims stored, no finding is made.

Brand also registers the checker that ADR 1348 D4 defines (`setRegionalClaimChecker`), as a thin mapping of the same function: `claims.region` is `forbidden`, a missing disclaimer is `needs_disclaimer` with its text, a usable claim is `allowed`, and anything else is `unknown`. There is one judgement, with two readers.

### D6 — Where a claim is live

The publish check stores the matched claim ids on the asset's own check record (the ADR 0354 addition E4). `GET …/brands/:brandId/claims/:claimId/used-in` reads pages, email campaigns, ad dispatches and posts of the org by those ids. A timer pass `brand-claims-dates` looks once a day for claims 30 and 7 days from their end, and ended ones: one in-app notice each (deterministic id) to the approver if still a member, else the brand's creator, naming how many live assets use it. **It never edits, pauses or unpublishes anything.**

### D7 — Routes and screen

Under the existing `/host/openwop-app/brand/brands/:brandId`: `GET/POST …/claims`, `GET/PATCH/DELETE …/claims/:claimId`, `POST …/claims/:claimId/approve`, `POST …/claims/:claimId/refuse`, `GET …/claims/:claimId/used-in`. A "Claims" tab on `/brand` lists wording, proof, where, good until, state (words and a glyph, not colour alone) and used in. "Add from a passage" in the document view of `/kb` opens the claim form with that proof filled.

An ADR-1291 import may propose claims later; it always creates drafts.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature-package | `features/brand`; pure rules in `host/contentRules/claims/` |
| 2 | Toggle + admin UI | None; brand is always on |
| 3 | Workflow surface | `ctx.features.brand.listUsableClaims` (read) |
| 4 | Node pack | campaign-brief and campaign-channels nodes read claims; version bumps. No new pack |
| 5 | AI-chat / envelopes | None (deleted). The existing brand read tool returns usable claims with the brand |
| 6 | Agent pack | None new; the brand agent can draft through the existing brand write lane, never approve |
| 7 | Public surface | None. A page shows the wording and disclaimer as ordinary copy |
| 8 | RBAC + isolation | `loadBrandScoped` on every route; proof re-checked with the caller; run lane floor `readableBrand` |
| 9 | Replay / fork | Recorded outputs; `asOf` is an input to every rule |
| 10 | Frontend | Claims tab, claim form, publish findings, 4 locales |

## RFC verdict

None. ADR 1261 is separate and unchanged.

## Erasure, export, deletion

`eraseBrandStoreSubject` replaces the three person fields with the tombstone and keeps the claim. An erased approver keeps the approval valid ("approved by a former member"). `listBrandRowsForSubjectExport` adds the rows a person wrote or approved. `deleteBrand` removes its claims. Tenant teardown and the data catalog cover the collection through its declaration.

## Alternatives weighed

- **A separate claims feature.** Rejected: brand owns approved words, and a second package would need its own locks and history.
- **An approval request per claim.** Not needed: an admin act with a digest is enough, and nothing is spent or sent.
- **Unpublish when a claim ends.** Rejected: taking down a live page is a person's decision.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and sabotage |
|---|---|---|---|
| P1 | Store, service, routes, erasure, export, `claimState`, passage reader | Another org gets 404; editing the wording un-approves it; erasure clears all three person fields | `brand-route.test.ts`, `adr1185-iso10-cross-tenant-routes.test.ts`, `brand-enforcement.test.ts`. Sabotage: leave `regions` out of the digest ⇒ red |
| P2 | Claims tab, add from a passage, history lines | Works by keyboard; a proof the viewer cannot read is not named | FE `brandAuditTrail`, `documentLabelsPage`. Sabotage: print the title anyway ⇒ red |
| P3 | D3 and D4: lifecycle consumer, surface, brief `claimIds` and `regions`, two packs | A changed passage makes the claim unusable; a moved one does not; an ended claim is never offered | `brand-surface.test.ts`, `campaign-generation-qa.test.ts`, `kb-revisions-staleness.test.ts`. Sabotage: filter on `status` only ⇒ red |
| P4 | D5 and D6: rules, publish check provider, used-in, timer pass | Publishing a page with an ended claim is refused with the words marked; one notice per date | `content-rules-findings.test.ts`, `cms-approval-gate.test.ts`. Sabotage: skip the disclaimer rule ⇒ red |

## Dependencies and overlaps

- P4 needs the ADR 0354 addition E1 (publish check). P3's usage provider needs ADR 1309 P3.
- PR 7288 edits `brandService.ts`, `erasure.ts`, `routes.ts` and `BrandPage.tsx`: land it first.
- Copy-and-ads area (GEN-09, GEN-12), commerce (COM-07) and core (CMP-02) consume `listUsableClaims`; they must not store their own claims. The regional-copy ADR waits for P4 to stop reviewing every claim.

## Open questions (defaults chosen)

1. Move existing approved taglines into claims? **No.** They are style, not evidence. A person can add one as a draft.
2. Who approves? **An org admin.** A named "claims approver" role can come later through custom roles.
3. Region of an asset? No brief, campaign or asset stores a country today (searched `campaign-brief/types.ts` and `targetingService.ts` for country, geo and region). P3 adds `CampaignBrief.regions?: string[]` (ISO codes), carried to the campaign at finalize. Absent means unknown, which asks for review.

## Corrections from building P1 (2026-12-22, PR #7311)

- **Approver:** the gate D2 names also lets the creator of an unlocked brand approve. P1 requires an org admin, as D2's text says.
- **`used-in`** moves to P4. The records it reads do not exist yet, so it could only say "not used", falsely.
- **Changed proof:** nothing flags a claim by itself until P3. Until then reading the claim shows the changed passage, and
  approval is refused.
- **Names in the text:** wording that holds an erased person's email or id is replaced, and an approved claim returns to draft.
- **History:** claim changes get their own 500 entries per brand, so heavy claim editing cannot push out older rule changes.
