# ADR 0008 — CRM (full port)

**Status:** implemented (Phases 1–4 shipped — `src/features/crm/crmEntitiesService.ts` incl. custom fields + CSV import, `test/crm-feature.test.ts`)
**Date:** 2026-06-09
**Depends on:** ADR 0004 (Organizations), ADR 0006 (RBAC scopes)
**Extends:** the existing `crm` feature (contacts + triage + A/B variants) — does
NOT replace it.
**Surface:** `/v1/host/openwop-app/crm/*` (host-extension, NON-NORMATIVE — no RFC).

---

## Context (boundaries audit first)

The `crm` feature already ships (ADR 0001 §4): tenant-scoped **contacts**, a
contact **triage** run, and a 50/50 `basic`/`enriched` node-variant A/B with a
replay-safe `run.metadata.featureVariant` stamp. `test/crm-feature.test.ts` pins
all of it — the Contact model, the `crm:contact` store key, the route paths, the
variant keys/bindings, the `feature.crm.nodes@1.0.0` pack, and the stamp shape.
**That contract is immutable here.** The full port GROWS the surface around it.

The roadmap wants CRM "now sitting on formal Orgs + RBAC instead of bare tenant
scoping," entities beyond contacts (Companies, Deals, Tasks, Activities),
pipelines, custom fields, and CSV/JSON import — explicitly DEFERRING lead
scoring, sequences, e-commerce-coupled entities, and the email event-bridge, and
explicitly NOT inheriting MyndHyve's "CRM hard-depends on E-Commerce types."

The load-bearing tension: **existing contacts are tenant-scoped with no org/RBAC,
and retrofitting org-RBAC onto them would break the pinned contract.** Resolving
it cleanly is the whole design.

## Decision

**Two coherent layers, not one migrated blob:**

1. **Contacts stay the tenant-wide rolodex (preserved, untouched).** Their model,
   routes, triage, and variant stamp are unchanged — the existing contract holds.
   Contacts are a tenant-wide address book, exactly as today.

2. **Companies / Deals / Tasks / Activities are NEW org-scoped, RBAC-native
   business objects** under `/v1/host/openwop-app/crm/orgs/:orgId/*`, gated by the
   **media-style `authorize()`** (`getOrg` + `resolveEffectiveAccess(tenant,
   { subject, orgId })`): **read → `workspace:read`, write → `workspace:write`**;
   a non-member fails closed (403); an org outside the caller's tenant 404s.

This is the roadmap's "formal Orgs + RBAC" — delivered on the NEW surface where
it's clean, without breaking the legacy tenant surface. The two compose by id
within a tenant: a Deal may reference a tenant `contactId` (the rolodex) and an
org `companyId` (this org's book of business). The toggle stays `crm`,
`bucketUnit: 'tenant'` (a shared B2B surface, per the roadmap), so the existing
variant A/B keeps working unchanged.

### The entities (all org-scoped, tenant+org IDOR-guarded)

```
Company  { companyId, tenantId, orgId, name, domain?, industry?, tags[],
           customFields, createdBy, createdAt, updatedAt }
Deal     { dealId, tenantId, orgId, title, pipelineId, stageId, amount?,
           currency?, companyId?, contactId?, customFields, createdBy, ... }
Task     { taskId, tenantId, orgId, title, status('open'|'doing'|'done'),
           dueDate?, assignee?, dealId?, contactId?, companyId?, ... }
Activity { activityId, tenantId, orgId, kind('note'|'call'|'email'|'meeting'),
           body, dealId?, contactId?, companyId?, createdBy, createdAt }   // append-only log
Pipeline { pipelineId, tenantId, orgId, name, stages: { stageId, name,
           probability }[] }   // custom stages + probability (org-scoped)
```

`customFields` is a `Record<string, string|number|boolean>` validated against
per-(org, entity) **field definitions** (Phase 3) — the port's "custom fields per
entity" without a schema migration. A profile/RFC-0087-style invariant holds:
no CRM field confers authority.

### Phase 1 — Companies + Deals + Pipelines (org-scoped, RBAC)

`crmEntitiesService` + org-scoped `DurableCollection`s (`crm:company`,
`crm:deal`, `crm:pipeline`). Routes under `/crm/orgs/:orgId`: companies + deals
CRUD (RBAC-gated), and pipeline CRUD with custom stages + probability. A deal
sits on a `(pipelineId, stageId)`; a default pipeline is seeded lazily per org.
Deleting a pipeline is refused while deals reference it (fail-closed). Route
harness tests.

### Phase 2 — Tasks + Activities

`crm:task` + `crm:activity` stores, org-scoped + RBAC-gated, each optionally
linked to a deal/contact/company in the same org/tenant. Tasks have a status +
due date; Activities are an **append-only** timeline (no edit/delete of history,
only create + list). Tests.

### Phase 3 — Custom fields + CSV/JSON import

Per-(org, entityType) **field definitions** (`crm:fielddef`: key, label, type
`string|number|boolean`, required?). Entity writes validate `customFields`
against the active defs (unknown keys rejected; required enforced; types
coerced/validated). **Import**: `POST /crm/orgs/:orgId/import` accepts JSON
`rows` + a `mapping` (column→field) + a `dedupeBy` key for companies / deals /
contacts-into-this-org; returns `{ created, skipped, errors[] }`. (CSV is parsed
client-side into `rows`; raw-CSV server parsing is a thin future add.) Tests.

### Phase 4 — Frontend

Extend `CrmPage` into a tabbed surface (gated on `useFeatureAccess('crm')`):
**Contacts** (the existing tenant rolodex, unchanged) + an **org picker** driving
**Companies**, a **Deals pipeline** (board by stage), and **Tasks**. New client
methods for the org-scoped surface. The canonical `npm run build` gate must pass.

## Architectural constraints honored

- **Preserve the pinned contract:** contacts/triage/variant/pack are untouched;
  `crm-feature.test.ts` keeps passing. The port is purely additive.
- **RBAC-native new surface (ADR 0006):** every org-scoped route gates on the
  caller's `workspace:read`/`workspace:write` in the path org; fail-closed.
- **Single source of truth / boundaries:** orgs/roles stay in `accessControl`;
  CRM owns only its business objects. No parallel org/permission model. Reuses
  the shared `featureRoute` + `authorize` patterns from media.
- **Tenant + org isolation (CTI-1):** every entity read/write verifies tenantId
  AND orgId; cross-tenant/cross-org access reads as `not_found`/`forbidden`.
- **No e-commerce coupling:** CRM entities are self-contained (the explicit
  roadmap cut) — a Deal has an `amount`/`currency` scalar, not a commerce typeref.
- **No wire surface → no RFC:** entirely under `/v1/host/openwop-app/*`.

## Alternatives considered

1. **Migrate contacts to org-scoped + retrofit RBAC.** Rejected — breaks the
   pinned contract (the model, routes, and tests) and needs a data migration for
   existing tenant contacts. The two-layer split delivers "formal Orgs + RBAC" on
   the new surface without the breakage; promoting contacts into orgs is a future
   migration ADR if a consumer needs it.
2. **One generic `entity` store with a `type` discriminator.** Rejected — deals
   (pipeline/stage/amount) and activities (append-only) have genuinely different
   shapes + invariants; per-entity services keep each honest. The shared part
   (the `authorize` gate, tenant/org guard) is already factored.
3. **Inherit the MyndHyve CRM⇄E-Commerce coupling.** Rejected per the roadmap —
   the surprising hard-dep is cut; CRM ships standalone.
4. **A new `crm-pro` toggle for the org surface.** Rejected — it's the same
   product feature; one `crm` toggle gates the whole surface (the new routes are
   simply RBAC-gated on top).

## Open questions

- [ ] **Promoting contacts into orgs.** If the rolodex should become org-scoped,
  that's a migration ADR (data + the pinned contract). Deferred.
- [ ] **Pipeline-stage rename/reorder semantics** vs in-flight deals — start with
  add/rename stages; reordering + stage deletion-with-reassignment if a consumer
  needs it.
- [ ] **Import scale / async.** Synchronous row import is fine at the sample
  tier; a large import would want a background run + progress (defer).
- [ ] **Custom-field type expansion** (date, enum, reference) — start with
  string/number/boolean; widen when a consumer pulls.

## Amendment — 2026-07-03 (CRM gap-remediation Phase B, gap-analysis §5 B3a/B5)

Additive entity-contract extensions; no route, RBAC, or toggle change. Recorded
here (not a new ADR) because they extend this ADR's entity contracts in place:

- **`Deal.owner?` / `Deal.closeDate?` / `Deal.status?: 'open'|'won'|'lost'`.**
  `owner` is an opaque subject reference (RFC 0048) — deliberately NOT added to
  `declarePiiFields`. `closeDate` is strict `YYYY-MM-DD` (400 otherwise).
  `status` is stored-explicit and derived at **write** time when a stage move
  doesn't set it (English `\bwon\b`/`\blost\b` stage-name heuristic — explicit
  always wins; the heuristic is best-effort for user-authored stage names, and
  the read path projects `?? 'open'` for pre-amendment rows). Derivation lives
  in ONE place (`crmEntitiesService`), so agents and humans get identical
  semantics when the write verbs land (gap-analysis C2).
- **`Contact.owner?`** — same opaque-subject semantics.
- **`Contact.lastTriage? { variant, runId, at }`** — a denormalized stamp the
  triage route writes at dispatch so lists can sort/link provenance;
  `run.metadata` remains the SSoT (this changes nothing about replay/fork).
  Score/priority deliberately NOT stamped yet: the default triage run executes a
  placeholder workflow, so a score does not exist server-side — it arrives with
  the real triage chain + governed write verbs (gap-analysis C2), keeping the
  pack the single owner of scoring rules.

### Addition: a stage says what it means (Campaign Studio CRM-05, part) — 2026-12-19

**Corrects the amendment's "derived from the stage name" rule.** A deal's status
was derived at write time from the English words "won" and "lost" in its stage's
name. A stage named "Gagné" never closed a deal, and "Won back later" closed one
by mistake.

- `PipelineStage.outcome?: 'open' | 'won' | 'lost'` (`entities/pipelines.ts`).
  A set outcome decides. Only a stage with none is read from its name, as before
  (`stageOutcomeOf`, the one copy of that reading).
- Deal create and stage move take the stage's outcome. An explicit `status` on
  the deal still wins.
- A pipeline patch that does not mention a kept stage's outcome leaves it set.
- Pipeline reads and write responses carry the outcome in force on every stage,
  and the editor sends it back, so a pipeline saved from the screen no longer
  depends on stage names at all.

**Decision: setting a stage's outcome does not re-status deals already on it.**
Re-statusing would emit `deal.won` / `deal.lost` in bulk (ADR 0627), which
journeys and reports act on. The outcome applies to deals moved onto the stage
from then on, and the screen says so. A bulk re-status, if wanted, is a separate,
confirmed action.

No migration: the field is absent on existing rows and they behave as before.

Not built: contact lifecycle stages beyond the four fixed ones, their history,
and a contact stage-conversion report.

