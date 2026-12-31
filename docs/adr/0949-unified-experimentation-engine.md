# ADR 0949 — Unified experimentation engine: one experiment model, Decide and Optimize

Status: Accepted (P0, P1a, P1b, P2a, P2b, P3a, P4a and P4b implemented 2026-10-20; P2c A1 implemented and deployed 2026-10-26 (`7412be26b`); P2c A2 implemented 2026-10-26 (`639a96514`; legacy step splits store the pointer; rollback floor A1); P3b implemented 2026-10-26 (#5254, `f217d9003`); P2c A3 implemented 2026-10-26 (a step stores the pointer wherever A2's `linkedStepExperiment` reads it back; rollback floor A2); P5 open) · **Additions 2026-12-22: accepted, phases open** (factorial tests and result honesty; adaptive comparison and context; surfaces api and ai ideas)

Date: 2026-10-19

Program: Campaign Studio (ADRs 0941–0962), Tier 3. Net-new from David's 2026-10-19
request ("run multivariate tests … auto-select winning versions"), not a port.
Depends on 0941 (canonical `MarketingCampaign.id`) and 0942 (autonomy policy).
Adapters are registered by 0952, 0953 and 0955 (earlier tier). Consumed by 0950
(promotion), 0951 (hypothesis backlog), 0956 (incrementality), 0960 (cockpit), 0961
(autopilot). 0955's email tests wait on this ADR (the program's known soft
dependency).

## Context

Campaign Studio has to test pages, funnel steps, ads, emails and social posts, and
has to decide winners honestly. The app already has several experiment-like pieces
that each grew on their own surface. None of them runs a statistically valid test
under continuous monitoring, and none covers ads, email or social.

The most important defect is E-1 below: today's `significant` flag cannot safely
feed an automated promotion (ADR 0950).

## Boundaries audit (state on `origin/main` at `74d5f18bc`)

Paths are under `backend/typescript/src/` unless they start with `docs/`.

**One bucketing primitive exists and every consumer already uses it.**

- `host/variantAssignment.ts:35-37` `bucketOf(unitId, scopeId, salt)` → 0..9999;
  `:46-63` `assignWeightedVariant`; pure, no clock, no randomness (`:7-9`). The
  toggle engine re-exports it (`host/featureToggles/bucketing.ts:12-14`).
- The shared honesty floor and test live here too: `MIN_SESSIONS_PER_VARIANT = 30`
  (`:66`), `Z_95` (`:68`), `twoProportionZ` (`:74-80`).

**Settled: the CDP journey split DOES use the shared primitive, but has no experiment
record.** `features/campaign-journeys/surface.ts:17-21` `holdoutArm` calls
`bucketOf(contactId, experimentId || 'default', 'journey-holdout')`, exposed as the
`bucketHoldout` surface verb (`:51-54`). So there is no second bucketing path. But
the `experimentId` is a free string from node args: no store, no salt per
experiment (the salt is the constant `'journey-holdout'`, so two journeys with the
same id string are correlated), two arms only, and no results projection. It is a
split, not an experiment.

**Five experiment-shaped consumers, three models, two event sources:**

| Consumer | Model / store | Assignment | Results |
|---|---|---|---|
| CMS page A/B (ADR 0236) | `PageExperiment`, `DurableCollection('cms:pageexperiment')` (`features/cms/pageExperimentsService.ts:50-79`) | `assignWeightedVariant(visitorKey, experimentId, salt, …)` (`:405-409`), served at `features/publishing/publishingService.ts:214-216` behind `visitorAnalyticsAllowed` | read-time projection over **analytics** events (`:552-617`), server-derived stamps only (`:591-593`) |
| Funnel step A/B (ADR 0294 P4) | `StepExperiment` embedded in the `Funnel` row (`features/funnels/funnelsService.ts:54-70`) | `assignWeightedVariant(vk, 'funnel:<id>:step:<id>', salt, …)` (`:451-454`) | projection over the **CDP** event spine, last `EVENT_WINDOW = 50_000` tenant events only (`features/funnels/funnelStats.ts:56`, `:219-253`) |
| Journey holdout (ADR 0267) | none | `bucketOf` (above) | none |
| Discovery rule holdout | rule field | `bucketOf(sessionKey, ruleId, HOLDOUT_SALT)` (`features/discovery/discoveryService.ts:285`) | none |
| Recommendation placement holdout | placement field | `bucketOf(sessionKey, placementId, HOLDOUT_SALT)` (`features/recommendations/recommendationsService.ts:355`) | none |

Defects found while auditing (recorded, fixed by this ADR's phases):

- **E-1 peeking.** Both result projections compute `significant` with a fixed-horizon
  z-test on every read (`pageExperimentsService.ts:602-612`,
  `funnelStats.ts:242-249`). No horizon, no sequential correction, no FDR across arms.
- **E-2 silent truncation.** Funnel step results read only the newest 50,000 CDP
  events for the whole tenant (`funnelStats.ts:226`). A busy tenant's older exposures
  fall out of the window and the verdict changes with no flag.
- **E-3 duplicated projection.** `funnelStats.ts:236-253` is a copy of
  `pageExperimentsService.ts:595-617`. One z-test was extracted (ADR 0294 P4); the
  projection around it was not.
- **E-4 no SRM check.** No surface tests whether observed allocation matches the
  configured weights, so a broken redirect or bot filter can corrupt a verdict.

**Other seams this composes (verified):**

- Run-start freeze: `host/runStartContext.ts:62-70` (ADR 0099); contributors are
  pure and contribute nothing when `derivedFromRun` is set (`:21-47`).
- Feature-variant stamps are a different concept: `run.metadata.featureVariant`
  (FEATURES.md "Replay-safe variant stamps"; ADR 0001). Experiments get their own key
  and never overload it.
- Ingest-side stamp seam: `features/analytics/experimentStampResolver.ts:32-61`. cms
  registers the resolver (`pageExperimentsService.ts:650-657`); analytics never
  imports cms.
- Analytics already defers experiments to their owner
  (`features/analytics/analyticsService.ts:2-4`); this ADR keeps that split.
- Audit: `pageExperimentsService.ts:90-102` `recordExperimentAction`; hash chain
  `host/auditChainService.ts:188` `appendAudit`.
- No bandit, CUPED, SRM or sequential code exists anywhere in `features/`, `host/` or
  `executor/` (grep, 2026-10-19). Ads have copy variants only
  (`host/adsAdapter.ts:78-83`); email has generated subject-line variants only
  (`features/email/surface.ts:21`). Neither can run a test.

## Decision

### D1 — One experiment model, owned by a core seam, surfaced by a feature

- **`host/experiments/`** (core, imported by features, never the reverse) owns the
  model, the store, assignment, allocation epochs and the statistics. It extends
  `host/variantAssignment.ts`; it does not add a second hash.
- **`features/experiments/`** (new feature package) owns the routes, the UI, the node
  pack, the Optimize scheduler chain and the agent tools.
- **Surface adapters** register into `host/experiments/adapters.ts`:
  `registerExperimentSurface(kind, adapter)`. cms registers `cms.page`, funnels
  `funnel.step`, campaign-journeys `journey.split`, email (ADR 0955)
  `email.campaign`, campaign-connectors (ADR 0952) `ad.set`, social (ADR 0953)
  `social.post`. The adapter resolves an arm reference to content, reports exposure
  and outcome counts for an arm, and applies a ramp or promotion (ADR 0950). This is
  the `experimentStampResolver` registry pattern, generalised. No feature imports
  another feature.

```ts
// host/experiments/types.ts
type ExperimentMode = 'decide' | 'optimize';
type ExperimentStatus = 'proposed' | 'draft' | 'running' | 'stopped'
  | 'concluded' | 'promoting' | 'promoted' | 'rolled_back' | 'abandoned';
type UnitKind = 'visitor' | 'contact' | 'platform' | 'geo';
interface Experiment {
  experimentId: string; tenantId: string; orgId: string;   // org = client (ADR 0921)
  campaignId?: string;                                      // MarketingCampaign.id (ADR 0941)
  variantSetId?: string;                                    // ADR 0946
  name: string; hypothesis: string;
  surface: { kind: string; ref: string };                   // e.g. {kind:'cms.page', ref: pageId}
  unit: UnitKind;
  design: { type: 'ab' | 'abn' | 'mvt'; factors?: Factor[] };
  arms: Arm[];                                              // [0] is the control
  mode: ExperimentMode;
  status: ExperimentStatus;
  salt: string;                                             // fixed at creation
  plan?: PreRegistration;                                   // required for 'decide' before launch
  optimize?: { rewardMetric: MetricRef; floorPct: number; epochMinutes: number };
  epochs: AllocationEpoch[];                                // append-only
  createdBy: string; createdAt: string; updatedAt: string;
}
interface Arm { key: string; ref: string | null; weight: number } // null = holdout/live content
interface Factor { factorId: string; levels: { key: string; ref: string }[] }
interface AllocationEpoch { epoch: number; weights: Record<string, number>; at: string;
  reason: 'launch' | 'optimize' | 'ramp' | 'rollback'; decidedByRunId?: string }
interface PreRegistration {
  primaryMetric: MetricRef; guardrails: { metric: MetricRef; direction: 'up_is_bad' | 'down_is_bad'; niMargin: number }[];
  mde: number; alpha: number; power: number; fdrQ: number;
  minDays: number;          // >= 7, enforced
  minSamplePerArm: number;  // derived from MDE/power at lock time
  maxDays: number;
  cuped?: { covariate: MetricRef };
  lockedAt: string; planHash: string;  // sha256 of the canonicalized plan
}
```

Store: `DurableCollection('experiments:experiment')` keyed
`tenant::orgId::experimentId`, with a tenant index (the GOV-1 pattern). A by-id read
compares `row.orgId` to the path org first and returns the same 404 as a missing row
(ADR 0921 D3).

### D2 — Two modes, kept distinct in the model, the API and the UI

**Decide** answers "is B better than A?" and is the only mode that can feed a
promotion.

- **Pre-registration is mandatory and locks at launch.** `launch` refuses a `decide`
  experiment without a complete plan, computes `minSamplePerArm` from MDE, alpha and
  power, sets `minDays = max(7, requested)`, and stores `planHash`. After launch every
  plan field is immutable: an edit returns 409 `plan_locked`. The only verbs left are
  `stop` and `abandon`. A stopped Decide test reports its state, but it cannot be
  promoted by ADR 0950.
- **Fixed allocation.** One `launch` epoch. Only ADR 0950's ramp may add epochs, and
  only after a verdict.
- **Always-valid sequential inference.** A mixture sequential probability ratio test
  (mSPRT) on the difference of means or proportions gives always-valid p-values and
  confidence sequences, so the dashboard can be read at any time without inflating
  error. Benjamini–Hochberg at `fdrQ` across (treatment arms × primary metric).
  Guardrails are one-sided non-inferiority tests at their margin.
- **CUPED** when the plan names a pre-period covariate and coverage is high enough
  (default ≥ 50% of units have it). Coverage is reported. CUPED is skipped with a
  stated reason, never silently.
- **SRM.** A chi-square test of observed against configured allocation on every
  computation. At p < 0.001 the verdict is `srm_halt`: results are withheld, the run
  is flagged, and the owner is notified. A halted test cannot be promoted.
- **Verdict is a closed enum:** `insufficient_data | running | srm_halt |
  winner(arm) | no_difference | guardrail_breach(metric) | inconclusive_at_max`.
  "Significant" is never shown before `minDays` and `minSamplePerArm` are both met.

> **Correction 2026-12-15: the sample size now gives the plan's power.**
> `minSamplePerArm` came from the fixed-size z-test formula (Fleiss), but the verdict
> is called by the mSPRT, which needs about twice as many visitors. A plan for 80%
> power had about 41% at its own sample size, so tests ran long or ended
> inconclusive. The decision rule is unchanged; the planner now uses its threshold.
> - **Formula.** `msprtSampleSizePerArm` (`host/experiments/stats.ts`) finds the
>   smallest n with (MDE − c(V))/√V ≥ z_power, where c(V) is the confidence-sequence
>   half-width above, at level min(`alpha`, `fdrQ` / treatment arms) and τ = MDE.
>   0.10 → 0.12 at 80% power is 7,438 per arm, not 3,841.
> - **Verified** by seeded simulation through `lockPlan` and `decideVerdict`
>   (`adr0949-decide-power.test.ts`): power within sampling error of the target over
>   baselines from 2% to 50% and up to four arms; false positives under repeated
>   looks at or below 1%.
> - **Locked plans keep their number.** The plan is immutable and hashed. Their
>   verdicts stay valid, but at the old size they had about half the stated chance to
>   find the lift. They keep reading until `maxDays`. Unlocked drafts get the new
>   number when they lock.
> - **Knock-on.** ADR 0950's `minSamplePerArm / 4` units per ramp stage roughly
>   doubles for plans locked from now on.

**Optimize** answers "send more traffic to what is working now" and never claims a
winner.

- Thompson sampling: Beta–Bernoulli for conversion rewards, Normal–Gamma for revenue
  per unit. Each arm keeps `floorPct` (default 5%, minimum 1%) so no arm starves and
  the posterior keeps learning.
- An epoch update is a deterministic computation. The Monte Carlo draws use a seeded
  PRNG (`seed = hashString(experimentId + ':' + epoch)`), so the same inputs give the
  same weights on replay.
- The UI and API show "probability best" and "expected loss" (labelled a model
  estimate), never a p-value or a `significant` field.
- To be promoted, an Optimize result must graduate to a confirmatory Decide test
  (open question Q3).

**MVT.** `design.type = 'mvt'` is full-factorial over at most 4 factors and 16 cells.
Each factor is bucketed independently with salt `${salt}:${factorId}`, so the
factors are orthogonal by construction. Analysis reports main effects, plus an
interaction flag when a factor's effect differs across another factor's levels
beyond the FDR threshold. At lock time, if `minSamplePerArm × cells` exceeds 4× the
trailing 28-day traffic, launch returns `underpowered` (overridable, recorded).

### D3 — Assignment: one function, frozen for runs, stamped for events

- **Web units (`visitor`)** are assigned on the page read, as today
  (`publishingService.ts:214`), by `assignArm(experiment, unitKey)` in
  `host/experiments/assign.ts`. In Decide mode that is `assignWeightedVariant` on the
  launch epoch, the same call `pageExperimentsService.ts:406` makes. **Decide needs no
  assignment store.**
- **Optimize stickiness.** Weights change between epochs, so pure hashing would move
  a returning visitor between arms. Optimize stores a first-exposure row
  `experiments:first-exposure` keyed `experimentId::sha256(unitKey)`, holding only
  the arm and epoch, with a TTL equal to the experiment horizon. Age-out uses the
  ADR 0380 `registerKvAgeOut` seam, and the row count is capped per experiment
  (default 200k; past the cap, assignment becomes per-session and this is reported).
- **Run-based units (`contact`, `platform`, `geo`).** An email send, a journey, an
  ad launch or a promotion is a run. A run-start contributor
  (`registerRunStartContributor`, ADR 0099) stamps
  `run.metadata['openwop-app.experiments'] = { [experimentId]: { planHash, epoch,
  weights, mode } }` for every experiment the run's inputs reference. The contributor
  is pure and returns nothing when `derivedFromRun` is set, so a `:fork` reuses the
  source's epoch even after the bandit has moved on. A contact's arm is
  `assignWeightedVariant(contactId, experimentId, salt, frozenWeights)`. That is the
  journey `holdoutArm` call, now with a real record and a per-experiment salt.
- **`platform` units (ads)** cannot be randomized per person by us. An ad experiment
  either delegates randomization to the platform's split-test API (Meta Experiments,
  Google Ads experiments), recorded as `unit:'platform'` with imported results, or runs
  as Optimize over budget share across ad sets through ADR 0952's governed budget
  action. The UI says which one it is. A platform split is never presented as our own
  randomized test.

> **Correction 2026-12-15: the hash is named by the record.** The shared djb2 hash
> mixes badly. For ids of equal length, changing the experiment id only shifts every
> unit's bucket by the same amount, so a visitor's arms in two tests were strongly
> correlated (|r| above 0.1 in 230 of 276 simulated pairs, up to 0.84). Running tests
> interfered with each other. New records carry `assignmentHash: 'sha256-v1'`
> (`host/variantAssignment.ts`), stamped when an experiment, a CMS page test, a funnel
> split, a splitting toggle or a ranking holdout is created, or when a draft that never
> ran starts. A record without the field keeps djb2 for its whole life, restarts
> included, so nobody in a running test changes arm. The string-id journey holdout
> (`holdoutArm`) has no record to carry the field and stays on djb2; an `exp:` journey
> split does not. Witness: `adr0949-assignment-hash.test.ts`.
- **Exposure stamps** keep the ADR 0651 rule (server re-derives, client claim never
  counted); the stamp resolver delegates by `surface.kind`.

### D4 — Statistics are a deterministic service; the CRO agent narrates

- `host/experiments/stats.ts` is pure: counts in, verdict out, no I/O. It holds mSPRT,
  BH-FDR, CUPED, SRM, the power/MDE solver and the Thompson update, with golden-file
  tests against published reference values. `twoProportionZ` stays for the legacy
  read until P2.
- **Daily rollup cells** `experiments:daily` (experiment × arm × day × metric:
  `n, sum, sumSq, covSum, covSumSq, crossSum`) are a derived cache, rebuilt by the
  `funnelStats.ts` sweep pattern. Rebuilding is idempotent. This fixes E-2: every cell
  records the event-source coverage, and a truncated source turns the verdict into
  `insufficient_data`, never a guess.
- The **CRO Analyst** agent (roster owned by ADR 0943) reads the result through the
  `experiments.get-results` tool, which returns the verdict, the numbers and
  `computedAt`. It writes the narrative, the next hypothesis and the risk notes. It
  never computes a statistic, and its prompt is pinned to the result schema by
  `promptCatalogParity.test.ts`. A narrative that cites a number the tool did not
  return fails the eval (ADR 0889).

> **P0 as built (2026-10-20), with the references the statistics were checked against.**
> `host/experiments/stats.ts` is pure (no I/O, no clock, no randomness) and every
> routine has a golden test (`test/adr0949-experiment-stats.test.ts`):
> - **mSPRT** — Johari, Pekelis & Walsh, *Always Valid Inference: Bringing
>   Sequential Analysis to A/B Testing* (arXiv:1512.04922; Operations Research
>   70(3), 2022). The two-stream CLT form of Appendix E: V̂ₙ from eq. (30), Λ̃ₙ from
>   eq. (37). With H = N(0, τ²) the integral is closed-form,
>   Λ̃ = √(V/(V+τ²))·exp(δ²τ²/(2V(V+τ²))), and inverting Λ̃ ≥ 1/α gives the
>   confidence-sequence half-width √(V(V+τ²)/τ² · (ln((V+τ²)/V) − 2 ln α)).
>   `pValue` is min(1, 1/Λ̃) at one look; the monotone always-valid p-value of
>   Proposition 1 is the running minimum across looks (`alwaysValidPValue`), which
>   needs the look history that P1's daily rollup provides. τ² defaults to MDE²
>   (prior matching, the paper's Prop. 5 and Table 1 robustness result).
> - **BH** — Benjamini & Hochberg (1995), JRSS-B 57(1):289–300; the paper's §4
>   example (15 p-values, q = 0.05 → 4 rejections, Bonferroni 3) is a golden case.
> - **SRM** — Pearson χ² goodness of fit against the configured weights, k − 1 df,
>   alarm at p < 0.001.
> - **CUPED** — Deng, Xu, Kohavi & Walker, *Improving the Sensitivity of Online
>   Controlled Experiments by Utilizing Pre-Experiment Data*, WSDM 2013: θ =
>   cov(Y, X)/var(X) (eq. 4), var reduction factor 1 − ρ² (eq. 5), the eq. (7)
>   difference estimator. θ is pooled over within-arm (co)variances, so a
>   treatment effect on Y's mean cannot leak into θ.
> - **Power** — the Fleiss pooled-null two-proportion sample size without
>   continuity correction (0.10 → 0.12, α 0.05, power 0.8 → 3,841 per arm), with an
>   MDE solver that inverts it.
> - **Special functions** are implemented in the module (Wichura AS 241 for Φ⁻¹;
>   Φ and χ² survival through the regularized incomplete gamma): the backend has
>   no numerical library, and four functions do not justify one.
>
> **Legacy honesty (E-1, E-4).** `host/experiments/legacyHealth.ts` adds a `health`
> block to both legacy projections (CMS page experiments and funnel step
> experiments): an SRM check and the standing notice `fixed_horizon_do_not_stop_early`.
> On an SRM mismatch every variant's `significant` is **withheld** (null, with
> `significanceWithheld: 'srm'`). No toggle: the only reader of `significant` is
> the UI (verified), and a broken split must not read as a winner. The funnel's SRM
> runs over the same 50,000-event window (E-2 stays for P1). Both UIs show the SRM
> warning and the stop-early note in four locales.

### D5 — Migration: the existing surfaces become adapters, not a second model

- `cms:pageexperiment` rows migrate into `experiments:experiment` with
  `surface.kind = 'cms.page'`, `mode = 'decide'`, no plan (`legacy: true`), and the
  same id and salt. A legacy experiment keeps assigning byte-identically and keeps its
  manual promote. It cannot enter ADR 0950 until it is relaunched with a plan. The CMS
  routes (`pageExperimentsRoutes.ts`) stay as aliases.
- Funnel `StepExperiment` moves the same way (`funnel.step`). The `Funnel` row keeps
  `experimentId` only. `funnelStats.stepExperimentResults` is deleted in favour of the
  engine's projection (fixes E-3).
- The journey `bucketHoldout` verb requires a real `experimentId` once
  `experiments` is ON. Off, the old string path is kept for existing chains.
- Discovery and recommendation holdouts stay as they are (permanent ranking-rule
  holdouts, not experiments). Recorded non-goal.

> **Correction 2026-10-20 (P1 architect review) — "rows migrate" is an
> expand/contract, not a move, and P1 is two PRs.**
>
> 1. **Expand/contract.** Moving a row (insert into the engine, delete the legacy
>    row) makes a deploy rollback lose every experiment: the previous image reads
>    only `cms:pageexperiment`. So in P1 the engine row is the record and
>    `cms:pageexperiment` is kept as a **rollback mirror**: every write goes to the
>    engine first, then to the mirror (best effort, logged on failure); a delete and
>    a subject erasure remove or anonymize both. The contract step (stop mirroring,
>    drop the legacy collection) moves to P2, after a release has served from the
>    engine. **Known rollback limit:** rows the old image writes during a rollback
>    land only in the mirror, and the per-org migration marker (below) stops a
>    re-scan when the new image returns. A roll-forward after a rollback must clear
>    the `experiments:legacy-migration` markers so each org re-imports (rows already
>    in the engine are kept: the import is insert-if-absent).
> 2. **Lazy per-org migration with a marker.** The legacy collection has no tenant
>    index, so the import is one full scan per (tenant, org), on that org's first
>    experiment read, ending with a durable marker in `experiments:legacy-migration`.
>    After it, the serving path (`findRunningExperiment`, run on every published-page
>    read) is an org-prefix read. Before P1 it was an unscoped full scan of every
>    tenant's experiments on each page read; that scan is gone (pinned by a spy).
> 3. **P1 splits into P1a and P1b.** Each migration rewrites a live serving path, so
>    each is its own PR: **P1a** is the model, the store, `assignArm` and the CMS
>    migration; **P1b** is the funnel migration
>    (`assignmentScope = funnel:<id>:step:<id>` keeps its hash input), the daily
>    rollup (E-2) and the shared projection (E-3).
> 4. **The `experiments` toggle and feature package move to P2.** P1a adds no route,
>    tool or screen, so a toggle would gate nothing. It lands with the first surface.
> 5. **The surface-adapter registry lands with its first caller.** In P1a nothing
>    would call it (the CMS service maps its own rows), so shipping the registry
>    would be a seam with no user. It arrives with the P1b rollup, which counts
>    through it.

> **Correction 2026-10-20 (P1b, architect review + build) — how the funnel
> migration, the rollup and coverage actually work.**
>
> 1. **Funnel steps: expand/contract, with the funnel row as the pointer.** The
>    engine row (`surface.kind = 'funnel.step'`, `ref = <funnelId>:<stepId>`,
>    `assignmentScope = funnel:<funnelId>:step:<stepId>`) is the record; the
>    step's embedded `experiment` stays as the rollback mirror and says which
>    experiment is on which step. No migration marker is needed: the serving path
>    already holds the funnel row, so a step with no engine row is imported on its
>    first read (insert-if-absent). A stop the previous image wrote only to the
>    mirror converges the engine to `stopped` on read. Convergence only runs toward
>    stopped, the safe direction. A replaced split, a step removed by an edit, and
>    a deleted funnel delete the engine row and its rollup (the legacy model lost a
>    replaced split's data too; an engine row nothing points at is an orphan).
>    A step split records no actor, so `createdBy` is `system`.
> 2. **Rollup cells are cohort cells.** A unit's cell is its arm and its FIRST
>    exposure day, so summing `n` over days counts each visitor once. A conversion
>    is counted only for an exposed unit. The legacy projection counted a stamped
>    completion with no stamped view, which could report more conversions than
>    sessions. The rollup is rebuilt by the existing funnel stats sweep and by the
>    results read (idempotent; it deletes the cells it no longer produces).
> 3. **E-2: the 50,000-event window was a slice, not an I/O bound.**
>    `listCollectedEvents` already loads the tenant's whole index, so the rollup
>    now reads every retained event at no extra I/O. (The funnel day stats keep
>    their disclosed window; that is not an experiment read.)
> 4. **Coverage is a retention watermark.** The CDP retention purger records the
>    cutoff (`cdp:retention-watermark`) whenever it deletes events. A rollup whose
>    experiment began before that cutoff is `partial`, and the projection withholds
>    every verdict (`significanceWithheld: 'coverage'`, with a UI notice). A subject
>    erasure is not recorded: it removes one person's events, not a time range.
>
>    Recovery correction (2026-10-24): commit the cutoff by monotonic CAS inside
>    the delete callback, before deleting any event. A committed delete followed
>    by a lost acknowledgement must still report partial coverage after restart.
>    A failed barrier retains the event; a failed delete can conservatively leave
>    partial coverage. Count-only sweeps call no delete callback and change no
>    watermark. SQLite fault/interleaving witnesses are authored in
>    `adr0949-retention-coverage-fence.test.ts`; recovery execution is pending.
> 5. **E-3: one projection.** `host/experiments/legacyProjection.ts` holds the
>    z-test, the sample floor and the SRM/coverage withholding; the CMS and funnel
>    results both call it.

> **Correction 2026-10-20 (P2 architect review + build) — P2 is three PRs, and
> what Decide mode does and does not do yet.**
>
> 1. **P2a / P2b / P2c.** P2a is the backend: the `experiments` feature and
>    toggle, the surface adapter registry with the `cms.page` and `funnel.step`
>    adapters, Decide mode (plan, lock, launch, stop, abandon, verdict) and its
>    routes. P2b is `ctx.features.experiments`, the node pack and the UI. **P2c
>    is the contract step** (stop mirroring to `cms:pageexperiment` and the
>    embedded step copy, drop the legacy collection). It is **deploy-gated**:
>    it must not merge until P1a and P1b have been deployed and have served in
>    production, because contracting in the same deploy as the expand removes
>    the rollback target (team-lead, 2026-10-20).
> 2. **The plan carries `baselineRate`.** A two-proportion sample size needs the
>    control rate as well as the lift; D1's `PreRegistration` omitted it. `mde` is
>    an absolute lift on it. A draft keeps an unlocked `planDraft`; `plan` exists
>    only once locked.
> 3. **Guardrails are refused at lock** (`unsupported_metric`), not ignored: no
>    surface reports a second metric per unit yet, so a guardrail could never be
>    evaluated, and an accepted-but-unchecked guardrail would be a false promise.
>    `guardrail_breach` stays in the enum for the surface that first counts one.
> 4. **The adapter owns the surface's launch.** A `cms.page` launch runs through
>    the CMS start (its per-page lock, the one-running-per-page rule, the review
>    stamp and the publish blockers); a `funnel.step` launch writes the step
>    pointer the public read follows. The CMS and funnel routes refuse to edit,
>    start, stop, delete or promote an experiment this feature manages (409
>    `managed_by_experiments`), and their write paths merge only the lifecycle
>    fields onto a managed row, so no legacy path can strip a locked plan.
> 5. **Verdict as built.** Per treatment arm, the mSPRT confidence sequence and
>    per-look p-value (τ² = MDE²) against the control; BH at `fdrQ` across arms.
>    The call waits for `minDays` and `minSamplePerArm`; before them a running
>    test reads `running`. `winner` is the best arm whose lift is rejected
>    positive (or the control when every treatment is rejected negative);
>    `no_difference` when every confidence sequence sits inside ±MDE. The
>    monotone running-minimum p-value needs a stored look history and is not kept
>    yet: the p shown is the current look's, labelled as such.
> 6. **The ADR 0942 launch gate is not on main yet.** Launch is gated by
>    `workspace:write` and the surface's own start checks; the 0942 outcome check
>    goes into `launch` when that ADR lands.
> 7. **`analytics` is recommended, not `dependsOn`.** Planning row 2 said
>    `dependsOn: ['analytics']`, but `dependsOn` is a disable-lock that the
>    feature-dependency ratchet ties to a real import, and this package imports
>    no analytics code (the CMS adapter does). Funnel step experiments need no
>    analytics at all. So `analytics` is `recommends`, and the page results
>    route checks it per read (next item).
> 8. **Page results need `analytics`.** A `cms.page` experiment's result is a
>    projection over analytics events, so its results route applies the same
>    ADR 0820 §7 access check as the CMS results. The analytics retention purger
>    now records a watermark, like the CDP one.

> **Correction 2026-10-20 (P2b build) — the surface, the pack and the page.**
>
> 1. **No launch from a run yet.** Planning rows 3 and 4 put `launch` on
>    `ctx.features.experiments` and in the node pack. A launch changes what the
>    public sees, and the rule for when an agent may do that is ADR 0942's, which
>    is not on main. A launch node that always failed would be a dishonest node,
>    so P2b ships none: the surface offers list, get, results, power-calc,
>    create-draft, update-draft, lock-plan and stop (stop only reduces
>    exposure), and launch is a human act on the Experiments page until the 0942
>    gate lands. `optimize-epoch` and `split` are P3/P4.
> 2. **The surface's org floor is the route's.** Every op runs
>    `assertRunScopeOrg` (the run's actor, else the member who caused an
>    actorless run) at `workspace:read` or `workspace:write`. The run-tag client
>    check of ADR 0941 D2b is added when ADR 0941 merges. The surface never
>    returns the assignment salt or the tenant.
> 3. **The page lives at `/experiments`** (Marketing nav), not as a
>    `/campaign-studio/experiments` hub tab: the hub's route reorganisation is
>    ADR 0941 P3, not yet merged. The tab links here once it lands. Decide
>    vocabulary only: a verdict, an always-valid "plausible range" per arm, and
>    the gates; the page never shows a "significant" flag (pinned by a test).

> **Correction 2026-10-20 (P3 architect review + build) — run-based units, as
> built, and the P3 split.**
>
> 1. **One frozen instant, not a per-experiment map.** D3 had the run-start
>    contributor freeze `{planHash, epoch, weights}` for "every experiment the
>    run's inputs reference". A contributor sees no run inputs (ADR 0099), so it
>    cannot know which experiments a run will use. It freezes one instant
>    instead: `run.metadata['openwop-app.experiments'] = { asOf }`. Epochs are
>    append-only and carry their `at`, so the instant fixes every experiment's
>    weights exactly; planHash is immutable once locked. It costs no store read at
>    run start. The key is reserved (a caller cannot set it), the contributor
>    stamps only for a tenant with `experiments` on, and it contributes nothing
>    to a derived run (ADR 0604): a fork keeps the source's instant, and a run
>    born OFF stays unstamped when forked after the toggle turns ON.
> 2. **Assignment for contacts.** `ctx.features.experiments.assign` and the
>    `feature.experiments.nodes.split` node (pack 1.1.0, role action, the arm in
>    the node output) give `assignWeightedVariant(unitKey, scope, salt, weights of
>    the epoch in effect at asOf)`. Only a running experiment assigns.
> 3. **Guardrails are supported where a surface counts them.** A unit observation
>    carries binary guardrail outcomes (`metrics`), an adapter declares
>    `supportedMetrics`, and lock refuses a guardrail on any other metric
>    (`unsupported_metric`). A breach is called when the always-valid confidence
>    sequence for (treatment − control) lies wholly beyond the margin in the bad
>    direction. It is checked at every look, before the gates. CMS pages and
>    funnel steps report no guardrail metric yet.
> 4. **P3a / P3b.** P3a is the shared core above. P3b registers the `journey.split`
>    and `email.campaign` adapters and moves the journey `bucketHoldout` onto
>    engine experiments. It is coordinated with ADR 0955 P3b (build-0905-email),
>    which owns campaign-journeys and email.

> **Correction 2026-10-20 (P3b build) — the shapes agreed with ADR 0955 P3b
> (build-0905-email), pinned.**
>
> 1. **`email.campaign`** (built by ADR 0955 P3b): `ref` is the EMAIL CAMPAIGN id
>    (it owns the approval pin, the send ledger and the batch resume); the arms
>    are the pinned variant ids. Its `validateTarget` refuses a campaign of
>    another tenant or org, one already sending, and arms that are not exactly
>    the pinned variant ids. Primary metric: a CLICK per contact (opens never;
>    Apple MPP inflates them). Exposure is the contact's first `sent` row for
>    the campaign. Guardrails: `unsubscribe`, `complaint`, and `hard_bounce`.
> 2. **Outside a run** (a broadcast sends in passes, across a batch resume and
>    warm-up days): `assignContactArm(tenantId, { orgId, experimentId,
>    contactId, epoch? })` in `host/experiments/contactAssign.ts`. Pure: no
>    write, no clock, no status check; the caller freezes `epoch` (at approval)
>    and passes it on every pass, so a re-run pass derives the same arm even
>    after a re-weight or a stop. Without `epoch`, the launch epoch. `status` is
>    returned so the caller decides whether to send. Inside a run,
>    `ctx.features.experiments.assign` stays the API (the run's frozen instant).
> 3. **`journey.split`** (this phase): `ref` is the journey id; exactly two arms,
>    control then treatment, referencing no content; contact units (an adapter
>    now declares its `unit`); one running split per journey. The journey
>    `bucketHoldout` verb assigns through the engine for an `exp:` id with
>    Experiments ON (D5), at the run's frozen instant, and needs `orgId` (the
>    ADR 0832 floor checks the run's person against it); every other id keeps the
>    string-salted holdout byte-identical. An unstamped run is not in the test
>    (control, `assigned: false`). `observe` re-derives each enrolled contact's
>    arm from its run's stamp rather than recording an exposure, so the split
>    stays a read: conversion is a click after enrollment; guardrails are
>    unsubscribe (engagement), complaint and hard bounce (suppression rows by the
>    contact's address). **`sms_opt_out` is not reported:** no SMS STOP record
>    exists on this host yet; it joins `supportedMetrics` when one does.
> 4. **Packs:** `feature.campaign-journeys.nodes` 1.9.0 (1.4.0 in the 2026-10-20 build; main had moved to 1.8.0 by the merge): the `split` node takes
>    `orgId` and its role is now `read` (it reads the experiment and the run's
>    stamp; it was `pure`).

> **Correction 2026-10-20 (P4 architect review + build) — Optimize, as built.**
>
> 1. **Thompson sampling is seeded and floored.** Beta(1 + successes, 1 +
>    failures) per arm, 10,000 draws from mulberry32 seeded by
>    `hashString(experimentId:epoch)`, Gamma variates by Marsaglia & Tsang. Each
>    arm gets `floorPct` first; the rest is shared by probability-best and
>    rounded to whole percents summing to 100 (largest remainder). The same
>    counts and seed give the same weights on replay (the P4 exit).
> 2. **An epoch's number comes from the run's frozen instant.** N = the epoch in
>    effect at `asOf`, plus one. A fork keeps `asOf`, recomputes the same N, finds
>    it appended and returns `existing`, so it never re-allocates. The new
>    epoch's `at` is the append instant and never earlier than `asOf` + 1 ms, so
>    no run that began before it is re-numbered on its own fork. A run that comes
>    before `epochMinutes` returns `too_soon` and changes nothing; it is an
>    answer, not an error, so a frequent schedule does not fail.
> 3. **The first-exposure store has no counter on the hot path.** D3's
>    per-experiment cap was a counter; on the public page read it would be one hot
>    row incremented by every new visitor. The epoch job counts the rows instead
>    and sets `stickinessCapped` on the experiment; serving reads the flag from the
>    row it already loaded. Past the cap, new units are hashed at the current
>    epoch and results say so. The key is `tenant::experiment::sha256(salt +
>    unitKey)` with no tenant index; rows age out after 180 days, go with their
>    experiment, and are erased per subject (`eraseExperimentFirstExposures`:
>    a unit key is a subject key, so the row is recomputed and deleted).
> 4. **Read-only for the stamp resolver.** The analytics ingest re-derives the
>    served arm from the store and never writes. A recorded exposure answers
>    before the running check, so a stopped experiment's arm is still
>    attributed. A visitor past the cap whose beacon arrives after an epoch
>    change may be attributed to the newer epoch's arm: a documented window.
> 5. **Optimize results are a model estimate.** Probability best, expected loss
>    and the current weights, never a verdict, a p-value or a confidence
>    sequence. Optimize has no plan (`lock` is 409 `not_decide`) and feeds no
>    promotion.
> 6. **The loop is a chain pack.** `core.openwop.workflows.experiments` holds
>    `experiments.optimize-loop`, one `optimize-epoch` node. The operator
>    schedules it with the existing scheduler. It only reallocates an experiment
>    a human launched.
> 7. **P4a / P4b.** P4a is the backend above; P4b is the Optimize screens.






> **Correction 2026-10-26 (P2c rebuild) — the contract step is split in two,
> because the first build was a one-way door for the rollback target.** The
> 2026-10-20 build (#5102, superseded) stored the funnel step POINTER in the same
> deploy that contracted the CMS mirror. Measured on the code production runs
> (P2b and later, `6e1b8df18`): its public serve resolves a step through the
> engine, so a pointer serves; but its `getFunnel`/`listFunnels` return the
> stored row as is, so a rolled-back image would hand the API and the SPA a
> `{ experimentId }` stub with no status or variants. And its
> `resolveStepExperiment`, given a pointer whose engine row is missing, mints an
> engine row with no salt and no arms. So:
>
> 1. **A1 (this rebuild).** CMS: nothing writes `cms:pageexperiment`, and the
>    boot sweep `contractLegacyCmsExperiments` imports never-read orgs' rows and
>    deletes every row, never re-importing an org that has its marker (that
>    would resurrect a deleted experiment). Rolling back is safe: the target
>    reads the engine. Funnels: every read hydrates the step from the engine
>    (`getFunnel`, `listFunnels`, `getPublishedFunnelBySlug`), a pointer the
>    engine does not hold is dropped and never minted, and every write still
>    stores the FULL copy, which is what the rollback target reads. Writes
>    compare against the stored row, not the hydrated read.
> 2. **A2 (after A1 has served at least one deploy).** Funnel writes store the
>    pointer only. Rolling back from A2 to A1 is safe, because A1 hydrates and
>    its next write restores the full copy.
>
>    **Implemented 2026-10-26, after A1 went live** (deploy 100, `7412be26b`),
>    narrower than planned. Every funnel write (`casFunnel`, and the promotion
>    receipt CAS) goes through `dehydrate`, which stores the pointer **only for
>    a legacy step split, running or stopped, that the engine holds for this
>    step** (`storesAsPointer`). Anything else keeps the full copy.
>
>    *Why narrower (code review, 2026-10-26):* A1, the rollback floor, reads a
>    pointer only through `resolveStepExperiment`, which answers for running
>    and stopped experiments. A managed (Decide/Optimize) experiment can be
>    concluded, ramped into `promoting`, promoted or abandoned with no funnel
>    write. Rolled back to A1, its pointer would hydrate to nothing: the
>    promotion's `restoreBaseline` would refuse with `promotion_target_changed`
>    on every retry, leaving the winner page live, and the next funnel write on
>    A1 would drop the link for good. A legacy split cannot move without a
>    funnel write (the engine refuses legacy rows), so A1 always reads its
>    pointer.
>
>    *Read side, also A2:* `hydrate` now prefers the engine's view
>    (`linkedStepExperiment`) over a stored copy. A step stays linked to an
>    experiment the engine has ended, shown as stopped, and a copy that still
>    says `running` for an ended experiment no longer blocks a new split on the
>    step (`managed_by_experiments`).
>
>    **The rollback floor is A1** for every row A2 writes. A revision older than
>    A1 would read the stored pointer as the experiment.
>    Re-measured read-only after A1 went live: `funnels:funnel` 0 rows, engine
>    experiments 0, `cms:pageexperiment` 0, markers 0 (floor: `cms:page` 14 of
>    322,569 kv rows), so A2's first deploy rewrites nothing in production.
> 3. **A3 (after A2 has served at least one deploy).** Managed experiments store
>    the pointer too. A2's `linkedStepExperiment` is then the floor, and it
>    hydrates a pointer to an ended experiment.
>
>    **Implemented 2026-10-26, after A2 served.** A2 went live as `639a96514`
>    (rev `01053-jcf`), and a later deploy (`e79425222`, rev `01054-xbz`)
>    superseded it with no rollback. `storesAsPointer` is now exactly
>    "`linkedStepExperiment` answers for this step". So a launched managed
>    experiment stores the pointer, and so does every status it can reach
>    without a funnel write (concluded, promoting, promoted, rolled back,
>    abandoned: shown stopped). A `proposed` or `draft` experiment, or one held
>    for another step, keeps the copy. Nothing returns an experiment to those
>    statuses, and only a never-launched draft is deleted.
>
>    *Why this is safe:* every read hydrates and prefers `linkedStepExperiment`
>    over a stored copy (A2), so the pointer loses nothing a reader sees, and
>    A2 hydrates it the same way. **The rollback floor is A2** for every row A3
>    writes. A1 would drop a pointer to an ended managed experiment.
>
>    *Found while building A3: an A2 regression, fixed here.*
>    - The funnel approval lane's publish (`publishFunnel` with `expectedDigest`
>      or `requirePublishedPages`) compared and swapped the HYDRATED read against
>      the stored row. Since A2, a step holding a pointer made that compare fail,
>      so `publishFunnelAsApproved` refused every such funnel with
>      `409 stale_review`. It now goes through `swapStored`.
>    - A re-delivered `createFunnel` returned the stored row, pointer and all. It
>      now hydrates, after the tenant check.
>    - Production had 0 funnels, so the regression never fired.
> 4. **Production volume, read-only on 2026-10-26:** `cms:pageexperiment` 0
>    rows, migration markers 0, engine experiments 0, `funnels:funnel` 0 (floor
>    check: `cms:page` 14 and `cms:pageversion` 78 of 322,320 kv rows). The
>    sweep's first production run touches nothing.
>
> The 2026-10-20 note's "one-way door" no longer holds for A1: an image older
> than P1a would still see no CMS experiments, but production has not run one
> since 2026-10-25.

> **Correction 2026-12-15: a page test now sees its conversions, and its goal is used.**
> The page adapter counted only conversion events stamped by the page, and no page sent
> one, so every page test ended inconclusive. It also never read the plan's
> `primaryMetric` or the Optimize `rewardMetric`. It now uses the tally described in the
> ADR 0236 correction of the same date: form submissions, paid orders and main-button
> clicks join by the visitor's key, filtered by the test's goal, once per visitor, within
> 30 days of first exposure. The goal field suggests the recorded names. A running test
> whose goal is a free-text name (say `signup`) counts only conversions sent with that
> name or with none; to count forms, start a test with `form.submitted` or `conversion`.
> Funnel step tests are unchanged: they count the step.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | Core seam `host/experiments/` (model, store, assign, stats, adapter registry) + feature `features/experiments/` (`routes.ts`, `feature.ts`, `surface.ts`, `agentTools.ts`). cms/funnels/journeys/email/ads/social register adapters. No feature→feature import. |
| 2 | Toggle | `experiments`, default **OFF**, `bucketUnit: 'tenant'`, `dependsOn: ['analytics']`, `recommends: ['cms', 'funnels']`, category `Marketing`, in the `marketing` bundle. Legacy CMS/funnel A/B keeps working with it OFF (D5). |
| 3 | Workflow surface | `ctx.features.experiments`: `get`, `results`, `createDraft`, `lockPlan`, `launch`, `stop`, `optimizeEpoch`, `assign` (contact/geo units). Every op takes `orgId` and checks the run tag's client (ADR 0941 D2b; the ADR 0921 D3 check). |
| 4 | Node pack | `feature.experiments.nodes`: `create-draft`, `lock-plan`, `launch` (side-effect), `results`, `optimize-epoch` (side-effect, idempotent per epoch), `split` (contact/geo arm). Chain pack `experiments.optimize-loop` (scheduled epoch update). Promotion nodes are ADR 0950. |
| 5 | Envelopes | None. Model output reaches durable state only as a draft through closed-schema validation. Launch passes the ADR 0942 gate. |
| 6 | Agent pack | No new agent. The CRO Analyst lives in ADR 0943's campaign agent pack; this ADR supplies its tools (`experiments.get-results`, `experiments.propose-draft`, `experiments.power-calc`). |
| 7 | Public surface | None new. Assignment rides the existing public page read and beacon; the stamp stays server-derived (ADR 0651). |
| 8 | RBAC | Read `workspace:read` on the client org; draft/stop `workspace:write`; `launch` also needs the ADR 0942 outcome for the surface's own class (`content.publish` for pages/funnels, `ads.launch`, `email.campaign-send`, `social.post`); no new class. Uniform 404 on wrong org. |
| 9 | Replay / fork | Run-start contributor freezes `{planHash, epoch, weights}` (D3). `launch` and `optimize-epoch` are `role:"side-effect"` nodes with idempotency keys `experimentId::launch` and `experimentId::epoch::N`; a fork never re-launches or re-allocates. |
| 10 | Frontend | `/campaign-studio/experiments` tab in the hub (ADR 0941 resolves the route collision). Separate Decide and Optimize screens with different vocabulary: a plan builder with power calc and lock confirmation; a results view with confidence sequences and an SRM banner; an Optimize view with "probability best". |

## Why this is our advantage

- **Replayable decisions.** Every verdict is computed in a run whose inputs are frozen,
  so "why did we call B?" opens the run and re-executes the stats on the same rollup
  snapshot. Optimizely, VWO and Statsig show a result. They cannot replay the
  computation that produced last Tuesday's verdict.
- **A named agent per node, narrating instead of guessing.** The CRO Analyst cannot
  invent a statistic: the stats are a deterministic node, and the agent's eval fails
  if it cites a number the tool did not return. Opal, Copilot and Evi generate ideas
  next to a stats engine they do not answer to.
- **One model across channels, isolated per client org** (ADR 0921), with one
  backlog. The point tools are per channel.
- **Honest modes.** Decide and Optimize are separate types, so a bandit can never be
  presented as a significant win. This is the design the 2026-10-19 scan recommends
  and that nobody ships whole.

## Phased plan

| Phase | Scope | Exit criteria |
|---|---|---|
| P0 | `host/experiments/stats.ts` (mSPRT, BH, SRM, CUPED, power) with golden tests; SRM and peeking warnings added to the existing cms and funnel results (E-1, E-4) | Golden tests green; the legacy results show `srm` and "do not stop early" |
| P1 | Model, store, adapter registry, toggle; cms + funnel migration (D5) with byte-identical assignment witness; daily rollup (fixes E-2, E-3) | Assignment witness over 100k keys identical before and after; funnel results no longer windowed |
| P2 | Decide mode end to end: plan lock, verdict enum, routes, `ctx.features.experiments`, node pack, UI | A locked plan refuses edits (409); an SRM fixture halts |
| P3 | Run-start contributor + contact units: journey `split`, email (with ADR 0955) | A fork after an epoch change reuses the source's weights (test) |
| P4 | Optimize: Thompson epochs, first-exposure store + age-out, `experiments.optimize-loop` chain | Same inputs give the same weights on replay; floor respected |
| P5 | MVT; ad (`platform`) and social adapters with ADRs 0952/0953; CRO Analyst tools + eval | MVT orthogonality test; platform split labelled in the UI |

## Implementation record

| Phase | Commit / PR | Tests |
|---|---|---|
| P0 | #5073 (`feat/0949-p0-experiment-stats`) | `adr0949-experiment-stats.test.ts` (15 golden cases; three sabotage witnesses), `adr0949-legacy-health.test.ts`, SRM route cases in `cms-page-experiments.test.ts` + `funnels-phase4.test.ts`; FE `pageExperimentsHealth.test.tsx`, `funnels/__tests__/experimentHealth.test.tsx` (sabotage-witnessed) |
| P1a | #5079 (`feat/0949-p1a-experiment-store`, stacked on #5073) | `adr0949-p1a-experiment-store.test.ts`: assignment identical to the pre-engine formula over 100,002 keys and three arm layouts; mapping round-trip; lazy per-org migration with no scan after the marker (spy); rollback mirror on write and delete; erasure of engine and mirror. Four sabotage witnesses (hash scope, marker, mirror write, engine erasure), each red. The CMS suites pass unchanged |
| P1b | #5085 (`feat/0949-p1b-funnel-experiments`, stacked on #5079) | `adr0949-p1b-funnel-experiments.test.ts`: assignment identical over 100,000 keys; engine record + mirror; cascades on a replaced split, a removed step and a deleted funnel; import on first serve and mirror-stop convergence; an exposure older than the newest 50,000 events still counts; a retention purge withholds the verdict. Four sabotage witnesses (old window, coverage check, convergence, cascade), each red. `adr0949-legacy-health.test.ts` now runs on real storage; FE `experimentHealth.test.tsx` coverage case (sabotage-witnessed) |
| P2a | branch `feat/0949-p2a-decide-engine` (stacked on #5085) | `adr0949-p2a-decide.test.ts` (route-level): toggle + org scope + closed-world drafts; lock derives 3,841 per arm and the plan hash, then every edit is 409 `plan_locked`; launch through the CMS start, idempotent; CMS legacy verbs refuse a managed experiment; an SRM fixture halts; a real effect is `running` before `minDays` and `winner` after; legacy experiments have no verdict; a funnel step launch writes the pointer and is served; the merge guard keeps the plan. Four sabotage witnesses (plan lock, SRM halt, CMS start guard, merge guard), each red |
| P2b | branch `feat/0949-p2b-experiments-surface-ui` (stacked on P2a) | `adr0949-p2b-surface.test.ts`: the org floor (member writes, non-member refused), lock through the surface, no launch and no salt or tenant on the surface, node map ↔ manifest parity, writers are side-effects, pack pinned. FE `experimentDetail.test.tsx`: live sample size and an outage is not bad input; launch only after a confirm; SRM halt warning and never "significant"; legacy read-only. Six sabotage witnesses (org floor, launch method, salt, launch confirm, sample failure, SRM notice), each red. Pack `feature.experiments.nodes` 1.0.0; side-effect floor 351 → 355, served 276 → 280 (regenerated) |
| P3a | branch `feat/0949-p3a-contact-units` (stacked on P2b, not on the deploy-gated P2c) | `adr0949-p3-run-freeze.test.ts`: stamp ON/OFF and the reserved key; a born-OFF run stays unstamped when forked; **the P3 exit, over the real `:fork` route: after an epoch change the fork gives 400 contacts the source's arms, while a fresh run uses the new weights**; epoch selection; guardrails accepted only on a counted metric and a bad-direction effect halts (`guardrail_breach`). Four sabotage witnesses (derived stamp, reserved key, epoch `at`, guardrail check), each red. Pack `feature.experiments.nodes` 1.1.0 (`split`) |
| P2c A3 | branch `d8/0949-p2c-a3-managed-pointers` | `adr0949-p2c-contract.test.ts` (14 cases): a launched managed experiment stores the pointer and reads back as the experiment through concluded, promoting, promoted, rolled back and abandoned, and the next write keeps the pointer; a draft, or another step's experiment, never stores a pointer; the approval lane publishes a pointer-only funnel; a re-delivered create returns the funnel hydrated. Four sabotage witnesses, each red (legacy-only `storesAsPointer`; any engine row of the step; the approval CAS on the hydrated read; the stored row returned on re-delivery). Funnel/experiment/promotion sweep 45 files / 325 tests |
| P3b | branch `d8/0949-p3b-journey-split` (the 2026-10-20 commit `5d1e43ff6` merged onto main 2026-10-26 by #5254, `f217d9003`) | `adr0949-p3b-journey-split.test.ts`: `assignContactArm` derives the same arm on every pass under the frozen epoch after a re-weight and a stop, writes nothing, and is null for a draft, an unknown epoch or another org; `bucketHoldout` keeps the string holdout byte-identical (and for an `exp:` id with Experiments OFF), assigns engine experiments at the run's frozen instant, requires `orgId` and a journey split, and leaves an unstamped run out; the `journey.split` adapter (contact unit, two content-free arms, `surface_busy`) observes the SAME arm the split routed, a click converts and an open never does, complaint counted after exposure; the split node passes `orgId`. Pack `feature.campaign-journeys.nodes` 1.4.0. **2026-10-26 merge:** the engine split binds its org to the run (`bindJourneyOrg`, `wrong_client` for another client's run); `contactArmAt` reads a ramp epoch's band layout, as `assignAt` does (ADR 0950 P1 had landed); `observe` counts only the experiment's own client (`resolveEnrollmentOrg`), never another client's journey of the same id; the 2026-10-20 cases 3 and 4 were red on their own base (launch needs a locked plan; the node's host check needs `enroll`/`checkEligibility`) and are fixed. Six sabotage witnesses (frozen epoch, toggle check, org binding, open-as-conversion, layout, client filter), each red |
| P4a | branch `feat/0949-p4a-optimize` (stacked on #5108) | `adr0949-p4a-optimize.test.ts`: Thompson weights deterministic for a seed (**the P4 exit**), floor respected, sum 100; epochs `too_soon` / `appended` / `existing` (a fork never re-allocates), stamped strictly after the deciding run's instant; stickiness after the weights move, read-only resolver, cap; subject erasure of first exposures; Optimize results carry no verdict or p-value; a CMS page Optimize experiment serves sticky and a Decide one never writes the store. Five sabotage witnesses (seed, floor, existing, store-first order, eraser), each red. Pack `feature.experiments.nodes` 1.2.0 (`optimize-epoch`); chain pack `core.openwop.workflows.experiments` 1.0.0; side-effect floor 355 → 356, served 280 → 281 |
| P4b | branch `feat/0949-p4b-optimize-ui` (stacked on #5115) | FE: the create form offers Decide or Optimize (a radio group in the field-check register, each kind's help tied by `aria-describedby`); an Optimize experiment gets its settings form (reward, floor, rebalance cadence) and an allocation view in Optimize vocabulary (traffic now, chance it is best, expected loss, labelled model estimates; never a verdict or "significant"), launches without a plan and rebalances on demand. `experimentDetail.test.tsx` (+2 Optimize cases) and `experimentsCreate.test.tsx`, each sabotage-witnessed red. `/ux-review` invoked: one HIGH (option text in the caption register) fixed |
| P2c A1 | #5253 (`7412be26b`, deployed 2026-10-26; supersedes #5102) | `adr0949-p2c-a1-contract.test.ts` (renamed `adr0949-p2c-contract.test.ts` by A2): no CMS mirror write; the sweep imports never-read rows, deletes every row, never resurrects a deleted one and is idempotent; funnel writes store the full copy the rollback target reads; a pointer-only step is hydrated by every read and served publicly; a write over a pointer row succeeds and restores the full copy; a pointer with no engine row is never minted, is dropped on read, and its stop is a 404. Five sabotage witnesses (mirror write, resurrection, stored-row CAS, pointer write, mint guard), each red. The P1a test's mirror case is inverted |
| P2c A2 | #5257 (`d8/0949-p2c-a2-pointer-writes`) | `adr0949-p2c-contract.test.ts`: a legacy split's every write stores the pointer and every read (including the public serve) returns the full experiment; a pre-P1b copy is imported by the read and then stored as a pointer; a copy whose engine row belongs to another step is kept whole; repeated writes over a pointer row succeed; an orphan pointer is never minted, is dropped on read, its stop is a 404, and the next write leaves it out; the promotion receipt CAS stores the pointer; a managed experiment keeps the full copy even after the engine ends it; a step stays linked to an ended experiment, shown as stopped, over a copy that says running. Five sabotage witnesses (identity `dehydrate`, no surface-ref check, `legacy` ignored, copy before link, CAS against the hydrated read), each red |

> **ADDED 2026-12-18 (Campaign Studio EXP-09): a broken split stops the test.**
> The Decide verdict has always called a sample-ratio mismatch `srm_halt`, and
> the results page said "the test is halted". Nothing halted it: the surface
> kept sending visitors into a split known to be broken until a person pressed
> Stop.
>
> `stopBrokenSplits(tenant, org)` now acts on that same verdict. It stops every
> running Decide experiment of one client whose verdict is `srm_halt`, through
> the ordinary `stop` (the surface serves its own content again), and stamps
> `autoStop` on the row with the time, the chi-square, the p-value and the
> units per arm it saw. It leaves alone, and reports: Optimize experiments (the
> split moves by design), legacy tests, plan-less ones, and one being promoted
> (the ADR 0950 recheck rolls a broken stage back). Partial coverage is never
> `srm_halt`, so partial data stops nothing.
>
> It runs as a workflow, not a daemon: node
> `feature.experiments.nodes.split-watch` (pack 1.5.0, `role: side-effect`,
> the org's write floor) and chain `experiments.split-watch` (chain pack
> 1.2.0), which an operator schedules per client with the existing scheduler,
> the same way as `experiments.optimize-loop`. A new always-on scan across
> every tenant was weighed and not built: the demo database's daemons already
> grow per tenant (EVID-4).
>
> Not built: notifying the experiment's owner (the stop is visible on the
> experiment and in the run's output), scheduling it by default for every
> client, and the same watch for legacy page and funnel tests.
>
> > **CORRECTED 2026-12-19 (user decision): hourly for every client, the owner
> > told, notice only by choice.** The paragraph above weighed an always-on scan
> > across tenants and did not build it. The user chose it: a broken split runs
> > for as long as nobody scheduled the chain, and most clients never would.
> >
> > - **The pass** (`features/experiments/splitWatchSweep.ts`, started when the
> >   experiments feature registers): once an hour, one instance wins a per-hour
> >   `claimOnce`, pages through the experiment store 200 rows at a time
> >   (`listRunningDecideClients`), and keeps only clients with a running Decide
> >   experiment that has a plan. A workspace that may not use Experiments
> >   (toggle and plan, `tenantFeatureCheck`) is skipped before any per-client
> >   work. Each remaining client gets the same `stopBrokenSplits` the chain
> >   runs; a failure on one client is logged and the rest are still checked.
> >   `OPENWOP_EXPERIMENTS_SPLIT_WATCH_MS` tunes the interval (floor one minute).
> >   The EVID-4 cost this was rejected for is one paged read of one collection
> >   an hour. The per-client reads happen only where a test is running.
> > - **The client's choice** (`experiments:split-watch`, `GET`/`PUT
> >   …/experiments/orgs/:orgId/split-watch`, read floor / write floor): `stop`
> >   (the default, also for a client that never chose) or `notify`. Under
> >   `notify` the test keeps running, `splitNotice` is stamped on the row once,
> >   and its owner is told once. The chain honours the same choice.
> > - **The owner is told** (notification type `experiments.split-broken`, high
> >   priority, a link to the test) when the watch stops a test or first finds
> >   one under `notify`. Only an owner who can still read the client is told. A
> >   failed notification is logged and never undoes the stop.
> > - The node's description now says this (pack 1.5.1).
> >
> > Still not built: the same watch for legacy page and funnel tests.

## Alternatives weighed

- **Grow `pageExperimentsService` into the engine.** Rejected: cms would own email,
  ad and social experiments, and every other feature would import cms.
- **A third-party engine (GrowthBook, Statsig) behind an adapter.** Mature statistics.
  Rejected for v1: assignment and exposure would leave our replay boundary, and
  Statsig is OpenAI-owned.
- **Bayesian-only.** Rejected: promotion needs an auditable pre-registered error
  guarantee.
- **Overload `run.metadata.featureVariant`.** Rejected: different lifecycles, and a
  run can carry both.

## RFC verdict

**Host extension, no RFC.** Routes live under
`/v1/host/openwop-app/experiments/*`. The run stamp is a host-namespaced metadata key
(`openwop-app.experiments`). No capability is advertised at `/.well-known/openwop`.
If ADR 0962 later exposes experiments to external agents, it rides the existing MCP
server router, which is host work too.

## Open questions

1. **(David)** Should Decide default to a frequentist mSPRT (recommended, auditable)
   or a Bayesian decision rule with a loss threshold?
2. **(David)** Default `fdrQ` 0.10 and `alpha` 0.05: acceptable for agency clients, or
   stricter for regulated categories (0942 risk thresholds)?
3. Can an Optimize experiment graduate into a confirmatory Decide test automatically
   (same arms, new salt), or must a human launch it? Proposed: the agent drafts it, a
   human launches it.
4. CUPED covariates for anonymous visitors are mostly missing. Is pre-period engagement
   from the identity link (ADR 0857) enough, or skip CUPED for `visitor` units in v1?

## Planning rows

**ROADMAP (Campaign Studio program table):**

| Order | Item | Toggle | Depends on | Pack slug | Wire / RFC gate | Status |
|---|---|---|---|---|---|---|
| T3-a | **Unified experimentation engine** ([ADR 0949](docs/adr/0949-unified-experimentation-engine.md)): one model across pages, funnels, ads, email, social; Decide (pre-registered, mSPRT + FDR, CUPED, SRM) vs Optimize (Thompson, floors, no significance); run-start frozen | `experiments` | 0941, 0942, 0236, 0294, 0267, 0099 | `feature.experiments.*` | Host extension | 🔵 Proposed |

**FEATURES "Future features":**

- **Unified experimentation engine (ADR 0949, Proposed)**: one experiment model in
  `host/experiments/` with surface adapters (cms page, funnel step, journey split,
  email, ad set, social post). Decide mode is pre-registered and locked at launch,
  with always-valid sequential stats, BH-FDR, CUPED, SRM halt and guardrails. Optimize
  mode is a Thompson bandit with per-arm floors and never claims significance. MVT is
  full-factorial. Assignment extends `host/variantAssignment.ts` (no second hash) and is
  frozen at run start (ADR 0099). The CRO Analyst narrates; it does not compute.
  Toggle `experiments` (OFF, tenant). Host-ext, no RFC.

## Addition 2026-12-18 — the serve-defaults switch (Campaign Studio RTE-07)

**Decision.** One switch per org returns every public page and funnel to its default
version from the next request. It lives in `host/experiments/serveDefaults.ts`
(`experiments:serve-defaults`, one row per org, no person on it; the actor goes to
the audit chain as `experiment.serve-defaults`).

**Where it acts** (each read is made only where a test or a tag rule exists):

| Serving point | With the switch on |
|---|---|
| `publishing/publishingService.ts`, the public page read | the published page, no variant, no stamp |
| `funnels/funnelsService.ts` `publicFunnelStep` | the step's own page, no stamp |
| `funnels/routes.ts`, the advance | rules keyed on link tags do not fire; outcome rules still do |

**What it does not do.** It changes no experiment row: tests stay running and keep
their plans, epochs and weights, so switching off resumes them with the same
assignments (assignment is a pure function of the visitor key). It does not cover
run-based tests (journey splits, email sends): D3 freezes their assignment per run
for replay, and overriding that would break replay. A test's results have a gap for
the time the switch was on; nothing marks that gap on the results page yet.

**Alternatives weighed.** Stopping every running test: not reversible to the same
state, and it writes N rows. A workspace-wide toggle: a client's incident must not
turn off another client's tests. A cached read: the requirement is "immediate", and
one keyed read per request that already has a test is cheap.

**Failure direction.** A switch that cannot be read answers ON (the default version
is the safe one to show), the ADR 0849 D4 direction.

**Routes.** `GET` and `PUT …/experiments/orgs/:orgId/serve-defaults` (`workspace:read`
and `workspace:write`, behind the `experiments` toggle). Host-extension, no wire.

| Part | Test |
|---|---|
| public page, immediate, both directions, authz, body | `test/cms-page-experiments.test.ts` |
| funnel step split | `test/funnels-phase4.test.ts` |
| funnel tag rule | `test/funnels-phase2.test.ts` |
| cross-tenant | `test/adr1185-iso10-cross-tenant-routes.test.ts` |
| the control | `frontend/.../experiments/__tests__/serveDefaultsSwitch.test.tsx` |

### Addition: the duration estimate can use the page's measured traffic (Campaign Studio EXP-05) — 2026-12-18

EXP-15 estimates how long a plan would take from a daily visitor figure the
author types. For a page, the host already knows that figure.

- **The reading.** `GET …/experiments/:id/traffic` answers the rate of NEW
  visitors on the experiment's page over the last 14 whole UTC days (today is
  left out). A visitor is counted once however often they came back, because a
  test enrols a visitor once. A page first visited inside the window is averaged
  from that day. One decimal, never below 0.1.
- **Who counts.** Page views with a session key, on the page's public addresses
  (`/`, `/pricing`, `/p/<slug>`, `/blog/<slug>`), in the experiment's org. A view
  with no session key is a visitor who did not allow analytics; a page test never
  enrols them, so the figure is the rate the test would actually fill at.
- **Where it lives.** A new optional adapter method, `recentTraffic`. The CMS
  adapter answers from Analytics through `pageVisitorsInWindow`; a surface
  without the method answers `unsupported` (funnel steps, journeys, email).
  The path rule is `cms/pagePath.ts`, a mirror of the site runtime's
  `pageSlugOf`, pinned by the test.
- **Gating.** The same as results: org-scoped, and a page's reading needs
  Analytics (403 otherwise, never a zero).
- **The page** shows the reading under the daily visitors field with a "Use this
  figure" button. It is offered, never applied, never saved with the plan, and
  never blocks the lock.

Not built: a reading for funnel steps and run-based surfaces; a rate for the
plan's conversion (the baseline is still typed); telling the author when the
measured rate later drifts from the figure they planned with.

---

## Addition 2026-12-22 — factorial tests, planned segments, guardrails, overlap and stored outcomes

> Append the text below to `docs/adr/0949-unified-experimentation-engine.md`, after its last
> section. It writes the MVT half of phase P5 and closes the engine gaps found on 2026-12-22.

### Addition 2026-12-22 — phases P6 to P10

Status of this addition: Accepted (2026-12-22, user direction: build all planned work).
Requirements: EXP-10 (R2), EXP-11, EXP-12, EXP-13 (R3), EXP-14 (R4), EXP-18, EXP-20, EXP-22 (R2).

#### What exists, checked on `f3d6e28813` (paths under `backend/typescript/src/`)

| Seam | Where |
|---|---|
| `design.type: 'mvt'` and `Factor`, declared and never read | `host/experiments/types.ts` |
| Arm cap of 8; plan parse, hash, lock, verdict | `host/experiments/decide.ts:24`, `:41`, `:82`, `:125`, `:187` |
| Plan fingerprint check | `host/experiments/decide.ts` |
| mSPRT, BH, SRM, sample size, log-gamma | `host/experiments/stats.ts:169`, `:222`, `:256`, `:364`, `:36` |
| Whole-percent arm weights | `features/experiments/experimentsService.ts:44` `parseArms` |
| Assignment over 10,000 buckets | `host/variantAssignment.ts:51`, `:65` |
| Daily cells: arm × day × metric | `host/experiments/rollup.ts:19`, `:67` |
| Hourly watch that stops broken splits | `features/experiments/splitWatchSweep.ts:36`, `experimentsService.ts:457` |
| Guardrail metrics, only on `journey.split` | `host/experiments/adapters.ts` `supportedMetrics` |
| One-change page versions (PR #7282, ADR-1290) | `features/cms/pageExperimentsService.ts` on that branch |
| Lessons, with outcome won / lost / no clear difference (ADR-1298) | branch `feat/cs-cmp14-lessons` |

#### D7 — A combination is an arm (corrects D2's per-factor bucketing)

D2 said each factor is bucketed with its own salt. **Changed:** a multivariate test has one arm per
combination and one bucket per visitor. Equal cells make the factors orthogonal, which is all the
separate salts were for. Per-factor bucketing also cannot express a fractional design. With one arm
per cell, assignment, stickiness, exposure stamps, the split check and the rollup need no change.

- `MAX_ARMS` stays 8 for `ab` and `abn`. `MAX_CELLS = 16` applies only when `design.type === 'mvt'`.
- 2 to 4 factors, 2 to 4 levels each, at most 16 cells. Level 0 of every factor is the control's.
  Cell 0 is all level 0 and is the control arm. More is a typed 400 that states the cell count.
- Cells are equally weighted. The server derives weights in basis points that sum to 10,000
  (remainder to the first cells); a caller cannot set them. So `Arm.weight` may hold hundredths of a
  percent for `mvt` only. The split check uses the weights as given.
- `Arm.cell?: Record<factorId, levelKey>` names the combination.
- `planHash` adds `design` only when it is `mvt`, so every stored hash stays valid.

**Page surface.** A level is a one-change edit (`{sectionId, fields}`). The server composes each cell
from the published page plus its levels and stores it as one page version of origin `variant`, through
the ADR-1290 function extended to several changes. Two factors may not edit the same field. The page
cap of 6 arms rises to 16 for `mvt` only, and the per-page limit on `variant` versions must exempt
versions a draft or running test uses, as it does today. Funnel steps do not offer it.

**Previews.** Every combination is listed and each opens in `PublicPreviewFrame`. Launch requires
the person to confirm the list, because a combination nobody looked at can contradict itself.

#### D8 — Analysis: effects first, combinations second

All effects are differences in conversion rate, in points. For cells with rate p and n visitors, an
effect is a contrast L = Σ c·p with variance Σ c²·p(1−p)/n, passed to `msprtDifference`. It is
therefore always valid, like every Decide result.

- **Main effect** of a level against level 0: the mean of the cells with it minus the mean of the
  cells with level 0, averaged over the other factors.
- **Two-way interaction**: the difference between the two simple effects (difference of
  differences). Three-way and higher are not estimated; the screen says so.
- **Families.** Benjamini–Hochberg at `fdrQ` runs over the main effects as one family and the
  interactions as another. The screen states both counts. Main effects of a balanced design are
  uncorrelated; levels sharing a reference are positively correlated. BH holds for the first and is
  expected to be conservative for the second; the P6 simulation must confirm it at our cell counts.
- **Reading rule.** When an interaction is called, the main effects of its two factors carry
  "depends on <factor>" and the simple effects are shown. A main effect is never presented alone then.
- **Validity floor.** No effect is called while any cell in its contrast has fewer than 10 converted
  or 10 unconverted visitors. The normal approximation is not trustworthy below that.
- **No winning combination.** Picking the best of 16 cells is a selection effect, so the verdict enum
  gains `effects_ready`, never `winner`, for `mvt`. The result names a **suggested combination**: each
  factor's best called level, else level 0; if an interaction is called, the best cell over those two
  factors. One press drafts an A/B test of it against the control. That test can be promoted. An
  `mvt` row fails promotion gate G1 with `design_not_promotable`.

**Sample size, and a correction to the design page.** With N visitors in total, a two-level main
effect has variance 4p(1−p)/N, the same as an A/B test with N/2 per side, whatever the number of
factors. So:

- Main effects need about the visitors of one A/B test, before the family correction.
- An interaction has variance 16p(1−p)/N, so the same size in points needs about four times as many.
- Halving the combinations does **not** halve the wait for main effects. It halves the versions to
  write and check, and the wait to fill each cell. The design's sentence "testing 4 of the 8 halves
  the wait" is wrong and is replaced by that.

`lockPlan` sizes for the main effects at `min(alpha, fdrQ / number of main effects)` and shows the
interaction figure beside it. `feasibility.ts` then says "Not with this traffic" and proposes the
single factor to test first, as an A/B test.

#### D9 — Fractional designs state what they cannot separate

Two-level factors only. The server owns a closed table; there is no free generator input.

| Factors | Cells | Generator | Resolution | What is mixed |
|---|---|---|---|---|
| 3 | 4 of 8 | C = AB | III | each main effect with a two-way interaction |
| 4 | 8 of 16 | D = ABC | IV | main effects with three-way; AB with CD, AC with BD, AD with BC |

- The defining relation and full alias table are computed from the generator and stored in the locked,
  hashed plan. A unit test multiplies the words and checks the table.
- Every estimate is labelled with its whole alias chain: "Button, or headline and picture together".
  The resolution III design may not report a bare main effect.
- A resolution IV two-way result is shown as a pair and never as one interaction.
- The control must be a cell. The generator's sign is chosen so all-level-0 is in the fraction.
- "Separate these" drafts the complementary half. The two halves run at different times, so they are
  analysed as two blocks: contrasts are taken within each half and then combined by inverse variance.

#### D10 — The split check stops being a repeated fixed-size test

The hourly watch applies a fixed-size chi-square at 0.001 on every pass and stops the test on the
first hit. Repeated looks raise the false-stop rate above 0.001, by an amount nobody has measured.

- `sequentialSrm(observed, weights, alpha)` in `stats.ts`: a Dirichlet–multinomial Bayes factor
  against the planned split, with prior weight 100 spread as planned. Mismatch when it reaches
  1/alpha. This bounds the chance of ever stopping a healthy test at alpha, at any number of looks.
- `decideVerdict` and the watch use the same function. The result adds `method: 'sequential'`.
  `legacyHealth.ts` keeps the chi-square and its label.
- Promotion gate G1 also fails when `planIsIntact` is false (`plan_changed`).

#### D11 — Guardrails for pages and funnels

`cms.page` and `funnel.step` gain `supportedMetrics`. Each is yes or no per visitor and counted from
the first exposure.

| Metric | Yes when | Source | Bad |
|---|---|---|---|
| `refunded` | an order with this visitor key was refunded, in part or whole | orders, `source.visitorKey` (`features/commerce/orderSource.ts:33`) | up |
| `qualified_lead` | the visitor's linked contact got a deal in this client | `contactForSession` and CRM deals | down |
| `slow_page` | the first LCP reading within 30 minutes of exposure is above 2.5 s | `web-vital` events by session key | up |

- Lead quality is per **visitor**, not per lead as the design draws it. Dividing by leads compares two
  groups the variants themselves selected. The screen says "visitors who became an opportunity".
- `refunded` and `qualified_lead` wait: only visitors exposed at least 14 days ago count, and the
  screen shows how many are waiting.
- `slow_page` counts only visitors with a reading. `UnitObservation.metrics` already allows a missing
  key and the cell keeps its own `n`; `ArmTotals` gains `guardrailUnits` so the rate uses it. If the
  share with a reading differs between arms (0.001), it is `not_evaluable`.
- `not_evaluable` never passes promotion gate checks. It is not a breach.
- Commerce and CRM read through host ports registered by those features, so there is no
  feature-to-feature import. An absent feature makes the metric unavailable in the form.
- The hourly watch also checks guardrails and follows the client's own stop or notice-only choice.
  `autoStop.reason` and `splitNotice.reason` gain `guardrail_breach`, with the metric.
- The plan form gets a guardrail editor. **Defect fixed with it:** `planFromForm` in
  `ExperimentDetailPage.tsx` always sends `guardrails: []`, so saving the plan on screen erases
  guardrails set by API.

#### D12 — Planned segments and exploratory ones

- `UnitObservation.slices?: Record<dimension, value>`, read at first exposure: `device`, `country`,
  `source` (first UTM source, else referrer host), `visitorType` (new or returning). Closed list, no
  personal field. Values after the 10 largest fold into `other`.
- Slice cells use the existing store, with an additive `slice?: {dimension, value}` and an id suffix.
  Existing cells keep their ids. `totalsByArm` ignores slice cells unless asked.
- The plan may name up to 2 dimensions and 6 values in total (`plannedSegments`, hashed only when
  present). Those get a verdict with BH over arms × segments, sized at lock time, separately from
  the main verdict.
- Every other breakdown shows rates and ranges, with "For ideas only. This split wasn't planned." It
  has no p-value, no winner mark and no path to promotion. Below 100 visitors per arm a row says "too
  few to show".

#### D13 — Overlapping tests

- **Exclusion group:** `exclusionGroup?: { name, startPct, widthPct }`, whole percents. A visitor's place
  is `bucketOf(unit, orgId + ':' + name, 'experiments-layer-v1', 'sha256-v1')`. A test assigns only
  visitors in its band, then buckets them with its own salt. Others get the published page, unstamped.
- Launch first writes `reservedAt` on the draft, then lists the group. If its band overlaps a running or
  earlier-reserved member it clears the reservation and answers 409 `group_full`, naming it. Only then
  does it start serving, so two launches at once cannot both win. No new store.
- Traffic estimates multiply by the band's width.
- **Warning:** without a group, launch lists this client's other running tests with the share of
  recent visitors they have in common (`pageVisitorsInWindow`). It is a warning: salts are independent,
  so results stay unbiased unless the two changes interact.

#### D14 — Every test keeps its outcome

`outcome?: { kind, arm?, delta?, range?, cellsHash, planIntact, at, final }` on the row. Written on
stop, refreshed by the hourly watch until the 30-day conversion window has passed, then `final`.
`lost` is a called difference in the control's favour. Kinds: won, lost, no clear difference, invalid,
not enough data, effects ready. The list gains an outcome filter and searches name, hypothesis and
change. ADR-1298 owns the lesson; this row links to it and copies nothing.

> **Built 2026-12-25 (P7, first part: D14; EXP-20).** `host/experiments/outcome.ts`; the outcome is
> written on stop and abandon and by the hourly pass. D11 (EXP-10) is the rest of P7 and is open.
> What the code settled:
> - **Refreshed at most once a day, not hourly.** Each look re-reads the test's events. The hourly pass
>   does at most 50, and its starting point moves each hour so failing tests can't hold up the rest.
> - The pass also fills in tests that ended before this shipped, and tests stopped outside the service.
> - **A guardrail breach is a loss** and names the metric. A stopped test that met the plan's days and
>   visitors but got no call is "no clear difference", not "not enough data".
> - **A recorded call is not lost.** If the events are purged, or the test is abandoned, before the
>   outcome is final, the last outcome stays and becomes final. A test abandoned while still running
>   has no call, as D2 says. A later look that finds no visitors at all keeps the outcome too, but
>   doesn't make it final early, because one failed read looks the same.
> - **A promoted test is not judged again.** Its traffic was moved to the winner, which would read as a
>   broken split. It is stored as won, from the promotion's gate record, once the promotion has
>   finished, been stopped or been rolled back. "Won" is about the test. For a rolled-back promotion
>   the list adds "Won the test, then rolled back".
> - A page test's outcome needs Analytics to read, as its results do. Without it the row says so.
>   The routes and workflow runs share one rule (`outcomeAccess.ts`). The run's own `results` call has
>   never had that check; it is older than this change and still open.
> - Optimize and older read-only tests keep no outcome. The list counts them under "No result recorded".
> - The filter and search run in the list, over the rows already loaded, so the route has no new
>   parameter. The link to a lesson waits for ADR-1298.

#### Matrix changes

| # | Change |
|---|---|
| 1, 2 | None. Extends `host/experiments/` and its adapters; rides `experiments`. |
| 3 | `createDraft` accepts `design`, `plannedSegments`, `exclusionGroup`. |
| 4 | `results` output is additive. Pack minor version. |
| 5, 6, 7, 8 | None. Composing page versions keeps `host:members:manage`. |
| 9 | `design`, bands and segments are fixed on the row at launch, and assignment stays pure over the row and `asOf`. Old rows are byte-identical. |
| 10 | Multivariate builder, combination list, effects view, guardrail editor, segment table, outcome filter. |

**RFC verdict:** none; host-extension routes only. **Consent, erasure, export.** No new store. Slices are aggregates without a visitor key. Visitor
rows stay in `experiments:first-exposure`, which has an eraser and exporter. Erased visitors leave the
rollup at the next rebuild; a `final` outcome is an aggregate and stays.

#### Alternatives weighed

- **Logistic model for effects.** Interactions would then be on the odds scale and disagree with every
  other result on the screen. Rejected; the scale is stated instead.
- **Adaptive multivariate tests.** Unequal cells break orthogonality. Refused: `mvt` requires `decide`.

#### Phases, one PR each

| Phase | Scope and files | Accept when | Test to extend, and the break it must catch |
|---|---|---|---|
| P6 | D10, `planIsIntact` in G1. `stats.ts`, `decide.ts`, `gates.ts`, `experimentsService.ts` | Simulated healthy tests checked hourly for 28 days stop at or below 0.1%; the old rate is recorded here | `adr0949-experiment-stats`, `adr0949-p2a-decide`, `adr0950-p0-gates`. Break: threshold 1/alpha → 1/(10·alpha) |
| P7 | D11, D14. `adapters.ts`, `rollup.ts`, cms, funnels, commerce and crm ports, detail page | An API guardrail survives a save on screen; a seeded breach stops or notifies; a lost test is found by filter | `cms-page-experiments`, `adr0949-p1b-funnel-experiments`, FE `experimentDetail`, `experimentListFilters`. Break: use all visitors as the `slow_page` denominator |
| P8 | D12, D13 | Unplanned slice carries no verdict field; two grouped tests share no visitor over 100,000 keys | `adr0949-p2b-surface`, `adr0949-assignment-hash`, FE `resultReading`. Break: skip the band check |
| P9 | D7, D8. After #7282 | Seeded 2×2×2 recovers known effects; false calls at or below `fdrQ` over 2,000 null runs; 16 cells pass the split check; every cell previews | `adr0949-experiment-stats`, `adr0949-decide-power`, `cms-page-experiments`, FE `experimentsCreate`. Break: flip one contrast sign |
| P10 | D9 | Alias tables match a hand-written fixture; no bare main effect at resolution III | `adr0949-experiment-stats`, FE `resultReading`. Break: generator D = AB |

**Overlaps.** adr-pages (`cms/pageExperimentsService.ts`), adr-commerce (refund port), adr-crm (deal
port), adr-forms (`funnels/experimentSurface.ts`). P9 waits for #7282; D14 links to ADR-1298.

#### Open questions, with the default taken

1. Guardrail margins. Default: +2 points for refunds, −2 for opportunities, +5 for slow pages; editable.
2. Is 14 days right for lead quality? Default yes; the plan may set 7 to 60.
3. May someone launch an underpowered multivariate test? Default: yes, with a recorded reason, as D2 says.

---

## Addition 2026-12-22 — adaptive traffic: schedule, comparison group, explanations and context

> Append the text below to `docs/adr/0949-unified-experimentation-engine.md`, after its last
> section and after the "factorial tests" addition. It completes Optimize mode (P4).

### Addition 2026-12-22 — phases P11 to P13

Status of this addition: Accepted (2026-12-22, user direction: build all planned work).
Requirements: RTE-02, RTE-03, RTE-05, RTE-06 (R2), RTE-04 (R3).

#### What exists, checked on `f3d6e28813`

Paths are under `backend/typescript/src/`.

| Seam | Where |
|---|---|
| Seeded Thompson shares with a floor per arm | `host/experiments/stats.ts:481` `thompsonWeights` |
| One idempotent reallocation, keyed by epoch number | `features/experiments/experimentsService.ts:324` `optimizeEpoch` |
| First exposure kept per visitor, erasable | `host/experiments/sticky.ts:55` |
| Epoch in force at an instant | `host/experiments/runFreeze.ts:42`, `:63` |
| Hourly sweep, claimed once per slot across instances | `features/experiments/splitWatchSweep.ts:36` |
| Device class from the user agent; region from the operator's header | `features/analytics/botTraffic.ts:37`, `features/consent/visitorRegion.ts:58` |
| Return everyone to the default (RTE-07, done) | `host/experiments/serveDefaults.ts:72` |

Missing: nothing runs `optimizeEpoch` unless a person presses a button or schedules the chain. There
is no comparison group, no record of why shares moved, and no context.

#### D15 — The schedule starts with the test

The hourly sweep also visits running Optimize tests. `listRunningDecideClients` becomes
`listRunningClients(mode)`. The sweep calls `optimizeEpoch` with `asOf` set to the slot time. The
service's own `too_soon` answer enforces `epochMinutes`, and a repeated slot returns `existing`.

- A client who already scheduled `experiments.optimize-loop` keeps it. Both paths meet at the same
  epoch number and compare-and-swap, so whichever comes second does nothing.
- One failing client is logged and the rest continue.
- `epochMinutes` below 60 is already refused, so hourly is enough.
- While `servingDefaults` is on, no reallocation happens: no one is being assigned.

#### D16 — A comparison group that adaptive traffic never touches

`optimize.comparisonPct`: whole percent, 5 to 50, default 10, required on every new test. A visitor is
in it when `bucketOf(unit, experimentId + ':comparison', salt, 'sha256-v1')` is below
`comparisonPct × 100`. Members are always assigned at the **launch** weights. The rest follow the
current epoch.

- It is fixed for the life of the test, cannot be reduced while running, and has no off setting.
- Membership is a pure function of the row, so it is sticky, needs no store and forks safely.
- Rows without the field behave exactly as today and show "No comparison group".
- The original keeps its floor share in the adaptive group as well.
- `GET …/results` recomputes membership from the unit key while it is being counted. The unit key
  never leaves the observer.

**Learning reads only the adaptive group.** Feeding it the comparison outcomes would make the two
groups dependent and spoil the comparison. The cost is slower learning by about the comparison share.

#### D17 — Is adaptive better than an even split?

Units are randomised between the two groups at a fixed ratio, so the groups can be compared like two
arms, whatever the policy did inside its own.

- Gain = conversion rate of the adaptive group minus that of the comparison group, with the
  always-valid range from `msprtProportions`. Copy: "Likely. 2.9% against 2.6%, not yet certain."
- The adaptive rate is an average over the life of the test, including the time it was still learning.
  The screen says so. It is not a forecast.
- The group split gets its own sequential split check (D10). A mismatch hides the gain.
- **"Better" needs the range to exclude zero.** Otherwise: "Not certain yet".
- Per-arm rates from adaptive traffic are biased when conversion drifts over time, because a
  favoured arm collects more of its visitors on later days. So arm-against-arm rates come from the
  comparison group only. The adaptive shares keep "chance of being best", labelled a model estimate.
- An Optimize test still never declares a winner (D2). Q3 is answered: "Confirm this" drafts a Decide
  test with the leading arm; a person launches it.

**Drift.** Beta–Bernoulli counts pool every epoch. A clear drift makes them stale. Each epoch
reports the comparison group's rate by week, and the explanation says when the last two weeks differ
beyond their ranges. Default: no automatic discounting.

#### D18 — Why shares moved

Each epoch gains an additive `why`: `{ inputs: {arm: {trials, successes}}, probabilityBest,
expectedLoss, floorPct, seed, limited: string[] }`. `limited` lists closed codes: `at_floor`,
`too_few_visitors`, `sticky_cap`. The screen writes the sentence from them; no model is involved.
Example: "B went from 40% to 62%. 41 of 1,020 visitors converted, against 28 of 1,015 for A. A keeps
its 15% minimum." History is the epoch list. It holds counts and no person.

`limited: ['too_few_visitors']` also stops the move: weights stay as they were until every arm has
100 adaptive visitors.

#### D19 — Context, from approved signals only (RTE-04)

`optimize.contextBy?: ContextSignal[]`, at most 2, from the list in ADR 1318 D3:
`device`, `sourceType`, `country`, `visitorType`. Segment, account and every personal field are
refused here, even with consent. At most 12 contexts; the smallest fold into `other`.

- An epoch may carry `byContext: {context: weights}`. A context with fewer than 200 adaptive visitors
  or 20 conversions uses the pooled weights and says so.
- The context is read at first exposure and stored with the assignment, so a visitor who later comes
  back on a phone keeps their version.
- The comparison group ignores context.

**Checked offline before it is switched on.** Turning context on requires a passed check on this
test's own history. No visitor sees anything.

1. Split past days in half. Learn context shares on the first half.
2. Score them on the second half by inverse-probability weighting, against the pooled shares. The
   probability of what each visitor got is known exactly from their group and epoch.
3. Weights are capped at 20, and the report says how much was capped.
4. Pass: at least 1,000 comparison visitors in the scoring half, a positive estimated gain, and a 95%
   lower bound no worse than −10% of the pooled rate. The range is a day-block bootstrap with a
   recorded seed.

The report is stored on the row with its inputs' hash. A failed or missing check is 409
`context_check_required`. No override exists. A change of signals needs a new check.
The pass rule limits harm; it is not evidence of a gain. D17 measures the gain after it starts.

#### Matrix changes

| # | Change |
|---|---|
| 1, 5, 6, 7 | None. |
| 2 | None. Rides `experiments`. |
| 3 | `optimizeEpoch` output gains `why`. |
| 4 | Pack minor version. The optimize-loop chain is unchanged. |
| 8 | Reads `workspace:read`; settings and the context check `workspace:write`; launch as today. |
| 9 | Seeded and keyed by epoch. The sweep is a daemon, not a run. A fork reads the epoch at `asOf`, including `byContext`. |
| 10 | `OptimizePanel.tsx`: comparison group, gain with range, share history with reasons, context check. |

**RFC verdict:** none.

**Consent, tenancy, erasure.** Assignment still needs the visitor key and analytics consent, else the
published page. The first-exposure row gains `context`, a coarse value, covered by its existing eraser
and exporter. All reads are by tenant and org, with a uniform 404.

#### Alternatives weighed

- **Use the original as the comparison.** It answers "better than A", not "better than an even split",
  and its share can shrink to the floor.
- **Simulate the even split from adaptive data.** Possible by weighting, but noisy at low shares. A
  real group is simpler to explain and to check.
- **A linear contextual bandit.** Harder to explain per decision, which RTE-05 requires.

#### Phases, one PR each

| Phase | Scope and files | Accept when | Test to extend, and the break it must catch |
|---|---|---|---|
| P11 | D15, D18. `splitWatchSweep.ts` (renamed job, same file), `store.ts`, `experimentsService.ts`, panel | A launched test reallocates with no person; two instances append one epoch; the sentence matches the stored inputs | `adr0949-p4a-optimize`, `adr0949-p4a-optimize-loop-e2e`. Break: remove the claim and the epoch check |
| P12 | D16, D17 | Over 100,000 keys no comparison member changes arm across 20 epochs; with equal arms and hourly looks the gain is called at most 5% of the time; drifted data does not bias arm rates | `adr0949-p4a-optimize`, `adr0949-p3-run-freeze`. Break: assign comparison members by the current epoch |
| P13 | D19. After ADR 1318 P1 (signal list) | A planted context effect passes; noise passes at most 5% of the time; a refused signal is a typed 400 | `adr0949-p4a-optimize`. Break: learn and score on the same half |

If noise passes P13's check more often than 5%, raise the lower-bound rule until it does not, and
record the value here.

**Overlaps.** adr-pages (none in code), adr-analytics (`sourceType` naming follows ADR 1276).

#### Open questions, with the default taken

1. Comparison share. Default 10%, as the design draws it ("one in ten").
2. May a client remove the comparison group? Default no: the requirement says permanent.
3. The floor. The design shows 15%; the engine's default is 5%. Default: new page tests start at 15%
   when they have at most 4 arms, else 5%.

---

## Addition 2026-12-22 — whole-funnel, other-page, email, journey and API tests, and AI ideas

> Append the text below to `docs/adr/0949-unified-experimentation-engine.md`, after its last
> section and after the "adaptive traffic" addition. It writes the surface and agent half of P5.

### Addition 2026-12-22 — phases P14 to P19

Status of this addition: Accepted (2026-12-22, user direction: build all planned work).
Requirements: EXP-03, EXP-16, EXP-17 (R2), EXP-21, EXP-23 (R3).

#### What exists, checked on `f3d6e28813`

Paths are under `backend/typescript/src/`.

| Seam | Where |
|---|---|
| Surface registry; three surfaces registered | `host/experiments/adapters.ts`; `features/{cms,funnels,campaign-journeys}/experimentSurface.ts` |
| Contact assignment, with no caller | `host/experiments/contactAssign.ts:42` |
| Funnel entry and step serving | `features/funnels/routes.ts`, `funnelsService.ts:1015` |
| Email send, approval pin, send ledger | `features/email/emailService.ts:1268`, `:99`, `:1062` |
| Own-domain pages: prerendered, no visitor key, so **no test or rule is served there** | `features/publishing/routes.ts`, `frontend/react/src/site-runtime/main.ts` |
| Collected events, with erasure | `features/cdp/collectService.ts:139`; reserved prefixes `:50` |
| Scoped keys, and a hook for a feature's own scopes | `features/developer-keys/keyPolicy.ts` `registerMintableScopePattern` |
| `status: 'proposed'`, in the model and never written | `host/experiments/types.ts:10` |
| CRO Analyst agent, told to propose tests in chat, with no experiment tool | `packs/vendor.openwop-app.campaign-studio.agents` |
| One-change versions | ADR-1290, #7282 |

#### D20 — Another page's content (split address)

A page test may use another page of the same client as a version. At draft time the server copies that
page's **published** content into a `variant` version of the tested page, with
`variantOf: { pageId, contentHash }`. Serving, review, results and promotion then need nothing new.

- The visitor stays on the tested address and the canonical address does not change. That avoids a
  redirect that loses the visit's tags and a second page view.
- The copy counts as reviewed when the source page was published through review and the hash matches.
- If the source page changes later, the test keeps the copy and says so.
- An address on another site is refused: we could neither serve nor measure it.

#### D21 — Two whole funnels

Surface `funnel.path`. The ref is the funnel people enter; arm refs are other funnels of the client,
`null` for itself.

- Assigned once, at the entry route, with analytics consent. The answer carries the chosen funnel's own
  slug and steps, and the visitor stays in it because later calls use that slug.
- The entry event carries the stamp. Every later event is joined by visitor key.
- **Outcome:** a paid order from any step of the funnel served, or completing it when it sells
  nothing. The plan fixes which. "Paid" is ADR-1290 D3's set.
- **Revenue per visitor** is reported with a range beside the verdict. It is net of refunds, in one
  currency, and capped per visitor at an amount fixed in the plan so one order cannot decide it. It
  never makes the verdict in this phase. Mixed currencies hide it, with the reason.
- Refused while a step of either funnel is under test, and the reverse (409 `funnel_under_test`).
- Every arm funnel must be published and stay so. An arm that is unpublished stops the test.
- Promotion: a finished test names the better funnel. A person changes the campaign's address. `finalize`
  is not registered, so gate G8 stays not evaluable and the promote chain refuses.

#### D22 — Email

Surface `email.campaign`, unit `contact`. The ref is an email campaign; arm refs are pinned template
versions (`templateId@version`).

- The approval pin gains `arms: [{key, templateId, templateVersion, contentHash}]` and the plan hash.
  The approver sees every version and the shares. Changing any of them makes the approval stale, as a
  template change does now. **Nothing is sent without that approval.**
- The launch epoch is frozen on the campaign at approval. The send loop calls `assignContactArm` for
  each contact with it. A resend or retry gives the same version. If the arm cannot be read, the person
  is retried on the next pass, never sent the default.
- All existing checks stay in front: consent, suppression, frequency, stopped campaign, erased contact.
- **Outcome:** a click by a person, from the engagement store, or a page goal reached after that click.
  Opens are never an outcome. Guardrails: `unsubscribe`, `complaint`, `hard_bounce`.
- The denominator is people the message was sent to. Bounce or suppression after assignment stays in.
- Sending to a test share and then the better version to the rest is ADR 0955's open
  `test-then-winner` chain. It waits for this phase and keeps an approval before the second send.
- With the approval gate off, a tested email still needs one.

**Journeys.** `journey.split` works and only the API can create it. The create form gains it: journey,
split step, two paths, guardrails.

**Ads.** The platform splits the audience, so the engine records and does not assign. That is ADR 0952
with `unit: 'platform'`, and it needs live ad accounts. This addition builds nothing for it.

#### D23 — Apps and servers

Surface `app.custom`, unit `visitor`. The ref is a name the client registers on the draft. Arm refs are
opaque strings the app understands.

| Route under `/host/openwop-app/experiments/orgs/:orgId/app` | Body | Answer |
|---|---|---|
| `POST /assign` | `experimentKey, unitId, mayMeasure` | `arm`, `ref`, `measured` |
| `POST /exposures` | `experimentKey, unitId` | 202 |
| `POST /outcomes` | `experimentKey, unitId, outcomeId` | 202 |

- Key scopes `experiments:assign` and `experiments:report`, registered through the pattern hook. A key
  is bound to its workspace and the org is checked on every call, with a uniform 404. A person's
  session does not get in by these scopes.
- `mayMeasure` is the app's own statement that this unit consented. False or absent returns the control
  with `measured: false` and stores nothing. The host has no consent record for these units, so it
  cannot check, and the guide says that.
- `unitId` must pass `isLinkableSessionKey`, which refuses emails and phone numbers.
- Assigning is not an exposure. Counting starts when the app reports one. The server derives the arm; a
  body that names an arm is a 400.
- Events are `experiment.exposed` and `experiment.outcome` through `collectEvent`, so existing erasure,
  export and retention cover them. The prefix `experiment.` becomes reserved. `outcomeId` dedupes.
- Unknown or stopped test, or `servingDefaults` on: control, `measured: false`.
- Client: one dependency-free file in `clients/experiments-js/`, with a time limit that returns the
  control. It never throws.

#### D24 — Tests and rules on a client's own domain

Own-domain pages are prerendered and shared-cached, so today everyone there sees the published page.
For most live clients that is the site itself.

- After consent, `site-runtime/main.ts` sets a first-party cookie `owp_vk` with the same visitor key:
  `Secure`, `SameSite=Lax`, host-only, 180 days. Withdrawing consent deletes it. It is not a session and
  grants nothing.
- With the cookie, the prerender route passes the key to the same `publicPageBySlug` decision, and
  puts the stamp on the page's script tag for `trackPageview`. A page with no running test or rule is
  byte-identical to today's, with or without the cookie, and stays shareable.
- Some browsers keep a script-set cookie for 7 days only. A returning visitor may then count as new,
  which weakens stickiness equally in every arm. The result screen says so for own-domain tests.
- The server re-checks consent; the cookie alone proves nothing.
- `Vary: Cookie` is not enough if a shared cache sits in front, because the plain page is stored under
  the same address. So while a page has a running test or rule, every response is `private, no-store`.
- The first visit gets the published page and no exposure, because consent comes after it.
- It needs the workspace's `custom-domains.visitor-runtime` toggle. Without it, launching a test on a
  page served by an own domain shows "Visitors on <domain> will not be in this test".

#### D25 — Ideas, ranked, that become drafts

The CRO Analyst gets the three tools matrix row 6 already named, registered in `features/experiments/agentTools.ts`
through `registerFeatureAgentTool`: `openwop:experiments.get-results`, `openwop:experiments.power-calc`
and `openwop:experiments.propose-draft`. Each calls the same service and access helper as its route and
returns empty without an acting user. They are listed in that agent's pack only.

- `propose-draft` writes an experiment with `status: 'proposed'` and `idea: { impact, confidence, effort,
  evidence[] }`. No new store. It cannot lock, launch or stop.
- **Evidence is checked.** Each item is `{ kind, ref, window }` for a page, funnel step, friction
  finding or past test. The server opens it in this client and stores the value it read. An unknown ref
  is a typed error the model may correct once. No evidence, no proposal.
- **The host scores, not the model.** Impact comes from the page's measured visitors times the expected
  lift; effort from the kind of change; confidence from the kinds of evidence, capped at "low" with one
  kind. The model gives reasons in words. The screen shows all three parts and the rule.
- Ideas too small for the traffic say "Not with this traffic", from `feasibility.ts`.
- At most 20 open ideas per client. A repeat for the same page, section and change is refused as
  existing. A past losing test on the same change is shown on the idea (ADR-1298).
- A person presses "Make a draft" (`proposed` → `draft`, `workspace:write`) or "Not now" with a reason
  (`abandoned`). ADR 0951's weekly behaviour review calls the same function; there is one list.
- Asking for ideas opens the one chat with this agent, through `EmbeddedChatPanel`.

#### D26 — AI makes the version, a person compares

`openwop:experiments.propose-variant`: `{ experimentId, changes: [{ sectionId, fields }] }`. It calls
the ADR-1290 function as the acting user, so it needs that user's publish right, and it only accepts
fields the section already has. It never touches the page or its working copy.

- The model reads the page first (`openwop:cms` read tools). Output goes through `validateSections`,
  brand and claims checks. Failure is a typed error with one retry, never a partly applied version.
- The version is marked AI-made, with the run that made it.
- **A person must approve it even where the client has no approval gate.** The screen shows both
  versions side by side at phone and desktop width, with the changed section outlined and the changed
  words listed. Approval records who, when and the content hash. An unapproved AI version cannot be an
  arm: `assertVariantSnapshotReviewed` refuses it.
- Where the client has an approval gate, this goes through that approval and its approvers.
- The maker of the request may approve it only where the client's own page rules allow that.

#### Matrix changes

| # | Change |
|---|---|
| 1 | None new. `email`, `funnels` and `features/experiments` register adapters. |
| 2 | None. `experiments` gates all; the email surface also needs `email`. |
| 3 | `accept` and `propose` operations on the existing surface. No launch operation. |
| 4 | `create-draft` accepts `idea`. Pack minor version. |
| 5 | Four tools, closed schemas generated from the service's own validators and pinned by the parity test. |
| 6 | Same agent; pack version, prompt and eval updated. |
| 7 | Key-authenticated app routes (D23). |
| 8 | As above. Uniform 404. |
| 9 | Email freezes its epoch at approval; a fork re-reads recorded output and sends nothing. |
| 10 | Create form surfaces, ideas list, side-by-side review. |

**RFC verdict:** none. The app routes are host extensions; nothing here is advertised.

#### Alternatives weighed

- **Browser redirect for a split address.** It loses tags and slows one arm only, which biases results.
- **A findings store for ideas.** The `proposed` status already exists for this.
- **Swapping content in the browser on own domains.** It flickers and slows only the changed version.

#### Phases, one PR each

| Phase | Scope | Accept when | Test to extend, and the break it must catch |
|---|---|---|---|
| P14 | D20, journey form. After #7282 | The other page's content is served at the tested address, with one page view | `cms-page-experiments`, FE `experimentsCreate`. Break: copy the working copy, not the published page |
| P15 | D21 | A visitor stays in one funnel through every step; refunds lower revenue | `adr0949-p1b-funnel-experiments`, `funnels-phase4`. Break: re-assign at step 2 |
| P16 | D24 | No response of a tested page is shared-cacheable; an untested page's bytes are unchanged; withdrawal deletes the cookie | `adr1015-site-runtime`, `custom-domains`. Break: leave `public, max-age` on a varied page |
| P17 | D25, D26 | An invented ref is refused; an unapproved AI version cannot launch | `campaign-studio-agent-tools`, `agent-prompt-tool-ids`, agent eval. Break: skip the evidence read |
| P18 | D22 | No send without an approval naming every version; a retry gives the same version | `email-campaign-send`, `adr0949-p3-run-freeze`. Break: read the live epoch during the send |
| P19 | D23 | Wrong scope, other org and email-shaped ids are refused; the arm in a body is refused | `cdp-developer-keys`, `adr1185-iso10-cross-tenant-routes`. Break: accept a session without the scope |

**Overlaps.** adr-pages and adr-platform (own domains), adr-forms (`funnels/routes.ts`), adr-crm
(`emailService.ts`), adr-intel (ideas and findings), adr-ads (platform splits).

#### Open questions, with the default taken

1. Order. Default: P16 first after P14, because it decides whether live clients' sites are tested at all.
2. Email outcome. Default: click.
3. Is a first-party cookie acceptable on client domains? Default yes, only after consent; the privacy
   text on those sites must name it.
