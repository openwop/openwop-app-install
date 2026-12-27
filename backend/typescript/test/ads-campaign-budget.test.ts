/**
 * ADR 0952 P3 (+ residual b) and ADR 1022 D5 — the adapter halves of a budget
 * change, against a local fixture server (no real ad platform, no real token):
 *  - `getCampaignBudget` reads a Meta budget where it lives: on the campaign (CBO)
 *    or on its ONE budgeted ad set (ABO, our own dispatch shape). Budgets split
 *    across ad sets are `budget_split_across_ad_sets`, none is `no_daily_budget`,
 *    and a campaign read under another ad account is `campaign_account_mismatch`.
 *    Google `amountMicros` converts to minor units through the account currency
 *    (USD in `adsCurrencyFixture`: ÷10⁴).
 *  - `updateBudget` writes to that same object (the ad set for ABO).
 *  - `authorizeBudgetOps` lets ONE approved plan approval cover its ops: an op
 *    above the policy threshold that would ask for its own approval proceeds;
 *    an op NOT in the plan (another amount) still asks. It refuses an unapproved
 *    approval and another tenant's.
 *  - ADR 1022 D5: every budget change asks the cap checker; a blocking cap refuses
 *    an increase and allows a decrease, and an unreadable budget or checker
 *    refuses. M1: the checker is told the ledger's org (verified), else the
 *    adapter's own (unverified). Only a ledger row on the WRITTEN ad account
 *    names the org: a colliding campaign id on another account never does.
 * Ownership is stubbed to "owned": the seam has its own witnesses
 * (adr1022-ads-ownership-seam).
 *
 * Sabotage (w86 probes, each alone, all red): ignore the ad-set split; skip the
 * account match; return Google micros unconverted; write ABO to the campaign id;
 * drop the approval status / tenant check or the spend-key mapping in
 * `authorizeBudgetOps`; drop the amount from the spend key; skip the cap checker,
 * treat every change as an increase, swallow a checker error, ignore an
 * unreadable budget; drop the ledger org in `capTargetOrg`; drop the ad-account
 * filter in `capTargetOrg`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { answerCurrencyRead } from './adsCurrencyFixture.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { makeAdsAdapter, setAdsCampaignOwnershipChecker, authorizeBudgetOps, setAdsCapIncreaseChecker, __putDispatchRecordForTests, type AdsCapIncreaseChecker } from '../src/host/adsAdapter.js';
import { capBlocksIncrease } from '../src/features/campaign-intel/spendCaps.js';
import { setGovernancePolicy } from '../src/host/governanceService.js';
import { createCampaignSpendApproval, resolveApproval } from '../src/host/approvalService.js';
import { __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';

const T = 'budget-t';
let srv: http.Server;
let storage: Storage;
let writes: Array<{ path: string; body: Record<string, unknown> }> = [];
const meta: Record<string, string | undefined> = {}; // campaign or ad-set id → daily_budget
const adsetsOf: Record<string, string[]> = {}; // campaignId → its ad-set ids
const googleMicros: Record<string, string> = {};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  process.env.OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN = 'DEV';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  // This file tests the platform write path. Which org owns a campaign is the
  // adapter seam's question, with its own witnesses (adr1022-ads-ownership-seam):
  // here every campaign counts as the acting org's.
  setAdsCampaignOwnershipChecker(async () => true);
  storage = app.locals.storage;
  await __resetConnectionsStore();
  srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (answerCurrencyRead(req.url ?? '', raw, res)) return;
      const url = new URL(req.url ?? '/', 'http://x');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      const sets = /^\/meta\/(\d+)\/adsets$/.exec(url.pathname);
      if (sets) { res.end(JSON.stringify({ data: (adsetsOf[sets[1]!] ?? []).map((id) => ({ id, ...(meta[id] ? { daily_budget: meta[id] } : {}) })) })); return; }
      const m = /^\/meta\/(\d+)$/.exec(url.pathname);
      if (m) {
        if (req.method === 'POST') { writes.push({ path: url.pathname, body }); meta[m[1]!] = String(body.daily_budget); res.end(JSON.stringify({ success: true })); return; }
        const b = meta[m[1]!];
        // account_id: the campaign-owner read (ADR 0952 P9) binds the campaign to act_1 before any money read or write.
        res.end(JSON.stringify(b === undefined ? { id: m[1], account_id: '1' } : { id: m[1], account_id: '1', daily_budget: b })); return;
      }
      if (url.pathname.endsWith('googleAds:search')) {
        const id = /campaign\.id = (\d+)/.exec(String(body.query))?.[1] ?? '';
        // The writer reads the budget's name and amount in one query (ADR 0952 D10); the reader asks for the amount only.
        res.end(JSON.stringify({ results: [{ ...(String(body.query).includes('campaign.campaign_budget') ? { campaign: { campaignBudget: `customers/1/campaignBudgets/${id}` } } : {}), campaignBudget: { amountMicros: googleMicros[id] } }] })); return;
      }
      if (url.pathname.endsWith('campaignBudgets:mutate')) {
        writes.push({ path: url.pathname, body });
        const op = (body.operations as Array<{ update: { resourceName: string } }>)[0]!;
        res.end(JSON.stringify({ results: [{ resourceName: op.update.resourceName }] })); return;
      }
      res.end('{}');
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  process.env.OPENWOP_META_API_BASE = `${base}/meta`;
  process.env.OPENWOP_GOOGLE_ADS_API_BASE = `${base}/google`;
  for (const id of ['meta-ads', 'google-ads']) {
    registerProvider({ id, label: id, kind: 'oauth2', authFlow: 'manual', reach: 'openapi', scopes: { read: [] }, refreshable: true, defaultScopes: [], consumerNodes: [], apiHosts: ['127.0.0.1'] });
    await createSecretConnection({ tenantId: T, provider: id, kind: 'bearer', secret: 'TOK', scope: 'user', userId: 'u1' });
  }
  await storage.insertRun({ runId: 'budget-run', workflowId: 'w', tenantId: T, status: 'pending', inputs: null, metadata: {}, configurable: {}, createdAt: 'x', updatedAt: 'x' });
});
afterAll(async () => {
  for (const k of ['OPENWOP_META_API_BASE', 'OPENWOP_GOOGLE_ADS_API_BASE', 'OPENWOP_GOOGLE_ADS_DEVELOPER_TOKEN']) delete process.env[k];
  await new Promise<void>((r) => srv.close(() => r()));
});
beforeEach(() => { writes = []; });

const adapter = () => makeAdsAdapter({ storage, tenantId: T, runId: 'budget-run', actingUserId: 'u1', orgId: T });

describe('ADR 0952 P3 — getCampaignBudget', () => {
  it('reads Meta CBO daily_budget and Google amountMicros; a split or missing budget is a typed failure, never a guess', async () => {
    meta['11'] = '5000';
    googleMicros['22'] = '75000000'; // 7,500 minor units at ×10⁴
    expect(await adapter().getCampaignBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '11' })).toEqual({ outcome: 'ok', platform: 'meta', dailyBudgetMinor: 5000 });
    expect(await adapter().getCampaignBudget({ platform: 'google', adAccountId: '123-456-7890', campaignId: '22' })).toEqual({ outcome: 'ok', platform: 'google', dailyBudgetMinor: 7500 });
    // ABO — the budget lives on the campaign's one ad set (what our dispatch creates).
    meta['12'] = undefined; adsetsOf['12'] = ['120']; meta['120'] = '3000';
    expect(await adapter().getCampaignBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '12' })).toEqual({ outcome: 'ok', platform: 'meta', dailyBudgetMinor: 3000 });
    // Budgets split across ad sets: no single daily budget to move.
    meta['13'] = undefined; adsetsOf['13'] = ['130', '131']; meta['130'] = '1000'; meta['131'] = '2000';
    expect(await adapter().getCampaignBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '13' })).toEqual({ outcome: 'failed', error: 'budget_split_across_ad_sets' });
    meta['14'] = undefined; adsetsOf['14'] = ['140'];
    expect(await adapter().getCampaignBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '14' })).toEqual({ outcome: 'failed', error: 'no_daily_budget' });
    // Meta campaign ids are global: a campaign read under another accessible account is refused, never reported.
    expect(await adapter().getCampaignBudget({ platform: 'meta', adAccountId: 'act_2', campaignId: '11' })).toEqual({ outcome: 'failed', error: 'campaign_account_mismatch' });
    expect(await adapter().getCampaignBudget({ platform: 'tiktok', adAccountId: '1', campaignId: '1' })).toEqual({ outcome: 'unsupported', platform: 'tiktok', reason: 'not_sandbox_verified' });
    expect(writes).toHaveLength(0);
  });
});

describe('ADR 0952 P3 residual (b) — a Meta budget write goes where the budget lives', () => {
  it('an ABO campaign (our own dispatch shape) gets its ONE ad set updated, never the campaign', async () => {
    // A threshold far above these amounts: `{}` does not clear a threshold another
    // case set (shuffle seed 11 ran the plan case first and this write asked).
    await setGovernancePolicy(T, { adSpend: { approvalThresholdMinor: 10_000_000 } }, 'test');
    meta['15'] = undefined; adsetsOf['15'] = ['150']; meta['150'] = '3000';
    expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '15', dailyBudgetMinor: 4000 })).toMatchObject({ outcome: 'updated', target: '150' });
    expect(writes).toEqual([{ path: '/meta/150', body: { daily_budget: 4000 } }]);
    // A CBO campaign is written on the campaign itself.
    meta['16'] = '5000';
    writes = [];
    expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '16', dailyBudgetMinor: 4500 })).toMatchObject({ outcome: 'updated', target: '16' });
    expect(writes).toEqual([{ path: '/meta/16', body: { daily_budget: 4500 } }]);
    // Split across ad sets: nothing is written.
    meta['17'] = undefined; adsetsOf['17'] = ['170', '171']; meta['170'] = '1'; meta['171'] = '2';
    writes = [];
    expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '17', dailyBudgetMinor: 4500 })).toEqual({ outcome: 'failed', error: 'budget_split_across_ad_sets' });
    expect(writes).toHaveLength(0);
  });
});

describe('ADR 0952 P3 — authorizeBudgetOps', () => {
  it('one approved plan approval covers its ops above the threshold; an op outside the plan still asks', async () => {
    await setGovernancePolicy(T, { adSpend: { approvalThresholdMinor: 1000 } }, 'test');
    // Its own CBO campaign: this case must not depend on case 1 having seeded one.
    meta['18'] = '5000';
    const op = { platform: 'meta' as const, adAccountId: 'act_1', campaignId: '18', dailyBudgetMinor: 6000 };
    const before = await adapter().updateBudget(op);
    expect(before.outcome).toBe('requires_approval');
    expect(writes).toHaveLength(0);

    const plan = await createCampaignSpendApproval({ tenantId: T, spendKind: 'reallocation', platform: 'meta', adAccountId: 'act_1', dailyBudgetMinor: 1000, spendIdemKey: 'realloc:test', proposal: 'p' });
    await expect(authorizeBudgetOps(T, plan.approvalId, [op])).rejects.toThrow(/not approved/);
    await resolveApproval(plan.approvalId, { status: 'approved' });
    await authorizeBudgetOps(T, plan.approvalId, [op]);

    expect(await adapter().updateBudget(op)).toMatchObject({ outcome: 'updated', dailyBudgetMinor: 6000 });
    expect(writes).toEqual([{ path: '/meta/18', body: { daily_budget: 6000 } }]);
    // A different amount is not in the plan: it asks for its own approval.
    expect((await adapter().updateBudget({ ...op, dailyBudgetMinor: 6100 })).outcome).toBe('requires_approval');
    // Another tenant cannot borrow the approval.
    await expect(authorizeBudgetOps('other-tenant', plan.approvalId, [op])).rejects.toThrow(/not approved/);
  });
});

// ADR 1022 D5 — every budget change meets the caps. Before, only launches and
// reallocation asked; `/recommendations/apply` and the core budget node went
// straight to the spend gate, so a breached cap's campaign could be raised.
// Sabotage: drop the checker call in `updateBudget` and the first case writes.
describe('ADR 1022 D5 — updateBudget asks the cap checker', () => {
  const withChecker = async (fn: AdsCapIncreaseChecker, body: () => Promise<void>): Promise<void> => {
    setAdsCapIncreaseChecker(fn);
    try { await body(); } finally { setAdsCapIncreaseChecker((t, target, to) => capBlocksIncrease(t, target, to)); }
  };

  it('a blocking cap refuses an increase, allows a decrease, and an unreadable budget or checker refuses', async () => {
    // A threshold far above these amounts, so the spend gate never stands in for
    // the cap check this case is about (an earlier case set 1000).
    await setGovernancePolicy(T, { adSpend: { approvalThresholdMinor: 10_000_000 } }, 'test');
    meta['31'] = '5000';
    const asked: Array<{ toDailyMinor: number; campaignId: string }> = [];
    await withChecker(async (_t, target, to) => { asked.push({ toDailyMinor: to, campaignId: target.campaignId }); return { capId: 'cap-1', reason: 'cap_enforcing' }; }, async () => {
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '31', dailyBudgetMinor: 6000 })).toEqual({ outcome: 'failed', error: 'cap_enforcing:cap-1' });
      expect(writes).toHaveLength(0);
      // A dry run reports the refusal it would get, not a preview that will fail.
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '31', dailyBudgetMinor: 6000, dryRun: true })).toEqual({ outcome: 'failed', error: 'cap_enforcing:cap-1' });
      // Lowering spend under a breached cap is the safe direction: it goes through.
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '31', dailyBudgetMinor: 4000 })).toMatchObject({ outcome: 'updated', dailyBudgetMinor: 4000 });
      expect(writes).toEqual([{ path: '/meta/31', body: { daily_budget: 4000 } }]);
      // No live budget to compare with ⇒ refused, never assumed a decrease.
      writes = [];
      meta['32'] = undefined; adsetsOf['32'] = ['320', '321']; meta['320'] = '1'; meta['321'] = '2';
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '32', dailyBudgetMinor: 1 })).toEqual({ outcome: 'failed', error: 'budget_unreadable' });
      expect(writes).toHaveLength(0);
    });
    expect(asked[0]).toEqual({ toDailyMinor: 6000, campaignId: '31' });
    await withChecker(async () => { throw new Error('caps store down'); }, async () => {
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '31', dailyBudgetMinor: 100 })).toEqual({ outcome: 'failed', error: 'cap_unreadable' });
    });
    // No covering cap ⇒ the change proceeds as before.
    writes = [];
    await withChecker(async () => null, async () => {
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '31', dailyBudgetMinor: 7000 })).toMatchObject({ outcome: 'updated', dailyBudgetMinor: 7000 }); // an increase
    });
  });

  // CP71CD-10 / M1 — the org a cap check asks about comes from the stamped
  // ledger row, never the adapter's own org (the chain lane's is the tenant).
  it('the checker is asked with the ledger\'s org (verified), else the adapter\'s (unverified)', async () => {
    await setGovernancePolicy(T, { adSpend: { approvalThresholdMinor: 10_000_000 } }, 'test');
    meta['33'] = '5000';
    await __putDispatchRecordForTests({ tenantId: T, platform: 'meta', platformCampaignId: '33', platformAdSetId: 's', platformAdId: 'a33', createdAt: '2026-07-01T00:00:00Z', campaignId: 'mc-33', orgId: 'org-client-b', adAccountId: 'act_1' });
    const seen: Array<Record<string, unknown>> = [];
    await withChecker(async (_t, target) => { seen.push({ ...target }); return null; }, async () => {
      await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '33', dailyBudgetMinor: 4000, dryRun: true });
      await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '31', dailyBudgetMinor: 4000, dryRun: true });
    });
    expect(seen[0]).toMatchObject({ campaignId: '33', orgId: 'org-client-b', orgVerified: true });
    expect(seen[1]).toMatchObject({ campaignId: '31', orgId: T });
    expect(seen[1]!.orgVerified).toBeUndefined();
  });

  // ADR 0571 review follow-up — the ledger row must be on the WRITTEN ad account:
  // a platform campaign id is unique per account, not per tenant.
  it('a colliding campaign id on another client\'s ad account never names the cap check\'s org', async () => {
    await setGovernancePolicy(T, { adSpend: { approvalThresholdMinor: 10_000_000 } }, 'test');
    meta['35'] = '5000';
    // Client A's row for campaign 35 is on act_9; the write is on act_1, where no row names an org.
    await __putDispatchRecordForTests({ tenantId: T, platform: 'meta', platformCampaignId: '35', platformAdSetId: 's', platformAdId: 'a35-a', createdAt: '2026-07-01T00:00:00Z', campaignId: 'mc-35a', orgId: 'org-client-a', adAccountId: 'act_9' });
    // Client A's row for 36 on act_9 is listed BEFORE client B's row for 36 on act_1.
    meta['36'] = '5000';
    await __putDispatchRecordForTests({ tenantId: T, platform: 'meta', platformCampaignId: '36', platformAdSetId: 's', platformAdId: 'a36-a', createdAt: '2026-07-01T00:00:00Z', campaignId: 'mc-36a', orgId: 'org-client-a', adAccountId: 'act_9' });
    await __putDispatchRecordForTests({ tenantId: T, platform: 'meta', platformCampaignId: '36', platformAdSetId: 's', platformAdId: 'a36-b', createdAt: '2026-07-01T00:00:00Z', campaignId: 'mc-36b', orgId: 'org-client-b', adAccountId: 'act_1' });
    const seen: Array<Record<string, unknown>> = [];
    await withChecker(async (_t, target) => { seen.push({ ...target }); return null; }, async () => {
      await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '35', dailyBudgetMinor: 4000, dryRun: true });
      await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '36', dailyBudgetMinor: 4000, dryRun: true });
    });
    // 35: A's row on act_9 says nothing about act_1 — the adapter's org, unverified.
    expect(seen[0]).toMatchObject({ campaignId: '35', orgId: T });
    expect(seen[0]!.orgVerified).toBeUndefined();
    // 36: the row on act_1 is B's, so B is the verified org — never A.
    expect(seen[1]).toMatchObject({ campaignId: '36', orgId: 'org-client-b', orgVerified: true });
  });
});

// ADR 0952 D10 — the old value is what the platform answers, logged before the write.
describe('ADR 0952 D10 — a budget write is logged before it happens', () => {
  it('records from and to, refuses a raise it cannot log, and lets a cut through marked not logged', async () => {
    await setGovernancePolicy(T, { adSpend: { approvalThresholdMinor: 10_000_000 } }, 'test');
    setAdsCapIncreaseChecker(async () => null);
    try {
      meta['41'] = '5000';
      expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '41', dailyBudgetMinor: 6000 })).toMatchObject({ outcome: 'updated', dailyBudgetMinor: 6000 });
      const rows = await storage.listAudit({ actionPrefix: 'campaign.ads.', resource: '41', tenantId: T, limit: 20 });
      const intent = rows.find((r) => r.action === 'campaign.ads.intent');
      expect(intent?.payload).toMatchObject({ action: 'budget-updated', from: 5000, to: 6000, actor: 'u1' });
      const result = rows.find((r) => r.action === 'campaign.ads.budget-updated');
      expect((result?.payload as { changeId?: string } | undefined)?.changeId).toBe((intent?.payload as { changeId: string }).changeId);

      writes = [];
      const down = vi.spyOn(storage, 'appendAudit').mockRejectedValue(new Error('audit store down'));
      try {
        expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '41', dailyBudgetMinor: 9000 })).toEqual({ outcome: 'failed', error: 'audit_unavailable' });
        expect(writes).toHaveLength(0);
        expect(await adapter().updateBudget({ platform: 'meta', adAccountId: 'act_1', campaignId: '41', dailyBudgetMinor: 3000 })).toMatchObject({ outcome: 'updated', dailyBudgetMinor: 3000, auditPending: true });
        expect(writes).toEqual([{ path: '/meta/41', body: { daily_budget: 3000 } }]);
      } finally { down.mockRestore(); }
      // A budget the platform did not report cannot prove a cut: refused, nothing written or logged.
      writes = [];
      const before = (await storage.listAudit({ actionPrefix: 'campaign.ads.intent', resource: '43', tenantId: T, limit: 5 })).length;
      delete googleMicros['43'];
      expect(await adapter().updateBudget({ platform: 'google', adAccountId: '123-456-7890', campaignId: '43', dailyBudgetMinor: 1 })).toEqual({ outcome: 'failed', error: 'budget_unreadable' });
      expect(writes).toHaveLength(0);
      expect((await storage.listAudit({ actionPrefix: 'campaign.ads.intent', resource: '43', tenantId: T, limit: 5 })).length).toBe(before);
      // A Google change records the amount the same read answered.
      googleMicros['43'] = '40000000';
      expect(await adapter().updateBudget({ platform: 'google', adAccountId: '123-456-7890', campaignId: '43', dailyBudgetMinor: 3000 })).toMatchObject({ outcome: 'updated' });
      const g = (await storage.listAudit({ actionPrefix: 'campaign.ads.intent', resource: '43', tenantId: T, limit: 5 })).at(-1);
      expect(g?.payload).toMatchObject({ from: 4000, to: 3000 });
    } finally { setAdsCapIncreaseChecker((t, target, to) => capBlocksIncrease(t, target, to)); }
  });
});
