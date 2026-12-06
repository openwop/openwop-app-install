/**
 * ADR 1169 batch 10 — deleting a parent brand unlinks its child brands
 * (`brand:brand.parentBrandId` is declared `unlink`). It used to leave each
 * child pointing at a deleted brand.
 *
 * Red when: `deleteBrand` no longer clears `parentBrandId` on the children. A
 * brand whose parent survives is the control and must keep its link.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createBrand, deleteBrand, getBrand } from '../src/features/brand/brandService.js';

const TENANT = 'org:adr1169-brand-unlink';
const ORG = 'org-1';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 300_000);

describe('ADR 1169 — a deleted parent brand leaves no child pointing at it', () => {
  it('deleteBrand clears parentBrandId on its children and leaves other parents alone', async () => {
    const parent = await createBrand(TENANT, ORG, 'u-1', { name: 'Parent' });
    const other = await createBrand(TENANT, ORG, 'u-1', { name: 'Other parent' });
    const child = await createBrand(TENANT, ORG, 'u-1', { name: 'Child', parentBrandId: parent.id });
    const sibling = await createBrand(TENANT, ORG, 'u-1', { name: 'Sibling', parentBrandId: other.id });
    expect(child.parentBrandId).toBe(parent.id);

    expect(await deleteBrand(TENANT, parent.id)).toBe(true);

    expect((await getBrand(TENANT, child.id))?.parentBrandId, 'the deleted parent must be unlinked').toBeUndefined();
    expect((await getBrand(TENANT, sibling.id))?.parentBrandId, 'a live parent link must stay').toBe(other.id);
  });
});
