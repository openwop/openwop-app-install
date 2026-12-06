/**
 * ADR 1211 P0 — every byte writer passes an owner (D1, D4).
 *
 *  - The type checker lists every writer (`owner` is required on `storeMediaAsset`
 *    and `mediaStorage.put`). This file pins the one exemption the type allows,
 *    `{ orgId: null, why: 'system:…' }`: the set of `system:` reasons in `src/` is
 *    fixed, so a new writer that opts out of an org is a reviewed change.
 *  - `ownerFromRun` (the AI outputs' owner) for a client-stamped run, a project run
 *    attributed through a project board card and through a project-fired schedule,
 *    a run with both (the project's org wins), and an unstamped run (the root).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { getSetCookies } from './headerCookies.js';
import { ownerFromRun } from '../src/host/assetOwnerOfRun.js';

const SRC = join(__dirname, '..', 'src');

/** The reviewed set. Adding one means a writer whose bytes no org owns. */
const SYSTEM_REASONS = ['system:brand', 'system:test-seam'];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.ts')) out.push(p);
  }
  return out;
}

describe('ADR 1211 P0 — the system: owner set is pinned', () => {
  it('src/ names exactly the reviewed system: reasons', () => {
    const found = new Set<string>();
    for (const f of walk(SRC)) {
      for (const m of readFileSync(f, 'utf8').matchAll(/why:\s*'(system:[\w-]+)'/g)) found.add(m[1]!);
    }
    expect([...found].sort()).toEqual([...SYSTEM_REASONS].sort());
  });

  it('every storeMediaAsset / put call in src/ names an owner (non-vacuous: there are many)', () => {
    let calls = 0;
    for (const f of walk(SRC)) {
      const text = readFileSync(f, 'utf8');
      // Every local alias of `put` / `storeMediaAsset` (`put as putMediaBytes`,
      // `{ put: mediaPut }`): a hard-coded alias list missed runArtifactStore's.
      const aliases = [...text.matchAll(/\{[^}]*\b(?:put|storeMediaAsset)\s*(?:as|:)\s*(\w+)[^}]*\}\s*(?:from\s*|=\s*await import\()'[^']*(?:mediaStorage|inMemorySurfaces)\.js'/g)].map((a) => a[1]!);
      const names = ['storeMediaAsset', 'mediaStorage\\.put', ...aliases].join('|');
      for (const m of text.matchAll(new RegExp(`\\b(?:${names})\\(`, 'g'))) {
        const at = m.index!;
        if (/export async function\s*$/.test(text.slice(Math.max(0, at - 40), at))) continue; // the definition
        calls += 1;
        // The argument list, up to its first `);` — every writer passes `owner` there.
        const args = text.slice(at, text.indexOf(');', at));
        expect(args, `${f}: ${args.slice(0, 120)}`).toMatch(/\bowner\b/);
      }
    }
    expect(calls).toBeGreaterThan(30);
  });
});

// ── ownerFromRun, over real runs ─────────────────────────────────────────────

let server: http.Server;
let BASE = '';
let storage: Storage;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

function client() {
  let cookie = '';
  return async <T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]!; }
    const text = res.status === 204 ? '' : await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
}

describe('ADR 1211 P0 — ownerFromRun derives the owner from host-written attribution', () => {
  it('client stamp, project board card, project schedule, both, and none', async () => {
    const owner = client();
    expect((await owner('POST', '/host/openwop-app/test/login', { email: `adr1211-run-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const ws = (await owner<{ workspaceId: string }>('POST', '/host/openwop-app/workspaces', { name: `Runs-${n++}` })).body.workspaceId;
    expect((await owner('POST', `/host/openwop-app/workspaces/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
    const orgA = (await owner<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client A' })).body.orgId;
    const orgB = (await owner<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client B' })).body.orgId;
    const created = await owner<{ id: string; boardId: string }>('POST', '/host/openwop-app/projects', { orgId: orgA, name: 'Film' });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const project = created.body;

    const run = async (metadata?: Record<string, unknown>): Promise<string> => {
      const r = await owner<{ runId: string }>('POST', '/runs', { workflowId: 'conformance-noop', inputs: {} });
      expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
      const id = r.body.runId.slice(r.body.runId.lastIndexOf('/') + 1);
      if (metadata) {
        const row = await storage.getRun(id);
        await storage.updateRun(id, { metadata: { ...(row?.metadata ?? {}), ...metadata } });
      }
      return id;
    };
    const clientStamp = { 'openwop-app.campaignOps': { orgId: orgB } };

    expect(await ownerFromRun(ws, await run(clientStamp))).toEqual({ orgId: orgB });
    expect(await ownerFromRun(ws, await run({ kanban: { boardId: project.boardId } }))).toEqual({ orgId: orgA, ownerSubject: { kind: 'project', id: project.id } });
    expect(await ownerFromRun(ws, await run({ schedule: { ownerScope: `project:${project.id}` } }))).toEqual({ orgId: orgA, ownerSubject: { kind: 'project', id: project.id } });
    // Client B named, project in A: the project's org wins (D1's invariant).
    expect(await ownerFromRun(ws, await run({ ...clientStamp, schedule: { ownerScope: `project:${project.id}` } }))).toEqual({ orgId: orgA, ownerSubject: { kind: 'project', id: project.id } });
    expect(await ownerFromRun(ws, await run())).toEqual({ orgId: ws });
    // A run of another tenant, an absent run, and no run id: the root of the asking tenant.
    expect(await ownerFromRun('ws:someone-else', await run(clientStamp))).toEqual({ orgId: 'ws:someone-else' });
    expect(await ownerFromRun(ws, 'no-such-run')).toEqual({ orgId: ws });
    expect(await ownerFromRun(ws, undefined)).toEqual({ orgId: ws });
  });
});
