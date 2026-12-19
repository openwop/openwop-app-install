# ADR 1206 — Browser tests protect behaviour; screenshots never block a merge

Status: Accepted (P1–P4 implemented in this PR)
Date: 2026-12-01

## Context

User decision 2026-12-01: browser tests should keep protecting behaviour without
blocking merges on intended UI changes. kicktodo #172 and casavoga #986 had already
taken the screenshot suites out of their gates, because those suites failed only on
intended UI changes (kicktodo's post-merge gate on `59142838` passed every unit suite
and failed 12 route snapshots that #171 changed on purpose).

**MEASURED on `9b812d595` — openwop-app had NOT done this.** There was no `@visual`
tag here. `design-system.spec.ts` (the gallery visual contract) and
`route-snapshots.spec.ts` ran in the REQUIRED pass of `npm run test:e2e`
(`--grep-invert "@serial|@advisory"`); only the `/builder` snapshot was `@advisory`.
The remote gate VM runs the same script, with `OPENWOP_E2E_PINNED_WS` pointing the
visual specs at the pinned renderer (ADR 0863 D9 P5), so both gates could red on an
intended pixel change.

## Decision

Two halves, both in this repo; the white-labels receive them through the tooling sync.

### Half 1 — functional browser specs stay in the gate, and get less brittle

- **D1. Locator ratchet.** `scripts/check-e2e-locators.mjs` counts brittle locators in
  `frontend/react/e2e/**`: CSS class selectors, `:nth-child`/`:nth-of-type`/`nth=`,
  XPath, text-engine selectors (`text=`, `:has-text()`), and `getByText(…)` that is then
  clicked, filled or checked (anything clickable has a role). NO-GROWTH: it fails only
  when the count rises and says "lower BASELINE" when it falls. Baseline at
  introduction: **115** (114 class, 1 clicked text, 0 nth, 0 XPath). Runs in the
  statics, so in `ci:quick` and the full gate.
- **D2. Touched-route selection, quick check only.** `scripts/select-e2e-specs.mjs`
  maps a diff to the functional specs it can affect: an import graph of
  `frontend/react/src` (static, dynamic `import()`, `import.meta.glob`,
  `new URL(…, import.meta.url)`), the route table (`path` → the module its `element`
  names), the shell (reachable from `main.tsx` without entering a route module), and
  each spec's `goto()` paths. A shell file, the backend, packs, config or shared e2e
  support select ALL; a spec whose `goto()` argument is not a literal always runs. The
  quick check (`scripts/e2e-touched.sh`) runs a SUBSET, skips NONE, and leaves ALL to
  the full gate, which still runs every functional spec.

### Half 2 — a visual lane that never blocks a merge

- **D3. `@visual`, out of every blocking pass.** Same shape as kicktodo #172: the two
  screenshot describes carry `@visual`; `test:e2e` (required) and `test:e2e:serial`
  (advisory) exclude it; `test:e2e:visual` runs it by hand. The `-pinned`/`-darwin`
  pair lock (`check-pinned-baselines.mjs`) stays in the statics: it checks files, not
  pixels.
- **D4. `scripts/visual-rebaseline.sh <pr>`.** Scratch worktree at the PR head; the
  repo's own pinned recorder (`scripts/e2e-pinned-baselines.sh`, Docker, the image
  pinned by digest) with `--update-snapshots`; changed images committed as
  `chore(visual): re-record screenshots for <short sha>` (signed off) and pushed with a
  plain push, which is rejected if the owner pushed meanwhile (then it skips). ONE PR
  comment, edited in place, with before/after/diff links to the commit's files on
  GitHub (`gh` cannot upload comment attachments); the `visual-review` label.
- **D5. `scripts/visual-nightly.sh`.** The same recorder at `origin/main`; any image
  the render rewrites is drift, reported as one release-bus note per repo
  (`re: visual:<repo>`). Clean runs post nothing; a run that could not complete posts
  a note and exits 1.

Both scripts take `--repo <night-repos name | dir>`; their assumptions are written in
`scripts/lib/visual-lane.sh` (every repo in `~/.config/openwop/night-repos` met them on
2026-12-01).

## Alternatives weighed

- **Raise the pixel tolerance.** Rejected: an intended change is large, so a tolerance
  that passes it also passes a real regression of the same size.
- **Keep visual specs advisory in the gate.** The advisory pass already proved that an
  advisory red is read by nobody (ADR 0626: the `/builder` snapshot sat red ~2 weeks).
  A lane that re-records and asks a person on the PR is read.
- **Selection by per-spec runtime footprints** (Playwright JS coverage + i18n keys, as
  Tracegate records for vitest). The honest version of D2, and the proposal for its
  next step; not built here.

## Measured result of D2 (150 merges on `origin/main`, graph of `9b812d595`)

| Outcome | Merges |
|---|---|
| ALL (backend, packs, config, shell, e2e tooling) | 88 |
| NONE (docs, tests, scripts) | 54 |
| SUBSET | 3 |

The mapping is honest but rarely narrows: most SPA changes touch a shell file, chiefly
the i18n catalogs that `i18n/resources.ts` loads for every route through
`import.meta.glob`, and most other merges touch the backend. Known hole: a spec that
reaches a route only by clicking through the UI, with the route's path never written
in the spec, is not credited with that route; the full gate covers it. Footprint-based
selection (above) would close both.

## Phases

| Phase | What | Where |
|---|---|---|
| P1 | `@visual` out of the blocking passes | `e2e/design-system.spec.ts`, `e2e/route-snapshots.spec.ts`, `frontend/react/package.json` |
| P2 | Locator ratchet + behaviour test | `scripts/check-e2e-locators.mjs`, `scripts/test-check-e2e-locators.mjs`, `scripts/ci.sh` |
| P3 | Touched-route selection in the quick check + behaviour test | `scripts/select-e2e-specs.mjs`, `scripts/e2e-touched.sh`, `scripts/test-select-e2e-specs.mjs` |
| P4 | Re-baseline and nightly drift + behaviour test | `scripts/visual-rebaseline.sh`, `scripts/visual-nightly.sh`, `scripts/lib/visual-lane.sh`, `scripts/test-visual-lane.sh` |

## Open

- [ ] Schedule `visual-nightly.sh --all` (night window or launchd). This PR adds the
      script only.
- [ ] Footprint-based e2e selection (see Alternatives).
- [ ] Prove the commit/comment/label path of `visual-rebaseline.sh` on the first real
      UI-changing PR after this one merges (user decision 2026-12-01). The one real run
      (throwaway #6499) proved the recorder half only: pinned renderer by digest, browser
      guard, 21/21 `@visual`, lock re-check, scratch cleanup.
- [ ] **The visual contract cannot see a chip-shape change.** #6499 changed `.chip`
      `border-radius` 999px → `var(--radius)` (8px) and no pinned image changed. Every chip
      variant is a soft tint on the page (`--paper-2`, or a 10–16% `color-mix`), so the
      corner pixels that move differ from the background by a YIQ delta of ~42–217, far
      under Playwright's default per-pixel `threshold: 0.2` (cutoff ≈ 1409). Computed from
      the tokens, not measured. Low-contrast edges are absorbed by default; pinned component
      galleries (`design-system.spec.ts`) may need a tighter `threshold`.
