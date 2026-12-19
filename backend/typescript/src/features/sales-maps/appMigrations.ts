/**
 * ADR 1241 S4 — the body of the app migration(s) for the sales-map geocode cache. The
 * numbered slot (version, name, owners) stays in `host/appMigrations.ts`, which
 * keeps the sequence contiguous and the latest version fixed whatever is composed;
 * a build without this feature runs the slot as a logged no-op. Moved verbatim
 * (same logger name, same log events); the body loads its module on first use.
 */
import type { AppMigrationRun } from '../../host/featureContributions.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('host.appMigrations');

export const salesMapsAppMigrations: Readonly<Record<string, AppMigrationRun>> = {
  // APP_MIGRATION 26 — ADR 1034 D11
  async 'rekey-geocode-cache'(): Promise<void> {
    const { rekeyLegacyGeocodes } = await import('./entities/geocode.js');
    log.info('app_migration_geocode_rekeyed', { rekeyed: await rekeyLegacyGeocodes() });
  },
};
