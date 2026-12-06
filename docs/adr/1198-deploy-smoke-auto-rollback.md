# ADR 1198 — Post-deploy browser smoke and automatic rollback

Status: implemented (2026-11-29, this PR). Host-only deploy tooling: no wire
change, no RFC. Off by default; an operator turns the rollback on per repo in
`scripts/deploy.env`.

> **CORRECTED 2026-12-02 (reconciled with ADR 1169 F5, openwop/openwop-app#6325).**
> `deploy-rollback.sh` is now the ONE rollback executor for every trigger: a
> failed verify, a failed smoke, and ADR 1169's 15-minute canary
> (`deploy_canary_gate`; `deploy-canary.mjs watch` only judges). Two changes
> follow. (1) **D2's default changed:** `OPENWOP_DEPLOY_AUTO_ROLLBACK` unset now
> means `1` for a backend deploy that runs the canary (deploy.sh's default, and
> what unattended deploys run), and stays opt-in with `--no-canary` or
> `--frontend-only`; an explicit value always wins. (2) The rollback took on
> ADR 1169's rules: the previous revision must be Ready and carry its recorded
> commit, a confirmed backend rollback announces `set-production` for it, and
> every failure sends a fix request and an unhealthy deploy-ledger record
> (`deploy-canary.mjs notify`). D2's never-across-a-migration rule now covers the
> canary too. ADR 1169 § F5/F6 has the full note.

## Context

The user enabled unattended deploys for six repos: a green train deploys at any
hour, with approvals filed under `~/.config/openwop/approvals/`. The same night
kicktodo's frontend went live **blank** at 00:14:04Z. A person rolled it back by
hand at 00:15:32Z. Nothing in the deploy path would have caught it:

- `verify-deploy.sh` proves which commit serves on both halves (ADR 0518), and
  that `/` references a bundle answering `text/javascript` (H91). A blank SPA
  passes both checks, because its shell and bundle serve fine and the app root
  simply never fills.
- When `verify-deploy.sh` does fail, `deploy.sh` prints `DEPLOYED BUT NOT
  VERIFIED` and exits 1. If nobody is awake, production stays broken until
  morning.

kicktodo, casavoga, decktalk, bookai and myndhyve vendor these scripts, so the
fix has to be configured through `deploy.env` and must not assume
app.openwop.dev's routes.

## Decision

**D1 — a browser smoke after verify.** `scripts/lib/deploy-smoke.mjs` runs
headless Chromium from the repo's pinned root Playwright. It loads each route in
`OPENWOP_SMOKE_ROUTES` (default `/`) on `BASE`, using a browser user agent. A
route fails when any of these holds:
- the app root (`OPENWOP_SMOKE_ROOT_SELECTOR`, default `#root`) has no element
  child or no visible text within `OPENWOP_SMOKE_TIMEOUT_S`;
- the document's main module script is not `200` with a JavaScript content type;
- the page throws an uncaught error, minus operator-listed substrings;
- the document answers 5xx.

Each route gets `OPENWOP_SMOKE_ATTEMPTS` tries (default 2), so one dropped
navigation does not undo a healthy release. The verdict is a pure function
(`judgeRoute`) and is tested on its own.

`tools/browser/browse.sh` resolves Playwright the same way, but the smoke does
not drive the browser through it. `browse.sh` is a long-lived REPL server whose
state file is shared by every session in a checkout, which makes it the wrong
shape for a one-shot gate. The smoke reuses its pinned-Playwright rule and, like
`browse.sh`, never installs a browser.

`OPENWOP_DEPLOY_SMOKE` takes three values:
- `auto` (the default) runs the smoke when a browser is available. A skip prints
  "SKIPPED … NOT a pass";
- `required` refuses to ship without a browser;
- `off` never runs the smoke.

**D2 — automatic rollback, opt-in (`OPENWOP_DEPLOY_AUTO_ROLLBACK=1`; only the
exact value `1` turns it on).** A verify or smoke failure undoes what this run
shipped. The frontend goes first, because an old SPA against a new backend is the
safe skew:
- **Hosting.** `POST https://firebasehosting.googleapis.com/v1beta1/sites/<site>/channels/live/releases?versionName=sites/<site>/versions/<prev>`
  ([sites.channels.releases.create](https://firebase.google.com/docs/reference/hosting/rest/v1beta1/sites.channels.releases/create)).
  This creates a new release of the version that was live before. It is what the
  console's "Roll back" does: "you create a new release that serves the same
  version of content as a previous release"
  ([manage-hosting-resources](https://firebase.google.com/docs/hosting/manage-hosting-resources)).
  `firebase hosting:clone <site>:@<version> <site>:live` from the same page does
  the same job. The REST form is used instead because it re-releases the same
  version object, which makes "the old version is live" checkable by name, and
  because it needs no firebase login state. The token is
  `gcloud auth print-access-token --account $OPENWOP_DEPLOY_ACCOUNT`, the same
  identity as every other gcloud call in the deploy. A read-only measurement on
  2026-11-29 confirmed that this account can read
  `sites/app-openwop-dev/channels/live` → `release.version.name`.
- **Cloud Run.** `gcloud run services update-traffic <svc> --to-revisions <prev>=100`,
  by name, to the revision that served 100% before. It is read with the existing
  `deploy-timing.mjs previous-serving` (exactly one untagged serving revision).
  The rollback never uses `--to-latest`, which resolves by serial (ADR 0631).
  Nothing is built, no env or secret binding is touched, and the new revision is
  kept at 0% for diagnosis.

After the rollback the gate re-verifies three things:
- the live channel's version equals the recorded one, and `/build-info.json`
  returns to the recorded commit;
- the service routes `<prev>=100`, read from the entry that carries a percent,
  and `/api/readiness` returns to the recorded commit;
- a bounded re-smoke of the previous release passes. It allows up to ~90 s for
  the backend's SPA-shell TTL.

The gate then publishes `{"kind":"deploy","phase":"rollback",…}` on the release
bus and exits with one of four codes:
- **0:** verified and the smoke passed;
- **1:** failed with the rollback off;
- **3:** rolled back and confirmed;
- **4:** a rollback was attempted and not confirmed, so a person must look.

**D3 — record before ship, and refuse what cannot be undone.** Both targets are
read immediately before the first half ships, never afterwards, because
afterwards the same fields name the new release. With auto-rollback on, a deploy
whose target cannot be named is refused before anything ships. Three conditions
trigger that refusal:
- split or tagged traffic;
- an unreadable Hosting channel;
- no runnable browser.

An unattended deploy that cannot be undone must not start.

**D4 — never overwrite a newer release.** A half is rolled back only while it
still serves exactly what this run shipped: the revision it shifted to, and the
Hosting version read right after `firebase deploy`. If a peer has superseded it,
that half is left alone, and the exit is 4. This follows CLAUDE.md's rule:
verify the newer release instead of overwriting it.

## Alternatives weighed

- **Smoke with curl only.** A blank SPA is a runtime property, so curl cannot
  see it. That is the whole incident.
- **Roll back with `--to-latest`, or by redeploying the old image.** Rejected.
  Serial order is not creation order on this service (ADR 0631), and a redeploy
  is a build that can fail.
- **Always on.** Rejected for now. Adopters without a browser installed would
  start refusing deploys. Unattended repos should set the flag.
- **Treat a smoke that could not run as a failure.** Only when auto-rollback is
  on, or `OPENWOP_DEPLOY_SMOKE=required`, and then before shipping, so a healthy
  release is never rolled back because the tool was missing.

## Implementation

| Piece | Where |
|---|---|
| smoke + pure verdict | `scripts/lib/deploy-smoke.mjs` |
| record / rollback / post-ship gate | `scripts/lib/deploy-rollback.sh` |
| wiring (preflight → record → ship → mark → gate) | `scripts/deploy.sh` |
| behaviour tests (fake gcloud, loopback Hosting + app, fake probe; real Chromium arms) | `scripts/test-deploy-smoke.sh`, `scripts/test-deploy-smoke.mjs`, run from `scripts/ci.sh` |
| operator config | `scripts/deploy.env.example` |

## Open questions

- Should a traffic-shift failure in `deploy.sh` itself become fatal? It is still
  non-fatal there, which is pre-existing. With auto-rollback on it now ends in
  exit 4 rather than a silent skew.
- Should the rollback also roll back the backend when only the frontend smoke
  failed? It does today: every half this run shipped is undone, because the run
  is one release.
