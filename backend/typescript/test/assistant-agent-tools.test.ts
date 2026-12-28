/**
 * CFP-1 — the assistant personas' restored chat agency (ADR 0308 seam).
 *
 * The exchange contract under test: the three assistant personas
 * (chief-of-staff / extractor / drafter) allowlist tool ids that now RESOLVE to
 * real registered chat tools — reads that fail EMPTY without an acting user,
 * actions that fail TYPED and SUBMIT into the existing approval pipeline (never
 * send), gated on the SAME workspace:write authority the routes use. Boots the
 * REAL app (the `registerFeatureAgentTool` registration seam is what's under test).
 *
 * The tenant is SEEDED with a commitment and a pending action before any case runs, so
 * the "fail EMPTY" reads can only return `[]` because they withheld the data — on an empty
 * tenant they would return `[]` with the guard deleted (the w11 probe proved exactly that).
 *
 * Sabotages that turn it red (grade-tests w11): each read's `actingUserId` guard removed;
 * each action's `acting_user_required` guard removed; the workspace:write check removed
 * from enqueue-action; the blank-description check removed; the unknown-commitment null
 * guard removed. HONEST CEILING — the unknown-`kind` refusal is double-guarded: the tool
 * checks `ENQUEUEABLE_KINDS` and the surface owner re-checks the same SSoT (COS-9), so
 * removing either alone still yields `validation_error` (probe `tools-kind-enum`).
 * Overlap kept (both protected tripwires): the allowlist-resolution case is also asserted
 * for every pack by `agent-allowlist-resolution.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { upsertCommitmentBySource } from '../src/features/assistant/assistantService.js';
import { enqueueActionWithApproval } from '../src/host/actionQueue/approval.js';
import { createAgentToolProvider, builtinAgentToolIds } from '../src/host/agentToolProvider.js';
import { createMember, resolveSubjectScopesUnion } from '../src/host/accessControlService.js';
import {
  ASSISTANT_LIST_COMMITMENTS_TOOL_ID,
  ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID,
  ASSISTANT_COMPOSE_BRIEFING_TOOL_ID,
  ASSISTANT_UPSERT_COMMITMENT_TOOL_ID,
  ASSISTANT_POPULATE_BOARD_TOOL_ID,
  ASSISTANT_ENQUEUE_ACTION_TOOL_ID,
} from '../src/features/assistant/agentTools.js';

// A personal workspace: the tenantId IS the owner's subject id, so the acting
// user is the implicit workspace owner and holds workspace:write (the same
// short-circuit `requireTenantScope`/`hasAssistantWriteAuthority` grant).
const TENANT = 'user:cfp-a1-tester';

const ALL_IDS = [
  ASSISTANT_LIST_COMMITMENTS_TOOL_ID,
  ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID,
  ASSISTANT_COMPOSE_BRIEFING_TOOL_ID,
  ASSISTANT_UPSERT_COMMITMENT_TOOL_ID,
  ASSISTANT_POPULATE_BOARD_TOOL_ID,
  ASSISTANT_ENQUEUE_ACTION_TOOL_ID,
];

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  // Seed the tenant: a system turn must see NOTHING even though there is something to see.
  await upsertCommitmentBySource(TENANT, {
    owner: { kind: 'self' },
    description: 'Seeded commitment',
    source: { kind: 'manual', externalId: 'cfp-seed-1', contentHash: 'h-seed', capturedAt: '2026-01-01T00:00:00.000Z' },
  });
  await enqueueActionWithApproval(TENANT, { kind: 'nudge', payload: {}, draft: 'Seeded nudge' });
});

function provider(scope: { actingUserId?: string; runId?: string } = {}) {
  return createAgentToolProvider({ tenantId: TENANT, ...scope });
}
const parse = (out: { content: string }) => JSON.parse(out.content) as Record<string, unknown>;

describe('CFP-1 — registration + pack allowlist honesty', () => {
  it('all six assistant tools register into the builtin surface', () => {
    const ids = builtinAgentToolIds();
    for (const id of ALL_IDS) expect(ids).toContain(id);
  });

  it('every toolAllowlist entry in the assistant.agents pack resolves to a real chat tool', () => {
    const universe = new Set(builtinAgentToolIds());
    const manifest = JSON.parse(
      readFileSync(new URL('../../../packs/vendor.openwop-app.assistant.agents/pack.json', import.meta.url), 'utf8'),
    ) as { agents: { toolAllowlist: string[] }[] };
    const unresolved: string[] = [];
    for (const agent of manifest.agents) {
      for (const entry of agent.toolAllowlist) if (!universe.has(entry)) unresolved.push(entry);
    }
    expect(unresolved, `allowlist entries that resolve to nothing:\n${unresolved.join('\n')}`).toEqual([]);
  });

  it('the pruned node-typeId + egress ids are gone from every allowlist', () => {
    const manifest = JSON.parse(
      readFileSync(new URL('../../../packs/vendor.openwop-app.assistant.agents/pack.json', import.meta.url), 'utf8'),
    ) as { agents: { toolAllowlist: string[] }[] };
    const all = manifest.agents.flatMap((a) => a.toolAllowlist);
    for (const gone of [
      'openwop:feature.assistant.nodes.upsert-commitment',
      'openwop:feature.kb.nodes.rag',
      'openwop:feature.strategy.nodes.get-strategy',
      'openwop:core.openwop.mcp.invoke-tool',
      'openwop:core.openwop.http.openapi-call',
    ]) {
      expect(all).not.toContain(gone);
    }
    // The pure `prioritize` node IS projected — it stays.
    expect(all).toContain('openwop:feature.assistant.nodes.prioritize');
  });
});

describe('CFP-1 — reads fail EMPTY without an acting user', () => {
  it('list-commitments returns empty for a system turn', async () => {
    const out = await provider().executeTool({ name: ASSISTANT_LIST_COMMITMENTS_TOOL_ID, input: {} });
    expect(out.isError).toBeFalsy();
    expect(parse(out)).toEqual({ commitments: [] });
  });

  it('list-pending-actions returns empty for a system turn', async () => {
    const out = await provider().executeTool({ name: ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID, input: {} });
    expect(parse(out)).toEqual({ pendingActions: [] });
  });

  it('compose-briefing returns a null brief for a system turn', async () => {
    const out = await provider().executeTool({ name: ASSISTANT_COMPOSE_BRIEFING_TOOL_ID, input: {} });
    expect(parse(out).brief).toBeNull();
  });
});

describe('CFP-1 — actions fail TYPED without an acting user', () => {
  it('upsert-commitment refuses a system turn', async () => {
    const out = await provider().executeTool({ name: ASSISTANT_UPSERT_COMMITMENT_TOOL_ID, input: { description: 'x' } });
    expect(out.isError).toBe(true);
    expect(parse(out)).toMatchObject({ error: 'acting_user_required' });
  });

  it('enqueue-action refuses a system turn', async () => {
    const out = await provider().executeTool({ name: ASSISTANT_ENQUEUE_ACTION_TOOL_ID, input: { kind: 'email.send', draft: 'hi' } });
    expect(out.isError).toBe(true);
    expect(parse(out)).toMatchObject({ error: 'acting_user_required' });
  });

  it('populate-board refuses a system turn', async () => {
    const out = await provider().executeTool({ name: ASSISTANT_POPULATE_BOARD_TOOL_ID, input: { commitmentId: 'c1' } });
    expect(out.isError).toBe(true);
    expect(parse(out)).toMatchObject({ error: 'acting_user_required' });
  });
});

// #7214 — the read tools asked for an acting user and the feature toggle only.
// The routes ask `workspace:read` (commitments, briefing) and `workspace:write`
// (pending actions). TENANT holds a seeded commitment and a seeded pending
// action, so "empty" below is a refusal, not an empty workspace.
describe('#7214 — reads need the access their routes ask', () => {
  const stranger = provider({ actingUserId: 'u:cfp-stranger', runId: 'run-cfp-read-stranger' });
  const VIEWER = 'u:cfp-viewer';
  const viewer = provider({ actingUserId: VIEWER, runId: 'run-cfp-read-viewer' });
  const owner = provider({ actingUserId: TENANT, runId: 'run-cfp-read-owner' });
  beforeAll(async () => {
    await createMember({ tenantId: TENANT, orgId: TENANT, subject: VIEWER, displayName: 'Viewer', roles: ['viewer'] });
  });

  it('the fixture is what the cases assume: the viewer holds workspace:read and not workspace:write', async () => {
    const { scopes } = await resolveSubjectScopesUnion(TENANT, VIEWER);
    expect(scopes).toContain('workspace:read');
    expect(scopes).not.toContain('workspace:write');
    expect((await resolveSubjectScopesUnion(TENANT, 'u:cfp-stranger')).scopes).toEqual([]);
  });

  it('a non-member reads nothing through any of the three tools', async () => {
    expect(parse(await stranger.executeTool({ name: ASSISTANT_LIST_COMMITMENTS_TOOL_ID, input: {} }))).toEqual({ commitments: [] });
    expect(parse(await stranger.executeTool({ name: ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID, input: {} }))).toEqual({ pendingActions: [] });
    expect(parse(await stranger.executeTool({ name: ASSISTANT_COMPOSE_BRIEFING_TOOL_ID, input: {} })).brief).toBeNull();
  });

  it('a read-only member reads commitments and the briefing, but not the drafted actions', async () => {
    const commitments = parse(await viewer.executeTool({ name: ASSISTANT_LIST_COMMITMENTS_TOOL_ID, input: {} })).commitments as unknown[];
    expect(commitments.length).toBeGreaterThan(0);
    // The briefing is composed, not refused (a refusal is `{ brief: null, note }`).
    const briefing = parse(await viewer.executeTool({ name: ASSISTANT_COMPOSE_BRIEFING_TOOL_ID, input: {} }));
    expect(briefing.brief).toBeTypeOf('object');
    expect(briefing.brief).not.toBeNull();
    expect(briefing.note).toBeUndefined();
    expect(parse(await viewer.executeTool({ name: ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID, input: {} }))).toEqual({ pendingActions: [] });
  });

  it('the owner still reads all three (the refusals above are not an empty workspace)', async () => {
    expect((parse(await owner.executeTool({ name: ASSISTANT_LIST_COMMITMENTS_TOOL_ID, input: {} })).commitments as unknown[]).length).toBeGreaterThan(0);
    expect((parse(await owner.executeTool({ name: ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID, input: {} })).pendingActions as unknown[]).length).toBeGreaterThan(0);
  });
});

describe('CFP-1 — actions need workspace:write (the routes\' predicate)', () => {
  const stranger = provider({ actingUserId: 'u:cfp-stranger', runId: 'run-cfp-stranger' });

  it('upsert-commitment, enqueue-action and populate-board refuse a non-member acting user (forbidden_scope)', async () => {
    for (const [name, input] of [
      [ASSISTANT_UPSERT_COMMITMENT_TOOL_ID, { description: 'Not mine to record' }],
      [ASSISTANT_ENQUEUE_ACTION_TOOL_ID, { kind: 'email.send', draft: 'Not mine to send', payload: { to: 'x@example.com' } }],
      [ASSISTANT_POPULATE_BOARD_TOOL_ID, { commitmentId: 'c1' }],
    ] as const) {
      const out = await stranger.executeTool({ name, input: { ...input } });
      expect(out.isError, name).toBe(true);
      expect(parse(out), name).toMatchObject({ error: 'forbidden_scope' });
    }
  });
});

describe('CFP-1 — validation + happy path (workspace owner)', () => {
  const owner = provider({ actingUserId: TENANT, runId: 'run-cfp-a1' });

  it('upsert-commitment rejects a blank description with a typed error', async () => {
    const out = await owner.executeTool({ name: ASSISTANT_UPSERT_COMMITMENT_TOOL_ID, input: { description: '   ' } });
    expect(out.isError).toBe(true);
    expect(parse(out)).toMatchObject({ error: 'validation_error' });
  });

  it('upsert-commitment records a commitment the read tool then returns', async () => {
    const created = await owner.executeTool({
      name: ASSISTANT_UPSERT_COMMITMENT_TOOL_ID,
      input: {
        description: 'Send the Q3 board deck',
        owner: { kind: 'self' },
        source: { kind: 'gmail', externalId: 'msg-1' },
        confidence: 0.9,
      },
    });
    expect(created.isError).toBeFalsy();
    const c = parse(created).commitment as { commitmentId: string; description: string };
    expect(c.description).toBe('Send the Q3 board deck');

    const listed = await owner.executeTool({ name: ASSISTANT_LIST_COMMITMENTS_TOOL_ID, input: {} });
    const commitments = parse(listed).commitments as { commitmentId: string }[];
    expect(commitments.some((x) => x.commitmentId === c.commitmentId)).toBe(true);
  });

  it('enqueue-action rejects an unknown kind and submits a valid one for approval', async () => {
    const bad = await owner.executeTool({ name: ASSISTANT_ENQUEUE_ACTION_TOOL_ID, input: { kind: 'launch.rocket', draft: 'go' } });
    expect(bad.isError).toBe(true);
    expect(parse(bad)).toMatchObject({ error: 'validation_error' });

    const good = await owner.executeTool({
      name: ASSISTANT_ENQUEUE_ACTION_TOOL_ID,
      input: { kind: 'email.send', draft: 'Thanks — sending the deck now.', payload: { to: 'chair@example.com', subject: 'Board deck' } },
    });
    expect(good.isError).toBeFalsy();
    const queued = parse(good).queued as { actionId?: string; status?: string };
    expect(typeof queued.actionId).toBe('string');
    expect(queued.status).toBe('pending');

    // The submitted draft now shows up in the approval queue read.
    const pending = await owner.executeTool({ name: ASSISTANT_LIST_PENDING_ACTIONS_TOOL_ID, input: {} });
    const actions = parse(pending).pendingActions as { actionId: string }[];
    expect(actions.some((a) => a.actionId === queued.actionId)).toBe(true);
  });

  it('populate-board no-ops safely on an unknown commitment (no throw)', async () => {
    const out = await owner.executeTool({ name: ASSISTANT_POPULATE_BOARD_TOOL_ID, input: { commitmentId: 'nope', ownerUserId: TENANT } });
    expect(out.isError).toBeFalsy();
    expect(parse(out)).toMatchObject({ card: null, created: false });
  });
});
