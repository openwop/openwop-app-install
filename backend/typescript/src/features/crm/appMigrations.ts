/**
 * ADR 1241 S4 — the bodies of the app migrations that touch only CRM data. The
 * numbered slots (version, name, owners) stay in `host/appMigrations.ts`, which
 * keeps the sequence contiguous and the latest version fixed whatever is composed;
 * a build without crm runs these slots as logged no-ops. Moved verbatim (same
 * logger name, same log events); each body loads its module on first use, so the
 * declaration adds nothing to the boot import graph. The slot comments there say
 * why each one exists.
 */
import type { AppMigrationRun } from '../../host/featureContributions.js';
import type { Storage } from '../../storage/storage.js';
import { createLogger } from '../../observability/logger.js';

const log = createLogger('host.appMigrations');

export const crmAppMigrations: Readonly<Record<string, AppMigrationRun>> = {
  // APP_MIGRATION 4 — ADR 0383 (CRM-2)
  async 'backfill-company-size-from-employees'(): Promise<void> {
    const { backfillCompanySizeFromEmployees } = await import('./entities/companies.js');
    const updated = await backfillCompanySizeFromEmployees();
    log.info('app_migration_backfill_company_size', { companiesUpdated: updated });
  },
  // APP_MIGRATION 10 — ADR 0409 Phase 2
  async 'crm-companies-to-content-kernel'(): Promise<void> {
    const { migrateCompaniesToKernel } = await import('./entities/companies.js');
    await migrateCompaniesToKernel();
  },
  // APP_MIGRATION 11 — ADR 0409 Phase 3
  async 'crm-deals-to-content-kernel'(): Promise<void> {
    const { migrateDealsToKernel } = await import('./entities/deals.js');
    await migrateDealsToKernel();
  },
  // APP_MIGRATION 13 — ADR 0409 Phase 2 correction
  async 'crm-company-size-backfill-post-kernel'(): Promise<void> {
    const { backfillCompanySizeFromEmployees } = await import('./entities/companies.js');
    await backfillCompanySizeFromEmployees();
  },
  // APP_MIGRATION 19 — ADR 0508 fold-in (B3)
  async 'retenant-misfiled-crm-org-rows'(storage: Storage): Promise<void> {
    const { retenantMisfiledCrmRows } = await import('./orgScopeRetenant.js');
    const r = await retenantMisfiledCrmRows(storage);
    log.info('app_migration_crm_retenant', {
      examined: r.examined, rewritten: r.rewritten, skippedNoOrg: r.skippedNoOrg,
      skippedOrgMissing: r.skippedOrgMissing, skippedCorrect: r.skippedCorrect,
      skippedWorkspaceTenant: r.skippedWorkspaceTenant, casLost: r.casLost,
      failed: r.failed, byNamespace: r.byNamespace,
    });
    // The uncovered class, NAMED. Companies/deals live in the content kernel,
    // where the primary key embeds the tenant, so moving one is a re-key across
    // five collections — its own migration, with its own ADR. Counting it here is
    // what keeps the gap a number an operator can act on instead of a silence
    // (the failure mode APP_MIGRATION 14 shipped with).
    if (r.kernelResidue > 0) {
      log.warn('app_migration_crm_retenant_kernel_residue', {
        rows: r.kernelResidue,
        note: 'content-kernel crm.company/crm.deal rows are misfiled the same way but are NOT moved here — '
          + 'their key embeds the tenant, so a move is a re-key across entity:record/type/count/ref-idx/term-idx.',
      });
    }
    // This runner is ONE-SHOT, so a row that lost three CAS attempts is NOT
    // picked up by a later boot. Say that plainly rather than implying a self-heal
    // that does not exist: closing these needs a follow-up sweep version.
    if (r.casLost > 0 || r.failed > 0) {
      log.error('app_migration_crm_retenant_incomplete', {
        casLost: r.casLost, failed: r.failed,
        note: 'these rows are still misfiled and this migration is one-shot — ship a follow-up sweep version to close them.',
      });
    }
  },
  // APP_MIGRATION 23 — ADR 0892
  async 'grandfather-crm-on-for-existing-users'(storage: Storage): Promise<void> {
    const { hasAnyKey, storedToggleEnables, crmDependentToggles, TOGGLE_META } = await import('../../host/appMigrations.js');
    const KEY = 'hostext:feature-toggle:crm';
    if ((await storage.kvGet(KEY)) !== null) {
      log.info('app_migration_crm_grandfather', { outcome: 'row-exists' });
      return;
    }
    const hasContacts = await hasAnyKey(storage, 'hostext:crm:contact:');
    let enabledDependent: string | null = null;
    const { BACKEND_FEATURES } = await import('../index.js');
    for (const id of crmDependentToggles(BACKEND_FEATURES)) {
      if (await storedToggleEnables(storage, id)) { enabledDependent = id; break; }
    }
    if (!hasContacts && enabledDependent === null) {
      log.info('app_migration_crm_grandfather', { outcome: 'not-in-use' });
      return;
    }
    const { crmFeature } = await import('./feature.js');
    const def = crmFeature.toggleDefault;
    if (!def) throw new Error('crm toggleDefault missing');
    const row = {
      id: 'crm',
      status: 'on',
      bucketUnit: def.bucketUnit,
      salt: def.salt,
      ...(def.variants !== undefined ? { variants: def.variants } : {}),
      updatedAt: new Date().toISOString(),
      updatedBy: 'app-migration:23',
      overriddenDefaultStatus: def.status,
    };
    if ((await storage.kvGet(KEY)) !== null) return; // first write wins
    await storage.kvSet(KEY, JSON.stringify(row), TOGGLE_META);
    log.info('app_migration_crm_grandfather', { outcome: 'kept-on', hasContacts, enabledDependent });
  },
};
