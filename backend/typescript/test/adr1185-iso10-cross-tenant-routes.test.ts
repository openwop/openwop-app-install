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
import { addSubjectNote, listSubjectNotes } from '../src/host/subjectMemory.js';
import { orgSubject } from '../src/host/subject.js';
import { createCoupon } from '../src/features/commerce/commerceService.js';
import { RUN_RECORDS_TOGGLE } from '../src/features/destination-sync/syncRunRecords.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createApp } from '../src/index.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import { getSetCookies } from './headerCookies.js';
import { collectFeatureRatchetDeclarations } from './helpers/featureRatchetDeclarations.js';
import { mergeFeatureDeclarations, reasonlessDeclarations, staleDeclarations } from './helpers/featureRatchetSeams.js';
import { bareRunId } from './support/bareRunId.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { getUser } from '../src/features/users/usersService.js';
import { __readAttachmentForTests } from '../src/host/collabAttachments.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';
import { createPage, transitionPage, updatePage } from '../src/features/cms/cmsService.js';
import { createFunnel } from '../src/features/funnels/funnelsService.js';
import { createDraft as createExperimentDraft } from '../src/features/experiments/experimentsService.js';
import { createForm, recordSubmission, setFormStatus } from '../src/features/forms/formsService.js';
import type { Storage } from '../src/storage/storage.js';
import { randomUUID } from 'node:crypto';
import { filmTimingHash, performanceEvent, type FilmPerformance } from '../../../contracts/filmPerformance.js';
import { filmPlaybackHash } from '../../../contracts/filmPlayback.js';
import type { FilmSpec } from '../../../contracts/films.js';
import type { RunSweeperDeps } from '../src/host/runDispatchSweeper.js';
import { createCollection as createKbCollection, ingestDocument as ingestKbDocument } from '../src/features/kb/kbService.js';

const SECRET = 'ZQISO10SECRET';
const T_A = 'org:iso10-alpha';
const T_B = 'org:iso10-bravo';
const B_SLUG = 'iso10-bravo';
const WF_B = 'wf-iso10-b-private';
const MSG_B = 'm-iso10-bravo-1';
const ALLOWLIST_FILE = join(__dirname, 'adr1185-iso10-uncovered-routes.json');
/** Read in `beforeAll`, not at import: the enforced replay sets it in a hook of its own that runs first. */
const storageDsn = (): string => process.env.OPENWOP_ISO10_STORAGE_DSN || 'memory://';

// ── HTTP clients (one cookie jar per tenant) ───────────────────────────────

export interface Reply { status: number; text: string; json: Record<string, unknown> | undefined }
export type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>;

let BASE = '';
let server: http.Server;
let registered: string[] = [];

function client(): Call {
  let cookie = '';
  return async (method, path, body, headers) => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(cookie ? { cookie } : {}), ...headers },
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
  emailCampaign: '', // LIF-02 (ADR 1257) — bravo's email campaign, for the schedule routes
  funnel: '',
  cloneFunnel: '', // FUN-10 — bravo's funnel, for the clone route
  experiment: '', // EXP-05 — bravo's draft experiment on bravo's page
  kbRefreshCollection: '', // KNO-02 — bravo's knowledge collection and a document in it, for the refresh route
  kbDoc: '',
  clientNote: '', // a curated note in bravo's org memory (AGT-15)
  coupon: '', // bravo's commerce coupon (COM-01)
  runWire: '', // bravo's uppercase run, as the protocol returned it (bound to bravo)
  run: '', // its bare storage id
  wfRun: '', // a run of bravo's own workflow (pins/from-run, revision)
  gateRunWire: '',
  gateRun: '',
  gateNode: '',
  gateInterruptId: '',
  session: '',
  form: '', // bravo's form with one captured lead
  submission: '',
  campaign: '', // bravo's campaign (ADR 1154 D8 launch routes)
  brief: '', // bravo's campaign brief (ADR 1246 D7 draft routes)
  grant: '', // a grant bravo gave an outside collaborator on a bravo project (ADR 1197)
  attachment: '', // a file that collaborator attached under it
  asset: '', // ADR 1211 P0 — bravo's uploaded asset token
  org: '', // bravo's own org (ADR 0391 blog door: it holds bravo's published post)
  filmCanvas: '', // bravo's film canvas in that org (#6550 reviewed playback)
  brand: '', // BRD-05 — bravo's brand; the marker is its name and its one banned phrase
  dsync: '', // ADR 1268 — bravo's destination sync; its one run row's cursor carries the marker
  filmRev: '', // its saved revision
  filmTake: '', // bravo's saved rehearsal take
  filmReviewHash: '', // the review hash bravo approved against
  playback: '', // bravo's approved playback
  kbCollection: '', // bravo's knowledge collection in that org (ADR 1250)
  kbDocument: '', // its one document, filed and tagged with the marker
};
/** ADR 0391 (a) — bravo's published blog post, and the SPA shell the door serves instead. */
const B_POST = 'iso10-blog-post';
const SHELL = '<!doctype html><html><head><title>iso10 shell</title></head><body><div id="root"></div></body></html>';
let shellFile = '';
/** Alpha's own run, for the `:diff` probe (alpha's run against bravo's). */
let alphaRunWire = '';
/** Alpha's own client org, so the workflow-client probe passes the org check and reaches the owner gate. */
let alphaOrgId = '';
/** The app's own storage and host suite, for the enforced replay's daemon ticks. */
let appStorage: Storage | null = null;
let appHostSuite: RunSweeperDeps['hostSuite'] | null = null;

/**
 * ADR 1235 B1 — what the enforced replay's run-lifecycle scenario
 * (`helpers/rlsRunLifecycleScenario.ts`) drives: the live app's base URL,
 * Bravo's signed-in client and tenant, and the app's storage and host suite
 * (the daemons do not start in `createApp`, so the scenario ticks them itself).
 * Read only after this file's `beforeAll` ran.
 */
export function iso10LifecycleHarness(): { base: string; bravo: Call; tenantId: string; storage: Storage; hostSuite: RunSweeperDeps['hostSuite'] } {
  if (!appStorage || !appHostSuite || !BASE) throw new Error('the ISO-10 harness is not up: its beforeAll has not run');
  return { base: BASE, bravo, tenantId: T_B, storage: appStorage, hostSuite: appHostSuite };
}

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
  // ADR 1185 correction 2026-12-03 — the enforced replay
  // (`adr1185-enforce-replay-postgres-live`) runs this same suite against a real
  // Postgres whose tables carry the enforcing policy. Everywhere else: memory.
  // The ENV stays `memory://` even then: ADR 0833 D8 refuses the test-login
  // seam on a host whose env names a Postgres store (a deployment), with no
  // escape hatch, and this suite signs in through that seam. Only the DSN handed
  // to `createApp` changes, and only for a scratch database the replay made.
  const STORAGE_DSN = storageDsn();
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  // The route table must not depend on what an earlier file left in the env:
  // these two gates register extra (seam) routes.
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_TEST_SEAM_ENABLED;
  delete process.env.OPENWOP_PACKS_TEST_NAMESPACE_ENABLED;
  const app = await createApp({ port: 0, storageDsn: STORAGE_DSN, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  registered = byIdRoutes(app);
  appStorage = app.locals.storage as Storage;
  appHostSuite = app.locals.hostSuite as RunSweeperDeps['hostSuite'];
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
  for (const id of ['users', 'analytics', PROJECTS_CLIENT_PORTAL_TOGGLE]) {
    const t = getToggleDefault(id);
    if (t) await saveConfig({ ...t, status: 'on' }, 'test');
  }
  process.env.OPENWOP_UPLOAD_SCAN_OPTIONAL = 'true';
  const bOrg = await bravo('POST', '/host/openwop-app/orgs', { name: 'bravo client' });
  expect(bOrg.status, bOrg.text).toBe(201);
  const bOrgId = String(bOrg.json?.orgId ?? bOrg.json?.id);
  ids.org = bOrgId;
  // ADR 1250 — bravo's knowledge document; the folder and the tag carry the marker.
  const kc = await bravo('POST', `/host/openwop-app/kb/orgs/${enc(bOrgId)}/collections`, { name: `kb ${SECRET}` });
  expect(kc.status, kc.text).toBe(201);
  ids.kbCollection = String(kc.json?.collectionId);
  const kd = await bravo('POST', `/host/openwop-app/kb/orgs/${enc(bOrgId)}/collections/${enc(ids.kbCollection)}/documents`, { title: 'doc', text: `text ${SECRET}`, folder: SECRET, tags: { product: [SECRET] } });
  expect(kd.status, kd.text).toBe(201);
  ids.kbDocument = String(kd.json?.documentId);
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

  // ADR 0391 (a) — a published blog post in bravo's org, carrying the marker.
  const post = await createPage({ tenantId: T_B, orgId: ids.org, title: `bravo ${SECRET}`, slug: B_POST, sections: [{ type: 'richText', data: { text: SECRET } }], createdBy: 'bravo' });
  await updatePage(T_B, ids.org, post.pageId, { kind: 'post' }, 'bravo');
  await transitionPage(T_B, ids.org, post.pageId, 'publish', 'bravo');
  shellFile = join(mkdtempSync(join(tmpdir(), 'iso10-blog-')), 'shell.html');
  writeFileSync(shellFile, SHELL);
  // Bravo's campaign (ADR 1154 D8): the campaign toggles are default OFF, so turn
  // them on for this app; the owner control below proves the routes answer.
  for (const id of ['campaign-orchestration', 'campaign-brief', 'campaign-autopilot', 'campaign-ops', 'campaign-studio']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // KNO-02 — bravo's knowledge document, for the refresh route.
  const kbCol = await createKbCollection(T_B, bOrgId, 'bravo', { name: `kb ${SECRET}` });
  ids.kbRefreshCollection = kbCol.collectionId;
  ids.kbDoc = (await ingestKbDocument(T_B, bOrgId, 'bravo', kbCol.collectionId, { title: `doc ${SECRET}`, text: `notes ${SECRET}` })).documentId;
  // AGT-15 — a note in bravo's org memory, for the in-place edit route.
  ids.clientNote = (await addSubjectNote(T_B, orgSubject(ids.org), `bravo note ${SECRET}`)).id;
  // Bravo's client org from the collaborator setup above.
  const camp = await bravo('POST', '/host/openwop-app/campaign-orchestration/campaigns', {
    orgId: bOrgId, name: `bravo ${SECRET}`, productName: SECRET,
  });
  expect(camp.status, camp.text).toBe(201);
  ids.campaign = String((camp.json?.campaign as { id?: string } | undefined)?.id);
  // LIF-02 (ADR 1257) — bravo's email campaign, for the schedule routes.
  for (const id of ['crm', 'email']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  const etpl = await bravo('POST', `/host/openwop-app/email/orgs/${enc(bOrgId)}/templates`, { name: `bravo ${SECRET}`, subject: SECRET, body: SECRET });
  expect(etpl.status, etpl.text).toBe(201);
  const ecmp = await bravo('POST', `/host/openwop-app/email/orgs/${enc(bOrgId)}/campaigns`, { templateId: String(etpl.json?.templateId) });
  expect(ecmp.status, ecmp.text).toBe(201);
  ids.emailCampaign = String(ecmp.json?.campaignId);
  // ADR 1246 D7 — bravo's brief, for the autosaved-draft routes.
  const brf = await bravo('POST', '/host/openwop-app/campaign-brief/briefs', { orgId: bOrgId, name: `brief ${SECRET}`, productName: SECRET });
  expect(brf.status, brf.text).toBe(201);
  ids.brief = String((brf.json?.brief as { id?: string } | undefined)?.id);

  // FUN-10 — bravo's draft funnel on bravo's page, for the clone route.
  const funnelsOn = getToggleDefault('funnels');
  if (!funnelsOn) throw new Error('no toggle funnels');
  await saveConfig({ ...funnelsOn, status: 'on' }, 'test');
  ids.cloneFunnel = (await createFunnel({ tenantId: T_B, orgId: bOrgId, createdBy: 'bravo', name: `clone me ${SECRET}`, slug: 'iso10-clone-me', steps: [{ kind: 'landing', pageId: post.pageId, name: SECRET }] })).funnelId;

  // #6550 — bravo's film (the marker in its name), a saved rehearsal take, and
  // an approved playback of it, all through the real routes.
  for (const id of ['films', 'documents', 'forms', 'commerce', 'analytics', 'experiments']) { // experiments: RTE-07's serve-defaults switch
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // ADR 0330 correction 2026-12-15 — bravo's form with one captured lead.
  const bForm = await createForm({ tenantId: T_B, orgId: bOrgId, title: `bravo ${SECRET}`, fields: [{ key: 'name', label: 'Name', type: 'text', required: true }], createToContact: true, createdBy: 'bravo' });
  await setFormStatus(T_B, bOrgId, bForm.formId, 'published');
  ids.form = bForm.formId;
  ids.submission = (await recordSubmission(bForm, { name: SECRET }, {})).submissionId;
  // FUN-12 — bravo's draft funnel, its one step named by the marker, on bravo's page.
  const funnelsToggle = getToggleDefault('funnels');
  if (!funnelsToggle) throw new Error('no toggle funnels');
  await saveConfig({ ...funnelsToggle, status: 'on' }, 'test');
  ids.funnel = (await createFunnel({ tenantId: T_B, orgId: bOrgId, createdBy: 'bravo', name: `bravo ${SECRET}`, steps: [{ kind: 'landing', pageId: post.pageId, name: SECRET }] })).funnelId;
  // COM-01 — bravo's coupon, switched on.
  ids.coupon = (await createCoupon({ tenantId: T_B, orgId: bOrgId, code: 'BRAVO10', type: 'percentage', value: 10, actor: 'bravo' })).couponId;
  // EXP-05 — bravo's draft experiment on bravo's page (its measured traffic comes from Analytics).
  for (const id of ['experiments', 'analytics']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  ids.experiment = (await createExperimentDraft(T_B, bOrgId, 'bravo', {
    name: `bravo ${SECRET}`, surface: { kind: 'cms.page', ref: post.pageId },
    arms: [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }],
  })).experimentId;
  // BRD-05 — bravo's brand. Its name and its banned phrase carry the marker.
  const bb = await bravo('POST', '/host/openwop-app/brand/brands', { orgId: bOrgId, name: `bravo ${SECRET}`, keyPhrases: { bannedPhrases: [SECRET] } });
  expect(bb.status, bb.text).toBe(201);
  ids.brand = String((bb.json?.brand as { id?: string } | undefined)?.id);
  // ADR 1268 — bravo's destination sync and one run row (an advance, through the real route;
  // the cursor carries the marker). The run-history sub-flag is default OFF, so turn it on.
  for (const id of ['cdp', 'destination-sync', RUN_RECORDS_TOGGLE]) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const ds = await bravo('POST', '/host/openwop-app/destination-sync/syncs', { name: `bravo ${SECRET}`, destinationKind: 'webhook', fieldMap: [{ from: 'email', to: 'e' }] });
  expect(ds.status, ds.text).toBe(201);
  ids.dsync = String(ds.json?.syncId);
  const adv = await bravo('POST', `/host/openwop-app/destination-sync/syncs/${enc(ids.dsync)}/advance`, { cursor: `cursor-${SECRET}` });
  expect(adv.status, adv.text).toBe(200);
  const fc = await bravo('POST', `/host/openwop-app/films/orgs/${enc(bOrgId)}/canvases`, { name: `bravo ${SECRET}` });
  expect(fc.status, fc.text).toBe(201);
  ids.filmCanvas = String(fc.json?.canvasId ?? (fc.json?.canvas as { canvasId?: string } | undefined)?.canvasId);
  const FR = `/host/openwop-app/films/orgs/${enc(bOrgId)}/canvases/${enc(ids.filmCanvas)}`;
  const fp = await bravo('GET', `${FR}/presenter`);
  expect(fp.status, fp.text).toBe(200);
  const film = fp.json?.film as unknown as FilmSpec;
  ids.filmRev = String(fp.json?.version);
  const performance: FilmPerformance = { version: 1, filmHash: await filmTimingHash(film), durationMs: 1000, events: [performanceEvent(film, { step: 0, progress: 1, blank: false }, 0)] };
  const tk = await bravo('POST', `${FR}/performances?revision=${ids.filmRev}`, { requestId: randomUUID(), name: `take ${SECRET}`, performance });
  expect(tk.status, tk.text).toBe(201);
  ids.filmTake = String(tk.json?.id);
  ids.filmReviewHash = await filmPlaybackHash(film, null);
  const pb = await bravo('POST', `${FR}/performances/playbacks?revision=${ids.filmRev}`, { requestId: randomUUID(), takeId: ids.filmTake, reviewed: true, reviewHash: ids.filmReviewHash });
  expect(pb.status, pb.text).toBe(201);
  ids.playback = String(pb.json?.id);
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
  /** Env the route reads at request time, set for this case only (an opt-in endpoint).
   *  A function when a value exists only after setup (an org id). */
  env?: Record<string, string> | (() => Record<string, string>);
  /** Request headers for a route that answers by them (a crawler User-Agent). */
  headers?: Record<string, string>;
  /** A tenant-less public door: alpha's refusal is the SPA shell (200, the shell
   *  byte for byte), not an error status. `refuse` is then ignored. */
  shell?: true;
  /** The non-vacuity control for a `shell` case: the same door, pointed at bravo's
   *  data, must render it, so the shell is isolation and not a broken door. */
  control?: () => Promise<void>;
  /** Pins WHICH check refused alpha, when a deeper check would refuse alpha
   *  with the same status even past a broken wall. */
  refusedBy?: (r: Reply) => void;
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
    ['GET', '/population'], // ADR 1254 B9 — the builder's "here now" read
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
  // ADR 1246 D7 — the brief editor's autosave and its discard: the update's
  // refusal, and bravo's brief (its content and its draft) untouched.
  { routes: ['PUT /host/openwop-app/campaign-brief/briefs/:briefId/draft'], method: 'PUT', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/draft`, body: () => ({ objective: 'alpha' }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-brief/briefs/${enc(ids.brief)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
      expect(r.text).not.toContain('"draft":'); // the brief has no draft key (its status is "draft")
    } },
  { routes: ['DELETE /host/openwop-app/campaign-brief/briefs/:briefId/draft'], method: 'DELETE', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/draft`, refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-brief/briefs/${enc(ids.brief)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    } },
  // ADR 1270 P2 — the brief's copy bank: its read, and a start that must leave
  // bravo's brief with no run.
  { routes: ['GET /host/openwop-app/campaign-brief/briefs/:briefId/copy-bank'], method: 'GET', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/copy-bank`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-brief/briefs/:briefId/copy-bank'], method: 'POST', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/copy-bank`, body: () => ({ headlines: 3 }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-brief/briefs/${enc(ids.brief)}/copy-bank`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain('"lastRun":null');
    } },
  // ADR 1272 — start from a source: read, start and apply, each in the brief's org.
  { routes: ['GET /host/openwop-app/campaign-brief/briefs/:briefId/seeds'], method: 'GET', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/seeds`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-brief/briefs/:briefId/seeds'], method: 'POST', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/seeds`, body: () => ({ url: 'https://example.com/' }), refuse: NF },
  { routes: ['POST /host/openwop-app/campaign-brief/briefs/:briefId/seeds/apply'], method: 'POST', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/seeds/apply`, body: () => ({ runId: 'r-any', version: 1, personas: [0] }), refuse: NF },
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/results'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/results`, refuse: NF, ownerOk: true },
  // ADS-08 — the change history of a campaign's ads: the same refusal as the campaign.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/ad-changes'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/ad-changes`, refuse: NF, ownerOk: true },
  // ADS-14 — a bulk-upload file built from the campaign's ad copy: the same refusal as the campaign.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/ad-upload/:platform'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/ad-upload/google?finalUrl=https%3A%2F%2Fa.example%2F`, refuse: NF },
  // GEN-04 — the personas a draft can be written for: the same refusal as the campaign.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/personas'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/personas`, refuse: NF, ownerOk: true },
  // GEN-05 — a channel draft's recorded checks: the same refusal as the campaign.
  // LIF-02 (ADR 1257) — the email schedule routes: bravo's client org and campaign.
  { routes: ['GET /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule'], method: 'GET', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule`, body: () => ({ at: '2027-01-05T14:00:00Z' }), refuse: NF },
  { routes: ['DELETE /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule'], method: 'DELETE', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule`, refuse: NF },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule/hold'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule/hold`, body: () => ({}), refuse: NF },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule/resume'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule/resume`, body: () => ({}), refuse: NF },
  // ADR 1256 P4 — who a send reaches, and how many not-assigned contacts it left out.
  { routes: ['GET /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/audience'], method: 'GET', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/audience`, refuse: NF, ownerOk: true },
  // ADR 1266 P4 — who the provider never confirmed, and Send again / Drop for a held one.
  { routes: ['GET /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/unconfirmed'], method: 'GET', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/unconfirmed`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/unconfirmed/:contactId/send-again'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/unconfirmed/ct-any/send-again`, body: () => ({}), refuse: NF },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/unconfirmed/:contactId/drop'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/unconfirmed/ct-any/drop`, body: () => ({}), refuse: NF },
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/channels/:channel/checks'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/channels/email_sequence/checks`, refuse: NF, ownerOk: true },
  // CMP-01 — a campaign's owner: the same refusal as the campaign.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/owner'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/owner`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/campaign-autopilot/campaigns/:campaignId/launch-plan'], method: 'GET', path: () => `${CAMPAIGN_AP()}/launch-plan`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-autopilot/campaigns/:campaignId/go-live'], method: 'POST', path: () => `${CAMPAIGN_AP()}/go-live`, body: () => ({}), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    },
    snapshot: campaignState },
  // ADR 1246 D5 — setting or cancelling a scheduled launch: the same refusal as
  // Go Live, before the time is read, and the campaign and its runs are untouched.
  { routes: ['PUT /host/openwop-app/campaign-autopilot/campaigns/:campaignId/launch-schedule'], method: 'PUT', path: () => `${CAMPAIGN_AP()}/launch-schedule`,
    body: () => ({ launchAt: new Date(Date.now() + 86_400_000).toISOString() }), refuse: NF, snapshot: campaignState },
  { routes: ['DELETE /host/openwop-app/campaign-autopilot/campaigns/:campaignId/launch-schedule'], method: 'DELETE', path: () => `${CAMPAIGN_AP()}/launch-schedule`, refuse: NF, snapshot: campaignState },
  // AGT-03 — retrying a channel starts a run: the same refusal, and the same
  // state (the campaign and the runs list) must be untouched.
  { routes: ['POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/channels/:channel/retry'], method: 'POST', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/channels/email_sequence/retry`, body: () => ({}), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    },
    snapshot: campaignState },
  // ADR 1246 D3 — Generate starts a channel's first run: the same refusal as a
  // retry, and the campaign and the runs list untouched.
  { routes: ['POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/channels/:channel/start'], method: 'POST', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/channels/email_sequence/start`, body: () => ({}), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    },
    snapshot: campaignState },
  // ADR 1246 P7 — a follow-up campaign copies the parent's brief into a new
  // draft brief and campaign: the same refusal, the parent untouched, and no
  // brief or campaign made in bravo's lists.
  { routes: ['POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/follow-up'], method: 'POST', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/follow-up`, body: () => ({ name: 'alpha follow-up' }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    },
    snapshot: async () => `${await campaignState()}\n${await reads([`${H}/campaign-orchestration/campaigns`, `${H}/campaign-brief/briefs`])}` },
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

// ADR 0391 (a) — the `/blog/:slug` crawler door is tenant-less: it reads only
// OPENWOP_PUBLIC_SITE_ORG_ID (here alpha's org), never the caller's tenant. Bravo's
// published post under its own slug must be the shell for a crawler; the control
// points the door at bravo's org and the same request renders the post.
const BOT = 'Googlebot/2.1 (+http://www.google.com/bot.html)';
const siteEnv = (orgId: () => string) => (): Record<string, string> => ({ OPENWOP_PUBLIC_SITE_ORG_ID: orgId(), OPENWOP_SPA_SHELL_FILE: shellFile });
const BLOG_CASES: Case[] = [
  { routes: ['GET /blog/:slug'], note: 'crawler at the site-org door', method: 'GET', path: () => `/blog/${B_POST}`, headers: { 'user-agent': BOT },
    refuse: [200], shell: true, env: siteEnv(() => alphaOrgId),
    control: async () => {
      const prior = process.env.OPENWOP_PUBLIC_SITE_ORG_ID;
      process.env.OPENWOP_PUBLIC_SITE_ORG_ID = ids.org;
      try {
        const own = await bravo('GET', `/blog/${B_POST}`, undefined, { 'user-agent': BOT });
        expect(own.status, own.text.slice(0, 300)).toBe(200);
        expect(own.text, 'the door pointed at bravo\'s org must render bravo\'s post').toContain(SECRET);
      } finally { restore('OPENWOP_PUBLIC_SITE_ORG_ID', prior); }
    } },
];

// #6550 — reviewed film playback. The routes load the canvas through the films
// editor's org + canvas authorization, so alpha naming bravo's org is refused
// 404 "Organization not found." before any canvas, take or playback lookup.
// A 404 status alone would not prove the wall: past a broken org wall, the
// tenant-scoped canvas load still refuses with its own 404 ("canvas '…' not
// found"), and readTake/readPlayback would 404 after that. So every case pins
// which check refused it: the org wall's message.
const FILM_PB = () => `${H}/films/orgs/${enc(ids.org)}/canvases/${enc(ids.filmCanvas)}/performances/playbacks`;
const filmPlaybacksIntact = async (): Promise<void> => {
  const r = await bravo('GET', `${FILM_PB()}?revision=${ids.filmRev}`);
  expect(r.status, r.text).toBe(200);
  expect((r.json?.playbacks as Array<{ id?: string }> | undefined)?.map((p) => p.id), r.text).toEqual([ids.playback]);
};
const filmOrgWall = (r: Reply): void => {
  expect(r.json?.message, r.text).toBe('Organization not found.');
};
const FILM_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/films/orgs/:orgId/canvases/:canvasId/performances/playbacks'], method: 'GET', path: () => `${FILM_PB()}?revision=${ids.filmRev}`, refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
  { routes: ['GET /host/openwop-app/films/orgs/:orgId/canvases/:canvasId/performances/playbacks/:playbackId'], method: 'GET', path: () => `${FILM_PB()}/${enc(ids.playback)}?revision=${ids.filmRev}`, refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
  { routes: ['POST /host/openwop-app/films/orgs/:orgId/canvases/:canvasId/performances/playbacks'], method: 'POST', path: () => `${FILM_PB()}?revision=${ids.filmRev}`,
    body: () => ({ requestId: 'iso10-alpha-playback-request', takeId: ids.filmTake, reviewed: true, reviewHash: ids.filmReviewHash }), refuse: NF, intact: filmPlaybacksIntact, refusedBy: filmOrgWall },
];

// ADR 1250 — editing a knowledge document's folder and tags. The org wall refuses alpha
// before the collection or the document is looked up; bravo's labels do not move.
const KB_DOCS = () => `${H}/kb/orgs/${enc(ids.org)}/collections/${enc(ids.kbCollection)}/documents`;
const kbLabels = async (): Promise<string> => {
  const r = await bravo('GET', `${KB_DOCS()}/${enc(ids.kbDocument)}`);
  expect(r.status, r.text).toBe(200);
  expect(r.json?.folder, 'the snapshot must see the stored folder').toBe(SECRET);
  return JSON.stringify([r.json?.folder, r.json?.tags]);
};
/** RTE-07 — a client's serve-defaults switch (every public page and funnel on its
 *  default version). Alpha may neither read bravo's switch nor turn it on. */
const SERVE_DEFAULTS = (): string => `${H}/experiments/orgs/${enc(ids.org)}/serve-defaults`;
const SERVE_DEFAULTS_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/experiments/orgs/:orgId/serve-defaults'], method: 'GET', path: SERVE_DEFAULTS, refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
  { routes: ['PUT /host/openwop-app/experiments/orgs/:orgId/serve-defaults'], method: 'PUT', path: SERVE_DEFAULTS, body: () => ({ on: true }), refuse: NF, refusedBy: filmOrgWall,
    intact: async () => {
      const r = await bravo('GET', SERVE_DEFAULTS());
      expect(r.status, r.text).toBe(200);
      expect(r.json?.serveDefaults, 'alpha must not have switched bravo to defaults').toEqual({ on: false });
    } },
  // EXP-09 — what the hourly split watch does for the client. Alpha may neither read it nor change it.
  { routes: ['GET /host/openwop-app/experiments/orgs/:orgId/split-watch'], method: 'GET', path: () => `${H}/experiments/orgs/${enc(ids.org)}/split-watch`, refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
  { routes: ['PUT /host/openwop-app/experiments/orgs/:orgId/split-watch'], method: 'PUT', path: () => `${H}/experiments/orgs/${enc(ids.org)}/split-watch`, body: () => ({ mode: 'notify' }), refuse: NF, refusedBy: filmOrgWall,
    intact: async () => {
      const r = await bravo('GET', `${H}/experiments/orgs/${enc(ids.org)}/split-watch`);
      expect(r.status, r.text).toBe(200);
      expect(r.json?.splitWatch, 'alpha must not have changed what bravo\'s split watch does').toEqual({ mode: 'stop' });
    } },
];
const KB_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId'], method: 'PATCH', path: () => `${KB_DOCS()}/${enc(ids.kbDocument)}`,
    body: () => ({ folder: 'injected', tags: { product: [] } }), refuse: NF, snapshot: kbLabels, refusedBy: filmOrgWall },
  { routes: ['POST /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/labels'], method: 'POST', path: () => `${KB_DOCS()}/labels`,
    body: () => ({ documentIds: [ids.kbDocument], folder: null, addTags: { product: ['injected'] } }), refuse: NF, snapshot: kbLabels, refusedBy: filmOrgWall },
];

// ADR 0295 correction 2026-12-15 — a form posted to the page it is on. The route
// takes a post only on the bound custom domain of the org it names, so alpha on
// the platform origin is refused before bravo's page is read.
const FORM_SUBS = (): string => `${H}/forms/orgs/${enc(ids.org)}/forms/${enc(ids.form)}/submissions`;
const FORM_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/public/:orgId/prerender/:slug'], method: 'POST', path: () => `${H}/public/${enc(ids.org)}/prerender/${B_POST}?owp_form=x`, body: () => ({ f_name: 'alpha' }), refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('There is no form to send here.'); } },
  { routes: ['POST /host/openwop-app/forms/orgs/:orgId/forms/:formId/submissions/:submissionId/retry-contact'], method: 'POST', path: () => `${FORM_SUBS()}/${enc(ids.submission)}/retry-contact`, refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Organization not found.'); },
    intact: async () => { expect((await bravo('GET', FORM_SUBS())).text).toContain(SECRET); },
    snapshot: () => reads([FORM_SUBS()]) },
];

/** FUN-12 — a funnel's reads by id: the funnel, its stats, and its test run. Each
 *  answers bravo (the marker is in the funnel's name and its step) and 404s alpha. */
const FUNNEL = (suffix = ''): string => `${H}/funnels/orgs/${enc(ids.org)}/funnels/${enc(ids.funnel)}${suffix}`;
const FUNNEL_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/funnels/orgs/:orgId/funnels/:funnelId'], method: 'GET', path: () => FUNNEL(), refuse: NF, ownerOk: true,
    control: async () => { expect((await bravo('GET', FUNNEL())).text).toContain(SECRET); } },
  { routes: ['GET /host/openwop-app/funnels/orgs/:orgId/funnels/:funnelId/stats'], method: 'GET', path: () => FUNNEL('/stats'), refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/funnels/orgs/:orgId/funnels/:funnelId/test-run'], method: 'GET', path: () => FUNNEL('/test-run'), refuse: NF, ownerOk: true,
    control: async () => { expect((await bravo('GET', FUNNEL('/test-run'))).text).toContain(SECRET); } },
];

/** EXP-05 — bravo's experiment by id, and its page's measured traffic. Each answers
 *  bravo (the marker is in the experiment's name) and is the same 404 to alpha. */
const EXPERIMENT = (suffix = ''): string => `${H}/experiments/orgs/${enc(ids.org)}/experiments/${enc(ids.experiment)}${suffix}`;
const EXPERIMENT_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/experiments/orgs/:orgId/experiments/:experimentId'], method: 'GET', path: () => EXPERIMENT(), refuse: NF, ownerOk: true,
    control: async () => { expect((await bravo('GET', EXPERIMENT())).text).toContain(SECRET); } },
  { routes: ['GET /host/openwop-app/experiments/orgs/:orgId/experiments/:experimentId/traffic'], method: 'GET', path: () => EXPERIMENT('/traffic'), refuse: NF, ownerOk: true,
    control: async () => { expect((await bravo('GET', EXPERIMENT('/traffic'))).json?.traffic).toEqual({ available: false, reason: 'no_visitors' }); } },
];
/** BRD-05 — bravo's brand by id: the brand itself, and a text checked against it.
 *  The check answers bravo with the banned phrase it matched (the marker), so a
 *  reply to alpha would carry it; alpha gets the brand GET's uniform 404. */
const BRAND = (suffix = ''): string => `${H}/brand/brands/${enc(ids.brand)}${suffix}`;
const BRAND_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/brand/brands/:brandId'], method: 'GET', path: () => BRAND(), refuse: NF, ownerOk: true,
    control: async () => { expect((await bravo('GET', BRAND())).text).toContain(SECRET); } },
  { routes: ['POST /host/openwop-app/brand/brands/:brandId/check'], method: 'POST', path: () => BRAND('/check'), body: () => ({ content: `text ${SECRET}` }), refuse: NF, ownerOk: true,
    refusedBy: (r) => { expect(r.json?.report, r.text).toBeUndefined(); },
    control: async () => {
      const own = await bravo('POST', BRAND('/check'), { content: `text ${SECRET}` });
      expect((own.json?.report as { hasBannedPhrase?: boolean } | undefined)?.hasBannedPhrase, own.text).toBe(true);
    } },
];

/** FUN-10 — cloning bravo's funnel as alpha: refused, and bravo's funnel list (which a
 *  copy would join) is the same before and after. */
const FUNNEL_LIST = (): string => `${H}/funnels/orgs/${enc(ids.org)}/funnels`;
const FUNNEL_CLONE_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/funnels/orgs/:orgId/funnels/:funnelId/clone'], method: 'POST', path: () => `${FUNNEL_LIST()}/${enc(ids.cloneFunnel)}/clone`, refuse: NF,
    intact: async () => { expect(((await bravo('GET', FUNNEL_LIST())).json?.funnels as Array<{ slug?: string }> | undefined)?.map((f) => f.slug)).toContain('iso10-clone-me'); },
    snapshot: () => reads([FUNNEL_LIST()]) },
];

/** KNO-02 — refreshing bravo's knowledge document as alpha: refused, and the document
 *  reads the same to bravo before and after. */
const KB_DOC = (): string => `${H}/kb/orgs/${enc(ids.org)}/collections/${enc(ids.kbRefreshCollection)}/documents/${enc(ids.kbDoc)}`;
const KB_REFRESH_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/refresh'], method: 'POST', path: () => `${KB_DOC()}/refresh`, refuse: NF,
    snapshot: () => reads([KB_DOC()]) },
];

/** Campaign Studio ANL-06 — the tracking check answers per org: alpha asking for
 *  bravo's org is told the org does not exist, and bravo's own read succeeds. */
const ANALYTICS_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/tracking-check'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/tracking-check`, refuse: NF, ownerOk: true,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Organization not found.'); } },
];

/** Campaign Studio PAG-06 — the template library is static, but it is an editor
 *  read of an org: alpha asking through bravo's org is refused like any other. */
const CMS_TEMPLATE_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/page-templates'], method: 'GET', path: () => `${H}/cms/orgs/${enc(ids.org)}/page-templates`, refuse: NF, ownerOk: true },
];

// Campaign Studio AGT-15 — editing a client note in place. Alpha naming bravo's
// org and note is told there is no such client, and bravo's note keeps its text.
const CLIENT_NOTE_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/campaign-ops/clients/:orgId/memory/notes/:noteId'], method: 'PATCH',
    path: () => `${H}/campaign-ops/clients/${enc(ids.org)}/memory/notes/${enc(ids.clientNote)}`, body: () => ({ content: 'alpha was here' }), refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Client not found.'); },
    intact: async () => {
      expect((await listSubjectNotes(T_B, orgSubject(ids.org))).find((n) => n.id === ids.clientNote)?.content).toBe(`bravo note ${SECRET}`);
    } },
];

// COM-01 — switching a coupon names an org and a coupon; alpha naming bravo's is
// refused before the coupon is read, and bravo's coupon stays on.
const COUPONS = (): string => `${H}/commerce/orgs/${enc(ids.org)}/coupons`;
const COUPON_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/commerce/orgs/:orgId/coupons/:couponId'], method: 'PATCH', path: () => `${COUPONS()}/${enc(ids.coupon)}`, body: () => ({ active: false }), refuse: NF,
    intact: async () => { const r = await bravo('GET', COUPONS()); expect((r.json?.coupons as Array<{ couponId: string; active: boolean }>).find((c) => c.couponId === ids.coupon)?.active, r.text).toBe(true); } },
];

// ANL-13 — the live visitor count names an org; alpha naming bravo's is refused
// before any event is read, and bravo's own read answers.
const LIVE_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/live'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/live`, refuse: NF, ownerOk: true },
];

// ADR 0570 follow-up (ADR 1246 P3) — the plan picker's list names an org; alpha
// naming bravo's is refused before any canvas is listed, and bravo's own read answers.
const PLAN_LIST_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/campaign-studio/orgs/:orgId/plans'], method: 'GET', path: () => `${H}/campaign-studio/orgs/${enc(ids.org)}/plans`, refuse: NF, ownerOk: true },
];

// ADR 1268 — a sync's run history, read by id: alpha naming bravo's sync is the same 404 as a
// missing sync, and bravo's own read returns the row (the marker rides its cursor).
const DSYNC_RUNS = (): string => `${H}/destination-sync/syncs/${enc(ids.dsync)}/runs`;
const DESTINATION_SYNC_RUN_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/destination-sync/syncs/:id/runs'], method: 'GET', path: DSYNC_RUNS, refuse: NF, ownerOk: true,
    control: async () => { expect((await bravo('GET', DSYNC_RUNS())).text).toContain(SECRET); } },
];

const FAMILIES: Array<[string, Case[]]> = [
  ['destination-sync runs', DESTINATION_SYNC_RUN_CASES],
  ['kb-refresh', KB_REFRESH_CASES],
  ['funnel-clone', FUNNEL_CLONE_CASES],
  ['runs', RUN_CASES],
  ['interrupts', INTERRUPT_CASES],
  ['workflows', WORKFLOW_CASES],
  ['chat', CHAT_CASES],
  ['campaigns', CAMPAIGN_CASES],
  ['collab', COLLAB_CASES],
  ['assets', ASSET_CASES],
  ['blog', BLOG_CASES],
  ['films', FILM_CASES],
  ['knowledge base', KB_CASES],
  ['serve-defaults switch', SERVE_DEFAULTS_CASES],
  ['forms', FORM_CASES],
  ['funnels', FUNNEL_CASES],
  ['analytics', ANALYTICS_CASES],
  ['cms templates', CMS_TEMPLATE_CASES],
  ['client-notes', CLIENT_NOTE_CASES],
  ['coupons', COUPON_CASES],
  ['analytics-live', LIVE_CASES],
  ['experiments', EXPERIMENT_CASES],
  ['brand', BRAND_CASES],
  ['campaign-studio plans', PLAN_LIST_CASES],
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
        const env = typeof c.env === 'function' ? c.env() : (c.env ?? {});
        const prior = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
        Object.assign(process.env, env);
        try { await probe(c); } finally { for (const [k, v] of Object.entries(prior)) restore(k, v); }
      });
    }
  });
}

async function probe(c: Case): Promise<void> {
  const before = c.snapshot ? await c.snapshot() : undefined;
  const r = await alpha(c.method, c.path(), c.body?.(), c.headers);
  if (c.shell) {
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    expect(r.text, 'a tenant-less door answers alpha with the SPA shell, byte for byte').toBe(SHELL);
  } else {
    expect(c.refuse, `alpha got ${r.status}: ${r.text.slice(0, 300)}`).toContain(r.status);
  }
  c.refusedBy?.(r);
  expectNoBravoData(r);
  // The refusal came from the ROUTE, not the catch-all (a mistyped path is not isolation).
  expect(r.text.includes('No route matches this request.'), `${c.path()} reached no route`).toBe(false);
  if (c.ownerOk) {
    const own = await bravo(c.method, c.path().replace(rebound(ids.run), enc(ids.runWire)), c.body?.());
    expect(own.status, `owner control (bravo) got ${own.status}: ${own.text.slice(0, 300)}`).toBeLessThan(300);
  }
  if (c.control) await c.control();
  if (c.intact) await c.intact();
  if (c.snapshot) expect(await c.snapshot(), "bravo's state moved under alpha's call").toBe(before);
}

// ── the uncovered-route ratchet ────────────────────────────────────────────

/** The allowlist's length when this suite landed. It may only go DOWN: lower it
 *  in the same PR that covers a route. A route added to the list (instead of
 *  covered) fails here even though the "new route" check would pass. */
const MAX_UNCOVERED = 1441;

describe('ADR 1185 ISO-10 — every by-id route is covered or allowlisted (shrink-only)', () => {
  const allow: string[] = (JSON.parse(readFileSync(ALLOWLIST_FILE, 'utf8')) as { uncovered: string[] }).uncovered;
  /** ADR 1031 P2 — a feature package's own uncovered routes, each with why
   *  (`crossTenantUncoveredRoutes` in its ratchetDeclarations.ts). Outside MAX_UNCOVERED. */
  let featureUncovered: Record<string, string> = {};
  beforeAll(async () => {
    featureUncovered = mergeFeatureDeclarations(await collectFeatureRatchetDeclarations(), 'crossTenantUncoveredRoutes');
  });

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
    const unaccounted = registered.filter((k) => !COVERED.has(k) && !allow.includes(k) && !(k in featureUncovered));
    expect(unaccounted, 'cover these in this suite (preferred) or add them to adr1185-iso10-uncovered-routes.json').toEqual([]);
  });

  it('a covered route is NOT still allowlisted (the list only shrinks)', () => {
    expect(allow.filter((k) => COVERED.has(k)), 'remove these from adr1185-iso10-uncovered-routes.json').toEqual([]);
    expect(Object.keys(featureUncovered).filter((k) => COVERED.has(k)), 'remove these from the feature\'s crossTenantUncoveredRoutes').toEqual([]);
  });

  it('feature-declared uncovered routes exist, are not also host-allowlisted, and say why', () => {
    expect(staleDeclarations(featureUncovered, (k) => registered.includes(k)), 'stale feature entries: the route is gone').toEqual([]);
    expect(Object.keys(featureUncovered).filter((k) => allow.includes(k)), 'listed both in the host allowlist and a feature declaration').toEqual([]);
    expect(reasonlessDeclarations(featureUncovered)).toEqual([]);
  });

  it('the allowlist names only routes that exist, once each, sorted', () => {
    expect(allow.filter((k) => !registered.includes(k)), 'stale entries: the route is gone').toEqual([]);
    expect(new Set(allow).size).toBe(allow.length);
    expect(allow).toEqual([...allow].sort());
  });
});
