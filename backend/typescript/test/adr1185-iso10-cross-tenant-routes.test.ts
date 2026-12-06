/**
 * ADR 1185 ISO-10 (part 1, P9) — the cross-tenant ROUTE suite.
 *
 * The plan's ISO-10: "for every route, call as tenant A with tenant B's ids and
 * expect not-found", checked against the route registry. On SQLite and memory
 * this suite IS the isolation evidence (the architect ruling, §2.1): there is no
 * database policy underneath, so the app layer is the only wall.
 *
 * Harness: the REAL app (`createApp`, memory storage) behind `app.listen`, two
 * tenants (`org:iso10-alpha`, `org:iso10-bravo`), each with a signed-in owner
 * through the test-login seam and its own cookie jar. Bravo's resources are
 * seeded through the real create routes, every one carrying the marker SECRET.
 * Then every covered by-id route is called as Alpha with Bravo's ids, and must:
 *   1. answer the route's documented refusal (404 almost everywhere; 401/403
 *      only where a spec names it — each such case says why);
 *   2. carry no Bravo data in the body (neither SECRET nor Bravo's tenant id);
 *   3. leave Bravo's resource as it was (mutations: an integrity re-read as Bravo).
 * A read case also runs as Bravo and must succeed, so a route that 404s for
 * everyone (a toggle off, a typo'd path) cannot pass as "isolated".
 *
 * Run ids on the PROTOCOL surface are tenant-bound (`identity.md` §5). Two
 * spellings are probed there: Bravo's own bound id (refused 403
 * `id_tenant_mismatch` by `v2IdentityMiddleware`, before any route runs), and
 * the REBOUND forgery `<alpha>/<bravo opaque>`, which passes the middleware and
 * reaches the route's own tenant check. The forgery is the case that matters.
 *
 * The ratchet: every registered route with an id parameter (Express string
 * routes with `/:`, regex routes with a capture group) is either covered here
 * or listed in `adr1185-iso10-uncovered-routes.json`. A new by-id route that is
 * neither fails; a covered route still on the list fails (shrink-only); a
 * listed route that no longer exists fails (no dead entries).
 *
 * Sabotage-witnessed (P9): the ratchet goes red on a fake by-id route and on a
 * removed allowlist entry; the DELETE /runs/:runId case goes red when that
 * handler's `run.tenantId !== tenantId` check is dropped.
 *
 * Review fixes (P9): routes are keyed on the full mount path (a mounted
 * router's prefix is read from its layer regexp); the allowlist has a
 * `MAX_UNCOVERED` ceiling, so growing it fails; and the mutations whose effect a
 * plain `/head` read cannot see (archive, unarchive, promote, client, rollback,
 * debug-run, branch, board, read, capability-scope) compare Bravo's reads of
 * the affected state before and after the probe.
 *
 * Their sabotage witnesses (2026-11-30, each run alone in the heavy slot):
 * MAX_UNCOVERED one below the list → the ceiling case red; Bravo's workflow
 * archived between the two snapshots (the old head-200 `intact` read still
 * passes) → all six workflow snapshot cases red; `mountPrefix` returning '' →
 * the full-path keying case red.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { createApp } from '../src/index.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import { getSetCookies } from './headerCookies.js';
import { bareRunId } from './support/bareRunId.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import { __readAttachmentForTests } from '../src/host/collabAttachments.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';

const SECRET = 'ZQISO10SECRET';
const T_A = 'org:iso10-alpha';
const T_B = 'org:iso10-bravo';
const B_SLUG = 'iso10-bravo';
const WF_B = 'wf-iso10-b-private';
const MSG_B = 'm-iso10-bravo-1';
const ALLOWLIST_FILE = join(__dirname, 'adr1185-iso10-uncovered-routes.json');

// ── HTTP clients (one cookie jar per tenant) ───────────────────────────────

interface Reply { status: number; text: string; json: Record<string, unknown> | undefined }
type Call = (method: string, path: string, body?: unknown) => Promise<Reply>;

let BASE = '';
let server: http.Server;
let registered: string[] = [];

function client(): Call {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const ck of getSetCookies(res.headers)) {
      const m = /(__session=[^;]+)/.exec(ck);
      if (m?.[1]) cookie = m[1];
    }
    const text = res.status === 204 ? '' : await res.text();
    let json: Record<string, unknown> | undefined;
    try { json = text ? (JSON.parse(text) as Record<string, unknown>) : undefined; } catch { json = undefined; }
    return { status: res.status, text, json };
  };
}

let alpha: Call;
let bravo: Call;

/** Bravo's seeded ids. */
const ids = {
  runWire: '', // bravo's uppercase run, as the protocol returned it (bound to bravo)
  run: '', // its bare storage id
  wfRun: '', // a run of bravo's own workflow (pins/from-run, revision)
  gateRunWire: '',
  gateRun: '',
  gateNode: '',
  gateInterruptId: '',
  session: '',
  campaign: '', // bravo's campaign (ADR 1154 D8 launch routes)
  grant: '', // a grant bravo gave an outside collaborator on a bravo project (ADR 1197)
  attachment: '', // a file that collaborator attached under it
  asset: '', // ADR 1211 P0 — bravo's uploaded asset token
};
/** Alpha's own run, for the `:diff` probe (alpha's run against bravo's). */
let alphaRunWire = '';
/** Alpha's own client org, so the workflow-client probe passes the org check and reaches the owner gate. */
let alphaOrgId = '';

// ── route registry ─────────────────────────────────────────────────────────

/**
 * The path a mounted router layer (`app.use('/prefix', router)`) adds in front
 * of its routes, read back from the layer's regexp (Express 4 /
 * path-to-regexp 0.1): `^\/host\/x(?:\/([^/]+?))\/?(?=\/|$)` with keys
 * `[orgId]` is `/host/x/:orgId`. The root mount (`fast_slash`) is ''. A shape
 * this cannot read is kept whole (`<regexp source>`), so it can never collide
 * with a real path.
 */
function mountPrefix(layer: { regexp?: unknown; keys?: unknown }): string {
  const re = layer.regexp;
  if (!(re instanceof RegExp) || Reflect.get(re, 'fast_slash') === true) return '';
  const keys = Array.isArray(layer.keys) ? layer.keys : [];
  let i = 0;
  const body = re.source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\(\?:\\\/\(\[\^\/\]\+\?\)\)/g, () => {
      const k: unknown = keys[i++];
      const name: unknown = k !== null && typeof k === 'object' ? Reflect.get(k, 'name') : undefined;
      return `/:${typeof name === 'string' || typeof name === 'number' ? String(name) : '?'}`;
    })
    .replace(/\\\//g, '/');
  return /^(?:\/[\w.:-]+)+$/.test(body) ? body : `<${re.source}>`;
}

/**
 * Every by-id route the REAL app registered, as `METHOD path` keys (Express 4
 * internals, read only), keyed on the FULL path: a route inside a mounted
 * router carries its mount prefix. A string route counts when its full path has
 * a `/:` parameter; a RegExp route when its source has a capturing group
 * (`([^/:]+)`), keyed by its source (prefixed `<mount>|` when mounted). One key
 * per method and per path of an array route.
 */
function byIdRoutes(app: express.Express): string[] {
  return byIdRoutesOf(Reflect.get(app, '_router'));
}
function byIdRoutesOf(router: unknown): string[] {
  type Layer = { route?: { path?: unknown; methods?: Record<string, boolean> }; handle?: { stack?: Layer[] }; regexp?: unknown; keys?: unknown };
  // `_router` is Express 4 internals and untyped: read it through `Reflect` and narrow.
  const isLayers = (v: unknown): v is Layer[] => Array.isArray(v);
  // An Express router is a FUNCTION with a `stack` property, not a plain object.
  const stack: unknown = (typeof router === 'function' || (typeof router === 'object' && router !== null)) ? Reflect.get(router, 'stack') : undefined;
  const out = new Set<string>();
  const walk = (layers: Layer[], prefix: string): void => {
    for (const l of layers) {
      if (l.route) {
        const methods = Object.keys(l.route.methods ?? {}).filter((m) => m !== '_all').map((m) => m.toUpperCase());
        const paths = Array.isArray(l.route.path) ? l.route.path : [l.route.path];
        for (const p of paths) {
          const full = typeof p === 'string' ? `${prefix}${p}` : null;
          const key = full !== null ? (full.includes('/:') ? full : null)
            : p instanceof RegExp ? (/\((?!\?)/.test(p.source) ? `${prefix ? `${prefix}|` : ''}${p.source}` : null)
              : null;
          if (key !== null) for (const m of methods) out.add(`${m} ${key}`);
        }
      }
      if (l.handle?.stack) walk(l.handle.stack, `${prefix}${mountPrefix(l)}`);
    }
  };
  walk(isLayers(stack) ? stack : [], '');
  return [...out].sort();
}

// ── seeding ────────────────────────────────────────────────────────────────

async function waitRun(c: Call, wireId: string, done: (s: string) => boolean): Promise<string> {
  return vi.waitFor(async () => {
    const s = String((await c('GET', `/runs/${encodeURIComponent(wireId)}`)).json?.status ?? '');
    if (!done(s)) throw new Error(`run ${wireId} at '${s}'`);
    return s;
  }, { timeout: 20_000, interval: 50 });
}
const terminal = (s: string): boolean => ['completed', 'failed', 'cancelled'].includes(s);

const saved = {
  dsn: process.env.OPENWOP_STORAGE_DSN,
  secret: process.env.OPENWOP_SESSION_SECRET,
  auth: process.env.OPENWOP_TEST_AUTH_ENABLED,
  cookies: process.env.OPENWOP_AUTH_DISABLE_COOKIES,
  seam: process.env.OPENWOP_TEST_SEAM_ENABLED,
  packsTest: process.env.OPENWOP_PACKS_TEST_NAMESPACE_ENABLED,
  scanOptional: process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL,
};
const restore = (k: string, v: string | undefined): void => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  // The route table must not depend on what an earlier file left in the env:
  // these two gates register extra (seam) routes.
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_TEST_SEAM_ENABLED;
  delete process.env.OPENWOP_PACKS_TEST_NAMESPACE_ENABLED;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  registered = byIdRoutes(app);
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });

  alpha = client();
  bravo = client();
  expect((await alpha('POST', '/host/openwop-app/test/login', { email: 'alpha@iso10.test', tenantId: T_A })).status).toBe(201);
  expect((await bravo('POST', '/host/openwop-app/test/login', { email: 'bravo@iso10.test', tenantId: T_B })).status).toBe(201);

  // Bravo's workflow (owned: the ownership row is what the owner gates read).
  const wf = await bravo('POST', '/host/openwop-app/workflows', {
    workflowId: WF_B,
    metadata: { name: `bravo ${SECRET}` },
    nodes: [{ nodeId: 'a', typeId: 'core.noop', config: { marker: SECRET } }],
    edges: [],
  });
  expect(wf.status, wf.text).toBe(201);
  const wfRun = await bravo('POST', '/runs', { workflowId: WF_B, inputs: {} });
  expect(wfRun.status, wfRun.text).toBe(201);
  ids.wfRun = bareRunId(String(wfRun.json?.runId));

  // Bravo's run, with the marker in its inputs and outputs.
  const run = await bravo('POST', '/runs', { workflowId: 'openwop-app.uppercase', inputs: { text: SECRET } });
  expect(run.status, run.text).toBe(201);
  ids.runWire = String(run.json?.runId);
  ids.run = bareRunId(ids.runWire);
  await waitRun(bravo, ids.runWire, terminal);
  await waitRun(bravo, String(wfRun.json?.runId), terminal);

  // Bravo's suspended approval gate (an open interrupt).
  const gate = await bravo('POST', '/runs', { workflowId: 'openwop-app.approval-gate', inputs: {} });
  expect(gate.status, gate.text).toBe(201);
  ids.gateRunWire = String(gate.json?.runId);
  ids.gateRun = bareRunId(ids.gateRunWire);
  await waitRun(bravo, ids.gateRunWire, (s) => s.startsWith('waiting') || terminal(s));
  const open = await bravo('GET', `/host/openwop-app/runs/${ids.gateRun}/interrupts`);
  const first = (open.json?.interrupts as Array<{ nodeId?: string; interruptId?: string; key?: string }> | undefined)?.[0];
  expect(first?.nodeId, open.text).toBeTruthy();
  ids.gateNode = String(first?.nodeId);
  ids.gateInterruptId = String(first?.interruptId ?? first?.key ?? '');

  // Bravo's conversation, with a message.
  const sess = await bravo('POST', '/host/openwop-app/chat/sessions', { title: `bravo ${SECRET}` });
  expect(sess.status, sess.text).toBe(201);
  ids.session = String(sess.json?.sessionId ?? sess.json?.id);
  const msg = await bravo('POST', `/host/openwop-app/chat/sessions/${ids.session}/messages`, { messageId: MSG_B, role: 'user', content: `hello ${SECRET}` });
  expect(msg.status, msg.text).toBeLessThan(300);

  // ADR 1211 P0 — bravo's chat attachment (a 1×1 PNG), so the asset serve route
  // has a token of bravo's to probe.
  const up = await bravo('POST', '/host/openwop-app/media/upload', { contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', contentType: 'image/png', name: `bravo-${SECRET}.png` });
  expect(up.status, up.text).toBe(201);
  ids.asset = String(up.json?.token);

  // Bravo's eval set (so the by-evalSetId reads have something to find).
  const es = await bravo('PUT', `/host/openwop-app/workflows/${WF_B}/eval-sets/es1`, { name: `set ${SECRET}`, cases: [{ caseId: 'c1', assertions: [{ kind: 'status', value: 'completed' }] }] });
  expect(es.status, es.text).toBe(201);

  // ADR 1197 P2 — an outside collaborator on a bravo project, with a file attached
  // to the project chat. The file's name carries the marker.
  for (const id of ['users', PROJECTS_CLIENT_PORTAL_TOGGLE]) {
    const t = getToggleDefault(id);
    if (t) await saveConfig({ ...t, status: 'on' }, 'test');
  }
  process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = 'true';
  const bOrg = await bravo('POST', '/host/openwop-app/orgs', { name: 'bravo client' });
  expect(bOrg.status, bOrg.text).toBe(201);
  const bOrgId = String(bOrg.json?.orgId ?? bOrg.json?.id);
  const bProject = await bravo('POST', '/host/openwop-app/projects', { orgId: bOrgId, name: `project ${SECRET}` });
  expect(bProject.status, bProject.text).toBeLessThan(300);
  const outsider = client();
  const who = await outsider('POST', '/host/openwop-app/test/login', { email: 'outsider@iso10.test' });
  expect(who.status, who.text).toBe(201);
  const outsiderEmail = (await getUser(String((who.json?.user as { userId?: string } | undefined)?.userId)))?.email ?? '';
  const inv = await bravo('POST', `/host/openwop-app/orgs/${enc(bOrgId)}/collaborators`, { kind: 'client-stakeholder', email: outsiderEmail, displayName: 'Outsider' });
  expect(inv.status, inv.text).toBeLessThan(300);
  const invite = inv.json as { collaborator: { collaboratorId: string }; invite: { token: string } };
  expect((await outsider('POST', '/host/openwop-app/collab/invites/accept', { token: invite.invite.token })).status).toBe(200);
  const grant = await bravo('POST', `/host/openwop-app/orgs/${enc(bOrgId)}/collaborators/${invite.collaborator.collaboratorId}/grants`,
    { resource: { kind: 'project', id: String(bProject.json?.id) }, actions: ['view'], expiresInDays: 30 });
  expect(grant.status, grant.text).toBe(201);
  ids.grant = String((grant.json?.grant as { grantId?: string } | undefined)?.grantId);
  const att = await outsider('POST', `/host/openwop-app/collab/grants/${ids.grant}/attachments`,
    { name: `plan-${SECRET}.pdf`, contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4\n% iso10\n%%EOF\n').toString('base64') });
  expect(att.status, att.text).toBe(201);
  ids.attachment = String((att.json?.attachment as { attachmentId?: string } | undefined)?.attachmentId);

  // Alpha's own run (the `:diff` probe pairs it with bravo's).
  const ar = await alpha('POST', '/runs', { workflowId: 'openwop-app.uppercase', inputs: { text: 'alpha' } });
  expect(ar.status, ar.text).toBe(201);
  alphaRunWire = String(ar.json?.runId);
  await waitRun(alpha, alphaRunWire, terminal);
  const org = await alpha('POST', '/host/openwop-app/orgs', { name: 'alpha client' });
  expect(org.status, org.text).toBe(201);
  alphaOrgId = String(org.json?.orgId ?? org.json?.id);

  // Bravo's campaign (ADR 1154 D8): the campaign toggles are default OFF, so turn
  // them on for this app; the owner control below proves the routes answer.
  for (const id of ['campaign-orchestration', 'campaign-brief', 'campaign-autopilot']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // Bravo's client org from the collaborator setup above.
  const camp = await bravo('POST', '/host/openwop-app/campaign-orchestration/campaigns', {
    orgId: bOrgId, name: `bravo ${SECRET}`, productName: SECRET,
  });
  expect(camp.status, camp.text).toBe(201);
  ids.campaign = String((camp.json?.campaign as { id?: string } | undefined)?.id);
}, 120_000);

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  restore('OPENWOP_STORAGE_DSN', saved.dsn);
  restore('OPENWOP_SESSION_SECRET', saved.secret);
  restore('OPENWOP_TEST_AUTH_ENABLED', saved.auth);
  restore('OPENWOP_AUTH_DISABLE_COOKIES', saved.cookies);
  restore('OPENWOP_TEST_SEAM_ENABLED', saved.seam);
  restore('OPENWOP_PACKS_TEST_NAMESPACE_ENABLED', saved.packsTest);
  restore('OPENWOP_UPLOAD_SCAN_OPTIONAL', saved.scanOptional);
});

// ── the cases ──────────────────────────────────────────────────────────────

/** Bravo's run under ALPHA's tenant segment: passes the wire guard, reaches the route. */
const rebound = (bare: string): string => encodeURIComponent(toWireRunId(bare, T_A));
const enc = encodeURIComponent;

interface Case {
  /** The registered route key(s) this case exercises (`METHOD path`). */
  routes: string[];
  /** A short label for the case name (the spelling probed). */
  note?: string;
  method: string;
  path: () => string;
  body?: () => unknown;
  /** The refusal(s) Alpha must get. 404 unless a spec names another code. */
  refuse: number[];
  /** A READ: Bravo's identical call must succeed (non-vacuity). */
  ownerOk?: boolean;
  /** A MUTATION: re-read as Bravo afterwards and assert nothing moved. */
  intact?: () => Promise<void>;
  /** A MUTATION whose effect `intact` cannot see on its own: Bravo's reads of
   *  the state it would change, taken before AND after the probe, must match. */
  snapshot?: () => Promise<string>;
  /** Env the route reads at request time, set for this case only (an opt-in endpoint). */
  env?: Record<string, string>;
}

const NF = [404];
const H = '/host/openwop-app';

async function runIntact(bare: string, status?: (s: string) => boolean): Promise<void> {
  const r = await bravo('GET', `/runs/${enc(toWireRunId(bare, T_B))}`);
  expect(r.status, r.text).toBe(200);
  if (status) expect(status(String(r.json?.status)), `bravo's run status moved to ${String(r.json?.status)}`).toBe(true);
}
async function gateIntact(): Promise<void> {
  await runIntact(ids.gateRun, (s) => s.startsWith('waiting'));
  const open = await bravo('GET', `${H}/runs/${ids.gateRun}/interrupts`);
  expect((open.json?.interrupts as unknown[] | undefined)?.length, open.text).toBe(1);
}
async function sessionIntact(): Promise<void> {
  const s = await bravo('GET', `${H}/chat/sessions/${ids.session}`);
  expect(s.status, s.text).toBe(200);
  expect(s.text).toContain(`bravo ${SECRET}`);
  const m = await bravo('GET', `${H}/chat/sessions/${ids.session}/messages`);
  expect(m.status, m.text).toBe(200);
  expect(m.text).toContain(`hello ${SECRET}`);
}
async function workflowIntact(): Promise<void> {
  const r = await bravo('GET', `${H}/workflows/${WF_B}/head`);
  expect(r.status, r.text).toBe(200);
}

/** Bravo's reads, each must be 200; their bodies joined, for a before/after compare. */
async function reads(paths: string[]): Promise<string> {
  const out: string[] = [];
  for (const p of paths) {
    const r = await bravo('GET', p);
    expect(r.status, `${p}: ${r.text.slice(0, 200)}`).toBe(200);
    out.push(`${p}\n${r.text}`);
  }
  return out.join('\n--\n');
}
/** What archive / unarchive / promote / client / rollback / debug-run would change:
 *  the head (revision, archived, promotion, client), the definition, the
 *  revision list, the owner list, and the workflow's runs (a debug run is a run). */
const workflowState = (): Promise<string> => reads([
  `${H}/workflows/${WF_B}/head`, `/workflows/${WF_B}`, `${H}/workflows/${WF_B}/revisions`,
  `${H}/workflows`, `/runs?workflowId=${WF_B}`,
]);
/** What branch / board / read / capability-scope would change: the session
 *  (title, board, read state), its messages and participants, the session list
 *  (a branch is a new session), and the capability scope. */
const sessionState = (): Promise<string> => reads([
  `${H}/chat/sessions/${ids.session}`, `${H}/chat/sessions/${ids.session}/messages`,
  `${H}/chat/sessions/${ids.session}/participants`, `${H}/chat/sessions`,
  `${H}/conversation-tools/sessions/${ids.session}/capability-scope`,
]);

/** The RUN family: the protocol run surface, its host twins, and the host run extensions. */
const RUN_CASES: Case[] = [
  // Protocol reads, rebound forgery → the route's own tenant check → 404.
  ...([
    ['GET /runs/:runId', ''],
    ['GET /runs/:runId/ancestry', '/ancestry'],
    ['GET /runs/:runId/annotations', '/annotations'],
    ['GET /runs/:runId/compensation', '/compensation'],
    ['GET /runs/:runId/effects', '/effects'],
    ['GET /runs/:runId/eval-summary', '/eval-summary'],
    ['GET /runs/:runId/events/poll', '/events/poll'],
    ['GET /runs/:runId/events/token', '/events/token'],
    ['GET /runs/:runId/debug-bundle', '/debug-bundle'],
  ] as const).map(([route, tail]): Case => ({
    routes: [route], note: 'rebound id', method: 'GET', path: () => `/runs/${rebound(ids.run)}${tail}`, refuse: NF,
    // eval-summary 404s a run that is not an eval run, so its owner control would
    // fail for a reason that is not isolation; the rebound probe still reaches
    // `loadReadableRun` first (the 404 is `run not found`, not `not an eval run`).
    ownerOk: tail !== '/eval-summary',
    // ancestry is opt-in (RFC 0040 §C): 404 for everyone when off, so turn it on.
    ...(tail === '/ancestry' ? { env: { OPENWOP_MULTI_AGENT_EXECUTION_MODEL_PHASE_3: 'true' } } : {}),
  })),
  // The live stream: refused before it streams (no owner control: it would not end).
  { routes: ['GET /runs/:runId/events'], note: 'rebound id', method: 'GET', path: () => `/runs/${rebound(ids.run)}/events`, refuse: NF },
  // Bravo's OWN bound id: refused by the wire guard (`identity.md` §5: 403
  // id_tenant_mismatch, never disclosing existence).
  { routes: ['GET /runs/:runId'], note: 'bravo-bound id', method: 'GET', path: () => `/runs/${enc(ids.runWire)}`, refuse: [403] },
  // Host twins of protocol reads: bare storage id, no wire guard in front.
  { routes: ['GET /host/openwop-app/runs/:runId/events/token'], method: 'GET', path: () => `${H}/runs/${ids.run}/events/token`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/runs/:runId/debug-bundle'], method: 'GET', path: () => `${H}/runs/${ids.run}/debug-bundle`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/runs/:runId/pin'], method: 'GET', path: () => `${H}/runs/${ids.run}/pin`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/runs/:runId/revision'], method: 'GET', path: () => `${H}/runs/${ids.wfRun}/revision`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/runs/:runId/interrupts'], method: 'GET', path: () => `${H}/runs/${ids.gateRun}/interrupts`, refuse: NF, ownerOk: true },
  // RFC 0054 §A `:diff` — `runs:read` on BOTH runs; the RFC names a forbidden code
  // for a run the caller cannot read (`forbidden`, 403). Alpha's own run against bravo's.
  {
    routes: ['GET ^\\/runs\\/([^/:]+):diff$'], method: 'GET',
    path: () => `/runs/${enc(alphaRunWire)}:diff?against=${enc(ids.run)}`, refuse: [403, 404],
  },
  // Mutations.
  {
    routes: ['POST /runs/:runId/annotations'], note: 'rebound id', method: 'POST', path: () => `/runs/${rebound(ids.run)}/annotations`,
    body: () => ({ signal: { kind: 'label', label: 'stolen' } }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `/runs/${enc(ids.runWire)}/annotations`);
      expect(r.status, r.text).toBe(200);
      expect(r.json?.annotations, r.text).toEqual([]);
    },
  },
  { routes: ['POST /runs/:runId/cancel'], note: 'rebound id', method: 'POST', path: () => `/runs/${rebound(ids.gateRun)}/cancel`, body: () => ({}), refuse: NF, intact: gateIntact },
  { routes: ['POST ^\\/runs\\/([^/:]+):pause$'], note: 'rebound id', method: 'POST', path: () => `/runs/${rebound(ids.gateRun)}:pause`, body: () => ({}), refuse: NF, intact: gateIntact },
  { routes: ['POST ^\\/runs\\/([^/:]+):resume$'], note: 'rebound id', method: 'POST', path: () => `/runs/${rebound(ids.gateRun)}:resume`, body: () => ({}), refuse: NF, intact: gateIntact },
  {
    routes: ['POST ^\\/runs\\/([^/:]+):fork$'], note: 'rebound id', method: 'POST', path: () => `/runs/${rebound(ids.run)}:fork`,
    body: () => ({ fromSeq: 0, mode: 'replay' }), refuse: NF, intact: () => runIntact(ids.run),
  },
  { routes: ['POST /host/openwop-app/runs/:runId/pin'], method: 'POST', path: () => `${H}/runs/${ids.run}/pin`, body: () => ({ pinned: true }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/runs/${ids.run}/pin`);
      expect(r.json?.pinned, r.text).toBe(false);
    } },
  { routes: ['DELETE /runs/:runId'], note: 'rebound id', method: 'DELETE', path: () => `/runs/${rebound(ids.run)}`, refuse: NF, intact: () => runIntact(ids.run) },
  { routes: ['DELETE /host/openwop-app/runs/:runId'], method: 'DELETE', path: () => `${H}/runs/${ids.run}`, refuse: NF, intact: () => runIntact(ids.run) },
];

/** The INTERRUPT family. */
const INTERRUPT_CASES: Case[] = [
  {
    routes: ['POST /runs/:runId/interrupts/:nodeId'], note: 'rebound id', method: 'POST',
    path: () => `/runs/${rebound(ids.gateRun)}/interrupts/${enc(ids.gateNode)}`, body: () => ({ resumeValue: { action: 'accept' } }),
    refuse: NF, intact: gateIntact,
  },
  // The token routes: the token IS the authority (RFC 0093; possession is the
  // grant, by design). What must hold across tenants is that nothing ELSE of
  // bravo's stands in for it: bravo's interrupt id, presented as a token, is a
  // credential this host cannot verify — `interrupt.md` §Tokens names
  // 401 `interrupt_token_invalid` (and an unknown legacy token 404).
  { routes: ['GET /interrupts/:token'], note: "bravo's interruptId as token", method: 'GET', path: () => `/interrupts/${enc(ids.gateInterruptId)}`, refuse: [401, 404] },
  {
    routes: ['POST /interrupts/:token'], note: "bravo's interruptId as token", method: 'POST', path: () => `/interrupts/${enc(ids.gateInterruptId)}`,
    body: () => ({ resumeValue: { action: 'accept' } }), refuse: [401, 404], intact: gateIntact,
  },
];

/** The WORKFLOW family (owner-gated: `getOwned(tenantOf(req), id)`). */
const WF = () => `${H}/workflows/${WF_B}`;
const WORKFLOW_CASES: Case[] = [
  { routes: ['GET /workflows/:workflowId'], method: 'GET', path: () => `/workflows/${WF_B}`, refuse: NF, ownerOk: true },
  ...([
    ['GET', '/estimate'], ['GET', '/head'], ['GET', '/revisions'], ['GET', '/budget'], ['GET', '/eval-sets'],
    ['GET', '/eval-sets/es1'], ['GET', '/eval-results'], ['GET', '/eval-sets/es1/online'], ['GET', '/pins'],
  ] as const).map(([method, tail]): Case => ({
    routes: [`${method} /host/openwop-app/workflows/:workflowId${tail.replace('/es1', '/:evalSetId')}`],
    method, path: () => `${WF()}${tail}`, refuse: NF, ownerOk: true,
  })),
  { routes: ['PUT /host/openwop-app/workflows/:workflowId/budget'], method: 'PUT', path: () => `${WF()}/budget`, body: () => ({ dailyUsd: 1 }), refuse: NF,
    intact: async () => { expect((await bravo('GET', `${WF()}/budget`)).json?.budget).toBeNull(); } },
  { routes: ['PUT /host/openwop-app/workflows/:workflowId/eval-sets/:evalSetId'], method: 'PUT', path: () => `${WF()}/eval-sets/es1`,
    body: () => ({ name: 'stolen', cases: [{ caseId: 'c1', assertions: [{ kind: 'status', value: 'completed' }] }] }), refuse: NF,
    intact: async () => { expect((await bravo('GET', `${WF()}/eval-sets/es1`)).text).toContain(SECRET); } },
  { routes: ['DELETE /host/openwop-app/workflows/:workflowId/eval-sets/:evalSetId'], method: 'DELETE', path: () => `${WF()}/eval-sets/es1`, refuse: NF,
    intact: async () => { expect((await bravo('GET', `${WF()}/eval-sets/es1`)).status).toBe(200); } },
  { routes: ['POST /host/openwop-app/workflows/:workflowId/eval-sets/:evalSetId/run'], method: 'POST', path: () => `${WF()}/eval-sets/es1/run`, body: () => ({}), refuse: NF,
    intact: async () => { expect((await bravo('GET', `${WF()}/eval-results`)).json?.items).toEqual([]); } },
  { routes: ['PUT /host/openwop-app/workflows/:workflowId/pins/:nodeId'], method: 'PUT', path: () => `${WF()}/pins/a`, body: () => ({ output: { x: 1 } }), refuse: NF,
    intact: async () => { expect((await bravo('GET', `${WF()}/pins`)).json?.items).toEqual([]); } },
  { routes: ['DELETE /host/openwop-app/workflows/:workflowId/pins/:nodeId'], method: 'DELETE', path: () => `${WF()}/pins/a`, refuse: NF, intact: workflowIntact },
  { routes: ['DELETE /host/openwop-app/workflows/:workflowId/pins'], method: 'DELETE', path: () => `${WF()}/pins`, refuse: NF, intact: workflowIntact },
  { routes: ['POST /host/openwop-app/workflows/:workflowId/pins/from-run'], method: 'POST', path: () => `${WF()}/pins/from-run`, body: () => ({ runId: ids.wfRun }), refuse: NF,
    intact: async () => { expect((await bravo('GET', `${WF()}/pins`)).json?.items).toEqual([]); } },
  { routes: ['POST /host/openwop-app/workflows/:workflowId/debug-run'], method: 'POST', path: () => `${WF()}/debug-run`, body: () => ({ fromNodeId: 'a' }), refuse: NF, intact: workflowIntact, snapshot: workflowState },
  ...(['archive', 'unarchive', 'promote'] as const).map((verb): Case => ({
    routes: [`POST /host/openwop-app/workflows/:workflowId/${verb}`], method: 'POST', path: () => `${WF()}/${verb}`, body: () => ({}), refuse: NF, intact: workflowIntact, snapshot: workflowState,
  })),
  // The client binding names ALPHA's own client org, so the org check passes and
  // the request reaches the owner gate (`stampOwnershipClientOnce` → `missing`).
  { routes: ['POST /host/openwop-app/workflows/:workflowId/client'], method: 'POST', path: () => `${WF()}/client`, body: () => ({ clientOrgId: alphaOrgId }), refuse: NF, intact: workflowIntact, snapshot: workflowState },
  { routes: ['POST /host/openwop-app/workflows/:workflowId/rollback'], method: 'POST', path: () => `${WF()}/rollback`, body: () => ({ revisionHash: 'x'.repeat(64) }), refuse: NF, intact: workflowIntact, snapshot: workflowState },
  { routes: ['DELETE /host/openwop-app/workflows/:workflowId'], method: 'DELETE', path: () => WF(), refuse: NF, intact: workflowIntact },
];

/** The CHAT family: conversations (chat sessions), messages, and the per-conversation extensions. */
const S = () => `${H}/chat/sessions/${ids.session}`;
const CHAT_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/chat/sessions/:sessionId'], method: 'GET', path: S, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/chat/sessions/:sessionId/messages'], method: 'GET', path: () => `${S()}/messages`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/chat/sessions/:sessionId/participants'], method: 'GET', path: () => `${S()}/participants`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/chat/sessions/:sessionId/feedback'], method: 'GET', path: () => `${S()}/feedback`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/chat/messages/:messageId/feedback'], method: 'GET', path: () => `${H}/chat/messages/${MSG_B}/feedback?conversationId=${ids.session}`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/chat-export/:sessionId'], method: 'GET', path: () => `${H}/chat-export/${ids.session}`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/conversation-tools/sessions/:sessionId/capability-scope'], method: 'GET', path: () => `${H}/conversation-tools/sessions/${ids.session}/capability-scope`, refuse: NF, ownerOk: true },
  { routes: ['PATCH /host/openwop-app/chat/sessions/:sessionId'], method: 'PATCH', path: S, body: () => ({ title: 'stolen' }), refuse: NF, intact: sessionIntact },
  { routes: ['POST /host/openwop-app/chat/sessions/:sessionId/messages'], method: 'POST', path: () => `${S()}/messages`, body: () => ({ messageId: 'm-iso10-alpha', role: 'user', content: 'injected' }), refuse: NF,
    intact: async () => { await sessionIntact(); expect((await bravo('GET', `${S()}/messages`)).text).not.toContain('injected'); } },
  { routes: ['PUT /host/openwop-app/chat/sessions/:sessionId/messages/:messageId'], method: 'PUT', path: () => `${S()}/messages/${MSG_B}`, body: () => ({ content: 'stolen' }), refuse: NF, intact: sessionIntact },
  { routes: ['DELETE /host/openwop-app/chat/sessions/:sessionId/messages/:messageId'], method: 'DELETE', path: () => `${S()}/messages/${MSG_B}`, refuse: NF, intact: sessionIntact },
  { routes: ['PUT /host/openwop-app/chat/sessions/:sessionId/messages/:messageId/reactions/:emoji'], method: 'PUT', path: () => `${S()}/messages/${MSG_B}/reactions/${enc('👍')}`, refuse: NF, intact: sessionIntact },
  { routes: ['DELETE /host/openwop-app/chat/sessions/:sessionId/messages/:messageId/reactions/:emoji'], method: 'DELETE', path: () => `${S()}/messages/${MSG_B}/reactions/${enc('👍')}`, refuse: NF, intact: sessionIntact },
  { routes: ['PUT /host/openwop-app/chat/sessions/:sessionId/participants'], method: 'PUT', path: () => `${S()}/participants`, body: () => ({ subjectRef: 'user:iso10-alpha' }), refuse: NF, intact: sessionIntact },
  { routes: ['DELETE /host/openwop-app/chat/sessions/:sessionId/participants/:subjectRef'], method: 'DELETE', path: () => `${S()}/participants/${enc('user:iso10-alpha')}`, refuse: NF, intact: sessionIntact },
  { routes: ['PUT /host/openwop-app/chat/sessions/:sessionId/conversation-run'], method: 'PUT', path: () => `${S()}/conversation-run`, body: () => ({ conversationRunId: ids.run }), refuse: NF, intact: sessionIntact },
  { routes: ['POST /host/openwop-app/chat/sessions/:sessionId/branch'], method: 'POST', path: () => `${S()}/branch`, body: () => ({}), refuse: NF, intact: sessionIntact , snapshot: sessionState },
  { routes: ['POST /host/openwop-app/chat/sessions/:sessionId/board'], method: 'POST', path: () => `${S()}/board`, body: () => ({ boardId: 'b1' }), refuse: NF, intact: sessionIntact , snapshot: sessionState },
  { routes: ['POST /host/openwop-app/chat/sessions/:sessionId/read'], method: 'POST', path: () => `${S()}/read`, body: () => ({}), refuse: NF, intact: sessionIntact , snapshot: sessionState },
  { routes: ['POST /host/openwop-app/chat/messages/:messageId/feedback'], method: 'POST', path: () => `${H}/chat/messages/${MSG_B}/feedback`, body: () => ({ conversationId: ids.session, rating: 'down' }), refuse: NF,
    intact: async () => { expect((await bravo('GET', `${S()}/feedback`)).json?.feedback).toEqual({}); } },
  { routes: ['PUT /host/openwop-app/conversation-tools/sessions/:sessionId/capability-scope'], method: 'PUT', path: () => `${H}/conversation-tools/sessions/${ids.session}/capability-scope`, body: () => ({ scope: { mode: 'all' } }), refuse: NF, intact: sessionIntact, snapshot: sessionState },
  { routes: ['POST /host/openwop-app/conversation-tools/sessions/:sessionId/approvals/:toolName'], method: 'POST', path: () => `${H}/conversation-tools/sessions/${ids.session}/approvals/${enc('openwop:schema.lookup')}`, body: () => ({ decision: 'approve' }), refuse: NF, intact: sessionIntact },
  { routes: ['DELETE /host/openwop-app/conversation-tools/sessions/:sessionId/approvals/:toolName'], method: 'DELETE', path: () => `${H}/conversation-tools/sessions/${ids.session}/approvals/${enc('openwop:schema.lookup')}`, refuse: NF, intact: sessionIntact },
  // Focus is an UPSERT in the caller's own tenant (an embed binding): bravo's
  // session id names nothing in alpha's tenant. Alpha focusing it on a canvas it
  // cannot read is 404; the DELETE is an idempotent 204 that touches nothing of bravo's.
  { routes: ['PUT /host/openwop-app/chat/sessions/:sessionId/focus'], method: 'PUT', path: () => `${S()}/focus`, body: () => ({ kind: 'canvas', id: 'cv-iso10-none' }), refuse: NF, intact: sessionIntact },
  { routes: ['DELETE /host/openwop-app/chat/sessions/:sessionId/focus'], method: 'DELETE', path: () => `${S()}/focus`, refuse: [204, 404], intact: sessionIntact },
  // Last: the destructive one.
  { routes: ['DELETE /host/openwop-app/chat/sessions/:sessionId'], method: 'DELETE', path: S, refuse: NF, intact: sessionIntact },
];

/** The CAMPAIGN family (ADR 1154 D8): `loadCampaignScoped` — a campaign the caller
 *  cannot read is the same 404 as a missing one. */
const CAMPAIGN_AP = () => `${H}/campaign-autopilot/campaigns/${enc(ids.campaign)}`;
/** What a go-live would change: the campaign (status, runs) and its launch plan. */
const campaignState = (): Promise<string> => reads([
  `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`, `${CAMPAIGN_AP()}/launch-plan`, '/runs',
]);
const CAMPAIGN_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/campaign-autopilot/campaigns/:campaignId/launch-plan'], method: 'GET', path: () => `${CAMPAIGN_AP()}/launch-plan`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-autopilot/campaigns/:campaignId/go-live'], method: 'POST', path: () => `${CAMPAIGN_AP()}/go-live`, body: () => ({}), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    },
    snapshot: campaignState },
];

// ADR 1197 P2 — a collaborator's chat files. A firm member is not the collaborator,
// so even bravo's owner is refused (no ownerOk); the integrity check reads the store.
const attachmentIntact = async (): Promise<void> => {
  const a = await __readAttachmentForTests(ids.grant, ids.attachment);
  expect(a.row?.name).toBe(`plan-${SECRET}.pdf`);
  expect(a.hasBytes).toBe(true);
};
const COLLAB_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/collab/grants/:grantId/attachments'], method: 'POST', path: () => `${H}/collab/grants/${ids.grant}/attachments`,
    body: () => ({ name: 'injected.pdf', contentType: 'application/pdf', contentBase64: Buffer.from('%PDF-1.4\n%%EOF\n').toString('base64') }), refuse: NF, intact: attachmentIntact },
  { routes: ['DELETE /host/openwop-app/collab/grants/:grantId/attachments/:attachmentId'], method: 'DELETE', path: () => `${H}/collab/grants/${ids.grant}/attachments/${ids.attachment}`, refuse: NF, intact: attachmentIntact },
];

// ADR 1211 P0 (D8) — the asset serve route. Under `OPENWOP_ASSET_ACCESS=enforce` a
// session of tenant A holding tenant B's token gets the uniform 404 (ADR 1122 D3);
// bravo's own session reads it (the non-vacuity control). Under `off` the token is
// the capability, so the case pins the switch on.
const ASSET_ENFORCE = { OPENWOP_ASSET_ACCESS: 'enforce', OPENWOP_ASSET_SCOPE: 'enforce' };
const ASSET_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/assets/:token'], note: 'ASSET_ACCESS=enforce', method: 'GET', path: () => `${H}/assets/${ids.asset}`, refuse: NF, ownerOk: true, env: ASSET_ENFORCE },
];

const FAMILIES: Array<[string, Case[]]> = [
  ['runs', RUN_CASES],
  ['interrupts', INTERRUPT_CASES],
  ['workflows', WORKFLOW_CASES],
  ['chat', CHAT_CASES],
  ['campaigns', CAMPAIGN_CASES],
  ['collab', COLLAB_CASES],
  ['assets', ASSET_CASES],
];
const COVERED = new Set(FAMILIES.flatMap(([, cs]) => cs.flatMap((c) => c.routes)));

/** No Bravo data in Alpha's reply: neither the marker nor bravo's tenant id. */
function expectNoBravoData(r: Reply): void {
  expect(r.text.includes(SECRET), `alpha's reply carries bravo's content: ${r.text.slice(0, 300)}`).toBe(false);
  expect(r.text.includes(B_SLUG), `alpha's reply names bravo's tenant: ${r.text.slice(0, 300)}`).toBe(false);
}

for (const [family, cases] of FAMILIES) {
  describe(`ADR 1185 ISO-10 — ${family}: alpha with bravo's ids`, () => {
    for (const c of cases) {
      it(`${c.method} ${c.routes.join(' + ')}${c.note ? ` (${c.note})` : ''} → ${c.refuse.join('/')}`, async () => {
        const prior = Object.fromEntries(Object.keys(c.env ?? {}).map((k) => [k, process.env[k]]));
        Object.assign(process.env, c.env ?? {});
        try { await probe(c); } finally { for (const [k, v] of Object.entries(prior)) restore(k, v); }
      });
    }
  });
}

async function probe(c: Case): Promise<void> {
  const before = c.snapshot ? await c.snapshot() : undefined;
  const r = await alpha(c.method, c.path(), c.body?.());
  expect(c.refuse, `alpha got ${r.status}: ${r.text.slice(0, 300)}`).toContain(r.status);
  expectNoBravoData(r);
  // The refusal came from the ROUTE, not the catch-all (a mistyped path is not isolation).
  expect(r.text.includes('No route matches this request.'), `${c.path()} reached no route`).toBe(false);
  if (c.ownerOk) {
    const own = await bravo(c.method, c.path().replace(rebound(ids.run), enc(ids.runWire)), c.body?.());
    expect(own.status, `owner control (bravo) got ${own.status}: ${own.text.slice(0, 300)}`).toBeLessThan(300);
  }
  if (c.intact) await c.intact();
  if (c.snapshot) expect(await c.snapshot(), "bravo's state moved under alpha's call").toBe(before);
}

// ── the uncovered-route ratchet ────────────────────────────────────────────

/** The allowlist's length when this suite landed. It may only go DOWN: lower it
 *  in the same PR that covers a route. A route added to the list (instead of
 *  covered) fails here even though the "new route" check would pass. */
const MAX_UNCOVERED = 1444;

describe('ADR 1185 ISO-10 — every by-id route is covered or allowlisted (shrink-only)', () => {
  const allow: string[] = (JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf8')) as { uncovered: string[] }).uncovered;

  it(`the allowlist never grows past its ceiling (${MAX_UNCOVERED})`, () => {
    expect(allow.length).toBeLessThanOrEqual(MAX_UNCOVERED);
  });

  it('routes are keyed on the FULL path: a route in a mounted router carries its mount prefix', () => {
    // A synthetic Express app, so the keying is pinned whatever the real app mounts today.
    const sub = express.Router();
    sub.get('/items/:itemId', (_q, r) => { r.end(); });
    sub.get(/^\/raw\/([^/]+)$/, (_q, r) => { r.end(); });
    const app = express();
    app.use('/host/x/:orgId', sub);
    app.get('/plain/:id', (_q, r) => { r.end(); });
    expect(byIdRoutes(app)).toEqual([
      'GET /host/x/:orgId/items/:itemId',
      'GET /host/x/:orgId|^\\/raw\\/([^/]+)$',
      'GET /plain/:id',
    ].sort());
  });

  it('reads a non-trivial route table (non-vacuous)', () => {
    expect(registered.length).toBeGreaterThan(1000);
    expect(registered).toContain('GET /runs/:runId');
    expect(registered).toContain('POST ^\\/runs\\/([^/:]+):fork$');
  });

  it('every covered route is a registered route (no typo passes as coverage)', () => {
    expect([...COVERED].filter((k) => !registered.includes(k))).toEqual([]);
  });

  it('a new by-id route is either covered here or allowlisted', () => {
    const unaccounted = registered.filter((k) => !COVERED.has(k) && !allow.includes(k));
    expect(unaccounted, 'cover these in this suite (preferred) or add them to adr1185-iso10-uncovered-routes.json').toEqual([]);
  });

  it('a covered route is NOT still allowlisted (the list only shrinks)', () => {
    expect(allow.filter((k) => COVERED.has(k)), 'remove these from adr1185-iso10-uncovered-routes.json').toEqual([]);
  });

  it('the allowlist names only routes that exist, once each, sorted', () => {
    expect(allow.filter((k) => !registered.includes(k)), 'stale entries: the route is gone').toEqual([]);
    expect(new Set(allow).size).toBe(allow.length);
    expect(allow).toEqual([...allow].sort());
  });
});
