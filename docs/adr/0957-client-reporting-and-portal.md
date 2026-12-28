# ADR 0957 — Client reporting and the client portal

Status: Accepted (P0 implemented 2026-10-20; P1 code on main, security review done 2026-11-19, full gate pending; P2 first slice prepared 2026-11-19, gate pending; P3–P5 open) · **Additions 2026-12-22: accepted, phases open** (one client home; report schedule and link controls; weekly period figures)

Date: 2026-10-19. Program: Campaign Studio (ADRs 0941–0962), Tier 4 — agency scale.
Net-new feature planned with `/feature-refinement`; not a MyndHyve port.
Depends on: 0921 (agency = workspace, client = org), 0924 (version-bound
approval and client portal, **extended, not forked**), 0958 (collaborator
identity and grants), 0934 (shared rate limits), 0942 (the one gate), 0943
(Reporting Analyst agent). Reads from: 0952 (spend versus cap), 0949/0950
(experiments and promotions), 0954 (lead funnel, speed to lead), 0955 (journey
and deliverability), 0956 (attribution). Composes: 0013, 0448 and 0887
(sharing), 0417 (BI metric catalog), 0375/0377 (dashboards).

## Context

Agencies keep clients by showing results. Today that means a monthly deck built
by hand from platform screenshots, or a live Looker Studio link whose numbers
change after the account manager has written the commentary. Clients also need
one place to approve work, read reports and send assets. Without it, approvals
arrive by email, reports by PDF and assets by Drive link.

GoHighLevel and AgencyAnalytics sell white-label dashboards. AI "report
summaries" (HubSpot, AgencyAnalytics) generate prose from a model that can and
does misstate numbers. Nobody freezes the numbers, ties every figure in the
narrative to them, and gates publication behind a named reviewer.

## Boundaries audit (state on `origin/main` at `74d5f18bc`)

Paths are under `backend/typescript/src/` unless they start with `docs/` or
`frontend/`.

- **No client-facing report exists.** The dashboard owns only per-user layout
  intent, keyed `${tenantId}:${subject}`, with no tile data
  (`features/dashboard/dashboardService.ts:1-20, 49-55`). It is not shareable and
  is never frozen.
- **The numbers already exist, with lineage, org-scoped:**
  - `buildAttribution(tenantId, orgId)` (`features/campaign-intel/attribution.ts:128`)
    returns paid rows, web conversions (last click on `utm.campaign`), email
    rollups, `unattributedConversions`, `sharedJoinKeys`, `currencyMixed` and
    `computedAt` (`:101-126`). It never sums platform and web conversions
    (`:20-23`).
  - `kpiSummary(tenantId, orgId?, campaignId?)` (`features/campaign-connectors/performanceService.ts:154`).
  - `engagementStats(tenantId, campaignId)` (`features/email/engagementService.ts:555`).
  - The BI metric catalog (ADR 0417): closed-world `MetricDef`s
    (`features/bi/metricTypes.ts`) evaluated by `runMetric(tenantId, metricId,
    params, viewer)` (`features/bi/biService.ts:225-233`). `viewer: undefined`
    is a system read, unfiltered.
- **The portal is Proposed and not built.** ADR 0924 D5 plans a per-approver
  `ClientApprover` token store and per-package pages. On `origin/main`,
  `approvalPolicy` is the literal `'agency'` (`features/campaign-ops/types.ts:25`,
  `clientService.ts:65`). ADR 0934's shared counters are not on main
  (`host/sharedRateLimit.ts` is absent).
- **Contradiction found.** ADR 0924 D5 says it is "modelled on CRM e-sign", with
  its own hashed token store. But e-sign is itself a **sharing resolver**
  (`sign_request`, `features/sharing/sharingService.ts:581-592`; minted through
  `createLink` at `features/crm/signService.ts:115-116`). ADR 0448 D3 makes
  link-shaped capabilities sharing resolvers, never a parallel store
  (`host/capabilityToken.ts:13-18`). ADR 0958 D3 corrects this, and this ADR
  builds on the correction.
- **Two brands.** `host/brandAssets.ts` is the **host-global** app white-label
  (ADR 0511), the wrong owner for a per-agency report. The org-scoped
  `features/brand` `Brand` (`features/brand/types.ts:202-216`) is the right one:
  the agency's root org kit, or the client org's kit.
- **Scheduling and delivery.** Cron jobs fire through `host/scheduleDaemon.ts`
  (`fireJob`, `:95`) with fire gates (`host/scheduledJobFireGates.ts:32`).
  Transactional email is ADR 0905 D6's hoist. Public-surface rules: ADR 0887
  (re-check on every read, never cache) and ADR 0934 (shared counters).

## Decision

### D1 — A report is a frozen, hashed snapshot of numbers the app already computes

```ts
interface ReportDefinition {             // campaign-ops:report-def, key tenant::orgId::definitionId
  tenantId: string; orgId: string; definitionId: string; title: string;
  campaignIds: string[] | 'all';         // MarketingCampaign ids (ADR 0941)
  sections: Array<{ kind: ReportSectionKind; params: Record<string, string | number> }>;
  period: { kind: 'month' | 'week' | 'custom'; timezone: string };
  schedule?: { cron: string };           // via scheduleDaemon
  brand: 'agency' | 'client' | 'co-brand';
  narrative: boolean;                    // D3
  audience: string[];                    // collaboratorIds (ADR 0958), kind client-stakeholder
  version: number;
}
interface ClientReport {                 // campaign-ops:report, key tenant::orgId::reportId
  tenantId: string; orgId: string; reportId: string; definitionId: string; definitionVersion: number;
  periodStart: string; periodEnd: string;
  snapshot: { metrics: Record<MetricKey, ReportMetric>; tables: Record<string, ReportTable> };
  snapshotHash: string;                  // sha256 of canonicalized snapshot
  narrative?: ReportNarrative;           // D3; absent when disabled or ungrounded
  status: 'draft' | 'in_review' | 'published' | 'withdrawn';
  runId: string; publishedAt?: string; publishedBy?: string;
}
interface ReportMetric { value: number | null; unit: 'count' | 'currency' | 'ratio' | 'duration';
  currency?: string; previous?: number | null;            // same metric, prior period
  lineage: { source: ReportSourceId; computedAt: string; rows?: number; notes?: string[] } }
```

- **`ReportSectionKind` is a closed registry** (`REPORT_SECTION_SOURCES`). Each
  kind maps to an existing computing function and declares the `MetricKey`s it
  emits: `kpi` → `kpiSummary`; `attribution` → `buildAttribution`; `email` →
  `engagementStats`; `spend` → ADR 0952 spend versus cap; `experiments` →
  ADR 0949 results and ADR 0950 decision log; `leads` → ADR 0954 grades,
  routing and time to first touch; `journeys` → ADR 0955 sends and
  deliverability; `bi-metric` → `runMetric` with `orgId` bound. **Reporting adds
  no metric math.** A source that is not built yet is absent from the registry,
  not stubbed.
- Honesty flags carry through unchanged. `currencyMixed` renders as "mixed
  currencies, not summed". `unattributedConversions` and `sharedJoinKeys` render
  as data-quality notes. A `null` value renders "not available", never 0.
- `snapshotHash` binds review, publication and narrative to one set of numbers.
  A re-run that computes different numbers is a new report version. It never
  edits a published one.

> **As built and corrected (2026-10-20, P0, /architect):**
> - **Period honesty.** None of the three P0 sources filters by date:
>   `kpiSummary`, `buildAttribution` and `engagementStats` read all of a
>   client's data. Filtering them would be new metric math in the reporting
>   layer, which this ADR forbids. So a report stores its `periodStart` and
>   `periodEnd`, and every figure's lineage says
>   `all-data-to-computedAt` (shown as "Covers all data up to …, not only
>   this period"). The KPI lineage also carries the source's own data range.
>   Period-filtered sources are a source-side change, made as P5 adds sections.
> - **Sections** are `{kind, key, params}`. `key` is a short identifier that
>   prefixes the section's metric keys (`kpi.spend`, `launch.clicks`). `params`
>   are the kind's own strings: `kpi.campaignId`, which is required when the
>   report names campaigns, so an org-wide total never includes an excluded
>   campaign; and `email.emailCampaignId`. Every campaign and email campaign
>   named must be THIS client's. `engagementStats` is tenant-scoped only, so
>   the email campaign is proven the client's first.
> - **What carries through.** Honesty flags become lineage notes:
>   - mixed or unknown currency, in which case `currency` is left unset;
>   - unreported rows;
>   - shared UTM keys;
>   - "platform and web conversions not summed";
>   - approximate opens;
>   - unenforced unsubscribes.
>
>   `previous` is `null` until prior-period sources exist; it is never 0.
> - **Default periods** are the last complete calendar month or Monday–Sunday
>   week in UTC. The definition's `timezone` is validated and stored, and P1
>   scheduling applies it. `custom` takes explicit dates.
>   **Corrected 2026-12-22 (PR #7330):** the dates are read in the report's own
>   `timezone`, not UTC. In UTC, a Sydney report at 09:00 on the 1st covered the
>   month before last.
> - **Audience.** `audience` is refused (400) until P2. Collaborators are
>   ADR 0958's (PR #5076), and nothing reaches a client before the portal.
> - `snapshotHash` = sha256 of the canonical snapshot (the audit chain's
>   canonicalizer; ADR 0946 P2 moves it to the pure `host/canonicalJson.ts`).
> - **Workflow surface:** `computeReportSnapshot` and `readReportSnapshot`
>   bind the run to the client through campaign-ops' existing
>   `bindRunToClient` (acting person, run stamp, org scope). ADR 0941 D2b's
>   run tag is not on `main` yet. The `compute-snapshot` and
>   `report-snapshot-read` nodes ship with the P1 chain.

### D2 — Generation is a chain, scheduled or on demand

Chain pack `campaign-ops-reporting`, chain `client-report`:

1. `compute-snapshot` (read). Runs every section source for the client and
   period and outputs `{snapshot, snapshotHash}`. Replay serves the recorded
   output, so a replay never recomputes against newer data.
2. `report-narrative` (agent node, Reporting Analyst, ADR 0943). Only when
   `narrative: true`. See D3.
3. `validate-narrative` (pure). See D3.
4. `feature.campaign-orchestration.nodes.autonomy-gate`, ADR 0942 action class
   `report.publish` (ADR 0942 D1).
   Default `approve(role: account-lead)`. The reviewer sees the rendered report
   with every figure linked to its lineage.
5. `publish-report` (side-effect). CAS `in_review → published`, conditioned on
   `snapshotHash`. Mints or refreshes the grant-backed links (D5) and notifies
   the audience (D7).

Schedules use one cron job per definition through `scheduleDaemon`, with a fire
gate that refuses when the toggle or the client is inactive. A definition
change bumps `version`. Scheduled runs pin the version they started with.

> **As built (2026-10-20, P1 steps):**
> - **The steps.** `feature.campaign-ops.nodes` 1.1.0 adds `compute-snapshot`
>   (side-effect, so a replay serves the recorded snapshot), `report-snapshot-read`
>   (read) and `publish-report` (side-effect). They call the surface's
>   `computeReportSnapshot`, `readReportSnapshot` and `publishReport`, which
>   bind the run to the client.
> - **Status.** A report computed by a run goes straight to `in_review`, since
>   the gate is the chain's next step. A manual compute stays `draft` and can
>   never publish.
> - **Publishing.** `publishReport` is a CAS from `in_review` to `published`
>   that requires the stored `snapshotHash` to equal the approved one
>   (`report_snapshot_changed` otherwise). A replayed publish of the same
>   report returns the row.
> - **Scheduling** is one scheduler job per definition, under a reserved
>   job-id prefix:
>   - its `inputs` pin `definitionVersion`;
>   - every edit re-arms it with the new pin, and clearing the schedule
>     removes it;
>   - the cadence is validated before the definition is written;
>   - a run whose pin no longer matches is a typed `report_definition_changed`.
> - **The fire gate** refuses before any run:
>   - `feature-disabled` for either toggle off;
>   - a new skip reason, `client-inactive` (the client paused, archived or
>     gone, or the definition gone), rendered in the schedules UI in 4
>     locales;
>   - `dispatch-error` for a stale pin.
> - **`publish-report` refuses for now** (code review): with no gate yet, a
>   hand-built workflow chaining `compute-snapshot` into `publish-report` would
>   publish unreviewed numbers. So the surface method refuses with
>   `report_publish_unavailable` until the gated chain ships. The CAS above is
>   what the gated chain calls.
> - **The gate step waits.** The `client-report` chain and its ADR 0942
>   `report.publish` gate ship together once 0942 can freeze a policy for a
>   CLIENT-bound run. Today 0942's stamp requires a campaign, and a report
>   covers a client (team-lead decision 2026-10-20: cs-0942 adds an
>   org-scoped freeze). No stand-in or legacy gate ships. Until then a
>   scheduled slot resolves no workflow and records
>   `workflow-unresolved`, and the sub-toggle is OFF by default.

> **Correction (2026-12-22): an edit keeps a pause.** Re-arming on every edit
> also turned a paused schedule back on, even when only the title changed, and
> an edit was the only way to resume one. An edit that leaves the cron and time
> zone alone now moves the pin and keeps the pause; a new cron or time zone
> starts it. The report has its own `schedule/pause` and `schedule/resume`
> routes. Resuming pins the current version and acts for whoever resumed it.

### D3 — The narrative may not contain a number the snapshot does not

```ts
interface ReportNarrative {
  sections: Array<{ heading: string;
    paragraphs: Array<{ text: string; refs: MetricKey[] }> }>;  // text uses {{key}}, {{key|delta}}, {{key|trend}}
  snapshotHash: string; agentRunId: string;
}
```

- **Read before write.** The agent receives the snapshot through
  `feature.campaign-ops.nodes.report-snapshot-read`. That tool output is never
  compacted (it joins `SCHEMA_READ_EXEMPT_TOOLS`, `host/toolResultTransform.ts:99`).
- **Closed-world validator** (`validate-narrative`):
  - Raw `text` outside placeholders may contain **no** digits, currency symbols
    or percent signs (`/[0-9$€£¥%]/`). Spelled-out numbers ("twelve", "double")
    are also refused, from a closed word list in four locales.
  - Every placeholder key must exist in the snapshot and appear in that
    paragraph's `refs`.
  - `|trend` renders "rose", "fell" or "held" **from the data**. The agent may
    not write direction words ("increase", "drop", "up", "down", and their
    locale equivalents) except immediately after a `|delta` or `|trend`
    placeholder whose sign agrees.
  - No claim of cause is allowed without a `refs` entry from an `experiments`
    or `attribution` source.
- A failure gets **one** error-fed repair, then a typed failure,
  `narrative_ungrounded`. The report goes to review **without** a narrative and
  carries a visible note. It never ships a fabricated or placeholder summary.
- Rendering substitutes values from the snapshot at display time, so the
  agent's text cannot drift from the numbers.

### D4 — White label per agency

The report and portal render with the brand that `ReportDefinition.brand`
picks: the agency's **root-org** `Brand` kit, the client org's kit, or both
(co-brand). They are served on the agency's portal domain when ADR 0906 custom
domains (and the unmerged edge-ownership ADR) are configured, and on the app domain otherwise. They never use
`host/brandAssets.ts`. v1 exports to PDF through a print stylesheet; a
server-side PDF renderer is deferred.

### D5 — One client portal: ADR 0924 extended, not forked

The portal is the `campaign-ops-client-portal` surface ADR 0924 introduced. It
grows from one page per package to one place per client stakeholder. The
identity is ADR 0958's `ExternalCollaborator` of kind `client-stakeholder`,
which replaces ADR 0924 D5's separate `ClientApprover` store before that
store is built.

- **Link-only (default).** Each item is a grant-backed sharing resolver:
  `campaign_change_set` (ADR 0924's package page, with its D2 decide-time
  checks unchanged) and `client_report` (a published report). Both re-check the
  grant, the collaborator, the client and the item state on every request.
- **Signed-in (opt-in per client, ADR 0958 Q3).** `/portal/:clientSlug` on the
  ADR 0958 collab router lists, for that stakeholder: pending decisions (the
  approval rows where they are an eligible decider), published reports (newest
  first), open asset requests (D6) and a history of their own decisions.
- Both modes render the same components. Only how the visitor is
  authenticated differs.
- A withdrawn report or a superseded change set goes dark on the next request:
  uniform 404, or ADR 0924's one stale-package 409 page.

### D6 — Asset requests are ADR 0958 intake, shown to the client

A client-facing asset request ("send three lifestyle photos of SKU-12, 1080×1350")
is an ADR 0958 `asset-request` resource with an `upload` grant for the
stakeholder. Uploads land as pending intake (ADR 0958 D5) and become usable only
when the agency accepts them. The portal adds no upload pipeline of its own.

### D7 — Public posture, limits and delivery

- **Rate limits.** ADR 0934 `takeShared` on every portal route: GET fails open
  to the in-process limiter; decision and upload POSTs fail closed. The numbers
  are 0934's (per token, per IP, per client org). **ADR 0934 must ship before
  P2.**
- **No caching, re-check per use** (ADR 0887). Request bodies are capped
  (comment 2,000 characters, decision body 8 KB). The page shows nothing outside
  the item (no navigation to other clients, no workspace chrome).
- **Delivery.** On publish, each audience member gets an email through the
  agency's transactional lane (ADR 0905 D6) with **the link only, no figures**,
  so a forwarded email leaks no numbers. No email connection means no email,
  with an honest "copy link" in the UI.
- **Audit.** Publish, view (count plus `lastViewedAt`, the sharing PUB-7 fields)
  and withdraw are recorded. Views identify the grant, never an anonymous
  visitor.

## Feature evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `features/campaign-ops/reports/` (definitions, reports, section registry, routes) and `features/campaign-ops/portal/` (the extended ADR 0924 surface). `features/sharing/` gains the `client_report` and `campaign_change_set` resolvers. No core edits. |
| 2 | Toggle | New sub-toggle `campaign-ops.client-reports` (default OFF, `bucketUnit: 'tenant'`), an `extraToggleDefaults` entry of `campaign-ops` (ADR 0941 D5 toggle rule; no `dependsOn`, AND-gated in code with `campaign-ops`). The portal stays `campaign-ops-client-portal` (ADR 0924), so there is no second portal toggle. |
| 3 | Workflow surface | `ctx.features.campaignOps.computeReportSnapshot`, `readReportSnapshot`, `publishReport({orgId, reportId, snapshotHash})`. Every method takes `orgId` and checks the run tag (ADR 0941 D2b). |
| 4 | Node pack | `feature.campaign-ops.nodes` gains `compute-snapshot`, `report-snapshot-read`, `validate-narrative` and `publish-report` (side-effect, CAS). Chain pack `campaign-ops-reporting`. |
| 5 | AI chat and envelopes | No envelope. The narrative is a validated node output. Operators can ask about a report in the one chat (deep link `/?agent=<reporting-analyst>`), using the same read tool. |
| 6 | Agent pack | ADR 0943 Reporting Analyst: tools `report-snapshot-read` only. Its prompt states "every number must be a placeholder from the snapshot", and that line is test-pinned against the validator's word lists. |
| 7 | Public surface | Grant-backed sharing resolvers plus the ADR 0958 collab router. Tenant from the grant, uniform 404, ADR 0934 limits, no cache, payload caps. |
| 8 | RBAC | Definitions and manual runs need `workspace:write` on the client org. Publishing goes through the ADR 0942 `report.publish` gate (proposer cannot self-approve, the ADR 0924 D2 rule). Withdrawing needs `host:members:manage` on the client org. |
| 9 | Replay / fork | The snapshot is recorded in node output. Publication is CAS-bound to `snapshotHash`. A fork after `compute-snapshot` reuses it; a fork before recomputes and yields a new report version. Toggle state is not read at replay. |
| 10 | Frontend | A Reports tab in the `/campaign-studio` hub (definitions, history, review view with lineage popovers). **As built (P0):** the internal review view is a lazy **Client reports** section on the campaign-ops operations page (`/campaign-ops`), under the selected client, where the client already is. It lists definitions, computes a draft, and shows each figure with its source and notes in a `<details>` disclosure. Portal pages are standalone with no app chrome, branded per D4, with a print stylesheet. Four locales. Charts follow DESIGN.md tokens. |

## Why this is our advantage

- **Numbers you can trace, words you can trust.** Every figure in the narrative
  is a placeholder bound to a hashed snapshot with lineage. An AI summary
  cannot misstate a number because it cannot write one. AgencyAnalytics and
  HubSpot generate free prose.
- **Replayable reporting.** "What did we tell the client in March, and from
  which data?" is answered by the run: the snapshot, the narrative run and the
  approval.
- **One portal, three jobs.** Approvals (version-bound, ADR 0924), reports and
  asset requests share one identity and grant model per client. Competitors
  split them across a dashboard tool, an approval tool and Drive.
- **Agency control plane.** Per-client brand, audience and schedule inside one
  agency workspace.

## Phased plan

| Phase | Scope | Exit criteria |
|---|---|---|
| P0 | `ReportDefinition`/`ClientReport` stores, `REPORT_SECTION_SOURCES` (`kpi`, `attribution`, `email`), `compute-snapshot`, internal review view | Snapshot numbers equal the source functions; a client-B snapshot is 404 to a client-A-only operator |
| P1 | `client-report` chain with the ADR 0942 gate and `publish-report` CAS; scheduling with fire gates | A changed snapshot cannot publish under an old approval; scheduled runs pin the definition version |
| P2 | `client_report` and `campaign_change_set` resolvers (needs ADR 0958 P1 and ADR 0934); portal link-only mode; emailed link | Revoked grant is dark on the next request; the email contains no figures |
| P3 | Reporting Analyst narrative, validator, repair, `narrative_ungrounded` path | A narrative with a raw digit, an unknown key or a contradicting direction word is refused; a report ships without a narrative rather than with a bad one |
| P4 | Signed-in portal home (needs ADR 0958 P2), asset requests (needs ADR 0958 P3), brand and custom-domain rendering, print stylesheet | Stakeholder sees only their client's items; uploads arrive as pending intake |
| P5 | Further sections as their sources land: `spend` (0952), `experiments` (0949/0950), `leads` (0954), `journeys` (0955), `bi-metric` | Each section is added only once its source exists |

### Implementation record

| Phase | What shipped | Tests |
|---|---|---|
| P0 (2026-10-20) | `features/campaign-ops/reports/` (types, `REPORT_SECTION_SOURCES` with kpi/attribution/email, service, routes); the stores `campaign-ops:report-def` and `campaign-ops:report`; sub-toggle `campaign-ops.client-reports` (OFF, tenant); surface `computeReportSnapshot` / `readReportSnapshot`; the campaign-ops eraser covers definitions and reports; the internal review view (`ClientReportsSection`, lazy, 4 locales). Ratchet: undeclared feature edges 99 → 103. | `test/adr0957-client-reports.test.ts` (8): the snapshot equals the sources verbatim, client B is a uniform 404 (including by id under client A's path), the email org check, closed-world definitions, version bump and stale edit, frozen reports, the sub-toggle, erasure. Sabotage: a transformed figure, an org-less lookup, a dropped email org check and a wrong hash each red a case. `clientReportsSection.test.tsx` (3). |
| P1 steps (2026-10-20) | `feature.campaign-ops.nodes` 1.1.0 (`compute-snapshot`, `report-snapshot-read`, `publish-report`); surface `publishReport`; the publish CAS on `snapshotHash`; one scheduler job per definition with a pinned version, re-armed on every edit; the fire gate and the `client-inactive` skip reason. The chain and gate step follow. | `test/adr0957-p1-report-steps.test.ts` (7). Sabotage: dropping the hash check, the version pin, the client-status check or the re-arm each reds its case. |
| P1 close-out (2026-11-19, **pending gate**) | The `client-report` chain (compute → `autonomy-gate@1.1.0` `report.publish` → publish) and the P1b corrections below were already on main. This step adds the written security review (below) and its one fix: the scheduled-report fire gate now refuses `client-access-lost` when the member the run acts for no longer holds `workspace:write` on the client (new `ScheduleSkipReason`, labelled in the schedules UI in 4 locales). It also adds the two 2026-11-08 KPI controls no file pinned. P1 is marked done only after the parent session's full gate passes. | `test/adr0957-p1-security-review.test.ts` (1), `test/adr0957-kpi-legacy-counts.test.ts` (2), and the skip-reason label case in `SubjectSchedulesPanel.states.test.tsx` (1). The other 2026-11-08 controls were already authored: `adr0957-client-reports.test.ts` (`copies $name revenue reporting counts…`, 3 cases) and `clientReportsSection.test.tsx` (the two `labels source … count` cases, 4 cases). NOT RUN here: this session was edit-only. Red witnesses are named in each file header. |
| P2 slice 1 (2026-11-19, **pending gate**) | The `client_report` sharing resolver and the `client-report` grant kind (system-minted, `view` only); `reports/portalLinks.ts` (send, per-view checks, projection, erasure hooks); `POST …/reports/:reportId/links` (`workspace:write`) and `POST …/reports/:reportId/withdraw` (`host:members:manage`, CAS `published → withdrawn`); the link-only email kind `campaign-ops.client-report-link` (4 locales) through `sendTransactional`; the client's page `PublicClientReportView`, sharing the review view's figures table (`reportFigures.tsx`). Behind `campaign-ops-client-portal` AND `campaign-ops.client-reports`, both off by default. | `test/adr0957-p2-report-links.test.ts` (11), `publicClientReportView.test.tsx` (3). NOT RUN here. |

### P1 security review — 2026-11-19

Read on `origin/main` at `beebfb28b`. Scope: report reads and publication,
the publish CAS, the gate's exact-snapshot binding, scheduling, and erasure.
One defect was found and fixed; the rest held. No test result is claimed here:
this session made no runs.

1. **Tenant and org isolation of reads: held.** Every HTTP route goes through
   `authorizeClient` (a client the caller cannot read is a uniform 404) and then
   the `campaign-ops.client-reports` sub-toggle. Rows are keyed
   `tenant::org::id` and every read re-asserts both fields; the prefix listings
   also filter on exact `orgId`, so an org id containing `::` cannot widen a
   listing. The workflow surface binds every call with `bindRunToClient`: a
   person is required, the run's stamp must name the same client, and that
   person is checked on the client. The review preview writes into the run's
   client org (the 2026-10-28 artifact fix), so a client-B viewer cannot read a
   client-A preview.
2. **Publication and the CAS: held.** `publishReport` (surface) needs a run,
   a report that run computed or inherited through a verified branch
   checkpoint, and the gate check below. The CAS moves only `in_review →
   published` and requires the requested hash, the stored hash and the
   recomputed hash of the stored snapshot to agree. A manual compute is a
   `draft` and can never publish. *Residual, accepted:* a hand-built workflow
   that wires the explicit-input `compute-snapshot` node creates an `in_review`
   report bound to its own run. It can still publish only after an explicit
   approval at a `report.publish` autonomy gate in that run's as-run definition,
   under this client's frozen policy: the same bar as the shipped chain.
3. **The gate's exact-snapshot binding: held.** `findCoveringGrant` compares
   `contentHash` by strict equality; the report predicate further requires the
   as-run gate node (no head-catalog fallback, so a pruned revision fails
   closed), an explicit `approve`/`accept`, not cancelled or cascaded, and the
   enforcement's `policyHash`. `enforceCampaignAction` re-reads the client's live
   mode and status. The stamp keys cannot be forged by a caller:
   `openwop-app.campaignOps` is stripped by `stripCallerAttribution`, and
   `openwop-app.clientReportPeriod` and `orgScopeSubject` are reserved run
   metadata.
4. **Scheduling: one defect, fixed.** There is no system principal: a
   scheduled run is actorless and acts for `orgScopeSubject`, which only
   narrows (ADR 0832 D3) and is reserved on both job and run metadata, under a
   job-id prefix the generic scheduler routes cannot retarget. *Defect (low,
   fail-closed):* the fire gate never asked whether that member still holds
   `workspace:write` on the client. A member demoted on one client but still in
   the workspace is not reached by ADR 0815's removal pause, so every slot
   started a run, spent autonomous-run budget and then failed in compute. The
   gate now refuses first, with the new skip reason `client-access-lost`.
   Witness: `test/adr0957-p1-security-review.test.ts`. *Residual, not fixed:*
   POST/PATCH write the definition before `syncReportSchedule`; if the scheduler
   then refuses, the response is 400 although the definition was saved. The
   cadence is validated before the write, so this needs a scheduler fault.
5. **Erasure: held.** Definitions and reports tombstone `createdBy`,
   `generatedBy` and `publishedBy` under bounded CAS (P2 adds `withdrawnBy`).
   The scheduler's own eraser disables a job whose `orgScopeSubject` is the
   erased person and scrubs the id. Snapshots hold aggregates, not people.

### P2 slice 1 — 2026-11-19 (source prepared, gate pending)

- **`campaign_change_set` already exists, under another name.** ADR 0958 P1
  made ADR 0924's approval link a grant-backed resolver, `campaign_approval`,
  with resource id `${changeSetId}:${grantId}` and the D2 decide-time checks
  unchanged. D5's `campaign_change_set` is that resolver. Nothing new was built
  for it, and a second resolver would be the parallel portal this ADR forbids.
- **`client_report`** is the same shape: one `view` grant per (report,
  stakeholder), resource kind `client-report` (system-minted only), and one
  sharing link `${reportId}:${grantId}`. The recipients are the client's
  existing link-only `client-stakeholder` collaborators (the approvers ADR 0924
  already serves). Every view re-checks: both portal toggles and both report
  toggles on the link's tenant, the client active, the grant live and current
  for the pair, the sending member still holding `workspace:write` on the client,
  and the report `published` with its hash intact. Any failure is the sharing
  lane's uniform 404. Reads take the ADR 0934 shared counter, failing open.
  The projection omits `generatedBy`, `publishedBy`, `runId` and the
  definition id.
- **Withdrawal** is a CAS `published → withdrawn` that keeps the row and
  snapshot and drops the report's links; the resolver and the grant kind's
  `exists` both serve only `published`, so a link is dark even if the drop does
  not finish.
- **The email** goes through `sendTransactional` (ADR 0905 D6), so the brokered
  transport and the email adapter's recipient egress guard (erasure, bounce,
  complaint and manual-hold suppression) apply. No new sender. It carries the
  client's name, the report's title and the link, nothing computed. With no
  email connection or sender, the response says `emailed: false` and returns
  the link for the operator to copy.
- **Erasure:** a sender's erasure tombstones the link record (and so darkens
  it); a stakeholder's erasure or their org's teardown drops their links (the
  ADR 0958 P5 hooks).

**Remaining for P2:** the operator UI (send, copy a link that was not emailed,
withdraw) in `ClientReportsSection`; `audience` on the definition and automatic
delivery on publish (waits on Q2); the toggle description, which still says
nothing reaches a client; a per-grant view audit beyond sharing's per-link view
count (one link is one grant, so the count exists, but no report-level view is
recorded); and the gate run for this slice.

## Alternatives weighed

- **Share the live dashboard.** Rejected. It is a per-user layout with live
  reads (`dashboardService.ts:1-20`), so its numbers change after the commentary
  is written, and it has no client isolation for an outsider.
- **Let the model write the whole report.** Rejected. It breaks the honesty
  invariant (a model's numbers are claims, not data) and cannot pass the D3
  validator by construction.
- **A separate reporting portal beside ADR 0924's approval portal.** Rejected.
  Two external identities, two token lanes, two rate-limit budgets for the same
  client stakeholder.
- **Server-side PDF in v1.** Deferred. It adds a renderer dependency, and the
  print stylesheet covers "send it to my boss".

## RFC verdict

**Host extension, no RFC.** Routes are under `/v1/host/openwop-app/campaign-ops/*`,
`…/public/*` and `…/collab/*`. The approval gate rides the existing interrupt
plus ADR 0942 bridge, with the external-decider constraint of ADR 0958 D4.
Nothing is advertised.

## Open questions

1. **(David)** Default narrative posture: on for new definitions (with the
   validator and review gate), or off until an agency opts in? Proposed: on,
   because the gate and validator make it safe.
2. **(David)** Should a client be able to subscribe a stakeholder who has never
   accepted an invite (link-only by email)? Proposed: yes for link-only mode,
   with a grant expiring at the report's next period plus 30 days.
3. **(David)** Is a server-rendered PDF needed for the YC demo, or is print to
   PDF enough? Proposed: print to PDF.
4. Spelled-out-number word lists need locale review (es, pt-BR, ja); `ja` uses
   numerals in kanji. Owner: the i18n lane.
5. No `/architect` pass has been run yet. Run it before Accepted, together with
   ADR 0958, because the portal's security rests on 0958 D2–D3.

**Proposed defaults (2026-11-19, NOT decided; Q1–Q3 stay with David).** P2
was built only where the default is reversible and off.

- **Q1, narrative.** Recommend **off for new definitions until P3 ships**, then
  revisit. The validator, repair and `narrative_ungrounded` path do not exist
  yet, so "on" would promise a narrative the app cannot produce. The stored
  `narrative` flag already defaults to `false`; nothing in P2 depends on it.
- **Q2, link-only subscribers.** Recommend **yes, link-only, but explicit per
  report**: an operator sends a published report to contacts the agency added
  (the same link-only stakeholders who approve changes), and the grant lasts
  until the report's next period ends plus 30 days (7 to 180). Recommend **not**
  auto-sending on publish until Q2 is decided; `audience` stays refused. P2
  slice 1 implements this behind `campaign-ops-client-portal`, off by default.
  Turning the toggle off darkens every link at its next view.
- **Q3, PDF.** Recommend **print to PDF** for the demo. The public page uses
  standard tables and no app chrome, so the browser print path works;
  the D4 print stylesheet is P4. No server renderer was added.

## Planning rows

**ROADMAP (Campaign Studio program table):**
`| 0957 | **Client reporting and portal** ([ADR 0957](docs/adr/0957-client-reporting-and-portal.md)) | `campaign-ops.client-reports`, `campaign-ops-client-portal` | 0921, 0924, 0958, 0934, 0942, 0943; sections from 0949–0956 | `feature.campaign-ops.nodes`, `campaign-ops-reporting` chain pack | Host extension | 🔵 Proposed (P2 waits on 0958 P1 and 0934) |`

**FEATURES "Future features":**
`- **Client reporting and portal (ADR 0957, Proposed 2026-10-19)** — scheduled, white-labelled client reports that freeze the app's existing metrics (attribution, KPIs, email, then spend, experiments, leads and journeys) into a hashed snapshot with lineage. A Reporting Analyst narrative may cite numbers only as placeholders the validator checks, and nothing is published until a named reviewer passes the ADR 0942 gate. One client portal (ADR 0924 extended) brings together version-bound approvals, published reports and asset requests on the ADR 0958 collaborator model, under ADR 0934 shared limits. Sub-toggle `campaign-ops.client-reports` (OFF, tenant). No RFC.`


### Recovery architecture review and corrections — 2026-10-25 (validation pending)

Track A: this is host application work. The existing campaign-ops owner,
client-org authorization, subject eraser, chain registry and single scheduler
remain the seams. No public portal, second chat, new identity, metric calculator,
raw in-tree WorkflowDefinition, normative wire field or capability is added.
The original implementation record is retained; the P1 review/publish chain
and P2–P5 remain pending at their existing dependency gates.

- Manual drafts stay available. A requested schedule is rejected before saving
  its definition when the report workflow is absent. A previously saved job also
  refuses `workflow-unresolved` before starting a run or spending its budget.
  An installed portable chain registers through the existing chain-backed seam.
  Tests use an explicitly local compute-only chain fixture to test scheduling
  bookkeeping; it is not a shipped report-review/publish chain.
- Sources check the source feature's live access before computing (including a
  named campaign's source). Reports copy existing metrics, with the original
  all-data-to-computedAt lineage; no date-filtered metric claim is introduced.
  Impossible normalized calendar dates and unsupported nested fields refuse.
- A run's report write has a deterministic identity and CAS insert. A lost write
  acknowledgement resumes the same stored snapshot; a manual computation still
  creates a fresh report. Publication checks both the requested fingerprint and
  the stored snapshot's actual fingerprint before its existing status CAS.
- Report author/decider erasure uses bounded CAS to preserve concurrent state
  changes and avoid resurrecting a deleted row. The report form is keyed by
  client org, so a draft or late save refresh cannot cross a client switch.

The recovery adds source-toggle, missing-workflow, lost-acknowledgement, modified
snapshot, invalid-date/closed-field and cross-client UI regressions. They are
not yet run: the ADR0942 canonical train owns the one local heavy-work slot.
Publication still refuses through the exposed surface until the real review
gate and chain are composed; no feature flag, schedule, vendor call or production
configuration was changed by this source recovery.


### Recovery focused qualification — 2026-10-25

The validation-pending notes above describe the preparation stage. The composed
branch now includes qualified main 2f4e6c0ce and all three original branch
histories. Native backend typechecking, pack-surface parity (6 cases), and the
20-file focused suite (270 passing cases, one expected failure) pass. Frontend
lint, the canonical build including CSS/token and bundle gates, test
typechecking, and nine focused suites (67 cases) pass. Entry gzip remains
within the existing 129 kB ceiling (49 bytes headroom); no budget was raised.
The generated floor is 375 / served 332 / unresolved 0, with the same 43
deferred classifications. The measured toggleable dependency ceiling is 113.

Brand, CMS and KB remain always-on substrate; regression fixtures disable
actual toggleable sources, and deleted-collection and revoked-member cases
exercise their live authority checks. A new real-KV fault test also proved
that a proposal CAS with no confirmed winner must refuse, rather than return a
phantom pending proposal; the corrected implementation passes. This does not
complete the later phases listed above. Full canonical CI remains required
before merge, and deployment remains separately queued.


## P1b recovery review — 2026-10-28

The archived `6cd56188c` implementation was untested and based on an old tree.
Its 67-file ancestry includes unrelated already-landed changes; recovery is
limited to the 21-file P1b commit and adapted to current main `002e1ed15`.
The org-scoped freeze is already implemented by
`campaign-ops/autonomyStamp.ts`; no second policy or approval system is added.

**Corrections to the archived publication check:**

- Publication uses `enforceCampaignAction`, including current client mode/status
  and fork floors, followed by the existing `findCoveringGrant`. The chain
  supplies the computed snapshot hash as the gate's `contentHash`.
- Approval must belong to this run, the exact snapshot and frozen policy,
  explicitly say `action: approve`, and name the autonomy gate in the run's
  persisted definition revision. Missing/pruned revisions fail closed. A mutable
  current catalog, null/skip/cancelled resolution or node output is not approval.
  **Correction, 2026-10-28:** the protocol advertises `accept`, which the core
  interrupt owner treats as the spelling equivalent to UI `approve`. Both
  explicit actions must pass the same checks; the original approve-only filter
  caused an accepted real review to fail at publication.
- The report still belongs to the computing run and exact client; the existing
  report CAS rechecks the stored snapshot and its digest at publication.
- Client-policy auto/notify outcomes remain supported. Notices are emitted at
  the publication boundary after the effect, not before it. Portal delivery is
  P2; this phase records internal publication only. UI copy does not promise
  that a client has received anything.
- The existing scheduler, reserved job ownership, run starter, feature route
  authorization, policy freeze, chain loader and produced-variable mechanism
  remain the sole owners. Pack versions advance from current 1.3 to 1.4; the old
  archive's 1.2 would incorrectly downgrade newer client-memory nodes.

**Evidence state:** source prepared, not qualified. The archived fixtures are
being rebuilt around real persisted definition revisions and interrupt events.
Required before merge: canonical backend typecheck and focused tests; witnessed
negative cases for missing/wrong/skip/cancelled approval, wrong snapshot/policy,
wrong run/client, absent revision, archived/preview client and fork; route-level
run-now authorization and real executor approve/reject behavior; reviewer-visible
snapshot/lineage; UI action/error behavior; pack/schema/pin checks; full canonical
CI. No test result is claimed by this source checkpoint. Retain the archive tag
until the replacement is merged and independently verified.

### P1b targeted qualification — 2026-10-28

Real npm 10.9.8 installs completed at root, backend and frontend under Node 22.
The initial backend typecheck exposed the optional chain-edge type; the assertion
now maps an empty fallback and still requires the exact two expected edges. The
first focused run also exposed an obsolete fixture toggle: CMS is always on,
while the KPI source requires `campaign-connectors`. Correcting that setup made
the P0 report and P1 chain suites pass (2 files, 19 cases, 12.12 seconds), followed
by a clean backend typecheck. Original failure logs remain in the coordinator's
state directory alongside `client-report-targeted-r2.log` and
`client-report-typecheck-r1.log`.

These fixtures use real storage and loaded chains, but manually insert run and
interrupt events. They do not prove execution through the real executor or the
reviewer's browser. Route, executor, approval/fork negative witnesses, visible
snapshot/lineage, frontend and full-gate qualification listed above remain owed.

### Approval search correction — 2026-10-28

Five real-storage witnesses exposed a recovery defect: a skipped, empty,
cancelled, cascaded or unrelated-node resolution before a valid review caused
publication to keep refusing. The shared covering-grant search stopped at the
first content/class match, before the report's stricter eligibility checks.

The existing autonomy owner now accepts an optional additional eligibility
predicate and applies it while scanning candidates. Reports bind that predicate
to the pinned definition's review nodes, explicit approval and frozen policy
hash. Earlier invalid responses still cannot publish and no longer hide a later
valid approval. Other callers retain their existing behavior; no second grant
store or event scanner was introduced.

The five new cases failed before the correction (`client-report-grant-r1.log`)
and pass afterwards with the existing report tests (24 cases, two files,
12.45 seconds). The existing autonomy chokepoint suite also passes (23 cases,
10.26 seconds), and backend typecheck passes. The first attempted diagnostic
used an unsupported Vitest option and ran no tests; it is retained separately
as `client-report-grant-r0.log`, not counted as a product failure. These are
focused checks, not full-gate or real-executor qualification.

### HTTP/executor qualification and preview isolation — 2026-10-28

The run-now route now has a real HTTP/executor witness using the loaded chain,
actual compute/gate/publish pack functions and real storage. Both advertised
`accept` and UI `approve` complete after a distinct eligible reviewer responds
through the HTTP interrupt route. Self-review is refused, rejection leaves the
report unpublished, and wrong-client/definition and disabled-feature requests
create no run. The executor's existing immutable gate preview contains the exact
snapshot, digest and source lineage; no new preview store or wire field is needed.

Two failures were reproduced before repair. First, `accept` reached publication
and failed the approve-only check (`client-report-executor-r1.log`). Second, a
workspace viewer seated only in client B could fetch client A's preview content
through the real artifact revision route (`client-report-preview-r0.log`). The
shared artifact writer had put every run output in the workspace-root org.
It now derives the organization from the existing host-written `runClientStamp`,
checks that client's tenant and refuses malformed/conflicting bindings. Inline
outputs and newly minted media use that organization; node output cannot choose
it. Existing artifact access rules then enforce the client boundary. This changes
new writes, not the organization of historical already-persisted artifacts.

Focused checks pass: HTTP report/executor plus artifact/replay-preview suites
(32 cases, four files), and client binding plus existing report chain suites
(29 cases, two files; counts overlap). The legacy missing-chain test now removes
the chain-backed registration explicitly and restores the real chain afterward;
it no longer assumes the shipped report chain is absent. Original red logs are
retained. Browser UX, remaining negative cases and full integrated CI are still
owed; this is a qualified checkpoint, not merge-ready or deployed.

### Additional policy and UI qualification — 2026-10-28

Five additional cases keep a report in review when an approval names a different
policy, the as-run definition revision is absent/pruned, or the client becomes
preview/archived after approval. The real-storage chain suite passes all 19 cases.
Removing only the policy-hash comparison makes its new wrong-policy case fail
(18 controls pass), establishing that the check observes the publication boundary.
The source was restored after this deliberate probe.

Seven frontend component checks pass, including pending acknowledgement,
refusal-and-retry, and switching clients during a pending review start. The old
client's late acknowledgement does not refresh or announce in the new client.
These use a mocked network boundary and do not claim browser or pack-trust-loader
qualification. Backend typecheck passes. Real fork execution, browser validation
and full integrated CI remain owed before the recovery can merge.

### Fork witness preparation — 2026-10-28

The original matrix promises that a fork after computation reuses the frozen
snapshot, while the current publication surface accepts only the computing run.
Two HTTP/executor cases now exercise branch forks before and after computation,
independent review, refusal of the forking caller's self-review, and preservation
of the source snapshot. These cases are prepared but **not yet executed**: CI257
owns this machine's current full-gate slot. They are not evidence of passing fork
behavior. Read their actual failures before changing the authorization boundary;
ancestry alone must never grant publication or borrow the parent's approval.


### Fork computation and publication correction — 2026-10-28

The real HTTP/executor witnesses exposed two independent defects. A branch made
past computation initially failed with `Report not found`: the fork reseeds its
variable bag from inputs, so an earlier produced-variable assignment is absent.
The report chain now supplies report identity, hash and review preview through
recorded compute-output edges. The branch checkpoint already preserves these
outputs; the executor and protocol need no change.

With those inputs restored, publication still refused a branch because the report
was owned by its computing run. The host now admits a branch only when its copied
checkpoint proves that exact report/hash came from the original computation.
Each ancestor hop must preserve tenant, trusted client stamp, workflow identity,
as-run compute-node identity, prefix sequence, source event causation and complete
output payload. Missing/pruned evidence refuses. The walk is bounded to 32 hops
and 10,000 prefix events per hop. Parentage alone is insufficient, and replay
runs do not acquire this branch exception. The original report row and snapshot
remain immutable; the existing publication CAS still checks the stored digest.

The branch must separately obtain its own current-policy approval. A parent's
approval cannot authorize it. Real fork witnesses cover before-compute and
post-compute branches, fresh review, refusal of self-review and source snapshot
preservation. Additional real-storage cases exercise missing/altered copied
outputs, incorrect causation, node and checkpoint, wrong client and replay.
Their fixtures must insert immutable fork lineage at run creation and copy the
parent's frozen policy, exactly as the route does; `updateRun` intentionally does
not change lineage. Browser, pack-trust-loader and full composition CI remain
owed before this recovery can merge. The archive tag stays until verified merge.

Focused evidence: `client-report-fork-r8.log` records 45 passing cases across
the chain/storage and real HTTP/executor files; backend typecheck exits zero.
Removing only the copied event's causation comparison makes the wrong-origin
test fail because publication unexpectedly succeeds. The production source was
restored byte-for-byte; `client-report-fork-negative.json` records both hashes.
Earlier failures remain in the coordinator's state directory, including the two
real behavior defects and the subsequently corrected fixture/type errors.

### P1b loader qualification preparation — 2026-10-28

The real HTTP/executor report tests now load the two vendored node packs through
`loadPackFromManifest`, requiring committed steward digest matches and the actual
pack version/provenance on every compute, review and publish module. This replaces
the test's hand-written outcome adapter and direct registry registration; the
focused delegate tests remain explicitly separate. No trust bypass is enabled.

This source change is prepared but **not yet executed** while Air train 258 owns
the local test slot. The prior 45-case/typecheck result belongs to checkpoint
`5d0a4ccab`; it does not qualify this changed setup. Next run the same executor/fork
cases and a changed-pack-byte negative control, then typecheck and the full gate.
The loader is invoked with the candidate's actual pack path: lazy resolver mount
discovery and browser rendering remain separate qualification obligations.

### P1b loader and browser qualification — 2026-10-28

The preparation paragraph above is superseded by measured results on the rebuild
containing main `db7756980` (integration commit `abb6aa1e0`). All three ADR 0957
backend files passed (55 cases), backend typechecking passed, and the canonical
frontend build passed. Appending one comment byte sequence to the actual vendored
node-pack entry changed its trust classification to untrusted/non-dispatchable
and failed the setup assertion; the original bytes were restored and hash-checked.

The executor test now goes further: it asserts the report packs start unloaded,
then resolves their nodes through the resolver installed by `createApp`, without
calling the loader directly. It checks steward trust, version and the real path
behind the mount. All 17 executor cases passed. Disabling only the resolver's load
made this setup fail with a missing compute module; its source was restored
byte-for-byte. The seven frontend interaction cases also passed.

A local Chromium run served the canonical production bundle against the real
application with ephemeral memory storage, a fixture user and scoped client.
External requests were blocked. The actual “Generate with review” button created
exactly one workflow; its real storage row reached `waiting-approval` and the
report reached `in_review`. No browser page errors were observed. Light and dark
screenshots and ARIA snapshots were inspected; the native theme controls changed
the actual root class and computed text color. This does not qualify production
identity providers, external fonts/SSE, or durable multi-instance storage.

Evidence is retained in the coordinator's `client-report-loader-*`,
`client-report-lazy-*`, `client-report-frontend-*` and
`client-report-browser-r3/` artifacts. Earlier browser fixture attempts are
retained: an invalid `cms` toggle assumption, a guessed button/theme selector,
and an immediate assertion on an asynchronously starting run were corrected in
the fixture. The successful run awaited the real state transition. Its monitor
recorded no signals or remaining owned processes. Full gate and review remain
required before opening the replacement PR or deleting the archive tag.

### Client artifact cleanup correction — 2026-10-28

Source review found that moving a minted media asset into its run's client org
left the older CAS-loss cleanup scoped to the workspace root. Two simultaneous
outputs can both mint before the bookkeeping CAS chooses one; deleting the
losing asset under the wrong org returns false and leaves it in the Library.
The mint now returns its creation org internally, and cleanup uses that exact
scope rather than re-reading a mutable run or assuming the workspace root.

A new witness pauses both writers immediately before their actual storage CAS,
then checks that both return the winner, only one client asset remains, and the
loser's bytes are gone. It is prepared for memory and SQLite adapters. This
source checkpoint is untested while CI261 owns the local gate slot; the focused
run and a deliberate reversion of the cleanup scope are required next. Prior
loader/browser evidence does not establish this concurrency case.

**Focused qualification, 2026-10-28 14:23Z:** both memory and SQLite witnesses
passed at `0bfb48f46`, after integrating main `81a3cd3d6`. Reverting only the
cleanup org to the tenant root made both cases fail because two assets remained
instead of one. Restoring the client org returned both to green; the source was
restored byte-for-byte. Each case uses real competing storage CAS operations and
checks the winning bytes remain while the losing bytes disappear. Evidence:
`client-report-race-verification.json` and its baseline, negative-control and
restored reports in the coordinator's state directory. This is focused storage
evidence; the refreshed branch still requires typechecking and the full gate.


### P1b correction — host-bound report configuration (2026-10-28)

Full preflight266 exposed the new chain adding an unfilled required-parameter
instance to the seeded-chain ratchet. The ceiling remains152. The internal
client-report chain now has zero author-time parameters: run-now and scheduler
launchers pin client, definition version and any custom period on the existing
host-owned campaign-ops run stamp. The surface reads that stored stamp, checks
client membership and the pinned definition version, and rejects conflicting
node inputs. Caller-supplied run inputs cannot replace this configuration.

The compute step emits the resolved client on recorded output ports to the
review and publish nodes, alongside report and snapshot hash. A checkpoint fork
keeps the stored pin and output edges; it still needs its own publication
approval. A generic parameterless copy without a complete trusted report pin
refuses before creating a report. Explicitly configured compute nodes in other
workflows retain their client-bound input contract. This extends the existing
feature surface/run/scheduler seams; no wire, route or storage schema changes.

Prepared checks cover zero unfilled expansion parameters, pinned-period
computation, conflicting node inputs, missing/wrong-tenant pins, stale versions,
real run-now HTTP execution and fork metadata. They are not yet executed: the
Air is running CI267. Focused positives, negative controls, canonical typecheck
and a new full gate are required before merge.

### P1b correction — freeze the default reporting dates (2026-10-28)

Source review found that the preceding host pin froze only an explicit custom
period. A monthly/weekly run dispatched after a calendar boundary, or a branch
forked before compute in a later month, called `resolvePeriod` against execution
time and could report a different window. The 73 passing host-binding checks
qualified explicit dates; they did not cover this default-period path.

Use the existing ADR 0099 run-start contributor to resolve the dates once for
a fresh report chain. `openwop-app.clientReportPeriod` is a reserved host decision
bound to client, definition and version. Run-now and schedule fires share the
same insertion seam. Forks copy the decision; an inherited absence stays absent
and computation refuses. Contributors remain read-only and fail-soft; the report
surface refuses a missing/invalid decision rather than consulting today's clock.
No workflow wire, scheduler timer, authorization grant or public route is added.

Prepared five regressions cover delayed execution, pre-compute branch inheritance,
inherited absence, a mismatched definition and caller metadata stripping. They
are UNRUN while Air268 owns the local gate. Prior 73PASS/5+2negativeRED/restored73
and native typecheck belong to head1e8df26; current source needs fresh checks.

### Frozen-period focused qualification — 2026-10-28 17:21Z

At `d7b341bb3`, five focused suites passed all 78 cases, including the five
calendar/fork regressions above. Restoring execution-time calendar resolution
makes both delayed-dispatch/fork witnesses fail; removing the reserved metadata
key fails its caller-injection witness; allowing derived runs to fill an absent
decision fails its inherited-absence witness. The restored source again passes
78 cases and the canonical native backend typecheck. Original/negative/restored
results are retained in `client-report-period-verification.json` in the release
coordinator state directory. This supersedes the UNRUN note above for those
checks only; the full current-tree gate and merge qualification remain pending.


### Accepted correction — new KPI snapshot availability (2026-11-09)

The earlier “copy figures verbatim” decision keeps source arithmetic authoritative,
but copying its compatible numeric-zero sentinel into a **new** frozen report loses
whether anyone reported the numerator. The existing KPI section adapter now uses
its source's explicit availability counts for these existing nullable fields only:

- `revenue` and `roas`: `reportedRevenueRecordCount === 0` stores `null`.
- `conversions`, `cvr` and `cpa`: `reportedConversionRecordCount === 0` stores `null`.
- The existing platform table's `revenue`, `roas` and `conversions` cells use that
  platform's own corresponding count, never a total or another numerator's count.

A positive count retains the exact source number, including measured zero,
reporting-only subtotals/ratios and zero-spend sentinels. An absent count retains
legacy numeric behavior. A newly computed empty population with explicit count0
stores null for these five metrics; spend/impressions/clicks/CTR/CPC and both
availability count metrics retain their existing source values. Count metadata,
lineage/window notes, units, currency, columns and other table cells remain intact.
This projection adds no sums, ratios, FX, inferred availability or source math.

The existing `ReportMetric.value`/`ReportTable` nullable contract and existing
localized “Not available” UI already represent null. The UI must render the stored
value, not reinterpret old snapshots from sibling counts. No migration, automatic
recompute, hash rewrite or history edit occurs: a new manual compute creates a new
report ID/hash, and historical numeric snapshots remain as originally frozen.
Routes, authorization, scopes, CAS, review/publication and notifications do not
change. This is host-local use of an existing contract, not an OpenWOP wire change
or new RFC. Dashboard/agent/attribution availability limitations remain separate.

The inherited all-totals/platform-copy tests receive an explicit projection-only
oracle correction for the five metrics/three cells above; all unaffected field,
source-math, count, authorization, CAS and hash assertions remain. Five separate
real-HTTP first assertions witness missing Revenue/ROAS/Conversions/CVR/CPA;
measured zero, partial/one-missing-numerator, zero spend, empty/legacy and immutable
GET history controls accompany row-scoped mounted UI tests. These source changes
are authored **NOT RUN**, pending independent source review, guarded focused
qualification and the canonical composed gate. No report/live acceptance follows
from the source proposal or from issue72's separate qualification.

### Correction — KPI revenue availability projection (2026-11-08)

PERF-4 extends the existing KPI source with `reportedRevenueRecordCount` on
both totals and platform rows. The report's explicit projection must copy this
count too: otherwise the source-verbatim contract drops availability metadata,
although the underlying revenue/ROAS numbers are unchanged. Fresh snapshots
store it as a count metric and platform-table column/row value, with the same
source lineage; the report UI uses a localized label. A measured zero revenue
row counts as reported, while null revenue does not. Reporting derives no new
count/math and does not infer availability from spend or revenue truthiness.

Existing frozen snapshots and their hashes are unchanged. New snapshots hash
the additional source field through the existing canonical snapshot hash; older
reports without it continue to render. No report routes, authorization, metric
sentinels, approval/publication rules or workflow wire fields change. The
existing source-totals equality assertion remains intact. Three authored
route-backed null/zero/mixed-platform controls and two report-render controls
extend it; all new checks are NOT RUN at source preparation and require fresh
focused/composed qualification. The original canonical failure is retained,
not classified as a flake or resolved by changing its expectation.


> **Integration correction (2026-11-08, PERF-REVENUE-AVAILABILITY-1).**
> The host KPI projection gains optional `reportedConversionRecordCount` on totals
> and platform rows alongside revenue-reporting counts. Preserve it verbatim as a
> count metric (never currency) and optional platform column through this source,
> with localized “Records reporting conversions” labels. Keep the existing
> every-`kpi.totals`-key parity assertions: dropping an additive count is a real
> composition regression, not an assertion to relax. Undefined legacy platform
> counts remain omitted; missing metric values retain the existing null policy.
> Fresh compute retains existing lineage, snapshot hashing and source values;
> saved snapshots remain immutable. This is metadata propagation, not a claim
> that report Revenue/ROAS/Conversions amounts now format missing data honestly.
> New and strengthened service/HTTP/label controls are authored **NOT RUN**;
> no canonical, deploy or live report qualification follows from source changes.

---

## Addition 2026-12-22 — P4 made concrete: one client home, in the agency's name, usable on a phone

> > Status: Accepted (2026-12-22, user direction: build all planned work).
> Requirements: PLT-05, PLT-19 (R2), PLT-04 (R3).

### Correction to D5

D5 planned a signed-in page at `/portal/:clientSlug`. Since then ADR 0958 and ADR 1099 shipped a signed-in
place for outsiders at `/collab`, with its own grants, sections and project portal. A second address would be
a third portal. **The client home is `/collab`.** Everything else in D5 stands.

### Boundaries audit

| Need | Owner | Evidence |
|---|---|---|
| Who the client is | `ExternalCollaborator`, kind `client-stakeholder`, mode `link-only` or `signed-in` | `backend/typescript/src/host/externalCollaborators.ts:56` |
| Every use re-checked | `checkGrantUse`, `checkGrantLink` | same file `:865`, `:933` |
| "Shared with me" | `GET /collab/shared` | `backend/typescript/src/routes/externalCollaborators.ts:90` |
| Extra sections on a grant | `registerGrantViewSection` and `portalSections` | `host/grantViewSections.ts:55`, `frontend/react/src/features/registry.ts:339` |
| Approve or ask for changes | `decideFromPortal`, then `castApprovalVote` | `features/campaign-ops/portal.ts:617` |
| Published results | `client_report` link | `features/campaign-ops/reports/portalLinks.ts` |
| Change requests | `createRequest`, status machine | `features/campaign-ops/requestService.ts:99` |
| "Needs you" for the agency | campaign attention | `features/campaign-ops/campaignAttention.ts` |
| A brand per org | site brand choice | `host/siteBrand.ts` `getSiteBrandId`, `siteBrandTokenCss` |
| A domain per org | custom domains | `host/customDomains.ts` `isServingDomain`; `middleware/customDomain.ts` |

What blocks a home today: both campaign grant kinds return `null` from `project`, so a signed-in client sees
nothing; `isApprover` accepts link-only people only; a client cannot write a request; and the report view
ignores `ReportDefinition.brand`.

### Decision

#### A1 — Decisions and results appear in `/collab`

- The `change-set` and `client-report` kinds return a real projection to a `signed-in` stakeholder: the same
  payload `approvalShareLoad` and `reportShareLoad` give a link. One loader each, two doors.
- `sendApprovalLinks` and `sendReportLinks` treat a signed-in stakeholder as a recipient. They mint the same
  system grant, and the email links to `/collab/:grantId`.
- `decideFromPortal` is split into "find the approver from the link" and `decideAsApprover(ctx, body)`. The new
  `POST /collab/grants/:grantId/decision` finds the approver from the session through `checkGrantUse` with
  action `decide`, then calls the same function. All its rules carry over: the exact hash, the comment on a
  rejection, the refusal of a member's own address, the rate limits, the stale answer.
- `CollabHomePage` groups what it already lists: **To decide**, **Results**, **Projects and files**, by client.

#### A2 — A client can ask for a change

New grant kind `client-home` (resource id is the client's org id; actions `view` and `comment`), minted when a
stakeholder is invited. A new kind is needed because no existing one names the client itself, and a request
starts before any change set or campaign exists.

- `POST /collab/grants/:grantId/requests { text, campaignId? }` needs `comment`.
- It stores a `ChangeRequest` with the new status `submitted`, no assets,
  `via: { protocol: 'portal', grantId, collaboratorId }` and `createdBy: 'collab:<collaboratorId>'`.
  **No run starts.** Client text reaches no model until a member acts.
- A member opens it from "Needs you", picks the pages it may touch, and accepts or declines with a reason.
  Accepting calls the existing launch path as that member. The text stays marked as outside text.
- The section `campaign-ops.requests` shows the client their own requests as: received, in progress, waiting
  for you, done, declined. It never shows agency notes, questions or run ids.
- The section `campaign-ops.history` shows that person's own past decisions.
- Limits: 10 open requests per person, 2,000 characters, `takeShared` fail closed.

#### A3 — The agency's name on it (PLT-04)

- `presentationFor(tenantId, orgId, brand)` returns name, logo and token CSS. `agency` is the workspace root's
  site brand, `client` is the client org's, `co-brand` is both. Unset means a plain page with the agency's
  name, never the app's own logo passed off as theirs.
- Reports use `ReportDefinition.brand`. Approvals and the home use a new `ClientAccount.presentation`
  (default `agency`).
- Emails set `fromName` to the agency's name. The sending address stays the connected, checked sender.
- Colours go through `siteBrandTokenCss`, which already filters values. The logo is served from the media
  library. No outside address is loaded.
- A print stylesheet for the report page. "Print or save as PDF" uses the browser.

#### A4 — Links on the agency's domain

`CustomDomain` gains `use?: 'site' | 'client-links'` (absent means `site`). On a `client-links` domain the host
guard admits exactly one path, `GET /r/:token`, and answers with a redirect to the app's `/shared/:token`.

- It redirects only when the link belongs to the domain's own workspace. Anything else is the uniform 404.
- `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
- The app, sign-in and cookies never serve on a customer's domain. That rule in `middleware/customDomain.ts`
  is a security boundary and stays. So the client sees the agency's domain in the email and the agency's brand
  on the page, and the app's own address in the bar.
- Sign-in: `/collab/accept/:token` and the sign-in step it leads to show the inviting agency's name and logo,
  read from the invite. A general sign-in page stays the app's, because nothing there proves which agency.

#### A5 — Phone (PLT-19)

Two cases at 360 px in the existing e2e files: a client opens an approval, reads the change and approves it; a
member opens a campaign's overview and results. Both assert that the page does not scroll sideways and that the
decision buttons are at least 44 px high. Fix what they find.

### Matrix

| # | Item | Answer |
|---|---|---|
| 1 | Package | `features/campaign-ops`; small additions to `host/customDomains.ts` and `features/collab` |
| 2 | Toggle | `campaign-ops-client-portal`, `campaign-ops.client-reports`, `campaign-ops.external-collab`; none added |
| 3, 4 | Surface, node pack | none |
| 5, 6 | Chat, agent pack | none; a client's words never start an agent turn here |
| 7 | Public surface | `/shared/:token` as today, plus the redirect |
| 8 | Access | every read and write through `checkGrantUse`; tenant and org come from the grant |
| 9 | Replay | no run is started by a client; a member's accept starts the normal run |
| 10 | Frontend | `CollabPages.tsx`, `PublicApprovalView.tsx`, `PublicClientReportView.tsx`, `OperationsPage.tsx` |

**RFC verdict:** none. Collaborators never appear as a protocol subject (ADR 0958 D4).

**Erasure and export.** `via.collaboratorId`, `createdBy` and the text of a portal request join the campaign-ops
eraser and exporter: erasing the person tombstones the ids and clears the text of requests they wrote.

### Alternatives

- *`/portal/:clientSlug`.* Rejected: a third portal and a guessable client name in an address.
- *Render the whole portal on the client's domain.* Rejected for now: it needs a session cookie there.
- *Let a client request start the planner at once.* Rejected: outside text would spend the agency's credits.

### Phases (each one PR)

| Phase | Accept when | Tests and sabotage |
|---|---|---|
| P4a decisions and results in `/collab` (A1) | a signed-in stakeholder decides from the home; link-only people are unchanged | `adr0958-collab-router.test.ts`, `adr0957-p2-report-links.test.ts`, `collabPages.test.tsx`. Sabotage: skip the hash check on the new door |
| P4b client requests (A2) | a request waits in "Needs you", no run exists until a member accepts, the client sees only their own | `adr0958-collab-router.test.ts`, `adr1099-p4-sections.test.ts`. Sabotage: launch on submit; list the org's requests unfiltered |
| P4c brand and print (A3) | each brand choice shows the right name and logo; a client never sees another client's brand | `adr0957-client-reports.test.ts`, `publicClientReportView.test.tsx`, `publicApprovalView.test.tsx`. Sabotage: read the brand from the request instead of the grant |
| P4d link domain (A4) | only `/r/:token` answers, only for the owner's links | `custom-domain-white-label.test.ts`, `custom-domain-fail-closed.test.ts`. Sabotage: drop the workspace check |
| P4e phone (A5) | both cases pass at 360 px | `frontend/react/e2e/collab.spec.ts`, `viewport.spec.ts`. Sabotage: a fixed 480 px table |

P4a, then P4b. P4c is independent. P4d needs P4c. P4e last.

**Overlaps.** P4c touches the report page that the analytics area may extend. P4b touches `campaignAttention.ts`,
which the core area reads. The Studio shell branch `feat/cs-m3-studio-shell` changes the campaign page P4e measures.

### Open questions, with the default taken

- Turn `campaign-ops.external-collab` on? It stays off until the operator runs the file scanner (ADR 0958 Q2).
  P4a, P4c and P4e work without file uploads.
- Several people at one client: do they see each other's requests? **No.**

---

## Addition: the schedule screen and one-link revocation (ANL-14) — 2026-12-22

Status: Accepted (2026-12-22, user direction: build all planned work)

Requirement: ANL-14 (R2). Owner: `features/campaign-ops/reports`. Page: Reports.

### Boundaries audit (`origin/main` `f3d6e28813`)

| Part | State |
|---|---|
| Schedule on a definition | Built: `ReportDefinition.schedule` (`reports/types.ts:38`), `syncReportSchedule` (`reports/schedule.ts`), `reportFireGate`, armed on create and on `PATCH …/report-definitions/:definitionId` (`reports/routes.ts:68`) |
| The scheduled run | Built: compute, the client's review gate, then publish. A person still approves |
| Send, copy and withdraw | Built in the page: `ClientReportsSection.tsx`, `reportsClient.ts` |
| Schedule in the page | **Missing.** `createDefinition` sends no schedule and nothing calls the PATCH |
| Which links are live | **Missing.** No list route |
| Revoke one link | **Missing.** `dropLink` is private (`reports/portalLinks.ts:127`); only withdrawal and erasure reach it, and withdrawal ends every link |
| Job state | `getJob` (`host/schedulingService.ts`) holds the next fire time and the last skip reason |

### Decision

**S1 — schedule by choice, not by cron text.** The report's settings offer Off, Weekly (day and
hour) and Monthly (day 1 to 28 and hour), in the report's own time zone. The page builds the cron
text; the server stays the validator (`report_schedule_invalid`). A schedule made elsewhere that
does not fit these choices is shown as "Custom" and is kept unless the person changes it.
Saving sends `expectedVersion`; a conflict reloads and says so.

**S2 — say what will happen and what did.** `GET …/report-definitions` adds
`scheduleState` from the job's own fields: `nextFireAt`, `lastRunAt`, `lastSkippedAt` and
`lastSkipReason` (`host/schedulingService.ts:185-240`). A skip has plain words: the
client is paused, the feature is off, or the member who set it no longer has access, with "Set it
again in your name". Text beside the switch: "The report is prepared on this schedule. It goes to
the client after it is approved."

**S3 — links, one by one.** `GET …/reports/:reportId/links` returns the person, sent date and
expiry of each live link. It never returns the address of the link, which is shown once at
sending. `DELETE …/reports/:reportId/links/:collaboratorId` calls the existing `dropLink`. The
next request to that link gets the uniform 404. The other links and the report stay.

### Matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Package | `campaign-ops`; no new store |
| 2 | Toggle | `campaign-ops` with `campaign-ops.client-reports`, and the existing portal sub-toggle for links |
| 3–6 | Surface, nodes, chat, agents | No change |
| 7 | Public surface | No change; the existing link view |
| 8 | RBAC | Schedule and list: `workspace:write`. Revoke: `workspace:write`, the scope that sends. Withdraw stays `host:members:manage` |
| 9 | Replay / fork | The run is pinned to its definition version, as now |
| 10 | Frontend | `ClientReportsSection.tsx`, `reportsClient.ts`, four languages |

RFC verdict: none. Erasure: `eraseReportLinkSenders` and `dropReportLinksOfCollaborator` already
cover the rows. Each revocation is written to the audit chain with the report and person ids.

### Phase (one PR)

| Phase | Files | Accept when | Tests extended | Sabotage |
|---|---|---|---|---|
| P6 | `reports/routes.ts`, `reports/portalLinks.ts`, `ClientReportsSection.tsx`, `reportsClient.ts` | Setting weekly arms one job and turning it off removes it; revoking one of two links ends only that one; the list holds no link address; another org gets 404 | backend `adr0957-client-reports`, `adr0957-p2-report-links`, `adr1185-iso10-cross-tenant-routes`; frontend `clientReportsSection`, `reportSendWithdraw` | Delete only the record and not the sharing row: the revoked link still opens, red |

Alternative weighed: `SubjectSchedulesPanel`. It lists generic jobs by subject and lets people pick
a workflow. Report jobs live under a reserved prefix that the generic routes refuse, so it cannot
edit them. The page reuses its `cadenceLabel` and `LOCAL_TZ` only.

Overlaps: the ADR 0957 addition (one client home) and the ADR 0951 addition P8 also edit the reports folder; INT-11 (weekly
summary) adds a section and should use this schedule, not a second one.

Open question: may a report go out with no approval? Default: no. It contacts a client.

---

## Addition — a weekly client summary (2026-12-22, INT-11)

**Status:** accepted (user direction 2026-12-22: build all planned work). Not built.

### What is true today

Weekly periods, one scheduled job per report, the approval gate and the emailed link work.
Three things stop the report being a weekly summary:

- No section filters by date. Every lineage says `all-data-to-computedAt`
  (`features/campaign-ops/reports/sectionSources.ts`), and `ReportMetric.previous` is
  always null. So "this week" shows all-time totals.
- `SectionContext` carries no period, although `resolvePeriod` (`reportService.ts:209`)
  works it out and the run freezes it.
- P3 (the narrative) is not built.

### Decision

1. **`SectionContext.period { start, end }` and `previous { start, end }`.** `previous` is
   the period of the same length just before. For a calendar month it is the month before.
   `computeSnapshot` takes both from the frozen period, never from the clock.
2. **Each source says whether it can filter.** `REPORT_SECTION_SOURCES[kind].window` is
   `'period'` or `'all-data'`. A period source fills `value` and `previous`, and its
   lineage note is `period:start..end`. An all-data source keeps today's note and leaves
   `previous` null. The page labels each section with its own window. A report never mixes
   the two without saying so.
   - `kpi`: `kpiSummary` gains an optional date window, through the window `listRecords`
     gets in ADR 1304 D4.
   - `attribution`: `buildAttribution` gains the same window on the conversion date.
   - `email`: sends in the period, from the send date on the campaign's stats row.
3. **New sections, only where a source exists:** `spend` (pacing and caps), `experiments`
   (`results`), `leads` (CRM leads in the period) and `actions`. `actions` lists what was
   done and by whom: approved budget changes, launches, pauses and published items, from the
   reallocation plans and the campaign's run index. Names of staff show in the internal
   view. The client view says "your team".
4. **Missing days are said.** When a platform has no synced data for part of the period,
   the metric is kept with the note `days-missing:N`, and `previous` is null if either
   period has gaps. The change is then not shown, because it would be false.
5. **The narrative is D3 as decided**: written by the existing `reporting-analyst` persona
   after reading the snapshot, placeholders instead of digits, direction words only after a
   placeholder whose sign agrees, no cause without an `experiments` or `attribution`
   reference, one repair, then `narrative_ungrounded` and a report without it. It is at most
   three short sections: what happened, what we did, what is next.
6. **Default for a client:** the reports page offers "Weekly summary" as one click. It
   creates an ordinary report definition (week, Monday 08:00 in the client's timezone, through
   the schedule screen of the ADR 0957 addition (report schedule and link controls)) with
   `kpi`, `spend`, `leads` and `actions`. Nothing reaches the client without the approval
   and send steps that exist.

Snapshots already stored keep their hash and their all-data label. New fields are optional.

**Replay:** the period and the snapshot are frozen in the run, so a replay shows the same
figures and publishes nothing. **Erasure:** action rows hold staff ids; the report's
existing eraser covers `createdBy` and gains these. **RFC verdict:** host only.

### Phases (each one PR)

| Phase | Files | Done when | Tests to extend, and the sabotage |
|---|---|---|---|
| W1 | `sectionSources.ts`, `types.ts`, `reportService.ts`, `performanceService.ts`, `attribution.ts`, email stats read | a weekly report equals the seven days' rows, with the change; a gap removes the change | `adr0957-client-reports.test.ts`, `adr0957-p1-report-steps.test.ts`. Ignore the window: red |
| W2 | `spend`, `leads`, `experiments`, `actions`; one-click weekly summary; report view | each section matches its owner's own page; the client view names no staff | the same files, `clientReportsSection.test.tsx`. Show the staff name to the client: red |
| W3 (D3) | `validate-narrative`, narrative node, chain step, analyst prompt and suite | a digit, an unknown key, a wrong direction or an unsupported cause is refused | `adr0957-client-reports.test.ts`, `adr0943-team-pack-suites.test.ts`. Skip the direction check: red |

Order: W1 (after the `listRecords` window lands), W2, W3. Phase letters avoid the P5 that
the ADR 0957 addition (report schedule and link controls) uses.
Overlap: `attribution.ts` with ADR-1296; report page with the reporting area.

### Corrections from building P4c and P6 (2026-12-22, PRs #7329 and #7330)

- The agency brand comes from the workspace-identity setting first. That setting can name a client's brand, so its owner is checked.
- The edit route reset a report's brand when none was sent. Both PRs keep the stored one.
- A link whose sender lost access is listed as "not working", because opening it is already refused.
- Not built: brand colours, the approval page and the client home. Existing reports keep "Your brand" (question 11).

## Addition: delete a report definition (2026-12-26, issue 6235)

`DELETE …/clients/:orgId/report-definitions/:definitionId`, under `workspace:write` like
create and edit. Until now a definition could never be removed.

- **Issued reports stay.** A report holds its own title, period and frozen figures and never
  reads its definition again, so published and withdrawn reports keep their rows and
  published ones keep their client links. The screen lists them under "Reports from deleted
  definitions".
- **A report in review stays too**, and can still be approved and published.
- **Drafts go with it.** They were never issued, and without a definition they can be
  neither recomputed nor sent for review.
- **The schedule goes first**, so a failed delete can be retried and never leaves a job
  behind. A run already started fails at its compute step with "Report definition not found".
- **Nothing refuses a delete because reports exist.** An edit that lands in between is a
  409. Audited as `campaign-ops.report.definition.deleted`.
