# ADR 1369 — Content workflow packs

Status: implemented
Date: 2026-12-23
Program: ADR 1361. Extends ADR 0204 C6
RFC verdict: none

## Context

The workflow engine is the app's strength, yet the CMS ships one chain, and it translates one section into one language. Teams ask for four recurring jobs: launch, refresh, translate and change many pages at once.

### Boundaries audit

| Need | Existing owner | Verdict |
|---|---|---|
| Chains | `examples/workflow-chain-packs/cms-localization/`, pack `vendor.openwop-app.workflows.cms` | Extend this pack |
| CMS nodes | `packs/feature.cms.nodes`: seven, over `buildCmsSurface` | Extend |
| Start on an event | `BE/host/hostEventDispatcher.ts` | Reuse, with ADR 1366 D7's organisation ids |
| Start on a timer | The scheduler | Reuse |
| Page checks, claims | ADR 1316, ADR 1308 | Nodes read their results |
| Landing page from a brief | ADR-1292 (PR #7341) | Launch uses its section contract |
| Page speed and traffic | Page analytics | Refresh reads them |

**Never an in-tree workflow definition.** Each is a chain a tenant can open and edit in the builder.

## Decision

### D1 — New nodes, each over an existing service call

| Node | Effect | Does |
|---|---|---|
| `find-pages` | read | Pages by status, tag, age, language state or check result; at most 200, and says when it stopped there |
| `run-page-checks` | read | ADR 1316's results. "Could not check" is its own value, never a pass |
| `open-live-draft` | write | ADR 1356's draft |
| `add-section` | write | One validated section to a draft |
| `set-page-seo` | write | Title and description, in the draft |
| `create-release`, `add-to-release` | write | ADR 1366 |
| `submit-release` | write | ADR 1366. Ends in the approval inbox |

There is no publish node. Schemas are generated from or pinned to the service types by a parity test. A node that cannot act fails with a typed error, never a success with nothing in it. Write nodes use run-derived ids, so a replay finds what it made.

### D2 — Four chains

| Chain | Steps | Ends at |
|---|---|---|
| `cms.launch-from-brief` | Outline, **a person approves the outline**, draft each page, check, build a release, submit | Release approval |
| `cms.refresh-stale-pages` | Find old or falling pages, suggest a change and its reason for each, open drafts, check, build a release, submit | Release approval |
| `cms.translate-page` | Every section of one page into several languages, checks, submit | Page approval |
| `cms.bulk-edit` | Find pages, apply one instruction to each, check, build a release, submit | Release approval |

- Work on many pages uses a sub-chain per page with a limit on how many run at once. One page failing does not stop the rest; the release lists it as left out, with the reason.
- `translate-page` calls the existing section steps. `cms.localize-and-submit` keeps its id and behaviour.
- Each chain says before it starts how many pages it will touch. The run's spend limit applies.
- `refresh-stale-pages` can run weekly on a schedule. With nothing to refresh, it ends without asking anyone.

### D3 — A rejection must stop the effect

Every chain has a test that runs it to the approval, rejects, and proves the effect did not happen. For an approval inside the run, each edge into an effect is conditional on approval. For the ones that end at submit, a rejection leaves the site unchanged.

### D4 — Reachable where people work

- Each chain appears in the `/` picker and the builder.
- The content editor may start them; its allowlist names them.
- The CMS page list offers "Refresh old pages" and "Edit several pages", which open the chain's normal start form. They add no second way to run it.

## Evaluation matrix

| # | Dimension | Answer |
|---|---|---|
| 1 | Feature package | Packs, plus thin additions to `cms/surface.ts` |
| 2 | Toggle | None. Packs do not depend on toggles; a release node with `cms-site-releases` off fails with a typed error |
| 3 | Workflow surface | `ctx.features.cms` additions behind D1 |
| 4 | Node pack | `feature.cms.nodes`, minor version |
| 5 | Chat | Started from chat through the existing workflow tools |
| 6 | Agent pack | Content editor allowlist |
| 7 | Public surface | None |
| 8 | RBAC | Each write checks the run's actor for `workspace:write` on the organisation; translators stay limited to their languages |
| 9 | Replay | Reads are recorded and served on replay. Writes are classified in `cms-node-replay-classification.test.ts` |
| 10 | Frontend | Two menu entries, node labels, four locales |

## Privacy and erasure

No new store. Run records are covered already. Page text sent to a model follows the organisation's provider settings.

## Alternatives weighed

- **One node that does the whole refresh.** Rejected: nobody could see, edit or stop the middle.
- **A kanban stack for each page.** A good fit when people do the work. These are mostly machine steps with one decision, so a chain is simpler. A team can still queue a chain as a card.
- **Publish at once for small edits.** Rejected: agents propose and people publish.

## Phases (one PR each)

| Phase | Scope | Accept when | Tests to extend, and the sabotage |
|---|---|---|---|
| P1 | `find-pages`, `run-page-checks`, `open-live-draft`, `add-section`, `set-page-seo` | Pack and surface match; a replay makes no second draft | `cms-nodes.test.ts`, `cms-node-replay-classification.test.ts`. Return success on failure: red |
| P2 | `cms.translate-page` | A page is submitted in three languages; one failed language is reported | `cms-chain-real-executor.test.ts`. Drop the failed language quietly: red |
| P3 | Release nodes, `cms.bulk-edit`, `cms.refresh-stale-pages` | A rejection leaves every page unchanged | The same. Make the edge after approval unconditional: red |
| P4 | `cms.launch-from-brief`, D4 | A rejected outline drafts no pages | The same |

P1 and P2 do not need ADR 1366.

## Implementation record

| Phase | What shipped | Witness |
|---|---|---|
| P1 | `feature.cms.nodes` 1.8.0: `find-pages`, `open-live-draft`, `add-section`, `set-page-seo`, over new methods in `cms/surface.ts` | `cms-nodes.test.ts` "ADR 1369 D1", `cms-node-replay-classification.test.ts` |
| P1, checks | `feature.cms.nodes` 1.10.0: `run-page-checks`, over ADR 1316's runner. It keeps nothing on the page, so it is a read. No check made at all is a failed step; one check that could not be made leaves `clear` false | `cms-nodes.test.ts` "run-page-checks says what stands in the way" |
| P2 | `cms.translate-page` in the `cms-localization` chain pack 1.1.0, over two new nodes: `translate-page` and `store-translations` | `cms-chain-real-executor.test.ts` "ADR 1369 P2", `cms-node-replay-classification.test.ts` leg 3 |
| P3 | `feature.cms.nodes` 1.11.0: `suggest-page-edits`, `apply-page-edits`, falling visits in `find-pages`, several pages in `run-page-checks`. `cms.bulk-edit` and `cms.refresh-stale-pages` in the chain pack 1.2.0. The release carries what changed on each page, why, and what was left out (`about`), shown on its page | `cms-chain-real-executor.test.ts` "ADR 1369 P3", `cms-node-replay-classification.test.ts`, `cmsWorkspace.test.tsx` "a release that a workflow made" |
| P4 | `outline-pages`, `write-pages`, `store-draft-pages` and `cms.launch-from-brief`. "Work on several pages" on the page list opens the start forms. The shared start form asks for an organisation by name | `cms-chain-real-executor.test.ts` "ADR 1369 P4", `adr1132TemplateClientChoice.test.tsx` "asks for an organisation by name" |

*Corrections from building P4 (2026-12-24):*

- **The plan's approval uses `core.approvalGate`,** which ends the run on a rejection, so no edge needs a condition. The test rejects the plan and finds no page, no release and no further model call.
- **The model writes words only.** The five section types and their fields come from `cmsSectionFields.ts` through `draftGuide`. Links are not among them: every button goes to the address the person gave, or stays without one and shows up in the checks. Quotes and prices are not offered, because a brief is no source for them.
- **D4's "the content editor may start them" is not built.** No chat tool starts a template from the gallery, and this ADR should not add a second way to run one. The editor tells the person which workflow to pick from `/`.

*Corrections from building P3 (2026-12-24):*

- **No sub-chain per page.** The executor runs a sub-workflow once per node; it has no node that runs one per list item. So one step asks the AI page by page (at most 25), and one step stores. One page failing still does not stop the rest, and each is named with its reason.
- **A draft somebody else opened is never used.** The page is left out (`draft_open`). Otherwise a person's unfinished words would go live with the run's changes.
- **The AI's answer is closed.** It may change only sections and fields the page already has, each with the same kind of value. It gets one repair; after that the page is left out.
- **Bulk edit fails when no page matches; refresh ends quietly.** The first is a mistake by the person who started it. The second is a good week.
- **Falling visits are not guessed.** They need 56 days of kept visits. Where fewer are kept, `visitsKnown` is false and only age counts.

*Correction from building P2 (2026-12-23):* D2 planned to loop the single-section steps over languages and sections. The chain format has no nested loop, so one step translates the whole page. Translating and storing are two steps, because a step that calls a model runs again on a replay and must not write again. Up-to-date translations, and ones a person may have written, are left alone unless `replace` is set.

*Notes from building P1 (2026-12-23):*

- `run-page-checks` waited for ADR 1316's server checks (PR #7321). *Built 2026-12-24, once they were on main.*
- `set-page-seo` refuses the draft of a live page. Publishing such a draft keeps the live page's own search settings, so the step would have reported a change that never went live.
- `set-page-seo` keeps a value that is already there unless `replace` is set, as the generated description does today.
- `find-pages` searches by age through the last edit. "Falling visits" needs analytics, which `cms` must not import; P3 decides where that step lives. *Corrected 2026-12-24: `cms` already reads analytics for page tests, so P3 put it in `find-pages`.*

**Release step:** the registry copy of a chain pack wins over the one in the image. So each phase must publish the new pack version and move the pin, or production keeps the old chain.

## Open questions, with the default used

1. What counts as old? **No edit in 180 days, or visits down by 30% over 28 days with at least 100 visits before.** Both are parameters.
2. A site audit chain? **Not separate.** `find-pages` by check result, then `bulk-edit`, does the same.
