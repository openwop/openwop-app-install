/**
 * Demo-seeder registry — the extensible backbone of the `/demo-data` dashboard.
 *
 * Each seedable kind of demo data is ONE {@link ExampleDataSeeder} entry: an id, a
 * label/description, a live `count` (so the dashboard shows "N present"), a
 * `seed`, and a `clear`. Adding a future demo data type (prompts, memory, …) is
 * a single entry here — no dashboard or endpoint edits. The dashboard, the
 * status endpoint, and the seed/clear endpoints all derive from this array, so
 * they can never drift (modelled on myndhyve's seed-step registry, adapted to
 * openwop's single-tenant host-extension runtime).
 *
 * ADR 1241 S4: this file holds only the seeders that touch core substrate. A
 * seeder for a non-core feature lives in that feature (`demoSeeders.ts`, declared
 * on `BackendFeature.demo.seeders`), so a slim distribution drops it with the
 * feature. Add a new seeder's id to `EXAMPLE_DATA_SEED_ORDER` below.
 *
 * Everything stays IDEMPOTENT + non-destructive to user-authored data: seeders
 * create only what's missing; clearers remove only the canonical demo entities.
 */

import type { Storage } from '../storage/storage.js';
import { clearExampleAgents, countExampleAgents, seedExampleAgents, exampleDataSeedEnabled } from './exampleDataSeed.js';
import { countDemoPeople, seedDemoPeople, clearDemoPeople } from './demoPeopleSeed.js';
import { countDemoMedia, seedDemoMedia, clearDemoMedia } from './demoMediaSeed.js';
import { countDemoEntities, seedDemoEntities, clearDemoEntities } from './demoEntitiesSeed.js';
import { ensureSystemSite, getSystemHomePage } from './systemSite.js';
import { ensureFeaturesPage, getFeaturesPage } from './featuresPage.js';
import { ensureComparisonPage, getComparisonPage } from './comparisonPage.js';
import { ensureMarketingContentPages, countMarketingContentPages } from './marketingContentPages.js';
import { ensureMarketingLegalPages, countMarketingLegalPages } from './marketingLegalPages.js';
import {
  clearWorkforceHistory,
  clearWorkforceStatuses,
  countWorkforceRuns,
  seedWorkforceEntities,
  seedWorkforceHistory,
} from './workforceService.js';
import {
  countWorkflowAuthorShowcase,
  seedWorkflowAuthorShowcase,
  clearWorkflowAuthorShowcase,
} from './workflowAuthorSeed.js';
import { composeExampleDataSeeders, featureDemoContributionsRecorded } from './featureDemoContributions.js';

export type SeedAction = 'created' | 'skipped' | 'error' | 'cleared';

/** One step's outcome — mirrors the dashboard's per-row result. */
export interface StepResult {
  step: string;
  label: string;
  action: SeedAction;
  message: string;
  details?: Record<string, unknown>;
  /** Set when this step wasn't in the caller's selection but was pulled in as a
   *  transitive `dependsOn` ancestor (seed runs only — clear never expands). */
  autoIncluded?: true;
}

export interface RunSummary {
  created: number;
  skipped: number;
  cleared: number;
  errors: number;
  total: number;
}

export interface RunResult {
  success: boolean;
  dryRun: boolean;
  results: StepResult[];
  summary: RunSummary;
}

/** A seedable kind of demo data. */
export interface ExampleDataSeeder {
  id: string;
  label: string;
  description: string;
  /** Steps that should seed before this one (the registry order already
   *  satisfies these; declared for documentation + future reordering). */
  dependsOn?: string[];
  /** Live count of this kind present for the tenant (drives "N present"). */
  count(tenantId: string, storage: Storage): Promise<number>;
  /** Create what's missing. Returns how many net-new items were created. */
  seed(tenantId: string, storage: Storage): Promise<{ created: number; details?: Record<string, unknown>; /** Overrides the default "N created" / "already present" line when the step did something else worth saying. */ message?: string }>;
  /** Remove the canonical demo entities (never user-authored data). */
  clear(tenantId: string, storage: Storage): Promise<{ cleared: number; details?: Record<string, unknown> }>;
}

const demoPeopleSeeder: ExampleDataSeeder = {
  id: 'demo-people',
  label: 'People & org (Solstice Roasters)',
  description: 'The 12 Solstice Roasters coworkers — CEO, VP Sales, four account executives, marketing, merchandising, customer success, ops, finance, and IT — as users + profiles, plus the org and its sales / marketing / customer-success teams. The substrate every later demo phase resolves owners, assignees, and members against.',
  dependsOn: [],
  async count(tenantId) {
    return countDemoPeople(tenantId);
  },
  async seed(tenantId) {
    return seedDemoPeople(tenantId);
  },
  async clear(tenantId, storage) {
    return clearDemoPeople(tenantId, storage);
  },
};

const demoEntitiesSeeder: ExampleDataSeeder = {
  id: 'demo-entities',
  label: 'Entities — team roster (Solstice Roasters)',
  description: 'A team-member content type (published + public read) with a departments taxonomy and a six-person roster (one deliberate draft) — the ADR 0407 delivery-bridge proving consumer: the About page’s entityList section and the anonymous public-entities read resolve these rows. Requires the entities toggle; skips honestly when off.',
  async count(tenantId) {
    return countDemoEntities(tenantId);
  },
  async seed(tenantId) {
    return seedDemoEntities(tenantId);
  },
  async clear(tenantId) {
    return clearDemoEntities(tenantId);
  },
};

const demoMediaSeeder: ExampleDataSeeder = {
  id: 'demo-media',
  label: 'Media library (Solstice Roasters)',
  description: 'A brand-consistent media library — 34 self-authored PNG assets across Product Photos, Brand, and Blog collections. Commerce product images and CMS pages reference these, so it precedes both. No external images.',
  dependsOn: ['demo-people'],
  async count(tenantId) {
    return countDemoMedia(tenantId);
  },
  async seed(tenantId) {
    return seedDemoMedia(tenantId);
  },
  async clear(tenantId) {
    return clearDemoMedia(tenantId);
  },
};

const agentsSeeder: ExampleDataSeeder = {
  id: 'agents',
  label: 'Agents',
  description: 'Named demo coworkers — each with a task board, sample cards, schedules, and an org-chart seat.',
  async count(tenantId) {
    return countExampleAgents(tenantId);
  },
  async seed(tenantId, storage) {
    // skipWorkforces: the `workforces` step owns workforce seeding, so loading
    // the agents step never silently seeds workforces too.
    const r = await seedExampleAgents(tenantId, storage, { heal: true, skipWorkforces: true });
    const restored =
      (r.healed?.boards ?? 0) + (r.healed?.schedules ?? 0) + (r.healed?.profiles ?? 0) +
      (r.healed?.prunedLegacy ?? 0) + (r.healed?.orgChart ? 1 : 0);
    return {
      created: r.seeded ? r.agents : restored,
      details: { agents: r.agents, ...(r.healed ?? {}) },
    };
  },
  async clear(tenantId, storage) {
    return clearExampleAgents(tenantId, storage);
  },
};

const cmsHomepageSeeder: ExampleDataSeeder = {
  id: 'cms-homepage',
  label: 'CMS homepage',
  description: 'The public, CMS-driven front page shown to anonymous visitors at the site root (ADR 0027). Host-global content — shared across the deployment, not per-tenant — so it is shown for visibility but not cleared from here.',
  async count() {
    // Host-global: the reserved system-site home page. 1 when present, else 0.
    try {
      await getSystemHomePage();
      return 1;
    } catch {
      return 0;
    }
  },
  async seed() {
    // Idempotent ensure of the reserved system site + published home page.
    const before = await getSystemHomePage().then(() => 1).catch(() => 0);
    await ensureSystemSite();
    return { created: before === 0 ? 1 : 0, details: { hostGlobal: true } };
  },
  async clear() {
    // Host-global content: never cleared per-tenant (it would remove the public
    // front page for the whole deployment). Shown for visibility only.
    return { cleared: 0, details: { hostGlobal: true, note: 'host-global; not cleared per-tenant' } };
  },
};

const workforcesSeeder: ExampleDataSeeder = {
  id: 'workforces',
  label: 'Workforces',
  description: 'Governed agent clusters plus weeks of synthetic run history for the instrumented ones (telemetry, governance, graduation).',
  dependsOn: ['agents'],
  async count(_tenantId, storage) {
    return (await countWorkforceRuns(storage, _tenantId)).workforces;
  },
  async seed(tenantId, storage) {
    const entities = await seedWorkforceEntities();
    const hist = await seedWorkforceHistory(storage, tenantId, { nowMs: Date.now() });
    return { created: hist.runs, details: { workforceEntities: entities, runs: hist.runs } };
  },
  async clear(tenantId, storage) {
    const { runs } = await clearWorkforceHistory(storage, tenantId);
    // ADR 0775 D2 — the tenant's cutover decisions go with the history they were
    // graduated on; otherwise a cleared tenant still reads `production`.
    const statuses = await clearWorkforceStatuses(tenantId);
    return { cleared: runs, details: { runs, statuses } };
  },
};

const featurePagesSeeder: ExampleDataSeeder = {
  id: 'features-page',
  label: 'Features page',
  description: 'The public, CMS-driven "Features" page documenting every feature the app offers (ADR 0027), published at /p/features. Host-global content — shared across the deployment, not per-tenant — so it is shown for visibility but not cleared from here.',
  async count() {
    // Host-global: the reserved system-site features page. 1 when present, else 0.
    return (await getFeaturesPage()) ? 1 : 0;
  },
  async seed() {
    // Idempotent ensure of the published, host-global features page.
    const before = (await getFeaturesPage()) ? 1 : 0;
    await ensureFeaturesPage();
    return { created: before === 0 ? 1 : 0, details: { hostGlobal: true } };
  },
  async clear() {
    // Host-global content: never cleared per-tenant (it would remove the public
    // features page for the whole deployment). Shown for visibility only.
    return { cleared: 0, details: { hostGlobal: true, note: 'host-global; not cleared per-tenant' } };
  },
};

const comparisonPageSeeder: ExampleDataSeeder = {
  id: 'comparison-page',
  label: 'Comparison page',
  description: 'The public, CMS-driven "Comparison" page presenting a capability matrix across the competitive workflow-orchestration landscape (ADR 0485), published at /p/compare. Host-global content — shared across the deployment, not per-tenant — so it is shown for visibility but not cleared from here.',
  async count() {
    // Host-global: the reserved system-site comparison page. 1 when present, else 0.
    return (await getComparisonPage()) ? 1 : 0;
  },
  async seed() {
    // Idempotent ensure of the published, host-global comparison page.
    const before = (await getComparisonPage()) ? 1 : 0;
    await ensureComparisonPage();
    return { created: before === 0 ? 1 : 0, details: { hostGlobal: true } };
  },
  async clear() {
    // Host-global content: never cleared per-tenant (it would remove the public
    // comparison page for the whole deployment). Shown for visibility only.
    return { cleared: 0, details: { hostGlobal: true, note: 'host-global; not cleared per-tenant' } };
  },
};

const marketingContentPagesSeeder: ExampleDataSeeder = {
  id: 'marketing-content-pages',
  label: 'Marketing content pages',
  description: 'The public, CMS-driven marketing pages that ship with real, PUBLISHED copy (ADR 0486 follow-up) — About (/p/about) + Roadmap (/p/roadmap) — so the public nav has genuine destinations beyond Features + Compare. Host-global content — shown for visibility but not cleared per-tenant.',
  async count() {
    return countMarketingContentPages();
  },
  async seed() {
    const before = await countMarketingContentPages();
    await ensureMarketingContentPages();
    return { created: Math.max(0, (await countMarketingContentPages()) - before), details: { hostGlobal: true } };
  },
  async clear() {
    // Host-global content: never cleared per-tenant (it would remove the public
    // About/Roadmap pages for the whole deployment). Shown for visibility only.
    return { cleared: 0, details: { hostGlobal: true, note: 'host-global; not cleared per-tenant' } };
  },
};

const marketingLegalPagesSeeder: ExampleDataSeeder = {
  id: 'marketing-legal-pages',
  label: 'Marketing & legal pages',
  description: 'The standard public-site set (ADR 0391) as host-global DRAFT system-site pages: 8 marketing pages (about, careers, press, contact, community, support, changelog, roadmap) with honest starter copy, plus a 16-page legal suite (privacy, terms, DPA, AUP, cookies, AI addendum, API terms, marketplace terms, DMCA, subprocessors, security, SLA, vulnerability disclosure, accessibility, support terms, access-control policy) whose bodies are counsel-review PLACEHOLDERS — never real legal text. Seeded as draft so an operator reviews and publishes each through the editorial gate. Host-global content — shown for visibility but not cleared per-tenant.',
  async count() {
    return countMarketingLegalPages();
  },
  async seed() {
    const { created } = await ensureMarketingLegalPages();
    return { created, details: { hostGlobal: true } };
  },
  async clear() {
    // Host-global draft content: never cleared per-tenant (it would remove the
    // deployment's marketing/legal pages for everyone). Shown for visibility only.
    return { cleared: 0, details: { hostGlobal: true, note: 'host-global; not cleared per-tenant' } };
  },
};

const workflowAuthorSeeder: ExampleDataSeeder = {
  id: 'workflow-author-examples',
  label: 'AI-authored workflows',
  description: 'Showcase workflows that look like AI Workflow Author output (ADR 0072) — runnable graphs built from deterministic demo nodes, badged illustrative — so a visitor sees what "Create with AI" produces. Seeded as TENANT-OWNED workflows (WFAWF-6 / ADR 0596 R2), so they list in your builder gallery, open in the builder, and delete like any workflow you author yourself.',
  async count(tenantId) {
    return countWorkflowAuthorShowcase(tenantId);
  },
  async seed(tenantId) {
    return seedWorkflowAuthorShowcase(tenantId);
  },
  async clear(tenantId) {
    return clearWorkflowAuthorShowcase(tenantId);
  },
};

/** The HOST's own seeders: the ones that touch only core substrate. Every other
 *  seeder is contributed by the feature that owns it (`BackendFeature.demo.seeders`,
 *  ADR 1241 S4 / user decision Q17), so a distribution that excludes a feature
 *  drops its seeder with it. Order here does not matter: `EXAMPLE_DATA_SEED_ORDER`
 *  decides it. */
export const EXAMPLE_DATA_SEEDERS: readonly ExampleDataSeeder[] = [demoPeopleSeeder, demoMediaSeeder, agentsSeeder, workforcesSeeder, cmsHomepageSeeder, featurePagesSeeder, comparisonPageSeeder, marketingContentPagesSeeder, marketingLegalPagesSeeder, workflowAuthorSeeder, demoEntitiesSeeder];

/**
 * ADR 1241 S4 — the SEED ORDER, host and feature seeders together (dependencies
 * first; clear runs it in reverse). It is the order the single host array had
 * before the feature seeders moved out, unchanged, and
 * `test/example-data-seed-composition.test.ts` pins it. It names ids only, so it
 * imports nothing: an id whose feature is not composed is simply absent from a
 * run. A seeder that is not listed here (an adopter's, ADR 1031) runs after every
 * listed one, in registry order.
 */
export const EXAMPLE_DATA_SEED_ORDER: readonly string[] = [
  'demo-people', 'demo-media', 'agents', 'advisors', 'workforces', 'demo-crm', 'demo-territories', 'demo-dealers',
  'demo-sales-commissions', 'demo-sales-maps', 'demo-production', 'cms-homepage', 'features-page', 'comparison-page',
  'marketing-content-pages', 'marketing-legal-pages', 'workflow-author-examples', 'demo-walkthroughs', 'tutorials',
  'strategy-showcase', 'campaign-showcase', 'commerce-showcase', 'demo-commerce-depth', 'demo-merchandising', 'demo-cdp',
  'demo-entities', 'demo-content-marketing', 'demo-ops-planning', 'demo-assistant', 'demo-app-builder', 'ucp-reference-merchant',
  'demo-job-search', 'demo-agency-ops',
  // Core-shrink W2d1 (ADR 1241 P5): the consent feature's own step (the CDP showcase's
  // consent rows). Last, so it seeds after demo-cdp and a clear-all clears it first,
  // while the analytics identity links still exist (see features/consent/exampleData.ts).
  'demo-consent',
];

/**
 * The registry a run actually walks: the host seeders above plus every seeder a
 * composed feature contributed (`BackendFeature.demo.seeders`), in
 * `EXAMPLE_DATA_SEED_ORDER`. Throws until the feature registry has recorded its
 * contributions (`features/index.ts` does that when it loads), so a caller that
 * never loaded the registry fails loudly instead of seeding a silent subset.
 */
export function exampleDataSeeders(): ExampleDataSeeder[] {
  if (!featureDemoContributionsRecorded()) {
    throw new Error('example-data seeders read before the feature registry recorded its contributions — import features/index.js first (ADR 1241 S4)');
  }
  return composeExampleDataSeeders(EXAMPLE_DATA_SEEDERS, EXAMPLE_DATA_SEED_ORDER);
}
const allSeeders = exampleDataSeeders;

export interface ExampleDataStepStatus {
  id: string;
  label: string;
  description: string;
  count: number;
}

/** Per-step live counts for the dashboard. */
export async function exampleDataStatus(tenantId: string, storage: Storage): Promise<ExampleDataStepStatus[]> {
  return Promise.all(
    allSeeders().map(async (s) => ({
      id: s.id,
      label: s.label,
      description: s.description,
      count: await s.count(tenantId, storage).catch(() => 0),
    })),
  );
}

/** Resolve a requested step-id list to seeders, preserving registry order.
 *  Unknown ids are ignored; an empty/absent list means ALL steps. */
function selected(steps?: readonly string[]): ExampleDataSeeder[] {
  if (!steps || steps.length === 0) return allSeeders();
  const want = new Set(steps);
  return allSeeders().filter((s) => want.has(s.id));
}

/**
 * Resolve the selection for SEEDING: the named steps PLUS their transitive
 * `dependsOn` ancestors, in registry order (grade-data, the #1348/#1356 review
 * finding): `dependsOn` was documentation only, so seeding a step without its
 * substrate (demo-media without demo-people's org) stranded rows under fallback
 * scopes. Ancestors are safe to auto-run — every seeder is idempotent, so an
 * already-seeded ancestor just reports `skipped`. Unknown ids are ignored
 * (existing behavior); the visited-set makes a dependency cycle harmless.
 * CLEARING deliberately does NOT expand (`selected` above): a destructive
 * operation never grows beyond the explicit selection (architect ruling).
 */
function selectedForSeed(steps?: readonly string[]): { steps: ExampleDataSeeder[]; autoIncluded: ReadonlySet<string> } {
  const registry = allSeeders();
  if (!steps || steps.length === 0) return { steps: registry, autoIncluded: new Set() };
  const byId = new Map(registry.map((s) => [s.id, s]));
  const want = new Set<string>();
  const visit = (id: string): void => {
    if (want.has(id)) return;
    const s = byId.get(id);
    if (!s) return;
    want.add(id);
    for (const dep of s.dependsOn ?? []) visit(dep);
  };
  for (const id of steps) visit(id);
  const named = new Set(steps);
  const autoIncluded = new Set([...want].filter((id) => !named.has(id)));
  return { steps: registry.filter((s) => want.has(s.id)), autoIncluded };
}

function emptySummary(): RunSummary {
  return { created: 0, skipped: 0, cleared: 0, errors: 0, total: 0 };
}

/** Seed the selected steps (all when none given). `dryRun` writes nothing and
 *  reports the action each step WOULD take from its current count.
 *
 *  `onStep` is invoked with each `StepResult` the moment its seeder finishes —
 *  this is what lets the route STREAM per-step progress (ADR 0292). The full
 *  reseed makes hundreds of real service calls and runs well past the 30s
 *  request-timeout; a streaming caller flushes headers first (so the timeout
 *  becomes a no-op) and forwards each `onStep` event, dodging both the 30s
 *  middleware and the ~60s `/api` proxy budget. Non-streaming callers just omit
 *  `onStep` and read the aggregate `RunResult` — same values, one JSON body. */
export async function runExampleDataSeed(
  tenantId: string,
  storage: Storage,
  opts: {
    steps?: readonly string[];
    dryRun?: boolean;
    onStep?: (result: StepResult) => void | Promise<void>;
  } = {},
): Promise<RunResult> {
  const dryRun = opts.dryRun === true;
  const results: StepResult[] = [];
  const summary = emptySummary();

  // LEAK-7: honor the documented `OPENWOP_DEMO_SEED_ENABLED=false` kill-switch
  // for EVERY seeder, not just the agents seeder. SEEDING.md / WHITE-LABEL.md
  // promise this flag removes seeding entirely; a hardened deploy must not be
  // able to `POST /example-data/run` synthetic workforce/workflow-author data.
  if (!exampleDataSeedEnabled()) {
    return { success: true, dryRun, results: [], summary };
  }

  // Record a completed step: push it to the aggregate AND emit it live. Emitter
  // errors (e.g. a client that hung up mid-stream) must never abort seeding —
  // the seed is idempotent and finishing it leaves the tenant consistent.
  const record = async (result: StepResult): Promise<void> => {
    results.push(result);
    if (opts.onStep) {
      try {
        await opts.onStep(result);
      } catch {
        /* client disconnected / write failed — keep seeding to completion */
      }
    }
  };

  const { steps, autoIncluded } = selectedForSeed(opts.steps);
  for (const s of steps) {
    summary.total += 1;
    const auto = autoIncluded.has(s.id) ? ({ autoIncluded: true } as const) : {};
    try {
      if (dryRun) {
        const have = await s.count(tenantId, storage);
        const action: SeedAction = have > 0 ? 'skipped' : 'created';
        if (action === 'created') summary.created += 1; else summary.skipped += 1;
        await record({
          step: s.id, label: s.label, action, ...auto,
          message: have > 0 ? `${have} already present — would skip` : 'would create',
          details: { present: have },
        });
        continue;
      }
      const { created, details, message } = await s.seed(tenantId, storage);
      const action: SeedAction = created > 0 ? 'created' : 'skipped';
      if (created > 0) summary.created += 1; else summary.skipped += 1;
      await record({
        step: s.id, label: s.label, action, ...auto,
        message: message ?? (created > 0 ? `${created} created` : 'already present — skipped'),
        ...(details ? { details } : {}),
      });
    } catch (err) {
      summary.errors += 1;
      await record({
        step: s.id, label: s.label, action: 'error', ...auto,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { success: summary.errors === 0, dryRun, results, summary };
}

/** Clear the selected steps (all when none given). Never dry-run (destructive
 *  actions are confirmed in the UI instead). */
export async function runDemoClear(
  tenantId: string,
  storage: Storage,
  opts: { steps?: readonly string[]; onStep?: (result: StepResult) => void | Promise<void> } = {},
): Promise<RunResult> {
  const results: StepResult[] = [];
  const summary = emptySummary();
  // Record a completed step + emit it live (streaming). An emitter error (client
  // hung up) must never abort the clear — each seeder's clear is idempotent, so
  // finishing leaves the tenant consistent.
  const record = async (result: StepResult): Promise<void> => {
    results.push(result);
    if (opts.onStep) {
      try { await opts.onStep(result); } catch { /* client gone — keep clearing */ }
    }
  };
  // Clear in reverse registry order so dependents go before their dependencies.
  for (const s of selected(opts.steps).reverse()) {
    summary.total += 1;
    try {
      const { cleared, details } = await s.clear(tenantId, storage);
      summary.cleared += cleared > 0 ? 1 : 0;
      if (cleared === 0) summary.skipped += 1;
      await record({
        step: s.id, label: s.label,
        action: cleared > 0 ? 'cleared' : 'skipped',
        message: cleared > 0 ? `${cleared} cleared` : 'nothing to clear',
        ...(details ? { details } : {}),
      });
    } catch (err) {
      summary.errors += 1;
      await record({
        step: s.id, label: s.label, action: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return { success: summary.errors === 0, dryRun: false, results, summary };
}
