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
import { getProductSubscription, __putSubscriptionForTest } from '../src/features/commerce/subscriptions.js';
import { RUN_RECORDS_TOGGLE } from '../src/features/destination-sync/syncRunRecords.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { createApp } from '../src/index.js';
import { definitionVersions, getSettings as getEventDefinitionSettings, saveDefinition } from '../src/features/analytics/eventDefinitions.js';
import { toWireRunId } from '../src/host/v2Ids.js';
import { getSetCookies } from './headerCookies.js';
import { collectFeatureRatchetDeclarations } from './helpers/featureRatchetDeclarations.js';
import { mergeFeatureDeclarations, reasonlessDeclarations, staleDeclarations } from './helpers/featureRatchetSeams.js';
import { bareRunId } from './support/bareRunId.js';
import { generateKeyPairSync } from 'node:crypto';
import { selfSignedCert } from './helpers/selfSignedCert.js';
import { createWorkspace } from '../src/host/accessControlService.js';
import { createWorkspaceSsoConnection, setWorkspaceSsoStatus } from '../src/host/auth/workspaceSso.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createLink } from '../src/features/sharing/sharingService.js';
import { getUser } from '../src/features/users/usersService.js';
import { __readAttachmentForTests } from '../src/host/collabAttachments.js';
import { PROJECTS_CLIENT_PORTAL_TOGGLE } from '../src/features/projects/clientPortal.js';
import { readDesignPolicy } from '../src/host/designPolicy.js';
import { createEntity, createEntityType, updateEntityType } from '../src/host/contentKernel/entitiesService.js';
import { createComponent, publishComponent } from '../src/features/cms/componentService.js';
import { listComponents, listComponentVersions } from '../src/features/cms/componentStore.js';
import { addToRelease, createRelease } from '../src/features/cms/releaseService.js';
import { listReleases } from '../src/features/cms/releaseStore.js';
import { readSiteLook } from '../src/host/siteBrand.js';
import { createPage, getPage, listPages, listVersionSummaries, transitionPage, updatePage } from '../src/features/cms/cmsService.js';
import { getAsset } from '../src/features/media/mediaService.js';
import { createRedirect, listRedirects } from '../src/features/cms/redirectService.js';
import { createFunnel, publishFunnel } from '../src/features/funnels/funnelsService.js';
import { keepVisit, readVisit } from '../src/features/funnels/funnelVisits.js';
import { createDraft as createExperimentDraft } from '../src/features/experiments/experimentsService.js';
import { addPeer as addPriorityPeer } from '../src/features/priority-matrix/federationService.js';
import { createForm, recordSubmission, setFormStatus } from '../src/features/forms/formsService.js';
import type { Storage } from '../src/storage/storage.js';
import { randomUUID } from 'node:crypto';
import { filmTimingHash, performanceEvent, type FilmPerformance } from '../../../contracts/filmPerformance.js';
import { filmPlaybackHash } from '../../../contracts/filmPlayback.js';
import type { FilmSpec } from '../../../contracts/films.js';
import type { RunSweeperDeps } from '../src/host/runDispatchSweeper.js';
import { readClassConfirmation, readNamespaceRetentionState } from '../src/host/retentionClassConfirm.js';
import { buildDataCatalog } from '../src/host/dataCatalog.js';
import { createCollection as createKbCollection, ingestDocument as ingestKbDocument } from '../src/features/kb/kbService.js';
import { listDocuments, listTemplates, listVersions } from '../src/features/documents/documentsService.js';
import { listModels as listTerritoryModels, listTerritories, listTypes as listTerritoryTypes } from '../src/features/territories/entities/territories.js';
import { listRules as listTerritoryRules } from '../src/features/territories/entities/assignment.js';
import { getPolicy as getConsentPolicy, listConsent, recordConsent } from '../src/features/consent/consentService.js';
import { isStrictPurposes, listPurposeVocab } from '../src/features/cdp/purposeVocabService.js';
import { listDsarRequests } from '../src/host/dsarRequestLog.js';
import { getStrategy } from '../src/features/strategy/strategyService.js';
import { getProject } from '../src/features/projects/projectsService.js';
import { getCanvasForTenant } from '../src/host/canvasSurface.js';
import { getBrief } from '../src/features/creative-briefs/creativeBriefsService.js';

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
  libraryAsset: '',
  release: '', releasePage: '', pageLink: '',
  component: '', // ADR 1365 — bravo's published page component
  contact: '', // CRM-03 (ADR 1275) — bravo's contact, for its campaign touches
  emailCampaign: '', // LIF-02 (ADR 1257) — bravo's email campaign, for the schedule routes
  funnel: '',
  funnelSlug: '',
  keptFunnel: '', // FUN-03 P5 (ADR 1326 D2) — bravo's published funnel holding a kept visit
  keptSlug: '',
  cloneFunnel: '', // FUN-10 — bravo's funnel, for the clone route
  experiment: '', // EXP-05 — bravo's draft experiment on bravo's page
  kbRefreshCollection: '', // KNO-02 — bravo's knowledge collection and a document in it, for the refresh route
  kbDoc: '',
  clientNote: '', // a curated note in bravo's org memory (AGT-15)
  coupon: '', // bravo's commerce coupon (COM-01)
  productSub: 'psub:iso10-bravo', // bravo's product subscription with an erasure waiting (COM-06)
  eventDef: '', // bravo's event definition name key (ANL-01)
  webhook: '', // a webhook of bravo's that names no registrant (ADR 0755)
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
  page: '', // PAG-07 (ADR 1280) — bravo's published post and its one stored version, for the rollback route
  pageVersion: '',
  redirect: '', // PAG-08 (ADR-1315) — bravo's path redirect
  filmCanvas: '', // bravo's film canvas in that org (#6550 reviewed playback)
  brand: '', // BRD-05 — bravo's brand; the marker is its name and its one banned phrase
  pmList: '', pmIdea: '', pmSession: '', pmPeer: '', // ISO-10 priority matrix — bravo's list, an idea in it, a planning session and a federation peer
  dsync: '', // ADR 1268 — bravo's destination sync; its one run row's cursor carries the marker
  filmRev: '', // its saved revision
  filmTake: '', // bravo's saved rehearsal take
  filmReviewHash: '', // the review hash bravo approved against
  playback: '', // bravo's approved playback
  kbCollection: '', // bravo's knowledge collection in that org (ADR 1250)
  kbDocument: '', // its one document, filed and tagged with the marker
  doc: '', // ISO-10 documents — bravo's document, one version of it, and a template
  docVersion: '',
  docTemplate: '',
  terrModel: '', // ISO-10 territories — bravo's model, a territory in it, and a rule
  territory: '',
  terrRule: '',
  strategy: '', // ISO-10 strategy — bravo's org-scoped strategy
  project: '', // ISO-10 projects — bravo's project (seeded for the ADR 1197 grant)
  notebook: '', // ISO-10 notebooks — bravo's research notebook
  cbrief: '', // ISO-10 creative briefs — bravo's brief in bravo's client org
  canvasBy: {} as Record<string, string>, // ISO-10 canvas editors — bravo's canvas per feature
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
  // ADR 1370 D2 — a library asset, whose smaller copies are written by id.
  const lib = await bravo('POST', `/host/openwop-app/media/orgs/${enc(ids.org)}/assets`, { contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', contentType: 'image/png', name: `lib-${SECRET}.png` });
  expect(lib.status, lib.text).toBe(201);
  ids.libraryAsset = String(lib.json?.assetId);
  // ADR 1250 — bravo's knowledge document; the folder and the tag carry the marker.
  const kc = await bravo('POST', `/host/openwop-app/kb/orgs/${enc(bOrgId)}/collections`, { name: `kb ${SECRET}` });
  expect(kc.status, kc.text).toBe(201);
  ids.kbCollection = String(kc.json?.collectionId);
  const kd = await bravo('POST', `/host/openwop-app/kb/orgs/${enc(bOrgId)}/collections/${enc(ids.kbCollection)}/documents`, { title: 'doc', text: `text ${SECRET}`, folder: SECRET, tags: { product: [SECRET] } });
  expect(kd.status, kd.text).toBe(201);
  ids.kbDocument = String(kd.json?.documentId);
  const bProject = await bravo('POST', '/host/openwop-app/projects', { orgId: bOrgId, name: `project ${SECRET}` });
  expect(bProject.status, bProject.text).toBeLessThan(300);
  ids.project = String(bProject.json?.id);
  // Bravo's research notebook (a `facet:'notebook'` project with its KB collection).
  // The notebooks toggle is default OFF, so it is turned on for this app.
  { const d = getToggleDefault('notebooks'); if (!d) throw new Error('no toggle notebooks'); await saveConfig({ ...d, status: 'on' }, 'test'); }
  const bNotebook = await bravo('POST', '/host/openwop-app/notebooks', { orgId: bOrgId, name: `notebook ${SECRET}` });
  expect(bNotebook.status, bNotebook.text).toBe(201);
  ids.notebook = String((bNotebook.json?.notebook as { id?: string } | undefined)?.id);
  // Bravo's creative brief (the creative-briefs toggle is default OFF).
  { const d = getToggleDefault('creative-briefs'); if (!d) throw new Error('no toggle creative-briefs'); await saveConfig({ ...d, status: 'on' }, 'test'); }
  const bBrief = await bravo('POST', `/host/openwop-app/creative-briefs/orgs/${enc(bOrgId)}/briefs`, { title: `brief ${SECRET}`, sceneDescription: 'a lamp on a desk' });
  expect(bBrief.status, bBrief.text).toBe(201);
  ids.cbrief = String(bBrief.json?.briefId);
  // One bravo canvas per shared canvas-editor feature (each toggle is turned on here).
  for (const f of CANVAS_EDITOR_FEATURES) {
    const d = getToggleDefault(f); if (!d) throw new Error(`no toggle ${f}`); await saveConfig({ ...d, status: 'on' }, 'test');
    const c = await bravo('POST', `/host/openwop-app/${f}/orgs/${enc(bOrgId)}/canvases`, { name: `bravo ${SECRET}` });
    expect(c.status, `${f}: ${c.text}`).toBe(201);
    ids.canvasBy[f] = String(c.json?.canvasId ?? (c.json?.canvas as { canvasId?: string } | undefined)?.canvasId);
  }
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
  ids.page = post.pageId;
  ids.pageVersion = (await listVersionSummaries(T_B, ids.org, post.pageId))[0]!.versionId;
  // ADR 1366 — a release of bravo's, holding a page that is not live yet.
  const releasesOn = getToggleDefault('cms-site-releases');
  if (releasesOn) await saveConfig({ ...releasesOn, status: 'on' }, 'test');
  const upcoming = await createPage({ tenantId: T_B, orgId: ids.org, title: `${SECRET} upcoming`, slug: 'iso10-upcoming', sections: [], createdBy: 'bravo' });
  ids.releasePage = upcoming.pageId;
  ids.release = (await createRelease(T_B, ids.org, { name: `${SECRET} launch` }, 'user:iso10')).releaseId;
  await addToRelease(T_B, ids.org, ids.release, { pageId: upcoming.pageId }, 'user:iso10');
  // ADR 1367 — a published type of bravo's that its owner never opened to the public.
  await createEntityType({ tenantId: T_B, name: 'iso10private', displayName: 'Private', fields: [{ key: 'name', label: 'Name', type: 'string', required: true }], createdBy: 'bravo' });
  await updateEntityType({ tenantId: T_B, name: 'iso10private', patch: { status: 'published' }, actor: 'bravo' });
  await createEntity({ tenantId: T_B, typeName: 'iso10private', values: { name: SECRET }, createdBy: 'bravo' });
  // ADR 1366 D4 — bravo's link to one page. It opens that page, and never the site with a release in it.
  ids.pageLink = (await createLink(T_B, ids.org, 'user:iso10', { resourceType: 'cms_page', resourceId: post.pageId }, { lane: 'visitor', why: 'the fixture has no member to share as' })).token;
  // ADR 1365 — a component of bravo's, published once.
  const assistantOn = getToggleDefault('cms-page-assistant');
  if (assistantOn) await saveConfig({ ...assistantOn, status: 'on' }, 'test');
  const componentsOn = getToggleDefault('cms-components');
  if (componentsOn) await saveConfig({ ...componentsOn, status: 'on' }, 'test');
  const designer = { userId: 'user:iso10', mayDesign: async () => true };
  const card = await createComponent(T_B, ids.org, { name: `${SECRET} card`, design: CARD }, designer);
  ids.component = card.componentId;
  await publishComponent(T_B, ids.org, card.componentId, card.revision, designer);
  ids.redirect = (await createRedirect({ tenantId: T_B, orgId: ids.org, createdBy: 'bravo', approvalGateOn: false, fromPath: `/${SECRET}`, target: { page: post.pageId } })).redirectId;
  shellFile = join(mkdtempSync(join(tmpdir(), 'iso10-blog-')), 'shell.html');
  writeFileSync(shellFile, SHELL);
  // Bravo's campaign (ADR 1154 D8): the campaign toggles are default OFF, so turn
  // them on for this app; the owner control below proves the routes answer.
  for (const id of ['campaign-orchestration', 'campaign-brief', 'campaign-autopilot', 'campaign-ops', 'campaign-studio', 'campaign-intel']) {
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
  // PLT-01 (ADR 1278) — bravo's org registered as a client, so the setup read's
  // owner control answers 200 and alpha's 404 is a refusal, not a missing client.
  const bClient = await bravo('POST', '/host/openwop-app/campaign-ops/clients', { name: `client ${SECRET}`, orgId: bOrgId });
  expect([200, 201], bClient.text).toContain(bClient.status);
  // LIF-02 (ADR 1257) — bravo's email campaign, for the schedule routes.
  for (const id of ['crm', 'email']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  const etpl = await bravo('POST', `/host/openwop-app/email/orgs/${enc(bOrgId)}/templates`, { name: `bravo ${SECRET}`, subject: SECRET, body: SECRET });
  expect(etpl.status, etpl.text).toBe(201);
  const ecmp = await bravo('POST', `/host/openwop-app/email/orgs/${enc(bOrgId)}/campaigns`, { templateId: String(etpl.json?.templateId) });
  expect(ecmp.status, ecmp.text).toBe(201);
  ids.emailCampaign = String(ecmp.json?.campaignId);
  // CRM-03 (ADR 1275) — bravo's contact (the marker in its name), for its touches.
  const ctc = await bravo('POST', '/host/openwop-app/crm/contacts', { name: `bravo ${SECRET}`, email: 'bravo-touches@example.com' });
  expect(ctc.status, ctc.text).toBe(201);
  ids.contact = String(ctc.json?.contactId);
  // ADR 1246 D7 — bravo's brief, for the autosaved-draft routes.
  const brf = await bravo('POST', '/host/openwop-app/campaign-brief/briefs', { orgId: bOrgId, name: `brief ${SECRET}`, productName: SECRET });
  expect(brf.status, brf.text).toBe(201);
  ids.brief = String((brf.json?.brief as { id?: string } | undefined)?.id);

  // ADR-1345 — a workspace with its own sign-on, turned on; the feature switch stays off.
  const ssoWs = await createWorkspace({ name: `sso ${SECRET}`, ownerSubject: 'bravo' });
  const ssoRow = await createWorkspaceSsoConnection(ssoWs.tenantId, 'bravo', {
    displayName: `sso ${SECRET}`,
    saml: { ssoUrl: 'https://idp.iso10.test/sso', idpEntityId: 'https://idp.iso10.test/entity', certs: [selfSignedCert(generateKeyPairSync('rsa', { modulusLength: 2048 }))] },
  });
  await setWorkspaceSsoStatus(ssoWs.tenantId, 'bravo', 'on');
  ssoConnection = ssoRow.connectionId;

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
  const bravoFunnel = await createFunnel({ tenantId: T_B, orgId: bOrgId, createdBy: 'bravo', name: `bravo ${SECRET}`, steps: [{ kind: 'landing', pageId: post.pageId, name: SECRET }] });
  ids.funnel = bravoFunnel.funnelId;
  ids.funnelSlug = bravoFunnel.slug;
  // FUN-03 P5 — a visitor's kept place in a PUBLISHED funnel of bravo's (a draft one
  // is refused before the visit is read), for the public "start again" route.
  const kept = await createFunnel({ tenantId: T_B, orgId: bOrgId, createdBy: 'bravo', name: 'bravo kept', steps: [{ kind: 'landing', pageId: post.pageId, name: 'kept' }] });
  const live = await publishFunnel(T_B, bOrgId, kept.funnelId);
  if (live?.status !== 'published') throw new Error('iso10: the kept-visit funnel did not publish');
  ids.keptFunnel = live.funnelId;
  ids.keptSlug = live.slug;
  await keepVisit(T_B, live, BRAVO_VISIT, { stepId: live.steps[0]!.stepId });
  // COM-01 — bravo's coupon, switched on.
  ids.eventDef = (await saveDefinition(T_B, ids.org, { name: 'bravo-signup', category: 'form', props: [{ name: 'plan', type: 'string', required: true }], expectedVersion: 0 }, 'bravo')).nameKey;
  ids.coupon = (await createCoupon({ tenantId: T_B, orgId: bOrgId, code: 'BRAVO10', type: 'percentage', value: 10, actor: 'bravo' })).couponId;
  await __putSubscriptionForTest({ subscriptionId: ids.productSub, tenantId: T_B, orgId: bOrgId, productId: SECRET, interval: 'monthly', unitPrice: 1, currency: 'USD', status: 'active', paymentMode: 'live', stripeSubscriptionId: 'sub_iso10', erasureOwed: ['h'], nextOrderAt: '2030-01-01T00:00:00.000Z', createdBy: 'bravo', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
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
  // ISO-10 priority matrix — bravo's list (its name carries the marker), one idea, a
  // planning session over it, and a federation peer. Every list route loads the list
  // under the caller's tenant first, so alpha's 404 is that load.
  {
    const d = getToggleDefault('priority-matrix');
    if (!d) throw new Error('no toggle priority-matrix');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const pmList = await bravo('POST', '/host/openwop-app/priority-matrix/lists', { orgId: bOrgId, name: `bravo ${SECRET}` });
  expect(pmList.status, pmList.text).toBe(201);
  ids.pmList = String(pmList.json?.id);
  const pmIdea = await bravo('POST', `/host/openwop-app/priority-matrix/lists/${enc(ids.pmList)}/ideas`, { title: `idea ${SECRET}` });
  expect(pmIdea.status, pmIdea.text).toBe(201);
  ids.pmIdea = String(pmIdea.json?.id);
  const pmSession = await bravo('POST', `/host/openwop-app/priority-matrix/lists/${enc(ids.pmList)}/sessions`, { mode: 'top-n', n: 1 });
  expect(pmSession.status, pmSession.text).toBe(201);
  ids.pmSession = String(pmSession.json?.id);
  ids.pmPeer = (await addPriorityPeer(T_B, 'bravo', { label: `peer ${SECRET}`, baseUrl: 'https://peer.example.com' })).id;
  // ISO-10 documents — bravo's document (its title carries the marker), one version
  // of it, and a template. Every org route authorizes the org first, so alpha naming
  // bravo's org is refused before any row is read or written.
  {
    const d = getToggleDefault('documents');
    if (!d) throw new Error('no toggle documents');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const dDoc = await bravo('POST', `/host/openwop-app/documents/orgs/${enc(bOrgId)}/documents`, { title: `doc ${SECRET}`, kind: 'doc', format: 'markdown' });
  expect(dDoc.status, dDoc.text).toBe(201);
  ids.doc = String(dDoc.json?.documentId);
  const dVer = await bravo('POST', `/host/openwop-app/documents/orgs/${enc(bOrgId)}/documents/${enc(ids.doc)}/versions`, { content: `body ${SECRET}` });
  expect(dVer.status, dVer.text).toBe(201);
  ids.docVersion = String(dVer.json?.versionId);
  const dTpl = await bravo('POST', `/host/openwop-app/documents/orgs/${enc(bOrgId)}/templates`, { name: `template ${SECRET}`, kind: 'doc', promptBody: `prompt ${SECRET}` });
  expect(dTpl.status, dTpl.text).toBe(201);
  ids.docTemplate = String(dTpl.json?.templateId);
  // ISO-10 territories — bravo's model (its name carries the marker), one territory in
  // it, and one rule. Every route authorizes the org first, so alpha naming bravo's
  // org is refused before the model is loaded.
  {
    const d = getToggleDefault('territories');
    if (!d) throw new Error('no toggle territories');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const tM = await bravo('POST', `/host/openwop-app/territories/orgs/${enc(bOrgId)}/models`, { name: `model ${SECRET}` });
  expect(tM.status, tM.text).toBe(201);
  ids.terrModel = String(tM.json?.modelId);
  const tT = await bravo('POST', `/host/openwop-app/territories/orgs/${enc(bOrgId)}/models/${enc(ids.terrModel)}/territories`, { name: `west ${SECRET}` });
  expect(tT.status, tT.text).toBe(201);
  ids.territory = String(tT.json?.territoryId);
  const tR = await bravo('POST', `/host/openwop-app/territories/orgs/${enc(bOrgId)}/models/${enc(ids.terrModel)}/rules`, { territoryId: ids.territory, target: 'deal', filter: { field: 'owner', op: 'eq', value: 'bravo' } });
  expect(tR.status, tR.text).toBe(201);
  ids.terrRule = String(tR.json?.ruleId);
  // ISO-10 consent — one consent record of bravo's (the service writes it; the routes
  // that write records are the public door). Every org route authorizes the org first.
  {
    const d = getToggleDefault('consent');
    if (!d) throw new Error('no toggle consent');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  await recordConsent({ tenantId: T_B, subjectKey: CONSENT_SUBJECT, categories: { marketing: true }, source: 'test', legalBasis: 'consent' });
  // ISO-10 strategy — bravo's org-scoped strategy (its title carries the marker). Every
  // by-id route loads the strategy under the caller's tenant first.
  {
    const d = getToggleDefault('strategy');
    if (!d) throw new Error('no toggle strategy');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const st = await bravo('POST', '/host/openwop-app/strategy', { orgId: bOrgId, title: `strategy ${SECRET}`, scope: 'org' });
  expect(st.status, st.text).toBe(201);
  ids.strategy = String(st.json?.id);
  // ADR 0755 — a webhook stored before its registrant was recorded.
  ids.webhook = 'wh-unknown-registrant-0755';
  await appStorage!.insertWebhook({ subscriptionId: ids.webhook, tenantId: T_B, url: 'https://hooks.example.com/in', events: ['run.completed'], secret: SECRET, createdAt: new Date().toISOString() });
  // ADR 1268 — bravo's destination sync and one run row (an advance, through the real route;
  // the cursor carries the marker). The run-history sub-flag is default OFF, so turn it on.
  for (const id of ['cdp', 'destination-sync', RUN_RECORDS_TOGGLE, 'operations']) {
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
  // CRM-03 (ADR 1275) — a contact's campaign touches: alpha naming bravo's contact is
  // the same 404 as a missing one; bravo's own read answers.
  { routes: ['GET /host/openwop-app/crm/contacts/:contactId/touches'], method: 'GET', path: () => `${H}/crm/contacts/${enc(ids.contact)}/touches`, refuse: NF, ownerOk: true },
  // FRM-05 (ADR 1323 D5) — a contact's new details from forms: alpha naming bravo's
  // contact is the same 404 as a missing one, for the read and for accept/dismiss.
  { routes: ['GET /host/openwop-app/crm/contacts/:contactId/form-suggestions'], method: 'GET', path: () => `${H}/crm/contacts/${enc(ids.contact)}/form-suggestions`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/crm/contacts/:contactId/form-suggestions'], method: 'POST', path: () => `${H}/crm/contacts/${enc(ids.contact)}/form-suggestions`,
    body: () => ({ submissionId: 'sub-any', dismiss: true }), refuse: NF, snapshot: () => reads([`${H}/crm/contacts/${enc(ids.contact)}`]) },
  // CMP-06 (ADR 1274 D2) — the core message written by hand: the update's refusal,
  // and bravo's brief keeps having no core message.
  { routes: ['PUT /host/openwop-app/campaign-brief/briefs/:briefId/kernel'], method: 'PUT', path: () => `${H}/campaign-brief/briefs/${enc(ids.brief)}/kernel`,
    body: () => ({ kernel: { headline: 'alpha', supportingStatement: 's', proofPoints: ['p'], primaryCta: 'c', tone: 't' }, expectedVersion: 1, expectedKernelAt: null }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-brief/briefs/${enc(ids.brief)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
      expect(r.text).not.toContain('"headline":"alpha"');
    } },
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
  // ADR-1347 D2 — a verdict on another workspace's copy: refused, and no line lands in bravo's bank.
  { routes: ['POST /host/openwop-app/campaign-brief/orgs/:orgId/hooks/verdicts'], method: 'POST', path: () => `${H}/campaign-brief/orgs/${enc(ids.org)}/hooks/verdicts`,
    body: () => ({ items: [{ text: 'alpha verdict', verdict: 'reject', reasonCode: 'off_brand' }] }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-brief/hooks?orgId=${enc(ids.org)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).not.toContain('alpha verdict');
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
  // ADR 1310 D8 — the same file with its images as a zip, and the "it imported" report: the same refusal as the campaign.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/ad-upload-images'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/ad-upload-images`, refuse: NF },
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/ad-upload/:platform/zip'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/ad-upload/meta/zip?finalUrl=https%3A%2F%2Fa.example%2F`, refuse: NF },
  { routes: ['POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/ad-upload/:platform/import-report'], method: 'POST', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/ad-upload/meta/import-report`, body: () => ({}), refuse: NF },
  // GEN-04 — the personas a draft can be written for: the same refusal as the campaign.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/personas'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/personas`, refuse: NF, ownerOk: true },
  // GEN-05 — a channel draft's recorded checks: the same refusal as the campaign.
  // LIF-02 (ADR 1257) — the email schedule routes: bravo's client org and campaign.
  // ADR 1343 D3/D4 (ANL-12): customer cohorts read the org's orders, contacts and touches.
  { routes: ['GET /host/openwop-app/campaign-intel/orgs/:orgId/cohorts'], method: 'GET', path: () => `${H}/campaign-intel/orgs/${enc(ids.org)}/cohorts`, refuse: [403], note: 'campaign-intel guard: 403 for any org without workspace:read, existing or not (no existence oracle)', ownerOk: true },
  { routes: ['GET /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule'], method: 'GET', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule`, refuse: NF, ownerOk: true },
  // ADR 0955 D9 (LIF-13): setting or clearing a broadcast test on a campaign.
  { routes: ['PUT /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/test'], method: 'PUT', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/test`, body: () => ({ test: null }), refuse: NF },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule`, body: () => ({ at: '2027-01-05T14:00:00Z' }), refuse: NF },
  { routes: ['DELETE /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule'], method: 'DELETE', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule`, refuse: NF },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule/hold'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule/hold`, body: () => ({}), refuse: NF },
  { routes: ['POST /host/openwop-app/email/orgs/:orgId/campaigns/:campaignId/schedule/resume'], method: 'POST', path: () => `${H}/email/orgs/${enc(ids.org)}/campaigns/${enc(ids.emailCampaign)}/schedule/resume`, body: () => ({}), refuse: NF },
  // ADR 1256 P4 — who a send reaches, and how many not-assigned contacts it left out.
  // ADR 0955 D12 (LIF-07): the sender-domain check reads the org's settings and its provider connection.
  { routes: ['GET /host/openwop-app/email/orgs/:orgId/domain-auth'], method: 'GET', path: () => `${H}/email/orgs/${enc(ids.org)}/domain-auth`, refuse: NF, ownerOk: true },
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
  // GEN-02 (ADR 1347 P6) — a search article: listing, starting the keyword brief
  // and starting the draft all take the same refusal as the campaign, and starting
  // either leaves the campaign and its runs list untouched.
  { routes: ['GET /host/openwop-app/campaign-orchestration/campaigns/:campaignId/search-articles'], method: 'GET', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/search-articles`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/search-articles'], method: 'POST', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/search-articles`, body: () => ({ topic: 'alpha topic' }), refuse: NF,
    intact: async () => {
      const r = await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`);
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(SECRET);
    },
    snapshot: campaignState },
  { routes: ['POST /host/openwop-app/campaign-orchestration/campaigns/:campaignId/search-articles/:briefRunId/draft'], method: 'POST', path: () => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}/search-articles/iso10-brief-run/draft`, body: () => ({}), refuse: NF,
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
/** ADR 1285 — bravo still reads its document, which carries no restriction or brand. */
const kbAccessIntact = async (): Promise<void> => {
  const d = await bravo('GET', `${KB_DOCS()}/${enc(ids.kbDocument)}`);
  expect(d.status, d.text).toBe(200);
  expect([d.json?.restrictedTo, d.json?.brands], 'alpha must not have restricted or re-branded bravo\'s document').toEqual([undefined, undefined]);
  const c = await bravo('GET', `${H}/kb/orgs/${enc(ids.org)}/collections/${enc(ids.kbCollection)}`);
  expect(c.status, c.text).toBe(200);
  const col = (c.json?.collection ?? c.json) as { restrictedTo?: unknown; brands?: unknown } | undefined;
  expect([col?.restrictedTo, col?.brands], 'alpha must not have restricted or re-branded bravo\'s collection').toEqual([undefined, undefined]);
};
const KB_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId'], method: 'PATCH', path: () => `${KB_DOCS()}/${enc(ids.kbDocument)}`,
    body: () => ({ folder: 'injected', tags: { product: [] } }), refuse: NF, snapshot: kbLabels, refusedBy: filmOrgWall },
  { routes: ['POST /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/labels'], method: 'POST', path: () => `${KB_DOCS()}/labels`,
    body: () => ({ documentIds: [ids.kbDocument], folder: null, addTags: { product: ['injected'] } }), refuse: NF, snapshot: kbLabels, refusedBy: filmOrgWall },
  // ADR 1285 (KNO-13) — who may read, and which brands. Alpha may neither list bravo's
  // roles and brands nor restrict, or re-brand, bravo's collection or document: the org
  // wall refuses before either is read, and bravo's rows are unchanged.
  { routes: ['GET /host/openwop-app/kb/orgs/:orgId/access-options'], method: 'GET', path: () => `${H}/kb/orgs/${enc(ids.org)}/access-options`, refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
  // ADR 1309 D2 — the whole-library search: the org wall refuses before any collection is read.
  { routes: ['POST /host/openwop-app/kb/orgs/:orgId/search'], method: 'POST', path: () => `${H}/kb/orgs/${enc(ids.org)}/search`, body: () => ({ query: SECRET }), refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
  { routes: ['PUT /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/access'], method: 'PUT', path: () => `${H}/kb/orgs/${enc(ids.org)}/collections/${enc(ids.kbCollection)}/access`,
    body: () => ({ restrictedTo: [] }), refuse: NF, refusedBy: filmOrgWall, intact: kbAccessIntact },
  { routes: ['PUT /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/brands'], method: 'PUT', path: () => `${H}/kb/orgs/${enc(ids.org)}/collections/${enc(ids.kbCollection)}/brands`,
    body: () => ({ brands: null }), refuse: NF, refusedBy: filmOrgWall, intact: kbAccessIntact },
  { routes: ['PUT /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/access'], method: 'PUT', path: () => `${KB_DOCS()}/${enc(ids.kbDocument)}/access`,
    body: () => ({ restrictedTo: [] }), refuse: NF, refusedBy: filmOrgWall, intact: kbAccessIntact },
  { routes: ['PUT /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/brands'], method: 'PUT', path: () => `${KB_DOCS()}/${enc(ids.kbDocument)}/brands`,
    body: () => ({ brands: null }), refuse: NF, refusedBy: filmOrgWall, intact: kbAccessIntact },
  // KNO-06 (ADR 1286) — one passage of bravo's document: alpha gets the org wall, bravo reads it.
  { routes: ['GET /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/passages/:chunkIndex'], method: 'GET', path: () => `${KB_DOCS()}/${enc(ids.kbDocument)}/passages/0`,
    refuse: NF, ownerOk: true, refusedBy: filmOrgWall },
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
  // FRM-11 A1 — whose email copy of a new response will not be sent: a read of the
  // org's members, behind the org wall like the form it names.
  { routes: ['GET /host/openwop-app/forms/orgs/:orgId/forms/:formId/alert-email'], method: 'GET', path: () => `${H}/forms/orgs/${enc(ids.org)}/forms/${enc(ids.form)}/alert-email`, refuse: NF, ownerOk: true,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Organization not found.'); } },
];

/** FUN-12 — a funnel's reads by id: the funnel, its stats, and its test run. Each
 *  answers bravo (the marker is in the funnel's name and its step) and 404s alpha. */
const FUNNEL = (suffix = ''): string => `${H}/funnels/orgs/${enc(ids.org)}/funnels/${enc(ids.funnel)}${suffix}`;
const BRAVO_VISIT = { subject: 'iso10-bravo-visitor', visitorKey: 'iso10-bravo-visitor' };
const FUNNEL_CASES: Case[] = [
  // FUN-03 P6b (ADR 1326) — bravo's funnel drawn as a page on bravo's own domain.
  // Each door answers only on the org's bound custom domain, so alpha on the
  // platform origin gets the doors' one 404 before bravo's funnel is read.
  ...([
    ['GET', '/prerender'], ['GET', '/prerender-next'], ['GET', '/prerender/0'], ['POST', '/prerender'], ['POST', '/prerender/0'],
  ] as const).map(([method, tail]): Case => ({
    routes: [`${method} /host/openwop-app/public/:orgId/funnels/:slug${tail === '/prerender/0' ? '/prerender/:stepIx' : tail}`], method,
    path: () => `${H}/public/${enc(ids.org)}/funnels/${enc(ids.funnelSlug)}${tail}`, ...(method === 'POST' ? { body: () => ({ f_name: 'alpha' }) } : {}), refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Not found.'); expect(r.text).not.toContain(SECRET); },
  })),
  // FUN-03 P5 (ADR 1326 D2) — "start again" on bravo's funnel, sent by alpha with
  // alpha's own visitor key: nothing of bravo's visitor goes.
  // The funnel is live, so alpha's call reaches the visit check (204, the route's one
  // answer) and must leave bravo's visitor's place. Non-vacuity: the key that kept
  // it does remove it through the same door.
  { routes: ['DELETE /host/openwop-app/public/:orgId/funnels/:slug/visit'], method: 'DELETE',
    path: () => `${H}/public/${enc(ids.org)}/funnels/${enc(ids.keptSlug)}/visit?vk=iso10-alpha-visitor`, refuse: [204],
    intact: async () => {
      expect(await readVisit(T_B, ids.keptFunnel, BRAVO_VISIT)).not.toBeNull();
      const own = await alpha('DELETE', `${H}/public/${enc(ids.org)}/funnels/${enc(ids.keptSlug)}/visit?vk=${BRAVO_VISIT.visitorKey}`);
      expect(own.status, own.text).toBe(204);
      expect(await readVisit(T_B, ids.keptFunnel, BRAVO_VISIT)).toBeNull();
    } },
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
  // ADR 1291 (BRD-02) — rule import and review on bravo's brand. Every one loads the
  // brand first (the same uniform 404), so alpha neither spends bravo's AI on an import
  // nor decides a proposal; bravo's brand and its proposal list stay as they were.
  { routes: ['GET /host/openwop-app/brand/brands/:brandId/proposals'], method: 'GET', path: () => BRAND('/proposals'), refuse: NF, ownerOk: true,
    refusedBy: (r) => { expect(r.json?.proposals, r.text).toBeUndefined(); } },
  { routes: ['POST /host/openwop-app/brand/brands/:brandId/import'], method: 'POST', path: () => BRAND('/import'), body: () => ({ url: 'https://example.test/' }), refuse: NF,
    snapshot: async () => (await bravo('GET', BRAND('/proposals'))).text },
  { routes: ['POST /host/openwop-app/brand/brands/:brandId/proposals/:proposalId/accept'], method: 'POST', path: () => BRAND('/proposals/bprop:none/accept'), refuse: NF,
    intact: async () => { expect((await bravo('GET', BRAND())).text).toContain(SECRET); },
    snapshot: async () => (await bravo('GET', BRAND())).text },
  { routes: ['POST /host/openwop-app/brand/brands/:brandId/proposals/:proposalId/reject'], method: 'POST', path: () => BRAND('/proposals/bprop:none/reject'), refuse: NF,
    snapshot: async () => (await bravo('GET', BRAND('/proposals'))).text },
];

/** FUN-10 — cloning bravo's funnel as alpha: refused, and bravo's funnel list (which a
 *  copy would join) is the same before and after. */
const FUNNEL_LIST = (): string => `${H}/funnels/orgs/${enc(ids.org)}/funnels`;
const FUNNEL_CLONE_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/funnels/orgs/:orgId/funnels/:funnelId/clone'], method: 'POST', path: () => `${FUNNEL_LIST()}/${enc(ids.cloneFunnel)}/clone`, refuse: NF,
    intact: async () => { expect(((await bravo('GET', FUNNEL_LIST())).json?.funnels as Array<{ slug?: string }> | undefined)?.map((f) => f.slug)).toContain('iso10-clone-me'); },
    snapshot: () => reads([FUNNEL_LIST()]) },
];

/** FUN-05 (ADR 1277) — the funnel template gallery is static, but it is a read of an
 *  org, and creating from a template writes pages and a funnel into one: alpha naming
 *  bravo's org is refused, and bravo's funnel list is the same before and after. */
const FUNNEL_TEMPLATE_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/funnels/orgs/:orgId/templates'], method: 'GET', path: () => `${H}/funnels/orgs/${enc(ids.org)}/templates`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/funnels/orgs/:orgId/funnels/from-template'], method: 'POST', path: () => `${FUNNEL_LIST()}/from-template`,
    body: () => ({ templateId: 'consultation', name: 'alpha was here' }), refuse: NF,
    intact: async () => { expect(((await bravo('GET', FUNNEL_LIST())).json?.funnels as Array<{ name?: string }> | undefined)?.map((f) => f.name)).not.toContain('alpha was here'); },
    snapshot: () => reads([FUNNEL_LIST()]) },
];

/** KNO-02 — refreshing bravo's knowledge document as alpha: refused, and the document
 *  reads the same to bravo before and after. */
const KB_DOC = (): string => `${H}/kb/orgs/${enc(ids.org)}/collections/${enc(ids.kbRefreshCollection)}/documents/${enc(ids.kbDoc)}`;
// ADR 1283 (KNO-03) — the structure read and the corrections write name an org, a
// collection and a document; alpha naming bravo's is refused before the document is
// read, and bravo's text is unchanged.
const KB_CORRECTION_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/structure'], method: 'GET', path: () => `${KB_DOC()}/structure`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/kb/orgs/:orgId/collections/:collectionId/documents/:documentId/corrections'], method: 'POST', path: () => `${KB_DOC()}/corrections`,
    body: () => ({ edits: [{ find: SECRET, replace: 'alpha was here' }], expectedRevision: 1 }), refuse: NF, snapshot: () => reads([KB_DOC()]) },
];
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

// PAG-12 (ADR-1316) — the pre-publish checks of a page. Alpha naming bravo's org and page
// is told there is no such organization, runs nothing, and leaves no result on the page.
const PAGE_CHECK_CASES: Case[] = (['GET', 'POST'] as const).map((method) => ({
  routes: [`${method} /host/openwop-app/publishing/orgs/:orgId/pages/:pageId/checks`], method,
  path: () => `${H}/publishing/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/checks`, ...(method === 'POST' ? { body: () => ({}) } : { ownerOk: true }), refuse: NF,
  refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Organization not found.'); },
  intact: async () => { expect((await getPage(T_B, ids.org, ids.page))?.checks).toBeUndefined(); },
}));

/** Campaign Studio PAG-06 — the template library is static, but it is an editor
 *  read of an org: alpha asking through bravo's org is refused like any other. */
const CMS_TEMPLATE_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/page-templates'], method: 'GET', path: () => `${H}/cms/orgs/${enc(ids.org)}/page-templates`, refuse: NF, ownerOk: true },
];

// Campaign Studio PLT-01 (ADR 1278) — the client setup read and its live check.
// Alpha naming bravo's client is told there is no such client; the live check runs
// nothing for bravo (it would otherwise ask DNS and probe bravo's connections).
const CLIENT_SETUP_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/campaign-ops/clients/:orgId/setup'], method: 'GET', path: () => `${H}/campaign-ops/clients/${enc(ids.org)}/setup`, refuse: NF, ownerOk: true,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Client not found.'); } },
  { routes: ['POST /host/openwop-app/campaign-ops/clients/:orgId/setup/check'], method: 'POST', path: () => `${H}/campaign-ops/clients/${enc(ids.org)}/setup/check`, body: () => ({}), refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Client not found.'); } },
];

// Pausing and resuming a client report's schedule: no such client, before any report is read.
const CLIENT_REPORT_SCHEDULE_CASES: Case[] = (['pause', 'resume'] as const).map((action) => ({
  routes: [`POST /host/openwop-app/campaign-ops/clients/:orgId/report-definitions/:definitionId/schedule/${action}`], method: 'POST',
  path: () => `${H}/campaign-ops/clients/${enc(ids.org)}/report-definitions/rdef_any/schedule/${action}`, body: () => ({}), refuse: NF,
  refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Client not found.'); },
}));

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

// PAG-07 (ADR 1280) — a stay-live rollback names an org, a page and a version. Alpha
// naming bravo's is refused, and bravo's live page does not move. ADR 1356 adds the
// two draft routes: no draft of bravo's page appears, and its live page does not move.
const CMS_ROLLBACK_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/rollback/:versionId'], method: 'POST',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/rollback/${enc(ids.pageVersion)}`, body: () => ({}), refuse: NF,
    snapshot: async () => {
      const pg = await getPage(T_B, ids.org, ids.page);
      expect(pg?.status).toBe('published');
      return JSON.stringify({ version: pg?.version, status: pg?.status, sections: pg?.sections });
    } },
  // ADR 1368 — what the assistant suggested for bravo's page, and deciding on it.
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/pages/:pageId/proposals'], method: 'GET',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/proposals`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/proposals/:proposalId/decide'], method: 'POST',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/proposals/x/decide`, body: () => ({ accept: ['c1'] }), refuse: NF },
  // ADR 1356 — opening a draft of bravo's live page, or publishing a draft into it.
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/draft'], method: 'POST',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/draft`, body: () => ({}), refuse: NF,
    snapshot: async () => JSON.stringify({ draft: await getPage(T_B, ids.org, `${ids.page}~draft`), live: (await getPage(T_B, ids.org, ids.page))?.version }) },
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/keep-draft'], method: 'POST',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/keep-draft`, body: () => ({ liveVersion: 1 }), refuse: NF,
    snapshot: async () => JSON.stringify(await getPage(T_B, ids.org, ids.page)) },
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/publish-draft'], method: 'POST',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/publish-draft`, body: () => ({}), refuse: NF,
    snapshot: async () => {
      const pg = await getPage(T_B, ids.org, ids.page);
      return JSON.stringify({ version: pg?.version, status: pg?.status, sections: pg?.sections });
    } },
];

// ADR 1363 D2, ADR 1362 D3 and ADR 1368 D5 — a site's look, the editor's preview of
// a page, and what an agent run changed. Alpha naming bravo's is told there is
// nothing there, and neither bravo's look nor bravo's page moves.
const lookPath = (tail = ''): string => `${H}/custom-domains/orgs/${enc(ids.org)}/site-look${tail}`;
const lookIntact = { refuse: NF, snapshot: async () => JSON.stringify(await readSiteLook(T_B, ids.org)) };
const SITE_LOOK_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/custom-domains/orgs/:orgId/site-look'], method: 'GET', path: () => lookPath(), ...lookIntact },
  { routes: ['PUT /host/openwop-app/custom-domains/orgs/:orgId/site-look/draft'], method: 'PUT', path: () => lookPath('/draft'),
    body: () => ({ brandId: null, style: { button: 'pill' }, baseVersion: 0 }), ...lookIntact },
  { routes: ['DELETE /host/openwop-app/custom-domains/orgs/:orgId/site-look/draft'], method: 'DELETE', path: () => lookPath('/draft'), ...lookIntact },
  { routes: ['POST /host/openwop-app/custom-domains/orgs/:orgId/site-look/publish'], method: 'POST', path: () => lookPath('/publish'), body: () => ({ baseVersion: 0 }), ...lookIntact },
  { routes: ['POST /host/openwop-app/custom-domains/orgs/:orgId/site-look/undo'], method: 'POST', path: () => lookPath('/undo'), body: () => ({ baseVersion: 0 }), ...lookIntact },
  { routes: ['POST /host/openwop-app/publishing/orgs/:orgId/pages/:pageId/render'], method: 'POST',
    path: () => `${H}/publishing/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/render`, body: () => ({ sections: [] }), refuse: NF,
    snapshot: async () => JSON.stringify(await getPage(T_B, ids.org, ids.page)) },
  { routes: ['PUT /host/openwop-app/media/orgs/:orgId/assets/:assetId/sizes'], method: 'PUT',
    path: () => `${H}/media/orgs/${enc(ids.org)}/assets/${enc(ids.libraryAsset)}/sizes`,
    body: () => ({ sizes: [{ contentType: 'image/png', contentBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==' }] }), refuse: NF,
    snapshot: async () => JSON.stringify(await getAsset(T_B, ids.org, ids.libraryAsset)) },
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/pages/:pageId/agent-runs/:runId/changes'], method: 'GET',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/agent-runs/run-any/changes`, refuse: NF },
];

// ADR 1366 and ADR 1365 D5 — a release names an org, a release and a page; the design
// setting names an org. Alpha naming bravo's is told there is nothing there, and
// bravo's release, its page and the setting stay as they were.
const R = '/host/openwop-app/cms/orgs/:orgId/releases';
const relPath = (tail = ''): string => `${H}/cms/orgs/${enc(ids.org)}/releases${tail}`;
const onePath = (tail = ''): string => relPath(`/${enc(ids.release)}${tail}`);
const relIntact = { refuse: NF, snapshot: async () => JSON.stringify([await listReleases(T_B, ids.org), await getPage(T_B, ids.org, ids.releasePage)]) };
const policyPath = (): string => `${H}/cms/orgs/${enc(ids.org)}/design-policy`;
const RELEASE_CASES: Case[] = [
  { routes: [`GET ${R}`], method: 'GET', path: () => relPath(), ...relIntact, ownerOk: true },
  { routes: [`POST ${R}`], method: 'POST', path: () => relPath(), body: () => ({ name: 'alpha' }), ...relIntact },
  { routes: [`GET ${R}/:releaseId`], method: 'GET', path: () => onePath(), ...relIntact, ownerOk: true },
  { routes: [`PATCH ${R}/:releaseId`], method: 'PATCH', path: () => onePath(), body: () => ({ name: 'alpha' }), ...relIntact },
  { routes: [`DELETE ${R}/:releaseId`], method: 'DELETE', path: () => onePath(), ...relIntact },
  { routes: [`POST ${R}/:releaseId/items`], method: 'POST', path: () => onePath('/items'), body: () => ({ pageId: ids.page, kind: 'unpublish' }), ...relIntact },
  { routes: [`DELETE ${R}/:releaseId/items/:pageId`], method: 'DELETE', path: () => onePath(`/items/${enc(ids.releasePage)}`), ...relIntact },
  { routes: [`GET ${R}/:releaseId/items/:pageId/content`], method: 'GET', path: () => onePath(`/items/${enc(ids.releasePage)}/content`), ...relIntact, ownerOk: true },
  ...(['submit', 'reopen', 'publish', 'undo'] as const).map((verb): Case => ({ routes: [`POST ${R}/:releaseId/${verb}`], method: 'POST', path: () => onePath(`/${verb}`), body: () => ({}), ...relIntact })),
  { routes: [`POST ${R}/:releaseId/schedule`], method: 'POST', path: () => onePath('/schedule'), body: () => ({ at: new Date(Date.now() + 3_600_000).toISOString() }), ...relIntact },
  { routes: ['GET /host/openwop-app/shared/:token/site'], method: 'GET', path: () => `${H}/shared/${enc(ids.pageLink)}/site?page=${enc(ids.releasePage)}`, refuse: NF, note: 'a link to one page' },
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/design-policy'], method: 'GET', path: policyPath, refuse: NF, ownerOk: true },
  { routes: ['PUT /host/openwop-app/cms/orgs/:orgId/design-policy'], method: 'PUT', path: policyPath, body: () => ({ designersOnly: true, lockStructure: true }), refuse: NF,
    snapshot: async () => JSON.stringify(await readDesignPolicy(T_B, ids.org)) },
];

// ADR 1365 — a component names an org and itself. Alpha naming bravo's is told there is
// nothing there, and bravo's component, its versions and its page stay as they were.
const CARD = { tree: { id: 'box', part: 'box', children: [{ id: 'title', part: 'heading', field: 'title' }] }, fields: [{ key: 'title', label: 'Title', kind: 'text' }], variants: [] };
const C = '/host/openwop-app/cms/orgs/:orgId/components';
const cmpPath = (tail = ''): string => `${H}/cms/orgs/${enc(ids.org)}/components${tail}`;
const oneCmp = (tail = ''): string => cmpPath(`/${enc(ids.component)}${tail}`);
const cmpIntact = { refuse: NF, snapshot: async () => JSON.stringify([await listComponents(T_B, ids.org), await listComponentVersions(T_B, ids.org), await getPage(T_B, ids.org, ids.page)]) };
const COMPONENT_CASES: Case[] = [
  { routes: [`GET ${C}`], method: 'GET', path: () => cmpPath(), ...cmpIntact, ownerOk: true },
  { routes: [`POST ${C}`], method: 'POST', path: () => cmpPath(), body: () => ({ name: 'alpha', design: CARD }), ...cmpIntact },
  { routes: [`GET ${C}/:componentId`], method: 'GET', path: () => oneCmp(), ...cmpIntact, ownerOk: true },
  { routes: [`PATCH ${C}/:componentId`], method: 'PATCH', path: () => oneCmp(), body: () => ({ name: 'alpha', expectedRevision: 2 }), ...cmpIntact },
  { routes: [`POST ${C}/:componentId/publish`], method: 'POST', path: () => oneCmp('/publish'), body: () => ({ expectedRevision: 2 }), ...cmpIntact },
  { routes: [`POST ${C}/:componentId/update-pages`], method: 'POST', path: () => oneCmp('/update-pages'), body: () => ({ pageIds: [ids.page] }), ...cmpIntact },
  { routes: [`DELETE ${C}/:componentId`], method: 'DELETE', path: () => oneCmp(), ...cmpIntact },
  { routes: ['GET /host/openwop-app/public-entities/:tenantId/list'], method: 'GET', refuse: NF, note: 'a type that is not public',
    path: () => `${H}/public-entities/${enc(T_B)}/list?section=${enc(JSON.stringify({ typeName: 'iso10private', titleField: 'name', tenantId: T_B }))}` },
  { routes: ['GET /host/openwop-app/public-entities/:tenantId/record'], method: 'GET', refuse: NF, note: 'a type that is not public',
    path: () => `${H}/public-entities/${enc(T_B)}/record?section=${enc(JSON.stringify({ typeName: 'iso10private', titleField: 'name', entityId: 'e', tenantId: T_B }))}` },
];

// PAG-14 (ADR-1320) — alpha can neither read a page into bravo's org nor add one to it.
// The org is refused before the address is looked at, so nothing is fetched.
const PAGE_IMPORT = (): string => `${H}/cms/orgs/${enc(ids.org)}/page-import`;
const bravoPages = async (): Promise<string> => {
  const pages = await listPages(T_B, ids.org);
  expect(pages.map((p) => p.pageId)).toContain(ids.page);
  return JSON.stringify(pages.map((p) => [p.pageId, p.version]));
};
const CMS_IMPORT_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/page-import'], method: 'POST', path: PAGE_IMPORT, body: () => ({ url: 'https://site.invalid/', rightsConfirmed: true }), refuse: NF, snapshot: bravoPages },
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/page-import/accept'], method: 'POST', path: () => `${PAGE_IMPORT()}/accept`, body: () => ({ url: 'https://site.invalid/', rightsConfirmed: true, title: 'A', sections: [{ type: 'richText', data: { text: 'a' } }] }), refuse: NF, snapshot: bravoPages },
];

// PAG-08 (ADR-1315) — a redirect decides where bravo's visitors land. Alpha can
// neither read, add, change nor delete one through bravo's org.
const REDIRECTS = (): string => `${H}/cms/orgs/${enc(ids.org)}/redirects`;
const redirectState = async (): Promise<string> => {
  const rows = await listRedirects(T_B, ids.org);
  expect(rows.map((r) => r.redirectId)).toContain(ids.redirect);
  return JSON.stringify(rows);
};
const CMS_REDIRECT_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/redirects'], method: 'GET', path: REDIRECTS, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/redirects'], method: 'POST', path: REDIRECTS, body: () => ({ fromPath: '/alpha', target: { path: '/x' } }), refuse: NF, snapshot: redirectState },
  { routes: ['PATCH /host/openwop-app/cms/orgs/:orgId/redirects/:redirectId'], method: 'PATCH', path: () => `${REDIRECTS()}/${enc(ids.redirect)}`, body: () => ({ target: { url: 'https://alpha.example/' } }), refuse: NF, snapshot: redirectState },
  { routes: ['DELETE /host/openwop-app/cms/orgs/:orgId/redirects/:redirectId'], method: 'DELETE', path: () => `${REDIRECTS()}/${enc(ids.redirect)}`, refuse: NF, snapshot: redirectState },
];

// EXP-02 (ADR 1290) — a one-change test version names an org and a page. Alpha naming
// bravo's is refused, and bravo's page gains no version.
const ONE_CHANGE_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/pages/:pageId/one-change-versions'], method: 'POST',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/one-change-versions`,
    body: () => ({ sectionId: 'sec:any', fields: { heading: 'alpha' } }), refuse: NF,
    snapshot: async () => JSON.stringify((await listVersionSummaries(T_B, ids.org, ids.page)).map((v) => v.versionId)) },
];

// COM-01 — switching a coupon names an org and a coupon; alpha naming bravo's is
// refused before the coupon is read, and bravo's coupon stays on.
const COUPONS = (): string => `${H}/commerce/orgs/${enc(ids.org)}/coupons`;
const COUPON_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/commerce/orgs/:orgId/coupons/:couponId'], method: 'PATCH', path: () => `${COUPONS()}/${enc(ids.coupon)}`, body: () => ({ active: false }), refuse: NF,
    intact: async () => { const r = await bravo('GET', COUPONS()); expect((r.json?.coupons as Array<{ couponId: string; active: boolean }>).find((c) => c.couponId === ids.coupon)?.active, r.text).toBe(true); } },
  // COM-06 (ADR-1328 D7) — confirming that bravo's subscription ended in Stripe.
  { routes: ['POST /host/openwop-app/commerce/orgs/:orgId/subscriptions/:subscriptionId/confirm-ended'], method: 'POST', path: () => `${H}/commerce/orgs/${enc(ids.org)}/subscriptions/${enc(ids.productSub)}/confirm-ended`, body: () => ({ reason: 'alpha was here', endedInStripe: true }), refuse: NF,
    intact: async () => { const s = await getProductSubscription(T_B, ids.org, ids.productSub); expect(s?.status).toBe('active'); expect(s).not.toHaveProperty('endConfirmedAt'); } },
];

// ANL-13 — the live visitor count names an org; alpha naming bravo's is refused
// before any event is read, and bravo's own read answers.
const LIVE_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/live'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/live`, refuse: NF, ownerOk: true },
  // ADR 1276 (ANL-03) — one page's breakdowns.
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/pages/breakdown'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/pages/breakdown?path=%2F`, refuse: NF, ownerOk: true,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Organization not found.'); } },
  // ADR 1322 D1 (BEH-06) — one form's field counts and timing. Alpha naming bravo's
  // org and form is refused by the org check (not the heat-map toggle, not the form
  // lookup), so the refusal is the tenant boundary itself.
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/forms/:formId/behavior'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/forms/${enc(ids.form)}/behavior`, refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Organization not found.'); } },
];

// ANL-01 — the event list names an org (and a definition). Alpha naming bravo's is
// refused before any list is read or written; bravo's own reads answer, and bravo's
// definition and strict setting are unchanged.
const EVDEFS = (): string => `${H}/analytics/orgs/${enc(ids.org)}/event-definitions`;
const evdefState = async (): Promise<string> => JSON.stringify({
  versions: (await definitionVersions(T_B, ids.org, ids.eventDef)).map((d) => [d.version, d.status, d.category, d.props]),
  strict: (await getEventDefinitionSettings(T_B, ids.org)).strict,
});
const EVENT_DEFINITION_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/event-definitions'], method: 'GET', path: EVDEFS, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/event-definitions/:nameKey/versions'], method: 'GET', path: () => `${EVDEFS()}/${enc(ids.eventDef)}/versions`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/analytics/orgs/:orgId/event-definitions'], method: 'POST', path: EVDEFS, body: () => ({ name: 'alpha-was-here', category: 'custom' }), refuse: NF,
    intact: async () => { const r = await bravo('GET', EVDEFS()); expect((r.json?.definitions as Array<{ nameKey: string }>).map((d) => d.nameKey), r.text).toEqual([ids.eventDef]); } },
  { routes: ['PUT /host/openwop-app/analytics/orgs/:orgId/event-definitions/:nameKey'], method: 'PUT', path: () => `${EVDEFS()}/${enc(ids.eventDef)}`, body: () => ({ name: ids.eventDef, category: 'ad', expectedVersion: 1 }), refuse: NF, snapshot: evdefState },
  { routes: ['POST /host/openwop-app/analytics/orgs/:orgId/event-definitions/:nameKey/retire'], method: 'POST', path: () => `${EVDEFS()}/${enc(ids.eventDef)}/retire`, body: () => ({ expectedVersion: 1 }), refuse: NF, snapshot: evdefState },
  { routes: ['PUT /host/openwop-app/analytics/orgs/:orgId/event-definition-settings'], method: 'PUT', path: () => `${H}/analytics/orgs/${enc(ids.org)}/event-definition-settings`, body: () => ({ strict: true }), refuse: NF, snapshot: evdefState },
];

// ISO-10 documents — every org route authorizes the org first (`authorizeOrgScope`),
// so alpha naming bravo's org is the same 404 as a missing org, and `locate` looks the
// document up under the caller's tenant. Bravo's documents, versions and templates
// are unchanged after every refused write.
const DOCS = (suffix = ''): string => `${H}/documents/orgs/${enc(ids.org)}${suffix}`;
const DOC1 = (suffix = ''): string => DOCS(`/documents/${enc(ids.doc)}${suffix}`);
const TPL1 = (suffix = ''): string => DOCS(`/templates/${enc(ids.docTemplate)}${suffix}`);
const DR = '/host/openwop-app/documents/orgs/:orgId';
const docState = async (): Promise<string> => JSON.stringify({
  docs: (await listDocuments(T_B, ids.org)).map((d) => [d.documentId, d.title, d.status, d.currentVersionId ?? null]),
  versions: (await listVersions(T_B, ids.org, ids.doc)).map((v) => [v.versionId, v.content]),
  templates: (await listTemplates(T_B, ids.org)).map((x) => [x.templateId, x.name, x.promptBody]),
});
const DOC_READ = (route: string, path: () => string): Case => ({ routes: [`GET ${DR}${route}`], method: 'GET', path, refuse: NF, ownerOk: true });
const DOC_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${DR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: docState });
const DOCUMENT_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/documents/locate/:documentId'], method: 'GET', path: () => `${H}/documents/locate/${enc(ids.doc)}`, refuse: NF, ownerOk: true },
  DOC_READ('/artifact-types', () => DOCS('/artifact-types')),
  DOC_READ('/canvas-sources', () => DOCS('/canvas-sources')),
  DOC_READ('/documents', () => DOCS('/documents')),
  DOC_READ('/documents/:documentId', () => DOC1()),
  DOC_READ('/documents/:documentId/versions', () => DOC1('/versions')),
  DOC_READ('/documents/:documentId/versions/:versionId', () => DOC1(`/versions/${enc(ids.docVersion)}`)),
  DOC_READ('/templates', () => DOCS('/templates')),
  DOC_READ('/templates/catalog', () => DOCS('/templates/catalog')),
  DOC_READ('/templates/:templateId', () => TPL1()),
  DOC_WRITE('POST', '/documents', () => DOCS('/documents'), { title: 'alpha-was-here', kind: 'doc', format: 'markdown' }),
  DOC_WRITE('POST', '/documents/from-canvas', () => DOCS('/documents/from-canvas'), { canvasId: 'canvas-alpha' }),
  DOC_WRITE('PATCH', '/documents/:documentId', () => DOC1(), { title: 'stolen' }),
  DOC_WRITE('DELETE', '/documents/:documentId', () => DOC1()),
  DOC_WRITE('POST', '/documents/:documentId/versions', () => DOC1('/versions'), { content: 'alpha-was-here' }),
  DOC_WRITE('POST', '/documents/:documentId/ingest-to-kb', () => DOC1('/ingest-to-kb'), {}),
  DOC_WRITE('POST', '/documents/:documentId/render', () => DOC1('/render'), {}),
  DOC_WRITE('POST', '/documents/:documentId/promote-html', () => DOC1('/promote-html'), {}),
  DOC_WRITE('DELETE', '/canvases/:canvasId', () => DOCS('/canvases/canvas-alpha')),
  DOC_WRITE('POST', '/templates', () => DOCS('/templates'), { name: 'alpha-was-here', kind: 'doc', promptBody: 'x' }),
  DOC_WRITE('POST', '/templates/from-catalog/:catalogId', () => DOCS('/templates/from-catalog/sow')),
  DOC_WRITE('PUT', '/templates/:templateId', () => TPL1(), { name: 'stolen', kind: 'doc', promptBody: 'x' }),
  DOC_WRITE('DELETE', '/templates/:templateId', () => TPL1()),
  DOC_WRITE('POST', '/templates/:templateId/assemble', () => TPL1('/assemble'), {}),
];

// ISO-10 territories — every route authorizes the org first (`authorizeOrgScope`), so
// alpha naming bravo's org is the same 404 as a missing org. Bravo's types, models,
// territories and rules are unchanged after every refused write.
const TERR = (suffix = ''): string => `${H}/territories/orgs/${enc(ids.org)}${suffix}`;
const TMOD = (suffix = ''): string => TERR(`/models/${enc(ids.terrModel)}${suffix}`);
const TONE = (suffix = ''): string => TMOD(`/territories/${enc(ids.territory)}${suffix}`);
const TRR = '/host/openwop-app/territories/orgs/:orgId';
const terrState = async (): Promise<string> => JSON.stringify({
  types: (await listTerritoryTypes(T_B, ids.org)).map((x) => [x.territoryTypeId, x.name]),
  models: (await listTerritoryModels(T_B, ids.org)).map((m) => [m.modelId, m.name, m.state]),
  territories: (await listTerritories(T_B, ids.org, ids.terrModel)).map((x) => [x.territoryId, x.name]),
  rules: (await listTerritoryRules(T_B, ids.org, ids.terrModel)).map((r) => [r.ruleId, r.territoryId]),
});
const TERR_READ = (route: string, path: () => string): Case => ({ routes: [`GET ${TRR}${route}`], method: 'GET', path, refuse: NF, ownerOk: true });
const TERR_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${TRR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: terrState });
const TERRITORY_CASES: Case[] = [
  TERR_READ('/types', () => TERR('/types')),
  TERR_READ('/models', () => TERR('/models')),
  TERR_READ('/models/:modelId', () => TMOD()),
  TERR_READ('/active', () => TERR('/active')),
  TERR_READ('/models/:modelId/territories', () => TMOD('/territories')),
  TERR_READ('/models/:modelId/rules', () => TMOD('/rules')),
  TERR_READ('/models/:modelId/preview', () => TMOD('/preview')),
  TERR_READ('/models/:modelId/quotas', () => TMOD('/quotas')),
  TERR_READ('/models/:modelId/attainment', () => TMOD('/attainment')),
  TERR_WRITE('POST', '/types', () => TERR('/types'), { name: 'alpha-was-here' }),
  TERR_WRITE('POST', '/models', () => TERR('/models'), { name: 'alpha-was-here' }),
  TERR_WRITE('POST', '/models/:modelId/activate', () => TMOD('/activate'), {}),
  TERR_WRITE('POST', '/models/:modelId/archive', () => TMOD('/archive'), {}),
  TERR_WRITE('DELETE', '/models/:modelId', () => TMOD()),
  TERR_WRITE('POST', '/models/:modelId/territories', () => TMOD('/territories'), { name: 'alpha-was-here' }),
  TERR_WRITE('PATCH', '/models/:modelId/territories/:territoryId', () => TONE(), { name: 'stolen' }),
  TERR_WRITE('POST', '/models/:modelId/rules', () => TMOD('/rules'), { territoryId: 'x', target: 'deal', filter: { field: 'owner', op: 'eq', value: 'alpha' } }),
  TERR_WRITE('DELETE', '/models/:modelId/rules/:ruleId', () => TMOD(`/rules/${enc(ids.terrRule)}`)),
  TERR_WRITE('POST', '/reassign', () => TERR('/reassign'), {}),
  TERR_WRITE('PUT', '/models/:modelId/territories/:territoryId/quota', () => TONE('/quota'), { period: '2026-Q4', amount: 1 }),
  TERR_WRITE('DELETE', '/models/:modelId/territories/:territoryId/quota', () => TONE('/quota')),
];

// ISO-10 consent — every org route authorizes the org first (`authorizeOrgScope`, or
// `requireOrgScope` on the DSAR door), so alpha naming bravo's org is the same 404 as a
// missing org, before the tenant-wide regime-admin check. Bravo's policy, records,
// purpose vocabulary and DSAR log are unchanged after every refused write.
const CONSENT_SUBJECT = 'crm:iso10-consent-subject';
const CNS = (suffix = ''): string => `${H}/consent/orgs/${enc(ids.org)}${suffix}`;
const CNR = '/host/openwop-app/consent/orgs/:orgId';
const consentState = async (): Promise<string> => JSON.stringify({
  policy: await getConsentPolicy(T_B),
  records: (await listConsent(T_B)).map((r) => [r.subjectKey, r.categories]),
  purposes: await listPurposeVocab(T_B),
  strict: await isStrictPurposes(T_B),
  dsar: (await listDsarRequests(T_B)).length,
});
const CNS_READ = (route: string, path: () => string, ownerOk = false): Case => ({ routes: [`GET ${CNR}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CNS_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${CNR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: consentState });
const CONSENT_CASES: Case[] = [
  CNS_READ('/access', () => CNS('/access'), true),
  CNS_READ('/policy', () => CNS('/policy'), true),
  CNS_READ('/purpose-vocab', () => CNS('/purpose-vocab'), true),
  CNS_READ('/records', () => CNS('/records')),
  CNS_READ('/dsar-requests', () => CNS('/dsar-requests')),
  CNS_READ('/subjects/:subjectKey', () => CNS(`/subjects/${enc(CONSENT_SUBJECT)}`)),
  CNS_READ('/subjects/:subjectKey/export', () => CNS(`/subjects/${enc(CONSENT_SUBJECT)}/export`)),
  CNS_WRITE('PUT', '/policy', () => CNS('/policy'), { regulatedRegions: [], defaultMode: 'opt-out' }),
  CNS_WRITE('POST', '/dsar-requests', () => CNS('/dsar-requests'), { kind: 'erasure', subjectKey: CONSENT_SUBJECT }),
  CNS_WRITE('DELETE', '/subjects/:subjectKey', () => CNS(`/subjects/${enc(CONSENT_SUBJECT)}`)),
  CNS_WRITE('POST', '/subjects/:subjectKey/readmit', () => CNS(`/subjects/${enc(CONSENT_SUBJECT)}/readmit`), { attestation: 'alpha' }),
  CNS_WRITE('POST', '/purpose-vocab', () => CNS('/purpose-vocab'), { code: 'alpha-was-here' }),
  CNS_WRITE('DELETE', '/purpose-vocab/:code', () => CNS('/purpose-vocab/marketing')),
  CNS_WRITE('PUT', '/purpose-vocab/strict', () => CNS('/purpose-vocab/strict'), { strict: true }),
];

// ISO-10 strategy — every by-id route loads the strategy under the caller's tenant
// (`loadStrategyScoped`), so alpha naming bravo's strategy is the same 404 as a missing
// one. Bravo's strategy is unchanged after every refused write.
const STR = (suffix = ''): string => `${H}/strategy/${enc(ids.strategy)}${suffix}`;
const SRR = '/host/openwop-app/strategy/:id';
const strategyState = async (): Promise<string> => JSON.stringify(await getStrategy(T_B, ids.strategy));
const STR_READ = (route: string, path: () => string, ownerOk = true): Case => ({ routes: [`GET ${SRR}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const STR_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${SRR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: strategyState });
const STRATEGY_CASES: Case[] = [
  STR_READ('', () => STR()),
  STR_READ('/context', () => STR('/context')),
  STR_READ('/timeline', () => STR('/timeline')),
  STR_READ('/check-ins', () => STR('/check-ins')),
  STR_READ('/versions', () => STR('/versions')),
  STR_READ('/versions/:n', () => STR('/versions/1'), false),
  STR_WRITE('PATCH', '', () => STR(), { title: 'stolen' }),
  STR_WRITE('DELETE', '', () => STR()),
  STR_WRITE('POST', '/key-results/:krId/check-ins', () => STR('/key-results/kr-1/check-ins'), { value: 1 }),
  STR_WRITE('POST', '/check-ins/:checkInId/confirm', () => STR('/check-ins/ci-1/confirm'), {}),
  STR_WRITE('POST', '/check-ins/:checkInId/dismiss', () => STR('/check-ins/ci-1/dismiss'), {}),
  STR_WRITE('POST', '/versions/:n/restore', () => STR('/versions/1/restore'), {}),
  STR_WRITE('POST', '/initiatives/from-idea', () => STR('/initiatives/from-idea'), { priorityListId: 'x', cardId: 'y' }),
  STR_WRITE('POST', '/import-objectives', () => STR('/import-objectives'), { objectives: [] }),
  STR_WRITE('POST', '/decisions', () => STR('/decisions'), { title: 'alpha-was-here' }),
  STR_WRITE('PUT', '/links', () => STR('/links'), { projectIds: [] }),
];

// ISO-10 projects — every by-id route (and the client-thread routes) loads the project
// through `requireProject`, which reads it under the caller's tenant: alpha naming
// bravo's project is the same 404 as a missing one, before any sub-resource is read
// or written. Bravo's project row is unchanged after every refused write.
const PRJ = (suffix = ''): string => `${H}/projects/${enc(ids.project)}${suffix}`;
const PRR = '/host/openwop-app/projects/:id';
const projectState = async (): Promise<string> => JSON.stringify(await getProject(T_B, ids.project));
const PRJ_READ = (route: string, path: () => string, ownerOk = true): Case => ({ routes: [`GET ${PRR}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PRJ_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${PRR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: projectState });
const PROJECT_CASES: Case[] = [
  PRJ_READ('', () => PRJ()),
  PRJ_READ('/client-threads', () => PRJ('/client-threads'), false),
  PRJ_READ('/delete-preview', () => PRJ('/delete-preview')),
  PRJ_READ('/health', () => PRJ('/health')),
  PRJ_READ('/knowledge', () => PRJ('/knowledge')),
  PRJ_READ('/members', () => PRJ('/members')),
  PRJ_READ('/memory', () => PRJ('/memory')),
  PRJ_READ('/memory-proposals', () => PRJ('/memory-proposals')),
  PRJ_READ('/schedules', () => PRJ('/schedules')),
  PRJ_WRITE('PATCH', '', () => PRJ(), { name: 'stolen' }),
  PRJ_WRITE('DELETE', '', () => PRJ()),
  PRJ_WRITE('PATCH', '/visibility', () => PRJ('/visibility'), { visibility: 'private' }),
  PRJ_WRITE('PUT', '/facet', () => PRJ('/facet'), { facet: 'notebook' }),
  PRJ_WRITE('POST', '/chat', () => PRJ('/chat'), {}),
  PRJ_WRITE('POST', '/client-threads/:collaboratorId', () => PRJ('/client-threads/collab-1'), {}),
  PRJ_WRITE('POST', '/members', () => PRJ('/members'), { ref: 'user:alpha', role: 'editor' }),
  PRJ_WRITE('DELETE', '/members/:ref', () => PRJ('/members/user%3Aalpha')),
  PRJ_WRITE('POST', '/memory', () => PRJ('/memory'), { text: 'alpha-was-here' }),
  PRJ_WRITE('DELETE', '/memory/:noteId', () => PRJ('/memory/note-1')),
  PRJ_WRITE('POST', '/memory-proposals/:proposalId/:decision', () => PRJ('/memory-proposals/mp-1/accept'), {}),
  PRJ_WRITE('POST', '/knowledge/retrieve', () => PRJ('/knowledge/retrieve'), { query: 'secret' }),
  PRJ_WRITE('POST', '/knowledge/bindings', () => PRJ('/knowledge/bindings'), { collectionId: 'kc-1' }),
  PRJ_WRITE('DELETE', '/knowledge/bindings/:collectionId', () => PRJ('/knowledge/bindings/kc-1')),
  PRJ_WRITE('POST', '/knowledge/collections', () => PRJ('/knowledge/collections'), { name: 'alpha' }),
  PRJ_WRITE('POST', '/knowledge/collections/:collectionId/documents', () => PRJ('/knowledge/collections/kc-1/documents'), { title: 't', text: 'x' }),
  PRJ_WRITE('DELETE', '/knowledge/collections/:collectionId/documents/:documentId', () => PRJ('/knowledge/collections/kc-1/documents/d-1')),
  PRJ_WRITE('POST', '/schedules', () => PRJ('/schedules'), { cron: '0 * * * *', prompt: 'x' }),
  PRJ_WRITE('PATCH', '/schedules/:jobId', () => PRJ('/schedules/job-1'), { enabled: false }),
  PRJ_WRITE('DELETE', '/schedules/:jobId', () => PRJ('/schedules/job-1')),
];

// ISO-10 notebooks — every by-id route loads the notebook through `requireNotebook`
// (`notebookAccess`, ADR 1103 D1), which reads the project under the caller's tenant;
// `/ensure` reads the project's access level the same way. Alpha naming bravo's notebook
// is the same 404 as a missing one, before any source, note or run is touched, and
// bravo's notebook project is unchanged after every refused write.
const NBK = (suffix = ''): string => `${H}/notebooks/${enc(ids.notebook)}${suffix}`;
const NBR = '/host/openwop-app/notebooks/:id';
const notebookState = async (): Promise<string> => JSON.stringify(await getProject(T_B, ids.notebook));
const NB_READ = (route: string, path: () => string): Case => ({ routes: [`GET ${NBR}${route}`], method: 'GET', path, refuse: NF, ownerOk: true });
const NB_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${NBR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: notebookState });
const NOTEBOOK_CASES: Case[] = [
  NB_READ('', () => NBK()),
  NB_READ('/notes', () => NBK('/notes')),
  NB_READ('/sources', () => NBK('/sources')),
  NB_READ('/transformations', () => NBK('/transformations')),
  NB_READ('/transformations/templates', () => NBK('/transformations/templates')),
  NB_WRITE('DELETE', '', () => NBK()),
  NB_WRITE('POST', '/ensure', () => NBK('/ensure'), {}),
  NB_WRITE('POST', '/chat', () => NBK('/chat'), { message: 'secret?' }),
  NB_WRITE('POST', '/search', () => NBK('/search'), { query: 'secret' }),
  NB_WRITE('POST', '/notes', () => NBK('/notes'), { title: 'alpha-was-here', body: 'x' }),
  NB_WRITE('POST', '/sources', () => NBK('/sources'), { title: 'alpha-was-here', text: 'x' }),
  NB_WRITE('POST', '/sources/audio', () => NBK('/sources/audio'), {}),
  NB_WRITE('POST', '/sources/youtube', () => NBK('/sources/youtube'), { url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }),
  NB_WRITE('POST', '/sources/:sid/summarize', () => NBK('/sources/src-1/summarize'), {}),
  NB_WRITE('POST', '/sources/:sid/transform', () => NBK('/sources/src-1/transform'), { templateId: 'summary' }),
  NB_WRITE('PUT', '/sources/:sid/context-level', () => NBK('/sources/src-1/context-level'), { level: 'full' }),
];

// ISO-10 creative briefs — every route is org-scoped through `authorizeOrgScope`
// (membership of the path's org, in the caller's tenant): alpha naming bravo's client
// org is the same 404 as a missing org, before any brief, render or setting is read or
// written. Bravo's brief is unchanged after every refused write.
const CBO = (suffix = ''): string => `${H}/creative-briefs/orgs/${enc(ids.org)}${suffix}`;
const CBB = (suffix = ''): string => CBO(`/briefs/${enc(ids.cbrief)}${suffix}`);
const CBR = '/host/openwop-app/creative-briefs/orgs/:orgId';
const briefState = async (): Promise<string> => JSON.stringify(await getBrief(T_B, ids.org, ids.cbrief));
const CB_READ = (route: string, path: () => string, ownerOk = true): Case => ({ routes: [`GET ${CBR}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CB_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${CBR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: briefState });
const BRIEF_CASES: Case[] = [
  CB_READ('/grounding-settings', () => CBO('/grounding-settings')),
  CB_READ('/render-templates', () => CBO('/render-templates')),
  CB_READ('/briefs', () => CBO('/briefs')),
  CB_READ('/briefs/:briefId', () => CBB()),
  CB_READ('/briefs/:briefId/versions', () => CBB('/versions')),
  CB_READ('/briefs/:briefId/diff', () => CBB('/diff?from=1&to=1'), false),
  CB_READ('/briefs/:briefId/renders', () => CBB('/renders')),
  CB_WRITE('PUT', '/grounding-settings', () => CBO('/grounding-settings'), { editModeEnabled: true }),
  CB_WRITE('POST', '/fidelity/judge-check', () => CBO('/fidelity/judge-check'), {}),
  CB_WRITE('POST', '/briefs', () => CBO('/briefs'), { title: 'alpha-was-here', sceneDescription: 'x' }),
  CB_WRITE('PATCH', '/briefs/:briefId', () => CBB(), { title: 'stolen' }),
  CB_WRITE('DELETE', '/briefs/:briefId', () => CBB()),
  CB_WRITE('POST', '/briefs/:briefId/transition', () => CBB('/transition'), { to: 'approved' }),
  CB_WRITE('POST', '/briefs/:briefId/moodboard', () => CBB('/moodboard'), {}),
  CB_WRITE('POST', '/briefs/:briefId/pdf', () => CBB('/pdf'), { audience: 'client' }),
  CB_WRITE('POST', '/briefs/:briefId/renders', () => CBB('/renders'), {}),
  CB_WRITE('POST', '/briefs/:briefId/reel', () => CBB('/reel'), {}),
  CB_WRITE('DELETE', '/briefs/:briefId/renders/:renderId', () => CBB('/renders/r-1')),
];

// ISO-10 films — the shared canvas-editor routes (`canvasEditorRoutes.ts`) gate every
// route on `authorizeOrgScope` for the path's org, then load the canvas type-pinned under
// the caller's tenant; the performance routes load it the same way. Alpha naming bravo's
// client org and film is the same 404 as a missing one, and bravo's film canvas is
// unchanged after every refused write.
const FMO = (suffix = ''): string => `${H}/films/orgs/${enc(ids.org)}${suffix}`;
const FMC = (suffix = ''): string => FMO(`/canvases/${enc(ids.filmCanvas)}${suffix}`);
const FMR = '/host/openwop-app/films/orgs/:orgId';
const filmState = async (): Promise<string> => JSON.stringify(await getCanvasForTenant(T_B, ids.filmCanvas));
const FM_READ = (route: string, path: () => string, ownerOk = true): Case => ({ routes: [`GET ${FMR}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const FM_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${FMR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: filmState });
const FILM_CANVAS_CASES: Case[] = [
  FM_READ('/catalog', () => FMO('/catalog')),
  FM_READ('/canvases/:canvasId', () => FMC()),
  FM_READ('/canvases/:canvasId/audience', () => FMC('/audience')),
  FM_READ('/canvases/:canvasId/presenter', () => FMC('/presenter')),
  FM_READ('/canvases/:canvasId/versions', () => FMC('/versions')),
  FM_READ('/canvases/:canvasId/versions/:versionId', () => FMC('/versions/v-1'), false),
  FM_READ('/canvases/:canvasId/performances', () => FMC(`/performances?revision=${ids.filmRev}`)),
  FM_READ('/canvases/:canvasId/performances/:takeId', () => FMC(`/performances/take-1?revision=${ids.filmRev}`), false),
  FM_WRITE('POST', '/canvases', () => FMO('/canvases'), { name: 'alpha-was-here' }),
  FM_WRITE('POST', '/canvases/from-artifact', () => FMO('/canvases/from-artifact'), { artifactId: 'a-1' }),
  FM_WRITE('PATCH', '/canvases/:canvasId', () => FMC(), { name: 'stolen' }),
  FM_WRITE('DELETE', '/canvases/:canvasId', () => FMC()),
  FM_WRITE('POST', '/canvases/:canvasId/present-remote', () => FMC('/present-remote'), {}),
  FM_WRITE('POST', '/canvases/:canvasId/versions/:versionId/restore', () => FMC('/versions/v-1/restore'), {}),
  FM_WRITE('POST', '/canvases/:canvasId/performances', () => FMC(`/performances?revision=${ids.filmRev}`), {}),
];

// ISO-10 canvas editors — slides, document editor, CAD, drawings and the app builder all
// mount `canvasEditorRoutes.ts` (plus a few routes of their own): `authorizeOrgScope` on
// the path's org, then a type-pinned canvas load under the caller's tenant. Alpha naming
// bravo's client org and canvas is the same 404 as a missing one, and bravo's canvas is
// unchanged after every refused write. Covered per feature, one bravo canvas each.
const CANVAS_EDITOR_FEATURES = ['slides', 'document-editor', 'cad', 'drawings', 'app-builder'] as const;
const CANVAS_EDITOR_EXTRAS: Record<string, readonly [method: string, route: string, body?: unknown][]> = {
  slides: [['POST', '/canvases/:canvasId/export', {}], ['POST', '/canvases/import', {}]],
  'document-editor': [['POST', '/canvases/:canvasId/export', {}], ['POST', '/import', {}]],
  cad: [['POST', '/canvases/:canvasId/export', {}], ['POST', '/canvases/:canvasId/bom', {}], ['POST', '/canvases/import', {}], ['GET', '/meshes/:meshId']],
  drawings: [],
  'app-builder': [
    ['POST', '/canvases/:canvasId/export', {}], ['GET', '/canvases/:canvasId/exports'], ['POST', '/canvases/:canvasId/publish', {}],
    ['POST', '/canvases/:canvasId/sync', {}], ['GET', '/canvases/:canvasId/sync-binding'], ['PUT', '/canvases/:canvasId/sync-binding', { destinationId: 'x' }],
    ['DELETE', '/canvases/:canvasId/sync-binding'],
  ],
};
const canvasEditorCases = (f: string): Case[] => {
  const base = `/host/openwop-app/${f}/orgs/:orgId`;
  const org = (suffix = ''): string => `${H}/${f}/orgs/${enc(ids.org)}${suffix}`;
  const fill = (route: string): string => route
    .replace(':canvasId', enc(ids.canvasBy[f] ?? 'missing')).replace(':versionId', 'v-1').replace(':meshId', 'm-1');
  const state = async (): Promise<string> => JSON.stringify(await getCanvasForTenant(T_B, ids.canvasBy[f] ?? 'missing'));
  const read = (route: string, ownerOk = true): Case => ({ routes: [`GET ${base}${route}`], method: 'GET', path: () => org(fill(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
  const write = (method: string, route: string, body?: unknown): Case =>
    ({ routes: [`${method} ${base}${route}`], method, path: () => org(fill(route)), ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: state });
  return [
    read('/catalog'),
    read('/canvases/:canvasId'),
    read('/canvases/:canvasId/versions'),
    read('/canvases/:canvasId/versions/:versionId', false),
    write('POST', '/canvases', { name: 'alpha-was-here' }),
    write('POST', '/canvases/from-artifact', { artifactId: 'a-1' }),
    write('PATCH', '/canvases/:canvasId', { name: 'stolen' }),
    write('DELETE', '/canvases/:canvasId'),
    write('POST', '/canvases/:canvasId/present-remote', {}),
    write('POST', '/canvases/:canvasId/versions/:versionId/restore', {}),
    ...(CANVAS_EDITOR_EXTRAS[f] ?? []).map(([m, r, b]) => (m === 'GET' ? read(r, false) : write(m, r, b))),
  ];
};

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

// ADR-1345 P1 — the public sign-on addresses of a workspace's connection. The id in
// the path is all a caller has (nobody is signed in yet), so the wall is the switch
// of the workspace that OWNS the connection: off (the shipped default), its id
// answers like one that does not exist. The control turns it on and the same
// addresses answer, so the 404 is the switch and not a broken route. What an
// assertion needs to get past the ACS is `adr0833-saml-hardening.test.ts`.
let ssoConnection = '';
const SSO_AT = (leaf: string) => (): string => `${H}/auth/saml/c/${ssoConnection}/${leaf}`;
const SSO_ENV = { OPENWOP_PUBLIC_BASE_URL: 'https://iso10.test' };
async function withWorkspaceSso(probeOn: () => Promise<void>): Promise<void> {
  const t = getToggleDefault('workspace-sso');
  if (!t) throw new Error('no toggle workspace-sso');
  await saveConfig({ ...t, status: 'on' }, 'test');
  try { await probeOn(); } finally { await saveConfig({ ...t, status: 'off' }, 'test'); }
}
const WORKSPACE_SSO_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/auth/saml/c/:connectionId/login'], method: 'GET', path: SSO_AT('login'), env: SSO_ENV, refuse: NF,
    control: () => withWorkspaceSso(async () => { expect((await bravo('GET', SSO_AT('login')())).text).toContain('Sign in to'); }) },
  { routes: ['POST /host/openwop-app/auth/saml/c/:connectionId/login'], method: 'POST', path: SSO_AT('login'), env: SSO_ENV, refuse: NF },
  { routes: ['POST /host/openwop-app/auth/saml/c/:connectionId/acs'], method: 'POST', path: SSO_AT('acs'), body: () => ({ SAMLResponse: 'x' }), env: SSO_ENV, refuse: NF },
  { routes: ['GET /host/openwop-app/auth/saml/c/:connectionId/metadata'], method: 'GET', path: SSO_AT('metadata'), env: SSO_ENV, refuse: NF,
    control: () => withWorkspaceSso(async () => { expect((await bravo('GET', SSO_AT('metadata')())).text).toContain(ssoConnection); }) },
];

// Relay connectors and routing rules are saved under an id from the BODY, so these routes
// are not by-id routes in the ratchet. Naming bravo's id is the same 404 as an unknown one.
const RELAY = `${H}/messaging`;
let relayRule = '';
const relayState = async (): Promise<string> => {
  if (!relayRule) {
    expect((await bravo('POST', `${RELAY}/connectors`, { channel: 'signal', displayName: SECRET, enabled: true })).status).toBe(201);
    expect((await bravo('POST', `${RELAY}/connectors`, { connectorId: 'iso10-relay-connector', channel: 'signal', displayName: SECRET, enabled: true })).status).toBe(201);
    const r = await bravo('POST', `${RELAY}/routing`, { pattern: SECRET, workflowId: 'openwop-app.uppercase' });
    expect(r.status, r.text).toBe(201);
    relayRule = String(r.json?.ruleId);
  }
  const reads = [await bravo('GET', `${RELAY}/connectors`), await bravo('GET', `${RELAY}/routing`)].map((r) => r.text).join('\n');
  expect(reads.split(SECRET).length, 'bravo has all three rows').toBe(4);
  return reads;
};
// ADR 1375 — an org's own AI keys: bravo's org, read and written only by its own members. The route answers 404 for
// an org outside the caller's tenant, so alpha cannot even confirm it exists. Bravo's names list is the state.
const ORG_KEYS = (): string => `${H}/orgs/${enc(ids.org)}/byok/secrets`;
let orgKeySeeded = false;
const orgKeyState = async (): Promise<string> => {
  if (!orgKeySeeded) {
    // Bravo's own key, so the list alpha must leave alone is not empty.
    const w = await bravo('POST', ORG_KEYS(), { credentialRef: 'openai', value: `sk-${SECRET}` });
    expect(w.status, w.text).toBeLessThan(300);
    orgKeySeeded = true;
  }
  const r = await bravo('GET', ORG_KEYS());
  expect(r.status).toBe(200);
  expect(r.text).toContain('openai');
  return r.text;
};
const ORG_BYOK_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/orgs/:orgId/byok/secrets'], method: 'GET', path: ORG_KEYS, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/orgs/:orgId/byok/secrets'], method: 'POST', path: ORG_KEYS, body: () => ({ credentialRef: 'openai', value: 'sk-iso10-alpha' }), refuse: NF, snapshot: orgKeyState },
  { routes: ['DELETE /host/openwop-app/orgs/:orgId/byok/secrets/:credentialRef'], method: 'DELETE', path: () => `${ORG_KEYS()}/openai`, refuse: NF, snapshot: orgKeyState },
];

const RELAY_CASES: Case[] = [
  { routes: [], note: 'save a relay connector', method: 'POST', path: () => `${RELAY}/connectors`,
    body: () => ({ connectorId: 'iso10-relay-connector', channel: 'discord', displayName: 'alpha', enabled: false }), refuse: NF, snapshot: relayState },
  // The same answer whether bravo has that connector (signal) or not (whatsapp).
  ...['signal', 'whatsapp'].map((channel): Case => ({
    routes: [], note: `save a relay connector under bravo's default ${channel} id`, method: 'POST', path: () => `${RELAY}/connectors`,
    body: () => ({ connectorId: `conn_${channel}_${T_B}`, channel, enabled: false }), refuse: [400], snapshot: relayState,
    refusedBy: (r) => { expect(r.json?.details, r.text).toMatchObject({ field: 'connectorId' }); },
  })),
  { routes: [], note: 'save a relay routing rule', method: 'POST', path: () => `${RELAY}/routing`,
    body: () => ({ ruleId: relayRule, pattern: '*', workflowId: 'openwop-app.uppercase' }), refuse: NF, snapshot: relayState },
];

// ADR 0755 — keeping a webhook nobody is recorded for. Alpha names bravo's webhook: it is
// not found in alpha's workspace, and bravo's stays unclaimed.
const KEEP_WEBHOOK_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/operations/webhooks/:subscriptionId/keep'], method: 'POST', path: () => `${H}/operations/webhooks/${enc(ids.webhook)}/keep`, refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Webhook not found.'); },
    intact: async () => {
      const sub = await appStorage!.getWebhook(ids.webhook);
      expect(sub?.tenantId).toBe(T_B);
      expect(sub).not.toHaveProperty('createdBy');
    } },
];

// ADR 1360 D10 (#7507) — only an operator key scoped to that one tenant may ensure
// a workspace root. Alpha, a signed-in person, is refused before any lookup, and
// bravo's orgs (the root and its members) do not change.
const ENSURE_ROOT_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/workspaces/:id/ensure-root'], method: 'POST', path: () => `${H}/workspaces/${enc(T_B)}/ensure-root`, refuse: [403],
    refusedBy: (r) => { expect((r.json?.details as { reason?: string } | undefined)?.reason, r.text).toBe('operator_only'); },
    snapshot: async () => (await bravo('GET', `${H}/orgs`)).text },
];

// ADR 1221 P4 — retention class confirmations and namespace keeps are host-wide
// superadmin writes. Alpha, a signed-in non-superadmin, is refused by the
// superadmin guard (pinned by its message, so the 404 for an unknown class or
// namespace cannot stand in for it), and the stored confirmation or keep state
// does not change.
const sweptNs = (): string => {
  const e = buildDataCatalog().entries.find((x) => x.declaration && x.declaration.retention.kind !== 'permanent');
  if (!e) throw new Error('no swept namespace in the data catalog');
  return e.namespace;
};
const SUPERADMIN_ONLY = (r: { json?: { message?: unknown } | null; text: string }): void => {
  expect(r.json?.message, r.text).toBe('Data health requires a superadmin principal.');
};
const classState = async (): Promise<string> => JSON.stringify(await readClassConfirmation(appStorage!, 'scratch'));
const RETENTION_CONFIRM_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/data-health/retention/classes/:kind/confirm'], method: 'POST', path: () => `${H}/data-health/retention/classes/scratch/confirm`, body: () => ({ wouldDelete: 0 }), refuse: [403],
    refusedBy: SUPERADMIN_ONLY, snapshot: classState },
  { routes: ['POST /host/openwop-app/data-health/retention/classes/:kind/revoke'], method: 'POST', path: () => `${H}/data-health/retention/classes/scratch/revoke`, refuse: [403],
    refusedBy: SUPERADMIN_ONLY, snapshot: classState },
  { routes: ['POST /host/openwop-app/data-health/retention/namespaces/:ns/keep'], method: 'POST', path: () => `${H}/data-health/retention/namespaces/${enc(sweptNs())}/keep`, body: () => ({ keep: true }), refuse: [403],
    refusedBy: SUPERADMIN_ONLY, snapshot: async () => JSON.stringify(await readNamespaceRetentionState(appStorage!, sweptNs())) },
];

/** ISO-10 — the priority matrix. Every list route loads the list under the CALLER's
 *  tenant before anything else (`loadListScoped`), so alpha gets the uniform 404 and
 *  bravo's list, ideas and sessions read the same before and after. Reads carry the
 *  owner control; writes carry the snapshot. Card, session, scenario and evidence ids
 *  are bravo's real ones where bravo has one. */
const PM = (suffix = ''): string => `${H}/priority-matrix/lists/${enc(ids.pmList)}${suffix}`;
const PM_CARD = (suffix = ''): string => PM(`/ideas/${enc(ids.pmIdea)}${suffix}`);
const PM_SES = (suffix = ''): string => PM(`/sessions/${enc(ids.pmSession)}${suffix}`);
const PM_R = '/host/openwop-app/priority-matrix/lists/:listId';
const pmState = async (): Promise<string> =>
  JSON.stringify(await Promise.all([PM(), PM('/ideas'), PM('/sessions'), PM('/schedule')].map(async (u) => (await bravo('GET', u)).text)));
const PM_READ = (route: string, path: () => string, ownerOk = true): Case => ({ routes: [`GET ${PM_R}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PM_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${PM_R}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: pmState });
const PRIORITY_MATRIX_CASES: Case[] = [
  PM_READ('', () => PM()),
  PM_READ('/ideas', () => PM('/ideas')),
  PM_READ('/ideas/:cardId/intake', () => PM_CARD('/intake')),
  PM_READ('/ideas/:cardId/score-history', () => PM_CARD('/score-history')),
  PM_READ('/ideas/:cardId/votes', () => PM_CARD('/votes')),
  PM_READ('/schedule', () => PM('/schedule')),
  PM_READ('/sessions', () => PM('/sessions')),
  PM_READ('/sessions/:sessionId/scenarios', () => PM_SES('/scenarios')),
  PM_READ('/sessions/:sessionId/scenarios/compare', () => PM_SES('/scenarios/compare?a=x&b=y'), false),
  PM_WRITE('PATCH', '', () => PM(), { name: 'renamed by alpha' }),
  PM_WRITE('DELETE', '', () => PM()),
  PM_WRITE('POST', '/ideas', () => PM('/ideas'), { title: 'idea from alpha' }),
  PM_WRITE('PATCH', '/ideas/:cardId', () => PM_CARD(), { title: 'edited by alpha' }),
  PM_WRITE('DELETE', '/ideas/:cardId', () => PM_CARD()),
  PM_WRITE('POST', '/ideas/:cardId/clone', () => PM_CARD('/clone'), {}),
  PM_WRITE('PATCH', '/ideas/:cardId/status', () => PM_CARD('/status'), { columnId: 'done' }),
  PM_WRITE('PUT', '/ideas/:cardId/scores', () => PM_CARD('/scores'), { scores: {} }),
  PM_WRITE('PUT', '/ideas/:cardId/schedule', () => PM_CARD('/schedule'), {}),
  PM_WRITE('DELETE', '/ideas/:cardId/schedule', () => PM_CARD('/schedule')),
  PM_WRITE('PATCH', '/ideas/:cardId/intake', () => PM_CARD('/intake'), {}),
  PM_WRITE('POST', '/ideas/:cardId/evidence', () => PM_CARD('/evidence'), { kind: 'note', text: 'from alpha' }),
  PM_WRITE('DELETE', '/ideas/:cardId/evidence/:evidenceId', () => PM_CARD('/evidence/ev-none')),
  PM_WRITE('POST', '/ideas/:cardId/merge', () => PM_CARD('/merge'), { duplicateCardId: 'card-none' }),
  PM_WRITE('POST', '/ideas/:cardId/promote-to-project', () => PM_CARD('/promote-to-project'), {}),
  PM_WRITE('POST', '/sessions', () => PM('/sessions'), { mode: 'top-n', n: 1 }),
  PM_WRITE('PATCH', '/sessions/:sessionId', () => PM_SES(), {}),
  PM_WRITE('POST', '/sessions/:sessionId/scenarios', () => PM_SES('/scenarios'), {}),
  PM_WRITE('POST', '/sessions/:sessionId/scenarios/:scenarioId/select', () => PM_SES('/scenarios/sc-none/select')),
  PM_WRITE('POST', '/sessions/:sessionId/scenarios/:scenarioId/reject', () => PM_SES('/scenarios/sc-none/reject')),
  // A per-user peer credential: no superadmin bar, so the only wall is that the peer
  // is looked up under alpha's tenant. Removing a peer is superadmin-only and stays listed.
  { routes: ['PUT /host/openwop-app/priority-matrix/peers/:peerId/credential'], method: 'PUT', path: () => `${H}/priority-matrix/peers/${enc(ids.pmPeer)}/credential`,
    body: () => ({ scope: 'user', token: 'alphatoken123' }), refuse: NF,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Peer not found.'); } },
];

const FAMILIES: Array<[string, Case[]]> = [
  ['retention confirmations', RETENTION_CONFIRM_CASES],
  ['workspace sign-on', WORKSPACE_SSO_CASES],
  ['keep a webhook', KEEP_WEBHOOK_CASES],
  ['ensure a workspace root', ENSURE_ROOT_CASES],
  ['destination-sync runs', DESTINATION_SYNC_RUN_CASES],
  ['relay settings', RELAY_CASES],
  ['org keys', ORG_BYOK_CASES],
  ['kb-refresh', KB_REFRESH_CASES],
  ['funnel-clone', FUNNEL_CLONE_CASES],
  ['funnel-templates', FUNNEL_TEMPLATE_CASES],
  ['client-setup', CLIENT_SETUP_CASES],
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
  ['page checks', PAGE_CHECK_CASES],
  ['analytics', ANALYTICS_CASES],
  ['cms templates', CMS_TEMPLATE_CASES],
  ['client-notes', CLIENT_NOTE_CASES],
  ['client-report-schedule', CLIENT_REPORT_SCHEDULE_CASES],
  ['coupons', COUPON_CASES],
  ['cms rollback', CMS_ROLLBACK_CASES],
  ['site look, page preview and agent changes', SITE_LOOK_CASES],
  ['site releases and the design setting', RELEASE_CASES],
  ['page components and collection lists', COMPONENT_CASES],
  ['cms page import', CMS_IMPORT_CASES],
  ['cms redirects', CMS_REDIRECT_CASES],
  ['cms one-change version', ONE_CHANGE_CASES],
  ['analytics-live', LIVE_CASES],
  ['event definitions', EVENT_DEFINITION_CASES],
  ['kb corrections', KB_CORRECTION_CASES],
  ['experiments', EXPERIMENT_CASES],
  ['brand', BRAND_CASES],
  ['campaign-studio plans', PLAN_LIST_CASES],
  ['priority matrix', PRIORITY_MATRIX_CASES],
  ['documents', DOCUMENT_CASES],
  ['territories', TERRITORY_CASES],
  ['consent', CONSENT_CASES],
  ['strategy', STRATEGY_CASES],
  ['projects', PROJECT_CASES],
  ['notebooks', NOTEBOOK_CASES],
  ['creative-briefs', BRIEF_CASES],
  ['films canvases', FILM_CANVAS_CASES],
  ['slides canvases', canvasEditorCases('slides')],
  ['document-editor canvases', canvasEditorCases('document-editor')],
  ['cad canvases', canvasEditorCases('cad')],
  ['drawings canvases', canvasEditorCases('drawings')],
  ['app-builder canvases', canvasEditorCases('app-builder')],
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
const MAX_UNCOVERED = 1193;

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
