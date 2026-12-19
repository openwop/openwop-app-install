/**
 * PIC-1 — plan→vendor referential integrity. The production-intelligence plan
 * path (`savePlan` → `cleanRecommendations`) persisted any
 * `matchingVendors[].vendorId` verbatim, so a model-fabricated vendor
 * (`vnd:ghost-does-not-exist`, no directory row) survived the durable write and
 * rendered as a real recommendation. This pins the fix: a recommended vendorId
 * that is not in the tenant/org vendor directory is DROPPED (a dangling
 * reference is never persisted); real vendors are kept.
 *
 * w32 (grade-tests): the directory the check consults is ORG-scoped, so a vendor
 * id that exists in ANOTHER org of the same tenant (or in another tenant) must be
 * dropped too — the single ghost-id case could not tell an org-scoped check from a
 * tenant-wide one. The file no longer boots the app: `savePlan` takes the org as a
 * string, so a memory store is the whole fixture.
 *
 * PIC-7 source proposal (2026-11-22, qualification UNRUN): new/draft writes take
 * a real vendor's name/type from the scoped directory, not model labels. The
 * original failing ID/name/type oracle below is retained as an ordinary test.
 * Non-draft retries preserve their ordered label snapshots; directory changes
 * alone do not refresh approved content. All other cleaned content remains guarded.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createVendor, updateVendor, savePlan, transitionPlan, getPlan, __resetProduction, type ProductionPlan } from '../src/features/production/productionService.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';

const TENANT = 'user:pic1-tenant';
const OTHER_TENANT = 'user:pic1-other-tenant';
const ORG = 'org-pic1';
const OTHER_ORG = 'org-pic1-b';

async function vendorIn(tenantId: string, orgId: string, name: string): Promise<string> {
  const v = await createVendor({ tenantId, orgId, type: 'agency', name, capabilities: [], priceRanges: [], createdBy: 'u-1' });
  return v.vendorId;
}

async function persistedVendorIds(matchingVendors: { vendorId: string; name: string; type: string; matchReason: string }[]): Promise<string[]> {
  const plan = await savePlan({
    tenantId: TENANT, orgId: ORG,
    strategySummary: 'Strategy',
    recommendations: [{ assetType: 'video', executionRoute: 'contractor', rationale: 'r', matchingVendors }],
  });
  const persisted = await getPlan(TENANT, ORG, plan.planId);
  return (persisted?.recommendations[0]?.matchingVendors ?? []).map((mv) => mv.vendorId);
}

beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
  await __resetProduction();
});

describe('PIC-1 — plan→vendor referential integrity', () => {
  it('drops a fabricated matchingVendor (no directory row) but keeps the real one', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const ids = await persistedVendorIds([
      { vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'in the directory' },
      { vendorId: 'vnd:ghost-does-not-exist', name: 'Ghost Co', type: 'agency', matchReason: 'hallucinated' },
    ]);
    expect(ids, 'exactly the real vendor survives — no dangling reference, no over-drop').toEqual([realVendorId]);
  });

  it('drops a vendor that exists only in ANOTHER org of the same tenant', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const otherOrgVendorId = await vendorIn(TENANT, OTHER_ORG, 'Other Org Vendor');
    const ids = await persistedVendorIds([
      { vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'same org' },
      { vendorId: otherOrgVendorId, name: 'Other Org Vendor', type: 'agency', matchReason: 'another org' },
    ]);
    expect(ids, 'the directory is org-scoped: another org\'s vendor is not this plan\'s reference').toEqual([realVendorId]);
  });

  it('drops a vendor that exists only in ANOTHER tenant', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const otherTenantVendorId = await vendorIn(OTHER_TENANT, ORG, 'Other Tenant Vendor');
    const ids = await persistedVendorIds([
      { vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'same tenant' },
      { vendorId: otherTenantVendorId, name: 'Other Tenant Vendor', type: 'agency', matchReason: 'another tenant' },
    ]);
    expect(ids).toEqual([realVendorId]);
  });

  it('PIC-7: a real vendor id persists the DIRECTORY name and type, not the model\'s', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const plan = await savePlan({
      tenantId: TENANT, orgId: ORG,
      strategySummary: 'Strategy',
      recommendations: [{
        assetType: 'video', executionRoute: 'contractor', rationale: 'r',
        matchingVendors: [{ vendorId: realVendorId, name: 'Acme Premium Partners', type: 'contractor', matchReason: 'model-labelled' }],
      }],
    });
    const mv = (await getPlan(TENANT, ORG, plan.planId))?.recommendations[0]?.matchingVendors?.[0];
    expect(mv?.vendorId).toBe(realVendorId);
    expect({ name: mv?.name, type: mv?.type }).toEqual({ name: 'Real Vendor', type: 'agency' });
    expect(plan.recommendations[0]?.matchingVendors?.[0]?.vendorId).toBe(realVendorId);
    expect(plan.recommendations[0]?.matchingVendors?.[0]?.name).toBe('Real Vendor');
    expect(plan.recommendations[0]?.matchingVendors?.[0]?.type).toBe('agency');
  });

  it('PIC-7: a draft write refreshes canonical labels and bounds only the model matchReason', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const input = {
      tenantId: TENANT, orgId: ORG, planId: 'pln:pic7-draft', strategySummary: 'Strategy',
      recommendations: [{ assetType: 'video', executionRoute: 'contractor', rationale: 'r', matchingVendors: [
        { vendorId: realVendorId, name: 'Model label', type: 'contractor', matchReason: `  ${'A practical reason. '.repeat(10)}  ` },
      ] }],
    };
    const first = await savePlan(input);
    expect(first.recommendations[0]?.matchingVendors).toEqual([{ vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'A practical reason. '.repeat(6) }]);
    expect((await getPlan(TENANT, ORG, first.planId))?.recommendations).toEqual(first.recommendations);
    expect(await updateVendor(TENANT, ORG, realVendorId, { name: 'Renamed Directory Vendor', type: 'contractor' })).toMatchObject({ name: 'Renamed Directory Vendor', type: 'contractor' });
    const revised = await savePlan(input);
    expect(revised.status).toBe('draft');
    expect(revised.generatedAt).toBe(first.generatedAt);
    expect(revised.recommendations[0]?.matchingVendors).toEqual([{ vendorId: realVendorId, name: 'Renamed Directory Vendor', type: 'contractor', matchReason: 'A practical reason. '.repeat(6) }]);
    expect((await getPlan(TENANT, ORG, revised.planId))?.recommendations).toEqual(revised.recommendations);
  });

  it('PIC-7: missing model names are still dropped while an advisory model type cannot override the directory', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const plan = await savePlan({ tenantId: TENANT, orgId: ORG, strategySummary: 'Strategy', recommendations: [{
      assetType: 'video', executionRoute: 'agency', rationale: 'r', matchingVendors: [
        { vendorId: realVendorId, type: 'agency', matchReason: 'missing name' },
        { vendorId: realVendorId, name: '   ', type: 'agency', matchReason: 'blank name' },
        { vendorId: realVendorId, name: 'Still required', type: 'wizard', matchReason: 'bounded model rationale' },
      ],
    }] });
    const expected = [{ vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'bounded model rationale' }];
    expect(plan.recommendations[0]?.matchingVendors).toEqual(expected);
    expect((await getPlan(TENANT, ORG, plan.planId))?.recommendations[0]?.matchingVendors).toEqual(expected);
  });

  it.each(['approved', 'in_production', 'completed'] as const)('PIC-7: %s keeps its label snapshot on a same-intent retry after a rename, but refuses changed content', async (status) => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const otherVendorId = await vendorIn(TENANT, ORG, 'Other Vendor');
    const input = {
      tenantId: TENANT, orgId: ORG, planId: 'pln:pic7-frozen', strategySummary: 'Strategy',
      recommendations: [{ assetType: 'video', executionRoute: 'agency', rationale: 'r', matchingVendors: [
        { vendorId: 'vnd:ghost-does-not-exist', name: 'Ghost', type: 'agency', matchReason: 'dropped before the real row' },
        { vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'Original rationale' },
      ] }],
    };
    const recommendation = input.recommendations[0];
    if (!recommendation) throw new Error('fixture: expected the non-draft recommendation');
    const created = await savePlan(input);
    const approved = await transitionPlan(TENANT, ORG, created.planId, status, 'u-alice');
    expect(approved, 'fixture: real status transition').toMatchObject({ status, updatedBy: 'u-alice' });
    expect(approved?.recommendations[0]?.matchingVendors).toEqual([{ vendorId: realVendorId, name: 'Real Vendor', type: 'agency', matchReason: 'Original rationale' }]);
    expect(await updateVendor(TENANT, ORG, realVendorId, { name: 'New Directory Name', type: 'contractor' })).toMatchObject({ name: 'New Directory Name', type: 'contractor' });
    expect(await getPlan(TENANT, ORG, created.planId), 'a directory edit does not rewrite a stored plan').toStrictEqual(approved);
    const retry = savePlan(input); // the same raw intent, including the dropped ghost
    await expect(retry, 'same-intent retry must remain eligible after the directory rename').resolves.toMatchObject({ status });
    const retried = await retry;
    expect(retried.status).toBe(status);
    expect(retried.generatedAt).toBe(created.generatedAt);
    expect(retried.recommendations).toStrictEqual(approved?.recommendations);
    expect((await getPlan(TENANT, ORG, created.planId))?.recommendations).toStrictEqual(approved?.recommendations);
    const beforeRefusal = await getPlan(TENANT, ORG, created.planId);
    await expect(savePlan({ ...input, recommendations: [{ ...recommendation, matchingVendors: [
      { vendorId: realVendorId, name: 'New Directory Name', type: 'contractor', matchReason: 'Changed actual rationale' },
    ] }] })).rejects.toMatchObject({ code: 'conflict', httpStatus: 409, details: { reason: 'plan_not_draft', status } });
    expect(await getPlan(TENANT, ORG, created.planId), 'refusal writes neither content nor bookkeeping').toStrictEqual(beforeRefusal);
    await expect(savePlan({ ...input, recommendations: [{ ...recommendation, matchingVendors: [
      { vendorId: otherVendorId, name: 'Other Vendor', type: 'agency', matchReason: 'Original rationale' },
    ] }] })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'plan_not_draft' } });
    expect(await getPlan(TENANT, ORG, created.planId)).toStrictEqual(beforeRefusal);
  });

  it('PIC-7: legacy duplicate/order-sensitive snapshots stay positional until an explicit return to draft', async () => {
    const realVendorId = await vendorIn(TENANT, ORG, 'Real Vendor');
    const one = { vendorId: realVendorId, name: 'Model label', type: 'contractor', matchReason: 'first rationale' };
    const two = { ...one, matchReason: 'second rationale' };
    const input = {
      tenantId: TENANT, orgId: ORG, planId: 'pln:pic7-legacy', strategySummary: 'Strategy',
      recommendations: [
        { assetType: 'video', executionRoute: 'agency', rationale: 'r1', matchingVendors: [one, two] },
        { assetType: 'design', executionRoute: 'agency', rationale: 'r2', matchingVendors: [{ ...one, matchReason: 'third rationale' }] },
      ],
    };
    const firstRecommendation = input.recommendations[0];
    const secondRecommendation = input.recommendations[1];
    if (!firstRecommendation || !secondRecommendation) throw new Error('fixture: expected both legacy recommendations');
    const created = await savePlan(input);
    const approved = await transitionPlan(TENANT, ORG, created.planId, 'approved', 'u-alice');
    expect(approved, 'fixture: approved plan exists').not.toBeNull();
    if (!approved) throw new Error('fixture: approved legacy plan was not returned');
    // Only this setup emulates a pre-PIC7 stored row. All save/get/transition and
    // refusal assertions use actual services; post-fix create cannot mint these
    // historical divergent labels for a repeated directory id.
    const legacy: ProductionPlan = { ...approved, recommendations: approved.recommendations.map((rec, r) => ({
      ...rec, matchingVendors: rec.matchingVendors?.map((mv, v) => ({ ...mv, name: `Legacy ${r}:${v}`, type: r === 0 && v === 1 ? 'contractor' as const : 'agency' as const })),
    })) };
    await new DurableCollection<ProductionPlan>('production:plan', (p) => p.planId, undefined, (p) => p.tenantId).put(legacy);
    expect(await getPlan(TENANT, ORG, created.planId), 'fixture: exact legacy snapshot is actually stored').toStrictEqual(legacy);
    expect(await updateVendor(TENANT, ORG, realVendorId, { name: 'Current Directory', type: 'contractor' })).toMatchObject({ name: 'Current Directory', type: 'contractor' });
    const retry = savePlan(input);
    await expect(retry, 'legacy ordered snapshot remains an eligible same-intent retry').resolves.toMatchObject({ planId: created.planId });
    const again = await retry;
    expect(again.recommendations, 'no ID-only map may collapse distinct stored label positions').toStrictEqual(legacy.recommendations);
    expect((await getPlan(TENANT, ORG, created.planId))?.recommendations).toStrictEqual(legacy.recommendations);
    const beforeRefusal = await getPlan(TENANT, ORG, created.planId);
    await expect(savePlan({ ...input, recommendations: [{ ...firstRecommendation, matchingVendors: [two, one] }, secondRecommendation] })).rejects.toMatchObject({ code: 'conflict', details: { reason: 'plan_not_draft' } });
    expect(await getPlan(TENANT, ORG, created.planId), 'swapping real rationales is a content change, not a label rename').toStrictEqual(beforeRefusal);
    await transitionPlan(TENANT, ORG, created.planId, 'draft', 'u-alice');
    const refreshed = await savePlan(input);
    expect(refreshed.status).toBe('draft');
    expect(refreshed.recommendations.flatMap((rec) => rec.matchingVendors ?? []).map(({ vendorId, name, type }) => ({ vendorId, name, type }))).toEqual(Array.from({ length: 3 }, () => ({ vendorId: realVendorId, name: 'Current Directory', type: 'contractor' })));
    expect((await getPlan(TENANT, ORG, created.planId))?.recommendations).toStrictEqual(refreshed.recommendations);
  });
});
