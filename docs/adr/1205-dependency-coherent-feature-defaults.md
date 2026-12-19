# ADR 1205 — Dependency-coherent feature defaults

Status: Accepted (user decisions 2026-12-01, see § Decisions; no phase implemented yet)

**Date:** 2026-12-01
**Depends on:** ADR 0001 (feature packages + toggles), ADR 0194 (dependency graph + disable-lock), ADR 0419 / ADR 0819 (plan paywall, `resolveOne`), ADR 0366 (distributions), ADR 0892 (CRM opt-in bundle), ADR 1031 (adopter feature seam), ADR 0439 (cycle guard)
**Surface:** host-internal toggle registry + the superadmin `/host/openwop-app/feature-toggles/admin/*` routes. Non-normative. No wire change, no RFC (see §RFC gate).
**Review method:** `/architect` Track A, options-evaluation mode. Track B does not apply: nothing here reaches the OpenWOP wire.

## Context

### The incident (CasaVoga, downstream)

CasaVoga is a white-label adopter repo (ADR 1031). Its features default ON
(`casavogaFeatureDefault()`, casavoga `backend/typescript/src/adopter/featureDefault.ts`)
and declare `dependsOn` edges to upstream features that upstream ships OFF:

| CasaVoga feature (default on) | `dependsOn` | Upstream default |
|---|---|---|
| `casavoga-intake` | `forms`, `crm` | `forms` off, `crm` off |
| `casavoga-style` | `commerce` | `commerce` off |

Two failures followed on a fresh boot:

1. Intake was on and forms was off, so the forms routes answered 404, even though intake needs them.
2. The ADR 0194 disable-lock refused every write to the `forms` row that kept its
   global status. That included a per-tenant `on` override, which is the write that
   would have made the pair coherent for that tenant. It came back
   `409 "required by enabled feature(s): casavoga-intake"` with blocker `tenantId: null`.

casavoga PR #995 (merged) works around this in the adopter.
`casavogaDependencyDefault(def)` re-registers the upstream toggle with the CasaVoga
default status through `extraToggleDefaults`. That works because adopter features
compose last and `registerToggleDefault` is last-wins. It copies an earlier
casavoga precedent, `casavoga-dashboards` re-registering `kanban-due-reminders`.
A new adopter test asserts that "no feature that ships on requires a feature that ships off".

That workaround is kept. This ADR adds a core mechanism so that **no distribution
has to re-register an upstream toggle to make its defaults coherent**, and so that
upstream's own CI catches the incoherence before an adopter ships it.

### Audit: how the pieces interact today (measured on `9b812d5958`)

**A1. Defaults are a last-wins map, with no composition step.**
`registerToggleDefault` overwrites by id (`host/featureToggles/registry.ts:32-37`).
`registerBackendFeatures` registers each feature's `toggleDefault`, then its
`extraToggleDefaults`, then its `dependsOn` and `recommends`, one feature at a
time (`features/index.ts:372-385`). Nothing runs after the loop to check or
derive anything from the finished set. Adopter features are appended after the
first-party ones (`features/composeFeatures.ts:58`). That ordering is the only
reason casavoga's re-registration wins.

**A2. Three registration loops, and only one is complete.** `src/scripts/heartbeatPreflight.ts:87-89`
and `src/scripts/seedTenant.ts:75-77` each repeat `if (feature.toggleDefault) registerToggleDefault(...)`.
Neither registers `extraToggleDefaults` or `dependsOn`. **So casavoga's workaround
is invisible to both CLIs:** under `seed-tenant` and `heartbeat-preflight`, `forms`,
`crm` and `commerce` still resolve off in casavoga. Any core fix has to live in
one composition function that all three call.

**A3. Measured upstream graph.** A static scan of `src/features/*/feature.ts` found
130 features: 42 with no `toggleDefault` (always-on), 73 default off, 16 default
on or beta, and 0 default `beta` literals. It found **16 `dependsOn` edges and 0
incoherent ones**. No upstream default-on feature requires a default-off one. The
only default-on dependent is `builder-pair → workflow-author`, and `workflow-author`
is always-on. The 47 `recommends` edges include `analytics (on) ~> consent (off)`
and `slides (on) ~> comments (off)`. Those are advisory and stay out of scope.
So **this incoherence exists only in adopters today**. Nothing upstream prevents it either.
- Doc drift found on the way: `FEATURES.md` § "Feature dependencies" says "Declared today: `email` → `crm` … `csm`/`commerce` → `crm`". There are 16 edges.
  ADR 0194 §"Real deps declared" still says CRM is on by default (ADR 0191). ADR 0892 turned CRM off
  (`features/crm/feature.ts:140-145`). `BackendFeature.recommends` (`features/types.ts:174-180`) still
  says "Reserved for a later phase", but ADR 0194 Phase 5 implemented it.

**A4. Nothing enforces `dependsOn` at enable time or at resolve time.** The graph is only a
**disable**-lock. `PUT …/admin/configs/:id` runs `computeDisableBlockers(config)`
(`routes/featureToggles.ts:246`), which looks only at the dependents of the row
being written. Turning a *dependent* on while its dependency is off is never checked.
`resolveConfig`/`resolveToggle`/`resolveOne` (`service.ts:739-844`) never read
the graph. The one place that closes over `dependsOn` is workspace bundle activation
(`host/featureBundleActivation.ts:83-92`), which writes per-tenant `on` overrides
for the bundle plus its transitive closure (ADR 0892 Phase B).

**A5. The disable-lock checks state, not transitions.** `computeDisableBlockers`
(`service.ts:626-646`) flags a global-scope blocker whenever
`dependent globally on && next.status === 'off'` (`:631-632`). It does that whether
or not this write changed the global status. With incoherent defaults, every write
to the dependency's row that leaves its global `off` in place is refused. That covers
adding a tenant `on` override, editing variants, editing a beta cohort, and the
`DELETE` revert (`routes/featureToggles.ts:283-293`). This is the casavoga 409.
The per-tenant loop (`:635-643`) is correct, and the pin it would have checked is
coherent for that tenant.

**A6. Stored overrides shadow defaults, and drift is tracked.** `getEffectiveConfig` =
stored row merged over the compiled default (`service.ts:191-209`). The stored
row's `status` always wins. `saveConfig` stamps `overriddenDefaultStatus` with the
compiled default at save time (`:351`), and the admin projection raises
`defaultDrift` when that differs from the current default (`:238`, `:296`). So any
change to a compiled default, derived or not, is already surfaced to the operator.
It is never silently applied over an admin's choice.
`enableTenantOverride`/`disableTenantOverride` write the effective config as the
base row when none is stored (`:424`, `:461`). That persists the default *status*
at that moment into a new stored row (see Q4).

**A7. The plan paywall does not depend on toggle status.** `resolveOne` = `resolveToggle` AND
(`planExempt` OR not `isSellableBundleFeature(id)` OR `checkTenantEntitlement`)
(`service.ts:831-844`). `requireFeatureEnabled` does the same at the HTTP route
(`features/featureRoute.ts:53-73`). `isSellableBundleFeature` reads only
`distributions/bundles.json` (`host/featureBundles.ts:88-94`). The billing free
allowlist derives non-sellable ids from `listToggleDefaults()` **ids only**, never
status (`features/billing/billingService.ts:903`). I grepped every
`getToggleDefault`/`listToggleDefaults`/`.toggleDefault` reader outside the
registry: none derives an entitlement from a default status. So **priced ⟹ gated
holds whatever the default status is**. Raising a default to `on` makes a sellable
feature *toggle*-on. It still resolves `enabled:false, blockedBy:'plan'` for an
unentitled tenant once a plan is narrowed. Of the casavoga edges, `crm` and
`commerce` are sellable bundles. `forms` is standalone.

**A8. A second class of incoherence lives in the plan layer.** A non-sellable dependent
(e.g. an adopter feature) can hard-depend on a sellable feature (`crm`, `commerce`).
Under a narrowed plan, that dependent is on and its dependency is plan-locked. This
is the same orphan, one layer up, and no defaults mechanism can fix it without
bypassing the paywall, which is forbidden. It is reported here (Q3) and not solved.

**A9. Distributions control exclusion, not defaults.** `distributions/*.json` hold
`exclude` (or `bundles`/`features` include-mode). `gen-distribution` generates
registry modules at build time and enforces the `dependsOn` closure: an included
feature's dependency cannot be excluded (`scripts/gen-distribution.mjs:345-361`,
adopter edges included `:41-57`). The backend runtime never reads the manifest.
ADR 0892 already recorded that "no install-time or white-label default layer exists"
(0892 §Context). casavoga ships `distributions/casavoga.json` (exclude list only).

**A10. Replay/fork: toggle *status* is never stamped on a run.** Only the variant and
bindings go into `run.metadata.featureVariant`. Only `crm` triage does that today
(`features/crm/routes.ts:552-575`). `planExempt` is stamped per ADR 1108. Replay and
`:fork` read the stamp verbatim. Pack presence is decoupled from toggle state
(ARCHITECTURE.md:63). A default change affects only which **new** runs are
admitted. It never changes how a historical run replays.

**A11. Some toggles are restriction toggles.** Their OFF state *loosens* behaviour.
`consent` is the documented case (`features/consent/routes.ts:55-70`: flipping the
default on would move `isAllowed` from permissive to fail-closed). Territory visibility
is another. `test/feature-toggle-access-ratchet.test.ts` lists them as `resolveToggle`
opt-outs. Any mechanism that raises a default implicitly can flip a
security posture. No `dependsOn` edge targets one today; `consent` appears only in
`recommends`.

## Forces

1. **Single source of truth.** "intake needs forms" is already declared once, as `dependsOn`.
   "forms is on in CasaVoga" is a consequence of that fact plus "intake ships on".
   It is not an independent fact. A good design should not make anyone write it twice.
2. **Priced ⟹ gated.** No default mechanism may grant an entitlement.
3. **Stored overrides win.** An operator's stored row is never silently changed.
4. **Per-tenant vs global.** A per-tenant pin that makes a pair coherent for one workspace must never be refused.
5. **Product decisions stay deliberate.** ADR 0892 decided "CRM is opt-in". A new
   upstream `dependsOn` edge on a default-on feature must not reverse that silently
   for every install.
6. **Adopter upgrade cost.** Distributions should need no code to get coherent defaults. Deleting a workaround should be a pure deletion.
7. **Fail loudly in CI, not in prod boots** (the ADR 0439 cycle-guard precedent: log at boot, red in CI).

## Options

### (a) Dependency-implied effective defaults

At registry composition, after every feature has registered, walk the graph. For
each toggle whose default is `on` (not killed, not beta), raise every transitive
dependency whose default is `off` to `on`, and record `impliedBy: [dependentIds]`.
Stored rows, kills, variants and cohorts are untouched.

- **SSoT:** best. No new declaration; it derives from `dependsOn`.
- **Paywall:** safe at the mechanism level (A7). The implication changes toggle status only, and `resolveOne` still ANDs the plan.
- **Stored precedence:** unchanged (A6). An existing stored `off` row stays off, and the admin console flags it through `defaultDrift`.
- **Per-tenant/global:** removes the global orphan at the default level, so A5's spurious 409 disappears **for unstored rows**. A stored global `off` on the dependency still hits A5.
- **Replay/fork:** no effect (A10).
- **Upgrade cost:** zero for adopters. casavoga deletes code.
- **Risks:** action at a distance (force 5). One new first-party edge can turn a product
  surface on for every install. It can also raise a restriction toggle (A11) and flip
  a posture. A closed-beta dependent has no faithful translation.
- **Test surface:** one pure function plus a registry test.

### (b) Coherence validator + declarative distribution default override

(b1) A validator over the composed registry: no default-enabled toggle may
transitively depend on a default-off one. It logs at boot and fails in CI. (b2) A
declarative default layer, with no re-registration. Either a manifest field
(`distributions/<name>.json` `"defaults": {"forms":"on"}`, compiled by
`gen-distribution` into a generated module), or an adopter-seam file
(`src/adopter/toggleDefaults.ts`, discovered like `adopterFeatures.generated.ts`).

- **SSoT:** weaker. The adopter restates a fact the graph already implies, and when
  a new edge lands the validator catches the drift but does not prevent it.
- **Paywall:** safe (same reason as A7). The declared layer must still be status-only.
- **Stored precedence:** unchanged.
- **Per-tenant/global:** fixes defaults. A stored incoherent row still hits A5.
- **Upgrade cost:** low (a data file) but not zero. Every new upstream edge onto an
  adopter's dependency set is a red CI run until the adopter adds a line.
  The manifest variant also needs a new runtime path, because the backend does not read manifests today (A9).
- **Risks:** low. Every default change is an explicit, reviewable line. It also gives ADR 0892 its missing "white-label default layer", which is useful independently.
- **Test surface:** the validator, the layer, and a generator check.

### (c) Transition-based disable-lock

Refuse a toggle write only when it **adds** an orphaning scope:
`blockers(next) \ blockers(current)` is non-empty. Report a pre-existing orphan
(projection field, response warning) without blocking.

- **SSoT / paywall / replay:** neutral.
- **Per-tenant/global:** correct. The casavoga pin is allowed, because it removes the tenant's orphan and adds none. Editing variants on an already-orphaned row is allowed.
- **Stored precedence:** neutral. It is what lets an operator *repair* stored incoherence piecemeal.
- **Risk:** on its own it leaves the 404s (A4) in place. It removes the symptom that made the incoherence visible.
- **Test surface:** small. Before/after blocker-set tests on PUT and DELETE.

### (d) Hybrids considered

- **(d1) = (b1) + (c):** fail loudly and unblock pins, but no automatic coherence. Adopters still declare.
- **(d2) = (a) + (b1) + (c), guarded:** derived defaults, plus a validator for what derivation refuses, plus the transition lock. Product drift is held by a ratchet that pins first-party implications.
- **(e) Resolve-time cascade** (`enabled = toggle ∧ all deps enabled`, `blockedBy:'dependency'`): the inverse of (a). It pulls dependents *down*, so intake would default off. That contradicts the adopter's stated default. Rejected as the default semantics. It is still a reasonable future runtime guard for A4 (Q5).

### Scoring

| | (a) implied | (b) validator + declared | (c) transition lock | (d1) | **(d2) recommended** |
|---|---|---|---|---|---|
| Single source of truth | ✅ derived | ⚠️ restated | — | ⚠️ | ✅ |
| Priced ⟹ gated | ✅ status-only | ✅ status-only | — | ✅ | ✅ + test |
| Stored-override precedence | ✅ | ✅ | ✅ enables repair | ✅ | ✅ |
| Per-tenant pin never refused | ⚠️ unstored only | ⚠️ unstored only | ✅ | ✅ | ✅ |
| Product drift (force 5) | ❌ silent | ✅ explicit | — | ✅ | ✅ ratchet-pinned |
| Restriction toggles (A11) | ❌ can flip | ✅ explicit | — | ✅ | ✅ refused → validator |
| Replay/fork | ✅ no stamp | ✅ | ✅ | ✅ | ✅ |
| White-label upgrade cost | ✅ zero | ⚠️ line per edge | ✅ zero | ⚠️ | ✅ zero |
| Test surface | small | medium | small | medium | medium |
| Fixes CLI gap (A2) | only if one composer | only if one composer | n/a | idem | ✅ D1 mandates it |

**Dominant force:** single source of truth (force 1) for adopters, held in check by
force 5 for upstream. Only (d2) serves both: derivation for adopters, plus a ratchet
that makes any *first-party* implication a reviewed diff.

## Decision

Adopt **(d2)**, amended by § Decisions (user, 2026-12-01). D1–D6 below are the
proposal as first written. Where a decision changes one, an inline
**Decided** note says so, and D7–D12 add what the decisions introduced.

**D1 — One composition function.** Add `composeFeatureRegistry(features)` in
`features/` (it owns the loop now at `features/index.ts:372-385`: toggle
defaults, extras, deps, recommends, packs). `registerBackendFeatures`,
`heartbeatPreflight.ts` and `seedTenant.ts` all call it. Closes A2.

**D2 — Dependency-implied defaults (registry pass, after composition).** Add a pure
`impliedToggleDefaults(defaults, graph)` that returns `{id, from:'off', to:'on', impliedBy[]}[]`.
It is applied through `registerToggleDefault` with the status replaced and
`impliedBy` recorded beside the default (registry metadata, never persisted).
- Only a dependent whose *compiled* default is `on` implies. `beta` and closed beta do not (Q2).
  > **Decided (Q2):** confirmed. A beta dependent implies nothing. If its
  > dependency is off, D3 fails CI and the author sets the dependency's default
  > explicitly.
- Only `off → on`. Variants, salt, bucketUnit, cohort and label come from the dependency's own declaration.
- Transitive: `a(on) → b(off) → c(off)` raises both b and c.
- **Refused targets.** A dependency on the restriction-toggle list (a declared
  `ToggleConfig.implicable: false`, or the access-ratchet's restriction set; Q1) is
  never raised. The pair is left incoherent for D3 to fail.
  > **Decided (Q1):** the declared field, not the derived list. See D7.
- Graduated (no toggle) dependencies are already always-on, so they are skipped.
- Excluded features (gen-distribution) are not registered, so they imply nothing.
  The build-time closure check already guarantees their dependencies are present.
- Runs before any request is served, so `getEffectiveConfig`, `resolveOne`,
  `toggleCandidateTenants`, the drift projection, the `DELETE` revert check
  (`routes/featureToggles.ts:283`) and the FE assignments map all see one default.
  Readers of a module's `feature.toggleDefault` property bypass the registry
  (`host/appMigrations.ts:734,770,840`, `host/seedCoverage.ts:132`). Those are
  one-shot migrations and a coverage census, and they correctly keep the declared
  value. D5's test lists them.

**D3 — Coherence validator.** After D2, assert that no default-enabled toggle
transitively depends on a default-off one. In practice only refused targets and
beta dependents can remain. At boot it logs `feature_default_incoherent` (error, no
throw, the ADR 0439 rule). In CI, `test/feature-default-coherence.test.ts` iterates
the **composed** `BACKEND_FEATURES` (adopter features included) and fails.
The same projection reports **stored** incoherence: a stored row off in a scope where
a dependent is on. It adds `orphanedDependents: DisableBlocker[]` to
`buildFeatureConsole` (`service.ts:700`), read-only, so the admin panel can show
"forms is off but casavoga-intake needs it".

**D4 — Transition-based disable-lock.** `computeDisableBlockers` keeps its
signature. The PUT and DELETE routes refuse only
`blockers(next) − blockers(current)`, keyed by `(dependentId, tenantId)`, where
`current` = the effective config before the write. The 409 shape
(`details.dependents`, `details.blockers`) is unchanged. A write that leaves
pre-existing blockers gets a 200 with `warnings.preExistingOrphans`.
`tenantDisableBlockers` (bundle disable) already filters to one tenant's scope and keeps
its current check, because a tenant `off` override always adds the scope it is
about.

**D5 — Ratchets and tests** (all backend vitest; none read `docs/steward/`):
1. `feature-default-coherence.test.ts`: D3 over the composed registry. **This is the
   test that would have caught casavoga upstream.** Adopter repos carry upstream's
   tests, so in casavoga it would have gone red with `casavoga-intake → forms` until D2
   (or a refused-target fix) made the pair coherent. Sabotage witness: remove D2's
   application and add a fixture feature `{default on, dependsOn:['forms']}`. It must go red.
2. `feature-default-implications.test.ts`: pins the set of implications whose
   **dependent is first-party** to the measured value, `[]` today. A new upstream edge
   that would raise a first-party default fails here until the reviewer either
   accepts it (updating the pin) or changes the default deliberately. Adopter-caused
   implications are excluded from the pin, so adopters never edit an upstream test.
3. Paywall: a sellable feature raised by implication still resolves
   `enabled:false, blockedBy:'plan'` through `resolveOne` *and* gets a 403 from
   `requireFeatureEnabled` for an unentitled tenant under a narrowed plan. Also
   `isSellableBundleFeature` and the billing free allowlist are unchanged by D2.
4. Restriction refusal: a fixture default-on feature that depends on a non-implicable
   toggle is not raised, and D3 is red.
5. Stored precedence: a stored `off` row on an implied dependency stays off,
   `defaultDrift` is true, and `orphanedDependents` names the dependent.
6. Route-level (createApp + listen): the casavoga shape as a fixture. Pin the
   dependency `on` for one tenant while the global row is stored `off` and the dependent is on → **200**.
   Turning the dependency globally `off` from `on` → **409** (still blocked).
   Editing variants on an already-orphaned row → 200 with the warning.
7. One-composer: `heartbeatPreflight`/`seedTenant` see the same effective
   defaults as the server boot (a test that asserts the CLIs import the composer
   rather than looping, because the bug is a duplicated loop).

**D6 — Docs.** Correct the drift found in A3 (FEATURES.md edge list, ADR 0194
correction note, the `recommends` JSDoc). Add a FEATURES.md paragraph: "a feature
that a default-on feature hard-depends on is on by default (`impliedBy`)".

**D7 — `ToggleConfig.implicable` (Q1).** Add an optional `implicable?: false` to
`ToggleConfig` (`host/featureToggles/types.ts:49`). It is declared on the
restriction toggles, `consent` and `territories` (territory visibility rides that
toggle, `features/territories/visibility.ts`). D2 never raises one, D8 never
auto-enables one, and D10 refuses one. A ratchet test
(`feature-toggle-implicable-ratchet.test.ts`) asserts that every toggle in the
restriction set of `test/feature-toggle-access-ratchet.test.ts` (the `resolveToggle`
opt-outs whose OFF loosens a restriction) declares `implicable: false`. So a new
restriction toggle fails CI until it declares the field. The access-ratchet list
stays the evidence, and the field is what the code reads.

**D8 — Enable-side auto-closure (Q5).** The admin `PUT …/admin/configs/:id`, when a
write turns a dependent on in a scope (global status, or a tenant override), computes
the dependent's transitive `dependsOn` closure. It finds every dependency that is
off **in that same scope** and enables it in the same request, dependencies first.
This is the order `host/featureBundleActivation.ts` already uses, so a mid-way
failure leaves dependencies on and the dependent off, which is coherent. The rules:
- Global scope: each missing dependency's global status goes `on`. Tenant scope: a
  per-tenant `on` override is written through `enableTenantOverride` (CAS).
- **Refused, nothing written:** any missing dependency is `implicable: false`
  (`409 conflict`, `reason: 'dependency_not_implicable'`); any missing dependency is
  killed (`409 feature_killed`, as bundle activation does); and, in a tenant scope,
  the tenant is not entitled to a sellable missing dependency (`402
  bundle_not_entitled` with `details.missing` and `details.bundles`, reusing the
  bundle activation helper). At global scope no entitlement is checked, because a
  toggle being on never grants one (A7), and D11's warning covers it.
  > **Decided (2026-12-01, follow-up):** confirmed. A global enable auto-enables
  > every missing dependency without a plan check. The response then carries
  > `warnings.needsBundles: [{dependencyId, bundleId}]`, one per sellable dependency
  > it turned on, the same "needs bundle X" fact D11 projects into the console.
  > Only a per-workspace enable refuses with `402 bundle_not_entitled`.
- The response lists `autoEnabled: [{id, tenantId|null}]`. Each auto-enabled id writes
  its own audit row (`feature-toggle.saved` or `feature-toggle.tenant-enabled`) with
  `reason: 'dependency-of:<dependentId>'`, naming the acting person.

**D9 — Stored status follows the default (Q4).** A stored row carries `status` only
when it differs from the compiled default at write time. Otherwise `status` is
absent, and the row follows the default as it moves (implied by D2, or declared by
D10).
- Type: the stored shape gets an optional status (a `StoredToggleRow` type).
  `mergeStoredOverDefault` (`service.ts:191`) reads `stored.status ?? def.status`.
  Effective configs keep a required status, so resolution code does not change.
  `toggleSubjectRows` (`service.ts:573`), which reads a stored row's status, reads
  the effective one instead.
- Forward writes: `enableTenantOverride` and `disableTenantOverride` (`:424`,
  `:461`) stop copying the effective config as the base row, and write only
  `tenantOverrides` (plus `bucketUnit`/`salt`, as `saveConfig` already does). They no
  longer persist label or description either (the `saveConfig` rule at `:332-337`).
  `saveConfig` omits `status` when it equals the compiled default. So an admin
  "on" that matches the default follows the default from then on. A kill and the
  revision CAS are unchanged.
  > **Decided (2026-12-01, follow-up):** an admin can pin explicitly. The stored
  > row gets an optional `pinned?: true`. When the admin chooses "Keep this
  > setting even if the default changes" (a checkbox in the toggle editor,
  > `FeatureTogglePanel.tsx`, strings in all 4 locales), `saveConfig` stores
  > `status` with `pinned: true` even when it equals the default. An ordinary save
  > that equals the default stores no status. A pinned row keeps its status through
  > any later default change (D2 implication, a D10 declaration, or an upstream
  > edit), and `defaultDrift` still flags it. Unchecking the box on a save drops
  > `pinned`, and the status too when it equals the default. `pinned` is an admin
  > choice: it is persisted, merged by `mergeStoredOverDefault`, covered by
  > `revisionOf` (so the CAS covers it), and recorded in the `feature-toggle.saved`
  > audit row. Tenant-override writes never set it.
- Migration: a new app migration (its number comes from the migrations table when
  implemented; it is never assumed here) rewrites existing rows whose stored status
  equalled the default at write time:
  - a row with `overriddenDefaultStatus` (written by `saveConfig`) where `status ===
    overriddenDefaultStatus` has its status dropped;
  - a row with no `overriddenDefaultStatus` (written by the tenant-override paths,
    which copied the default then) where `status` equals the **current** compiled
    default has its status dropped. If they differ, the default at write time cannot
    be known, so the row stays pinned and is listed in the migration log.
  - App migration 23's CRM rows (`status: on`, `overriddenDefaultStatus: off`)
    differ, so they stay pinned.
  - It treats every existing row as unpinned: it never writes `pinned`, because no
    row before this ADR recorded an explicit pin.
  - It is idempotent, it CAS-writes each row against the exact row it read, and it
    has a `--dry-run` that lists every row it would change, including the effective
    status before and after. A stamped row whose compiled default has since drifted
    (`defaultDrift`) changes effective status under this rule. Those rows are named
    in the dry-run and in D12's report, never changed silently.

**D10 — Adopter-seam `toggleDefaults` (Q6).** An adopter may ship
`src/adopter/toggleDefaults.ts` exporting `Record<toggleId, 'on' | 'off'>` (status
only: the type admits no variants, cohort, kill or entitlement). `gen-adopter-features`
discovers it beside the adopter feature list, and D1's shared registry setup applies
it in this order: compiled defaults → adopter `toggleDefaults` → D2 implications → D3
validation. Composition fails the boot, as ADR 1031 registry errors already do
(`features/composeFeatures.ts:55-57`), when an id is not a registered toggle, or the
toggle is `implicable: false`. A declared `on` for a sellable feature is allowed,
because it changes the toggle and never the plan (A7). It is reported by D11's plan
warning, and test D5.3 covers it. D2 never raises an adopter's explicit `off`. If
that leaves a default-on dependent incoherent, D3 fails CI.
**Re-registration becomes a ratchet violation:**
`adopter-toggle-reregistration-ratchet.test.ts` fails when an adopter feature's
`toggleDefault` or `extraToggleDefaults` names a toggle a first-party feature
declares. It lands in the same phase as the seam, so an adopter's sync PR moves its
re-registrations into `toggleDefaults.ts` in one change.

**D11 — Plan-layer edges are warnings (Q3).** An edge where a dependent hard-depends
on a sellable feature outside the dependent's own bundle (including a dependent that
is in no bundle) is computed by D1's setup from `dependsOn` + `bundleOfFeature`. It is
logged once at boot (`feature_dependency_plan_edge`, warn), printed by the D5.1
test without failing it, and projected into `buildFeatureConsole` as
`needsBundles: string[]`. The admin console shows "needs bundle X" on the dependent.
It **never fails CI**.

**D12 — Dry-run report for white-label syncs (Q7).** No escape hatch. Add a script
(`scripts/toggle-defaults-report.mjs --base <ref> --head <ref>`) that runs D1's
composition, with no server and no DB, at both refs. It prints each toggle whose
effective compiled default changes, with the cause (`implied by X`, `adopter
toggleDefaults`, `upstream default changed`), followed by D11's plan edges. With
`--dsn` it also runs D9's migration dry-run against that install's database. Each
white-label sync PR includes the report in its body, and `cut-app-release` adds one
release-notes line pointing at it.

Tests added by the decisions (with D5):
8. D7 ratchet above. Its sabotage witness removes `implicable: false` from `consent`, and the test must go red.
9. D8 route tests (createApp + listen): a global enable of a dependent auto-enables an
   off dependency, with `autoEnabled` and audit rows. A tenant enable writes tenant
   overrides only. An `implicable: false` dependency is a 409, a killed one is a 409, and
   an unentitled sellable one in a tenant scope is a 402. Every refusal writes nothing.
   Ordering: a forced failure on the dependent's write leaves the dependencies on.
   A global enable whose closure includes a sellable dependency returns 200 with
   `warnings.needsBundles` and writes no entitlement.
10. D9 unit and migration tests: the forward write rule for all three writers; the
    migration's three row classes (unstamped and equal → unpinned; unstamped and
    unequal → pinned and logged; stamped and equal → unpinned, including a drifted
    one shown in dry-run); idempotency; the CAS on a concurrent write. Fixtures use
    the real schema (`legacyDbAtVersion()`).
    Pin tests: a pinned save equal to the default stores `status` + `pinned: true`
    and keeps that status after the compiled default changes (and after a D2
    implication). An unpinned save equal to the default stores no status and follows
    the change. Unpinning drops both. The migration never writes `pinned`. A route
    test round-trips the flag through PUT, the admin read and the audit row, and an FE
    test covers the checkbox.
11. D10 composition tests: an unknown id, an `implicable: false` id, and an adopter
    `off` that leaves a dependent incoherent (D3 red). Plus the re-registration
    ratchet, with a sabotage fixture.
12. D11: the casavoga-shaped fixture produces `needsBundles: ['crm','commerce']`
    and the CI test stays green.
13. D12: the report on a fixture pair of registries names each change and its cause.

### Phased plan

> **Decided (2026-12-01):** the table below replaces the original four-phase plan.

| Phase | Scope | Depends on | Gate |
|---|---|---|---|
| P1 | D1 one registry composer (server + both CLIs) · D3 coherence validator (CI + boot log) · D5.1 · D11 plan-edge warning (log + test output) · D6 doc fixes | — | per-PR checks |
| P2 | D4 transition-based disable-lock · D5.6 route test · console `orphanedDependents` + `needsBundles` ("needs bundle X") · FE panel chips (4 locales) | P1 | per-PR checks; frontend build |
| P3 | D7 `implicable: false` on `consent` + `territories` and its ratchet (D5.8) · D2 implied defaults · D5.2–5.5, 5.7 · "on because required by …" provenance · D12 dry-run report script | P1 | per-PR checks; release-notes line + D12 report |
| P4 | D8 enable-side auto-closure on the admin PUT (`autoEnabled`, audit `reason`, 409/402 refusals) · D5.9 | P3 (D7) | per-PR checks |
| P5 | D9 stored status follows the default: forward write rule in `saveConfig` / `enableTenantOverride` / `disableTenantOverride` · explicit `pinned: true` (backend + audit) · FE "Keep this setting even if the default changes" checkbox in `FeatureTogglePanel` (4 locales) · app migration with `--dry-run` (all existing rows unpinned) · D5.10 incl. pin tests | P1 | per-PR checks + frontend build + migration-integrity gate; D12 `--dsn` run on each install before deploy |
| P6 | D10 adopter `toggleDefaults.ts` seam (discovery, validation, ordering) · re-registration ratchet · D5.11 | P3 | per-PR checks |
| P7 | casavoga sync: delete the workaround, move product preferences to `toggleDefaults.ts`, and attach the D12 report to the sync PR (below) | P3 + P6 in a release casavoga pins | casavoga CI |

P1 and P2 are safe on their own and land first. P1 alone would have turned casavoga's
pre-#995 state into a red CI run instead of a prod 404. Full gates, trains and
deploys follow the ADR 1166 night window.

> **CORRECTED 2026-12-02 (user decision): the night release window is retired; trains, merges and deploys run 24/7 whenever the heavy slot is free.**

### How CasaVoga deletes its workaround (P7, after P3 and P6 ship in a release it pins)

1. Delete `casavogaDependencyDefault` from `src/adopter/featureDefault.ts`, and the
   `extraToggleDefaults: [...casavogaDependencyDefault(...)]` entries on
   `casavoga-intake` (`feature.ts:143`) and `casavoga-style`. D2 now makes `forms`,
   `crm` and `commerce` default on from the `dependsOn` edges alone.
2. Move the `kanban-due-reminders` re-registration in `casavoga-dashboards`
   (`feature.ts:197`) to `src/adopter/toggleDefaults.ts` (`{'kanban-due-reminders': 'on'}`).
   It is not a `dependsOn` edge, so D10 is its home. Both edits must land in the same
   PR, because the D10 re-registration ratchet goes red on the old form.
3. Make `toggleDefaults.ts` follow `casavogaFeatureDefault()`, which keeps
   `CASAVOGA_FEATURE_DEFAULT=off` working. With the adopter features off, D2 implies
   nothing and the file declares nothing, so the upstream toggle suites see upstream
   as shipped.
4. Delete `test/adopter/casavoga-dependency-defaults.test.ts` (a), which is now upstream's
   D5.1. Keep (b), the pin passes the lock, as a casavoga-specific regression, or drop it in favour of D5.6.
5. Verify: upstream D5.1, D5.2 and the D10 ratchet are green in casavoga CI.
   `/admin/features` shows `forms`, `crm` and `commerce` with `impliedBy`, and
   `needsBundles` on `casavoga-intake`/`casavoga-style` (D11). The viewport e2e is
   green. The sync PR body carries the D12 report.

## RFC gate

**Host-only, no RFC.** Toggle defaults, the dependency graph and the disable-lock
are host-extension state (`host/featureToggles/types.ts:1-8`: "never touches the
OpenWOP wire contract"). The admin routes are non-normative `/host/openwop-app/*`.
No run-event field, capability flag or `/.well-known/openwop` entry changes.
Toggle status is not stamped on runs (A10). The only new response fields
(`impliedBy`, `orphanedDependents`, `warnings.preExistingOrphans`) are on
superadmin host-extension routes whose only consumer is the same-repo panel.
> **Decided additions are host-only too:** `autoEnabled` and `needsBundles` (D8,
> D11) are on the same routes. `implicable` and the stored-row shape (D7, D9) are
> host-internal storage. The adopter `toggleDefaults.ts` seam (D10) is ADR 1031
> host composition.

## Alternatives rejected

- **Keep re-registration as the sanctioned pattern.** It depends on composition
  order, misses the CLIs (A2), and makes every adopter rediscover the trap.
- **(e) resolve-time cascade as the default semantics.** It contradicts the
  dependent's own declared default (see above).
- **Fail the boot on incoherence.** The validator runs over compiled code, so CI is
  the right place to fail. A boot failure on a stored-state orphan would turn
  operator data into an outage.
- **Implied defaults written as stored rows** (a migration-23-style write). That turns derived state into operator state. It cannot be undone when the edge goes away, and it shadows future default changes.

## Decisions (user, 2026-12-01)

The user answered all seven open questions. They are recorded here verbatim in
substance, and § Decision (D7–D12) and the phased plan implement them.

| # | Decision | Where |
|---|---|---|
| Q1 | Explicit `ToggleConfig.implicable: false` on restriction toggles (`consent`, territory visibility), plus a test that every restriction toggle sets it. | D7, D5.8, P3 |
| Q2 | No implication for beta dependents. The coherence validator fails CI, and the author sets the dependency's default explicitly. | D2 note, D3, P1/P3 |
| Q3 | Plan-layer edges (a dependent hard-requiring a sellable feature outside its bundle) are **reported** as a warning, plus an admin-console "needs bundle X" hint. They never fail CI. | D11, D5.12, P1/P2 |
| Q4 | Yes, inside this ADR. The base row stores only `tenantOverrides`, and `status` follows the default. A phase migrates existing rows whose stored status equals the default at write time, with tests. | D9, D5.10, P5 |
| Q5 | Enabling a dependent where a hard dependency is off auto-enables the missing dependencies in the same scope (like bundle activation's closure), listing them in the response and the audit log. A restriction toggle (`implicable: false`) or a missing paid bundle refuses instead. | D8, D5.9, P4 |
| Q6 | Yes: a declarative adopter-seam `toggleDefaults` file, status only, validated against the registry and the paywall, refusing restriction toggles, and applied by the shared registry setup. Re-registering upstream toggles becomes a ratchet violation. | D10, D5.11, P6 |
| Q7 | No escape hatch. A release-notes line, plus a generated dry-run report of exactly which defaults change, included in each white-label's sync PR. | D12, D5.13, P3/P5 |

Two readings were flagged while recording these. The user answered both (2026-12-01, follow-up):

| # | Decision | Where |
|---|---|---|
| Q4a | Admin saves follow the default by default, **plus an explicit pin**. The admin UI offers "Keep this setting even if the default changes", which stores the status with `pinned: true`. Ordinary saves equal to the default store no status. The migration treats existing rows as unpinned. | D9 note, D5.10 pin tests, P5 (FE checkbox, 4 locales) |
| Q5a | Confirmed: the paid-bundle refusal applies to per-workspace enables only. A global enable auto-enables without a plan check and returns a "needs bundle X" warning (`warnings.needsBundles`) for each sellable dependency. | D8 note, D5.9 |

## Open questions

All seven are resolved (see § Decisions). They are kept below as asked.

1. ~~Restriction toggles: declared field or derived list?~~ **Resolved (Q1):** declared `implicable: false` + ratchet (D7).
2. ~~Beta dependents?~~ **Resolved (Q2):** no implication. The validator fails CI (D2 note, D3).
3. ~~Plan-layer coherence?~~ **Resolved (Q3):** warning + "needs bundle X", never a CI failure (D11).
4. ~~Persisted default on first tenant write?~~ **Resolved (Q4):** status follows the default; migration phase P5 (D9).
5. ~~Enable-side guard?~~ **Resolved (Q5):** same-scope auto-closure; refuse on `implicable: false` or a missing paid bundle (D8).
6. ~~Declarative default layer?~~ **Resolved (Q6):** adopter `toggleDefaults.ts` + re-registration ratchet (D10).
7. ~~Rollout escape hatch?~~ **Resolved (Q7):** none. A release-notes line + the D12 dry-run report in each sync PR.

No new open questions. Implementation may raise some. Record them here as corrections.
