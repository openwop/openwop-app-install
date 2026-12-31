/**
 * ADR 0778 D2 / D6 / D8 — who may decide a gate, as WHOM, and whether the inbox
 * says so. Driven through the REAL auth middleware with a synthetic OIDC issuer
 * and unbound bearers (principal `oidc:<sub>`), the ADR 0774/0775 harness,
 * because both the role floor and the identity-spelling half are only
 * observable through it.
 *
 *  - D2 (`APWF-2`): a Viewer in a shared workspace decided every OPEN approval
 *    gate (the membership check was env-gated), and `/reviews` decide required
 *    only `runs:read`, so a read-only key answered gates there.
 *  - C3: the floor is for APPROVALS only; a Viewer still answers a clarification.
 *  - D6 (`APWF-6`): one person was two ledger keys across the two lanes (and an
 *    unbound OIDC caller was refused outright on the node route).
 *  - D8: each review says whether THIS caller can decide it.
 *  - D3: a cancelled run's gate leaves the inbox, and the node route and the
 *    token route both answer `409`.
 *
 * Tracker: TST-BDC-1 (docs/steward/TEST-ASSESSMENT.md).
 *
 * Red when (sabotage-witnessed, wave 60): `requireInterruptDecider` admits a
 * caller without the floor, or applies it to a clarification; `/reviews` drops
 * its `requireProtocolScope('approvals:respond')` (the read-only key's refusal
 * is then the floor's `forbidden_scope`, not the scope gate's `forbidden`) or
 * both of its guards; the interrupt listing hands an approval token to a
 * caller below the floor; `canDecide` stops reading the floor; `/reviews`
 * votes as a different identity than the node route; the answer form leaks a
 * field outside its allowlist, keeps a resolved review's form, or gives an
 * unanswerable kind a form; the token route answers a cancelled run's gate
 * with the generic resolved 409.
 *
 * Double guards (recorded, wave 60):
 *  - the read-only key on `/reviews` is refused by `requireProtocolScope`
 *    (code `forbidden`) and, behind it, by `requireInterruptDecider` (code
 *    `forbidden_scope`); the case asserts the OUTER code, and a probe that
 *    removes both is witnessed too.
 *  - the floor's refusal code is spelled per surface: `forbidden_scope` on the
 *    host-extension `/reviews` route, `openwop-app.forbidden_scope` on the
 *    protocol node route (non-wire codes are host-prefixed there).
 *  - a cancelled run's gate leaves the inbox because `runCancel.ts` CLOSES it
 *    (outer; witnessed in `adr0778-decide-integrity`, "cancel resolves the run")
 *    and `reviewProjection` also drops gates on terminal runs. Over HTTP a
 *    cancel always closes the gate, so the projection filter alone cannot be
 *    reached here.
 *
 * ADR 0068 correction (2026-12-23), red when: a kind's row in `DECIDE_SCOPE` becomes
 * `'owner'`; the item's client is not read; a decide route drops
 * `requireApprovalRespond`; `requireInterruptDecider` or the token projection skips a
 * refinement; the entry ask refuses a clarification with enforcement on.
 *
 * @see docs/adr/0778-interrupts-inbox-decide-integrity.md
 * @see docs/adr/0068-unified-review-projection.md
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createSign, generateKeyPairSync, createHash, type KeyObject } from 'node:crypto';
import express from 'express';
import { createApp } from '../src/index.js';
import { _resetOidcVerifier } from '../src/middleware/auth.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createCustomRole, createMember, createOrg, listMembers, updateMember } from '../src/host/accessControlService.js';
import {
  createApproval, createCampaignSpendApproval, createCommerceSpendApproval, createCompensationApproval,
  createCommerceListingApproval, createContactMergeApproval, createContentApproval, createStrategyCheckInApproval, getApproval, type PendingApproval,
} from '../src/host/approvalService.js';
import { claimApproval } from '../src/host/approvalDecision.js';
import { actor } from './helpers/deciderIdentity.js';
import { createHostAdapterSuite } from '../src/host/index.js';
import { recordOwnership } from '../src/host/workflowOwnership.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { createStrategy } from '../src/features/strategy/strategyService.js';
import type { Storage } from '../src/storage/storage.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { registerRunApprovalGrant } from '../src/host/runApprovalGrant.js';
import { classCoverage } from '../src/host/retentionClassConfirm.js';
import { stateKey } from '../src/host/backfill/backfillRunner.js';
import { EXPIRY_STAMP_CONVERSION_ID, runRetentionClassSweepOnce } from '../src/host/retentionClassSweep.js';
import { bareRunId } from './support/bareRunId.js';

// proofline-kit: asserts who may decide, over HTTP and through claimApproval; a host adapter suite here is only that call's input, and no registry fact is read.
function b64url(buf: Buffer | string): string {
  return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

let BASE: string;
const AUD = 'openwop-test-aud';
let server: http.Server;
let issuerServer: http.Server;
let issuer: string;
let privateKey: KeyObject;
let storage: Storage;

function mint(sub: string): string {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', kid: 'test-kid-1', typ: 'JWT' };
  const payload = { iss: issuer, aud: AUD, sub, iat: now, exp: now + 300 };
  const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = createSign('sha256').update(signingInput).sign(privateKey);
  return `${signingInput}.${b64url(sig)}`;
}

/** Reproduce middleware/auth.ts `tenantIdFromOidc`. */
function personalTenantOfSub(sub: string): string {
  return `user:${createHash('sha256').update(`${issuer}:${sub}`).digest('hex').slice(0, 32)}`;
}

beforeAll(async () => {
  const { publicKey, privateKey: priv } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  privateKey = priv;
  const pubJwk = publicKey.export({ format: 'jwk' });
  const jwks = { keys: [{ ...pubJwk, kid: 'test-kid-1', alg: 'RS256', use: 'sig' }] };
  const issuerApp = express();
  issuerApp.get('/.well-known/jwks.json', (_req, res) => res.json(jwks));
  issuerServer = await new Promise<http.Server>((r) => { const s = issuerApp.listen(0, '127.0.0.1', () => r(s)); });
  issuer = `http://127.0.0.1:${(issuerServer.address() as { port: number }).port}`;

  process.env.OPENWOP_OIDC_ISSUER = issuer;
  process.env.OPENWOP_OIDC_AUDIENCE = AUD;
  process.env.OPENWOP_OIDC_JWKS_URL = `${issuer}/.well-known/jwks.json`;
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  _resetOidcVerifier();

  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const def = getToggleDefault('users');
  if (def) await saveConfig({ ...def, status: 'on' }, 'test');
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  await new Promise<void>((res) => issuerServer.close(() => res()));
  _resetOidcVerifier();
  for (const k of ['OPENWOP_OIDC_ISSUER', 'OPENWOP_OIDC_AUDIENCE', 'OPENWOP_OIDC_JWKS_URL']) delete process.env[k];
});

interface Res<T = unknown> { status: number; body: T }
/** The error envelope (`{ error: <code>, message, details? }`). */
interface ErrBody { error?: string; message?: string; details?: Record<string, unknown> }
interface RunBody { status?: string }
interface InterruptRow { interruptId: string; nodeId: string; kind?: string; token?: string; data?: unknown; resumeSchema?: unknown }
interface InterruptList { interrupts?: InterruptRow[] }
/** A bearer-carrying client with a cookie jar (the SPA shape: bearer + __session).
 *  Each call site names the body shape it reads. */
type Client = {
  get: <T = ErrBody>(p: string) => Promise<Res<T>>;
  post: <T = ErrBody>(p: string, b?: unknown) => Promise<Res<T>>;
  patch: <T = ErrBody>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T = ErrBody>(p: string, b?: unknown) => Promise<Res<T>>;
  del: <T = ErrBody>(p: string) => Promise<Res<T>>;
};
function client(token: string): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as Headers & { getSetCookie?: () => string[] };
    const single = res.headers.get('set-cookie');
    const setCookies: string[] = typeof h.getSetCookie === 'function' ? h.getSetCookie() : single ? [single] : [];
    for (const sc of setCookies) {
      // ADR 0621 — honour a cookie CLEAR (`__session=; …Max-Age=0`) the way a
      // browser does: the jar drops the session instead of replaying it.
      if (/^__session=;/.test(sc)) { cookie = ''; continue; }
      const m = /(__session=[^;]+)/.exec(sc);
      if (m) cookie = m[1];
    }
    const out: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: out as T };
  };
  return {
    get: <T = ErrBody>(p: string) => call<T>('GET', p),
    post: <T = ErrBody>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T = ErrBody>(p: string, b?: unknown) => call<T>('PATCH', p, b),
    put: <T = ErrBody>(p: string, b?: unknown) => call<T>('PUT', p, b),
    del: <T = ErrBody>(p: string) => call<T>('DELETE', p),
  };
}


const H = '/host/openwop-app';
const WS = `${H}/workspaces`;

/** An unbound OIDC caller (principal `oidc:<sub>`) and its canonical user id. */
async function oidcCaller(sub: string): Promise<{ c: Client; canonical: string; personal: string }> {
  const c = client(mint(sub));
  expect((await c.get(`${H}/me/workspaces`)).status).toBe(200);
  const personal = personalTenantOfSub(sub);
  const owner = (await listMembers(personal, personal)).find((m) => m.roles.includes('owner'));
  expect(owner?.subject).toMatch(/^user:/);
  return { c, canonical: owner!.subject!, personal };
}

/** A shared workspace created by an unbound OIDC owner, with a viewer keyed `oidc:<sub>`. */
async function sharedWorkspace(tag: string): Promise<{ ws: string; owner: Client; viewer: Client }> {
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const owner = await oidcCaller(`ad-${tag}-owner-${stamp}`);
  const viewer = await oidcCaller(`ad-${tag}-viewer-${stamp}`);
  const ws = (await owner.c.post<{ workspaceId: string }>(WS, { name: `AD ${tag} ${stamp}` })).body.workspaceId;
  expect((await owner.c.post(`${WS}/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
  // MEASURED (ADR 0774): the owner of a workspace an unbound caller created is
  // keyed by the LEGACY spelling — the union is what admits them.
  expect((await listMembers(ws, ws)).find((m) => m.roles.includes('owner'))?.subject).toBe(`oidc:ad-${tag}-owner-${stamp}`);
  const add = await owner.c.post(`${H}/orgs/${encodeURIComponent(ws)}/members`, { displayName: 'viewer', subject: `oidc:ad-${tag}-viewer-${stamp}`, roles: ['viewer'] });
  expect(add.status, JSON.stringify(add.body)).toBe(201);
  expect((await viewer.c.post(`${WS}/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
  return { ws, owner: owner.c, viewer: viewer.c };
}


interface Review { reviewId: string; interruptId?: string; canDecide?: boolean; policy?: { approvals: number } }

async function pollWaiting(c: Client, runId: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 20));
    const s = (await c.get<RunBody | undefined>(`/runs/${runId}`)).body?.status ?? '';
    if (s?.startsWith('waiting') || ['completed', 'failed', 'cancelled'].includes(s)) return s;
  }
  return 'unknown';
}

let wfSeq = 0;
/** The owner stands up a one-gate run in the shared workspace. */
async function gateRun(owner: Client, gate: { typeId: string; config: Record<string, unknown> }, inputs: Record<string, unknown> = {}): Promise<{ runId: string; interruptId: string; token?: string; workflowId: string }> {
  const workflowId = `wf.adr0778.http.${Date.now()}.${++wfSeq}`;
  const made = await owner.post(`${H}/workflows`, { workflowId, nodes: [{ nodeId: 'gate', ...gate }], edges: [] });
  expect(made.status, JSON.stringify(made.body)).toBeLessThan(300);
  const started = await owner.post<{ runId: string }>('/runs', { workflowId, inputs });
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  const runId = started.body.runId;
  expect((await pollWaiting(owner, runId)).startsWith('waiting')).toBe(true);
  const ints = (await owner.get<InterruptList>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body.interrupts ?? [];
  const it_ = ints.find((i) => i.nodeId === 'gate')!;
  return { runId, workflowId, interruptId: it_.interruptId, ...(it_.token ? { token: it_.token } : {}) };
}

const APPROVAL = { typeId: 'core.approvalGate', config: { prompt: 'Ship it?' } };

describe('ADR 0778 D2 — deciding an open approval gate needs approvals:respond', () => {
  it('a Viewer is refused on BOTH session lanes, sees canDecide:false, and the gate stays open', async () => {
    const { owner, viewer } = await sharedWorkspace('viewer');
    const { runId, interruptId } = await gateRun(owner, APPROVAL);

    const node = await viewer.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'approve' } });
    expect(node.status, JSON.stringify(node.body)).toBe(403);
    expect(node.body).toMatchObject({ error: 'openwop-app.forbidden_scope', message: 'Missing required scope: approvals:respond' });
    const inbox = await viewer.post(`${H}/reviews/interrupt:${interruptId}/actions/approve`, {});
    expect(inbox.status, JSON.stringify(inbox.body)).toBe(403);
    expect(inbox.body).toMatchObject({ error: 'forbidden_scope', message: 'Missing required scope: approvals:respond' });

    // grade-code APCD-1 — nor can the Viewer be HANDED the token: the token
    // route checks nothing else, so the listing's token was a third lane round
    // the floor. The owner still gets it.
    const viewerRows = (await viewer.get<InterruptList>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body.interrupts ?? [];
    expect(viewerRows.find((r) => r.interruptId === interruptId)?.token, 'a Viewer was handed the decide token').toBeUndefined();
    const ownerRows = (await owner.get<InterruptList>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body.interrupts ?? [];
    expect(ownerRows.find((r) => r.interruptId === interruptId)?.token).toBeTruthy();

    const listed = (await viewer.get<{ items: Review[] }>(`${H}/reviews?status=pending`)).body.items.find((r) => r.interruptId === interruptId);
    expect(listed?.canDecide, 'the viewer was offered a decision the server refuses').toBe(false);
    expect((await owner.get<RunBody>(`/runs/${runId}`)).body.status).toBe('waiting-approval');

    // The owner (Editor and above) sees it as decidable and decides it.
    const mine = (await owner.get<{ items: Review[] }>(`${H}/reviews?status=pending`)).body.items.find((r) => r.interruptId === interruptId);
    expect(mine?.canDecide).toBe(true);
    const ok = await owner.post(`${H}/reviews/interrupt:${interruptId}/actions/approve`, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
  });

  it('C3 — the floor is approvals-only: a Viewer still answers a clarification', async () => {
    const { owner, viewer } = await sharedWorkspace('clarify');
    const { runId } = await gateRun(owner, { typeId: 'core.interrupt', config: { kind: 'clarification', data: { prompt: 'Which one?' } } });
    const r = await viewer.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { answer: 'the blue one' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // The answer LANDED: the run leaves its wait and completes.
    let status = '';
    for (let i = 0; i < 100 && !['completed', 'failed'].includes(status); i++) {
      await new Promise((res) => setTimeout(res, 20)); // run-settle poll: no hook to await over HTTP
      status = (await owner.get<RunBody | undefined>(`/runs/${runId}`)).body?.status ?? '';
    }
    expect(status).toBe('completed');
  });

  it('a key narrowed to runs:read cannot decide through /reviews (it could: the route checked runs:read)', async () => {
    const { ws, owner } = await sharedWorkspace('key');
    const { interruptId } = await gateRun(owner, APPROVAL);
    // ADR 0795 D6 — issued by a real member: a key whose issuer is nobody in a
    // shared workspace no longer authenticates, which would refuse this for the
    // wrong reason.
    const ownerSubject = (await listMembers(ws, ws)).find((m) => m.roles.includes('owner'))!.subject!;
    const { token } = await issueApiKey({ tenantId: ws, name: 'adr0778-read-only', createdBy: ownerSubject, scopes: ['runs:read'] });
    const readOnly = client(token);
    const r = await readOnly.post(`${H}/reviews/interrupt:${interruptId}/actions/approve`, {});
    expect(r.status, JSON.stringify(r.body)).toBe(403);
    // The OUTER guard: the route's own scope gate (`forbidden`), not the decide
    // floor behind it (`forbidden_scope`).
    expect(r.body).toMatchObject({ error: 'forbidden', message: 'Missing required scope: approvals:respond' });
    const pending = (await owner.get<{ items: Review[] }>(`${H}/reviews?status=pending`)).body.items.some((x) => x.interruptId === interruptId);
    expect(pending, 'the read-only key decided the gate').toBe(true);
  });
});

describe('ADR 0778 D10 correction — a typed review is answerable on the card', () => {
  // `/runs/:runId` is admin-tier in the SPA, so "Respond on the run" stranded
  // every member. The card answers through `/reviews/:id/actions/resolve`; this
  // proves the projection carries what the form needs and the lane takes it.
  type FormReview = Review & { kind: string; answerForm?: Record<string, unknown>; actions: Array<{ action: string; requiresValue?: boolean }> };

  /** Like `gateRun`, but a cancellation suspends the run as `paused`, not `waiting-*`. */
  async function typedRun(owner: Client, kind: string, data: Record<string, unknown>): Promise<string> {
    const workflowId = `wf.adr0778.form.${Date.now()}.${++wfSeq}`;
    expect((await owner.post(`${H}/workflows`, { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.interrupt', config: { kind, data } }], edges: [] })).status).toBeLessThan(300);
    const runId = (await owner.post<{ runId: string }>('/runs', { workflowId, inputs: {} })).body.runId;
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const ints = (await owner.get<InterruptList | undefined>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body?.interrupts;
      const hit = ints?.find((x) => x.nodeId === 'gate');
      if (hit) return hit.interruptId;
    }
    throw new Error(`no open ${kind} interrupt on ${runId}`);
  }

  it('a member answers a clarification through /reviews with the question the card shows', async () => {
    const { owner, viewer } = await sharedWorkspace('answer');
    const { runId, interruptId } = await gateRun(owner, { typeId: 'core.interrupt', config: { kind: 'clarification', data: { question: 'Which colour?' } } });

    const listed = (await viewer.get<{ items: FormReview[] }>(`${H}/reviews?status=pending`)).body.items.find((r) => r.interruptId === interruptId);
    expect(listed?.answerForm).toEqual({ question: 'Which colour?' });
    expect(listed?.actions).toEqual([expect.objectContaining({ action: 'resolve', requiresValue: true })]);
    expect(listed?.canDecide).toBe(true);

    const r = await viewer.post(`${H}/reviews/interrupt:${interruptId}/actions/resolve`, { value: { answer: 'the blue one' } });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    let status = '';
    for (let i = 0; i < 100 && !['completed', 'failed'].includes(status); i++) {
      await new Promise((res) => setTimeout(res, 20));
      status = (await owner.get<RunBody | undefined>(`/runs/${runId}`)).body?.status ?? '';
    }
    expect(status).toBe('completed');
    expect((await owner.get<FormReview>(`${H}/reviews/interrupt:${interruptId}`)).body.answerForm, 'a resolved review still offered a form').toBeUndefined();
  });

  it('the answer form is a closed allowlist: nothing else in data reaches the projection', async () => {
    const { owner } = await sharedWorkspace('allow');
    const { interruptId } = await gateRun(owner, {
      typeId: 'core.interrupt',
      config: { kind: 'clarification', data: {
        question: 'Q?', profile: 'openwop-connection', apiSecret: 'leak-me-1',
        connection: { ref: 'conn:crm', providerId: 'hubspot', label: 'HubSpot', token: 'leak-me-2' },
      } },
    });
    const review = (await owner.get<FormReview>(`${H}/reviews/interrupt:${interruptId}`)).body;
    expect(review.answerForm).toEqual({
      question: 'Q?', profile: 'openwop-connection',
      connection: { ref: 'conn:crm', providerId: 'hubspot', label: 'HubSpot' },
    });
    expect(JSON.stringify(review)).not.toMatch(/leak-me/);
  });

  it('refinement carries its draft, cancellation its reason, and a kind the card cannot answer carries no form', async () => {
    const { owner } = await sharedWorkspace('kinds');
    const refine = await typedRun(owner, 'refinement', { current: { title: 'Draft 1' }, extra: 'x' });
    expect((await owner.get<FormReview>(`${H}/reviews/interrupt:${refine}`)).body.answerForm).toEqual({ current: { title: 'Draft 1' } });
    const cancel = await typedRun(owner, 'cancellation', { reason: 'Budget cut', extra: 'x' });
    expect((await owner.get<FormReview>(`${H}/reviews/interrupt:${cancel}`)).body.answerForm).toEqual({ reason: 'Budget cut' });
    const ext = await typedRun(owner, 'external-event', { question: 'not a human ask' });
    expect((await owner.get<FormReview>(`${H}/reviews/interrupt:${ext}`)).body.answerForm).toBeUndefined();
  });
});

describe('#4543 — what an interrupt asks is for the people who may act on it, the run\'s owner and admins', () => {
  type Shown = Review & { kind: string; status: string; summary?: string };
  const ASK = { title: 'Quarterly offer', prompt: 'secret-ask', summary: 'secret-ask', artifactId: 'secret-ask-artifact', options: [{ label: 'secret-ask', content: 'secret-ask' }], risk: { level: 'high', reasons: ['secret-ask'] } };
  const gate = (more: Record<string, unknown> = {}) => ({ typeId: 'core.interrupt', config: { kind: 'approval', data: { ...ASK, actions: ['approve', 'reject'], ...more } } });
  /** Another member of the workspace, and the canonical id a gate names them by. */
  async function join(owner: Client, ws: string, role: string): Promise<{ c: Client; canonical: string }> {
    const sub = `ask-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const { c, canonical } = await oidcCaller(sub);
    const add = await owner.post(`${H}/orgs/${encodeURIComponent(ws)}/members`, { displayName: role, subject: `oidc:${sub}`, roles: [role] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect((await c.post(`${WS}/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
    return { c, canonical };
  }
  /** Everything `c` is shown of one interrupt: the run's list, the inbox, and the card alone. */
  async function seen(c: Client, runId: string, interruptId: string): Promise<{ row: InterruptRow; item: Shown; card: Shown; text: string }> {
    const row = ((await c.get<InterruptList>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body.interrupts ?? []).find((i) => i.interruptId === interruptId);
    const item = (await c.get<{ items: Shown[] }>(`${H}/reviews?status=pending`)).body.items.find((r) => r.interruptId === interruptId);
    const card = (await c.get<Shown>(`${H}/reviews/interrupt:${interruptId}`)).body;
    if (!row || !item) throw new Error('every member still sees that the step is waiting');
    return { row, item, card, text: JSON.stringify([row, item, card]) };
  }

  it('an open gate: the owner and an Editor read it; a Viewer sees the kind, the title and that it waits', async () => {
    const { ws, owner, viewer } = await sharedWorkspace('ask-open');
    const { c: editor } = await join(owner, ws, 'editor');
    const { runId, interruptId } = await gateRun(owner, gate());
    for (const c of [owner, editor]) {
      const full = await seen(c, runId, interruptId);
      expect(full.row.data).toMatchObject({ prompt: 'secret-ask' });
      expect(full.row.token).toBeTruthy();
      expect(JSON.stringify(full.item)).toContain('secret-ask');
      expect(JSON.stringify(full.card)).toContain('secret-ask');
    }
    const v = await seen(viewer, runId, interruptId);
    expect(v.text).not.toContain('secret-ask');
    expect(v.row).toMatchObject({ kind: 'approval', nodeId: 'gate', data: { title: 'Quarterly offer' } });
    for (const r of [v.item, v.card]) expect(r).toMatchObject({ kind: 'approval', status: 'pending', summary: 'Quarterly offer', canDecide: false });
  });

  it('a gate that names its approvers: an Editor it does not name is not shown it, nor handed its token', async () => {
    const { ws, owner } = await sharedWorkspace('ask-acl');
    const { c: named, canonical } = await join(owner, ws, 'editor');
    const { c: other } = await join(owner, ws, 'editor');
    const { runId, interruptId } = await gateRun(owner, gate({ approverRefs: [canonical] }));
    expect((await seen(named, runId, interruptId)).row.data).toMatchObject({ prompt: 'secret-ask' });
    const o = await seen(other, runId, interruptId);
    expect(o.text).not.toContain('secret-ask');
    expect(o.row.token, 'the token opens the same data').toBeUndefined();
  });

  it('the owner of the run reads what it asks even where they may not decide it', async () => {
    const { ws, owner } = await sharedWorkspace('ask-own');
    const { c: starter } = await join(owner, ws, 'editor');
    const { canonical } = await join(owner, ws, 'editor');
    const { runId, interruptId } = await gateRun(starter, gate({ approverRefs: [canonical] }));
    const mine = await seen(starter, runId, interruptId);
    expect(mine.item.canDecide).toBe(false);
    expect(mine.row.data).toMatchObject({ prompt: 'secret-ask' });
    expect(JSON.stringify(mine.card)).toContain('secret-ask');
  });

  it('a key that may only read runs is not shown a question it cannot answer', async () => {
    const { ws, owner, viewer } = await sharedWorkspace('ask-key');
    const { runId, interruptId } = await gateRun(owner, { typeId: 'core.interrupt', config: { kind: 'clarification', data: { question: 'secret-ask' } } });
    expect((await seen(viewer, runId, interruptId)).text, 'any member may answer a question').toContain('secret-ask');
    const createdBy = (await listMembers(ws, ws)).find((m) => m.roles.includes('viewer'))!.subject!;
    const { token } = await issueApiKey({ tenantId: ws, name: 'ask-read-only', createdBy, scopes: ['runs:read'] });
    expect((await seen(client(token), runId, interruptId)).text).not.toContain('secret-ask');
  });

  it('whoever may override a gate reads it, though they are not told they can approve it', async () => {
    const { ws, owner, viewer } = await sharedWorkspace('ask-override');
    const { canonical } = await join(owner, ws, 'editor');
    const { c: overrider } = await join(owner, ws, 'editor');
    // `runs:cancel` is an Editor's scope and not a Viewer's.
    const { runId, interruptId } = await gateRun(owner, gate({ approverRefs: [canonical], requiredApprovals: 2, overrideScopes: ['runs:cancel'] }));
    const o = await seen(overrider, runId, interruptId);
    expect(o.row.data).toMatchObject({ prompt: 'secret-ask' });
    expect(o.item.canDecide).toBe(false);
    expect((await seen(viewer, runId, interruptId)).text).not.toContain('secret-ask');
    // The route agrees: their member row is keyed by their `oidc:` id and they present
    // their `user:` id, and the override is still theirs (it was refused 403 before).
    const cast = await overrider.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'accept', override: true, reason: 'adr0778 override' } });
    expect(cast.status, JSON.stringify(cast.body)).toBeLessThan(300);
  });

  it('a run grant admits its holder to the gate it lets them decide', async () => {
    const { owner, viewer } = await sharedWorkspace('ask-grant');
    const { runId, interruptId, workflowId } = await gateRun(owner, gate());
    expect((await seen(viewer, runId, interruptId)).text).not.toContain('secret-ask');
    registerRunApprovalGrant([workflowId], 'adr0778-ask-grant', async () => true);
    const v = await seen(viewer, runId, interruptId);
    expect(v.row.data).toMatchObject({ prompt: 'secret-ask' });
    expect(v.item.canDecide).toBe(true);
    const decided = await viewer.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'approve' } });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
  });

  it('a workspace env key is told it can decide an open quorum gate, which it can by naming a voter', async () => {
    const before = process.env.OPENWOP_API_KEYS;
    process.env.OPENWOP_API_KEYS = 'adr0778-env-key-0123456789:adr0778-env';
    try {
      const key = client('adr0778-env-key-0123456789');
      const { runId, interruptId } = await gateRun(key, gate({ requiredApprovals: 2 }));
      const k = await seen(key, runId, interruptId);
      expect(k.item.canDecide).toBe(true);
      expect(k.card.canDecide).toBe(true);
    } finally {
      if (before === undefined) delete process.env.OPENWOP_API_KEYS; else process.env.OPENWOP_API_KEYS = before;
    }
  });

  it('the preview saved for a gate opens for the same people, before and after the decision', async () => {
    const { ws, owner, viewer } = await sharedWorkspace('ask-preview');
    const { c: editor } = await join(owner, ws, 'editor');
    // The preview is the gate's upstream output (ADR 0083): for a first node, the run's
    // inputs. The draft under review carries the secret, as a real one would.
    const { runId, interruptId } = await gateRun(owner, gate(), { draft: 'secret-ask' });
    const { artifactId, revisionId } = (await seen(owner, runId, interruptId)).row.data as { artifactId: string; revisionId: string };
    const base = `${H}/artifacts/${encodeURIComponent(artifactId)}`;
    const opens = async (c: Client): Promise<{ codes: number[]; listed: number; text: string }> => {
      const reads = [await c.get(base), await c.get(`${base}/revisions`), await c.get(`${base}/revisions/${encodeURIComponent(revisionId)}`)];
      const list = await c.get<{ artifacts: unknown[] }>(`${H}/artifacts?runId=${encodeURIComponent(bareRunId(runId))}`);
      return { codes: reads.map((r) => r.status), listed: list.body.artifacts.length, text: JSON.stringify([reads, list]) };
    };
    const check = async (): Promise<void> => {
      for (const c of [owner, editor]) {
        const full = await opens(c);
        expect(full).toMatchObject({ codes: [200, 200, 200], listed: 1 });
        expect(full.text).toContain('secret-ask');
      }
      const v = await opens(viewer);
      expect(v).toMatchObject({ codes: [404, 404, 404], listed: 0 });
      expect(v.text).not.toContain('secret-ask');
    };
    await check();
    expect((await owner.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'approve' } })).status).toBe(200);
    await check();
  });
});

describe('issue 5893 (ADR 1381) — where a run and its answers came from', () => {
  interface Entry { kind: string; target: string; nodeId?: string; subject?: string; name?: string; signIn: string; session?: string; ip: string; userAgent: string; at: string }
  const trailOf = (c: Client, runId: string): Promise<Res<{ enabled: boolean; entries: Entry[] }>> => c.get(`${H}/runs/${bareRunId(runId)}/actor-trail`);
  afterAll(() => { delete process.env.OPENWOP_ACTOR_TRAIL; });

  it('keeps nothing until the operator turns it on', async () => {
    const { owner } = await sharedWorkspace('trail-off');
    const { runId } = await gateRun(owner, APPROVAL);
    expect((await trailOf(owner, runId)).body).toEqual({ enabled: false, entries: [] });
  });

  it('shows an administrator who started the run and who answered it, and no one else', async () => {
    process.env.OPENWOP_ACTOR_TRAIL = 'true';
    const { ws, owner, viewer } = await sharedWorkspace('trail');
    const { runId, interruptId } = await gateRun(owner, APPROVAL);
    expect((await owner.post(`${H}/reviews/interrupt:${interruptId}/actions/approve`, {})).status).toBe(200);
    const linked = await gateRun(owner, APPROVAL);
    expect((await fetch(`${BASE}/interrupts/${linked.token}`, { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'MailApp/1' }, body: JSON.stringify({ resumeValue: { action: 'approve' } }) })).status).toBe(200);

    await vi.waitFor(async () => expect((await trailOf(owner, runId)).body.entries).toHaveLength(2));
    const { entries } = (await trailOf(owner, runId)).body;
    expect(entries.map((e) => [e.kind, e.nodeId])).toEqual([['run.start', undefined], ['interrupt.answer', 'gate']]);
    for (const e of entries) {
      expect(e.subject).toMatch(/^(user|oidc):/);
      expect(e.ip).toBe('127.0.0.1');
      expect(e.session, 'a hash, never the session').toMatch(/^[0-9a-f]{16}$/);
      expect(e, 'whose admins may read it stays inside').not.toHaveProperty('orgIds');
    }
    expect(entries[0]!.session).toBe(entries[1]!.session);
    const member = (await listMembers(ws, ws)).find((m) => m.subject === entries[0]!.subject);
    expect(entries[0]!.name, 'a name for the page, not an id').toBe(member!.displayName);

    // An emailed link proves possession, not who holds it, so nobody is named.
    await vi.waitFor(async () => expect((await trailOf(owner, linked.runId)).body.entries).toHaveLength(2));
    const byLink = (await trailOf(owner, linked.runId)).body.entries[1]!;
    expect(byLink).toMatchObject({ kind: 'interrupt.answer', signIn: 'link', userAgent: 'MailApp/1' });
    expect(byLink).not.toHaveProperty('subject');
    expect(byLink).not.toHaveProperty('session');

    expect((await trailOf(viewer, runId)).status, 'a viewer can read the run, not this').toBe(403);
    const stranger = await sharedWorkspace('trail-stranger');
    expect((await trailOf(stranger.owner, runId)).status).toBe(404);
    // The run itself and its events carry none of it.
    expect(JSON.stringify((await owner.get(`/runs/${runId}`)).body)).not.toContain(entries[0]!.session);

    const { eraseSubjectActorTrail, exportSubjectActorTrail } = await import('../src/host/actorTrail.js');
    const person = entries[0]!.subject!;
    expect((await exportSubjectActorTrail(ws, person)).actorTrail).toHaveLength(3);
    await eraseSubjectActorTrail(ws, person);
    expect((await trailOf(owner, runId)).body.entries).toEqual([]);
    expect((await trailOf(owner, linked.runId)).body.entries, 'the link row names no one').toHaveLength(1);
  });

  it('an administrator of one organization sees only what its own people did', async () => {
    const { actorTrailOfRun, noteActor } = await import('../src/host/actorTrail.js');
    process.env.OPENWOP_ACTOR_TRAIL = 'true';
    const tenantId = `ws:trail-orgs-${Date.now()}`;
    const [a, b] = [await createOrg({ tenantId, createdBy: 'user:a', name: 'A', ownerSubject: 'user:a' }), await createOrg({ tenantId, createdBy: 'user:b', name: 'B', ownerSubject: 'user:b' })];
    expect(a.orgId).not.toBe(b.orgId);
    const as = (subject: string): Parameters<typeof noteActor>[0] => ({ principal: { principalId: subject }, userId: subject, get: () => 'UA', header: () => undefined, headers: {}, socket: { remoteAddress: '127.0.0.1' } }) as unknown as Parameters<typeof noteActor>[0];
    const run = { runId: 'r-orgs', workflowId: 'wf-orgs', tenantId };
    noteActor(as('user:a'), { kind: 'workflow.copy', tenantId, target: { workflowId: 'wf-orgs' } });
    noteActor(as('user:b'), { kind: 'run.start', tenantId, target: { runId: 'r-orgs' } });
    await vi.waitFor(async () => expect(await actorTrailOfRun(run, { all: true })).toHaveLength(2));
    expect((await actorTrailOfRun(run, { subject: 'user:a' }))?.map((e) => e.kind)).toEqual(['workflow.copy']);
    expect((await actorTrailOfRun(run, { subject: 'user:b' }))?.map((e) => e.kind)).toEqual(['run.start']);
    expect(await actorTrailOfRun(run, { subject: 'user:nobody' })).toBeNull();
  });

  // Red when: the key's issuer is not kept on the entry (their address outlives their erasure).
  it('what someone did with their API key is theirs: it carries their name, and leaves with them', async () => {
    process.env.OPENWOP_ACTOR_TRAIL = 'true';
    const { ws, owner } = await sharedWorkspace('trail-key');
    const { runId, interruptId } = await gateRun(owner, APPROVAL);
    await vi.waitFor(async () => expect((await trailOf(owner, runId)).body.entries).toHaveLength(1));
    const person = (await trailOf(owner, runId)).body.entries[0]!.subject!;
    const { token } = await issueApiKey({ tenantId: ws, name: 'trail-key', createdBy: person, scopes: ['runs:read', 'approvals:respond'] });
    const answered = await client(token).post(`${H}/reviews/interrupt:${interruptId}/actions/approve`, {});
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    await vi.waitFor(async () => expect((await trailOf(owner, runId)).body.entries).toHaveLength(2));
    const [start, byKey] = (await trailOf(owner, runId)).body.entries;
    expect(byKey).toMatchObject({ kind: 'interrupt.answer', signIn: 'api-key', name: start!.name });
    expect(byKey!.subject).toMatch(/^apikey:/);
    expect(byKey).not.toHaveProperty('person');

    const { eraseSubjectActorTrail, exportSubjectActorTrail } = await import('../src/host/actorTrail.js');
    expect((await exportSubjectActorTrail(ws, person)).actorTrail).toHaveLength(2);
    await eraseSubjectActorTrail(ws, person);
    expect((await trailOf(owner, runId)).body.entries).toEqual([]);
  });

  it('a fork and a bulk redrive name who started them', async () => {
    process.env.OPENWOP_ACTOR_TRAIL = 'true';
    const { owner } = await sharedWorkspace('trail-fork');
    const { runId } = await gateRun(owner, APPROVAL);
    const fork = await owner.post<{ runId: string }>(`/runs/${runId}:fork`, { fromSeq: 0, mode: 'replay' });
    expect(fork.status, JSON.stringify(fork.body)).toBe(201);
    await vi.waitFor(async () => expect((await trailOf(owner, fork.body.runId)).body.entries.map((e) => e.kind)).toEqual(['run.start']));
    // Only a run that ended badly can be redriven.
    await storage.updateRun(bareRunId(runId), { status: 'failed' });
    const redrive = await owner.post<{ results: Array<{ redriveRunId?: string }> }>(`${H}/runs/redrive`, { runIds: [bareRunId(runId)] });
    const again = redrive.body.results?.[0]?.redriveRunId;
    expect(again, JSON.stringify(redrive.body)).toBeTruthy();
    await vi.waitFor(async () => expect((await trailOf(owner, again!)).body.entries.map((e) => e.kind)).toEqual(['run.start']));
  });

  // Red when: the store is not in the hourly sweep (entries were hidden after 30 days, never deleted).
  it('the hourly sweep deletes an entry after 30 days, a link answer too, and not before', async () => {
    const { recordActor } = await import('../src/host/actorTrail.js');
    const tenantId = `ws:trail-age-${Date.now()}`;
    await recordActor({ tenantId, kind: 'run.start', target: 'run:r-age', subject: 'user:a', signIn: 'cookie', ip: '203.0.113.7', userAgent: 'UA' });
    await recordActor({ tenantId, kind: 'interrupt.answer', target: 'run:r-age', signIn: 'link', ip: '203.0.113.8', userAgent: 'UA' });
    await storage.setAppMeta(stateKey(EXPIRY_STAMP_CONVERSION_ID), JSON.stringify({ status: 'done' }));
    const left = async (days: number): Promise<number> => {
      const now = Date.now() + days * 86_400_000;
      const coverage = await classCoverage(storage, now); // the real one: nothing was confirmed by hand
      await runRetentionClassSweepOnce({ storage, now, env: { OPENWOP_RETENTION_CLASS_BATCH_DELAY_MS: '0' } as NodeJS.ProcessEnv, covered: (ns, w) => ns === 'host:actor-trail' && coverage(ns, w), ignoreLease: true });
      return (await storage.kvList(`hostext:host:actor-trail:${tenantId}:`)).length;
    };
    expect(await left(29)).toBe(2);
    expect(await left(31)).toBe(0);
  });
});

describe('ADR 0778 D2 × ADR 0755 D3 — a declared responder key', () => {
  it('in a tenant WITH members, a Viewer-issued key declaring approvals:respond gets no token and cannot decide', async () => {
    const { ws, owner } = await sharedWorkspace('viewerkey');
    const { runId, interruptId } = await gateRun(owner, APPROVAL);
    const viewerSubject = (await listMembers(ws, ws)).find((m) => m.roles.includes('viewer'))!.subject!;
    const { token } = await issueApiKey({ tenantId: ws, name: 'adr0778-viewer-key', createdBy: viewerSubject, scopes: ['runs:read', 'approvals:respond'] });
    const key = client(token);
    const rows = (await key.get<InterruptList>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body.interrupts ?? [];
    expect(rows.find((r) => r.interruptId === interruptId)?.token, 'a Viewer\'s key was handed the decide token').toBeUndefined();
    const decided = await key.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'approve' } });
    expect(decided.status, JSON.stringify(decided.body)).toBe(403);
    expect(decided.body).toMatchObject({ error: 'openwop-app.forbidden_scope', message: 'Missing required scope: approvals:respond' });
  });
});

describe('ADR 0778 D6 — one person is one voter on both lanes', () => {
  it('an unbound OIDC owner votes on the node route AND /reviews, and is counted once', async () => {
    const { owner } = await sharedWorkspace('quorum');
    const { interruptId, runId } = await gateRun(owner, { typeId: 'core.approvalGate', config: { prompt: 'Two of you', requiredApprovals: 2, approversList: [], actions: ['accept', 'reject'] } });
    const first = await owner.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'accept' } });
    expect(first.status, `the node route refused a signed-in owner: ${JSON.stringify(first.body)}`).toBe(200);
    const second = await owner.post(`${H}/reviews/interrupt:${interruptId}/actions/accept`, {});
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    const review = (await owner.get<Review>(`${H}/reviews/interrupt:${interruptId}`)).body;
    expect(review.policy?.approvals, 'one person counted as two approvers').toBe(1);
    expect((await owner.get<RunBody>(`/runs/${runId}`)).body.status).toBe('waiting-approval');
  });
});

describe('ADR 0778 D3 — a cancelled run\'s gate is gone from every surface', () => {
  it('leaves the inbox; the node route and the token route both answer 409', async () => {
    const { owner } = await sharedWorkspace('cancel');
    const { runId, interruptId, token } = await gateRun(owner, APPROVAL);
    expect(token, 'the owner holds approvals:respond, so the listing carries the token').toBeTruthy();
    expect((await owner.post(`/runs/${runId}/cancel`, {})).status).toBeLessThan(300);

    const listed = (await owner.get<{ items: Review[] }>(`${H}/reviews?status=pending`)).body.items.some((r) => r.interruptId === interruptId);
    expect(listed, 'a cancelled run\'s gate is still in the inbox').toBe(false);
    // Still readable by id (a decided gate is not "not found", APCD-10), and not decidable.
    expect((await owner.post(`${H}/reviews/interrupt:${interruptId}/actions/approve`, {})).status).toBe(409);
    // v2 `interrupt.md` §Errors: a cancelled run's gate is `409 interrupt_already_resolved` on
    // BOTH surfaces (major 1's node route answered 410).
    const node = await owner.post(`/runs/${runId}/interrupts/gate`, { resumeValue: { action: 'approve' } });
    expect(node.status).toBe(409);
    expect(node.body.error).toBe('interrupt_already_resolved');
    expect((await owner.get(`/interrupts/${encodeURIComponent(token!)}`)).status).toBe(409);
  });
});

/** Run `body` with RFC 0049 enforcement on or off; read per request, so no reboot. */
async function withEnforcement(on: boolean, body: () => Promise<void>): Promise<void> {
  const prev = process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
  if (on) process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = 'true'; else delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
  try { await body(); } finally {
    if (prev === undefined) delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT; else process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = prev;
  }
}
const POSTURES = [false, true] as const;

/** Another person in `ws`: a workspace role, and optionally a role in one client. */
async function joined(ws: string, tag: string, role: string, client_?: { orgId: string; role: string }): Promise<{ c: Client; subject: string; canonical: string; personal: string }> {
  const sub = `ad-${tag}-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const { c, canonical, personal } = await oidcCaller(sub);
  const subject = `oidc:${sub}`;
  await createMember({ tenantId: ws, orgId: ws, subject, displayName: tag, roles: [role] });
  if (client_) await createMember({ tenantId: ws, orgId: client_.orgId, subject, displayName: tag, roles: [client_.role] });
  expect((await c.post(`${WS}/${encodeURIComponent(ws)}/switch`)).status).toBe(200);
  return { c, subject, canonical, personal };
}

const ROUTES = {
  approvals: (id: string, outcome: 'approve' | 'reject') => `${H}/approvals/${encodeURIComponent(id)}/${outcome === 'approve' ? 'claim' : 'reject'}`,
  reviews: (id: string, outcome: 'approve' | 'reject') => `${H}/reviews/approval:${id}/actions/${outcome}`,
} as const;
const LANES = [['approvals', 'approve'], ['approvals', 'reject'], ['reviews', 'approve'], ['reviews', 'reject']] as const;

let rowSeq = 0;
const spendKey = (): string => `ad-row-${++rowSeq}`;
/** One pending row per kind. `runId` is a real run of the workspace. */
const ROWS: Array<{ kind: string; scope: string; make: (ws: string, runId: string) => Promise<PendingApproval> }> = [
  { kind: 'run-proposal', scope: 'approvals:respond', make: (ws) => createApproval({ tenantId: ws, rosterId: 'roster:gone', persona: 'Scout', workflowId: 'wf.unowned', proposal: 'Run it' }) },
  { kind: 'campaign-spend', scope: 'approvals:respond', make: (ws) => createCampaignSpendApproval({ tenantId: ws, spendKind: 'budget', platform: 'google', adAccountId: 'a', dailyBudgetMinor: 1, spendIdemKey: spendKey(), proposal: 'Set the budget' }) },
  { kind: 'commerce-spend', scope: 'approvals:respond', make: (ws) => createCommerceSpendApproval({ tenantId: ws, orgId: ws, spendKind: 'order', amountMinor: 100, amountCurrency: 'USD', spendIdemKey: spendKey(), proposal: 'Buy it' }) },
  { kind: 'compensation-action', scope: 'approvals:respond', make: (ws, runId) => createCompensationApproval({ tenantId: ws, runId, workflowId: 'wf.pay', compensationId: spendKey(), compensationNodeTypeId: 'test.undo', requestedBy: 'user:someone-else', proposal: 'Undo it' }) },
  { kind: 'contact-merge', scope: 'workspace:write', make: async (ws) => {
    const survivor = await createContact({ tenantId: ws, name: 'Survivor' });
    const source = await createContact({ tenantId: ws, name: 'Source' });
    return createContactMergeApproval({ tenantId: ws, survivorContactId: survivor.contactId, sourceContactId: source.contactId, proposal: 'Merge' });
  } },
];

describe('ADR 0068 correction — a decision needs its kind\'s role on both routes', () => {
  let ws: string; let owner: Client; let viewer: Client; let editor: Client; let runId: string;
  beforeAll(async () => {
    ({ ws, owner, viewer } = await sharedWorkspace('role'));
    editor = (await joined(ws, 'role', 'editor')).c;
    runId = bareRunId((await gateRun(owner, APPROVAL)).runId);
  });

  for (const on of POSTURES) {
    for (const row of ROWS) {
      it(`${row.kind}: refused to a Viewer, decided by an Editor (enforcement ${on ? 'on' : 'off'})`, async () => {
        await withEnforcement(on, async () => {
          for (const [route, outcome] of LANES) {
            const label = `${route} ${outcome}`;
            const { approvalId } = await row.make(ws, runId);
            const refused = await viewer.post(ROUTES[route](approvalId, outcome), {});
            expect(refused.status, `${label}: ${JSON.stringify(refused.body)}`).toBe(403);
            // Off, the decision step answers with the kind's own scope; on, the entry ask is first.
            expect(refused.body, label).toMatchObject(on
              ? { error: 'forbidden', message: 'Missing required scope: approvals:respond' }
              : { error: 'forbidden_scope', message: `Missing required scope: ${row.scope}` });
            expect((await getApproval(approvalId))?.status, label).toBe('pending');

            const decided = await editor.post(ROUTES[route](approvalId, outcome), {});
            if (row.kind === 'run-proposal' && outcome === 'approve') {
              // Past the role check: the fixture's proposing agent does not exist.
              expect(decided.status, label).toBe(404);
              expect(decided.body.message, label).toBe('Proposing agent no longer exists.');
            } else {
              expect(decided.status, `${label}: ${JSON.stringify(decided.body)}`).toBe(200);
              expect((await getApproval(approvalId))?.status, label).toBe(outcome === 'approve' ? 'approved' : 'rejected');
            }
          }
        });
      });
    }

    it(`an item of one client is decided by that client's people and workspace admins (enforcement ${on ? 'on' : 'off'})`, async () => {
      const orgId = (await createOrg({ tenantId: ws, createdBy: 'seed', name: `Client ${on}` })).orgId;
      const clientEditor = (await joined(ws, 'client', 'viewer', { orgId, role: 'editor' })).c;
      await recordOwnership(ws, `wf.client.${on}`, { nodeCount: 1, clientOrgId: orgId });
      const forClient = [
        () => createCommerceSpendApproval({ tenantId: ws, orgId, spendKind: 'order', amountMinor: 100, amountCurrency: 'USD', spendIdemKey: spendKey(), proposal: 'Buy it' }),
        () => createApproval({ tenantId: ws, rosterId: 'roster:gone', persona: 'Scout', workflowId: `wf.client.${on}`, proposal: 'Run it' }),
      ];
      await withEnforcement(on, async () => {
        for (const make of forClient) {
          for (const route of ['approvals', 'reviews'] as const) {
            const first = await make();
            // An Editor of the workspace with no role in this client.
            const other = await editor.post(ROUTES[route](first.approvalId, 'reject'), {});
            expect(other.status, `${route} ${first.kind}`).toBe(403);
            expect(other.body.error).toBe('forbidden_scope');
            const mine = await clientEditor.post(ROUTES[route](first.approvalId, 'reject'), {});
            expect(mine.status, `${route} ${first.kind}: ${JSON.stringify(mine.body)}`).toBe(200);
            const second = await make();
            expect((await owner.post(ROUTES[route](second.approvalId, 'reject'), {})).status, `${route} ${second.kind}`).toBe(200);
          }
        }
        // The client role does not reach a workspace item.
        const { approvalId } = await ROWS[1]!.make(ws, runId);
        expect((await clientEditor.post(ROUTES.approvals(approvalId, 'reject'), {})).status).toBe(403);
      });
    });

    it(`a merge needs write on both contacts, and the scope in the key (enforcement ${on ? 'on' : 'off'})`, async () => {
      const orgId = (await createOrg({ tenantId: ws, createdBy: 'seed', name: `Merge client ${on}` })).orgId;
      const both = (await joined(ws, 'merge', 'editor', { orgId, role: 'editor' })).c;
      const issuer = (await listMembers(ws, ws)).find((m) => m.roles.includes('owner'))!.subject!;
      const narrow = client((await issueApiKey({ tenantId: ws, name: `ad-merge-${on}`, createdBy: issuer, scopes: ['runs:read', 'approvals:respond'] })).token);
      await withEnforcement(on, async () => {
        for (const route of ['approvals', 'reviews'] as const) {
          // Either contact may be the one in the client.
          for (const side of ['survivor', 'source'] as const) {
            const survivor = await createContact({ tenantId: ws, name: 'Survivor', ...(side === 'survivor' ? { orgId } : {}) });
            const source = await createContact({ tenantId: ws, name: 'Source', ...(side === 'source' ? { orgId } : {}) });
            const { approvalId } = await createContactMergeApproval({ tenantId: ws, survivorContactId: survivor.contactId, sourceContactId: source.contactId, proposal: 'Merge' });
            for (const outcome of ['approve', 'reject'] as const) {
              const refused = await editor.post(ROUTES[route](approvalId, outcome), {});
              expect(refused.status, `${route} ${side} ${outcome}`).toBe(403);
              expect(refused.body.error).toBe('forbidden_scope');
            }
            expect((await getApproval(approvalId))?.status).toBe('pending');
            expect((await both.post(ROUTES[route](approvalId, 'reject'), {})).status, `${route} ${side}`).toBe(200);
          }
        }
        // The issuer may write both contacts; the key did not declare that it may.
        const { approvalId } = await ROWS.find((x) => x.kind === 'contact-merge')!.make(ws, runId);
        const undeclared = await narrow.post(ROUTES.reviews(approvalId, 'reject'), {});
        expect(undeclared.status, JSON.stringify(undeclared.body)).toBe(403);
        expect(undeclared.body.message).toBe('Missing required scope: workspace:write');
      });
    });

    it(`the platform operator decides a marketplace listing whatever their role, and nobody else does (enforcement ${on ? 'on' : 'off'})`, async () => {
      const prev = process.env.OPENWOP_SUPERADMIN_TENANTS;
      const operator = await joined(ws, 'operator', 'viewer');
      const listing = () => createCommerceListingApproval({ sellerTenantId: ws, packName: 'vendor.acme.gone', lane: 'external-link', version: 'v1', proposal: 'List it' });
      try {
        await withEnforcement(on, async () => {
          // `/approvals`: the operator is known by their own personal workspace.
          process.env.OPENWOP_SUPERADMIN_TENANTS = operator.personal;
          const first = await listing();
          expect((await viewer.post(ROUTES.approvals(first.approvalId, 'reject'), {})).status).toBe(403);
          expect((await editor.post(ROUTES.approvals(first.approvalId, 'reject'), {})).status).toBe(403);
          expect((await getApproval(first.approvalId))?.status).toBe('pending');
          // Past the role: approving a listing that no longer exists is a 404.
          const gone = await operator.c.post(ROUTES.approvals(first.approvalId, 'approve'), {});
          expect(gone.status, JSON.stringify(gone.body)).toBe(404);
          // `/reviews` shows a listing only in a superadmin workspace.
          process.env.OPENWOP_SUPERADMIN_TENANTS = ws;
          const second = await listing();
          const shown = await operator.c.post(ROUTES.reviews(second.approvalId, 'approve'), {});
          expect(shown.status, JSON.stringify(shown.body)).toBe(404);
          expect(shown.body.message, 'refused by the listing handler, not by visibility').toBe('Approval not found.');
        });
      } finally {
        if (prev === undefined) delete process.env.OPENWOP_SUPERADMIN_TENANTS; else process.env.OPENWOP_SUPERADMIN_TENANTS = prev;
      }
    });

    it(`a role that carries only a kind's own right decides that kind and no other (enforcement ${on ? 'on' : 'off'})`, async () => {
      // `runs:read` is what every `/reviews` read and decision asks for; it decides nothing.
      const role = await createCustomRole({ orgId: ws, tenantId: ws, name: `Publisher ${on}`, scopes: ['workspace:read', 'runs:read', 'host:content:publish'] });
      const publisher = await joined(ws, 'publisher', role.roleId);
      // The page handler reads one spelling of the decider; seat both.
      await createMember({ tenantId: ws, orgId: ws, subject: publisher.canonical, displayName: 'publisher', roles: [role.roleId] });
      await withEnforcement(on, async () => {
        for (const route of ['approvals', 'reviews'] as const) {
          const { approvalId } = await createContentApproval({ tenantId: ws, orgId: ws, pageId: `gone-${spendKey()}`, pageTitle: 'Page', proposal: 'Publish it' });
          // `/reviews` hides a page review from people who cannot decide it.
          expect((await viewer.post(ROUTES[route](approvalId, 'approve'), {})).status, route).toBe(route === 'reviews' ? 404 : 403);
          expect((await getApproval(approvalId))?.status).toBe('pending');
          // Past every authority check: the handler closes a review whose page is gone.
          const r = await publisher.c.post(ROUTES[route](approvalId, 'approve'), {});
          expect(r.status, `${route}: ${JSON.stringify(r.body)}`).toBe(409);
          expect(r.body.details).toMatchObject({ reason: 'review_closed' });
          const spend = await ROWS.find((x) => x.kind === 'campaign-spend')!.make(ws, runId);
          expect((await publisher.c.post(ROUTES[route](spend.approvalId, 'reject'), {})).status, `${route} other kind`).toBe(403);
        }
      });
    });

    it(`a key decides with its issuer's role and the scopes it declares (enforcement ${on ? 'on' : 'off'})`, async () => {
      const members = await listMembers(ws, ws);
      const subjectOf = (role: string): string => members.find((m) => m.roles.includes(role))!.subject!;
      const key = async (role: string, scopes: string[]): Promise<Client> =>
        client((await issueApiKey({ tenantId: ws, name: `ad-${role}-${scopes.length}`, createdBy: subjectOf(role), scopes })).token);
      const full = ['runs:read', 'workspace:write', 'approvals:respond'];
      await withEnforcement(on, async () => {
        for (const route of ['approvals', 'reviews'] as const) {
          for (const row of ROWS) {
            const { approvalId } = await row.make(ws, runId);
            expect((await (await key('viewer', full)).post(ROUTES[route](approvalId, 'reject'), {})).status, `${route} ${row.kind} viewer key`).toBe(403);
            const undeclared = await (await key('owner', ['runs:read', 'workspace:write'])).post(ROUTES[route](approvalId, 'reject'), {});
            expect(undeclared.status, `${route} ${row.kind} undeclared`).toBe(403);
            expect(undeclared.body).toMatchObject({ error: 'forbidden', message: 'Missing required scope: approvals:respond' });
            expect((await (await key('owner', full)).post(ROUTES[route](approvalId, 'reject'), {})).status, `${route} ${row.kind} owner key`).toBe(200);
          }
        }
      });
    });

    it(`the people a row or a personal strategy names still decide it (enforcement ${on ? 'on' : 'off'})`, async () => {
      const named = await joined(ws, 'named', 'viewer');
      await withEnforcement(on, async () => {
        for (const route of ['approvals', 'reviews'] as const) {
          const { approvalId } = await createApproval({ tenantId: ws, rosterId: 'roster:gone', persona: 'Scout', workflowId: 'wf.unowned', proposal: 'Run it', policy: { requiredApprovals: 1, approverRefs: [named.subject, named.canonical] } });
          expect((await viewer.post(ROUTES[route](approvalId, 'reject'), {})).status, `${route} not named`).toBe(403);
          const r = await named.c.post(ROUTES[route](approvalId, 'reject'), {});
          expect(r.status, `${route} named: ${JSON.stringify(r.body)}`).toBe(200);
        }
        // The owner is stored in the spelling the decide route passes, so try both.
        const owned: number[] = [];
        for (const createdBy of [named.subject, named.canonical]) {
          const strategy = await createStrategy(ws, ws, createdBy, { title: 'Mine', scope: 'user' });
          const checkIn = await createStrategyCheckInApproval({ tenantId: ws, orgId: ws, strategyId: strategy.id, checkInId: 'ci-gone', krId: 'kr', proposal: 'Record it' });
          expect((await viewer.post(ROUTES.approvals(checkIn.approvalId, 'reject'), {})).status).toBe(403);
          owned.push((await named.c.post(ROUTES.approvals(checkIn.approvalId, 'reject'), {})).status);
        }
        // 404 is past every authority check: the fixture's check-in does not exist.
        expect(owned.sort()).toEqual([403, 404]);
      });
    });
  }

  it('a personal workspace with no member row, and the wildcard operator, keep deciding', async () => {
    const deps = { storage, hostSuite: createHostAdapterSuite({ storage }) };
    const personal = `user:no-member-${Date.now()}`;
    for (const exit of [{ decidedByPersonalOwner: true }, { decidedByWildcardOperator: true }]) {
      for (const row of ROWS.filter((x) => x.kind !== 'run-proposal')) {
        const { approvalId } = await row.make(personal, runId);
        await expect(claimApproval(deps, { tenantId: personal, decider: actor('user:solo') }, approvalId), row.kind).rejects.toMatchObject({ code: 'forbidden_scope' });
        expect((await claimApproval(deps, { tenantId: personal, decider: actor('user:solo'), ...exit }, approvalId)).status, row.kind).toBe('approved');
      }
    }
  });
});

describe('ADR 0778 D2 correction — answering a run\'s open question', () => {
  type RunControl = 'refinement' | 'cancellation';
  async function questionRun(c: Client, reader: Client, kind: RunControl | 'clarification'): Promise<{ runId: string; interruptId: string }> {
    const workflowId = `wf.adr0778.q.${Date.now()}.${++wfSeq}`;
    expect((await c.post(`${H}/workflows`, { workflowId, nodes: [{ nodeId: 'gate', typeId: 'core.interrupt', config: { kind, data: { question: 'Which?', current: 'v1', reason: 'Budget' } } }], edges: [] })).status).toBeLessThan(300);
    const runId = (await c.post<{ runId: string }>('/runs', { workflowId, inputs: {} })).body.runId;
    for (let i = 0; i < 100; i++) {
      await new Promise((res) => setTimeout(res, 20));
      const hit = (await reader.get<InterruptList | undefined>(`${H}/runs/${bareRunId(runId)}/interrupts`)).body?.interrupts?.find((x) => x.nodeId === 'gate');
      if (hit) return { runId, interruptId: hit.interruptId };
    }
    throw new Error(`no open ${kind} on ${runId}`);
  }
  const VALUE = { answer: 'the blue one' };
  const onNode = (c: Client, q: { runId: string }) => c.post(`/runs/${q.runId}/interrupts/gate`, { resumeValue: VALUE });
  const onReviews = (c: Client, q: { interruptId: string }) => c.post(`${H}/reviews/interrupt:${q.interruptId}/actions/resolve`, { value: VALUE });

  for (const on of POSTURES) {
    it(`a Viewer answers a clarification on both lanes (enforcement ${on ? 'on' : 'off'})`, async () => {
      const { owner, viewer } = await sharedWorkspace(`q-${on}`);
      await withEnforcement(on, async () => {
        for (const answer of [onNode, onReviews]) {
          const r = await answer(viewer, await questionRun(owner, owner, 'clarification'));
          expect(r.status, JSON.stringify(r.body)).toBe(200);
        }
      });
    });

    if (on) it('a clarification on a client run is answered through /reviews by a Viewer in that client only', async () => {
      const { ws, owner, viewer } = await sharedWorkspace('q-client');
      const orgId = (await createOrg({ tenantId: ws, createdBy: 'seed', name: 'Question client' })).orgId;
      const inside = (await joined(ws, 'q-client', 'viewer', { orgId, role: 'viewer' })).c;
      const q = await questionRun(owner, owner, 'clarification');
      const run = (await storage.getRun(bareRunId(q.runId)))!;
      await storage.updateRun(run.runId, { metadata: { ...run.metadata, 'openwop-app.campaignOps': { orgId } } });
      await withEnforcement(on, async () => {
        const refused = await onReviews(viewer, q);
        // ADR 1121 — a review of a run this person cannot open does not exist for them.
        expect(refused.status, JSON.stringify(refused.body)).toBe(404);
        expect((await storage.getInterrupt(q.interruptId))?.resolvedAt, 'still open').toBeUndefined();
        const answered = await onReviews(inside, q);
        expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      });
    });

    if (on) it('an answer is checked against the run as it is when the answer is taken', async () => {
      const { ws, owner, viewer } = await sharedWorkspace('q-moved');
      const orgId = (await createOrg({ tenantId: ws, createdBy: 'seed', name: 'Moved client' })).orgId;
      const q = await questionRun(owner, owner, 'clarification');
      const run = (await storage.getRun(bareRunId(q.runId)))!;
      await withEnforcement(on, async () => {
        // The run gets its client after the review was read and before the answer is.
        const [getRun, getInterrupt] = [storage.getRun.bind(storage), storage.getInterrupt.bind(storage)];
        let reviewRead = false;
        const runSpy = vi.spyOn(storage, 'getRun').mockImplementation(async (id) => { if (id === run.runId) reviewRead = true; return getRun(id); });
        const rowSpy = vi.spyOn(storage, 'getInterrupt').mockImplementation(async (id) => {
          if (reviewRead && id === q.interruptId) await storage.updateRun(run.runId, { metadata: { ...run.metadata, 'openwop-app.campaignOps': { orgId } } });
          return getInterrupt(id);
        });
        try {
          const refused = await onReviews(viewer, q);
          // Not the 404 of a review they cannot see: the review was read.
          expect(refused.status, JSON.stringify(refused.body)).toBe(403);
        } finally {
          runSpy.mockRestore();
          rowSpy.mockRestore();
        }
        expect((await storage.getInterrupt(q.interruptId))?.resolvedAt, 'still open').toBeUndefined();
      });
    });

    if (on) it.each(['refinement', 'cancellation'] as const)('a %s on a client\'s run takes its scope in that client, not only in the workspace', async (kind) => {
      const { ws, owner } = await sharedWorkspace('rc-client');
      const orgId = (await createOrg({ tenantId: ws, createdBy: 'seed', name: 'Steered client' })).orgId;
      const reads = (await joined(ws, 'rc-reads', 'editor', { orgId, role: 'viewer' })).c;
      const edits = (await joined(ws, 'rc-edits', 'viewer', { orgId, role: 'editor' })).c;
      const q = await questionRun(owner, owner, kind);
      const run = (await storage.getRun(bareRunId(q.runId)))!;
      await storage.updateRun(run.runId, { metadata: { ...run.metadata, 'openwop-app.campaignOps': { orgId } } });
      await withEnforcement(on, async () => {
        const canDecide = async (c: Client) => (await c.get<Review>(`${H}/reviews/interrupt:${q.interruptId}`)).body.canDecide;
        expect([await canDecide(reads), await canDecide(edits)]).toEqual([false, true]);
        const refused = await onReviews(reads, q);
        expect(refused.status, JSON.stringify(refused.body)).toBe(403);
        expect((await storage.getInterrupt(q.interruptId))?.resolvedAt, 'still open').toBeUndefined();
        expect((await reads.post(`/runs/${q.runId}/cancel`, {})).status).toBe(404);
        const answered = await onReviews(edits, q);
        expect(answered.status, JSON.stringify(answered.body)).toBe(200);
      });
    });

    if (on) it('answering a cancellation takes runs:cancel, and a refinement runs:create', async () => {
      const { ws, owner } = await sharedWorkspace('rc-scope');
      const only = async (scope: 'runs:cancel' | 'runs:create'): Promise<Client> => {
        const role = await createCustomRole({ orgId: ws, tenantId: ws, name: `Only ${scope}`, scopes: ['workspace:read', 'runs:read', scope] });
        return (await joined(ws, scope.replace(':', '-'), role.roleId)).c;
      };
      const [stops, starts] = [await only('runs:cancel'), await only('runs:create')];
      await withEnforcement(on, async () => {
        for (const [who, kind, may] of [[stops, 'cancellation', true], [starts, 'cancellation', false], [stops, 'refinement', false], [starts, 'refinement', true]] as const) {
          for (const answer of [onNode, onReviews]) {
            const q = await questionRun(owner, owner, kind);
            expect((await who.get<Review>(`${H}/reviews/interrupt:${q.interruptId}`)).body.canDecide, kind).toBe(may);
            const r = await answer(who, q);
            expect(r.status, `${kind}: ${JSON.stringify(r.body)}`).toBe(may ? 200 : 403);
          }
        }
        const direct = await questionRun(owner, owner, 'cancellation');
        expect((await starts.post(`/runs/${direct.runId}/cancel`, {})).status).toBe(403);
        expect((await stops.post(`/runs/${direct.runId}/cancel`, {})).status).toBe(200);
      });
    });

    it.each(['refinement', 'cancellation'] as const)(`a %s takes its scope or being the run's own actor (enforcement ${on ? 'on' : 'off'})`, async (kind) => {
      const { ws, owner, viewer } = await sharedWorkspace(`rc-${kind}-${on}`);
      const editor = (await joined(ws, 'rc', 'editor')).c;
      const starter = await joined(ws, 'rc-starter', 'editor');
      const own = [await questionRun(starter.c, owner, kind), await questionRun(starter.c, owner, kind)] as const;
      const row = (await listMembers(ws, ws)).find((m) => m.subject === starter.subject)!;
      await updateMember(row.memberId, { roles: ['viewer'] });
      await withEnforcement(on, async () => {
        for (const [i, answer] of [onNode, onReviews].entries()) {
          const q = await questionRun(owner, owner, kind);
          const refused = await answer(viewer, q);
          expect(refused.status, JSON.stringify(refused.body)).toBe(403);
          const seen = (await viewer.get<InterruptList>(`${H}/runs/${bareRunId(q.runId)}/interrupts`)).body.interrupts ?? [];
          expect(seen.find((x) => x.interruptId === q.interruptId), 'the Viewer reads the run').toBeTruthy();
          expect(seen.find((x) => x.interruptId === q.interruptId)?.token, 'the token is the answer').toBeUndefined();
          expect((await viewer.get<Review>(`${H}/reviews/interrupt:${q.interruptId}`)).body.canDecide).toBe(false);
          expect((await editor.get<Review>(`${H}/reviews/interrupt:${q.interruptId}`)).body.canDecide).toBe(true);
          expect((await answer(editor, q)).status).toBe(200);
          // A Viewer now, but the run is theirs.
          const mine = await answer(starter.c, own[i]!);
          expect(mine.status, JSON.stringify(mine.body)).toBe(200);
        }
      });
    });
  }
});
