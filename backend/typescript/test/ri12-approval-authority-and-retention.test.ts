/**
 * ADR 1169 RI-12 — `conversation-tools:approval` re-checks its approver on use and has a
 * lifecycle for rows that answer nothing.
 *
 * Drives the real chat tool turn (`runConversationAgentToolTurn`) with a scripted managed
 * model, a probe tool held by the conversation's own scope, and the real ledger. Pins:
 *  1. a tool-wide approval given by the owner stops letting calls through once someone
 *     else owns the conversation: the call is held again (a fresh pending card), not run;
 *  2. the same approval still works while its approver owns the conversation (control);
 *  3. the scope gate folds no approval whose approver lost authority;
 *  4. the retention daemon's default-window sweep removes an in-app ask left undecided past
 *     30 days and an expired channel row, keeps a fresh ask and every in-app decision,
 *     and skips a tenant under legal hold.
 *
 * Sabotage notes: making `approvalAuthorityHolds` return true reds 1 and 3; not
 * registering `sweepStaleToolApprovals` reds 4.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const script = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown> | null>, tool: '' }));
vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return {
    ...actual,
    dispatchManagedToolsRound: vi.fn(async () => {
      const next = script.calls.shift();
      if (next) return { text: '', toolUses: [{ id: `c-${Math.random()}`, name: script.tool, input: next }] };
      return { text: 'done', toolUses: [] };
    }),
  };
});

import { registerFeatureAgentTool } from '../src/host/agentToolProvider.js';
import { runConversationAgentToolTurn } from '../src/host/conversationToolLoop.js';
import { ensureConversationMeta, markAsBoardGroup, setConversationCapabilityScope } from '../src/host/conversationStore.js';
import { resolveConversationToolGate } from '../src/host/conversationToolScope.js';
import { listToolApprovals, recordToolApprovalRequested, resolveToolApproval } from '../src/host/conversationTools/approvalLedger.js';
import { runDefaultWindowSweeps } from '../src/host/retentionPurger.js';
import { setRetentionHold, clearRetentionHold } from '../src/host/retentionHold.js';
import type { ResolvedAgentManifest } from '../src/executor/agentRegistry.js';
import type { RunRecord } from '../src/types.js';
import type { ProviderPolicyResolver } from '../src/host/index.js';

const PROBE = 'openwop:ri12.probe';
const T = 't-ri12';
const OWNER = 'owner-ri12';
const NEXT_OWNER = 'next-owner-ri12';
const ran: Array<Record<string, unknown>> = [];

let reset: () => void = () => {};
beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const { initHostExtPersistence, __resetHostExtPersistence } = await import('../src/host/hostExtPersistence.js');
  const { openStorage } = await import('../src/storage/index.js');
  initHostExtPersistence(await openStorage('memory://'));
  reset = __resetHostExtPersistence;
  registerFeatureAgentTool({
    contentTrust: 'trusted', contentOrigin: 'workspace', effect: 'write',
    def: { name: PROBE, description: 'RI-12 probe', inputSchema: { type: 'object' } },
    run: async (input: Record<string, unknown>) => { ran.push(input); return { content: 'done' }; },
  });
});
afterAll(() => { reset(); });

const agent: ResolvedAgentManifest = {
  agentId: 'ri12-agent', persona: 'P', modelClass: 'chat', systemPrompt: 'sp', toolAllowlist: [PROBE],
  packName: 'test.ri12', packVersion: '0.0.1',
};
const AT = '2026-01-01T00:00:00.000Z';
const noPolicies: ProviderPolicyResolver = { resolveForRun: async () => [] };
const INPUT = { what: 'the thing' };

let n = 0;
async function conversation(): Promise<{ session: string; turn: (input: Record<string, unknown> | null, actingUserId: string) => ReturnType<typeof runConversationAgentToolTurn> }> {
  const session = `sess-ri12-${n++}`;
  await ensureConversationMeta(T, session, { type: 'agent', ownerUserId: OWNER });
  await setConversationCapabilityScope(T, session, { mode: 'restricted', requireApproval: [PROBE] });
  let k = 0;
  return {
    session,
    turn: (input, actingUserId) => {
      const run: RunRecord = {
        runId: `r-${session}`, workflowId: 'ri12.chat', tenantId: T, status: 'running',
        inputs: { credentialRef: 'managed:openwop-free' },
        metadata: { actingUserId, chatSessionId: session },
        configurable: {}, createdAt: AT, updatedAt: AT,
      };
      script.calls = [input];
      script.tool = PROBE;
      k += 1;
      return runConversationAgentToolTurn({
        run, agent, systemPrompt: 'sp', history: [{ role: 'user', content: 'go' }],
        runId: run.runId, nodeId: 'gate', conversationId: `${run.runId}:gate:0`, policyResolver: noPolicies,
        turnMessageId: `${run.runId}:gate:0:${k}:agent`,
      });
    },
  };
}
const rowOf = async (session: string) => (await listToolApprovals(T, session)).find((r) => r.toolName === PROBE);

/** Ownership moves: a board summon re-stamps the conversation's owner. (It also rebuilds
 *  the meta without its capability scope, so the scope is set again: this test is about
 *  the approval, not the summon.) */
async function moveOwner(session: string): Promise<void> {
  await markAsBoardGroup(T, session, 'board-ri12', [], NEXT_OWNER);
  await setConversationCapabilityScope(T, session, { mode: 'restricted', requireApproval: [PROBE] });
}

/** The owner is asked, and approves the tool for the rest of the conversation. */
async function approvedToolWide(c: Awaited<ReturnType<typeof conversation>>): Promise<void> {
  await c.turn(INPUT, OWNER);
  const r = await rowOf(c.session);
  expect(r?.status, 'fixture: an ask is pending').toBe('pending');
  const out = await resolveToolApproval(T, c.session, PROBE, 'approved', OWNER, r!.requestedAt, 'conversation');
  expect(out.ok).toBe(true);
}

describe('ADR 1169 RI-12 — the approver is re-checked on use', () => {
  it('1. an approval by a former owner no longer lets the call through; it is asked again', async () => {
    const c = await conversation();
    await approvedToolWide(c);
    await moveOwner(c.session);
    ran.length = 0;
    const out = await c.turn(INPUT, NEXT_OWNER);
    expect(ran, 'the former owner\'s approval must not run the new owner\'s call').toEqual([]);
    const row = await rowOf(c.session);
    expect(row?.status, 'the call is held again, with a fresh card').toBe('pending');
    expect(out?.heldCalls?.length ?? 0).toBeGreaterThan(0);
  });

  it('2. control: the approval works while its approver owns the conversation', async () => {
    const c = await conversation();
    await approvedToolWide(c);
    ran.length = 0;
    await c.turn(INPUT, OWNER);
    expect(ran).toEqual([INPUT]);
    expect((await rowOf(c.session))?.status).toBe('approved');
  });

  it('3. the scope gate folds no approval whose approver lost authority', async () => {
    const c = await conversation();
    await approvedToolWide(c);
    const rows = await listToolApprovals(T, c.session);
    const before = await resolveConversationToolGate({ tenantId: T, conversationKey: c.session, ceiling: [PROBE], approvals: rows });
    expect(before.scope?.requireApproval, 'control: folded for the owner who gave it').not.toContain(PROBE);
    await moveOwner(c.session);
    const after = await resolveConversationToolGate({ tenantId: T, conversationKey: c.session, ceiling: [PROBE], approvals: rows });
    expect(after.scope?.requireApproval).toContain(PROBE);
  });
});

describe('ADR 1169 RI-12 — rows that answer nothing are swept', () => {
  it('4. an undecided in-app ask past 30 days and an expired channel row go; decisions and fresh asks stay', async () => {
    const stale = `sess-ri12-sweep-${n++}`;
    const fresh = `sess-ri12-sweep-${n++}`;
    const decided = `sess-ri12-sweep-${n++}`;
    const channel = `sess-ri12-sweep-${n++}`;
    const heldT = 't-ri12-held';
    for (const s of [stale, fresh, decided, channel]) await ensureConversationMeta(T, s, { type: 'agent', ownerUserId: OWNER });
    await ensureConversationMeta(heldT, stale, { type: 'agent', ownerUserId: OWNER });

    const longAgo = Date.now() - 31 * 86_400_000;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(longAgo);
    await recordToolApprovalRequested(T, stale, PROBE, { input: INPUT });
    await recordToolApprovalRequested(heldT, stale, PROBE, { input: INPUT });
    await recordToolApprovalRequested(T, channel, PROBE, { input: INPUT, lane: 'channel' });
    await recordToolApprovalRequested(T, decided, PROBE, { input: INPUT });
    const asked = (await listToolApprovals(T, decided))[0]!;
    expect((await resolveToolApproval(T, decided, PROBE, 'approved', OWNER, asked.requestedAt, 'conversation')).ok).toBe(true);
    vi.useRealTimers();
    await recordToolApprovalRequested(T, fresh, PROBE, { input: INPUT });

    await setRetentionHold(heldT, 'ri12 test');
    try {
      await runDefaultWindowSweeps(Date.now());
    } finally {
      await clearRetentionHold(heldT);
    }
    expect(await listToolApprovals(T, stale), 'an undecided ask past 30 days').toEqual([]);
    expect(await listToolApprovals(T, channel), 'an expired channel ask').toEqual([]);
    expect((await listToolApprovals(T, fresh))[0]?.status, 'a fresh ask stays').toBe('pending');
    expect((await listToolApprovals(T, decided))[0]?.status, 'an in-app decision stays with its conversation').toBe('approved');
    expect((await listToolApprovals(heldT, stale))[0]?.status, 'legal hold').toBe('pending');
  });
});
