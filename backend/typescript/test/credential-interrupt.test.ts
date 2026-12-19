/**
 * RFC 0199 §C — the `credential` interrupt, end to end over HTTP (ADR 0753 P4).
 *
 * One workflow, one node declaring `auth: { type: "oauth2", provider, scopes }`.
 * The provider's token endpoint is the guarded-egress chokepoint, faked here.
 *
 * Tracker TST-CQE-1 (w68). Every leg seeds its OWN state: it clears the run
 * owner's slack connections and starts its own run (`waitingRun`), or seeds the
 * connection it needs (`seedSlackConnection`). Until w68 the legs shared one run
 * and one connection and reddened under `--sequence.shuffle`.
 * Sabotage-witnessed: red when a declined outcome is not honoured, when the
 * auth-expired event or the `expired` reason is dropped, when connectUrl skips
 * the run-owner check, when an "authorized" resume skips the resolve-time
 * re-check, when the A2A projection ignores the credential kind, and when the
 * gate runs without the facet advertised.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { bareRunId } from './support/bareRunId.js';

// ADR 1214 D7 — `down` makes the provider's token endpoint answer 503.
const tokenEndpoint = vi.hoisted(() => ({ down: false }));
vi.mock('../src/host/webhookEgressGuard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/webhookEgressGuard.js')>();
  return {
    ...actual,
    guardedEgressFetch: vi.fn(async () => tokenEndpoint.down
      ? new Response('<html>unavailable</html>', { status: 503, headers: { 'content-type': 'text/html' } })
      : new Response(JSON.stringify({ ok: true, access_token: 'xoxp-test', refresh_token: 'rt', expires_in: 3600, scope: 'chat:write' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })),
  };
});

import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { locateRepoSchemasV2Dir } from '../src/host/_repoPath.js';
import { __setConnectionStatusForTests, getConnection, listConnections, revokeConnection, upsertOAuthConnection } from '../src/features/connections/connectionsService.js';
import { projectRunStatusToTaskState } from '../src/host/a2aTaskStore.js';
import { projectTaskRecordToA2aTask10 } from '../src/host/a2aCodec10.js';
import type { A2aTaskRecord } from '../src/host/a2aTaskStore.js';

let server: http.Server;
let BASE = '';
let storage: Storage;
const TOKEN = 'dev-token';
const H = { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` };
const WF = `cred-wf-${Date.now()}`;
const NODE = 'use-credential';
const PUBLIC_BASE = 'https://host.example';

type Ev = {
  type: string;
  payload?: { kind?: string; key?: string; data?: { connectUrl?: string; reason?: string } & Record<string, unknown>; resumeValue?: unknown; error?: unknown } & Record<string, unknown>;
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_ID = 'cid';
  process.env.OPENWOP_OAUTH_SLACK_CLIENT_SECRET = 'csecret';
  process.env.OPENWOP_OAUTH_CALLBACK_BASE_URL = PUBLIC_BASE;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => {
    server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); });
  });
  const reg = await fetch(`${BASE}/host/openwop-app/workflows`, {
    method: 'POST',
    headers: H,
    body: JSON.stringify({
      workflowId: WF,
      nodes: [{ nodeId: NODE, typeId: 'core.noop', config: { auth: { type: 'oauth2', provider: 'slack', scopes: ['chat:write'] } } }],
      edges: [],
    }),
  });
  expect([200, 201], await reg.clone().text()).toContain(reg.status);
});

afterAll(async () => {
  delete process.env.OPENWOP_OAUTH_ADVERTISE;
  await new Promise<void>((res) => server.close(() => res()));
});

async function startRun(): Promise<string> {
  const r = await fetch(`${BASE}/runs`, { method: 'POST', headers: H, body: JSON.stringify({ workflowId: WF, inputs: {} }) });
  expect([200, 201, 202], await r.clone().text()).toContain(r.status);
  return ((await r.json()) as { runId: string }).runId;
}

async function settle(runId: string, want: (s: string) => boolean): Promise<string> {
  let status = '';
  for (let i = 0; i < 100; i++) {
    const r = await fetch(`${BASE}/runs/${runId}`, { headers: H });
    status = ((await r.json()) as { status: string }).status;
    if (want(status)) return status;
    await new Promise((res) => setTimeout(res, 50));
  }
  return status;
}

async function events(runId: string): Promise<Ev[]> {
  const r = await fetch(`${BASE}/runs/${runId}/events/poll?timeout=0`, { headers: H });
  return ((await r.json()) as { events?: Ev[] }).events ?? [];
}

async function resolve(runId: string, resumeValue: unknown): Promise<Response> {
  return fetch(`${BASE}/runs/${runId}/interrupts/${NODE}`, { method: 'POST', headers: H, body: JSON.stringify({ resumeValue }) });
}

function v2SuspendRequestValidator(): (x: unknown) => boolean {
  const dir = locateRepoSchemasV2Dir(__dirname);
  const ajv = new Ajv2020({ strict: false, allErrors: true });
  addFormats(ajv);
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.schema.json'))) {
    try { ajv.addSchema(JSON.parse(readFileSync(join(dir, f), 'utf8')) as object); } catch { /* duplicate ids are fine */ }
  }
  const v = ajv.getSchema('https://openwop.dev/spec/v2/suspend-request.schema.json');
  if (!v) throw new Error('suspend-request schema not found');
  return (x) => v(x) as boolean;
}

let subject = '';
/** The run owner every dev-token run is stamped with (read once from a real run). */
async function mySubject(): Promise<string> {
  if (subject) return subject;
  const run = await storage.getRun(bareRunId(await startRun()));
  const acting = run?.metadata?.['actingUserId'];
  subject = typeof acting === 'string' ? acting : '';
  expect(subject).not.toBe('');
  return subject;
}

/** Revoke every slack connection the run owner holds, so a run WAITS on the ask. */
async function clearSlack(): Promise<void> {
  const owner = await mySubject();
  for (const c of await listConnections('default', owner)) await revokeConnection('default', c.connectionId);
}

/** A fresh run, started with no credential, settled on its credential ask. */
async function waitingRun(): Promise<string> {
  await clearSlack();
  const runId = await startRun();
  expect(await settle(runId, (s) => s.startsWith('waiting') || s === 'completed' || s === 'failed')).toBe('waiting-input');
  return runId;
}

async function seedSlackConnection(expiresInMs = 3_600_000) {
  return upsertOAuthConnection({
    tenantId: 'default', provider: 'slack', userId: await mySubject(),
    tokens: { accessToken: 'at', refreshToken: 'rt', tokenType: 'bearer', scopes: ['chat:write'], expiresAt: new Date(Date.now() + expiresInMs).toISOString() },
  });
}

describe('RFC 0199 §C.1 — without the facet, nothing changes', () => {
  it('a node declaring oauth2 runs as before (no interrupt) when oauth is not advertised', async () => {
    delete process.env.OPENWOP_OAUTH_ADVERTISE;
    const runId = await startRun();
    expect(await settle(runId, (s) => s === 'completed' || s === 'failed' || s.startsWith('waiting'))).toBe('completed');
    expect((await events(runId)).some((e) => e.type === 'interrupt.requested')).toBe(false);
  });
});

describe('RFC 0199 §C — the credential interrupt (facet advertised)', () => {
  beforeEach(() => { process.env.OPENWOP_OAUTH_ADVERTISE = 'true'; });

  it('§C.2/§C.3 — no credential: the run waits on a closed, schema-valid credential ask', async () => {
    const runId = await waitingRun();
    const ask = (await events(runId)).find((e) => e.type === 'interrupt.requested');
    expect(ask?.payload?.kind).toBe('credential');
    // interrupt.md §Re-entry — the key derives from the run, the node and the
    // visit (loop row 3, P2 — interrupt.md §Events moved every kind onto `interruptRequestKey`; this was
    // the bare node id, which named no run).
    expect(ask?.payload?.key).toBe(`${runId.split('/').pop()}:${NODE}:${NODE}`);
    const data = ask?.payload?.data ?? {};
    expect(data).toMatchObject({ provider: 'slack', scopes: ['chat:write'], reason: 'missing' });
    // The canonical, version-agnostic vendor root (ADR 0652) — it outlives `/v1`.
    expect(String(data.connectUrl)).toBe(`${PUBLIC_BASE}/host/openwop-app/connections/connect/${encodeURIComponent(bareRunId(runId))}/${NODE}`);
    expect(v2SuspendRequestValidator()(ask?.payload)).toBe(true);
  });

  it('§C.4 — a caller\'s "authorized" is re-checked: 400 validation_error on resumeValue while nothing resolves', async () => {
    const runId = await waitingRun();
    const r = await resolve(runId, { outcome: 'authorized' });
    expect(r.status).toBe(400);
    const body = (await r.json()) as { error: string; details?: { field?: string } };
    expect(body.error).toBe('validation_error');
    expect(body.details?.field).toBe('resumeValue');
    expect(await settle(runId, () => true)).toBe('waiting-input');
  });

  it('§C.4/§C.6 — the resume is closed: a credential cannot ride it', async () => {
    const runId = await waitingRun();
    for (const resumeValue of [{ outcome: 'authorized', token: 'xoxb-secret' }, { outcome: 'maybe' }]) {
      const r = await resolve(runId, resumeValue);
      expect(r.status, JSON.stringify(resumeValue)).toBe(400);
      expect(((await r.json()) as { error: string }).error, JSON.stringify(resumeValue)).toBe('validation_error');
    }
    expect(await settle(runId, () => true)).toBe('waiting-input');
  });

  it('§C.3 — connectUrl is not pre-authenticated: anonymous gets no authorization URL', async () => {
    const runId = await waitingRun();
    const r = await fetch(`${BASE}/host/openwop-app/connections/connect/${bareRunId(runId)}/${NODE}`, { redirect: 'manual' });
    expect(r.status).toBe(401);
    expect(r.headers.get('location')).toBeNull();
  });

  it('§C.3 — connectUrl refuses a user other than the run\'s owner (no authorization URL)', async () => {
    const other = await waitingRun();
    const run = await storage.getRun(bareRunId(other));
    await storage.updateRun(bareRunId(other), { metadata: { ...(run?.metadata ?? {}), actingUserId: 'someone-else' } });
    const r = await fetch(`${BASE}/host/openwop-app/connections/connect/${bareRunId(other)}/${NODE}`, { headers: H, redirect: 'manual' });
    expect(r.status).toBe(403);
    expect(((await r.json()) as { error: string }).error).toBe('forbidden');
    expect(r.headers.get('location')).toBeNull();
  });

  it('a recorded DECLINE wins over a credential that appeared since (never silently overridden)', async () => {
    const runId = await waitingRun();
    await seedSlackConnection();
    expect((await resolve(runId, { outcome: 'declined' })).status).toBeLessThan(300);
    expect(await settle(runId, (s) => s === 'failed' || s === 'completed')).toBe('failed');
    const failed = (await events(runId)).find((e) => e.type === 'node.failed');
    const error = failed?.payload?.error;
    expect(error && typeof error === 'object' && 'code' in error ? error.code : undefined).toBe('connector_auth_declined');
  });

  it('§C.4 — the owner opens connectUrl, consents, and the HOST resolves the interrupt: the run completes', async () => {
    const run2 = await waitingRun();
    // Open the EXACT connectUrl the interrupt carries (its canonical `/host/…` path), on this test server.
    const ask = (await events(run2)).find((e) => e.type === 'interrupt.requested');
    const connectUrl = String(ask?.payload?.data?.connectUrl).replace(PUBLIC_BASE, BASE);
    const open = await fetch(connectUrl, { headers: H, redirect: 'manual' });
    expect(open.status).toBe(302);
    const authorizeUrl = new URL(open.headers.get('location') ?? '');
    expect(authorizeUrl.host).toBe('slack.com');
    const state = authorizeUrl.searchParams.get('state') ?? '';
    const cb = await fetch(`${BASE}/host/openwop-app/connections/slack/callback?state=${encodeURIComponent(state)}&code=abc`, { headers: H, redirect: 'manual' });
    expect(cb.status).toBe(302);
    expect(cb.headers.get('location')).toContain('connected=slack');
    expect(await settle(run2, (s) => s === 'completed' || s === 'failed')).toBe('completed');
    const resolved = (await events(run2)).find((e) => e.type === 'interrupt.resolved');
    expect(resolved?.payload?.resumeValue).toEqual({ outcome: 'authorized' });
  });

  it('§C.2(b) — a terminal refresh failure emits connector.auth_expired BEFORE the credential ask (reason: expired)', async () => {
    await clearSlack();
    const conn = await seedSlackConnection();
    await __setConnectionStatusForTests(conn.connectionId, 'needs-reconsent');
    const run3 = await startRun();
    expect(await settle(run3, (s) => s === 'waiting-input' || s === 'completed' || s === 'failed')).toBe('waiting-input');
    const evs = await events(run3);
    // The major-2 vocabulary spells it `connector.auth-expired` (the v1 read said `auth_expired`).
    const expired = evs.findIndex((e) => e.type === 'connector.auth-expired');
    const asked = evs.findIndex((e) => e.type === 'interrupt.requested');
    expect(expired).toBeGreaterThanOrEqual(0);
    expect(expired).toBeLessThan(asked);
    expect(evs[expired]?.payload).toMatchObject({ provider: 'slack', credentialRef: conn.connectionId });
    expect(evs[asked]?.payload?.data?.reason).toBe('expired');
  });

  it('ADR 1214 D7 — an unreachable provider fails the step as upstream_unavailable: no ask, no connect URL, no auth-expired', async () => {
    await clearSlack();
    const conn = await seedSlackConnection(-60_000);
    tokenEndpoint.down = true;
    try {
      const runId = await startRun();
      expect(await settle(runId, (s) => s === 'waiting-input' || s === 'completed' || s === 'failed')).toBe('failed');
      const evs = await events(runId);
      expect(evs.filter((e) => e.type === 'interrupt.requested'), 'a provider outage must not ask the user to authorize').toEqual([]);
      expect(evs.filter((e) => e.type === 'connector.auth-expired')).toEqual([]);
      const failed = evs.find((e) => e.type === 'node.failed');
      expect((failed?.payload?.error as { code?: string } | undefined)?.code).toBe('upstream_unavailable');
      // The v2 registry requires `details.service` on this code (spec/v2/errors.json).
      expect((failed?.payload?.error as { details?: unknown } | undefined)?.details).toEqual({ service: 'httpClient', provider: 'slack' });
      expect((await getConnection('default', conn.connectionId))?.status, 'the grant was not revoked').toBe('active');
    } finally {
      tokenEndpoint.down = false;
    }
  });

  it('ADR 1214 D7 — an "authorized" resolve while the provider is unreachable is refused (400, §C.4) without the reconnect instruction', async () => {
    const runId = await waitingRun();
    await seedSlackConnection(-60_000);
    tokenEndpoint.down = true;
    try {
      const r = await resolve(runId, { outcome: 'authorized' });
      expect(r.status).toBe(400);
      const body = await r.text();
      expect(body).toContain('validation_error');
      expect(body).toContain('could not be reached');
      expect(body).not.toContain('Complete the authorization');
    } finally {
      tokenEndpoint.down = false;
    }
  });
});

describe('RFC 0199 §D.1 — A2A projection', () => {
  const open = { kind: 'credential', data: { provider: 'slack', scopes: ['chat:write'], reason: 'missing', connectUrl: 'https://host.example/c/r/n' } };

  it('a waiting-input run on a credential interrupt is auth-required, naming the provider and connectUrl', () => {
    const p = projectRunStatusToTaskState('waiting-input', open);
    expect(p.state).toBe('auth-required');
    expect(p.interruptKind).toBe('credential');
    expect(p.statusMessage).toContain('slack');
    expect(p.statusMessage).toContain('https://host.example/c/r/n');
    expect(projectRunStatusToTaskState('waiting-input', { kind: 'clarification', data: {} }).state).toBe('input-required');
  });

  it('the 1.0 Task carries TASK_STATE_AUTH_REQUIRED, the status message and interrupt kind', () => {
    const rec: A2aTaskRecord = {
      taskId: 't1', runId: 't1', state: 'auth-required', interruptKind: 'credential',
      statusMessage: 'Authorize slack (chat:write): https://host.example/c/r/n', updatedAt: '2026-09-26T00:00:00Z',
    };
    const task = projectTaskRecordToA2aTask10(rec);
    const status = task.status as { state: string; message?: { parts: { text: string }[] } };
    expect(status.state).toBe('TASK_STATE_AUTH_REQUIRED');
    expect(status.message?.parts[0]?.text).toContain('https://host.example/c/r/n');
    expect(task.metadata).toEqual({ openwop: { interrupt: { kind: 'credential' } } });
  });
});
