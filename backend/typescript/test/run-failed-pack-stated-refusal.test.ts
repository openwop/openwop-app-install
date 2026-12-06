/**
 * A pack node's typed refusal names its cause in the run-failed notice (CC-NOTIFY-1).
 *
 * A campaign orchestration on a brief with no channels failed, correctly, with
 * `no_channels_enabled` and a message saying so. Its "Workflow failed" inbox notice
 * said "Something went wrong. Check the server logs." because the terminal
 * classifier passed a message through only for conflict / not_found /
 * validation_error (prod, run fec7a491, 2026-11-27).
 *
 * Pinned:
 * - a run that fails on a listed pack code carries the node's message as its
 *   user message and dead-letter reason (red if the code leaves the list);
 * - an unlisted code keeps the generic sentence;
 * - ADMISSION: every pack return site of a listed code uses a plain string
 *   literal message, and every listed code is still returned by some pack. A code
 *   whose message interpolates error text can therefore never join the list.
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createApp } from '../src/index.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { classifyTerminalFailure, PACK_STATED_REFUSAL_CODES } from '../src/observability/errorRecovery.js';
import { bareRunId } from './support/bareRunId.js';

let server: http.Server;
let BASE: string;
const H = { 'content-type': 'application/json', authorization: 'Bearer dev-token' };
const GENERIC = 'Something went wrong. Check the server logs.';
const NO_CHANNELS = 'Every channel was skipped because the brief enables none of them, so there is nothing to check or finalize. Enable a channel on the brief and run again.';
const PACKS = fileURLToPath(new URL('../../../packs/', import.meta.url));

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  getNodeRegistry().register({
    typeId: 'test.returns-no-channels',
    version: '1.0.0',
    async execute() { return { status: 'failure', error: { code: 'no_channels_enabled', message: NO_CHANNELS } }; },
  });
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

async function api<T = Record<string, unknown>>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

interface Ev { type?: string; payload?: Record<string, unknown> }

describe('a pack node that returns a typed refusal', () => {
  it('shows its own message in run.failed and the dead-letter reason', async () => {
    const workflowId = 'pack-stated-refusal.no-channels';
    await api('/host/openwop-app/workflows', { method: 'POST', body: JSON.stringify({ workflowId, nodes: [{ nodeId: 'step', typeId: 'test.returns-no-channels', config: {} }], edges: [] }) });
    const create = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId, inputs: {}, tenantId: '_anon' }) });
    expect(create.status).toBe(201);
    let status = 'pending';
    for (let i = 0; i < 200 && !['completed', 'failed', 'cancelled'].includes(status); i++) {
      await new Promise((r) => setTimeout(r, 25));
      status = (await api<{ status: string }>(`/runs/${create.body.runId}`)).body.status;
    }
    expect(status).toBe('failed');
    const events = (await api<{ events?: Ev[] }>(`/host/openwop-app/runs/${bareRunId(create.body.runId)}/debug-bundle`)).body.events ?? [];
    const error = (events.find((e) => e.type === 'run.failed')?.payload?.error ?? {}) as Record<string, unknown>;
    const reason = String(events.find((e) => e.type === 'run.dead_lettered')?.payload?.reason ?? '');
    expect(error.code).toBe('no_channels_enabled');
    expect(error.userMessage).toBe(NO_CHANNELS);
    expect(reason).toBe(NO_CHANNELS);
  });

  it('keeps the generic sentence for a code outside the list', () => {
    expect(classifyTerminalFailure({ code: 'sync_failed', message: 'ECONNRESET 10.0.0.4:5432' }).userMessage).toBe(GENERIC);
  });
});

describe('PACK_STATED_REFUSAL_CODES admission', () => {
  const sources = readdirSync(PACKS)
    .map((d) => join(PACKS, d, 'index.mjs'))
    .filter((f) => existsSync(f))
    .map((f) => ({ f, text: readFileSync(f, 'utf8') }));

  it('reads the packs', () => {
    expect(sources.length).toBeGreaterThan(20);
  });

  for (const code of PACK_STATED_REFUSAL_CODES) {
    it(`${code}: every pack return site has a plain literal message`, () => {
      const site = new RegExp(`status: 'failed', error: \\{ code: '${code}', message: [^\\n]*`, 'g');
      // A whole single-quoted literal that closes the error object: no `+`, no template.
      const literal = /^status: 'failed', error: \{ code: '[a-z_]+', message: '(?:[^'\\\n]|\\.)*'(?: \}|,)/;
      const sites: string[] = [];
      for (const { f, text } of sources) for (const m of text.matchAll(site)) sites.push(`${f}: ${m[0]}`);
      expect(sites.length, `${code} is no longer returned by any pack: drop it from the list`).toBeGreaterThan(0);
      expect(sites.filter((s) => !literal.test(s.slice(s.indexOf(': ') + 2)))).toEqual([]);
    });
  }
});
