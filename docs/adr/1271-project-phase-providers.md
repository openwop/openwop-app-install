# ADR 1271 — Project phase providers, and the projects page on the portfolio read

Status: Accepted (2026-12-20, owner direction: build it upstream so every adopter app gets it). P1 is implemented in the PR that records it.

Extends [ADR 1091](1091-project-health-providers.md) (the provider-registry pattern it copies) and [ADR 1094](1094-project-portfolio-read.md) (the portfolio read whose rows it extends). Restyles the projects page under [ADR 1267](1267-material3-app-look.md) (the Material 3 look). Host extension only, so no wire RFC is involved.

## Context

The projects page (`frontend/react/src/features/projects/ProjectsPage.tsx`) lists every project the caller can see from `GET /projects`, as a grid of cards or a list of rows. It has no idea where a project stands in the work a deployment actually does. The charter `status` (`planning | active | paused | done | archived`) is a lifecycle marker, not a stage of work.

A white-label adopter usually has its own stages. An interior design studio, for one, moves each project through ten design phases, and says each project by its client's name rather than its goal. There is no seam for a deployment to tell the page which stage a project is in, so the page can't group, filter or count by it.

The target design (Material 3) is: a header with the count ("7 projects · 6 open") and "New project"; an always-visible pill search; a List/Board segmented toggle; one filter chip per phase with its count ("All 7", "Design 2", …) and `aria-pressed`; a List that is a table (Project with a muted second line, Phase as a tonal chip, Lead as an initials avatar and name, Next as muted text, a chevron); a Board with a column of cards per phase; and "No projects in this phase." for an empty phase.

## Boundaries audit

- **One owner of a project's stage.** Nothing models it today: `grep -rn "phase" backend/typescript/src/features/projects` finds nothing. The charter `status` stays the lifecycle field and is not reused for stages; a stage comes from the deployment, read at request time.
- **One registry pattern.** `host/projectHealthProviders.ts` (ADR 1091) is the shape: idempotent by id, registration order, first reading wins, a 2-second budget per call, an invalid or throwing provider logged, named in `failed` and skipped. The new registry copies it and imports its `PROVIDER_TIMEOUT_MS` and `ProjectHealthRequest`, so the two can't drift on the budget or the request shape.
- **No new host-to-feature import.** The request type is taken from `projectHealthProviders.ts`, not from `features/projects`, so the ADR 1176 ratchet (`test/adr1176-host-feature-import-ratchet.test.ts`) holds without a new fixture line.
- **One list read.** The portfolio read (ADR 1094) already pages, sorts, applies the ADR 0054 visibility scan and runs health providers at bounded concurrency. The page moves onto it instead of adding a second list shape. `GET /projects` is unchanged for its other callers.
- **No route added.** `GET /projects/portfolio` already exists and is registered before `/:id`.
- **UI primitives reused.** `<DataTable>` (the one table), `<ViewToggle>` + `useViewMode` (the one view switch, with its `labels` override), `<Avatar>`, `<StateCard>`, `<PageHeader>`, the `.chip` family and the ADR 1267 filter-chip and search-bar rules. The only new CSS is the Board's column layout, the chip row and the chevron's right-to-left mirror, all on tokens.

## Options weighed (architect, options mode)

| Option | Cost now | Debt left | Forecloses | Reversible |
|---|---|---|---|---|
| **A. A phase-provider registry; portfolio rows carry the reading** | One host module, three optional row fields, the page on the portfolio read | None new; same pattern as 1091 | Nothing | Yes: no provider means the status grouping |
| B. Add phase fields to the ADR 1091 health reading | Smaller diff | Couples two unrelated readings: a phase-only provider must also return a health level, and "first reading wins" picks both from one provider | A deployment with a health provider and a separate phase provider | Hard: the health type is used by the detail page |
| C. A frontend-only registry the adopter fills | No backend change | The backend stops being the authority; the portfolio agent tool (`openwop:projects.portfolio`) and every other reader never see phases; the client name would have to be fetched by the page | Agents asking "which projects are in design?" | Yes |
| D. A stored `charter.phase` the adopter writes | Simple read | A second copy of the adopter's own state that goes stale between writes, plus a write path and a sync job | Computed stages | Needs a data migration to undo |

**Dominant force:** single source of truth, with the backend as authority. The adopter's own records already know each project's stage; reading them at request time through the existing provider pattern keeps one owner and lets the agent tool see the same rows as the page. **A** is chosen.

## Decision

### D1. The registry

`backend/typescript/src/host/projectPhaseProviders.ts`:

```ts
interface ProjectPhaseReading {
  phase: { id: string; label: string; order: number };
  /** A muted second line under the name, e.g. the client. */
  subtitle?: string;
  /** The next step; it replaces the next milestone on the row. */
  next?: { text: string; dueDate?: string };
}
type ProjectPhaseProvider = (req: { tenantId: string; project: Project; callerUserId?: string }) => Promise<ProjectPhaseReading | undefined>;
registerProjectPhaseProvider(id, fn);
resolveProjectPhase(req): Promise<{ reading?: ProjectPhaseReading & { providerId: string }; failed: string[] }>;
```

The first provider in registration order with a reading wins. Each call has the ADR 1091 budget (`PROVIDER_TIMEOUT_MS`, 2 s); one that runs over or throws is logged (`project_phase_provider_failed`) and named in `failed`. A reading is validated: `phase.id` (1–64 characters) and `phase.label` (1–80) non-blank, `order` a finite number, `subtitle` a string, `next.text` non-blank (up to 200), `next.dueDate` a `YYYY-MM-DD` date. An invalid reading is logged (`project_phase_provider_invalid`), named in `failed` and skipped. Values are trimmed; a blank subtitle is dropped and a long one cut to 200 characters. A provider applies its own toggle and access, and returns nothing for a project it doesn't know.

openwop-app registers no provider. An adopter registers one from its own feature package.

### D2. Portfolio rows (additive)

Each `PortfolioRow` gains optional fields; none is removed or retyped:

- `phase: { id, label, order, providerId }` — the provider's reading;
- `subtitle` — the provider's second line;
- `next: { text, dueDate? }` — the provider's next step, else the next open milestone (`{ text: title, dueDate }`). `nextMilestone` stays as it was;
- `goal`, `facet` and `visibility: 'private'` — so the page can search the goal and keep its Feature, Campaign and Private labels without a second read.

The phase is resolved in the same bounded worker as health (`PORTFOLIO_CONCURRENCY` = 5), in parallel with it, so a row waits on the slower of the two, never their sum. The agent tool's description names the new fields.

### D3. The projects page

- **Read.** `listPortfolio()` pages through `GET /projects/portfolio` at the maximum limit (100) and follows `nextCursor` to the end, so the list is never cut at one page; a cursor that doesn't move ends the loop. Archived projects stay hidden, as before.
- **Header.** The lede becomes the count line, "7 projects · 6 open" (open = not done), once projects have loaded; "New project" stays behind the fail-closed `workspace:write` check.
- **Search.** Always shown (it used to appear only past three projects), in the ADR 1267 pill. It matches the name, the goal and the subtitle.
- **Phase chips.** "All n", then one filter chip per group with its count, each a `<Button className="chip" aria-pressed>`. When any row has a provider phase, the groups are those phases sorted by `order`, plus "No phase" if some rows have none. Otherwise the groups are Planning, Active, Paused and Done. Counts follow the search and the features-only box. One grouping (`projectPhases.ts`) feeds the chips, the Phase column and the Board columns.
- **List.** A `<DataTable stack>`: Project (the row header: the name as the link, its health/Private/Feature/Campaign chips, the subtitle or goal as a muted second line), Phase (a tonal chip: the provider's phase in the accent tone, or the status in its §5.3 tone), Lead (initials avatar and name), Next (muted text and date), and a chevron link for the pointer (out of the tab order; the name is the keyboard link). Columns sort.
- **Board.** One column per group (or only the chosen one), each a labelled region with its count; cards are links. An empty column, and an empty List, say "No projects in this phase."
- **View toggle.** `<ViewToggle>` with labels List and Board. Grid became Board, so a stored `'grid'` opens the Board (still cards); a new visitor starts on the List.
- Kept: the failed → loading → empty `StateCard` order, the fail-closed create button and its unchecked-permission notice, `CreateDialog` with `OrgSelectionState`, the features-only box, and the no-match card with "Clear search".
- Four locales (en, es, fr, pt-BR).

## Evaluation matrix

| # | Dimension | Decision |
|---|---|---|
| 1 | Feature package | `projects` (portfolio rows, the page); `host/projectPhaseProviders.ts` (registry) |
| 2 | Toggle | None new; a provider applies its own |
| 3 | Workflow surface | None. No chain, node or registration path changes |
| 4 | Node packs | None |
| 5 | Chat | No new tool; `openwop:projects.portfolio` returns the new fields and its description names them |
| 6 | Agent packs | None changed |
| 7 | Public surface | None |
| 8 | RBAC | Unchanged: the ADR 0054 visibility scan decides the rows; a provider re-checks its own records |
| 9 | Replay | Read only; nothing is stamped on a run |
| 10 | Frontend | D3, four locales, ADR 1267 primitives and tokens only |
| 11 | RFC gate | Not needed: a host extension under `/host/openwop-app/*`, additive fields on a non-normative read |

## Phased plan

| Phase | Work |
|---|---|
| P1 (this PR) | D1 to D3. Backend tests: first reading wins, throwing and invalid readings skipped and named, idempotent ids, trimming and bounds, timeout; portfolio rows carry phase, subtitle and next, a provider's next replaces the milestone, and with no provider `next` is the milestone and no phase appears. Frontend tests: count line, chips with counts and `aria-pressed`, chip filtering and the empty-phase line, status fallback, provider phases in order plus "No phase", search on the subtitle with counts following, the Board's columns, a stored `'grid'` opening the Board, and `listPortfolio` following `nextCursor`. The existing page tests move from `listProjects` to `listPortfolio` with the same assertions |
| P2 (adopters) | An adopter registers its provider (e.g. CasaVoga's design stages, the client as the subtitle). No openwop-app change |

## Open questions

1. **Locale of a provider's label.** The provider returns display text; the request carries no locale. A deployment with one working language is fine; a multilingual one may want `locale` on the request (additive) later.
2. **Search placeholder.** Upstream says "Search projects", not "Search projects or clients", because the second line is the adopter's to name. An adopter that wants the client wording overrides the `projects:filterPlaceholder` string.
3. **Chip set without a provider.** All four statuses always show, with zero counts, so the chip row doesn't jump as projects move. With a provider, only phases that some project is in appear (the page has no list of the provider's phases with none in them). A provider-declared phase list would be an additive registry option.
