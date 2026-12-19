/**
 * ADR 1241 S4 — the body of the app migration(s) for the commerce catalog. The
 * numbered slot (version, name, owners) stays in `host/appMigrations.ts`, which
 * keeps the sequence contiguous and the latest version fixed whatever is composed;
 * a build without this feature runs the slot as a logged no-op. Moved verbatim
 * (it logs nothing of its own); the body loads its module on first use.
 */
import type { AppMigrationRun } from '../../host/featureContributions.js';

export const commerceAppMigrations: Readonly<Record<string, AppMigrationRun>> = {
  // APP_MIGRATION 12 — ADR 0410 Phase 1
  async 'commerce-products-to-content-kernel'(): Promise<void> {
    const { migrateProductsToKernel } = await import('./commerceService.js');
    await migrateProductsToKernel();
  },
};
