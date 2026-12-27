/**
 * host.kanban — `vendor.myndhyve.kanban` bridge to the demo kanban store.
 *
 * Proves the surface is a REAL bridge, not a stub:
 *  - the `kanban.board.create` pack node, run end-to-end through createApp +
 *    the mounted pack, creates a board that appears in the SAME durable store
 *    (`kanbanService.listBoards`) the builder UI reads;
 *  - boardReview / taskAssign / timelinePlan / resourceMonitor / getReadyTasks /
 *    moveTask are genuinely computed against live cards (column counts, a
 *    dependency-aware critical path, per-assignee load, working-day schedule).
 *
 * RFC 0086 §D (host.kanban surface) + ADR 0738 (moveTask shares the durable
 * trigger delivery). Every caller-supplied board/card id is resolved through the
 * surface's tenant guard (loadScopedBoard/loadScopedCard) — red if any op skips it
 * (probes w37g1-sf-tenant-*). Also red if: the node's column labels are dropped,
 * automation is silently accepted, the at-risk horizon / open-only load / previous
 * assignee / deterministic ids / dependency schedule / ready gating / by-name move
 * / trigger dispatch break (probes w37g1-sf-*). Red too if a run writes a board without
 * its person's board access (ADR 0774 D5), or a run with no person stops writing.
 */

import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { buildHostSurfaceBundle } from '../src/host/inMemorySurfaces.js';
import { createBoard, createCard, ensureSubjectBoard, listBoards, listCards, getCard, updateCardFields } from '../src/host/kanbanService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { listCanvasesForTenant } from '../src/host/canvasSurface.js';
import { registerWorkflow } from '../src/host/workflowsRegistry.js';
import { dispatchSubWorkflow } from '../src/executor/subWorkflowDispatcher.js';
import type { RunRecord } from '../src/types.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { addProjectMember, createProject, setProjectVisibility } from '../src/features/projects/projectsService.js';

let server: http.Server;
let BASE: string;
const TOKEN = 'dev-token';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({
    port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false,
  });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

async function jsonFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(init.headers ?? {}) },
  });
  return { status: res.status, body: (await res.json()) as T };
}

interface BundleEvent { type?: string; nodeId?: string; payload?: Record<string, unknown> }

async function runNode(workflowId: string, typeId: string, config: Record<string, unknown>, inputs: Record<string, unknown>): Promise<Record<string, unknown>> {
  await jsonFetch('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({ workflowId, nodes: [{ nodeId: 'op', typeId, config }], edges: [] }) });
  const create = await jsonFetch<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId, inputs }) });
  expect(create.status).toBe(201);
  const { runId } = create.body;
  let status = 'pending';
  // Wait on the real condition (the run reaching a terminal status), not a fixed sleep budget.
  await vi.waitFor(async () => {
    status = (await jsonFetch<{ status: string }>(`/runs/${runId}`)).body.status;
    expect(['completed', 'failed', 'cancelled']).toContain(status);
  }, { timeout: 10_000, interval: 25 });
  const bundle = await jsonFetch<{ events?: BundleEvent[] }>(`/runs/${runId}/debug-bundle`);
  const ev = (bundle.body.events ?? []).find((e) => e.type === 'node.completed' && e.nodeId === 'op');
  return { __status: status, ...((ev?.payload?.outputs as Record<string, unknown>) ?? {}) };
}

describe('host.kanban: board.create node bridges to the durable store', () => {
  it('a kanban.board.create run creates a board visible in kanbanService', async () => {
    const out = await runNode('sample.kanban.create', 'kanban.board.create', {}, {
      name: 'Launch Board',
      columns: [{ id: 'todo', label: 'To Do' }, { id: 'doing', label: 'Doing' }, { id: 'done', label: 'Done' }],
    });
    expect(out.__status).toBe('completed');
    expect(typeof out.boardId).toBe('string');

    const boards = await listBoards('default');
    const created = boards.find((b) => b.id === out.boardId);
    expect(created, 'board must exist in the durable store the UI reads').toBeDefined();
    expect(created!.name).toBe('Launch Board');
    expect(created!.columns.map((c) => c.name)).toEqual(['To Do', 'Doing', 'Done']);
  });
});

describe('host.kanban: computed methods over live cards', () => {
  const k = () => buildHostSurfaceBundle({ tenantId: 'kanban-svc-test' }).kanban;

  it('refuses automation that would be lost on restart', async () => {
    await expect(k().automateRules({
      boardId: 'board-not-needed',
      rules: [],
      idempotencyKey: 'automation-not-durable',
    })).rejects.toMatchObject({ code: 'kanban_automation_unavailable' });
  });

  it('boardReview aggregates column counts + at-risk cards; resourceMonitor tallies load', async () => {
    const { boardId } = await k().boardCreate({ name: 'Ops', columns: [{ id: 'todo', label: 'To Do' }, { id: 'done', label: 'Done' }], idempotencyKey: 'b1' });
    const soon = new Date(Date.now() + 86_400_000).toISOString(); // due in 1 day → at risk
    const past = new Date(Date.now() - 86_400_000).toISOString(); // overdue
    await createCard({ boardId, columnId: 'todo', title: 'T1', dueAt: soon, assigneeId: 'ada' });
    await createCard({ boardId, columnId: 'todo', title: 'T2', dueAt: past, assigneeId: 'ada' });
    await createCard({ boardId, columnId: 'done', title: 'T3', assigneeId: 'grace' });

    const review = await k().boardReview({ boardId, atRiskThresholdDays: 3 }) as Record<string, unknown>;
    expect(review.totalTasks).toBe(3);
    expect((review.columnCounts as Record<string, number>).todo).toBe(2);
    expect((review.columnCounts as Record<string, number>).done).toBe(1);
    // Both todo cards are at risk (one due soon, one overdue); the done card isn't.
    expect((review.atRiskTasks as unknown[]).length).toBe(2);

    const mon = await k().resourceMonitor({ boardId, maxConcurrentPerAssignee: 1 }) as Record<string, unknown>;
    expect((mon.assigneeLoad as Record<string, number>).ada).toBe(2); // 2 open cards
    expect((mon.assigneeLoad as Record<string, number>).grace ?? 0).toBe(0); // grace's card is done
    expect((mon.wipBreaches as unknown[]).length).toBe(1); // ada over max=1
    expect((mon.overdueTasks as unknown[]).length).toBe(1);
  });

  it('taskAssign records the previous assignee on reassignment', async () => {
    const { boardId } = await k().boardCreate({ name: 'Assign', columns: [{ id: 'todo', label: 'To Do' }], idempotencyKey: 'b2' });
    const card = await createCard({ boardId, columnId: 'todo', title: 'A' });
    const first = await k().taskAssign({ taskId: card.id, assigneeId: 'ada', idempotencyKey: 'a1' }) as Record<string, unknown>;
    expect(first.previousAssigneeId).toBeUndefined();
    const second = await k().taskAssign({ taskId: card.id, assigneeId: 'grace', idempotencyKey: 'a2' }) as Record<string, unknown>;
    expect(second.previousAssigneeId).toBe('ada');
    expect((await getCard(card.id))!.assigneeId).toBe('grace');
  });

  it('keeps every workflow-surface board and card operation inside its bound tenant', async () => {
    const { boardId } = await k().boardCreate({
      name: 'Scoped', columns: [{ id: 'todo', label: 'To Do' }], idempotencyKey: 'scoped-board',
    });
    const card = await createCard({ boardId, columnId: 'todo', title: 'Owner-only work' });
    const foreign = buildHostSurfaceBundle({ tenantId: 'kanban-svc-foreign' }).kanban;

    await expect(foreign.boardReview({ boardId })).rejects.toMatchObject({ code: 'kanban_board_not_found' });
    await expect(foreign.taskGet(card.id)).rejects.toMatchObject({ code: 'kanban_board_not_found' });
    await expect(foreign.taskAssign({ taskId: card.id, assigneeId: 'mallory', idempotencyKey: 'foreign-card' }))
      .rejects.toMatchObject({ code: 'kanban_board_not_found' });
    await expect(foreign.taskCreateBatch({ parentTaskId: card.id, subtasks: [{ title: 'Foreign child' }], idempotencyKey: 'foreign-batch' }))
      .rejects.toMatchObject({ code: 'kanban_board_not_found' });
    await expect(foreign.moveTask(card.id, 'todo')).rejects.toMatchObject({ code: 'kanban_board_not_found' });
    expect((await getCard(card.id))!.assigneeId).toBeUndefined();
  });

  it('keeps workflow idempotency durable across fresh host-surface instances', async () => {
    const first = await k().boardCreate({
      name: 'Durable idempotency', columns: [{ id: 'todo', label: 'To Do' }], idempotencyKey: 'durable-board-1',
    });
    // `k()` creates a fresh surface object. This mimics a different worker or a
    // process after restart; it must see the same durable board, not a module
    // cache or a second random board.
    const replay = await k().boardCreate({
      name: 'Durable idempotency', columns: [{ id: 'todo', label: 'To Do' }], idempotencyKey: 'durable-board-1',
    });
    expect(replay).toEqual(first);

    const parent = await createCard({ boardId: first.boardId, columnId: 'todo', title: 'Parent' });
    const batch = await k().taskCreateBatch({
      parentTaskId: parent.id,
      subtasks: [{ title: 'One' }, { title: 'Two' }],
      idempotencyKey: 'durable-batch-1',
    });
    const batchReplay = await k().taskCreateBatch({
      parentTaskId: parent.id,
      subtasks: [{ title: 'One' }, { title: 'Two' }],
      idempotencyKey: 'durable-batch-1',
    });
    expect(batchReplay).toEqual(batch);
    expect((await Promise.all(batch.subtaskIds.map((id) => getCard(id)))).every(Boolean)).toBe(true);
  });

  it('timelinePlan schedules a dependency chain with a real critical path', async () => {
    const { boardId } = await k().boardCreate({ name: 'Plan', columns: [{ id: 'todo', label: 'To Do' }], idempotencyKey: 'b3' });
    const a = await createCard({ boardId, columnId: 'todo', title: 'A', estimateHours: 8 });
    const b = await createCard({ boardId, columnId: 'todo', title: 'B', estimateHours: 8, dependsOn: [a.id] });
    const c = await createCard({ boardId, columnId: 'todo', title: 'C', estimateHours: 8, dependsOn: [b.id] });

    const plan = await k().timelinePlan({ boardId, startDate: '2026-06-01T00:00:00.000Z', workingHoursPerDay: 8, workingDaysPerWeek: 5, scheduler: 'critical-path', idempotencyKey: 'p1' }) as Record<string, unknown>;
    expect((plan.schedule as unknown[]).length).toBe(3);
    expect(plan.criticalPath).toEqual([a.id, b.id, c.id]);
    // One working day each from Monday 2026-06-01 (no weekend crossed): each task
    // starts exactly when its dependency ends.
    const sched = plan.schedule as Array<{ taskId: string; startAt: string; endAt: string }>;
    const at = (id: string) => sched.find((s) => s.taskId === id);
    expect(at(a.id)).toMatchObject({ startAt: '2026-06-01T00:00:00.000Z', endAt: '2026-06-02T00:00:00.000Z' });
    expect(at(b.id)).toMatchObject({ startAt: '2026-06-02T00:00:00.000Z', endAt: '2026-06-03T00:00:00.000Z' });
    expect(at(c.id)).toMatchObject({ startAt: '2026-06-03T00:00:00.000Z', endAt: '2026-06-04T00:00:00.000Z' });
    expect(plan.projectEndDate).toBe('2026-06-04T00:00:00.000Z');
  });

  it('getReadyTasks gates on dependencies; moveTask resolves a column by name', async () => {
    const { boardId } = await k().boardCreate({ name: 'Ready', columns: [{ id: 'todo', label: 'To Do' }, { id: 'done', label: 'Done' }], idempotencyKey: 'b4' });
    const a = await createCard({ boardId, columnId: 'todo', title: 'A' });
    const b = await createCard({ boardId, columnId: 'todo', title: 'B', dependsOn: [a.id] });

    let ready = await k().getReadyTasks(boardId);
    expect(ready.map((t) => t.id)).toEqual([a.id]); // B blocked by A

    await k().moveTask(a.id, 'Done'); // resolve by column NAME
    expect((await getCard(a.id))!.columnId).toBe('done');

    ready = await k().getReadyTasks(boardId);
    expect(ready.map((t) => t.id)).toContain(b.id); // A done → B ready
  });

  it('moveTask uses the same durable trigger delivery as the HTTP board', async () => {
    const discovery = await jsonFetch<{ fixtures?: string[] }>('/.well-known/openwop');
    const workflowId = discovery.body.fixtures?.[0];
    expect(workflowId).toBeTruthy();
    const board = await createBoard({ tenantId: 'kanban-svc-test', name: 'Workflow move', triggerWorkflowId: workflowId });
    const card = await createCard({ boardId: board.id, columnId: 'doing', title: 'Dispatch me' });

    const result = await k().moveTask(card.id, 'To Do');
    expect(result.triggeredRunId).toEqual(expect.any(String));
    expect((await getCard(card.id))?.lastRunId).toBe(result.triggeredRunId);
  });
});

describe('host.kanban: a run writes a board as its person may (ADR 0774 D5)', () => {
  let ws: string;
  beforeAll(async () => {
    ws = (await createWorkspace({ name: 'Board writers', ownerSubject: 'user:bw-owner' })).tenantId;
    for (const [subject, role] of [['user:bw-editor', 'editor'], ['user:bw-viewer', 'viewer']] as const) {
      await createMember({ tenantId: ws, orgId: ws, subject, displayName: subject, roles: [role] });
    }
  });
  const as = (scope: { actingUserId?: string; orgScopeSubject?: string; personalTenant?: string; runId?: string }, tenantId = ws) =>
    buildHostSurfaceBundle({ tenantId, ...scope }).kanban;
  const boardWithCard = async (tenantId = ws) => {
    const board = await createBoard({ tenantId, name: 'Shared', columns: [{ id: 'todo', name: 'To Do' }, { id: 'done', name: 'Done' }] });
    return { board, card: await createCard({ boardId: board.id, columnId: 'todo', title: 'Parent' }) };
  };
  const putRun = async (tenantId: string, metadata: Record<string, unknown>, parentRunId?: string, forkMode?: 'branch'): Promise<string> => {
    const now = new Date().toISOString();
    const run: RunRecord = { runId: randomUUID(), workflowId: 'wf.bw', tenantId, status: 'running', inputs: {}, metadata, configurable: {}, ...(parentRunId ? { parentRunId } : {}), ...(forkMode ? { forkMode } : {}), createdAt: now, updatedAt: now };
    await hostExtStorage().insertRun(run);
    return run.runId;
  };
  type Surface = ReturnType<typeof as>;
  let n = 0;
  const writes = (boardId: string, cardId: string): Array<[string, (s: Surface) => Promise<unknown>]> => {
    const idempotencyKey = `bw-${++n}`;
    return [
      ['boardCreate', (s) => s.boardCreate({ name: 'New from run', columns: [{ id: 'todo', label: 'To Do' }], idempotencyKey })],
      ['taskAssign', (s) => s.taskAssign({ taskId: cardId, assigneeId: 'user:bw-editor', notifyAssignee: false, idempotencyKey })],
      ['taskCreateBatch', (s) => s.taskCreateBatch({ parentTaskId: cardId, subtasks: [{ title: 'Child' }], idempotencyKey })],
      ['materializeWorkItems', (s) => s.materializeWorkItems({
        boardId, scope: { kind: 'canvas.example', externalRef: idempotencyKey }, source: { kind: 'example.plan', id: idempotencyKey, revision: '1' },
        items: [{ key: 'k1', title: 'Planned', columnId: 'todo' }], idempotencyKey,
      })],
      ['moveTask', (s) => s.moveTask(cardId, 'done')],
    ];
  };

  it.each([
    ['the person it acts for', { actingUserId: 'user:bw-viewer' }],
    ['the person who caused it', { orgScopeSubject: 'user:bw-viewer' }],
  ])('a Viewer as %s: every write is refused and nothing changes', async (_label, scope) => {
    const { board, card } = await boardWithCard();
    const boardsBefore = (await listBoards(ws)).length;
    for (const [name, write] of writes(board.id, card.id)) {
      await expect(write(as(scope)), name).rejects.toMatchObject({ code: 'forbidden_scope', httpStatus: 403 });
    }
    expect((await listBoards(ws)).length).toBe(boardsBefore);
    expect((await listCards(board.id)).map((c) => [c.id, c.columnId, c.assigneeId])).toEqual([[card.id, 'todo', undefined]]);
    await expect(as(scope).boardReview({ boardId: board.id }), 'reading is unchanged').resolves.toMatchObject({ totalTasks: 1 });
  });

  it('an Editor, and a run with no person, make every write', async () => {
    for (const scope of [{ actingUserId: 'user:bw-editor' }, { orgScopeSubject: 'user:bw-editor' }, {}]) {
      const { board, card } = await boardWithCard();
      for (const [, write] of writes(board.id, card.id)) await write(as(scope));
      expect((await listCards(board.id)).map((c) => c.title).sort()).toEqual(['Child', 'Parent', 'Planned']);
      expect(await getCard(card.id)).toMatchObject({ columnId: 'done', assigneeId: 'user:bw-editor' });
    }
  });

  it('a card\'s assignee moves that card, and only that', async () => {
    const { board, card } = await boardWithCard();
    const other = await createCard({ boardId: board.id, columnId: 'todo', title: 'Someone else\'s' });
    await updateCardFields(card.id, { assigneeId: 'user:bw-viewer' });
    const viewer = as({ actingUserId: 'user:bw-viewer' });
    await viewer.moveTask(card.id, 'done');
    expect((await getCard(card.id))!.columnId).toBe('done');
    await expect(viewer.moveTask(other.id, 'done')).rejects.toMatchObject({ code: 'forbidden_scope' });
    await expect(as({ orgScopeSubject: 'user:bw-viewer' }).moveTask(card.id, 'todo'), 'who only caused the run').rejects.toMatchObject({ code: 'forbidden_scope' });
    await expect(viewer.taskCreateBatch({ parentTaskId: card.id, subtasks: [{ title: 'Child' }], idempotencyKey: 'bw-own-card' }))
      .rejects.toMatchObject({ code: 'forbidden_scope' });
  });

  it('a project board takes write on that project', async () => {
    const project = await createProject(ws, ws, { name: 'Private work' }, 'user:bw-owner');
    const board = await ensureSubjectBoard(ws, { kind: 'project', id: project.id }, 'Private work');
    const card = await createCard({ boardId: board.id, columnId: board.columns[0]!.id, title: 'Parent' });
    const add = (actingUserId: string, idempotencyKey: string) =>
      as({ actingUserId }).taskCreateBatch({ parentTaskId: card.id, subtasks: [{ title: 'Child' }], idempotencyKey });
    await expect(add('user:bw-viewer', 'bw-p1'), 'may read it, not write it').rejects.toMatchObject({ code: 'forbidden_scope' });
    await setProjectVisibility(ws, project.id, 'private');
    await expect(add('user:bw-editor', 'bw-p2'), 'an Editor who may not see the project').rejects.toMatchObject({ code: 'kanban_task_not_found', message: `task ${card.id} not found` });
    expect(await listCards(board.id)).toHaveLength(1);
    await addProjectMember(ws, project.id, 'user:user:bw-editor', 'contributor', 'user:bw-owner');
    expect((await add('user:bw-editor', 'bw-p3')).subtaskIds).toHaveLength(1);
  });

  it('the owner of a personal workspace writes with no member row; another person there does not', async () => {
    const own = 'user:bw-personal';
    const { board, card } = await boardWithCard(own);
    const [, move] = writes(board.id, card.id).at(-1)!;
    await expect(move(as({ actingUserId: 'user:bw-guest', personalTenant: 'user:bw-elsewhere' }, own))).rejects.toMatchObject({ code: 'forbidden_scope' });
    await move(as({ actingUserId: 'user:bw-self', personalTenant: own }, own));
    expect((await getCard(card.id))!.columnId).toBe('done');
  });

  it('a child run in a trial workspace writes a board for the person its parent runs for', async () => {
    const own = `anon:${randomUUID()}`;
    const me = 'session:bw-trial';
    const child = async (parentMeta: Record<string, unknown>, opts: { parentTenant?: string; childOf?: string } = {}): Promise<string> => {
      const parentRunId = opts.childOf ?? await putRun(opts.parentTenant ?? own, parentMeta);
      return putRun(own, { orgScopeSubject: me }, parentRunId);
    };
    const add = async (runId: string, idempotencyKey: string) => {
      const { board, card } = await boardWithCard(own);
      await as({ orgScopeSubject: me, runId }, own).taskCreateBatch({ parentTaskId: card.id, subtasks: [{ title: 'Child' }], idempotencyKey });
      expect((await listCards(board.id)).map((c) => c.title).sort()).toEqual(['Child', 'Parent']);
    };
    const owned = await child({ actingUserId: me, personalTenant: own });
    await add(owned, 'bw-c1');
    await add(await child({}, { childOf: owned }), 'bw-c2'); // a child of that child
    const source = await putRun(own, { actingUserId: me, personalTenant: own });
    const fork = await putRun(own, { actingUserId: me }, source, 'branch');
    for (const [name, runId] of [
      ['the parent is a fork without the stamp', await child({}, { childOf: fork })],
      ['the parent is in another tenant', await child({ actingUserId: me, personalTenant: own }, { parentTenant: ws })],
      ['the parent runs for someone else', await child({ actingUserId: 'session:bw-other', personalTenant: own })],
      ['the parent does not own the workspace', await child({ actingUserId: me })],
      ['the parent owns another workspace', await child({ actingUserId: me, personalTenant: 'anon:bw-elsewhere' })],
    ] as const) {
      await expect(add(runId, `bw-${name}`), name).rejects.toMatchObject({ code: 'forbidden_scope' });
    }
  });

  it.each([
    ['a trial workspace', 'anon:bw-real-trial', 'session:bw-real-trial'],
    ['a signed-in person\'s own workspace', 'user:bw-real-home', 'user:bw-real-person'],
  ])('a dispatched sub-workflow in %s runs a board step and a canvas step, with no member row', async (_label, own, me) => {
    const childWorkflowId = `wf.bw-real-child.${randomUUID()}`;
    registerWorkflow({
      workflowId: childWorkflowId,
      nodes: [
        { nodeId: 'board', typeId: 'kanban.board.create', config: {} },
        { nodeId: 'canvas', typeId: 'core.coordination.canvasCreate', config: { canvasTypeId: 'doc' } },
      ],
      edges: [],
    });
    const dispatch = async (parentMeta: Record<string, unknown>, name: string) => dispatchSubWorkflow({
      parentRunId: await putRun(own, parentMeta), parentTenantId: own, childWorkflowId, parentNodeId: 'call',
      perItemInputs: { name, columns: [{ id: 'todo', label: 'To Do' }] },
    });
    // Steps without edges run as a chain, so the canvas step reads the board step's
    // outputs and its canvas has no name: count every canvas in this workspace.
    const made = async (name: string) => ({
      boards: (await listBoards(own)).filter((b) => b.name === name).length,
      canvasesHere: (await listCanvasesForTenant(own)).length,
    });
    expect(await made('From the owner')).toEqual({ boards: 0, canvasesHere: 0 });
    const child = await dispatch({ actingUserId: me, personalTenant: own }, 'From the owner');
    expect(child.childStatus, JSON.stringify((await hostExtStorage().getRun(child.childRunId))?.error)).toBe('completed');
    expect(await made('From the owner')).toEqual({ boards: 1, canvasesHere: 1 });
    expect((await hostExtStorage().getRun(child.childRunId))?.metadata, 'the stamp is not copied').not.toHaveProperty('personalTenant');
    expect((await dispatch({ actingUserId: 'user:bw-not-owner' }, 'From someone else')).childStatus).toBe('failed');
    expect(await made('From someone else')).toEqual({ boards: 0, canvasesHere: 1 });
  });

  it('a run started with the workspace\'s own configured key writes a project board', async () => {
    const org = await createOrg({ tenantId: 'default', createdBy: 'user:bw-owner', name: 'Key org' });
    const project = await createProject('default', org.orgId, { name: 'Key project' }, 'user:bw-owner');
    const board = await ensureSubjectBoard('default', { kind: 'project', id: project.id }, 'Key project');
    const card = await createCard({ boardId: board.id, columnId: board.columns[0]!.id, title: 'Assign by key' });
    const out = await runNode('sample.kanban.assign', 'kanban.task.assign', { notifyAssignee: false }, { taskId: card.id, assigneeId: 'ada' });
    expect(out.__status).toBe('completed');
    expect((await getCard(card.id))!.assigneeId).toBe('ada');
  });
});
