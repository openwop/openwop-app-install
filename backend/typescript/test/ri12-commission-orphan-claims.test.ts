/**
 * ADR 1169 RI-12 — `commissions:deal-claim`: a claim whose statement is gone no longer
 * blocks payment forever.
 *
 * A claim blocks every other statement of its plan from paying the deal, and only its own
 * statement's lanes release it. When the statement is gone (a draft deleted and the
 * release after it failed; an erasure re-key whose repoint lost and whose retry rewrote the
 * claim to a `~orphan` id), nothing released it. Pins:
 *  1. an approved statement whose deal is held by an orphan claim can be marked paid;
 *  2. a draft can be approved over an orphan claim no approved statement carries;
 *  3. a claim of a LIVE statement still blocks (control), and so does an orphan claim on a
 *     deal another approved statement carries, and an orphan younger than the grace;
 *  4. a claim whose statement row EXISTS but fails validation (an older shape, so the
 *     listing drops it) is kept: absence from the listing is not deletion.
 *
 * Sabotage: making `releaseOrphanPlanClaims` release nothing reds 1 and 2; dropping its
 * raw point read (`rowExists`) reds 4.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  approveStatement, markStatementPaid, persistStatement, getStatementRaw, ORPHAN_CLAIM_GRACE_MS,
  type CommissionStatement,
} from '../src/features/sales-commissions/entities/statement.js';
import { claimDeals, listPlanClaims } from '../src/features/sales-commissions/entities/dealClaims.js';

let reset: () => void = () => {};
let kvSet: (key: string, value: string) => Promise<void> = async () => {};
beforeAll(async () => {
  const { initHostExtPersistence, __resetHostExtPersistence } = await import('../src/host/hostExtPersistence.js');
  const { openStorage } = await import('../src/storage/index.js');
  const storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  kvSet = (key, value) => storage.kvSet(key, value);
  reset = __resetHostExtPersistence;
});
afterAll(() => { reset(); });

const T = 't-ri12-comm';
const ORG = 'org-ri12';
const REP = 'rep-ri12';
const MANAGER = 'manager-ri12';
const OLD = new Date(Date.now() - 2 * ORPHAN_CLAIM_GRACE_MS).toISOString();

let n = 0;
function statement(planId: string, period: string, status: CommissionStatement['status'], dealIds: string[]): CommissionStatement {
  const at = new Date().toISOString();
  return {
    statementId: `${planId}:${REP}:${period}`, tenantId: T, orgId: ORG, subjectId: REP, period, planId, currency: 'USD',
    lines: dealIds.map((dealId) => ({ dealId, dealAmount: 100, rate: 5, commission: 5, dealAmountMinor: 10000, commissionMinor: 500 })),
    total: 5 * dealIds.length, totalMinor: 500 * dealIds.length, status, computedAt: at, updatedAt: at,
    ...(status !== 'draft' ? { approvedBy: MANAGER, approvedAt: at } : {}),
  };
}
const planId = (): string => `plan-ri12-${n++}`;

describe('ADR 1169 RI-12 — orphan deal claims', () => {
  it('1. an approved statement can be paid over an orphan claim on its deal', async () => {
    const p = planId();
    const approved = statement(p, '2026-01', 'approved', ['d1']);
    await persistStatement(approved);
    // The claim names a statement no row has: what a lost repoint leaves after the erasure
    // retry rewrites it (`eraseClaimSubjects`, `~orphan`).
    await claimDeals(T, ORG, p, `${p}:user:[erased]~orphan:2026-01`, ['d1'], OLD);
    const paid = await markStatementPaid(T, ORG, approved.statementId, MANAGER);
    expect(paid.status).toBe('paid');
    expect((await listPlanClaims(T, ORG, p)).map((c) => c.statementId)).toEqual([approved.statementId]);
  });

  it('2. a draft can be approved over an orphan claim no approved statement carries', async () => {
    const p = planId();
    const draft = statement(p, '2026-Q1', 'draft', ['d2']);
    await persistStatement(draft);
    // A deleted draft of the same plan whose release failed after the delete.
    await claimDeals(T, ORG, p, `${p}:${REP}:2026-02`, ['d2'], OLD);
    const out = await approveStatement(T, ORG, draft.statementId, MANAGER);
    expect(out.status).toBe('approved');
    expect((await listPlanClaims(T, ORG, p)).map((c) => c.statementId)).toEqual([draft.statementId]);
  });

  it('3. control: a live claim, a deal another approved statement carries, and a fresh orphan still block', async () => {
    const p = planId();
    const live = statement(p, '2026-02', 'approved', ['d3']);
    await persistStatement(live);
    await claimDeals(T, ORG, p, live.statementId, ['d3'], OLD);
    const other = statement(p, '2026-Q1', 'draft', ['d3']);
    await persistStatement(other);
    await expect(approveStatement(T, ORG, other.statementId, MANAGER)).rejects.toMatchObject({ details: { reason: 'deal_already_committed' } });

    // Orphan claim, but an approved statement of the plan carries the deal on its lines:
    // a draft must not take it.
    const p2 = planId();
    await persistStatement(statement(p2, '2026-02', 'approved', ['d4']));
    await claimDeals(T, ORG, p2, `${p2}:gone:2026-03`, ['d4'], OLD);
    const draft2 = statement(p2, '2026-Q1', 'draft', ['d4']);
    await persistStatement(draft2);
    await expect(approveStatement(T, ORG, draft2.statementId, MANAGER)).rejects.toMatchObject({ details: { reason: 'deal_already_committed' } });
    expect((await getStatementRaw(T, ORG, draft2.statementId))?.status).toBe('draft');

    // An orphan younger than the grace (its statement may just not be listed yet).
    const p3 = planId();
    await claimDeals(T, ORG, p3, `${p3}:${REP}:2026-03`, ['d5'], new Date().toISOString());
    const draft3 = statement(p3, '2026-Q1', 'draft', ['d5']);
    await persistStatement(draft3);
    await expect(approveStatement(T, ORG, draft3.statementId, MANAGER)).rejects.toMatchObject({ details: { reason: 'deal_already_committed' } });
  });

  it('4. a claim whose statement row exists but fails validation is kept', async () => {
    const p = planId();
    const legacyId = `${p}:${REP}:2026-04`;
    // A live approved statement in an older shape: the validator rejects it, so the plan
    // listing does not return it, but the row is there and its claim is real.
    await kvSet(`hostext:commissions:commission-statement:${legacyId}`, JSON.stringify({ statementId: legacyId, tenantId: T, orgId: ORG, planId: p, status: 'approved', lines: 'legacy' }));
    await claimDeals(T, ORG, p, legacyId, ['d6'], OLD);
    const draft = statement(p, '2026-Q2', 'draft', ['d6']);
    await persistStatement(draft);
    await expect(approveStatement(T, ORG, draft.statementId, MANAGER)).rejects.toMatchObject({ details: { reason: 'deal_already_committed' } });
    expect((await listPlanClaims(T, ORG, p)).map((c) => c.statementId)).toEqual([legacyId]);
  });
});
