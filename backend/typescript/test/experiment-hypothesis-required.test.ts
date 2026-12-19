/**
 * Campaign Studio EXP-01 — a Decide plan cannot be locked until the experiment says
 * what it expects and why: a hypothesis, the evidence behind it, the change being
 * tested and the audience. The expected effect in words is optional (the plan's `mde`
 * is the number). The rationale is validated closed-world, and frozen once the plan
 * locks.
 *
 * Sabotage (experimentsService.ts), run one at a time and restored by copy:
 *   - dropping the `missingHypothesisFields` check from `lockPlan` reds 1 and 2;
 *   - checking only `hypothesis` reds 1 and 2;
 *   - not refusing an unknown rationale key reds 4;
 *   - not storing `rationale` in `updateDraft` reds 3.
 * The agent surface's half is in `adr0949-p2b-surface.test.ts`.
 */
import { beforeAll, describe, it, expect } from 'vitest';
import { createApp } from '../src/index.js';
import { createPage } from '../src/features/cms/cmsService.js';
import { createDraft, lockPlan, missingHypothesisFields, parseRationale, updateDraft } from '../src/features/experiments/experimentsService.js';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

const PLAN = { primaryMetric: { kind: 'conversion', name: 'signup' }, guardrails: [], baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, minDays: 7, maxDays: 30 };
const ARMS = [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }];
const RATIONALE = { evidence: 'Most visitors leave before the form.', change: 'A shorter hero section.', audience: 'New visitors.' };
let n = 0;
async function draft(extra: Record<string, unknown> = {}): Promise<{ tenantId: string; id: string }> {
  const tenantId = `t-exp01-${Date.now()}-${n++}`;
  const page = await createPage({ tenantId, orgId: 'o', title: 'LP', createdBy: 'u', sections: [{ type: 'hero', data: { heading: 'H' } }] });
  const d = await createDraft(tenantId, 'o', 'u', { name: 'Hero', surface: { kind: 'cms.page', ref: page.pageId }, arms: ARMS, ...extra });
  return { tenantId, id: d.experimentId };
}

describe('EXP-01 — the hypothesis is required before a plan locks', () => {
  it('1. a draft with nothing written is refused, and the refusal lists every missing field in form order', async () => {
    const { tenantId, id } = await draft();
    await expect(lockPlan(tenantId, 'o', id, PLAN)).rejects.toMatchObject({
      code: 'validation_error', httpStatus: 400,
      details: { field: 'hypothesis', reason: 'hypothesis_incomplete', missing: ['hypothesis', 'rationale.evidence', 'rationale.change', 'rationale.audience'] },
    });
  });

  it('2. each required field is demanded on its own; whitespace does not count; the expected effect is optional', async () => {
    for (const [extra, missing] of [
      [{ hypothesis: 'Shorter wins' }, ['rationale.evidence', 'rationale.change', 'rationale.audience']],
      [{ rationale: RATIONALE }, ['hypothesis']],
      [{ hypothesis: 'Shorter wins', rationale: { ...RATIONALE, evidence: '   ' } }, ['rationale.evidence']],
      [{ hypothesis: 'Shorter wins', rationale: { ...RATIONALE, change: '' } }, ['rationale.change']],
      [{ hypothesis: 'Shorter wins', rationale: { evidence: 'e', change: 'c' } }, ['rationale.audience']],
    ] as const) {
      const { tenantId, id } = await draft(extra);
      await expect(lockPlan(tenantId, 'o', id, PLAN), JSON.stringify(extra)).rejects.toMatchObject({ details: { reason: 'hypothesis_incomplete', missing } });
    }
    const { tenantId, id } = await draft({ hypothesis: 'Shorter wins', rationale: RATIONALE });
    const locked = await lockPlan(tenantId, 'o', id, PLAN);
    expect(locked.plan?.planHash).toBeTruthy();
    expect(locked.rationale).toEqual(RATIONALE);
    expect(locked.rationale).not.toHaveProperty('expectedEffect');
  });

  it('3. a refused draft locks after an edit fills it in, and the locked rationale can no longer change', async () => {
    const { tenantId, id } = await draft({ hypothesis: 'Shorter wins' });
    await expect(lockPlan(tenantId, 'o', id, PLAN)).rejects.toMatchObject({ details: { reason: 'hypothesis_incomplete' } });
    const edited = await updateDraft(tenantId, 'o', id, { rationale: { ...RATIONALE, expectedEffect: '  About two points more signups.  ' } });
    expect(edited.rationale).toEqual({ ...RATIONALE, expectedEffect: 'About two points more signups.' });
    expect(missingHypothesisFields(edited)).toEqual([]);
    expect((await lockPlan(tenantId, 'o', id, PLAN)).plan).toBeTruthy();
    await expect(updateDraft(tenantId, 'o', id, { rationale: { ...RATIONALE, audience: 'Everyone' } })).rejects.toMatchObject({ details: { reason: 'plan_locked' } });
  });

  it('4. the rationale is closed-world: unknown keys and non-text values are refused, long text is cut', async () => {
    expect(() => parseRationale({ ...RATIONALE, winner: 'b' })).toThrow(/Unknown rationale field/);
    expect(() => parseRationale({ ...RATIONALE, evidence: 7 })).toThrow(/must be text/);
    expect(() => parseRationale('because')).toThrow(/must be an object/);
    expect(() => parseRationale([RATIONALE])).toThrow(/must be an object/);
    expect(parseRationale({ evidence: 'word '.repeat(1000) }).evidence.length).toBe(1000);
    const { tenantId, id } = await draft();
    await expect(updateDraft(tenantId, 'o', id, { rationale: { ...RATIONALE, notes: 'x' } })).rejects.toMatchObject({ code: 'validation_error', details: { field: 'rationale' } });
    await expect(createDraft(tenantId, 'o', 'u', { name: 'x', surface: { kind: 'cms.page', ref: 'nope' }, arms: ARMS, rationale: 5 })).rejects.toMatchObject({ details: { field: 'rationale' } });
  });
});
