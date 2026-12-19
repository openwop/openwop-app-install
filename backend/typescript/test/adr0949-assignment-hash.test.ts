/**
 * ADR 0949, correction 2026-12-15: which hash puts a unit in an arm.
 *
 *   1. The legacy hash is pinned by literal values: a record without
 *      `assignmentHash` must never move a unit.
 *   2. Under `sha256-v1` a unit's arms in any two tests are uncorrelated, and each
 *      arm gets its weight, even and uneven. The legacy hash is the positive
 *      control: the same measurement finds its correlation.
 *   3. Every producer stamps a new record, the public read uses the stamp, and a
 *      record that already assigned units keeps the hash it has: Experiments, the
 *      CMS page lane, funnel steps, feature toggles, the recommendation and
 *      merchandising holdouts.
 *
 * What reds it: hashing with djb2 under `sha256-v1` (2), changing djb2 (1),
 * dropping `assignmentHash` from any of the two-way mappings or stamping a record
 * that already ran (3).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { createApp } from '../src/index.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { ASSIGNMENT_HASH, assignWeightedVariant, bucketOf, type AssignmentHash } from '../src/host/variantAssignment.js';
import { assignArm } from '../src/host/experiments/assign.js';
import { contactArmAt } from '../src/host/experiments/contactAssign.js';
import { assignAt } from '../src/host/experiments/runFreeze.js';
import { getExperimentRow, putExperimentRow } from '../src/host/experiments/store.js';
import { registerToggleDefault } from '../src/host/featureToggles/registry.js';
import { getStoredConfig, resolveOne, saveConfig } from '../src/host/featureToggles/service.js';
import type { ToggleConfig } from '../src/host/featureToggles/types.js';
import { createPage, transitionPage } from '../src/features/cms/cmsService.js';
import {
  assignVariantForVisitor, createExperiment, findRunningExperiment, getExperiment, startExperiment, stopExperiment, toEngineExperiment,
  type PageExperiment,
} from '../src/features/cms/pageExperimentsService.js';
import { createDraft, launch, lockPlan } from '../src/features/experiments/experimentsService.js';
import { createFunnel, publicFunnelStep, setStepExperiment, stopStepExperiment, type Funnel } from '../src/features/funnels/funnelsService.js';
import { createPlacement, updatePlacement, type RecoPlacement } from '../src/features/recommendations/recommendationsService.js';
import { applyMerchRules, createMerchRule, type MerchRule } from '../src/features/discovery/discoveryService.js';
import { createProduct } from '../src/features/commerce/commerceService.js';

// Campaign Studio EXP-01 — a plan locks only once the experiment says what it expects
// and why, so every fixture that locks one carries this.
const WHY = { hypothesis: 'A shorter hero lifts signups', rationale: { evidence: 'Most visitors leave before the form.', change: 'A shorter hero section.', audience: 'New visitors.' } } as const;

const UNITS = Array.from({ length: 8 }, (_, i) => `visitor-${i}`);
const AB = [{ key: 'control', weight: 50 }, { key: 'b', weight: 50 }];
const ABC = [{ key: 'a', weight: 20 }, { key: 'b', weight: 30 }, { key: 'c', weight: 50 }];
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

describe('1. both hashes are pinned', () => {
  it('a record without a hash keeps the legacy buckets and arms', () => {
    expect(UNITS.map((u) => bucketOf(u, 'pexp:pinned', 'pexp-salt:pinned'))).toEqual([3018, 9145, 5272, 1399, 7526, 3653, 9780, 5907]);
    expect(UNITS.map((u) => assignWeightedVariant(u, 'pexp:pinned', 'pexp-salt:pinned', AB)).join()).toBe('control,b,b,control,b,control,b,b');
    expect(UNITS.map((u) => assignWeightedVariant(u, 'funnel:f1:step:s1', 'abcd1234', ABC)).join()).toBe('c,a,b,a,c,b,a,c');
  });

  it('sha256-v1 is pinned too: changing it needs a new name', () => {
    expect(UNITS.map((u) => bucketOf(u, 'pexp:pinned', 'pexp-salt:pinned', ASSIGNMENT_HASH))).toEqual([3106, 214, 910, 1336, 416, 4515, 7500, 5317]);
    expect(UNITS.map((u) => assignWeightedVariant(u, 'funnel:f1:step:s1', 'abcd1234', ABC, ASSIGNMENT_HASH)).join()).toBe('b,b,c,c,c,b,a,b');
  });
});

describe('2. independence between tests, and the split', () => {
  const uuid = (seed: string): string => createHash('md5').update(seed).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const VISITORS = Array.from({ length: 6000 }, (_, i) => uuid(`visitor ${i}`));
  const TESTS = Array.from({ length: 12 }, (_, i) => ({ experimentId: `exp:${uuid(`test ${i}`)}`, salt: `exp-salt:${uuid(`salt ${i}`)}` }));

  /** Share in the first arm per test, and the largest |correlation| over all pairs. */
  function measure(weights: readonly number[], hash?: AssignmentHash): { shares: number[]; maxAbsR: number } {
    const arms = weights.map((weight, i) => ({ key: `a${i}`, ref: null, weight }));
    const inFirst = TESTS.map((t) => VISITORS.map((v) => (assignArm({ ...t, arms, ...(hash ? { assignmentHash: hash } : {}) }, v)?.key === 'a0' ? 1 : 0)));
    const shares = inFirst.map((x) => x.reduce<number>((a, b) => a + b, 0) / x.length);
    let maxAbsR = 0;
    for (let i = 0; i < TESTS.length; i++) {
      for (let j = i + 1; j < TESTS.length; j++) {
        let both = 0;
        for (let k = 0; k < VISITORS.length; k++) both += inFirst[i]![k]! * inFirst[j]![k]!;
        const [p, q] = [shares[i]!, shares[j]!];
        maxAbsR = Math.max(maxAbsR, Math.abs((both / VISITORS.length - p * q) / Math.sqrt(p * (1 - p) * q * (1 - q))));
      }
    }
    return { shares, maxAbsR };
  }

  it.each([[[50, 50]], [[90, 10]], [[1, 99]], [[20, 30, 50]]])('weights %j: arms in two tests are uncorrelated and the split holds', (weights) => {
    const { shares, maxAbsR } = measure(weights, ASSIGNMENT_HASH);
    // Sampling noise at 6,000 units is 0.013; the keys are fixed, so this cannot flake.
    expect(maxAbsR).toBeLessThan(0.06);
    const total = weights.reduce((a, b) => a + b, 0);
    const p = weights[0]! / total;
    const se = Math.sqrt((p * (1 - p)) / VISITORS.length);
    for (const share of shares) expect(Math.abs(share - p)).toBeLessThan(4 * se);
  });

  it('positive control: the same measurement finds the legacy correlation', () => {
    expect(measure([50, 50]).maxAbsR).toBeGreaterThan(0.4);
  });
});

async function page() {
  const tenantId = `t-hash-${n++}`;
  const orgId = 'o-hash';
  const p = await createPage({ tenantId, orgId, title: `P ${n}`, createdBy: 'u', sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
  await transitionPage(tenantId, orgId, p.pageId, 'publish', 'u');
  return { tenantId, orgId, pageId: p.pageId };
}
const PAGE_ARMS = [{ key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId: null, weight: 50 }];
const PLAN = { primaryMetric: { kind: 'conversion', name: 'signup' }, baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, minDays: 7, maxDays: 30 };
const visitors = Array.from({ length: 200 }, (_, i) => `vk-${i}`);

describe('3. Experiments and the CMS page lane', () => {
  it('a new Decide test is stamped, launches, and the public assignment uses the stamp', async () => {
    const s = await page();
    const draft = await createDraft(s.tenantId, s.orgId, 'u', { name: 'Hero', ...WHY, surface: { kind: 'cms.page', ref: s.pageId }, arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }] });
    expect(draft.assignmentHash).toBe(ASSIGNMENT_HASH);
    await lockPlan(s.tenantId, s.orgId, draft.experimentId, PLAN);
    const running = await launch(s.tenantId, s.orgId, draft.experimentId, 'u');
    expect(running).toMatchObject({ status: 'running', assignmentHash: ASSIGNMENT_HASH });
    const served = await findRunningExperiment(s.tenantId, s.orgId, s.pageId);
    for (const v of visitors) {
      const want = assignWeightedVariant(v, draft.experimentId, draft.salt, AB, ASSIGNMENT_HASH);
      expect(assignVariantForVisitor(served!, v)?.key).toBe(want);
      expect(contactArmAt(running, v)?.arm).toBe(want);
      expect(assignAt(running, v, '2099-01-01T00:00:00.000Z')?.arm.key).toBe(want);
    }
  });

  it('a draft from before the stamp takes it at launch', async () => {
    const s = await page();
    const draft = await createDraft(s.tenantId, s.orgId, 'u', { name: 'Old draft', ...WHY, surface: { kind: 'cms.page', ref: s.pageId }, arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }] });
    await lockPlan(s.tenantId, s.orgId, draft.experimentId, PLAN);
    const { assignmentHash: _dropped, ...old } = (await getExperimentRow(s.tenantId, s.orgId, draft.experimentId))!;
    await putExperimentRow(old);
    expect((await launch(s.tenantId, s.orgId, draft.experimentId, 'u')).assignmentHash).toBe(ASSIGNMENT_HASH);
    expect((await getExperimentRow(s.tenantId, s.orgId, draft.experimentId))?.assignmentHash).toBe(ASSIGNMENT_HASH);
  });

  it('a CMS test keeps its stamp through start, stop and restart', async () => {
    const s = await page();
    const e = await createExperiment({ ...s, name: 'CMS', variants: PAGE_ARMS, createdBy: 'u' });
    await startExperiment(s.tenantId, s.orgId, s.pageId, e.experimentId, 'u');
    await stopExperiment(s.tenantId, s.orgId, s.pageId, e.experimentId, 'u');
    await startExperiment(s.tenantId, s.orgId, s.pageId, e.experimentId, 'u');
    expect((await getExperiment(s.tenantId, s.orgId, s.pageId, e.experimentId))?.assignmentHash).toBe(ASSIGNMENT_HASH);
  });

  it('a running CMS test from before the stamp keeps every visitor, also after a stop and restart', async () => {
    const s = await page();
    const at = '2026-10-01T00:00:00.000Z';
    const old: PageExperiment = { experimentId: `pexp:old-${n++}`, ...s, name: 'Old', status: 'running', salt: 'pexp-salt:old', variants: PAGE_ARMS, createdBy: 'u', createdAt: at, updatedAt: at, startedAt: at };
    await putExperimentRow(toEngineExperiment(old));
    const want = visitors.map((v) => assignWeightedVariant(v, old.experimentId, old.salt, AB));
    const arms = async (): Promise<Array<string | undefined>> => {
      const served = await findRunningExperiment(s.tenantId, s.orgId, s.pageId);
      return visitors.map((v) => assignVariantForVisitor(served!, v)?.key);
    };
    expect(await arms()).toEqual(want);
    await stopExperiment(s.tenantId, s.orgId, s.pageId, old.experimentId, 'u');
    await startExperiment(s.tenantId, s.orgId, s.pageId, old.experimentId, 'u');
    expect(await arms()).toEqual(want);
    expect((await getExperimentRow(s.tenantId, s.orgId, old.experimentId))?.assignmentHash).toBeUndefined();
  });
});

describe('3. funnel steps', () => {
  it('a new split is stamped on the funnel row and the engine row, served with it, and a stop keeps it', async () => {
    const s = await page();
    const f = await createFunnel({ tenantId: s.tenantId, orgId: s.orgId, createdBy: 'u', name: `F ${n}`, steps: [{ stepId: 's1', kind: 'landing', pageId: s.pageId }] });
    const split: Funnel = (await setStepExperiment(s.tenantId, s.orgId, f.funnelId, 's1', [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: null, weight: 50 }]))!;
    const exp = split.steps[0]!.experiment!;
    expect(exp.assignmentHash).toBe(ASSIGNMENT_HASH);
    expect((await getExperimentRow(s.tenantId, s.orgId, exp.experimentId))?.assignmentHash).toBe(ASSIGNMENT_HASH);
    for (const v of visitors.slice(0, 40)) {
      const served = await publicFunnelStep(s.tenantId, s.orgId, split, 0, v);
      expect(served?.experiment?.variant).toBe(assignWeightedVariant(v, `funnel:${f.funnelId}:step:s1`, exp.salt, AB, ASSIGNMENT_HASH));
    }
    const stopped = await stopStepExperiment(s.tenantId, s.orgId, f.funnelId, 's1');
    expect(stopped?.steps[0]?.experiment?.assignmentHash).toBe(ASSIGNMENT_HASH);
  });
});

describe('3. feature toggles', () => {
  const base = (id: string, over: Partial<ToggleConfig> = {}): ToggleConfig => ({ id, label: id, description: 'x', category: 'CRM', status: 'off', bucketUnit: 'tenant', salt: id, ...over });
  const armsOf = async (id: string): Promise<string[]> => Promise.all(UNITS.map(async (tenantId) => String((await resolveOne(id, { tenantId }))?.variant)));

  it('a toggle that starts splitting takes sha256-v1 and keeps it; a caller cannot choose the hash', async () => {
    const id = 'ab.pinned';
    registerToggleDefault(base(id));
    await saveConfig(base(id, { status: 'on' }), 'test');
    expect((await getStoredConfig(id))?.assignmentHash).toBeUndefined();
    await saveConfig(base(id, { status: 'on', variants: AB }), 'test');
    expect((await getStoredConfig(id))?.assignmentHash).toBe(ASSIGNMENT_HASH);
    expect((await armsOf(id)).join()).toBe('b,b,control,control,b,b,control,control');
    await saveConfig(base(id, { status: 'on', variants: [{ key: 'control', weight: 100 }, { key: 'b', weight: 0 }] }), 'test');
    expect((await getStoredConfig(id))?.assignmentHash).toBe(ASSIGNMENT_HASH);
  });

  it('a toggle that already split traffic keeps the legacy hash through an edit, compiled or stored', async () => {
    const compiled = 'ab.compiled';
    registerToggleDefault(base(compiled, { status: 'on', salt: 'ab.pinned', variants: AB }));
    const before = await armsOf(compiled);
    await saveConfig(base(compiled, { status: 'on', salt: 'ab.pinned', variants: AB, assignmentHash: ASSIGNMENT_HASH }), 'test');
    expect((await getStoredConfig(compiled))?.assignmentHash).toBeUndefined();
    expect(await armsOf(compiled)).toEqual(before);
    expect(before).toEqual(UNITS.map((u) => assignWeightedVariant(u, compiled, 'ab.pinned', AB)));

    const stored = 'ab.stored';
    registerToggleDefault(base(stored));
    await new DurableCollection<ToggleConfig>('feature-toggle', (c) => c.id).put(base(stored, { status: 'on', variants: AB }));
    await saveConfig(base(stored, { status: 'on', variants: AB }), 'test');
    expect((await getStoredConfig(stored))?.assignmentHash).toBeUndefined();
  });
});

describe('3. recommendation and merchandising holdouts', () => {
  const org = { tenantId: 't-hold', orgId: 'o-hold', createdBy: 'u' };

  it('a placement is stamped when its holdout is turned on; resizing an old holdout keeps its cohort', async () => {
    expect((await createPlacement({ ...org, slot: 'pdp', source: 'trending', holdoutPct: 20 })).assignmentHash).toBe(ASSIGNMENT_HASH);
    const none = await createPlacement({ ...org, slot: 'cart', source: 'trending' });
    expect(none.assignmentHash).toBeUndefined();
    expect((await updatePlacement(org.tenantId, org.orgId, none.placementId, { holdoutPct: 10 }))?.assignmentHash).toBe(ASSIGNMENT_HASH);
    const { assignmentHash: _dropped, ...old } = await createPlacement({ ...org, slot: 'home', source: 'trending', holdoutPct: 20 });
    await new DurableCollection<RecoPlacement>('reco:placement', (p) => p.placementId, undefined, (p) => p.tenantId).put(old);
    const resized = await updatePlacement(org.tenantId, org.orgId, old.placementId, { holdoutPct: 30 });
    expect(resized?.holdoutPct).toBe(30);
    expect(resized?.assignmentHash).toBeUndefined();
  });

  it('a merch rule holds back the sessions its own hash names', async () => {
    const [a, b] = await Promise.all(['A', 'B'].map((name) => createProduct({ ...org, type: 'digital', name, price: 10, currency: 'USD' })));
    const rule = await createMerchRule({ ...org, name: 'pin', scope: 'all', actions: [{ kind: 'pin', productId: b!.productId, position: 0 }], holdoutPct: 50 });
    expect(rule.assignmentHash).toBe(ASSIGNMENT_HASH);
    const { assignmentHash: _dropped, ...unstamped } = rule;
    const held = (r: MerchRule): boolean[] => visitors.map((v) => applyMerchRules([a!, b!], [r], 'all', v).appliedRuleIds.length === 0);
    const cohort = (hash?: AssignmentHash): boolean[] => visitors.map((v) => bucketOf(v, rule.ruleId, 'merch-rule-holdout-v1', hash) < 5000);
    expect(held(rule)).toEqual(cohort(ASSIGNMENT_HASH));
    expect(held(unstamped)).toEqual(cohort());
    expect(held(rule)).not.toEqual(held(unstamped));
  });
});
