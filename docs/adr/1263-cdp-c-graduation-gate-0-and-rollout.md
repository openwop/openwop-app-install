# ADR 1263 — CDP-C graduation: clearing Gate 0, then a staged default-on rollout

Status: Accepted (decided 2026-12-19). The plan is accepted; nothing in it is enabled
by this document. Each rollout step is a separate user decision.

Date: 2026-12-19

Graduates: ADR 0265 (CDP-C — behavioural segments, traits, insights, propensity)
under ADR 0262 § "Graduation decision" (Gate 0 and the per-sub-program exit
criteria). Builds on: ADR 0268 (CDP-F purpose consent, `isPermittedForPurpose`),
ADR 0263/0264 (CDP-A/B identity), ADR 0380/0381 (DSAR), ADR 0464 (subject erasure
completeness), ADR 0834 (held tool calls, `safeModeApproval`), ADR 0892 (CRM is an
opt-in bundle), ADR 1024 (consented collection, erasure that reaches every copy).

> **DECIDED 2026-12-19 (user, release manager session 76):** ADR 0265 is implemented
> as shipped. **START the ADR 0262 graduation for CDP-C now: clear Gate 0 first, then
> plan the default-on rollout.** This ADR is that plan. Each rollout step below is an
> explicit user decision; this document turns nothing on.

## Context

**Gate 0, verbatim** (ADR 0262 :135-140): *"Compliance & Identity (HARD; blocks EVERY
CDP graduation). For the data a sub-program touches: purpose/consent (CDP-F, ADR 0268)
enforced end-to-end, identity joins respect consent (CDP-A/B, ADR 0263/0264),
DSAR/erasure (ADR 0380/0381) + audit trail verified against a real record."*

**ADR 0262's constraint for CDP-C** (:147-158): *"`persist-segment` MUST gate on a
prior `validate-segment` pass + a human confirm … never a blind write."*

**Exit criteria** (:141-143): real design-partner usage, error budget/SLO met, e2e
green, feature requests incremental not foundational, an operator runbook.

Measured on `origin/main` @ `6fd507557c`:

| Area | What the code does | Gate 0 reading |
|---|---|---|
| **Gating** | Segments, insights (`crm/routes.ts:737`) and the segment-author tools are gated by the **`crm`** toggle (`crm/routes.ts:93-97`, `crm/agentTools.ts:151-152`). Only the watched-segment daemon uses `cdp` (`cdp/segmentEntryDaemon.ts:120`). `crm` is default **OFF** (`crm/feature.ts`, ADR 0892); `cdp` is default **OFF** (`cdp/feature.ts:47-55`). | ADR 0265 says CDP-C is "behind the OFF `cdp` toggle". That is **false**: it is behind `crm`. Corrected in ADR 0265 by this PR. |
| **Traits, propensity, insights** | Computed at read time, no store (`crm/segmentsService.ts:26-33`, `:312-357`; `crm/propensityService.ts`). | Nothing to erase. Counts must still respect consent and erasure (below). |
| **Saved segments** | `crm:segment` (`segmentsService.ts:68`), `pii: ['createdBy']`, erased by `scrubSegmentCreator` and exported (`crm/erasure.ts:978`, `:1038`). | Creator erasure exists. |
| **Watched-segment snapshots** | `cdp:segment-snapshot` (`cdp/segmentEntryDaemon.ts:40`), `pii: ['memberIds']`, with an eraser and exporter (`cdp/erasure.ts:95-96`) and an erasure-tombstone check (`:106`). | Member erasure exists; not yet witnessed on a real record. |
| **Consent on membership** | `segmentsService.ts` has **no consent check**. Membership is `resolveSegmentMembers` (`:286`) over `listContacts`. The `Segment` type has **no `permittedPurposes`**, though FEATURES.md (CDP-F row) says CDP-F adds it "on segment/sync artifacts". The only consent use in `features/cdp` is at collection (`collectService.ts:15`). | **Gap. Gate 0 fails here today.** |
| **Human confirm on persist** | `persist-segment` (`packs/feature.crm.nodes/pack.json:277-288`; chat tool `crm/agentTools.ts:556-593`, `effect: 'write'`) re-validates closed-world and refuses an invalid draft. The confirm is **only in the prompt** (`segment-author.md:20,29-31,38`). The tool declares no `safeModeApproval`; it is not in `SENSITIVE_APPROVAL_TOOLS` (`capability-firewall/firewallHook.ts:87-97`). Precedent for a held write: `destination-sync/agentTools.ts:273` (`safeModeApproval: true`). | **Gap. ADR 0262's constraint is not enforced by the server.** |
| **Audit trail** | No audit write found in `segmentsService.ts` or the segment tools. | **Gap.** |
| **FEATURES.md CDP-C row** (`:981`) | "in-progress", toggle "extends `crm`/`analytics`", claims OR/NOT nesting and a snapshot cache. Code: AND-only filters (`segmentsService.ts:4-5`), no general cache. | Stale; corrected when G0 lands (G0-7). |

## Decision

CDP-C graduates in two stages. **Stage A clears Gate 0** with code and witnesses.
**Stage B is a staged default-on rollout**, one user decision per step. Stage B does
not start until every Stage A item has its witness recorded in this ADR.

### Stage A — Gate 0 items

| Id | Item | Done when |
|---|---|---|
| **G0-1** | **Purpose on segments.** `Segment.permittedPurposes?: Purpose[]` (the ADR 0268 vocabulary). Any **use that acts** on membership (export, destination sync, journey entry, watched-segment entry events) resolves members through `isPermittedForPurpose` for that purpose; a contact without consent is excluded and counted as `excludedForConsent`. Read-side insights for the workspace's own staff may count everyone, and say so in the UI ("includes contacts who have not consented to marketing"). | A test per acting path: a contact without the purpose's consent is never exported, synced or entered; the count of excluded contacts is reported. **Sabotage:** bypass the purpose filter in one path and its test goes red. |
| **G0-2** | **Identity joins respect consent.** After a CDP-A/B merge, membership and consent are read from the surviving profile; an unmerge (`crm:merge-event`) restores both sides' own consent. | A test merges a consented and an unconsented contact and checks membership under each purpose, then unmerges. |
| **G0-3** | **Server-enforced human confirm on `persist-segment`.** The chat tool declares `safeModeApproval: true`, so the write is held as an ADR 0834 approval card and runs only when a person accepts it. The workflow node keeps its closed-world re-validation and runs only in a run with an acting user. The prompt instruction stays, as belt and braces. | A tool-loop test: the model calls `persist-segment`, the call is held, nothing is written until a person accepts. **Sabotage:** drop `safeModeApproval` and the held-call test goes red. |
| **G0-4** | **Audit trail.** Segment create, update, delete and persist, and each acting use (export, sync, journey entry), write a tenant audit entry naming the actor, the segment and the purpose (the ADR 0268 `governance.decision.*` log). | Route and tool tests assert one entry per action, with no contact PII in the entry. |
| **G0-5** | **DSAR verified against a real record.** On the demo workspace, with a real (synthetic, labelled) contact who is a member of a watched segment: export the subject (segments created, snapshot membership), erase them, and show that snapshots drop the id, estimates and insights stop counting them, and the audit trail records the erasure. | Evidence (commands and outputs) recorded in this ADR's implementation record. This is a read and write on the demo workspace only, and needs the user's go-ahead (Stage A cannot finish without it). |
| **G0-6** | **e2e.** One Playwright journey: ask the segment-author in chat, see the draft validated, approve the held write, see the segment and its estimate. | Green in `ci:full`. |
| **G0-7** | **Records corrected.** ADR 0265's gating sentence (done in this PR), the FEATURES.md CDP-C row (status, toggle, AND-only filters), and an operator runbook (`docs/runbooks/cdp-c.md`: consent setup, purposes, DSAR, what each toggle does). | Docs reviewed in the PR. |

### Stage B — default-on rollout (each step is a user decision)

| Step | What changes | Decision the user makes | Evidence to bring |
|---|---|---|---|
| **B0** | Nothing yet: Gate 0 cleared, exit criteria measured. | "Gate 0 is cleared" — read the G0 witnesses. | All G0 rows green with links. |
| **B1** | Demo workspace: `crm` and `cdp` on, the segment-author pack pinned. | Turn on for the demo. | — |
| **B2** | Design partners: on for named workspaces only. | Which workspaces. | Usage and error rate from B1. |
| **B3** | **Default ON for CDP-C wherever CRM is on.** Concretely: the watched-segment daemon and purpose-aware actions stop needing a separate `cdp` switch when `crm` is on (or CDP-C moves under its own toggle; see OQ-1). CRM itself stays opt-in per ADR 0892 unless the user decides otherwise. | Default ON, and for whom (new workspaces only, or all CRM workspaces). | B2 usage, SLO over 14 days, feature requests classified incremental vs foundational. |
| **B4** | FEATURES.md moves CDP-C from the programme table to Current features; ADR 0265 records "graduated". | Confirm graduation. | B3 stable for 14 days. |

A step never flips by itself. Each needs the user's yes in the deploying session,
and any env or production toggle change follows the standing rules (env changes
only by the user or with their explicit yes).

## Erasure, export, BYOK and egress

- **New stored data:** `Segment.permittedPurposes` (an enum list, no PII) on the
  existing `crm:segment` row; audit entries in the existing audit log, which carry
  actor and segment ids only and follow that log's existing erasure classification.
  No new collection. `excludedForConsent` is a computed count, never stored.
- **Export:** the subject export already covers `crm:segment.createdBy` and
  `cdp:segment-snapshot.memberIds`; G0-5 witnesses both.
- **BYOK:** the segment-author runs on the conversation's credential as today; no
  new provider call.
- **Egress:** acting uses that leave the host (destination sync) keep their own
  egress owner (`destination-sync`, ADR 0266); G0-1 only narrows who is sent.

## Alternatives weighed

1. **Flip `cdp` default ON now and treat Gate 0 as documentation.** Rejected: Gate 0
   is a hard block in ADR 0262, and three of its items fail on measured code
   (consent on membership, server-enforced confirm, audit).
2. **Graduate CDP-C under `crm` with no further switch.** Possible at B3, but it
   would make every CRM workspace a CDP workspace with no way to keep CRM and opt out
   of acting segments. OQ-1.
3. **Enforce the human confirm in the node only.** Rejected: the chat tool path is the
   one the copilot uses, and ADR 0834 already gives a held-call card with no new UI.

## Open questions

1. **OQ-1. Which switch owns CDP-C?** Today it rides `crm` (off by default) and,
   for watched segments only, `cdp` (off by default). Options: (a) keep it under
   `crm`, with `cdp` only for acting uses; (b) a dedicated `cdp-segments` toggle in
   the `customer-data-platform` bundle; (c) move everything under `cdp`. This decides
   what "default ON" means at B3. A user decision.
2. **OQ-2. Insights for staff without consent filtering.** G0-1 lets workspace staff
   see counts that include unconsented contacts, labelled. Is that acceptable, or
   should insights also filter by a chosen purpose?
3. **OQ-3. Which purposes count as "acting".** Export, sync and journey entry are
   listed. Are watched-segment entry *notifications* to staff an acting use?
4. **OQ-4. The paid bundle.** `customer-data-platform` (`distributions/bundles.json:88-95`)
   holds `cdp`, `campaign-journeys` and `destination-sync`. Does a graduated CDP-C
   stay in a paid bundle (ADR 0419 `priced ⟹ gated`), or become part of CRM?

## Phased plan (implementation)

| Phase | Items | Notes |
|---|---|---|
| **P1** | G0-3 (held confirm), G0-4 (audit), G0-7 docs | Small and independent; land first. |
| **P2** | G0-1 (purpose on segments and acting paths), G0-2 (identity) | Touches consent; run `ci:pg-live` if the segment row's storage changes. |
| **P3** | G0-6 e2e, G0-5 demo witness (with the user's go-ahead) | Closes Stage A. |
| **P4…** | Stage B steps, one user decision each | — |

## RFC gate

**No RFC.** Every item is host extension: host stores, host routes under
`/host/openwop-app/crm/*` and `/cdp/*`, host agent tools and the host audit log.
Cross-host purpose propagation stays RFC-gated as ADR 0262 Phase 4 already records;
this plan does not need it.
