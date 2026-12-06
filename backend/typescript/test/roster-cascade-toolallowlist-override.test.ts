/**
 * RI-11 — an ADR 0104 tool-allowlist override does not outlive its roster agent.
 *
 * `agent-toolallowlist-override` rows are keyed `${tenantId}:${agentId}`. The
 * roster cascade removed the agent's profile, memory, boards, schedules and its
 * retired chat agent, but never the overrides, so they stayed forever, and a
 * new agent minted under the same persona (same `host:<slug>` / `user.<slug>`
 * id) silently inherited the deleted agent's tool grants.
 *
 *  1. the override keyed by the rosterId and the one keyed by the retired chat
 *     agent go with the member;
 *  2. a chat agent still shared by another member keeps its override until the
 *     last sharer goes;
 *  3. a pack agent (never retired) keeps its override: it is tenant config for
 *     an agent that still exists.
 *
 * Sabotage: drop the cascade's override clears and 1 reds; clear the chat agent's
 * override without the `chatAgentRetired` guard and 2 and 3 red.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAgentRegistry, type ResolvedAgentManifest } from '../src/executor/agentRegistry.js';
import { createRosterEntry } from '../src/host/rosterService.js';
import { deleteRosterMemberCascade } from '../src/host/rosterCascade.js';
import { getAgentToolAllowlistOverride, upsertAgentToolAllowlistOverride } from '../src/host/agentToolAllowlistService.js';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import type { Storage } from '../src/storage/storage.js';

const T = 'ws-cascade-override';
let storage: Storage;

async function userAgent(agentId: string): Promise<void> {
  await storage.insertUserAgent({
    agentId, tenantId: T, persona: agentId, modelClass: 'general', systemPrompt: 'x', toolAllowlist: [],
    memoryShape: { scratchpad: false, conversation: false, longTerm: false }, createdAt: new Date().toISOString(),
  });
  const manifest: ResolvedAgentManifest = {
    agentId, persona: agentId, modelClass: 'general', systemPrompt: 'x', packName: 'user', packVersion: '0', toolAllowlist: [], ownerTenant: T,
  };
  getAgentRegistry().register(manifest);
}
const grant = (agentId: string) => upsertAgentToolAllowlistOverride(T, agentId, { toolAllowlist: ['openwop:email.send'], updatedBy: 'sa' });

beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
});
afterAll(() => {
  getAgentRegistry()._resetForTest();
  __resetHostExtPersistence();
});

describe('RI-11 — the roster cascade clears the member\'s tool-allowlist overrides', () => {
  it('1. the rosterId and retired chat-agent overrides go with the member', async () => {
    await userAgent('user.solo');
    const m = await createRosterEntry({ tenantId: T, persona: 'Solo', agentRef: { agentId: 'user.solo' } });
    await grant(m.rosterId);
    await grant('user.solo');
    await deleteRosterMemberCascade(T, storage, m.rosterId);
    expect(await getAgentToolAllowlistOverride(T, m.rosterId)).toBeNull();
    expect(await getAgentToolAllowlistOverride(T, 'user.solo')).toBeNull();
  });

  it('2. a shared chat agent keeps its override until the last sharer goes', async () => {
    await userAgent('user.shared');
    const a = await createRosterEntry({ tenantId: T, persona: 'Share A', agentRef: { agentId: 'user.shared' } });
    const b = await createRosterEntry({ tenantId: T, persona: 'Share B', agentRef: { agentId: 'user.shared' } });
    await grant('user.shared');
    await deleteRosterMemberCascade(T, storage, a.rosterId);
    expect(await getAgentToolAllowlistOverride(T, 'user.shared')).not.toBeNull();
    await deleteRosterMemberCascade(T, storage, b.rosterId);
    expect(await getAgentToolAllowlistOverride(T, 'user.shared')).toBeNull();
  });

  it('3. a pack agent\'s override stays', async () => {
    const packAgent = 'vendor.openwop-app.assistant.agents.chief-of-staff';
    const m = await createRosterEntry({ tenantId: T, persona: 'Pack Member', agentRef: { agentId: packAgent } });
    await grant(packAgent);
    await deleteRosterMemberCascade(T, storage, m.rosterId);
    expect(await getAgentToolAllowlistOverride(T, packAgent)).not.toBeNull();
  });
});
