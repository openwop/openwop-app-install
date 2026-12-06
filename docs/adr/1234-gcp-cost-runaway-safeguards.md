# ADR 1234 — GCP cost runaway: diagnosis and safeguards

Status: Accepted

Date: 2026-12-04. Decided by the user in session openwop-app-87 ("We need a full
diagnosis of what went wrong … and put safeguards in place so that never happens
again"; budgets, cost export and the cost cuts approved the same day).

## What happened

On 2026-12-01 the user's card was charged about $1,070 by six Google Cloud billing
accounts. The largest charge, $727.86, came from the account that pays for
`myndhyve-prod`.

### Cause 1: six warm test revisions, May 7 → December 4 (~$3,500–4,000)

`workflow-runtime-conformance` in `myndhyve-prod` is a test service. On
2026-05-07 it was deployed several times by hand (`gcloud run deploy`, no agent
tag in the audit log), each revision with its own tag (`debug-fc`,
`canary-1651`, `r11-canary`, `canary-1744`, `canary-1754`, `r18-canary`) and
`minScale 1`. The service template had 2 vCPU and CPU always allocated
(`cpu-throttling: false`).

**A tagged revision is routable, so Cloud Run keeps that revision's own min
instances warm, even at 0% traffic.** Six tags × one instance × 2 vCPU = 12
vCPU billed around the clock.

On 2026-06-02 a Claude Code session removed `minScale` from the serving
revision (`gcloud run services update`, audit log `agent-name/claude_code`)
and left the six tags in place. That looked like the fix, and the cost went on.

MEASURED (billing report, account `Firebase Payment`, both myndhyve projects):

| Month | Cost |
|---|---|
| April | $24 |
| May | $1,124 |
| June–November | $618, $637, $638, $644, $686, $728 |

November: $668 of $728 was SKU "Services CPU (Instance-based billing)",
37.6 M vCPU-seconds, about 13 vCPU continuously. Per-service
`run.googleapis.com/container/billable_instance_time` over 3 days: the
conformance service averaged **6.00 instances**, the live backend 1.00. Request
count for the conformance service over 30 days: **zero**.

Fixed 2026-12-04 22:27Z (user-approved): `update-traffic --remove-tags` for all
six. Google marked the revisions Retired and the instances stopped. The
revisions are kept, so any one can be re-tagged.

### Cause 2: CI on Google's build servers, November (~$280)

`decktalk-prod` ran ~570 Cloud Build jobs in November on `E2_HIGHCPU_8`
across us-central1, us-east1 and us-east4. They were validation, full-gate and
film-rehearsal jobs (tags `decktalk-validation`, `full-gate-native`,
`film-rehearsal-full`, …), plus about 124 untagged builds of ~66 minutes each.
That came to ~139k build-minutes and $280 of DeckTalk's $385 in November. It
stopped around 2026-11-27/28, when ADR 1166 moved CI to local machines. Only
deploy builds have run since (1–2 a day).

### Why nothing caught it for seven months

1. **The budgets were alerts at the wrong size.** The account had three $100
   monthly budgets, email-only, at 50/90/100% of current spend. Real spend was
   $620–$730, so they crossed every threshold every month. An alert that always
   fires is noise, and nothing acted on it. A budget never stops spending by
   itself.
2. **No cost export, no anomaly check.** Costs were visible only to someone
   who opened the billing console.
3. **No check looks at tagged warm revisions outside the openwop-app deploy
   path.** `scripts/preflight-deploy.sh` already refuses leftover tags (Gate 5b,
   ADR 0866) and counts tagged idle instances against the Postgres budget (Gate
   5). It guards `openwop-app-backend` only. The leaking service was deployed by
   hand in another project.
4. **The June fix fixed the visible revision.** Nobody checked billable instance
   time afterwards, so "removed minScale" was never verified against the bill.

### Not causes (checked)

- The live MyndHyve backend and database in `myndhyve-prod` serve myndhyve.ai
  (~4,100 requests a week). They are production, not duplicates.
- The `openwop-ci-gate` VM ran in short bursts on 2026-11-01..11 and has been
  stopped since. It has its own budget kill switch (ADR 0863 D9).
- About 200 Cloud Functions in `myndhyve-prod` scale to zero (no billable
  instances in 3 days).
- The Gemini API projects: $3.71 over October–December.

## Decision

Safeguards in three layers: something that **looks every day**, budgets that
**mean something**, and the data to **explain** a spike.

### D1 — the cost sentinel (`scripts/cost-sentinel/`)

A daily read-only scan of every project on both Google logins. Each rule names
a shape that bills while nobody looks:

| Rule | Shape | Level |
|---|---|---|
| `idle-warm-revision` | a tagged revision with `minScale > 0` and 0% traffic (this incident) | FAIL |
| `idle-burner` | ≥ 0.5 billable instances on average with ≤ 10 requests in 7 days | FAIL |
| `over-capacity` | billable vCPU above the project's always-on allowlist (unlisted → FAIL, over → WARN) | FAIL/WARN |
| `build-minutes` | Cloud Build minutes in 24 h (warn ≥ 120, fail ≥ 600) | WARN/FAIL |
| `running-vm` | a RUNNING VM not on the allowlist | FAIL |
| `sql-tier-drift` / `sql-unlisted` | a Cloud SQL tier different from the allowlist | WARN |
| `unreadable` | an API the sentinel could not read | WARN (never a silent "clean") |

Each finding prints the exact fix command. `--bus` posts a note on the release
bus, and the exit code is 1 on any FAIL. The rules are pure functions
(`checks.mjs`) tested with the incident's real shape
(`scripts/test-cost-sentinel.mjs`). The collector (`collect.mjs`) uses REST
with a bearer token: gcloud locally, the metadata server in the cloud.

The real config lists other products' project ids, so it is gitignored
(`scripts/cost-sentinel/config.json`; `config.example.json` is the template).
The allowlist is the expected steady state. Change it in the same step as an
intended capacity change, the way `deploy.env`'s `OPENWOP_PG_MAX_CONNECTIONS`
must track `SHOW max_connections`.

MEASURED, first live run 2026-12-04 ~23:20Z over 18 projects: it reported
exactly the conformance service (5.98 instances, 4 requests in 7 days; 11.95
vCPU against an allowlist of 0). The 7-day window still covered the days
before the fix. It found nothing else.

### D2 — budgets sized to real spend, alerting on forecast

Every open billing account has one "cost guard (ADR 1234)" budget at about
1.2× its expected monthly spend. Thresholds: 50/90/100% of current spend, plus
**100% and 150% of forecasted spend**. A forecast alert fires within days of a
runaway, instead of after the month closes. Budgets set 2026-12-04:

| Billing account | Budget |
|---|---|
| myndhyve (Firebase Payment, admin login) | $250 |
| openwop-dev and others (My Billing Account) | $275 |
| Book AI | $50 (resized) |
| DeckTalk + KickTodo + PracticeMatch (second login) | $175 (new) |
| CasaVoga (second login) | $100 (new) |
| Chase CC (second login) | $25 (new) |

The old $100 budgets that fired every month were the ones resized. A budget
that fires every month is worse than none.

### D3 — cost export to BigQuery

Standard usage-cost export is on for five accounts:

- myndhyve → `myndhyve-prod.billing_export`
- openwop-dev → `openwop-dev.billing_export`
- Book AI → `bookai-prod.billing_export`
- DeckTalk → `decktalk-prod.billing_export`
- CasaVoga → `casavoga-prod.billing_export`

Chase CC is skipped (cents a month). The next spike can be explained with a
query instead of a console session.

### D4 — capacity cuts made the same day (user-approved)

- `openwop-dev` `openwop-app-backend`: 2 → 1 vCPU, through `update-env.sh`
  (revision 01339-fpw, same commit `f0682fdf1`, readiness 200). October
  measured 0.13–0.19 of a core.
- `decktalk-postgres`, `kicktodo-pg`, `casavoga-pg`: `db-custom-1-3840` →
  `db-g1-small` (max_connections 50). Each app's pool 4 × maxScale 5 = 20 fits
  Gate 5's arithmetic. Each restart took 5–6 minutes, and readiness was 200
  after. Those repos' `deploy.env` must now say
  `OPENWOP_PG_MAX_CONNECTIONS=50`.

## Alternatives weighed

- **Budget Pub/Sub kill switches on every project** (the ADR 0863 D9 pattern).
  Rejected as the default: a budget sees the whole project, and the only safe
  automatic action is on something disposable. That is why D9 stops one CI VM
  and nothing else. Automatically scaling a production backend to zero is an
  outage. Kept for disposable resources only.
- **Organisation policy forbidding `minScale` on tagged revisions.** No such
  constraint exists, and the projects span two organisations.
- **Billing anomaly detection alone.** Google's anomaly page only alerts
  against history. A leak present from the first day (May 7) *is* the history.
  The allowlist rule does not depend on history.

## Phases

| Phase | What | State |
|---|---|---|
| P0 | Remove the six tags; cuts in D4 | **done 2026-12-04** |
| P1 | Sentinel script + tests; budgets (D2); export (D3) | **done 2026-12-04** (this PR + console) |
| P2 | Daily Cloud Run job `cost-sentinel` (openwop-dev, us-central1) + Cloud Scheduler `cost-sentinel-daily` at 13:00Z, as `cost-sentinel@openwop-dev` with read-only roles (`run.viewer`, `monitoring.viewer`, `cloudbuild.builds.viewer`, `compute.viewer`, `cloudsql.viewer`) on all 16 projects in both organisations, `secretAccessor` on the config secret and `storage.objectCreator` on the bus bucket | **done 2026-12-05** (user yes) |
| P3 | Each repo that deploys by hand (myndhyve, decktalk, kicktodo, casavoga, bookai) adopts the tag rule: a tagged probe revision is untagged in the same step, or deployed with `minScale 0`. | per repo, via their coordinators |

### P2 operating notes

- The config lives in Secret Manager as `cost-sentinel-config` (openwop-dev).
  After an intended capacity change, update the local `config.json` and add a
  new secret version (`gcloud secrets versions add cost-sentinel-config
  --data-file=…`). The job reads `latest`.
- A run with any FAIL exits 1 (the execution shows as failed) and posts a note
  to `*` on the bus. A clean run posts nothing.
- MEASURED, first cloud run (`cost-sentinel-6p2xv`, 2026-12-05 01:59Z): it read
  all 16 projects without an `unreadable` warning, reported only the
  conformance service (its 7-day window still covers the days before the
  fix), and posted `events/20261205T015931Z-cost-sentinel-07b2d4.json`. That
  finding ages out of the window by about 2026-12-12.
- A new project needs the five roles granted to the service account and a
  config entry. Without them, the sentinel reports it as `unreadable`.

## Open questions

- [x] Email on a failed daily run: **yes, both of the user's addresses** (user, 2026-12-05). Alert policy "Cost sentinel found a cost problem (ADR 1234)" in openwop-dev fires on `run.googleapis.com/job/completed_execution_count{result=failed}` for job `cost-sentinel` > 0 in an hour, emails two notification channels, and closes itself after 24 h.
- [ ] Should `workflow-runtime-conformance` (zero requests in 30 days) be
  deleted outright? It is kept for now; its revisions can be re-tagged.
