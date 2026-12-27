/**
 * ADR 1238 D3 — end to end: an async chat turn whose provider never answers in
 * time gets a typed `openwop-app.ai.message-error` (reason
 * `turn_deadline_exceeded`) at the deadline, its claim is released, and the
 * late reply never lands as a turn. Red before ADR 1238: no event was written,
 * the run sat on "Thinking", and the late reply was persisted whenever it came.
 */
import { describe, expect, it, beforeAll, afterAll, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { createApp } from '../src/index.js';
import { programMock, resetMockPrograms } from '../src/providers/dispatchMock.js';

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
interface Ev { type?: string; payload?: Record<string, unknown> }
const events = async (runId: string): Promise<Ev[]> => (await api<{ events?: Ev[] }>(`/runs/${runId}/debug-bundle`)).body.events ?? [];
const ofType = (evs: Ev[], type: string) => evs.filter((e) => e.type === type);

describe('ADR 1238 — the async chat turn deadline', () => {
  it('a provider that outlives the deadline yields a typed failure, a released claim, and no late turn', async () => {
    process.env.OPENWOP_CONVERSATION_EXCHANGE_ASYNC = 'true';
    process.env.OPENWOP_CONVERSATION_TURN_DEADLINE_MS = '300';
    resetMockPrograms();
    programMock('', [{ content: 'too late', delayMs: 1_200 }, { content: 'second try' }]);
    try {
      const workflowId = 'openwop-app.conversation.deadline';
      await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({
        workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.conversationGate', config: {} }], edges: [],
      }) });
      const runId = (await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({
        workflowId, inputs: { provider: 'mock', model: 'mock-1' }, tenantId: TENANT,
      }) })).body.runId;
      await vi.waitFor(async () => {
        expect((await api<{ status: string }>(`/runs/${runId}`)).body.status.startsWith('waiting')).toBe(true);
      }, { timeout: 4000, interval: 25 });

      const body = JSON.stringify({ resumeValue: { operation: 'exchange', turn: { content: 'are you there?' }, exchangeKey: 'deadline-key' } });
      expect((await api(`/runs/${runId}/interrupts/gate`, { method: 'POST', body })).status).toBe(200);

      await vi.waitFor(async () => {
        expect(ofType(await events(runId), 'openwop-app.ai.message-error')).toHaveLength(1);
      }, { timeout: 1000, interval: 25 });
      const [err] = ofType(await events(runId), 'openwop-app.ai.message-error');
      expect(err!.payload).toMatchObject({ code: 'internal_error', reason: 'turn_deadline_exceeded', modelsCalled: ['mock/mock-1'], conversationId: expect.stringMatching(/:gate:0$/) });

      // The claim was released: a retry of the SAME key dispatches again instead
      // of a 409 `in_progress` for the full 180 s stale window.
      const retry = await api(`/runs/${runId}/interrupts/gate`, { method: 'POST', body });
      expect(retry.status).toBe(200);

      // Let the first (late) dispatch finish: its reply must NOT become a turn.
      await new Promise((r) => setTimeout(r, 1_400));
      const evs = await events(runId);
      const agentTurns = ofType(evs, 'conversation.exchanged')
        .map((e) => e.payload?.turn as { role?: string; content?: unknown })
        .filter((t) => t?.role === 'agent');
      expect(agentTurns.map((t) => t.content)).toEqual(['second try']);
      expect(ofType(evs, 'openwop-app.ai.message-error')).toHaveLength(1);
    } finally {
      delete process.env.OPENWOP_CONVERSATION_EXCHANGE_ASYNC;
      delete process.env.OPENWOP_CONVERSATION_TURN_DEADLINE_MS;
      resetMockPrograms();
    }
  });
});
