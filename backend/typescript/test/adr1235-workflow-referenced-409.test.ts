/**
 * ADR 1235 G (B6WF-3 / RUNS-W4-1) — the delete guard's 409 says nothing about
 * WHOSE run references the definition.
 *
 * WHY THIS EXISTS. A workflow definition is stored once per id with no tenant in
 * its key, so the delete guard (`hasRunForWorkflow`, declared
 * `host('workflow-in-use-check')` in the scope map) must see every tenant's runs
 * of that id; otherwise one tenant's delete would remove a definition another
 * tenant's replay and `:fork` depend on. The accepted cost is one bit, "some
 * run of this id exists", shown only to the definition's owner. This pins that
 * it stays one bit: the refusal for ANOTHER tenant's run is byte-for-byte the
 * refusal for the caller's own, and names no tenant.
 *
 * Sabotage witness, run 2026-12-07: adding the caller's tenant to the 409's
 * details (`tenantId: tenantOf(req)` in routes/workflows.ts) reds this case.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';

let BASE: string;
let server: http.Server;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res { status: number; body: Record<string, unknown> }
function client(): { post: (p: string, b?: unknown) => Promise<Res>; get: (p: string) => Promise<Res>; del: (p: string) => Promise<Res> } {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1] ?? ''; }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };
  return { post: (p, b) => call('POST', p, b), get: (p) => call('GET', p), del: (p) => call('DELETE', p) };
}

const WF = '/host/openwop-app/workflows';
const def = (workflowId: string) => ({ workflowId, nodes: [{ nodeId: 'a', typeId: 'core.noop' }] });

/** A completed run row of `workflowId` in `tenantId`, written as the engine would store it. */
async function runRow(tenantId: string, workflowId: string): Promise<void> {
  const at = new Date().toISOString();
  await hostExtStorage().insertRun({ runId: randomUUID(), workflowId, tenantId, status: 'completed', inputs: {}, metadata: {}, configurable: {}, createdAt: at, updatedAt: at, completedAt: at });
}

describe('ADR 1235 G — the 409 workflow_referenced is one bit', () => {
  it('another tenant\'s run and the caller\'s own produce the same refusal, naming no tenant', async () => {
    const c = client();
    expect((await c.post('/host/openwop-app/test/login', { email: `wfref-${Date.now()}-${n++}@acme.test` })).status).toBe(201);

    // Two definitions the caller owns: one referenced only by ANOTHER tenant's run, one by its own.
    const foreign = `wfref-foreign-${Date.now()}`;
    const own = `wfref-own-${Date.now()}`;
    expect((await c.post(WF, def(foreign))).status).toBe(201);
    expect((await c.post(WF, def(own))).status).toBe(201);
    const otherTenant = `org:wfref-other-${n}`;
    await runRow(otherTenant, foreign);
    // The caller's own run, through the real route, to completion.
    const created = await c.post('/runs', { workflowId: own, inputs: {} });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    for (let i = 0; i < 60; i += 1) {
      const st = (await c.get(`/runs/${String(created.body.runId)}`)).body.status;
      if (st === 'completed') break;
      if (i === 59) throw new Error(`own run did not complete: ${String(st)}`);
      await new Promise((r) => setTimeout(r, 100));
    }

    const a = await c.del(`${WF}/${foreign}`);
    const b = await c.del(`${WF}/${own}`);
    expect([a.status, b.status]).toEqual([409, 409]);
    const shape = (r: Res, id: string): string => JSON.stringify(r.body).split(id).join('<id>');
    expect(shape(a, foreign)).toBe(shape(b, own));
    expect(JSON.stringify(a.body)).not.toContain(otherTenant);
    expect(JSON.stringify(a.body)).not.toMatch(/tenant/i);
    expect((a.body as { details?: Record<string, unknown> }).details).toEqual({ workflowId: foreign, reason: 'workflow_referenced' });
  });
});
