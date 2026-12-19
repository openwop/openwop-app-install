/**
 * ADR 1241 S4 — the body of the app migration(s) for the priority-matrix toggle grandfathering. The
 * numbered slot (version, name, owners) stays in `host/appMigrations.ts`, which
 * keeps the sequence contiguous and the latest version fixed whatever is composed;
 * a build without this feature runs the slot as a logged no-op. Moved verbatim
 * (same logger name, same log events); the body loads its module on first use.
 */
import type { AppMigrationRun } from '../../host/featureContributions.js';

export const priorityMatrixAppMigrations: Readonly<Record<string, AppMigrationRun>> = {
  // APP_MIGRATION 24 — ADR 0892 (extension): this feature's step of the slot.
  async 'grandfather-planning-on-for-existing-users'(storage): Promise<void> {
    const { grandfatherPlanningToggle } = await import('../../host/appMigrations.js');
    await grandfatherPlanningToggle(storage, { id: 'priority-matrix', dataPrefixes: ['hostext:priority-matrix:list:'], load: async () => (await import('./feature.js')).priorityMatrixFeature });
  },
};
