/**
 * The tutorials example-data seeder, contributed through the feature's own
 * `demo.seeders` (ADR 1031) rather than listed in `host/exampleDataSeeders.ts`.
 *
 * Core-shrink Wave 1 (ADR 1241 P5, W1d; SYNTHESIS S4 for this feature): the host
 * registry used to import `tutorialsService` to build this entry, which was the
 * one static edge from a core module into the tutorials package. With the seeder
 * here, a distribution that leaves tutorials out drops it from the example-data
 * program with the rest of the package. The seeder id, copy and behaviour are
 * unchanged; it now runs after the host's own seeders (it depends on none of
 * them).
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import { clearTutorialRows, countTutorialRows, seedTutorials } from './tutorialsService.js';

/**
 * ADR 0488 D1/D3 — makes the shipped tutorials EDITABLE in this workspace.
 *
 * Deliberately NOT framed as demo content: unlike every other seeder, the
 * artifact already exists and is already readable. `/tutorials` serves the
 * shipped library from the in-repo seed floor whether or not this ever runs.
 * What seeding adds is OWNERSHIP — kernel rows the workspace can edit and
 * localize (ADR 0406 overlays), which the Tutor agent then reads back.
 *
 * Which is why "clear" here means REVERT TO SHIPPED, not "remove the tutorials".
 * The description says so in as many words: a clear discards this workspace's
 * edits, and the tutorials keep working. Nobody should be able to lose authored
 * content by tidying up example data.
 *
 * Idempotent and non-destructive on re-seed: a row the workspace has customised
 * is never overwritten by a redeploy (`ext.customizedAt` guards it), and a row
 * already at the current `seedVersion` is skipped.
 */
export const tutorialsSeeder: ExampleDataSeeder = {
  id: 'tutorials',
  label: 'Editable tutorials',
  // §Correction (grade-code `TUT-13` / grade-data `LOC-1`): this description
  // used to promise the workspace could "rewrite them for your team and
  // translate them into your locales". Neither is possible yet — tutorials ship
  // no tenant write path (generic entity writes are refused on system types),
  // and no locale is read back on this surface. The copy now states what
  // seeding ACTUALLY does today; the editing/translation lane is ADR 0488 P6
  // work and the promise returns with it.
  description: 'Copies the shipped product tutorials into this workspace as your own content rows (ADR 0488), so the AI Tutor answers from your workspace\'s copy rather than the shipped library. Editing and per-locale translation of these rows are not available yet. The tutorials at /tutorials work with or without this; seeding only gives you ownership of them. Clearing reverts to the shipped text — it does not remove the tutorials.',
  async count(tenantId) {
    return countTutorialRows(tenantId);
  },
  async seed(tenantId) {
    // A throw here would be recorded as `action:'error'` and would flip the
    // WHOLE example-data run to success:false, so one optional seeder would make
    // seeding a workspace look broken. It is downgraded to a skip — but the
    // REASON is no longer asserted.
    //
    // §Correction (grade-data `TUT-2`): this catch used to report every failure
    // as "the Entities feature is not enabled". That diagnosis was a guess, and
    // it was wrong: `entitiesService` gates at the ROUTE layer, not the service,
    // so an off toggle does NOT make this throw. What actually threw was a
    // schema defect in the tutorial type — and because the operator was told a
    // confident, plausible, wrong cause on every run, the dead kernel lane
    // stayed invisible for the program's whole lifetime. A blanket catch may
    // decide the SEVERITY of a failure; it must never invent its CAUSE.
    try {
      const r = await seedTutorials(tenantId);
      return { created: r.created, details: { updated: r.updated, skipped: r.skipped } };
    } catch (err) {
      return {
        created: 0,
        details: {
          skipped: 'tutorials could not be copied into this workspace — /tutorials still serves the shipped library',
          error: String(err),
        },
      };
    }
  },
  async clear(tenantId) {
    const r = await clearTutorialRows(tenantId);
    return { cleared: r.cleared, details: { note: 'reverted to the shipped tutorial text' } };
  },
};
