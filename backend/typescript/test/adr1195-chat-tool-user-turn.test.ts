/**
 * ADR 1195 D1/D2 — a chat tool reads the acting person's own turn and its files.
 *
 * Drives the real chat tool turn (`runConversationAgentToolTurn`) with a scripted
 * managed model that calls two probe tools, one `untrusted` and one `trusted`.
 * Each records the `scope.userTurn` it was handed. Pins:
 *  1. the untrusted tool sees the turn's text and attachments, and reads an
 *     inline CSV's text through the host seam;
 *  2. the trusted tool's scope carries no `userTurn`;
 *  3. no `userTurn` when the caller is not the acting principal (a participant),
 *     on a channel turn, or on a fork;
 *  4. a URL attachment is read from the media store only for its own tenant: the
 *     same tenant's upload reads, another tenant's is `attachment_unavailable`;
 *  5. an id the turn does not have is `attachment_unavailable`.
 *
 * Sabotage notes: handing `userTurn` to every tool reds 2; dropping the
 * `toolAuthorityHolds` check reds 3's participant case; dropping the tenant
 * check in `readAttachmentText` reds 4.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

const script = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock('../src/providers/managedProvider.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/providers/managedProvider.js')>();
  return {
    ...actual,
    dispatchManagedToolsRound: vi.fn(async () => {
      const next = script.calls.shift();
      if (next) return { text: '', toolUses: [{ id: `c-${next}-${script.calls.length}`, name: next, input: {} }] };
      return { text: 'done', toolUses: [] };
    }),
  };
});

import { registerFeatureAgentTool } from '../src/host/agentToolProvider.js';
import { runConversationAgentToolTurn } from '../src/host/conversationToolLoop.js';
import { ensureConversationMeta } from '../src/host/conversationStore.js';
import { storeMediaAsset } from '../src/host/inMemorySurfaces.js';
import { __setFileTextDefaultsForTests } from '../src/host/fileTextExtraction.js';
import { KB_FILE_TEXT } from '../src/features/kb/kbService.js';
import type { CurrentUserTurn } from '../src/host/currentUserTurn.js';
import type { ResolvedAgentManifest } from '../src/executor/agentRegistry.js';
import type { RunRecord } from '../src/types.js';
import type { ProviderPolicyResolver } from '../src/host/index.js';
import type { ContentPart } from '../src/providers/dispatch.js';

const UNTRUSTED = 'openwop:adr1195.read-schedule';
const TRUSTED = 'openwop:adr1195.trusted-probe';
const T = 't-1195';
const OWNER = 'owner-1195';
const seen: { untrusted: Array<CurrentUserTurn | undefined>; trusted: Array<CurrentUserTurn | undefined> } = { untrusted: [], trusted: [] };

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  const { initHostExtPersistence } = await import('../src/host/hostExtPersistence.js');
  const { openStorage } = await import('../src/storage/index.js');
  initHostExtPersistence(await openStorage('memory://'));
  __setFileTextDefaultsForTests(KB_FILE_TEXT);
  registerFeatureAgentTool({
    contentTrust: 'untrusted', contentOrigin: 'workspace', effect: 'read',
    def: { name: UNTRUSTED, description: 'ADR 1195 untrusted probe', inputSchema: { type: 'object' } },
    run: async (_input, scope) => { seen.untrusted.push(scope.userTurn); return { content: 'ok' }; },
  });
  registerFeatureAgentTool({
    contentTrust: 'trusted', contentOrigin: 'workspace', effect: 'read',
    def: { name: TRUSTED, description: 'ADR 1195 trusted probe', inputSchema: { type: 'object' } },
    run: async (_input, scope) => { seen.trusted.push(scope.userTurn); return { content: 'ok' }; },
  });
});

const agent: ResolvedAgentManifest = {
  agentId: 'adr1195-agent', persona: 'P', modelClass: 'chat', systemPrompt: 'sp', toolAllowlist: [UNTRUSTED, TRUSTED],
  packName: 'test.adr1195', packVersion: '0.0.1',
};
const AT = '2026-01-01T00:00:00.000Z';
const noPolicies: ProviderPolicyResolver = { resolveForRun: async () => [] };
const CSV = 'Milestone,Date\nFoundation,2026-12-01\n';
let n = 0;

interface TurnOpts { caller?: string; channel?: boolean; forkMode?: 'replay' | 'branch'; tenantId?: string }
async function turn(content: string | ContentPart[], o: TurnOpts = {}): Promise<void> {
  const tenantId = o.tenantId ?? T;
  const session = `sess-1195-${n++}`;
  await ensureConversationMeta(tenantId, session, { type: 'agent', ownerUserId: OWNER });
  const run: RunRecord = {
    runId: `r-${session}`, workflowId: 'adr1195.chat', tenantId, status: 'running',
    inputs: { credentialRef: 'managed:openwop-free' },
    metadata: { actingUserId: OWNER, chatSessionId: session, ...(o.channel ? { channelIngress: true } : {}) },
    configurable: {}, createdAt: AT, updatedAt: AT,
    ...(o.forkMode ? { parentRunId: 'r-source', forkMode: o.forkMode } : {}),
  };
  script.calls = [UNTRUSTED, TRUSTED];
  seen.untrusted.length = 0; seen.trusted.length = 0;
  await runConversationAgentToolTurn({
    run, agent, systemPrompt: 'sp', history: [{ role: 'user', content: 'go' }],
    runId: run.runId, nodeId: 'gate', conversationId: `${run.runId}:gate:0`, policyResolver: noPolicies,
    turnMessageId: `${run.runId}:gate:0:1:agent`, userTurnContent: content,
    callerPrincipal: o.caller ?? OWNER,
  });
}
const parts = (extra: ContentPart[] = []): ContentPart[] => [
  { type: 'text', text: 'Here is the builder schedule.' },
  { type: 'file', mimeType: 'text/csv', name: 'schedule.csv', dataBase64: Buffer.from(CSV).toString('base64') },
  ...extra,
];

describe('ADR 1195 — a chat tool reads the person’s own turn', () => {
  it('1. an untrusted tool sees the text and attachments, and reads the file through the seam', async () => {
    await turn(parts());
    const ut = seen.untrusted[0];
    expect(ut?.text).toBe('Here is the builder schedule.');
    expect(ut?.attachments).toEqual([{ id: 'att-1', mimeType: 'text/csv', name: 'schedule.csv', bytes: expect.any(Number) }]);
    const read = await ut!.readAttachmentText('att-1');
    expect(read.text).toContain('Foundation,2026-12-01');
    expect(read.truncated).toBe(false);
  });

  it('2. a trusted tool’s scope carries no userTurn', async () => {
    await turn(parts());
    expect(seen.untrusted[0]).toBeDefined();
    expect(seen.trusted[0]).toBeUndefined();
  });

  it('3. none for a participant, a channel turn, or a fork', async () => {
    for (const [label, o] of [
      ['a participant', { caller: 'someone-else' }],
      ['a channel turn', { channel: true }],
      ['a replay fork', { forkMode: 'replay' }],
      ['a branch fork', { forkMode: 'branch' }],
    ] as Array<[string, TurnOpts]>) {
      await turn(parts(), o);
      expect(seen.untrusted[0], label).toBeUndefined();
    }
  });

  it('4. a URL attachment reads only from its own tenant', async () => {
    const mine = await storeMediaAsset(T, { owner: { orgId: T }, contentBase64: Buffer.from(CSV).toString('base64'), contentType: 'text/csv' });
    await turn([{ type: 'text', text: 'linked' }, { type: 'file', mimeType: 'text/csv', name: 's.csv', url: mine.url }]);
    expect((await seen.untrusted[0]!.readAttachmentText('att-1')).text).toContain('Foundation');
    const theirs = await storeMediaAsset('t-1195-other', { owner: { orgId: 't-1195-other' }, contentBase64: Buffer.from(CSV).toString('base64'), contentType: 'text/csv' });
    await turn([{ type: 'text', text: 'linked' }, { type: 'file', mimeType: 'text/csv', name: 's.csv', url: theirs.url }]);
    await expect(seen.untrusted[0]!.readAttachmentText('att-1')).rejects.toMatchObject({ code: 'attachment_unavailable' });
  });

  it('5. an id the turn does not have is attachment_unavailable', async () => {
    await turn(parts());
    await expect(seen.untrusted[0]!.readAttachmentText('att-9')).rejects.toMatchObject({ code: 'attachment_unavailable' });
  });
});
