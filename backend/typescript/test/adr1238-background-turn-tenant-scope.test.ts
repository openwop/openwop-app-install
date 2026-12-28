/**
 * ADR 1238 / ADR 1189 — the async chat turn writes under its run's tenant after
 * the request that started it has ended.
 *
 * Prod 2026-12-14 (C6 smoke, run 3bd382bf…): the background turn ran after the
 * POST's ack ended the response. The request's database scope then carries no
 * tenant (`after-response`), so with row-level security enforced on `runs` the
 * turn's typed `openwop-app.ai.message-error` append was refused
 * (TenantScopeMissingError) and the chat sat on "Thinking". A reply would have
 * been refused the same way at its `conversation.exchanged` append.
 *
 * The in-memory store has no RLS, so this test records the scope each event
 * append runs under, the same scope `storage/rlsEnforce.ts` resolves on
 * Postgres. Red when the turn is not rebound (the scope reads `afterResponse`),
 * or rebound under the worker contract instead of the request's.
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';

interface Seen { type: string; scope: ReturnType<typeof import('../src/storage/eventEraAdapter.js').currentSeatDbScope>; contract: number }
const seen: Seen[] = [];
/** The scope each resume's execution claim ran under, by run id. */
const claims: Array<{ runId: string; scope: Seen['scope']; contract: number }> = [];
let holdClaimMs = 0;

vi.mock('../src/storage/index.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/storage/index.js')>();
  const seat = await import('../src/storage/eventEraAdapter.js');
  return {
    ...mod,
    openStorage: async (...args: Parameters<typeof mod.openStorage>) => {
      const storage = await mod.openStorage(...args);
      const appendEvent = storage.appendEvent.bind(storage);
      storage.appendEvent = (input, opts) => {
        seen.push({ type: input.type, scope: seat.currentSeatDbScope(), contract: seat.currentContract() });
        return appendEvent(input, opts);
      };
      const claim = storage.claimRunExecution?.bind(storage);
      if (claim) {
        storage.claimRunExecution = async (...claimArgs) => {
          // Held until the response has ended, as a wait for a pooled connection does.
          if (holdClaimMs > 0) await new Promise((res) => { setTimeout(res, holdClaimMs); });
          claims.push({ runId: claimArgs[0], scope: seat.currentSeatDbScope(), contract: seat.currentContract() });
          return claim(...claimArgs);
        };
      }
      return storage;
    },
  };
});

const { createApp } = await import('../src/index.js');
const { programMock, resetMockPrograms } = await import('../src/providers/dispatchMock.js');

let server: http.Server;
let BASE: string;
const TENANT = '_anon';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_TEST_SEAM_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => {
  delete process.env.OPENWOP_TEST_SEAM_ENABLED;
  await new Promise<void>((res) => server.close(() => res()));
});

async function api<T = unknown>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { 'content-type': 'application/json', authorization: 'Bearer dev-token', ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function startConversation(workflowId: string): Promise<string> {
  await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
    workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: {} }], edges: [],
  }) });
  const runId = (await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({
    workflowId, inputs: { provider: 'mock', model: 'mock-1' }, tenantId: TENANT,
  }) })).body.runId;
  await vi.waitFor(async () => {
    expect((await api<{ status: string }>(`/runs/${runId}`)).body.status.startsWith('waiting')).toBe(true);
  }, { timeout: 4000, interval: 25 });
  return runId;
}

/** Send one async exchange; resolves once the ack (the end of the request) is back. */
async function exchange(runId: string, key: string): Promise<void> {
  const body = JSON.stringify({ resumeValue: { operation: 'exchange', turn: { content: 'hello?' }, exchangeKey: key } });
  expect((await api(`/runs/${runId}/interrupts/gate`, { method: 'POST', body })).status).toBe(200);
}

describe('ADR 1238 — the background chat turn keeps its tenant after the response', () => {
  it('a reply that lands after the ack is appended under the run tenant and the request contract', async () => {
    process.env.OPENWOP_CONVERSATION_EXCHANGE_ASYNC = 'true';
    resetMockPrograms();
    // The delay puts the reply's append well after the ack has ended the response.
    programMock('', [{ content: 'late but fine', delayMs: 300 }]);
    try {
      const runId = await startConversation('openwop-app.conversation.scope-ok');
      seen.length = 0;
      await exchange(runId, 'scope-ok');
      await vi.waitFor(() => {
        expect(seen.some((s) => s.type === 'conversation.exchanged')).toBe(true);
      }, { timeout: 3000, interval: 25 });
      const exchanged = seen.filter((s) => s.type === 'conversation.exchanged');
      for (const s of exchanged) {
        expect(s.scope).toEqual({ tenantId: TENANT });
        expect(s.contract).toBe(2);
      }
    } finally {
      delete process.env.OPENWOP_CONVERSATION_EXCHANGE_ASYNC;
      resetMockPrograms();
    }
  });

  it('a failure after the ack writes its typed message-error under the run tenant', async () => {
    process.env.OPENWOP_CONVERSATION_EXCHANGE_ASYNC = 'true';
    resetMockPrograms();
    const fail = { errorCode: 'provider_unavailable', delayMs: 300 };
    programMock('', [fail, fail, fail, fail]);
    try {
      const runId = await startConversation('openwop-app.conversation.scope-fail');
      seen.length = 0;
      await exchange(runId, 'scope-fail');
      await vi.waitFor(() => {
        expect(seen.some((s) => s.type === 'openwop-app.ai.message-error')).toBe(true);
      }, { timeout: 8000, interval: 25 });
      const [err] = seen.filter((s) => s.type === 'openwop-app.ai.message-error');
      expect(err!.scope).toEqual({ tenantId: TENANT });
      expect(err!.contract).toBe(2);
    } finally {
      delete process.env.OPENWOP_CONVERSATION_EXCHANGE_ASYNC;
      resetMockPrograms();
    }
  });
});

describe('ADR 1189 — an answered gate resumes under its run tenant after the response (prod 2026-12-27)', () => {
  it('the resume claims and finishes the run although the request that decided it has ended', async () => {
    const workflowId = 'openwop-app.resume.scope-ok';
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
      workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.approvalGate', config: { prompt: 'Approve?' } }], edges: [],
    }) });
    const runId = (await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId, inputs: {}, tenantId: TENANT }) })).body.runId;
    await vi.waitFor(async () => {
      expect((await api<{ status: string }>(`/runs/${runId}`)).body.status.startsWith('waiting')).toBe(true);
    }, { timeout: 4000, interval: 25 });
    claims.length = 0;
    holdClaimMs = 200;
    try {
      const decided = await api(`/runs/${runId}/interrupts/gate`, { method: 'POST', body: JSON.stringify({ resumeValue: { action: 'approve' } }) });
      expect(decided.status).toBe(200);
      await vi.waitFor(() => { expect(claims.length).toBeGreaterThan(0); }, { timeout: 4000, interval: 25 });
      expect(claims[0]).toMatchObject({ scope: { tenantId: TENANT }, contract: 2 });
      expect(claims[0]!.scope).not.toHaveProperty('afterResponse');
      await vi.waitFor(async () => {
        expect((await api<{ status: string }>(`/runs/${runId}`)).body.status).toBe('completed');
      }, { timeout: 4000, interval: 25 });
    } finally {
      holdClaimMs = 0;
    }
  });
});
