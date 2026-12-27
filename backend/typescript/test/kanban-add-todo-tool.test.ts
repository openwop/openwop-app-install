/**
 * ADR 0311 P1 — `openwop:kanban.add-todo`: the third grounding path. Files a
 * real host.kanban card in the agent's own board's `todo` column (the roster
 * heartbeat's work-intake contract) — deliberately WITHOUT a workflow binding
 * (a bare todo is a visible backlog item, not auto-executed work).
 *
 * Runs on bare persistence (no app boot). Red if the ADR 0308 floor (acting user
 * + agent) is dropped, the tz-explicit due-date rule loosens, a filed todo carries
 * a workflow, the dedupe key gains entropy or loses its agent discriminator, the
 * D7 receipt reports To Do for a moved card, or the conversation provenance is
 * dropped on the card or the approval (probes w37g1-td-*), or the tool stops asking
 * for `workspace:write` as the board routes do (ADR 0774 D5). The cross-board
 * `cardId` collision (GC-0311-1) case below is protected and also pinned by
 * kanban-deterministic-card.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { Storage } from '../src/storage/storage.js';
import { createAgentToolProvider, builtinAgentToolIds, builtinToolNamespaces } from '../src/host/agentToolProvider.js';
import { getBoard, subjectBoardId, listCards, moveCard } from '../src/host/kanbanService.js';
import { createRosterEntry } from '../src/host/rosterService.js';
import { createMember } from '../src/host/accessControlService.js';
import { TOOL_GROUNDED_COMMITMENTS } from '../src/host/chatContext.js';

const TENANT = 'default';
const TOOL = 'openwop:kanban.add-todo';

let storage: Storage;
beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  // Filing a todo needs `workspace:write`, so every person below is an Editor.
  for (const subject of ['u-1', 'u-filer', 'u-chain', 'u-twin']) {
    await createMember({ orgId: TENANT, tenantId: TENANT, displayName: subject, subject, roles: ['editor'] });
  }
});
afterAll(async () => {
  __resetHostExtPersistence();
  await storage.close();
});

function runTool(input: Record<string, unknown>, scope: { actingUserId?: string; agentProfileId?: string; runId?: string }): Promise<{ content: string; isError?: boolean }> {
  const provider = createAgentToolProvider({ tenantId: TENANT, runId: 'run-adr0311', ...scope });
  return provider.executeTool({ name: TOOL, input });
}

describe('ADR 0311 P1 — openwop:kanban.add-todo', () => {
  it('registers as a core builtin (namespace derived for the per-tool gate)', () => {
    expect(builtinAgentToolIds()).toContain(TOOL);
    expect(builtinToolNamespaces()).toContain('openwop:kanban');
  });

  it('fails closed without an acting user / an agent', async () => {
    expect(JSON.parse((await runTool({ title: 'T' }, { agentProfileId: 'host:iris' })).content)).toMatchObject({ error: 'acting_user_required' });
    expect(JSON.parse((await runTool({ title: 'T' }, { actingUserId: 'u-1' })).content)).toMatchObject({ error: 'agent_required' });
  });

  it('validates the title and the tz-explicit due date (the GC-R3 rule)', async () => {
    const scope = { actingUserId: 'u-1', agentProfileId: 'host:iris' };
    expect(JSON.parse((await runTool({ title: '  ' }, scope)).content)).toMatchObject({ error: 'validation_error' });
    expect(JSON.parse((await runTool({ title: 'T', dueAtISO: '2026-08-01T15:00:00' }, scope)).content)).toMatchObject({ error: 'validation_error' });
  });

  it('provisions the agent’s own board and files the card in the heartbeat-compatible todo column — with NO workflow binding', async () => {
    const entry = await createRosterEntry({ tenantId: TENANT, persona: 'Iris Todo', agentRef: { agentId: 'user.default.iris-todo' } });
    const out = await runTool(
      { title: 'Chase the platform team for mitigation plans', detail: 'Context: Q3 rollout uptime.', dueAtISO: '2026-08-01T15:00:00Z' },
      { actingUserId: 'u-filer', agentProfileId: entry.rosterId },
    );
    expect(out.isError, out.content).toBeFalsy();
    const payload = JSON.parse(out.content) as { filed: boolean; cardId: string; title: string; column: string };
    expect(payload.filed).toBe(true);
    expect(payload.column).toBe('To Do');
    const board = await getBoard(subjectBoardId(TENANT, { kind: 'agent', id: entry.rosterId }));
    expect(board?.ownerSubject).toEqual({ kind: 'agent', id: entry.rosterId });
    const todo = board!.columns.find((c) => c.id === 'todo')!;
    const card = (await listCards(board!.id)).find((c) => c.id === payload.cardId);
    expect(card?.columnId).toBe(todo.id);
    expect(card?.source).toBe('agent');
    expect(card?.sourceLabel).toBe('Iris Todo');
    expect(card?.createdBy).toBe('u-filer');
    expect(card?.dueAt).toBe('2026-08-01T15:00:00.000Z');
    // The honest floor: a bare todo carries NO workflow — the heartbeat's
    // `if (!workflowId) continue` skips it until a human (or the column
    // trigger) arms it. Filed work item, not auto-executed work.
    expect(card?.workflowId).toBeUndefined();
  });

  it('#5965 — an agent that already has a board gets the todo there, not on a second board', async () => {
    const { createBoard, listBoardsForSubject } = await import('../src/host/kanbanService.js');
    const entry = await createRosterEntry({ tenantId: TENANT, persona: 'Riley Legacy', agentRef: { agentId: 'user.default.riley-legacy' } });
    const legacy = await createBoard({ tenantId: TENANT, name: 'Riley board', rosterId: entry.rosterId });
    const out = await runTool({ title: 'Follow up on the brief' }, { actingUserId: 'u-filer', agentProfileId: entry.rosterId });
    expect(out.isError, out.content).toBeFalsy();
    const { cardId } = JSON.parse(out.content) as { cardId: string };
    expect((await listCards(legacy.id)).some((c) => c.id === cardId), 'filed on the board the agent already had').toBe(true);
    expect(await getBoard(subjectBoardId(TENANT, { kind: 'agent', id: entry.rosterId })), 'no second board').toBeNull();
    expect((await listBoardsForSubject(TENANT, { kind: 'agent', id: entry.rosterId })).map((b) => b.id)).toEqual([legacy.id]);
  });

  it('ADR 0774 D7 — a deduped call says so, and reports the column the card is ACTUALLY in', async () => {
    const entry = await createRosterEntry({ tenantId: TENANT, persona: 'Receipt Agent', agentRef: { agentId: 'user.default.receipt-todo' } });
    const scope = { actingUserId: 'u-filer', agentProfileId: entry.rosterId };
    const input = { title: 'Already worked on', detail: 'Moved on since.' };
    const first = JSON.parse((await runTool(input, scope)).content) as { cardId: string; alreadyFiled: boolean; column: string };
    expect(first).toMatchObject({ alreadyFiled: false, column: 'To Do' });
    // The heartbeat (or a human) has since moved it on.
    expect(await moveCard(first.cardId, 'done')).not.toBeNull();
    const again = JSON.parse((await runTool(input, scope)).content) as { cardId: string; alreadyFiled: boolean; column: string; note: string };
    expect(again.cardId).toBe(first.cardId);
    // Before ADR 0774 this reported `column: 'To Do'` for a card sitting in Done.
    expect(again).toMatchObject({ alreadyFiled: true, column: 'Done' });
    expect(again.note).toMatch(/already filed/);
    // …and the retry filed NO duplicate (deterministic id).
    const board = await getBoard(subjectBoardId(TENANT, { kind: 'agent', id: entry.rosterId }));
    expect((await listCards(board!.id)).filter((c) => c.title === 'Already worked on')).toHaveLength(1);
  });

  describe('filing needs workspace:write, as on the board routes (ADR 0774 D5)', () => {
    const file = async (tenantId: string, subject: string, extra: { personalTenant?: string } = {}) => {
      const entry = await createRosterEntry({ tenantId, persona: `Role ${subject}`, agentRef: { agentId: 'user.default.role-todo' } });
      const provider = createAgentToolProvider({ tenantId, runId: 'run-role', actingUserId: subject, agentProfileId: entry.rosterId, ...extra });
      const out = await provider.executeTool({ name: TOOL, input: { title: 'Call the venue' } });
      const board = await getBoard(subjectBoardId(tenantId, { kind: 'agent', id: entry.rosterId }));
      return { isError: out.isError === true, body: JSON.parse(out.content) as { filed?: boolean; error?: string }, board };
    };

    it('a Viewer is refused, and no board is created', async () => {
      await createMember({ orgId: TENANT, tenantId: TENANT, displayName: 'V', subject: 'u-viewer', roles: ['viewer'] });
      const r = await file(TENANT, 'u-viewer');
      expect(r).toMatchObject({ isError: true, body: { error: 'forbidden_scope' } });
      expect(r.board).toBeNull();
    });

    it('in a shared workspace the workspace role decides: an Editor of one client only is refused, a workspace Editor files', async () => {
      const ws = 'ws:0b1c2d3e-0000-4000-8000-000000000311';
      await createMember({ orgId: 'org-client-a', tenantId: ws, displayName: 'C', subject: 'u-client-editor', roles: ['editor'] });
      await createMember({ orgId: ws, tenantId: ws, displayName: 'E', subject: 'u-ws-editor', roles: ['editor'] });
      expect(await file(ws, 'u-client-editor')).toMatchObject({ isError: true, body: { error: 'forbidden_scope' }, board: null });
      expect((await file(ws, 'u-ws-editor')).body.filed).toBe(true);
    });

    it('the owner of a personal workspace files with no member row; another person there does not', async () => {
      const own = 'user:adr0311-owner';
      expect((await file(own, 'u-owner', { personalTenant: own })).body.filed).toBe(true);
      expect(await file(own, 'u-stranger', { personalTenant: 'user:adr0311-other' })).toMatchObject({ body: { error: 'forbidden_scope' }, board: null });
    });
  });

  it('the P0 scaffold names the three grounding paths (ADR 0311 D1)', () => {
    expect(TOOL_GROUNDED_COMMITMENTS).toContain('DO it now with tools');
    expect(TOOL_GROUNDED_COMMITMENTS).toContain('SCHEDULE it with a scheduling tool');
    expect(TOOL_GROUNDED_COMMITMENTS).toContain('FILE it as a todo');
    expect(TOOL_GROUNDED_COMMITMENTS).toContain('A bare unfiled promise is forbidden');
  });
});

describe('ADR 0311 P2 — the provenance chain: chat-filed todo → heartbeat proposal → the originating chat', () => {
  it('carries the conversation from the filed card onto the approval and the review projection filter finds it', async () => {
    const { updateRosterEntry } = await import('../src/host/rosterService.js');
    const { updateCardFields } = await import('../src/host/kanbanService.js');
    const { runHeartbeatOnce } = await import('../src/host/heartbeatService.js');
    const { getApproval } = await import('../src/host/approvalService.js');
    const { listReviews } = await import('../src/host/reviewProjection.js');
    const { hostExtStorage } = await import('../src/host/hostExtPersistence.js');

    const entry = await createRosterEntry({ tenantId: TENANT, persona: 'Chain Agent', agentRef: { agentId: 'user.default.chain-todo' } });
    await updateRosterEntry(entry.tenantId, entry.rosterId, { autonomyLevel: 'review' }); // "agents propose, humans dispose"

    // 1. Filed FROM a chat (the tool scope carries the conversation, ADR 0309 threading).
    const provider = createAgentToolProvider({ tenantId: TENANT, runId: 'run-chain', actingUserId: 'u-chain', agentProfileId: entry.rosterId, conversationId: 'conv-origin' });
    const out = await provider.executeTool({ name: TOOL, input: { title: 'Prepare the uptime digest' } });
    const payload = JSON.parse(out.content) as { cardId: string };
    const board = await getBoard(subjectBoardId(TENANT, { kind: 'agent', id: entry.rosterId }));
    const card = (await listCards(board!.id)).find((c) => c.id === payload.cardId)!;
    expect(card.sourceConversationId).toBe('conv-origin');

    // 2. A human arms the card with a workflow; the review-autonomy heartbeat PROPOSES.
    await updateCardFields(card.id, { workflowId: 'wf-digest' });
    const fresh = (await import('../src/host/rosterService.js')).getRosterEntry;
    const armed = (await fresh(entry.tenantId, entry.rosterId))!;
    const hostSuite: import('../src/host/runStarter.js').StartRunDeps['hostSuite'] = {
      workflowCatalog: { getWorkflow: async (id) => ({ workflowId: id, definition: { workflowId: id, nodes: [] } }) },
      providerPolicyResolver: { resolveForRun: async () => [] },
    };
    const deps: import('../src/host/runStarter.js').StartRunDeps = { storage: hostExtStorage(), hostSuite };
    const result = await runHeartbeatOnce(deps, armed);
    expect(result.proposed, JSON.stringify(result)).toBe(true);

    // 3. The approval traces back to the ORIGINATING conversation…
    const approval = (await getApproval(result.approvalId!))!;
    expect(approval.conversationId).toBe('conv-origin');
    expect(approval.cardId).toBe(card.id);

    // 4. …and the projection's conversation filter surfaces it (post-authz narrowing).
    const reviews = await listReviews(hostExtStorage(), { tenantId: TENANT }, { conversationId: 'conv-origin' });
    expect(reviews.some((r) => r.approvalId === approval.approvalId)).toBe(true);
    const other = await listReviews(hostExtStorage(), { tenantId: TENANT }, { conversationId: 'conv-unrelated' });
    expect(other.some((r) => r.approvalId === approval.approvalId)).toBe(false);

    // 5. …and the P3 board filter narrows the same way (the board's Needs-review lane).
    const byBoard = await listReviews(hostExtStorage(), { tenantId: TENANT }, { boardId: board!.id });
    expect(byBoard.some((r) => r.approvalId === approval.approvalId)).toBe(true);
    const wrongBoard = await listReviews(hostExtStorage(), { tenantId: TENANT }, { boardId: 'board-nope' });
    expect(wrongBoard.some((r) => r.approvalId === approval.approvalId)).toBe(false);
  });
});

describe('grade-pass GC-0311-1 — a caller-supplied cardId never overwrites another board\u2019s card', () => {
  it('createCard fails closed on a cross-board id collision', async () => {
    const { createCard, ensureSubjectBoard } = await import('../src/host/kanbanService.js');
    const a = await ensureSubjectBoard(TENANT, { kind: 'agent', id: 'host:collide-a' });
    const b = await ensureSubjectBoard(TENANT, { kind: 'agent', id: 'host:collide-b' });
    const todoA = a.columns.find((c) => c.id === 'todo')!;
    const todoB = b.columns.find((c) => c.id === 'todo')!;
    const first = await createCard({ boardId: a.id, columnId: todoA.id, title: 'Original', cardId: 'card-todo-collide' });
    await expect(createCard({ boardId: b.id, columnId: todoB.id, title: 'Impostor', cardId: 'card-todo-collide' })).rejects.toThrow(/collision/);
    // The original card is untouched.
    const survivors = (await listCards(a.id)).filter((c) => c.id === first.id);
    expect(survivors[0]?.title).toBe('Original');
  });

  it('two agents filing IDENTICAL text in the same run get DISTINCT cards (agent discriminator in the hash)', async () => {
    const e1 = await createRosterEntry({ tenantId: TENANT, persona: 'Twin One', agentRef: { agentId: 'user.default.twin-1' } });
    const e2 = await createRosterEntry({ tenantId: TENANT, persona: 'Twin Two', agentRef: { agentId: 'user.default.twin-2' } });
    const input = { title: 'Identical commitment' };
    const p1 = createAgentToolProvider({ tenantId: TENANT, runId: 'run-twins', actingUserId: 'u-twin', agentProfileId: e1.rosterId });
    const p2 = createAgentToolProvider({ tenantId: TENANT, runId: 'run-twins', actingUserId: 'u-twin', agentProfileId: e2.rosterId });
    const c1 = JSON.parse((await p1.executeTool({ name: TOOL, input })).content) as { cardId: string; filed?: boolean; error?: string };
    const c2 = JSON.parse((await p2.executeTool({ name: TOOL, input })).content) as { cardId: string; filed?: boolean; error?: string };
    expect(c1.filed, JSON.stringify(c1)).toBe(true);
    expect(c2.filed, JSON.stringify(c2)).toBe(true);
    expect(c2.cardId).not.toBe(c1.cardId);
  });
});
