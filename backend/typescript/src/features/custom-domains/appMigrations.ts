/**
 * ADR 1241 S4 — the body of this feature's app migration. The numbered slot stays in
 * `host/appMigrations.ts`.
 */
import type { AppMigrationRun } from '../../host/featureContributions.js';
import type { Storage } from '../../storage/storage.js';
import { DESIGNED_PAGES_TOGGLE } from '../../host/boundSite.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('host.appMigrations');

export const customDomainsAppMigrations: Readonly<Record<string, AppMigrationRun>> = {
  // APP_MIGRATION 28 — ADR 1362 D5. The designed look became the default. A workspace
  // whose site was already up rode the old default, so it is recorded as off: its look
  // changes when a person changes it. One write for all of them, so a crash leaves
  // either none or every one; a saved row already says what each workspace gets.
  async 'keep-existing-sites-undesigned'(storage: Storage): Promise<void> {
    const KEY = `hostext:feature-toggle:${DESIGNED_PAGES_TOGGLE}`;
    if ((await storage.kvGet(KEY)) !== null) { log.info('app_migration_designed_pages', { outcome: 'row-exists' }); return; }
    const { listAllDomainsForSweep } = await import('../../host/customDomains.js');
    const tenants = [...new Set((await listAllDomainsForSweep()).map((d) => d.tenantId))].sort();
    if (tenants.length === 0) { log.info('app_migration_designed_pages', { outcome: 'no-sites' }); return; }
    const { customDomainsFeature } = await import('./feature.js');
    const def = customDomainsFeature.extraToggleDefaults?.find((t) => t.id === DESIGNED_PAGES_TOGGLE);
    if (!def) throw new Error('designed-pages toggle default missing');
    const row = {
      id: DESIGNED_PAGES_TOGGLE,
      status: def.status,
      bucketUnit: def.bucketUnit,
      salt: def.salt,
      tenantOverrides: Object.fromEntries(tenants.map((t) => [t, { status: 'off' }])),
      updatedAt: new Date().toISOString(),
      updatedBy: 'app-migration:28',
      overriddenDefaultStatus: def.status,
    };
    if ((await storage.kvGet(KEY)) !== null) return; // first write wins
    const { TOGGLE_META } = await import('../../host/appMigrations.js');
    await storage.kvSet(KEY, JSON.stringify(row), TOGGLE_META);
    log.info('app_migration_designed_pages', { outcome: 'kept-off', workspaces: tenants.length });
  },
};
