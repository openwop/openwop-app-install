/**
 * ADR 1169 batch 10 — purging an archived territory model clears `territoryId`
 * on the dealers that pointed at its territories (`dealers:dealer.territoryId`
 * is declared `unlink`). It used to leave them pointing at a deleted row.
 *
 * Red when: `deleteArchivedModel` no longer fires the territory-deleted hook, or
 * the dealers handler is not registered or does not clear the field. A dealer on
 * a territory of a DIFFERENT model is the control and must keep its link.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createOrg } from '../src/host/accessControlService.js';
import { createCompany } from '../src/features/crm/entities/companies.js';
import { createDealer, getDealer } from '../src/features/dealers/entities/dealer.js';
import { archiveModel, createModel, createTerritory, deleteArchivedModel } from '../src/features/territories/entities/territories.js';

const TENANT = 'org:adr1169-terr-unlink';
let ORG = '';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  ORG = (await createOrg({ tenantId: TENANT, createdBy: 'u-1', name: 'A', ownerSubject: 'u-1' })).orgId;
}, 300_000);

describe('ADR 1169 — a purged territory leaves no dealer pointing at it', () => {
  it('deleteArchivedModel unlinks its territories from dealers and leaves other models alone', async () => {
    const company = await createCompany({ tenantId: TENANT, orgId: ORG, name: 'Acme', createdBy: 'u-1' });
    const doomedModel = await createModel(TENANT, ORG, { name: 'Old' }, 'u-1');
    const keptModel = await createModel(TENANT, ORG, { name: 'Kept' }, 'u-1');
    const doomed = await createTerritory(TENANT, ORG, doomedModel.modelId, { name: 'North' }, 'u-1');
    const kept = await createTerritory(TENANT, ORG, keptModel.modelId, { name: 'South' }, 'u-1');
    const d1 = await createDealer(TENANT, ORG, { companyId: company.companyId, name: 'D1', territoryId: doomed.territoryId }, 'u-1');
    const d2 = await createDealer(TENANT, ORG, { companyId: company.companyId, name: 'D2', territoryId: kept.territoryId }, 'u-1');
    expect(d1.territoryId).toBe(doomed.territoryId);

    await archiveModel(TENANT, ORG, doomedModel.modelId, 'u-1');
    await deleteArchivedModel(TENANT, ORG, doomedModel.modelId, 'u-1');

    expect((await getDealer(TENANT, ORG, d1.dealerId)).territoryId, 'the deleted territory must be unlinked').toBeUndefined();
    expect((await getDealer(TENANT, ORG, d2.dealerId)).territoryId, 'a live territory link must stay').toBe(kept.territoryId);
  });
});
