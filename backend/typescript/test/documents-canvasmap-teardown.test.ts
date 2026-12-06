/**
 * PROBE-DOC-6 (falsifies WF-DOC-7) — `documents:canvasmap` rows must be
 * reachable by tenant teardown.
 *
 * The row's tenant used to live ONLY inside the composite key
 * (`${tenantId}:${orgId}:${canvasId}` — unparseable, tenant ids contain ':'),
 * with no `tenantId` field and no `tenantOf` on the collection, so both
 * teardown probes missed it and mappings survived tenant deletion permanently.
 * Born-red witnessed: with the field write reverted, the purge leaves the row.
 * Re-witnessed (grade-tests w14): dropping `tenantId` from `canvasMap.put` reds the
 * case; a purge that deletes ANY tenant-stamped row reds the wrong-tenant control.
 *
 * The row is written by the REAL producer (`materializeCanvasToDocument`),
 * never hand-shaped by this test — a hand-written fixture would test the
 * test's own shape, not the service's.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createApp } from '../src/index.js';
import { createOrg } from '../src/host/accessControlService.js';
import { __putCanvasForTest } from '../src/host/canvasSurface.js';
import { materializeCanvasToDocument, deleteDocument } from '../src/features/documents/documentsService.js';
import { purgeTenantHostExt, hostExtStorage } from '../src/host/hostExtPersistence.js';

const TENANT = 'org:doc-canvasmap-a';
const OTHER_TENANT = 'org:doc-canvasmap-b';
let ORG = '';
let OTHER_ORG = '';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  // Boot for persistence + the canvas/access seams; no HTTP is exercised, so no listen.
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  ORG = (await createOrg({ tenantId: TENANT, createdBy: 'u-1', name: 'A', ownerSubject: 'u-1' })).orgId;
  OTHER_ORG = (await createOrg({ tenantId: OTHER_TENANT, createdBy: 'u-2', name: 'B', ownerSubject: 'u-2' })).orgId;
});

const canvasmapRows = async (): Promise<ReadonlyArray<{ key: string; value: string }>> =>
  hostExtStorage().kvList('hostext:documents:canvasmap:');

describe('PROBE-DOC-6 — canvasmap rows die with their tenant', () => {
  it('teardown purges THIS tenant\'s mapping and leaves the OTHER tenant\'s (wrong-tenant control)', async () => {
    await __putCanvasForTest({ canvasId: 'cv_map_a', tenantId: TENANT, canvasTypeId: 'canvas.brief', name: 'A brief', state: { content: '# A' }, version: 1 });
    await __putCanvasForTest({ canvasId: 'cv_map_b', tenantId: OTHER_TENANT, canvasTypeId: 'canvas.brief', name: 'B brief', state: { content: '# B' }, version: 1 });
    await materializeCanvasToDocument(TENANT, ORG, 'cv_map_a', 'u-1');
    await materializeCanvasToDocument(OTHER_TENANT, OTHER_ORG, 'cv_map_b', 'u-2');

    const before = await canvasmapRows();
    expect(before.some((r) => r.key.includes('cv_map_a')), 'precondition: the mapping row exists').toBe(true);
    expect(before.some((r) => r.key.includes('cv_map_b'))).toBe(true);

    await purgeTenantHostExt(TENANT);

    const after = await canvasmapRows();
    expect(after.some((r) => r.key.includes('cv_map_a')), 'the purged tenant\'s mapping must be GONE — it used to survive permanently').toBe(false);
    expect(after.some((r) => r.key.includes('cv_map_b')), 'the other tenant\'s mapping must SURVIVE').toBe(true);
  });
});

/** ADR 1169 batch 10 — `deleteDocument` deletes the mapping rows that point at
 *  the deleted document (it used to leave them; read-time self-heal hid it). The
 *  other org's mapping to a different document is the control. */
describe('ADR 1169 — a deleted document takes its canvas mapping with it', () => {
  it('deleteDocument removes the mapping to it and leaves an unrelated mapping', async () => {
    await __putCanvasForTest({ canvasId: 'cv_del_a', tenantId: OTHER_TENANT, canvasTypeId: 'canvas.brief', name: 'Del A', state: { content: '# A' }, version: 1 });
    await __putCanvasForTest({ canvasId: 'cv_del_b', tenantId: OTHER_TENANT, canvasTypeId: 'canvas.brief', name: 'Del B', state: { content: '# B' }, version: 1 });
    const a = await materializeCanvasToDocument(OTHER_TENANT, OTHER_ORG, 'cv_del_a', 'u-2');
    await materializeCanvasToDocument(OTHER_TENANT, OTHER_ORG, 'cv_del_b', 'u-2');
    expect((await canvasmapRows()).some((r) => r.key.includes('cv_del_a')), 'precondition').toBe(true);

    expect(await deleteDocument(OTHER_TENANT, OTHER_ORG, a.documentId)).toBe(true);

    const after = await canvasmapRows();
    expect(after.some((r) => r.key.includes('cv_del_a')), 'the mapping to the deleted document must be gone').toBe(false);
    expect(after.some((r) => r.key.includes('cv_del_b')), 'the mapping to the surviving document must stay').toBe(true);
  });
});
