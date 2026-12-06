# ADR 1167 — Data Health: one report for the operator, read by a page and a script

Status: Accepted (2026-11-27). Implemented in the PR that carries this ADR:
backend, script and page.

`GET /host/openwop-app/data-health` returns a report of how this install's data
layer stands against the Data A+ plan, as far as the app itself can observe.
The superadmin page and `scripts/doctor.mjs` both render that one report. A
superadmin can pause and resume background data conversions. Host-extension
only: no wire change, no RFC. Data A+ plan WS0 (task WL-3).

## Context

Operators run this app on their own infrastructure. The Data A+ plan asks them
to do things only they can do: configure object storage, keep the secret-wrapping
key, rehearse a restore, and wait for a data conversion to finish before an
upgrade that requires it. Nothing told them where they stood. Conversion
progress (ADR 1164) was visible only in logs.

## Decision

### D1 — One service, two readers

`features/data-health/service.ts` `buildDataHealthReport` is the only place the
report is built. The route returns it; `scripts/doctor.mjs` fetches the route
and prints it. The page will render the same JSON. They cannot disagree.

### D2 — A check may say `ok` only for what the process can observe

Each check has a status:

| Status | Meaning |
|---|---|
| `ok` | Observed, and fine. |
| `attention` | Observed, and the operator should act. Carries an `action`. |
| `unknown` | **Not observable from inside the app.** Carries what to run instead. |
| `info` | Observed, no action needed (a conversion in progress, a default in effect). |

Backups, point-in-time recovery and a standby are properties of the operator's
database service. The app cannot see them. That check is permanently `unknown`
and points at `scripts/restore-drill.sh`. It never turns green. A green tick the
app could not back would be worse than no page.

> **UPDATED 2026-12-03 (ADR 1218 D4):** an operator may report a backup time or a drill
> result to `POST /host/openwop-app/data-health/recovery-observations`. The `backups`
> check then reads `info` or `attention` from that report. It still never reads `ok`: a
> report is the operator's statement, not an observation.

### D3 — Checks

Database kind; backups (always `unknown`); object storage; secret-wrapping key;
run-history retention; data conversions (paused, failing, running, done); media
placement. With `?deep=true`, two more that scan a table or namespace: records
still missing a tenant key (ADR 1165) and media files still in the database
(ADR 1168). The report also carries install provenance (ADR 1164) and a
`profile`: `production` when the install has Postgres, a durable object store
and a KMS key, else `evaluation`.

> **UPDATED 2026-12-03 (ADR 1217 D3, ADR 1218 D4):** two additions to the checks.
> (ADR 1217 D3) A new check, `undeclared-collections`: `ok` at zero, otherwise `info` with the
> names. (ADR 1218 D4) `backups` gains the codes `reported-fresh`, `reported-stale`,
> `drill-overdue` and `drill-failed`.

### D4 — The pause switch

`POST /host/openwop-app/data-health/conversions` accepts exactly
`{ "paused": boolean }` and nothing else. It sets the `__app_meta` switch every
instance reads (ADR 1164) and writes an audit row.

### D5 — Authorization and shape

Both routes call `requireSuperadmin`. The feature is always on, like
`runtime-posture`: it reports on the install it runs in and stores nothing of
its own, so there is no tenant data to gate or tear down.

### D6 — The script sends nothing anywhere

`scripts/doctor.mjs` prints to the terminal, or `--json` to a file the operator
may choose to send to whoever supports them. Exit 0 when nothing needs
attention, 1 when something does, 2 when the report could not be read. `unknown`
and `info` never fail the run.

### D7 — The page localizes from a code, not from the backend's English

Every check carries a stable `code` and `params`. The page maps `id/code` to
literal translation keys in all four locales, so the i18n gate verifies every
one exists. The backend's English `detail` and `action` remain for the doctor
script, and the page falls back to them only for a check id or code it does not
know (a newer backend), never to a raw key. `unknown` renders as a muted "can't
check from here" chip, never the success chip.

## Alternatives weighed

- **Extend `runtime-posture`.** That feature is about Cloud Run instance posture
  and is unavailable off Cloud Run. Data Health applies to every pack.
- **Have the script read the database directly.** It would need the DSN and
  would duplicate every check in a second language of access. One HTTP read with
  a superadmin token reuses the app's authorization.
- **Probe the cloud provider for backup settings.** Needs per-cloud credentials
  the app does not hold, and would be six integrations to keep honest. The
  restore drill proves more than a settings read does.
- **Phone home.** Rejected: operators' installs are theirs.

## Consequences

- The deep report scans `media:bytes` and counts rows on five tables. It is
  opt-in for that reason.
- The `profile` is a summary of three checks, not a certification.

## White-label and existing installs

In the release image on every pack. No data conversion, no operator action. An
install older than this release answers 404 on the route, and the script says so.

## Tests

`adr1167-data-health.test.ts`: backups never `ok` (2); an evaluation install is
named with actions (3); each setting flips only its own check (4); pending,
failing, paused and finished conversions (5); the route denies non-superadmins
(1), returns shallow and deep reports, and the pause route accepts only
`{ paused: boolean }` and audits (6); the script's rendering and exit code (7).

**Run 2026-11-27: 8 of 8 pass**, and `adr0742-runtime-posture` (the same route
shape) still passes. Sabotages witnessed: reporting backups `ok` on Postgres
reddens 2; letting the pause route accept extra fields reddens 6. The first run
found one test-setup defect (the deep report needs host-ext persistence, as at
boot), fixed in the test.

Page: `settings/__tests__/dataHealthPage.test.tsx`, 8 cases. Sabotages witnessed:
the `unknown` chip styled as success; a check rendered from the backend's English
`detail`. Frontend gates run green: `tsc` (4 GB heap), `check-i18n` (all keys
resolve in four locales), the token, class, inline-style, live-region and
failed-read checks, and the 51 navigation/admin-overview test files.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | Service, routes, script, tests | this PR |
| P2 | The superadmin page `/data-health`, in en/es/fr/pt-BR | this PR |
| P3 | A pending-operator-action banner | Wave 2 |

> **UPDATED 2026-12-03 (ADR 1217 D6):** row P3: the banner shows for superadmins when the
> shallow report has an `attention` check. It cannot list a release's `operatorActions`,
> which are not in the image.
