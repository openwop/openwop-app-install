/**
 * ADR 1169 P3 — the live data catalog route is superadmin-only and returns the
 * same catalog a booted app builds.
 *
 * Red when: a non-superadmin can read it (1); it stops matching buildDataCatalog
 * or becomes cacheable (2).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildDataCatalog, type DataCatalog } from '../src/host/dataCatalog.js';

let server: http.Server;
let BASE = '';
const PATH = '/host/openwop-app/data-catalog';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('ADR 1169 P3 — GET /host/openwop-app/data-catalog', () => {
  it('1. refuses a caller who is not a superadmin', async () => {
    const r = await fetch(`${BASE}${PATH}`);
    // No bearer is an anonymous cookie session: a real caller without the right (ADR 1236 O3).
    expect(r.status).toBe(403);
    expect(((await r.json()) as { message?: string }).message).toContain('requires a superadmin principal');
  });

  it('2. a superadmin gets the live catalog, uncached', async () => {
    const r = await fetch(`${BASE}${PATH}`, { headers: { authorization: 'Bearer dev-token' } });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    const body = (await r.json()) as DataCatalog;
    expect(body.summary).toEqual(buildDataCatalog().summary);
    expect(body.entries.some((e) => e.namespace === 'workflow:ownership' && e.declared)).toBe(true);
  });
});
