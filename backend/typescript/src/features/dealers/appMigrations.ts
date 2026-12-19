/**
 * ADR 1241 S4 — the body of the app migration(s) for dealer partner tokens. The
 * numbered slot (version, name, owners) stays in `host/appMigrations.ts`, which
 * keeps the sequence contiguous and the latest version fixed whatever is composed;
 * a build without this feature runs the slot as a logged no-op. Moved verbatim
 * (same logger name, same log events); the body loads its module on first use.
 */
import type { AppMigrationRun } from '../../host/featureContributions.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('host.appMigrations');

export const dealersAppMigrations: Readonly<Record<string, AppMigrationRun>> = {
  // APP_MIGRATION 25 — ADR 1034 D9
  async 'rekey-partner-tokens-hashed'(): Promise<void> {
    const { rekeyLegacyPartnerTokens } = await import('./entities/registration.js');
    log.info('app_migration_partner_tokens_hashed', { rekeyed: await rekeyLegacyPartnerTokens() });
  },
};
