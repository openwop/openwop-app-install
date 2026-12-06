/**
 * ADR 1186 D3b (review M1) — a `:fork` writes no analytics row for an event it
 * merely COPIES. Route-level, against the real app on a SQLite file so the
 * table can be read raw.
 *
 * The copy loop in `routes/runs.ts` re-appends the source's prefix under fresh
 * event ids, so the dedupe key cannot catch the copies; before the fix every
 * fork wrote a second row per copied lifecycle event.
 *
 * Red when: the copy loop stops passing `{ analytics: 'skip' }` (a branch
 * fork's rows include sequences below `fromSeq`), or the adapters stop
 * excluding `replay` forks (a replay fork writes rows at all).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createApp } from '../src/index.js';
import { RUN_EVENT_ANALYTICS_TYPES } from '../src/storage/analyticsOutbox.js';
import type { Storage } from '../src/storage/storage.js';
import { bareRunId } from './support/bareRunId.js';

let server: http.Server;
let BASE = '';
let storage: Storage;
let raw: Database.Database;
let dir = '';
const H = { 'content-type': 'application/json', authorization: 'Bearer dev-token' };
const ENV_KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_RATELIMIT_DISABLED', 'OPENWOP_ANALYTICS_OUTBOX'] as const;
const SAVED = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'adr1186-fork-'));
  const dsn = `sqlite://${join(dir, 'db.sqlite')}`;
  process.env.OPENWOP_STORAGE_DSN = dsn;
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_RATELIMIT_DISABLED = 'true';
  process.env.OPENWOP_ANALYTICS_OUTBOX = 'on';
  const app = await createApp({ port: 0, storageDsn: dsn, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  raw = new Database(join(dir, 'db.sqlite'), { readonly: true });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
}, 60_000);
afterAll(async () => {
  for (const k of ENV_KEYS) { if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; }
  await new Promise<void>((res) => server.close(() => res()));
  raw?.close();
  await storage?.close().catch(() => undefined);
  rmSync(dir, { recursive: true, force: true });
});

type Json = Record<string, unknown>;
async function api<T = Json>(path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(`${BASE}${path}`, { ...init, headers: { ...H, ...(init.headers ?? {}) } });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}
async function waitTerminal(runId: string): Promise<string> {
  let status = '';
  for (let i = 0; i < 300; i++) {
    status = (await api<{ status: string }>(`/runs/${runId}`)).body.status;
    if (['completed', 'failed', 'cancelled'].includes(status)) return status;
    await new Promise((r) => setTimeout(r, 20));
  }
  return status;
}
const outboxSeqs = (runId: string): number[] =>
  (raw.prepare(`SELECT properties FROM analytics_event_outbox WHERE subject_ref = ?`).all(`run:${runId}`) as Array<{ properties: string }>)
    .map((r) => (JSON.parse(r.properties) as { sequence: number }).sequence)
    .sort((a, b) => a - b);

describe('ADR 1186 D3b — forks write no analytics rows for copied events', () => {
  let src = '';
  let srcBare = '';
  let srcSeqs: number[] = [];

  it('the source run writes one row per lifecycle event', async () => {
    const r = await api<{ runId: string }>('/runs', { method: 'POST', body: JSON.stringify({ workflowId: 'conformance-multi-node' }) });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    src = r.body.runId;
    srcBare = bareRunId(src);
    expect(await waitTerminal(src)).toBe('completed');
    const lifecycle = (await storage.listEvents(srcBare)).filter((e) => RUN_EVENT_ANALYTICS_TYPES.has(e.type));
    srcSeqs = outboxSeqs(srcBare);
    expect(srcSeqs.length).toBeGreaterThan(2);
    expect(srcSeqs).toEqual(lifecycle.map((e) => e.sequence).sort((a, b) => a - b));
  });

  it('a branch fork writes rows only for events past fromSeq, never for the copied prefix', async () => {
    const before = (raw.prepare(`SELECT COUNT(*) AS n FROM analytics_event_outbox`).get() as { n: number }).n;
    const events = await storage.listEvents(srcBare);
    // Past the first node's completion, so the prefix holds lifecycle events.
    const firstNodeDone = events.find((e) => e.type === 'node.completed')!;
    const fromSeq = firstNodeDone.sequence + 1;
    const copiedLifecycle = events.filter((e) => e.sequence < fromSeq && RUN_EVENT_ANALYTICS_TYPES.has(e.type)).length;
    expect(copiedLifecycle).toBeGreaterThan(0);
    const f = await api<{ runId: string }>(`/runs/${src}:fork`, { method: 'POST', body: JSON.stringify({ mode: 'branch', fromSeq }) });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    const forkBare = bareRunId(f.body.runId);
    await waitTerminal(f.body.runId);
    const forkSeqs = outboxSeqs(forkBare);
    expect(forkSeqs.every((s) => s >= fromSeq), `copied prefix wrote rows: ${forkSeqs.join(',')}`).toBe(true);
    const after = (raw.prepare(`SELECT COUNT(*) AS n FROM analytics_event_outbox`).get() as { n: number }).n;
    // The table grows by the fork's NEW lifecycle events only.
    const newLifecycle = (await storage.listEvents(forkBare)).filter((e) => e.sequence >= fromSeq && RUN_EVENT_ANALYTICS_TYPES.has(e.type)).length;
    expect(after - before).toBe(newLifecycle);
  });

  it('a replay fork (a deterministic re-execution) writes no rows at all', async () => {
    const f = await api<{ runId: string }>(`/runs/${src}:fork`, { method: 'POST', body: JSON.stringify({ mode: 'replay', fromSeq: 0 }) });
    expect(f.status, JSON.stringify(f.body)).toBe(201);
    await waitTerminal(f.body.runId);
    const forkBare = bareRunId(f.body.runId);
    expect((await storage.listEvents(forkBare)).some((e) => RUN_EVENT_ANALYTICS_TYPES.has(e.type))).toBe(true);
    expect(outboxSeqs(forkBare)).toEqual([]);
  });
});
