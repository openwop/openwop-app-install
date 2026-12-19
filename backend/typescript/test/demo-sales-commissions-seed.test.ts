/**
 * `demo-sales-commissions` round-trip (ADR 0280) — TST-CVA-1.
 * One AE plan + a computed statement per rep for the quarter(s) they closed won
 * deals — real (non-zero) numbers, one walked to paid; idempotent; clears clean.
 *
 * Red when: the seeder stops skipping an existing rep/period (re-seed creates),
 * stops walking one statement to paid, re-creates the plan on a re-seed, or
 * `clearDemoCommissions` stops deleting the STATEMENT rows. The last one is read
 * straight from the statement store by the old planId: `countDemoCommissions`
 * counts statements only through the surviving demo plans, so it reads 0 for
 * orphan statements once the plans are gone and cannot show the leak.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { openStorage } from '../src/storage/index.js';
import { seedDemoPeople } from '../src/host/demoPeopleSeed.js';
import { seedDemoCrm } from '../src/features/crm/demoCrmSeed.js';
import { seedDemoTerritories } from '../src/features/territories/demoTerritoriesSeed.js';
import { seedDemoCommissions, clearDemoCommissions, countDemoCommissions } from '../src/features/sales-commissions/demoSalesCommissionsSeed.js';
import { listPlans } from '../src/features/sales-commissions/entities/plan.js';
import { listStatements } from '../src/features/sales-commissions/entities/statement.js';
import { listOrgs } from '../src/host/accessControlService.js';

const ON = { status: 'on' as const, bucketUnit: 'tenant' as const };

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  registerToggleDefault({ id: 'crm', salt: 'crm', ...ON });
  registerToggleDefault({ id: 'territories', salt: 'territories', ...ON });
  registerToggleDefault({ id: 'sales-commissions', salt: 'sales-commissions', ...ON });
});

describe('demo-sales-commissions seeder', () => {
  it('seeds a plan + real per-rep statements (draft→approved→paid); idempotent; clears clean', async () => {
    const tenantId = 'demo-comm-t1';
    await seedDemoPeople(tenantId);
    await seedDemoCrm(tenantId);
    await seedDemoTerritories(tenantId);
    const orgId = (await listOrgs(tenantId))[0]!.orgId;

    const first = await seedDemoCommissions(tenantId);

    const plans = (await listPlans(tenantId, orgId)).filter((p) => p.createdBy === 'demo:commissions');
    expect(plans).toHaveLength(1);
    const planId = plans[0]!.planId;

    // Statements exist with real (non-zero) totals, and one reached 'paid'.
    const statements = await listStatements(tenantId, orgId, { planId }, true, undefined);
    expect(statements.length).toBeGreaterThan(0);
    // `created` is exactly the plan plus one per computed statement.
    expect(first.created).toBe(1 + statements.length);
    expect(statements.some((s) => s.total > 0)).toBe(true);
    const paid = statements.filter((s) => s.status === 'paid');
    expect(paid).toHaveLength(1);
    expect(paid[0]!.total).toBeGreaterThan(0);

    // Idempotent.
    const before = await countDemoCommissions(tenantId);
    const second = await seedDemoCommissions(tenantId);
    expect(second.created).toBe(0);
    expect(await countDemoCommissions(tenantId)).toBe(before);

    // Clear → zero.
    await clearDemoCommissions(tenantId);
    expect(await countDemoCommissions(tenantId)).toBe(0);
    expect((await listPlans(tenantId, orgId)).filter((p) => p.createdBy === 'demo:commissions')).toHaveLength(0);
    // No orphan statements: read the statement store by the deleted plan's id.
    expect(await listStatements(tenantId, orgId, { planId }, true, undefined)).toEqual([]);

    expect((await seedDemoCommissions(tenantId)).created).toBeGreaterThan(1);
  });
});
