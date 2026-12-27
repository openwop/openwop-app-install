/**
 * ADR 0834 D1 / FW2-CD-3 — EXECUTION witnesses for the two lanes the first witness file
 * did not drive end to end: the run lane (`agentRunnerNode`, every workflow / scheduled /
 * heartbeat agent turn) and the ad-hoc live dispatch route (`POST /host/openwop-app/agents/:id/dispatch`).
 *
 * The lane census proves each lane BUILDS and HANDS OFF its firewall; this proves the
 * decision is actually taken: with a platform `deny` on the write class, a tool the model
 * calls is refused and never executes. Each has a control (no rule ⇒ the same call runs),
 * so a green run cannot mean "the tool never ran for some other reason".
 *
 * TST-BWA-1 (grade-tests w62): the run-lane ctx is a typed `NodeContext` (no cast).
 * Red when `firewall` is dropped from the run-lane deps (`agentRunnerNode.ts`), from the
 * dispatch-lane deps (`liveDispatchLane.ts`), or from the core loop hand-off in
 * `agentDispatch.ts` (`deps.firewall`) — each turns its "platform deny" case red.
 * The last block holds who may ask for a live turn: red when the route drops the
 * signed-in check or `runs:create`, or the lane stops naming the caller to the adapter.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiToolCallRequest, AiToolCallResult, NodeContext } from '../src/executor/types.js';

const PROBE = 'openwop:adr0834.lane-probe';
const executed: string[] = [];
/** The scope each LIVE DISPATCH handed the adapter. */
const dispatchScopes: Array<{ tenantId: string; actingUserId?: string }> = [];
let round = 0;
/** Round 1 calls the probe; round 2 answers. */
const scriptedToolRound = async (_r: AiToolCallRequest): Promise<AiToolCallResult> => {
  round += 1;
  return round === 1 ? { content: '', toolCalls: [{ id: 'p1', name: PROBE, input: {} }] } : { content: 'done', toolCalls: [] };
};

vi.mock('../src/aiProviders/aiProvidersHost.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/aiProviders/aiProvidersHost.js')>();
  return {
    ...actual,
    createAiProvidersAdapter: (scope: Parameters<typeof actual.createAiProvidersAdapter>[0]) => {
      if (scope.runId.startsWith('agent-dispatch:')) dispatchScopes.push(scope);
      return {
        ...actual.createAiProvidersAdapter(scope),
        callAI: async () => ({ data: 'done' }),
        callAIWithTools: scriptedToolRound,
      };
    },
  };
});

import { createApp } from '../src/index.js';
import agentRunnerNode from '../src/host/agentRunnerNode.js';
import { registerFeatureAgentTool } from '../src/host/agentToolProvider.js';
import { getAgentRegistry } from '../src/executor/agentRegistry.js';
import { __clearAgentIdentityCache } from '../src/host/agentIdentity.js';
import { setPlatformRules } from '../src/features/capability-firewall/ruleStore.js';
import type { CapabilityRule } from '../src/features/capability-firewall/types.js';
import { getSetCookies } from './headerCookies.js';
import { seedMembersPath } from './helpers/seedMember.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { openStorage } from '../src/storage/index.js';
import { createSelfHttpBridge } from '../src/messaging/bridge.js';

const DENY_WRITES: CapabilityRule = { id: 'deny-writes', description: '', when: { with: [{ safetyTier: 'write' }] }, verdict: 'deny', reason: 'platform deny' };
const AGENT = 'adr0834.lane-agent';

let BASE = '';
let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  registerFeatureAgentTool({
    contentTrust: 'trusted', contentOrigin: 'workspace', effect: 'write',
    def: { name: PROBE, description: 'ADR 0834 lane probe', inputSchema: { type: 'object' } },
    run: async () => { executed.push(PROBE); return { content: 'ran' }; },
  });
  getAgentRegistry().register({
    agentId: AGENT, persona: 'Lane', modelClass: 'chat', systemPrompt: 'p',
    toolAllowlist: [PROBE], packName: 'test.adr0834', packVersion: '0.0.1',
  });
  __clearAgentIdentityCache();
}, 120_000);
afterAll(async () => {
  await setPlatformRules([]);
  await new Promise<void>((res) => server.close(() => res()));
});
beforeEach(() => { executed.length = 0; dispatchScopes.length = 0; round = 0; });

let runSeq = 0;
async function runLane(): Promise<void> {
  const ctx: NodeContext = {
    tenantId: 'default', runId: `run-lane-${runSeq++}`, nodeId: 'agent', attempt: 1, secrets: {},
    inputs: { agentId: AGENT, task: 'do it', credentialRef: 'managed:openwop-free' },
    config: { offerTools: [PROBE] }, configurable: {}, emit: async () => ({ eventId: '', sequence: 0 }),
    callAI: async () => ({ data: 'done' }), callAIWithTools: scriptedToolRound,
  };
  await agentRunnerNode.execute(ctx);
}

async function dispatchLane(): Promise<number> {
  const res = await fetch(`${BASE}/host/openwop-app/agents/${encodeURIComponent(AGENT)}/dispatch`, {
    method: 'POST',
    headers: { authorization: 'Bearer dev-token', 'content-type': 'application/json' },
    body: JSON.stringify({ live: true, task: 'do it', availableTools: [PROBE] }),
  });
  return res.status;
}

describe('run lane (agentRunnerNode) takes the firewall decision', () => {
  it('control: with no rule the model\'s call runs', async () => {
    await setPlatformRules([]);
    await runLane();
    expect(executed).toEqual([PROBE]);
  });
  it('a platform deny refuses it — the tool never executes', async () => {
    await setPlatformRules([DENY_WRITES]);
    await runLane();
    expect(executed).toEqual([]);
  });
});

describe('dispatch route (POST /host/openwop-app/agents/:id/dispatch live) takes the firewall decision', () => {
  it('control: with no rule the model\'s call runs', async () => {
    await setPlatformRules([]);
    expect(await dispatchLane()).toBe(200);
    expect(executed).toEqual([PROBE]);
  });
  it('a platform deny refuses it — the tool never executes', async () => {
    await setPlatformRules([DENY_WRITES]);
    expect(await dispatchLane()).toBe(200);
    expect(executed).toEqual([]);
  });
});

describe('dispatch route: a live turn needs a signed-in caller with runs:create', () => {
  interface Reply { status: number; body: { error?: string; details?: { reason?: string; requiredScope?: string }; user?: { userId: string }; workspaceId?: string; orgId?: string } }
  interface Person { userId: string; post: (path: string, body?: unknown) => Promise<Reply> }
  const LIVE = { live: true, task: 'do it', availableTools: [PROBE] };
  const DISPATCH = `/host/openwop-app/agents/${encodeURIComponent(AGENT)}/dispatch`;
  const send = async (path: string, body: unknown, headers: Record<string, string>): Promise<Reply & { cookies: string[]; challenge: string | null }> => {
    const res = await fetch(`${BASE}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body ?? {}) });
    const json = (await res.json().catch(() => ({}))) as Reply['body']; // JSON body, read as the declared reply shape
    return { status: res.status, body: json, cookies: getSetCookies(res.headers), challenge: res.headers.get('www-authenticate') };
  };
  let seq = 0;
  async function signIn(): Promise<Person> {
    let cookie = '';
    const post = async (path: string, body?: unknown): Promise<Reply> => {
      const r = await send(path, body, cookie ? { cookie } : {});
      for (const c of r.cookies) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; }
      return r;
    };
    const r = await post('/host/openwop-app/test/login', { email: `live-dispatch-${Date.now()}-${seq++}@acme.test` });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { userId: r.body.user!.userId, post };
  }
  const enter = (p: Person, id: string): Promise<Reply> => p.post(`/host/openwop-app/workspaces/${encodeURIComponent(id)}/switch`);

  /** Set for one call: a configured key withdraws the `dev-token` default. */
  async function withEnvKeys<T>(keys: string, fn: () => Promise<T>): Promise<T> {
    const saved = process.env.OPENWOP_API_KEYS;
    process.env.OPENWOP_API_KEYS = keys;
    try { return await fn(); } finally {
      if (saved === undefined) delete process.env.OPENWOP_API_KEYS; else process.env.OPENWOP_API_KEYS = saved;
    }
  }

  let ws = '';
  let owner: Person;
  let editor: Person;
  let viewer: Person;
  beforeAll(async () => {
    const users = getToggleDefault('users');
    if (users) await saveConfig({ ...users, status: 'on' }, 'test');
    await setPlatformRules([]);
    [owner, editor, viewer] = [await signIn(), await signIn(), await signIn()];
    ws = (await owner.post('/host/openwop-app/workspaces', { name: 'LiveCo' })).body.workspaceId!;
    expect((await enter(owner, ws)).status).toBe(200);
    for (const [p, role] of [[editor, 'editor'], [viewer, 'viewer']] as const) {
      const r = await owner.post(seedMembersPath(ws), { displayName: role, subject: p.userId, roles: [role] });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect((await enter(p, ws)).status).toBe(200);
    }
  }, 60_000);

  const expectScopeRefusal = (r: Reply): void => {
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    expect(r.body.error).toMatch(/^forbidden(_scope)?$/);
    expect(r.body.details?.requiredScope).toBe('runs:create');
    expect(dispatchScopes, 'refused before the lane is built').toEqual([]);
    expect(executed).toEqual([]);
  };
  const expectLiveTurn = (r: Reply, scope: { tenantId?: string; actingUserId?: string }): void => {
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(executed).toEqual([PROBE]);
    expect(dispatchScopes).toEqual([expect.objectContaining(scope)]);
  };

  describe.each(['off', 'on'])('membership enforcement %s', (posture) => {
    beforeAll(() => {
      if (posture === 'on') process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = 'true';
      else delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
    });
    afterAll(() => { delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT; });

    it('an Editor gets the live turn, and the adapter is told who they are', async () => {
      expectLiveTurn(await editor.post(DISPATCH, LIVE), { tenantId: ws, actingUserId: editor.userId });
    });

    it('a Viewer is refused the live turn and keeps the deterministic one', async () => {
      expectScopeRefusal(await viewer.post(DISPATCH, LIVE));
      expect((await viewer.post(DISPATCH, { task: {}, validateHandoff: false })).status).toBe(200);
    });

    it('a role in one client does not count for the workspace', async () => {
      const org = (await owner.post('/host/openwop-app/orgs', { name: `Client ${posture}` })).body.orgId!;
      // A workspace Viewer who edits one client is still refused…
      const both = await owner.post(seedMembersPath(org), { displayName: 'V', subject: viewer.userId, roles: ['editor'] });
      expect(both.status, JSON.stringify(both.body)).toBe(201);
      expectScopeRefusal(await viewer.post(DISPATCH, LIVE));
      // …and someone who belongs to that client only cannot enter the workspace at all.
      const clientOnly = await signIn();
      expect((await owner.post(seedMembersPath(org), { displayName: 'C', subject: clientOnly.userId, roles: ['editor'] })).status).toBe(201);
      expect((await enter(clientOnly, ws)).status).toBe(403);
    });

    it('an anonymous visitor is refused the live turn and keeps the deterministic one', async () => {
      const me = await fetch(`${BASE}/host/openwop-app/users/me`);
      const cookie = (me.headers.get('set-cookie') ?? '').split(';')[0]!;
      const r = await send(DISPATCH, LIVE, { cookie });
      expect(r.status, JSON.stringify(r.body)).toBe(401);
      expect(r.body.details?.reason).toBe('anonymous_principal_refused');
      expect(dispatchScopes).toEqual([]);
      expect((await send(DISPATCH, { task: {}, validateHandoff: false }, { cookie })).status).toBe(200);
    });

    it('the owner of a personal workspace gets the live turn there', async () => {
      const person = await signIn();
      expectLiveTurn(await person.post(DISPATCH, LIVE), { actingUserId: person.userId });
    });

    describe('workspace API keys', () => {
      const key = async (createdBy: string, scopes: string[], tenantId = ws): Promise<Record<string, string>> => {
        const { token } = await issueApiKey({ tenantId, name: `live-dispatch-${posture}`, createdBy, scopes });
        return { authorization: `Bearer ${token}` };
      };
      // Every write under this API root needs a key that declares `workspace:write`
      // (`keyVendorGate`, ADR 0795 D2); a live turn needs `runs:create` as well.
      const BOTH = ['workspace:write', 'runs:create'];
      it('a key declaring workspace:write and runs:create works for an issuer who holds them', async () => {
        expectLiveTurn(await send(DISPATCH, LIVE, await key(editor.userId, BOTH)), { tenantId: ws });
      });
      it('a key in a personal workspace works before that workspace has a member row', async () => {
        const personal = `user:live-dispatch-${posture}`;
        expectLiveTurn(await send(DISPATCH, LIVE, await key(personal, BOTH, personal)), { tenantId: personal });
      });
      it('a key without runs:create is refused', async () => {
        const r = await send(DISPATCH, LIVE, await key(editor.userId, ['workspace:write', 'runs:read']));
        expectScopeRefusal(r);
        expect(r.challenge).toMatch(/insufficient_scope/);
      });
      it('a key without workspace:write is refused, live or not', async () => {
        const headers = await key(editor.userId, ['runs:create']);
        for (const body of [LIVE, { task: {}, validateHandoff: false }]) {
          const r = await send(DISPATCH, body, headers);
          expect(r.status, JSON.stringify(r.body)).toBe(403);
          expect(r.body.details?.requiredScope).toBe('workspace:write');
        }
        expect(dispatchScopes).toEqual([]);
      });
      it('a key never holds more than its issuer', async () => {
        expectScopeRefusal(await send(DISPATCH, LIVE, await key(viewer.userId, BOTH)));
      });
    });

    it('a configured key pinned to one tenant works there', async () => {
      const r = await withEnvKeys('live-dispatch-pinned-key:live-dispatch-tenant', () => send(DISPATCH, LIVE, { authorization: 'Bearer live-dispatch-pinned-key' }));
      expectLiveTurn(r, { tenantId: 'live-dispatch-tenant' });
    });

    it('the wildcard operator works', async () => {
      const r = await withEnvKeys('live-dispatch-operator-key:*', () => send(DISPATCH, LIVE, { authorization: 'Bearer live-dispatch-operator-key' }));
      expectLiveTurn(r, { tenantId: 'default' });
    });

    it('the messaging bridge still gets its agent reply, on the deterministic turn', async () => {
      const storage = await openStorage('memory://');
      try {
        await storage.upsertMessagingRoutingRule({ ruleId: 'live-1', tenantId: 't', pattern: '*', agentId: AGENT, priority: 1, createdAt: '2026-01-01T00:00:00Z' });
        const replies: string[] = [];
        vi.spyOn(storage, 'enqueueRelayOutbound').mockImplementation(async (r) => { replies.push(r.text); });
        const statuses: number[] = [];
        const fetchImpl: typeof fetch = async (url, init) => { const r = await fetch(url, init); statuses.push(r.status); return r; };
        const bridge = createSelfHttpBridge({ storage, baseUrl: BASE, bearer: 'dev-token', defaultWorkflowId: 'unused', fetchImpl });
        await bridge.onInbound({
          device: { relayId: 'rl', tenantId: 't', channel: 'signal' },
          envelope: { channel: 'signal', platformMessageId: 'm1', conversationId: 'c1', peerId: 'p', text: 'hi', timestamp: '2026-05-27T00:00:00Z' },
          sessionKey: 'signal:c1',
        });
        expect(statuses).toEqual([200]);
        expect(replies).toHaveLength(1);
        expect(dispatchScopes, 'no live turn').toEqual([]);
      } finally { await storage.close(); }
    });
  });
});
