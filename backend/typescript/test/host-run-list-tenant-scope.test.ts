/**
 * The HOST run list (`GET /host/openwop-app/runs`) never falls through to the
 * all-tenant read.
 *
 * `storage.listRuns` with no `tenantId` returns every tenant's runs; that is the
 * operator read. The route used to compute its filter as
 * `wildcard ? ?tenantId : (req.tenantId ?? undefined)`, so a non-wildcard
 * principal whose `req.tenantId` was unset would have listed every tenant.
 * Today the auth middleware sets `req.tenantId` beside every non-wildcard
 * principal it mints (env key, `owk_` key, OIDC bearer, cookie), so that case is
 * not reachable over HTTP; `hostRunListTenantFilter` makes it a 403 instead of
 * an invariant the route trusts.
 *
 * Red when: the guard returns `undefined` for a non-wildcard caller with no
 * tenant (unit), a scoped key's `?tenantId=` reaches another tenant, or the
 * wildcard operator read stops spanning tenants (HTTP).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/index.js';
import { openStorage } from '../src/storage/index.js';
import { hostRunListTenantFilter } from '../src/host/runList.js';
import { OpenwopError } from '../src/types.js';

describe('hostRunListTenantFilter', () => {
  it('refuses a non-wildcard caller with no tenant (403 forbidden_tenant), never undefined', () => {
    for (const principalTenants of [[], ['tenant-a']]) {
      for (const activeTenantId of [undefined, '']) {
        let caught: unknown;
        try {
          hostRunListTenantFilter({ principalTenants, activeTenantId, requestedTenantId: undefined });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(OpenwopError);
        expect(caught).toMatchObject({ code: 'forbidden_tenant', httpStatus: 403 });
      }
    }
  });

  it('pins a non-wildcard caller to its own tenant, ignoring ?tenantId', () => {
    expect(hostRunListTenantFilter({ principalTenants: ['tenant-a'], activeTenantId: 'tenant-a', requestedTenantId: 'tenant-b' })).toBe('tenant-a');
  });

  it('lets a wildcard caller choose a tenant or read all of them', () => {
    expect(hostRunListTenantFilter({ principalTenants: ['*'], activeTenantId: undefined, requestedTenantId: 'tenant-b' })).toBe('tenant-b');
    expect(hostRunListTenantFilter({ principalTenants: ['*'], activeTenantId: undefined, requestedTenantId: undefined })).toBeUndefined();
  });
});

describe('GET /host/openwop-app/runs — tenant scope at the HTTP boundary', () => {
  let server: http.Server;
  let BASE = '';
  let dir = '';
  const saved: Record<string, string | undefined> = {};
  const ENV = ['OPENWOP_STORAGE_DSN', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_API_KEYS', 'OPENWOP_API_KEY'] as const;

  beforeAll(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    // File-backed: `memory://` opens a fresh database per handle, so the seed
    // below would be invisible to the app.
    dir = mkdtempSync(join(tmpdir(), 'openwop-runlist-scope-'));
    const dsn = `sqlite://${join(dir, 'test.db')}`;
    process.env.OPENWOP_STORAGE_DSN = dsn;
    process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
    process.env.OPENWOP_API_KEYS = 'k-a:tenant-a,k-op:*';
    delete process.env.OPENWOP_API_KEY;
    const app = await createApp({ port: 0, storageDsn: dsn, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    // A second handle on the same file, for the seed only: closed once seeded.
    const storage = await openStorage(dsn);
    try {
      const at = '2026-01-01T00:00:00.000Z';
      for (const tenantId of ['tenant-a', 'tenant-b']) {
        await storage.insertRun({
          runId: `runlist-scope-${tenantId}`, workflowId: 'wf.runlist-scope', tenantId,
          status: 'completed', inputs: null, metadata: {}, configurable: {}, createdAt: at, updatedAt: at,
        });
      }
    } finally {
      await storage.close();
    }
  });
  afterAll(async () => {
    if (server) await new Promise<void>((res) => server.close(() => res()));
    if (dir) rmSync(dir, { recursive: true, force: true });
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  async function listTenants(key: string, qs = ''): Promise<{ status: number; tenants: string[] }> {
    const res = await fetch(`${BASE}/host/openwop-app/runs?workflowId=wf.runlist-scope${qs}`, {
      headers: { authorization: `Bearer ${key}`, 'OpenWOP-Version': '2' },
    });
    const body = (await res.json()) as { runs?: Array<{ runId: string }> };
    const tenants = (body.runs ?? []).map((r) => (r.runId.endsWith('tenant-a') ? 'tenant-a' : r.runId.endsWith('tenant-b') ? 'tenant-b' : r.runId)).sort();
    return { status: res.status, tenants };
  }

  it('a key scoped to tenant-a lists only tenant-a, even when it asks for tenant-b', async () => {
    expect(await listTenants('k-a')).toEqual({ status: 200, tenants: ['tenant-a'] });
    expect(await listTenants('k-a', '&tenantId=tenant-b')).toEqual({ status: 200, tenants: ['tenant-a'] });
  });

  it('the wildcard operator reads every tenant, or the one it names', async () => {
    expect(await listTenants('k-op')).toEqual({ status: 200, tenants: ['tenant-a', 'tenant-b'] });
    expect(await listTenants('k-op', '&tenantId=tenant-b')).toEqual({ status: 200, tenants: ['tenant-b'] });
  });
});
