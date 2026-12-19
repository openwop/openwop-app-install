/**
 * Core-shrink Wave 4, U12 (ADR 1241 P5; user decision 2026-12-19): the always-on
 * `conversation-tools` feature package FOLDS into host. Its routes (the chat's
 * per-conversation capability scope and held-call approve/revoke) and its
 * conversation-deleted cascade move to `routes/conversationTools.ts`, registered by
 * the host route list. A RELABEL, not a cut: no code leaves any build, so this pins
 * that nothing a caller can see changed.
 *
 * What this pins:
 *  - the catalog: the id is out of core, in no bundle, and no feature is registered
 *    under it; the registry no longer imports the package, and the host route list
 *    registers the routes unconditionally (so every build, slim or stock, has them);
 *  - parity of the route table: exactly the four method + path pairs the feature
 *    registered, under the same prefix;
 *  - parity of the responses: one owner round trip (read, write, approve, revoke)
 *    answers the exact body shapes, status codes and error envelopes it answered as a
 *    feature, and the digest and sealed input still never leave the server;
 *  - parity of the cascade: deleting the conversation still deletes its ledger rows;
 *  - the adopter shim: `features/conversation-tools/approvalLedger.ts` still exports
 *    every runtime value the host ledger does, as the SAME objects (CasaVoga's tests
 *    import that path).
 *
 * The wider behaviour is held by the tests that already drove these routes and are
 * unchanged by the fold: conversation-tools-route, adr0834-fw2d1-argument-bound-
 * approvals, adr0834-chanf17-revoke-and-channel-ttl, adr1156-held-call-card and
 * adr1185-iso10-cross-tenant-routes.
 *
 * Sabotage witnesses: drop the `conversationTools` entry from ROUTE_MODULES and the
 * route-list and round-trip cases red; drop `registerConversationToolsCascade()` from
 * it and the cascade case reds; remove one export from the shim and the shim case reds.
 *
 * unique-kill: backend/typescript/src/routes/conversationTools.ts — a folded route answers a different status, body or path than the feature did
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { RouteDeps } from '../src/routes/registerAllRoutes.js';
import { registerConversationToolsRoutes } from '../src/routes/conversationTools.js';
import * as hostLedger from '../src/host/conversationTools/approvalLedger.js';
import * as shimLedger from '../src/features/conversation-tools/approvalLedger.js';

const REPO = join(import.meta.dirname, '../../..');
const SRC = join(REPO, 'backend/typescript/src');
const ID = 'conversation-tools';
const PREFIX = '/host/openwop-app/conversation-tools/sessions/:sessionId';

describe('core-shrink W4 U12 — conversation-tools folds into host: catalog', () => {
  it('is out of core and in no bundle', () => {
    const f = JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as { core: string[]; bundles: Record<string, { features: string[] }> };
    expect(f.core.length, 'non-vacuity: core was read').toBeGreaterThan(10);
    expect(f.core).not.toContain(ID);
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b)).toEqual([]);
  });

  it('no feature package remains: the registry imports nothing from it and only the shim is left', () => {
    const registry = readFileSync(join(SRC, 'features/index.ts'), 'utf8');
    expect(registry).toContain("from './capability-firewall/feature.js'");
    expect(registry).not.toMatch(/from '\.\/conversation-tools\//);
    expect(registry).not.toContain('conversationToolsFeature');
    const left = readFileSync(join(SRC, 'features/conversation-tools/approvalLedger.ts'), 'utf8');
    expect(left).toContain("from '../../host/conversationTools/approvalLedger.js'");
  });

  it('the host route list registers the routes and the cascade unconditionally', () => {
    const list = readFileSync(join(SRC, 'routes/registerAllRoutes.ts'), 'utf8');
    expect(list).toMatch(/\{ name: 'conversationTools', register: \(deps\) => \{ registerConversationToolsRoutes\(deps\); registerConversationToolsCascade\(\); \} \}/);
  });
});

describe('core-shrink W4 U12 — parity: the route table', () => {
  it('registers exactly the four routes the feature registered, under the same prefix', () => {
    const seen: string[] = [];
    const rec = (method: string) => (path: string) => { seen.push(`${method} ${path}`); };
    const app = { get: rec('GET'), put: rec('PUT'), post: rec('POST'), delete: rec('DELETE'), patch: rec('PATCH'), use: rec('USE') };
    registerConversationToolsRoutes({ app } as unknown as RouteDeps);
    expect(seen).toEqual([
      `GET ${PREFIX}/capability-scope`,
      `PUT ${PREFIX}/capability-scope`,
      `POST ${PREFIX}/approvals/:toolName`,
      `DELETE ${PREFIX}/approvals/:toolName`,
    ]);
  });
});

describe('core-shrink W4 U12 — parity: the adopter shim', () => {
  it('re-exports every runtime value of the host ledger, as the same objects', () => {
    const hostKeys = Object.keys(hostLedger).sort();
    expect(hostKeys.length, 'non-vacuity').toBeGreaterThan(20);
    const shim = shimLedger as Record<string, unknown>;
    const host = hostLedger as Record<string, unknown>;
    // The host module is the source; the shim lists its names explicitly. A name the
    // host exports that the shim omits is a break for a fork importing the old path.
    expect(Object.keys(shim).sort()).toEqual(hostKeys);
    for (const k of hostKeys) expect(shim[k], k).toBe(host[k]);
  });
});

describe('core-shrink W4 U12 — parity: responses and the cascade (booted app)', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;
  let BASE = '';

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    const { createApp } = await import('../src/index.js');
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  }, 120_000);
  afterAll(async () => {
    if (server) await new Promise<void>((res) => server!.close(() => res()));
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  type Body = Record<string, unknown>;
  function client() {
    let cookie = '';
    return async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
      const res = await fetch(`${BASE}${path}`, {
        method,
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const h = res.headers as { getSetCookie?: () => string[] };
      for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; }
      const text = res.status === 204 ? '' : await res.text();
      return { status: res.status, body: text ? JSON.parse(text) as Body : {} };
    };
  }
  const scope = (sid: string) => `/host/openwop-app/conversation-tools/sessions/${sid}/capability-scope`;
  const approval = (sid: string, tool: string) => `/host/openwop-app/conversation-tools/sessions/${sid}/approvals/${tool}`;

  it('an owner round trip answers the same bodies, statuses and error envelopes', async () => {
    const T = 't-w4-fold';
    const c = client();
    expect((await c('POST', '/host/openwop-app/test/login', { email: 'fold-owner@test.dev', tenantId: T })).status).toBeLessThan(300);
    const sid = (await c('POST', '/host/openwop-app/chat/sessions', { title: 'Fold' })).body.sessionId as string;
    expect(sid).toBeTruthy();

    const empty = await c('GET', scope(sid));
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ scope: { mode: 'agent-default' }, approvals: [], viewer: { mayApprove: true, mayBypass: true, mayEditScope: true } });

    const put = await c('PUT', scope(sid), { scope: { mode: 'restricted', disabled: ['email.send'] } });
    expect(put.status).toBe(200);
    expect(Object.keys(put.body)).toEqual(['scope']);
    expect(put.body.scope).toEqual({ mode: 'restricted', disabled: ['email.send'], setBy: expect.any(String), setAt: expect.any(String) });

    const bad = await c('PUT', scope(sid), { scope: { mode: 'bogus' } });
    expect(bad.status).toBe(400);
    expect(bad.body).toMatchObject({ error: 'validation_error', message: "scope.mode MUST be 'agent-default' or 'restricted'." });

    const missing = await c('GET', scope('no-such-session'));
    expect(missing.status).toBe(404);
    expect(missing.body).toMatchObject({ error: 'not_found', message: 'chat_session "no-such-session" not found.' });

    const none = await c('POST', approval(sid, 'email.send'), { decision: 'approved', requestedAt: '2026-01-01T00:00:00.000Z' });
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({ error: 'conflict', details: { reason: 'no_pending_approval' } });

    await hostLedger.recordToolApprovalRequested(T, sid, 'email.send', { origin: 'baseline', input: { to: 'x@example.com' } });
    const pending = ((await c('GET', scope(sid))).body.approvals as Body[])[0]!;
    expect(pending).toMatchObject({ toolName: 'email.send', status: 'pending' });
    expect(pending, 'the digest never leaves the server').not.toHaveProperty('inputDigest');
    expect(pending, 'the sealed input never leaves the server').not.toHaveProperty('sealedInput');

    const ok = await c('POST', approval(sid, 'email.send'), { decision: 'approved', requestedAt: pending.requestedAt, grain: 'conversation' });
    expect(ok.status).toBe(200);
    expect(Object.keys(ok.body)).toEqual(['approval']);
    const approved = ok.body.approval as Body;
    expect(approved).toMatchObject({ toolName: 'email.send', status: 'approved' });
    expect(approved).not.toHaveProperty('inputDigest');
    expect(approved).not.toHaveProperty('sealedInput');

    const unversioned = await c('DELETE', approval(sid, 'email.send'));
    expect(unversioned.status).toBe(400);
    expect(unversioned.body).toMatchObject({ error: 'validation_error', message: 'resolvedAt (the approval version you reviewed) is required.' });
    const revoked = await c('DELETE', `${approval(sid, 'email.send')}?resolvedAt=${encodeURIComponent(String(approved.resolvedAt))}`);
    expect(revoked.status).toBe(204);
    expect((await c('GET', scope(sid))).body.approvals).toEqual([]);
  });

  it('deleting the conversation still deletes its approval rows (the cascade moved with the routes)', async () => {
    const T = 't-w4-fold-cascade';
    const c = client();
    await c('POST', '/host/openwop-app/test/login', { email: 'fold-cascade@test.dev', tenantId: T });
    const sid = (await c('POST', '/host/openwop-app/chat/sessions', { title: 'Cascade' })).body.sessionId as string;
    await hostLedger.recordToolApprovalRequested(T, sid, 'email.send', { origin: 'baseline' });
    expect((await hostLedger.listToolApprovals(T, sid)).length, 'control: a row exists').toBe(1);
    const del = await c('DELETE', `/host/openwop-app/chat/sessions/${sid}`);
    expect(del.status).toBeLessThan(300);
    expect(await hostLedger.listToolApprovals(T, sid)).toEqual([]);
  });
});
