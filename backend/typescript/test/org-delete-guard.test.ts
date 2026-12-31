/**
 * RI-7 / DG-INT-5 (grade-data, architect-ruled) — `deleteOrg` refuses (NON-
 * throwing: `blocked` on the return, mapped to 409 at the route) while the org
 * still holds business rows, instead of orphaning everything org-scoped. Once
 * the content is gone the delete proceeds and cascades the access scaffolding.
 * Also: CRM-5's csm consumer — deleting a CRM company scrubs `crmRef` off csm
 * accounts (the account + health history survive).
 *
 * Sabotage that turns it red (each witnessed by /grade-tests probe):
 *  - `if (businessRows > 0)` refusal dropped                      → blocks while business rows exist
 *  - the guard counts deleteOrg's OWN access-* scaffolding        → … proceeds once emptied
 *  - the csm scrub matching any ref, not this company             → bystander ref intact
 *
 * CEILING: the CRM-5 half registers a COPY of the csm consumer; boot wiring
 * (`csmFeature.registerRoutes`) is not asserted here — see the grade-code note.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { createOrg, deleteOrg, listOrgs } from '../src/host/accessControlService.js';
import { createCompany, deleteCompany } from '../src/features/crm/crmEntitiesService.js';
import { onCrmRecordDeleted } from '../src/host/crmRecordLifecycle.js';
import { registerProposalOrgDeletedHook } from '../src/features/cms/proposalRoutes.js';
import { openProposals, proposals } from '../src/features/cms/proposalStore.js';
import { registerSimulatedVisitOrgDeletedHook } from '../src/features/cms/simulatedVisitRoutes.js';
import { keepSimulatedVisit, listSimulatedVisits } from '../src/features/cms/simulatedVisitStore.js';
import { createAccount, getAccount, scrubCrmRefsForDeletedCompany } from '../src/features/csm/accountsService.js';

const T = 'org-guard-t1';

beforeAll(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  // A COPY of the consumer `csmFeature.registerRoutes` registers at app boot
  // (`src/features/csm/feature.ts`) — keep it in sync, including the CSM-13
  // `orgId` pass-through. Same key, so a boot registration would be deduped.
  onCrmRecordDeleted('csm', async ({ tenantId, entity, recordId, orgId }) => {
    if (entity === 'company') await scrubCrmRefsForDeletedCompany(tenantId, recordId, orgId);
  });
});

describe('deleteOrg refuse-while-populated (RI-7)', () => {
  it('blocks while business rows exist, proceeds once emptied', async () => {
    const org = await createOrg({ tenantId: T, createdBy: 'test', name: 'Guarded Org' });
    const company = await createCompany({ tenantId: T, orgId: org.orgId, createdBy: 'test', name: 'Resident Co', domain: 'resident.test' });

    const blocked = await deleteOrg(org.orgId);
    expect(blocked.org).toBe(false);
    expect(blocked.blocked?.rows).toBeGreaterThanOrEqual(1); // the CRM company
    expect((await listOrgs(T)).some((o) => o.orgId === org.orgId)).toBe(true); // org survives

    await deleteCompany(T, org.orgId, company.companyId);
    const ok = await deleteOrg(org.orgId);
    expect(ok.org).toBe(true);
    expect(ok.blocked).toBeUndefined();
    expect((await listOrgs(T)).some((o) => o.orgId === org.orgId)).toBe(false);
  });
});

describe('what a site keeps beside its pages does not hold its organisation', () => {
  // Sabotage: take 'cms:proposal' out of `SITE_RECORDS`.
  it('an open suggestion goes with the organisation', async () => {
    registerProposalOrgDeletedHook();
    const org = await createOrg({ tenantId: T, createdBy: 'test', name: 'Suggested Org' });
    const now = Date.now();
    await proposals.put({
      proposalId: 'prop-guard', tenantId: T, orgId: org.orgId, pageId: 'p1', userId: 'u1', summary: 'S',
      items: [{ id: 'c1', kind: 'move', sectionId: 's1', state: 'open' }],
      createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(),
    });
    expect(await openProposals(T, org.orgId, 'p1', 'u1')).toHaveLength(1);
    expect(await deleteOrg(org.orgId)).toMatchObject({ org: true });
    expect(await proposals.get('prop-guard')).toBeNull();
  });

  // Sabotage: take 'cms:simulated-visit' out of `SITE_RECORDS`.
  it('a kept simulated visit goes with the organisation', async () => {
    registerSimulatedVisitOrgDeletedHook();
    const org = await createOrg({ tenantId: T, createdBy: 'test', name: 'Visited Org' });
    await keepSimulatedVisit({ visitId: 'sim-guard', tenantId: T, orgId: org.orgId, pageId: 'p1', version: 1, task: 'T', tries: [] });
    expect(await listSimulatedVisits(T, org.orgId, 'p1')).toHaveLength(1);
    expect(await deleteOrg(org.orgId)).toMatchObject({ org: true });
    expect(await listSimulatedVisits(T, org.orgId, 'p1')).toEqual([]);
  });
});

describe('csm crmRef scrub on company delete (CRM-5)', () => {
  it('scrubs the ref, keeps the account; bystander ref intact', async () => {
    const org = await createOrg({ tenantId: T, createdBy: 'test', name: 'CSM Org' });
    const doomedCo = await createCompany({ tenantId: T, orgId: org.orgId, createdBy: 'test', name: 'Doomed Co', domain: 'doomed.test' });
    const keeperCo = await createCompany({ tenantId: T, orgId: org.orgId, createdBy: 'test', name: 'Keeper Co', domain: 'keeper.test' });

    const doomedAcct = await createAccount({ tenantId: T, name: 'Doomed Account', crmRef: { orgId: org.orgId, companyId: doomedCo.companyId } });
    const keeperAcct = await createAccount({ tenantId: T, name: 'Keeper Account', crmRef: { orgId: org.orgId, companyId: keeperCo.companyId } });

    await deleteCompany(T, org.orgId, doomedCo.companyId);

    const doomedAfter = await getAccount(doomedAcct.accountId);
    expect(doomedAfter).not.toBeNull(); // account survives
    expect(doomedAfter!.crmRef).toBeUndefined(); // ref scrubbed
    expect((await getAccount(keeperAcct.accountId))!.crmRef?.companyId).toBe(keeperCo.companyId);
  });
});
