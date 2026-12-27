/**
 * ADR 0695 sweep (2026-12-19) — the other read-modify-write counters.
 *
 * unique-kill: backend/typescript/src/features/team-intent-ledger/decisionSuggester.ts — `takeBudget` back to get-then-put grants all 40 concurrent takers against a cap of 10; no existing test runs concurrent takers (the same holds for each sibling site in the ADR 0695 sweep table)
 *
 * ADR 0695 fixed `recordUsage`, which lost 49 of 50 concurrent increments in ONE
 * process: every caller awaited the same `get`, all read N, all wrote N+1. The
 * user's decision was "implemented + audit similar counters". Each leg below is
 * one site the sweep found with the same shape, driven with concurrent callers on
 * the in-memory backend (single process — the interleave is the event loop, not
 * a multi-instance deploy). Each was red on the pre-fix code; the reds are
 * recorded in the ADR's sweep note.
 *
 * Every behavioural leg asserts the exact count. Where a site may refuse under
 * contention (the budget/quota gates fail closed), the leg asserts CONSERVATION
 * instead — granted + refused === N and the stored counter equals granted —
 * because a refusal is visible and a lost update is not.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initHostExtPersistence, hostExtStorage } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { recordNav, navReport } from '../src/features/analytics/navTelemetryService.js';
import { recordAnswer, noteAnswerUsed, listAnswers } from '../src/features/job-search/autopilot/answerBank.js';
import { takeDecisionBudgetForTest } from '../src/features/team-intent-ledger/decisionSuggester.js';
import { takeDriftBudget } from '../src/features/team-intent-ledger/driftCheck.js';
import { usageEvidenceStore } from '../src/host/usageEvidence.js';
import { __chargeUploadQuotaForTest, __uploadUsageForTest } from '../src/routes/mediaAssets.js';
import { __bumpDomainsVersionForTest } from '../src/host/customDomains.js';
import { appendStrategyRevision, listStrategyRevisions } from '../src/features/strategy/revisions.js';
import type { Strategy } from '../src/features/strategy/types.js';
import { recordEmbedUsage, checkEmbedBudget } from '../src/features/kb/embedBudget.js';
import { postSystemNotice } from '../src/host/projectConversations.js';
import { restoreEnv } from './helpers/restoreEnv.js';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
/** Strip comment lines before asserting on source — a prose mention is not a mechanism. */
const code = (p: string): string =>
  readFileSync(join(SRC, p), 'utf8').split('\n')
    .filter((l) => !l.trim().startsWith('*') && !l.trim().startsWith('//') && !l.trim().startsWith('/*')).join('\n');

const N = 40;
const many = <T>(n: number, f: (i: number) => Promise<T>): Promise<T[]> => Promise.all(Array.from({ length: n }, (_, i) => f(i)));

const savedEnv = { ...process.env };
beforeAll(async () => { initHostExtPersistence(await openStorage('memory://')); });
afterEach(() => { restoreEnv(savedEnv); });

describe('ADR 0695 sweep — concurrent increments are not lost', () => {
  it('analytics nav counts: N concurrent beacons for one route count N', async () => {
    const results = await many(N, () => recordNav('sweep-nav', '/crm/deals', 'sidebar'));
    const recorded = results.filter((r) => r === 'recorded').length;
    const report = await navReport('sweep-nav', 1);
    const row = report.rows.find((r) => r.route === '/crm/deals' && r.source === 'sidebar');
    expect(recorded + results.filter((r) => r === 'contended').length, 'every call recorded or honestly contended').toBe(N);
    expect(row?.count, 'stored count equals the recorded calls (was 1)').toBe(recorded);
    expect(recorded, 'no contention at this width').toBe(N);
  });

  it('job-search answer usage: N concurrent uses count N', async () => {
    const now = Date.parse('2026-12-19T12:00:00Z');
    const rec = await recordAnswer({ tenantId: 'sweep-ab', subjectId: 'u1', questionText: 'Years of experience', value: '7', source: 'user', confirmed: true, now });
    expect('refused' in rec).toBe(false);
    const key = (rec as { questionKey: string }).questionKey;
    await many(N, () => noteAnswerUsed('sweep-ab', 'u1', key, now));
    const [row] = await listAnswers('sweep-ab', 'u1');
    expect(row?.usageCount, 'every use counted (was 1)').toBe(N);
  });

  it('decision-capture daily budget: concurrent takers never exceed the cap', async () => {
    process.env.OPENWOP_DECISION_SUGGESTER_DAILY_CAP = '10';
    const granted = (await many(N, () => takeDecisionBudgetForTest('sweep-dec'))).filter(Boolean).length;
    // Was: every taker read 0 and was granted — N calls against a cap of 10.
    expect(granted, 'exactly the cap is granted').toBe(10);
  });

  it('drift-check daily budget: concurrent takers never exceed the cap', async () => {
    process.env.OPENWOP_DRIFT_CHECK_DAILY_CAP = '10';
    const granted = (await many(N, () => takeDriftBudget('sweep-drift'))).filter(Boolean).length;
    expect(granted, 'exactly the cap is granted').toBe(10);
  });

  it('usage evidence: N concurrent records count N and keep every day', async () => {
    const store = usageEvidenceStore('sweep:evidence');
    const days = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'];
    await many(N, (i) => store.record('sweep-ev', 'subj', new Date(`${days[i % days.length]}T10:00:00Z`), 1));
    const { subjects } = await store.summarize('');
    const row = subjects.find((s) => s.tenantId === 'sweep-ev');
    expect(row?.count, 'every record counted').toBe(N);
    expect(row?.days, 'no active day dropped by a lost write').toEqual(days);
  });

  it('media upload quota: every granted charge is stored (granted + refused === N)', async () => {
    const results = await many(N, () => __chargeUploadQuotaForTest('sweep-up', 10));
    const granted = results.filter((r) => r === null).length;
    const usage = await __uploadUsageForTest('sweep-up');
    expect(usage?.count, 'stored count equals the granted charges (was 1)').toBe(granted);
    expect(usage?.bytes, 'stored bytes equal the granted charges').toBe(granted * 10);
    expect(granted, 'the default caps are far above N, so all land').toBe(N);
  });

  it('custom-domains cache version: N concurrent bumps advance it by N', async () => {
    const before = await __bumpDomainsVersionForTest();
    await many(N, () => __bumpDomainsVersionForTest());
    expect(await __bumpDomainsVersionForTest(), 'every bump moved the version (was before + 2)').toBe(before + N + 1);
  });

  it('strategy revisions: N concurrent distinct saves keep N revisions (none overwritten)', async () => {
    const base: Strategy = {
      id: 'st-sweep', tenantId: 'sweep-st', orgId: 'org-1', scope: 'org', title: 't0',
      planningHorizon: 'quarter', period: { label: 'Q1' }, status: 'draft',
      objectives: [], initiatives: [], links: [], createdBy: 'u1',
      createdAt: '2026-12-19T00:00:00Z', updatedAt: '2026-12-19T00:00:00Z',
    };
    const W = 12;
    await many(W, (i) => appendStrategyRevision({ ...base, title: `t${i}` }, 'u1'));
    const revs = await listStrategyRevisions('sweep-st', 'st-sweep');
    expect(revs.map((r) => r.n), 'contiguous, no key reused').toEqual(Array.from({ length: W }, (_, i) => i + 1));
    expect(new Set(revs.map((r) => r.snapshot.title)).size, 'every save kept (was 1)').toBe(W);
  });

  it('kb embed usage (exported, no live caller): N concurrent records accumulate N', async () => {
    process.env.OPENWOP_EMBED_BUDGET_TOKENS_PER_DAY = '1000000';
    await many(N, () => recordEmbedUsage('sweep-kb', 5));
    const check = await checkEmbedBudget('sweep-kb', 0);
    expect(check.used, 'every record accumulated (was 5)').toBe(N * 5);
  });

  it('chat system notices: N concurrent notices leave messageCount = N (no stale write-back)', async () => {
    const storage = hostExtStorage();
    const now = new Date().toISOString();
    await storage.createChatSession({ sessionId: 'sweep-chat', tenantId: 'sweep-cs', title: 'x', createdAt: now, updatedAt: now, messageCount: 0 });
    await many(N, (i) => postSystemNotice('sweep-cs', 'sweep-chat', `notice ${i}`, {}));
    const session = await storage.getChatSession('sweep-cs', 'sweep-chat');
    expect(session?.messageCount, 'the adapter\'s atomic bump survives (was 1)').toBe(N);
  });

  it('system index (structural): the recount correction is conditional, never a blind put/delete', () => {
    // Behavioural witness would need a bump landed between the recount's read and its
    // write, which the public surface cannot schedule. Pinned on source instead.
    const src = code('host/contentKernel/systemIndex.ts');
    const body = src.slice(src.indexOf('export async function indexedTotals'), src.indexOf('export async function indexedTenantTotals'));
    expect(body).not.toMatch(/counters\.put\(/);
    expect(body).not.toMatch(/counters\.delete\(/);
    expect(body).toMatch(/counters\.compareAndSwap\(/);
  });

  it('voice sideband (structural): no messageCount write-back after appendChatMessage', () => {
    const src = code('features/voice/realtime/openaiSideband.ts');
    expect(src).not.toMatch(/messageCount:\s*session\.messageCount\s*\+\s*1/);
  });
});
