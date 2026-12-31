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
import { createSignRequest, getSignRequestById } from '../src/features/crm/entities/signRequests.js';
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
import { mergeFeatureDeclarations, reasonlessDeclarations, recordRegisteredRoutes, staleDeclarations, unownedDeclarations } from './helpers/featureRatchetSeams.js';
import { bareRunId } from './support/bareRunId.js';
import { generateKeyPairSync } from 'node:crypto';
import { selfSignedCert } from './helpers/selfSignedCert.js';
import { createWorkspace } from '../src/host/accessControlService.js';
import { createWorkspaceSsoConnection, setWorkspaceSsoStatus } from '../src/host/auth/workspaceSso.js';
import { saveConfig, getStoredConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createRosterEntry } from '../src/host/rosterService.js';
import { registerGoalVerifier } from '../src/features/goals/goalVerifiers.js';
import { seedWorkforceEntities } from '../src/host/workforceService.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { upsertCommitmentBySource, contentHashOf, recordMeeting } from '../src/features/assistant/assistantService.js';
import { enqueueActionWithApproval } from '../src/host/actionQueue/approval.js';
import { deterministicHookId, emitCandidateHooks } from '../src/features/campaign-brief/hookBankService.js';
import { orders as connectOrders } from '../src/features/commerce-connect/stores.js';
import { generateInvoice } from '../src/features/billing/billingService.js';
import { createEpisode, createEpisodeProfile, createSpeakerProfile } from '../src/features/podcasts/podcastsService.js';
import { registerJob } from '../src/host/schedulingService.js';
import { personSubject } from '../src/host/subject.js';
import { upsertA2aTask } from '../src/host/a2aTaskStore.js';
import { putCompatEndpoint } from '../src/host/compatEndpoints.js';
import { createSyncSource } from '../src/features/knowledge-sync/knowledgeSyncService.js';
import { putSuggestion } from '../src/features/builder-pair/pairStores.js';
import { createCap } from '../src/features/campaign-intel/spendCaps.js';
import { decidePairing, pollPairing, startPairing } from '../src/features/claude-code/pairingService.js';
import { consentHash, consentTextFor } from '../src/features/claude-code/constants.js';
import { createTerminalSession } from '../src/features/claude-code/terminalStore.js';
import { writeMemoryEntry } from '../src/host/inMemorySurfaces.js';
import { recordRelayOwner } from '../src/messaging/relayOwner.js';
import { putProposal, getProposal } from '../src/features/proposals/proposalsService.js';
import { createLink } from '../src/features/sharing/sharingService.js';
import { getUser } from '../src/features/users/usersService.js';
import { __readAttachmentForTests } from '../src/host/collabAttachments.js';
import { createCollabProposalApproval } from '../src/host/approvalService.js';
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
import { createFunnel, getFunnel, publishFunnel } from '../src/features/funnels/funnelsService.js';
import { keepVisit, readVisit } from '../src/features/funnels/funnelVisits.js';
import { createDraft as createExperimentDraft, getExperiment } from '../src/features/experiments/experimentsService.js';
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
/** Issue 6760 — whether an adopter package registered a route itself, recorded at boot. */
let ownsRoute: (srcRel: string, route: string) => boolean = () => false;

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
/** The outside collaborator bravo invited and granted its project to. */
let grantee: Call;

/** Bravo's seeded ids. */
const ids = {
  mktPack: '', // ISO-10 — a listed marketplace pack (global catalog)
  pushSub: '', // ISO-10 — bravo's Web Push subscription
  device: '', // ISO-10 — bravo's paired Claude Code device
  podCast: '', podProfile: '', podEpisode: '', // ISO-10 — bravo's podcast cast, profile, episode
  syncSource: '', // ISO-10 — bravo's knowledge-sync source
  rollout: '', // ISO-10 — bravo's playbook rollout
  bWorkspace: '', // ISO-10 — a shared workspace bravo's user owns
  invoice: '', // ISO-10 — bravo's billing invoice
  hook: '', // ISO-10 — a hook in bravo's copy bank
  delegation: '', // ISO-10 — bravo's approval delegation
  cap: '', // ISO-10 — bravo's campaign-intel spend cap
  terminal: '', // ISO-10 — bravo's Claude Code terminal session
  approval: '', // ISO-10 — the approval bravo's pending action waits on
  hostBinding: '', // ISO-10 — bravo's host-event binding
  persona: '', // ISO-10 — bravo's campaign-brief persona
  commitment: '', meeting: '', pendingAction: '', // ISO-10 — bravo's assistant records
  devKey: '', csmAccount: '', // ISO-10 — bravo's developer key and CSM account
  memory: '', // ISO-10 — bravo's tenant-memory entry
  voice: '', // ISO-10 — bravo's open voice session
  bUser: '', // ISO-10 — bravo's own user id (relay owner)
  msgRule: '', msgIdentity: '', // ISO-10 — bravo's messaging routing rule and identity
  triggerSub: '', triggerSubWire: '', // ISO-10 — bravo's webhook trigger subscription (bare, and bound to bravo)
  artRevision: '', // ISO-10 — the artifact projection's id for bravo's document revision
  note: '', // ISO-10 — bravo's own memory note
  connection: '', // ISO-10 — bravo's API-key connection
  channel: '', // ISO-10 — bravo's channel
  provisionedUser: '', // ISO-10 — a user record bravo provisioned
  kanbanBoard: '', kanbanCard: '', // ISO-10 — bravo's kanban board and card
  show: '', board: '', boardHandle: '', // ISO-10 — bravo's podcast show and advisory board
  goal: '', // ISO-10 — bravo's goal, for the by-id goal routes
  signRequest: '', // issue 7219 — bravo's signature request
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
  product: '', // ISO-10 commerce — bravo's product, also a line in bravo's cart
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
  collabApproval: '', // that collaborator's message, waiting for a bravo member (ADR 1099 D13)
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
  company: '', // ISO-10 CRM — bravo's company in bravo's client org
  segment: '', // ISO-10 CRM — bravo's segment
  userAgent: '', // ISO-10 agents — bravo's own user agent
  roster: '', // ISO-10 agents — bravo's roster entry for that agent (the `:id` routes)
  crmField: '', // ISO-10 CRM — bravo's custom contact field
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
  const { ADOPTER_BACKEND_FEATURES, ADOPTER_FEATURE_DIRS } = await import('../src/features/adopterFeatures.generated.js');
  const recorded = recordRegisteredRoutes<express.Express>(ADOPTER_BACKEND_FEATURES, ADOPTER_FEATURE_DIRS, byIdRoutes);
  ownsRoute = recorded.ownsRoute;
  const app = await createApp({ port: 0, storageDsn: STORAGE_DSN, serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false }).finally(recorded.restore);
  registered = byIdRoutes(app);
  appStorage = app.locals.storage as Storage;
  appHostSuite = app.locals.hostSuite as RunSweeperDeps['hostSuite'];
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); }); });

  alpha = client();
  bravo = client();
  expect((await alpha('POST', '/host/openwop-app/test/login', { email: 'alpha@iso10.test', tenantId: T_A })).status).toBe(201);
  const bLogin = await bravo('POST', '/host/openwop-app/test/login', { email: 'bravo@iso10.test', tenantId: T_B });
  expect(bLogin.status).toBe(201);
  ids.bUser = String((bLogin.json?.user as { userId?: string } | undefined)?.userId);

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
  // 'orgs' gates the invite routes BEFORE `loadOrgOwned`, so it is on: alpha's refusal there
  // comes from the org wall (ISO-10 access-control org routes).
  for (const id of ['users', 'analytics', 'orgs', PROJECTS_CLIENT_PORTAL_TOGGLE]) {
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
  // Bravo's own profile state for the profiles/me routes: a memory note, a portfolio image,
  // both agent pins and a knowledge binding, so each of alpha's calls has bravo state to aim at.
  for (const id of ['profile-memory', 'twin-recall']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const note = await bravo('POST', '/host/openwop-app/profiles/me/memory', { content: `bravo note ${SECRET}` });
  expect(note.status, note.text).toBe(201);
  ids.note = String(((note.json?.notes as Array<{ id?: string }> | undefined) ?? [])[0]?.id);
  const bsk = await bravo('PUT', '/host/openwop-app/profiles/me/skills', { skills: [{ name: 'iso10skill', proficiency: 3 }] });
  expect(bsk.status, bsk.text).toBe(200);
  const port = await bravo('POST', '/host/openwop-app/profiles/me/portfolio', { token: ids.asset });
  expect(port.status, port.text).toBe(201);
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
  { const d = getToggleDefault('scene-composer'); if (!d) throw new Error('no toggle scene-composer'); await saveConfig({ ...d, status: 'on' }, 'test'); }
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
  grantee = outsider;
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
  ids.collabApproval = (await createCollabProposalApproval({ tenantId: T_B, orgId: bOrgId, proposal: {
    grantId: ids.grant, collaboratorId: invite.collaborator.collaboratorId, resource: { kind: 'project', id: String(bProject.json?.id) },
    toolId: 'openwop:client.project.message-send', groupKey: 'iso10', idempotencyKey: 'iso10', summary: `message ${SECRET}`, payload: { text: `message ${SECRET}` },
  } })).approval.approvalId;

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
  const visitorsOn = getToggleDefault('cms-simulated-visitors');
  if (visitorsOn) await saveConfig({ ...visitorsOn, status: 'on' }, 'test');
  const componentsOn = getToggleDefault('cms-components');
  if (componentsOn) await saveConfig({ ...componentsOn, status: 'on' }, 'test');
  // ISO-10 CMS org routes — the localization routes check this toggle BEFORE the org scope,
  // so it is on: alpha's refusal then comes from the org wall, not from the toggle.
  { const d = getToggleDefault('cms-localization'); if (!d) throw new Error('no toggle cms-localization'); await saveConfig({ ...d, status: 'on' }, 'test'); }
  const designer = { userId: 'user:iso10', mayDesign: async () => true };
  const card = await createComponent(T_B, ids.org, { name: `${SECRET} card`, design: CARD }, designer);
  ids.component = card.componentId;
  await publishComponent(T_B, ids.org, card.componentId, card.revision, designer);
  ids.redirect = (await createRedirect({ tenantId: T_B, orgId: ids.org, createdBy: 'bravo', approvalGateOn: false, fromPath: `/${SECRET}`, target: { page: post.pageId } })).redirectId;
  shellFile = join(mkdtempSync(join(tmpdir(), 'iso10-blog-')), 'shell.html');
  writeFileSync(shellFile, SHELL);
  // Bravo's campaign (ADR 1154 D8): the campaign toggles are default OFF, so turn
  // them on for this app; the owner control below proves the routes answer.
  for (const id of ['campaign-orchestration', 'campaign-brief', 'campaign-autopilot', 'campaign-ops', 'campaign-studio', 'campaign-intel', 'campaign-ops.client-reports', 'campaign-ops.external-collab', 'campaign-orchestration.autonomy', 'campaign-orchestration.variant-factory']) {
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
  // ISO-10 CRM tenant routes — bravo's segment, custom field and suppressed address,
  // and the lead-intelligence toggle (its routes check it before the org scope).
  const bseg = await bravo('POST', '/host/openwop-app/crm/segments', { name: `bravo segment ${SECRET}` });
  expect(bseg.status, bseg.text).toBeLessThan(300);
  ids.segment = String(bseg.json?.segmentId ?? (bseg.json?.segment as { segmentId?: string } | undefined)?.segmentId);
  const bfield = await bravo('POST', '/host/openwop-app/crm/fields', { key: 'iso10field', label: 'ISO10', type: 'string' });
  expect(bfield.status, bfield.text).toBeLessThan(300);
  const bfj = (bfield.json ?? {}) as Record<string, unknown>;
  const bfdef = (bfj.def ?? bfj.field ?? bfj) as { defId?: string; id?: string };
  ids.crmField = String(bfdef.defId ?? bfdef.id);
  const bsup = await bravo('POST', '/host/openwop-app/crm/suppressions', { email: CRM_SUPPRESSED });
  expect(bsup.status, bsup.text).toBeLessThan(300);
  { const d = getToggleDefault('crm.lead-intelligence'); if (!d) throw new Error('no toggle crm.lead-intelligence'); await saveConfig({ ...d, status: 'on' }, 'test'); }
  // ISO-10 CRM org routes — bravo's company in bravo's client org (the marker in its name).
  const bco = await bravo('POST', `/host/openwop-app/crm/orgs/${enc(bOrgId)}/companies`, { name: `bravo co ${SECRET}` });
  expect(bco.status, bco.text).toBe(201);
  ids.company = String(bco.json?.companyId ?? (bco.json?.company as { companyId?: string } | undefined)?.companyId);
  // ADR 1246 D7 — bravo's brief, for the autosaved-draft routes.
  const brf = await bravo('POST', '/host/openwop-app/campaign-brief/briefs', { orgId: bOrgId, name: `brief ${SECRET}`, productName: SECRET });
  expect(brf.status, brf.text).toBe(201);
  ids.brief = String((brf.json?.brief as { id?: string } | undefined)?.id);
  const bpers = await bravo('POST', '/host/openwop-app/campaign-brief/personas', { orgId: bOrgId, name: `persona ${SECRET}` });
  expect(bpers.status, bpers.text).toBe(201);
  ids.persona = String((bpers.json?.persona as { id?: string } | undefined)?.id);
  // Bravo's team intent ledger on its project, and a goal (host-judged, manual continuation).
  for (const id of ['team-intent-ledger', 'goals']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const led = await bravo('POST', `/host/openwop-app/team-ledger/projects/${enc(ids.project)}`, {});
  expect(led.status, led.text).toBeLessThan(300);
  registerGoalVerifier('iso10:never', async () => ({ satisfied: false, confidence: 0, runId: 'iso10-none' }));
  const goal = await bravo('POST', '/host/openwop-app/goals', { objective: `goal ${SECRET}`, completion: { check: 'verifier', verifierRef: 'iso10:never' }, continuation: { mode: 'manual' }, bounds: { maxLoopIterations: 5, runTimeoutMs: 60_000 } });
  expect(goal.status, goal.text).toBeLessThan(300);
  ids.goal = String(goal.json?.id);
  // Bravo's messaging relay config: a connector, an identity and a routing rule.
  const mcon = await bravo('POST', '/host/openwop-app/messaging/connectors', { channel: 'discord', connectorId: 'iso10conn', displayName: 'iso10 connector' });
  expect(mcon.status, mcon.text).toBe(201);
  // Store a real policy: with none stored, the GET answers a default stamped with the current time.
  const mpol = await bravo('PUT', '/host/openwop-app/messaging/connectors/iso10conn/policy', { requireMention: true });
  expect(mpol.status, mpol.text).toBe(200);
  const mid = await bravo('POST', '/host/openwop-app/messaging/identities', { displayName: 'iso10 identity', peers: [{ channel: 'discord', peerId: 'iso10peer' }] });
  expect(mid.status, mid.text).toBe(201);
  ids.msgIdentity = String(mid.json?.identityId);
  const mrule = await bravo('POST', '/host/openwop-app/messaging/routing', { pattern: 'iso10', workflowId: 'openwop-app.uppercase' });
  expect(mrule.status, mrule.text).toBe(201);
  ids.msgRule = String(mrule.json?.ruleId);
  // Bravo's scheduled job (disabled, so it never fires) and a tenant-memory entry.
  const sjob = await bravo('POST', '/host/openwop-app/scheduler/jobs', { jobId: 'iso10job', cronExpr: '0 0 1 1 *', workflowId: 'openwop-app.uppercase', enabled: false });
  expect(sjob.status, sjob.text).toBe(201);
  ids.memory = (await writeMemoryEntry(T_B, 'tenant-memory', { content: `memory ${SECRET}`, tags: ['iso10'] })).id;
  const hbind = await bravo('POST', '/host/openwop-app/host-events/bindings', { eventType: 'host.iso10.test', workflowId: 'openwop-app.uppercase' });
  expect(hbind.status, hbind.text).toBe(201);
  ids.hostBinding = String(hbind.json?.bindingId ?? hbind.json?.id);
  const bprompt = await bravo('POST', '/prompts', { templateId: 'iso10.prompt', version: '1.0.0', kind: 'system', text: `prompt ${SECRET}` });
  expect(bprompt.status, bprompt.text).toBe(201);
  // Bravo's developer key and CSM account.
  ids.devKey = (await issueApiKey({ tenantId: T_B, name: 'iso10 key', createdBy: ids.bUser, scopes: ['runs:read'] })).key.keyId;
  {
    const d = getToggleDefault('csm');
    if (!d) throw new Error('no toggle csm');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const csma = await bravo('POST', '/host/openwop-app/csm/accounts', { name: `account ${SECRET}` });
  expect(csma.status, csma.text).toBe(201);
  ids.csmAccount = String(csma.json?.accountId);
  // A candidate hook in bravo's copy bank.
  await emitCandidateHooks(T_B, ids.org, 'iso10-angle', [{ text: 'iso10 hook line', format: 'headline' }], ids.bUser);
  ids.hook = deterministicHookId(T_B, ids.org, 'iso10 hook line');
  for (const id of ['realtime-collab', 'workflow-collab']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // A Commerce Connect order bravo bought (from a third seller tenant), and a bravo invoice.
  {
    const now = new Date().toISOString();
    await connectOrders.put({ orderId: 'iso10-order', buyerTenantId: T_B, sellerTenantId: 'org:iso10-seller', packName: 'iso10.pack', amountMajorUnits: 5, currency: 'USD',
      applicationFeeMajorUnits: 0, status: 'paid', mode: 'demo', createdAt: now, updatedAt: now });
    const d = getToggleDefault('billing');
    if (!d) throw new Error('no toggle billing');
    await saveConfig({ ...d, status: 'on' }, 'test');
    ids.invoice = (await generateInvoice(T_B, 100, 'USD')).invoiceId;
  }
  // A shared workspace bravo's user owns.
  const bws = await bravo('POST', '/host/openwop-app/workspaces', { name: `iso10 ws ${SECRET}` });
  expect(bws.status, bws.text).toBe(201);
  ids.bWorkspace = String(bws.json?.workspaceId);
  // Bravo's agency playbook: a draft and its published 1.0.0.
  for (const id of ['campaign-playbooks', 'campaign-ops']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const pbd = await bravo('PUT', '/host/openwop-app/campaign-playbooks/playbooks/iso10pb/draft', PB_BODY());
  expect(pbd.status, pbd.text).toBe(200);
  const pbv = await bravo('POST', '/host/openwop-app/campaign-playbooks/playbooks/iso10pb/versions', { version: '1.0.0' });
  expect(pbv.status, pbv.text).toBe(201);
  // Installed on bravo's client at 1.0.0, then a rollout of 1.1.0 to that client.
  const pbi = await bravo('POST', `/host/openwop-app/campaign-playbooks/clients/${enc(ids.org)}/installs`, { playbookId: 'iso10pb', version: '1.0.0' });
  expect(pbi.status, pbi.text).toBe(201);
  const pbv2 = await bravo('POST', '/host/openwop-app/campaign-playbooks/playbooks/iso10pb/versions', { version: '1.1.0' });
  expect(pbv2.status, pbv2.text).toBe(201);
  const pbr = await bravo('POST', '/host/openwop-app/campaign-playbooks/playbooks/iso10pb/rollouts', { toVersion: '1.1.0', orgIds: [ids.org] });
  expect(pbr.status, pbr.text).toBe(201);
  ids.rollout = String((pbr.json?.rollout as { rolloutId?: string } | undefined)?.rolloutId ?? pbr.json?.rolloutId);
  expect(ids.rollout, pbr.text.slice(0, 300)).not.toBe('undefined');
  // A recurring chat-tool schedule owned by bravo's user (written through the scheduler:
  // the chat tool that creates one needs a live model turn).
  {
    const d = getToggleDefault('scheduled-agent-chats');
    if (!d) throw new Error('no toggle scheduled-agent-chats');
    await saveConfig({ ...d, status: 'on' }, 'test');
    const reg = await registerJob({ jobId: 'recurring:iso10-mine', tenantId: T_B, cronExpr: '0 9 * * 1', ownerSubject: personSubject(ids.bUser),
      featureId: 'scheduled-agent-chats', enabled: true, metadata: { title: `mine ${SECRET}` } });
    if (!reg.ok) throw new Error(reg.error.message);
  }
  // A podcast cast, an episode profile and an episode in bravo's client org (written through
  // the service: generating one through the route needs a provider).
  {
    const d = getToggleDefault('podcasts');
    if (!d) throw new Error('no toggle podcasts');
    await saveConfig({ ...d, status: 'on' }, 'test');
    const cast = await createSpeakerProfile(T_B, ids.org, { name: `cast ${SECRET}`, speakers: [{ name: 'Ann', voiceId: 'v1' }, { name: 'Bo', voiceId: 'v2' }] });
    ids.podCast = cast.id;
    ids.podProfile = (await createEpisodeProfile(T_B, ids.org, { name: `profile ${SECRET}`, speakerProfileId: cast.id })).id;
    ids.podEpisode = (await createEpisode(T_B, ids.org, { notebookId: ids.notebook, episodeProfileId: ids.podProfile, title: `episode ${SECRET}` })).id;
  }
  // Bravo's CDP event schema: a strict one whose required field names the secret.
  {
    const d = getToggleDefault('cdp');
    if (!d) throw new Error('no toggle cdp');
    await saveConfig({ ...d, status: 'on' }, 'test');
    const r = await bravo('POST', '/host/openwop-app/cdp/event-schemas', { eventType: 'iso10.evt', schema: { type: 'object', required: [`f${SECRET}`] } });
    expect(r.status, r.text).toBe(201);
  }
  // Bravo's deploy environment, a compat model endpoint (written to the store: the create
  // route is env-gated) and a Web Push subscription.
  {
    const d = getToggleDefault('environments');
    if (!d) throw new Error('no toggle environments');
    await saveConfig({ ...d, status: 'on' }, 'test');
    const env = await bravo('POST', '/host/openwop-app/environments', { name: 'iso10env', protection: 'protected' });
    expect(env.status, env.text).toBe(201);
    const at = new Date().toISOString();
    await putCompatEndpoint({ id: 'compat-iso10', tenantId: T_B, orgId: ids.org, label: `compat ${SECRET}`, baseUrl: 'https://compat.example.com/v1',
      capabilities: { vision: false, tools: false, longContext: false }, createdAt: at, updatedAt: at });
    const push = await bravo('POST', '/host/openwop-app/notifications/push/subscribe', { endpoint: 'https://fcm.googleapis.com/fcm/send/iso10-device',
      keys: { p256dh: 'iso10-p256dh', auth: 'iso10-auth' }, userAgent: `ua ${SECRET}` });
    expect(push.status, push.text).toBe(201);
    ids.pushSub = String(push.json?.subscriptionId);
  }
  // Bravo's durable A2A task (written to the store: a task is minted by a live A2A send).
  await upsertA2aTask({ taskId: 'iso10-a2a-task', runId: 'iso10-a2a-task', contextId: `a2a:ctx_${SECRET}`, state: 'working', tenantId: T_B });
  { const d = getToggleDefault('work-selection'); if (!d) throw new Error('no toggle work-selection'); await saveConfig({ ...d, status: 'on' }, 'test'); }
  // Bravo's published protocol content page (RFC content routes).
  // The content family is advertised only with host i18n on (ADR 0781).
  {
    const prior = process.env.OPENWOP_I18N_LOCALES;
    process.env.OPENWOP_I18N_LOCALES = 'en,es';
    try {
      const r = await bravo('POST', '/content/pages', { pageId: 'iso10page', slug: 'iso10-page', name: `page ${SECRET}`, sectionOrder: ['hero'], status: 'published' });
      expect(r.status, r.text).toBe(201);
    } finally { restore('OPENWOP_I18N_LOCALES', prior); }
  }
  // A listed marketplace pack, for the per-workspace pack switch.
  {
    const d = getToggleDefault('marketplace');
    if (!d) throw new Error('no toggle marketplace');
    await saveConfig({ ...d, status: 'on' }, 'test');
    const r = await bravo('GET', '/host/openwop-app/marketplace/listings');
    expect(r.status, r.text.slice(0, 300)).toBe(200);
    const listings = (r.json?.listings ?? []) as Array<{ packName: string }>;
    ids.mktPack = listings.find((l) => l.packName.startsWith('feature.'))?.packName ?? '';
    expect(ids.mktPack, 'a listed feature pack').not.toBe('');
  }
  // Bravo's org chart: one department, no members.
  {
    const r = await bravo('PUT', '/host/openwop-app/org-chart', { departments: [{ departmentId: 'iso10dept', name: `dept ${SECRET}`, parentDepartmentId: null, roles: [] }], members: [] });
    expect(r.status, r.text).toBe(200);
  }
  // A knowledge-sync source in bravo's client org (written directly: creating one through the
  // route needs a live provider connection).
  {
    const d = getToggleDefault('knowledge-sync');
    if (!d) throw new Error('no toggle knowledge-sync');
    await saveConfig({ ...d, status: 'on' }, 'test');
    ids.syncSource = (await createSyncSource(T_B, ids.org, { connectionId: 'iso10-conn', provider: 'google', externalFolderId: 'iso10-folder', collectionId: ids.kbCollection,
      cadence: 'daily', createdBy: ids.bUser, folderName: `folder ${SECRET}` }, new Date().toISOString())).id;
  }
  // Bravo's per-user UI state entry and an approval delegation from bravo's user.
  const uis = await bravo('PUT', '/host/openwop-app/ui-state', { resourceType: 'conversation', resourceId: 'iso10', key: 'k', value: SECRET });
  expect(uis.status, uis.text).toBeLessThan(300);
  {
    const start = new Date(Date.now() + 3_600_000).toISOString();
    const end = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const dlg = await bravo('POST', '/host/openwop-app/approval-delegations', { toSubject: 'iso10-delegate', startsAt: start, endsAt: end, reason: `away ${SECRET}` });
    expect(dlg.status, dlg.text).toBe(201);
    ids.delegation = String((dlg.json?.delegation as { delegationId?: string; id?: string } | undefined)?.delegationId ?? (dlg.json?.delegation as { id?: string } | undefined)?.id);
    expect(ids.delegation).not.toBe('undefined');
  }
  // Bravo's RFC 0059 workspace file.
  const wsf = await bravo('PUT', '/host/workspace/files/iso10.txt', { content: `file ${SECRET}` });
  expect(wsf.status, wsf.text).toBeLessThan(300);
  // Bravo's free-lane marketplace listing (a claim on a pack name).
  {
    const d = getToggleDefault('commerce-connect');
    if (!d) throw new Error('no toggle commerce-connect');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const lst = await bravo('PUT', '/host/openwop-app/commerce-connect/listings/iso10.pack', { lane: 'free' });
  expect(lst.status, lst.text).toBe(200);
  // Bravo's builder-pair suggestion for one of its conversations.
  {
    const d = getToggleDefault('builder-pair');
    if (!d) throw new Error('no toggle builder-pair');
    await saveConfig({ ...d, status: 'on' }, 'test');
    const now = new Date().toISOString();
    await putSuggestion({ id: 'iso10-sugg', tenantId: T_B, workflowId: 'openwop-app.uppercase', conversationId: 'iso10-pair-conv', requestedBy: ids.bUser,
      baseRevision: 'r0', summary: `suggestion ${SECRET}`, ops: [], opState: [], visibility: 'private', createdAt: now, updatedAt: now });
  }
  // Bravo's client-wide spend cap.
  ids.cap = (await createCap(T_B, ids.org, { scope: { kind: 'client' }, limitMinor: 1000, currency: 'USD' }, ids.bUser)).capId;
  // Bravo's Claude Code terminal session (opened by a paired device's relay, not a route).
  {
    const d = getToggleDefault('claude-code');
    if (!d) throw new Error('no toggle claude-code');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // Bravo's paired Claude Code device (the pairing flow through the service: start, approve
  // as bravo's user with the consent text it shows, then the device's one poll).
  {
    const start = await startPairing({ label: `device ${SECRET}`, platform: 'darwin', capability: 'terminal' });
    await decidePairing(start.userCode, { approve: true, subject: ids.bUser, tenantId: T_B, consentHash: consentHash(consentTextFor('terminal')) });
    const polled = await pollPairing(start.deviceCode);
    if (polled?.status !== 'approved') throw new Error(`pairing: ${JSON.stringify(polled)}`);
    ids.device = polled.deviceId;
  }
  ids.terminal = (await createTerminalSession({ deviceId: 'iso10-device', tenantId: T_B, subject: ids.bUser, title: `terminal ${SECRET}` })).sessionId;
  // Bravo's manual-test run for one suite (its note carries the secret).
  {
    const d = getToggleDefault('manual-tests');
    if (!d) throw new Error('no toggle manual-tests');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const mtr = await bravo('PUT', '/host/openwop-app/manual-tests/runs/iso10-suite', { results: { c1: { status: 'fail', note: `note ${SECRET}` } } });
  expect(mtr.status, mtr.text).toBe(200);
  // Bravo's assistant records: a shared commitment, a meeting, a pending action, an enabled loop.
  {
    const d = getToggleDefault('assistant');
    if (!d) throw new Error('no toggle assistant');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  ids.commitment = (await upsertCommitmentBySource(T_B, {
    owner: { kind: 'self' }, description: `commitment ${SECRET}`,
    source: { kind: 'manual', externalId: 'iso10-c', contentHash: contentHashOf('iso10-c'), capturedAt: new Date().toISOString() },
  })).commitment.commitmentId;
  ids.meeting = (await recordMeeting(T_B, { calendarEventId: 'iso10-cal', title: `meeting ${SECRET}`, startAt: new Date().toISOString() })).meetingId;
  const pact = await enqueueActionWithApproval(T_B, { kind: 'nudge', payload: { to: 'someone@iso10.test' }, draft: `draft ${SECRET}` });
  ids.pendingAction = pact.actionId;
  ids.approval = String(pact.approvalId);
  expect(ids.approval).not.toBe('undefined');
  const aloop = await bravo('POST', '/host/openwop-app/assistant/loops/calendar-ingest/enable', {});
  expect(aloop.status, aloop.text).toBe(200);
  // Bravo's open voice session (tenant- and opener-bound; no read route).
  {
    const d = getToggleDefault('voice');
    if (!d) throw new Error('no toggle voice');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const vs = await bravo('POST', '/host/openwop-app/voice/session', {});
  expect(vs.status, vs.text).toBe(201);
  ids.voice = String((vs.json?.session as { sessionId?: string } | undefined)?.sessionId);
  // A messaging session is written by inbound relay traffic, not by a route: insert bravo's.
  expect(await appStorage.upsertMessagingSession({ sessionKey: 'iso10sess', tenantId: T_B, channel: 'discord', conversationId: 'iso10-conv', peerId: 'iso10peer', lastInboundAt: new Date().toISOString(), messageCount: 1 })).toBe(true);
  // Bravo's activated relay device, owned by bravo (activation is a device handshake, not a route).
  {
    const d = getToggleDefault('channel-ingress');
    if (!d) throw new Error('no toggle channel-ingress');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  await appStorage.upsertRelayDevice({ relayId: 'iso10relay', tenantId: T_B, channel: 'discord', deviceName: 'iso10 relay', status: 'active', registeredAt: new Date().toISOString() });
  await recordRelayOwner('iso10relay', T_B, ids.bUser);
  {
    const d = getToggleDefault('marketplace');
    if (!d) throw new Error('no toggle marketplace');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // Bravo's webhook trigger subscription (RFC trigger bridge, outside the host prefix).
  const tsub = await bravo('POST', '/trigger-subscriptions', { source: 'webhook', workflowId: 'openwop-app.uppercase' });
  expect(tsub.status, tsub.text).toBe(201);
  ids.triggerSubWire = String((tsub.json?.subscription as { subscriptionId?: string } | undefined)?.subscriptionId);
  ids.triggerSub = bareRunId(ids.triggerSubWire);
  // A draft proposal in bravo's tenant (proposals are minted by the miner, not a route).
  await putProposal({ id: 'iso10-proposal', kind: 'automation', state: 'draft', title: `bravo ${SECRET}`, rationale: `bravo ${SECRET}`, artifact: { steps: ['bravo'] },
    provenance: { sourceRunIds: ['iso10-run'] }, owner: { tenant: T_B, principal: 'iso10-bravo-principal' }, createdAt: new Date().toISOString() });
  // A broadcast notification in bravo's tenant (no route creates one; the emitter writes storage).
  await appStorage.insertNotification({ notificationId: 'iso10-notification', tenantId: T_B, type: 'system', priority: 'normal', status: 'unread', title: `bravo ${SECRET}`, message: `bravo ${SECRET}`, createdAt: new Date().toISOString() });
  // Bravo's API-key connection, with channel ingress on. The display name carries no bravo slug.
  {
    const d = getToggleDefault('channel-ingress');
    if (!d) throw new Error('no toggle channel-ingress');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const bconn = await bravo('POST', '/host/openwop-app/connections', { provider: 'shippo', kind: 'api_key', secret: 'iso10-key', scope: 'workspace', displayName: 'iso10 connection' });
  expect(bconn.status, bconn.text).toBeLessThan(300);
  ids.connection = String(bconn.json?.connectionId ?? (bconn.json?.connection as { connectionId?: string } | undefined)?.connectionId);
  // Bravo's channel. The name carries no bravo slug.
  {
    const d = getToggleDefault('channels');
    if (!d) throw new Error('no toggle channels');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const chn = await bravo('POST', '/host/openwop-app/channels', { name: 'iso10 channel' });
  expect(chn.status, chn.text).toBe(201);
  ids.channel = String((chn.json?.channel as { conversationId?: string } | undefined)?.conversationId);
  // A shared workforce template, with bravo's OWN cutover status and a secret-marked migration journey.
  await seedWorkforceEntities(); // the boot seed the test app does not run
  const wfp = await bravo('PATCH', `/host/openwop-app/workforces/${enc(WFORCE)}`, { status: 'piloting' });
  expect(wfp.status, wfp.text).toBe(200);
  const wfm = await bravo('PATCH', `/host/openwop-app/workforces/${enc(WFORCE)}/migration`, { dataManifest: { dataSources: `bravo ${SECRET}`, sensitivity: 'internal', approvalModel: 'manual' } });
  expect(wfm.status, wfm.text).toBe(200);
  // A user record bravo provisioned. The principal carries no bravo slug: a 404 echoes the id.
  const busr = await bravo('POST', '/host/openwop-app/users/users', { principalId: 'oidc:iso10-provisioned', displayName: 'iso10 provisioned' });
  expect(busr.status, busr.text).toBe(201);
  ids.provisionedUser = String(busr.json?.userId);
  // Bravo's kanban board and one card on it. The names carry no bravo slug.
  const kb = await bravo('POST', '/host/openwop-app/kanban/boards', { name: 'iso10 board' });
  expect(kb.status, kb.text).toBe(201);
  ids.kanbanBoard = String(kb.json?.boardId ?? kb.json?.id);
  const kcard = await bravo('POST', `/host/openwop-app/kanban/boards/${enc(ids.kanbanBoard)}/cards`, { title: 'iso10 card' });
  expect(kcard.status, kcard.text).toBeLessThan(300);
  ids.kanbanCard = String(kcard.json?.cardId ?? kcard.json?.id ?? (kcard.json?.card as { cardId?: string; id?: string } | undefined)?.cardId ?? (kcard.json?.card as { id?: string } | undefined)?.id);
  // Bravo's podcast show and advisory board. Names carry no bravo slug: ids and handles derive from them.
  for (const id of ['podcasts', 'advisory-board']) {
    const d = getToggleDefault(id);
    if (!d) throw new Error(`no toggle ${id}`);
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const show = await bravo('POST', '/host/openwop-app/podcasts/shows', { orgId: bOrgId, title: 'iso10 show', author: 'iso10 author' });
  expect(show.status, show.text).toBe(201);
  ids.show = String((show.json?.show as { id?: string } | undefined)?.id);
  // Bravo's entity type and one record. The type NAME carries no bravo slug: a 404 echoes it.
  {
    const d = getToggleDefault('entities');
    if (!d) throw new Error('no toggle entities');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const etype = await bravo('POST', '/host/openwop-app/entities/types', { name: 'iso10btype', fields: [{ key: 'title', label: 'Title', type: 'string' }] });
  expect(etype.status, etype.text).toBe(201);
  const erec = await bravo('POST', '/host/openwop-app/entities/types/iso10btype/entities', { values: { title: `entity ${SECRET}` }, entityId: 'ISO10E1' });
  // A second type and a relationship between bravo's two types.
  const etype2 = await bravo('POST', '/host/openwop-app/entities/types', { name: 'iso10btype2', fields: [{ key: 'title', label: 'Title', type: 'string' }] });
  expect(etype2.status, etype2.text).toBeLessThan(300);
  const erel = await bravo('POST', '/host/openwop-app/entities/relationships', { fromTypeName: 'iso10btype', toTypeName: 'iso10btype2' });
  expect(erel.status, erel.text).toBeLessThan(300);
  expect(erec.status, erec.text).toBe(201);
  const etax = await bravo('POST', '/host/openwop-app/entities/taxonomies', { name: 'iso10btax' });
  expect(etax.status, etax.text).toBe(201);
  const eterm = await bravo('POST', '/host/openwop-app/entities/taxonomies/iso10btax/terms', { slug: 'iso10term' });
  expect(eterm.status, eterm.text).toBe(201);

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
  for (const id of ['films', 'documents', 'forms', 'commerce', 'commerce-ucp', 'commerce-ucp-buyer', 'job-search', 'analytics', 'experiments', 'campaign-connectors', 'campaign-intel.multi-touch', 'custom-domains', 'dealers', 'discovery', 'production', 'sales-commissions', 'service-desk', 'analytics.heatmaps', 'bi', 'canvas-packs', 'comments', 'computer-use', 'creative-video', 'promotions', 'recommendations', 'webinars', 'commerce-connect', 'social-publishing', 'usage-analytics', 'whatsapp']) { // experiments: RTE-07's serve-defaults switch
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
  // Issue 7219 — bravo's signature request, waiting for its signer.
  ids.signRequest = (await createSignRequest({ tenantId: T_B, orgId: bOrgId, title: SECRET, target: { kind: 'document', id: 'd' }, contentHash: 'h', createdBy: 'bravo', signers: [{ signerId: 'signer-0', email: `${SECRET}@x.test`, status: 'pending' }] })).signRequestId;
  // ISO-10 commerce org routes — bravo's product, and a stored cart line in bravo's cart, so a
  // refused cart write that reached bravo's cart would change what bravo reads back.
  const bprod = await bravo('POST', `/host/openwop-app/commerce/orgs/${enc(bOrgId)}/products`, { type: 'physical', name: `bravo product ${SECRET}`, price: 1000 });
  expect(bprod.status, bprod.text).toBeLessThan(300);
  ids.product = String(bprod.json?.productId ?? (bprod.json?.product as { productId?: string } | undefined)?.productId);
  const bcart = await bravo('PUT', `/host/openwop-app/commerce/orgs/${enc(bOrgId)}/cart/items/${enc(ids.product)}`, { quantity: 2 });
  expect(bcart.status, bcart.text).toBeLessThan(300);
  // ISO-10 agent routes — bravo's own user agent (its system prompt carries the marker; its persona must not contain B_SLUG, because a 404 echoes the id alpha asked for).
  const bagent = await bravo('POST', '/host/openwop-app/agents', { persona: 'iso10-b-agent', modelClass: 'chat', systemPrompt: `prompt ${SECRET}` });
  expect(bagent.status, bagent.text).toBe(201);
  ids.userAgent = String(bagent.json?.agentId);
  {
    const d = getToggleDefault('agent-deployments');
    if (!d) throw new Error('no toggle agent-deployments');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  // Bravo's agent-eval suite (its task input carries the secret) and capture on for its agent.
  {
    const d = getToggleDefault('evals');
    if (!d) throw new Error('no toggle evals');
    await saveConfig({ ...d, status: 'on' }, 'test');
  }
  const esuite = await bravo('PUT', `/host/openwop-app/agent-evals/suites/${EVS}`, {
    suiteId: 'iso10.evals.bravo', version: '1.0.0', modes: ['golden'], thresholds: { passScore: 1 },
    tasks: [{ taskId: 'iso10', input: { q: SECRET }, expected: { kind: 'golden', match: { strategy: 'contains', value: 'done' } } }],
  });
  expect(esuite.status, esuite.text).toBe(200);
  const ecap = await bravo('PUT', `/host/openwop-app/agent-evals/capture/${enc(ids.userAgent)}`, { enabled: true });
  expect(ecap.status, ecap.text).toBe(200);
  // The profile, knowledge, readiness and twin routes name a ROSTER entry (`getRosterEntry`).
  ids.roster = (await createRosterEntry({ tenantId: T_B, persona: 'iso10-b-roster', agentRef: { agentId: ids.userAgent } })).rosterId;
  for (const pinPath of ['pinned-agents', 'pinned-chat-agents']) {
    const pinned = await bravo('PUT', `/host/openwop-app/profiles/me/${pinPath}/${enc(ids.roster)}`);
    expect(pinned.status, pinned.text).toBe(200);
  }
  const bound = await bravo('POST', '/host/openwop-app/profiles/me/knowledge/bindings', { collectionId: ids.kbCollection });
  expect(bound.status, bound.text).toBe(201);
  // Bravo's advisory board, seated with that roster entry.
  const board = await bravo('POST', '/host/openwop-app/advisors/boards', { orgId: bOrgId, name: 'iso10 board', advisors: [ids.roster] });
  expect(board.status, board.text).toBe(201);
  ids.board = String(board.json?.boardId);
  ids.boardHandle = String(board.json?.handle);
  { const d = getToggleDefault('twin-recall'); if (!d) throw new Error('no toggle twin-recall'); await saveConfig({ ...d, status: 'on' }, 'test'); }
  // Bravo's profile for that entry, so bravo's own profile read answers and a refused
  // profile or capability write that reached it would change what bravo reads back.
  const bprof = await bravo('PUT', `/host/openwop-app/agents/${enc(ids.roster)}/profile`, { roleKey: 'r', autonomy: { specLevel: 'draft-only' } });
  expect(bprof.status, bprof.text).toBeLessThan(300);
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
  // The artifact projection's own id for that revision, read from bravo's revision list.
  const artRevs = await bravo('GET', `/host/openwop-app/artifacts/${enc(`document:${ids.doc}`)}/revisions`);
  expect(artRevs.status, artRevs.text).toBe(200);
  ids.artRevision = String(((artRevs.json?.revisions ?? artRevs.json?.items) as Array<{ revisionId?: string }> | undefined)?.[0]?.revisionId);
  expect(ids.artRevision, artRevs.text).not.toBe('undefined');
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
  // Close the app's storage before the replay file drops its database: an open
  // pool there gets its connections cut, which surfaced as an unhandled error.
  await appStorage?.close().catch(() => undefined);
  appStorage = null;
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
  { routes: ['GET /host/openwop-app/runs/:runId/actor-trail'], method: 'GET', path: () => `${H}/runs/${ids.run}/actor-trail`, refuse: NF, ownerOk: true },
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
  // Promote reads the hook by (caller tenant, org, id) before any scope check, so bravo's
  // hook is the same 404 as a missing one; bravo's bank reads identical afterwards.
  { routes: ['POST /host/openwop-app/campaign-brief/hooks/:hookId/promote'], method: 'POST',
    path: () => `${H}/campaign-brief/hooks/${enc(ids.hook)}/promote`, body: () => ({ orgId: ids.org, status: 'proven' }), refuse: NF,
    snapshot: async () => (await bravo('GET', `${H}/campaign-brief/hooks?orgId=${enc(ids.org)}`)).text,
    control: async () => { const b = await bravo('GET', `${H}/campaign-brief/hooks?orgId=${enc(ids.org)}`); expect(b.text, b.text.slice(0, 300)).toContain(ids.hook); } },
  // ADR-1347 D2 — a verdict on another workspace's copy: refused, and no line lands in bravo's bank.
  { routes: ['POST /host/openwop-app/scene-composer/orgs/:orgId/compose'], method: 'POST', path: () => `${H}/scene-composer/orgs/${enc(ids.org)}/compose`, body: () => ({ scene: { assetId: 'masset:any' }, items: [{ assetId: 'masset:any' }] }), refuse: NF },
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
  // ADR 1296 (CRM-13): won, lost and open deals per campaign of the org.
  { routes: ['GET /host/openwop-app/campaign-intel/orgs/:orgId/revenue'], method: 'GET', path: () => `${H}/campaign-intel/orgs/${enc(ids.org)}/revenue`, refuse: [403], note: 'campaign-intel guard: 403 for any org without workspace:read, existing or not (no existence oracle)', ownerOk: true },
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
  { routes: ['GET /host/openwop-app/campaign-autopilot/campaigns/:campaignId/preflight'], method: 'GET', path: () => `${CAMPAIGN_AP()}/preflight`, refuse: NF, ownerOk: true },
  // Launch loads the campaign in the caller's tenant (`loadCampaignScoped`) before it plans
  // or starts anything; bravo's campaign and launch plan read identical afterwards.
  { routes: ['POST /host/openwop-app/campaign-autopilot/campaigns/:campaignId/launch'], method: 'POST', path: () => `${CAMPAIGN_AP()}/launch`, body: () => ({}), refuse: NF,
    snapshot: async () => [(await bravo('GET', `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}`)).text, (await bravo('GET', `${CAMPAIGN_AP()}/launch-plan`)).text].join('\n') },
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
  // ADR 1099 D11/D12 — the grant is checked before the section, the file or the button is looked up.
  { routes: ['GET /host/openwop-app/collab/grants/:grantId/sections/:sectionId/assets/:assetId'], method: 'GET', path: () => `${H}/collab/grants/${ids.grant}/sections/any.section/assets/any`, refuse: NF, intact: attachmentIntact },
  { routes: ['POST /host/openwop-app/collab/grants/:grantId/sections/:sectionId/actions/:actionId'], method: 'POST', path: () => `${H}/collab/grants/${ids.grant}/sections/any.section/actions/any`, body: () => ({ input: {} }), refuse: NF, intact: attachmentIntact },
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

// Issue 6235 — deleting bravo's report definition: no such client, before any report is read.
CLIENT_REPORT_SCHEDULE_CASES.push({
  routes: ['DELETE /host/openwop-app/campaign-ops/clients/:orgId/report-definitions/:definitionId'], method: 'DELETE',
  path: () => `${H}/campaign-ops/clients/${enc(ids.org)}/report-definitions/rdef_any`, refuse: NF,
  refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Client not found.'); },
});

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
  { routes: ['GET /host/openwop-app/cms/orgs/:orgId/pages/:pageId/simulated-visits'], method: 'GET',
    path: () => `${H}/cms/orgs/${enc(ids.org)}/pages/${enc(ids.page)}/simulated-visits`, refuse: NF, ownerOk: true },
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
  { routes: ['POST /host/openwop-app/cms/orgs/:orgId/redirects/import'], method: 'POST', path: () => `${REDIRECTS()}/import`, body: () => ({ csv: 'from,to\n/alpha,/x\n' }), refuse: NF, snapshot: redirectState },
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
// Issue 7219 — sending bravo's signer another invite: refused through bravo's org, and
// refused when alpha names its own org with bravo's request.
const RESEND = 'POST /host/openwop-app/crm/orgs/:orgId/sign-requests/:signRequestId/resend';
const notResent = async (): Promise<void> => { const r = await getSignRequestById(ids.signRequest); expect(r?.signers[0]?.status).toBe('pending'); expect(r?.signers[0]).not.toHaveProperty('inviteResentAt'); };
const SIGN_CASES: Case[] = [
  { routes: [RESEND], note: "bravo's org", method: 'POST', path: () => `${H}/crm/orgs/${enc(ids.org)}/sign-requests/${enc(ids.signRequest)}/resend`, refuse: NF, intact: notResent },
  { routes: [RESEND], note: "alpha's org", method: 'POST', path: () => `${H}/crm/orgs/${enc(alphaOrgId)}/sign-requests/${enc(ids.signRequest)}/resend`, refuse: NF, intact: notResent,
    refusedBy: (r) => { expect(r.json?.message, r.text).toBe('Sign request not found.'); } },
];

const COUPON_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/commerce/orgs/:orgId/coupons/:couponId'], method: 'PATCH', path: () => `${COUPONS()}/${enc(ids.coupon)}`, body: () => ({ active: false }), refuse: NF,
    intact: async () => { const r = await bravo('GET', COUPONS()); expect((r.json?.coupons as Array<{ couponId: string; active: boolean }>).find((c) => c.couponId === ids.coupon)?.active, r.text).toBe(true); } },
  // ADR 1328 D7 — stopping the charges of a person in bravo's workspace.
  { routes: ['POST /host/openwop-app/consent/orgs/:orgId/subjects/:subjectKey/stop-charges'], method: 'POST', path: () => `${H}/consent/orgs/${enc(ids.org)}/subjects/alpha-was-here/stop-charges`, body: () => ({}), refuse: NF,
    intact: async () => { expect((await getProductSubscription(T_B, ids.org, ids.productSub))?.status).toBe('active'); } },
  // COM-06 (ADR-1328 D7) — confirming that bravo's subscription ended in Stripe.
  { routes: ['POST /host/openwop-app/commerce/orgs/:orgId/subscriptions/:subscriptionId/confirm-ended'], method: 'POST', path: () => `${H}/commerce/orgs/${enc(ids.org)}/subscriptions/${enc(ids.productSub)}/confirm-ended`, body: () => ({ reason: 'alpha was here', endedInStripe: true }), refuse: NF,
    intact: async () => { const s = await getProductSubscription(T_B, ids.org, ids.productSub); expect(s?.status).toBe('active'); expect(s).not.toHaveProperty('endConfirmedAt'); } },
];

// ANL-13 — the live visitor count names an org; alpha naming bravo's is refused
// before any event is read, and bravo's own read answers.
const LIVE_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/page-speed'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/page-speed`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/analytics/orgs/:orgId/ai-visits'], method: 'GET', path: () => `${H}/analytics/orgs/${enc(ids.org)}/ai-visits`, refuse: NF, ownerOk: true },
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

// ISO-10 experiments and funnels, the rest of each family. Every route is org-scoped
// through `authorizeOrgScope`: alpha naming bravo's client org is the same 404 as a
// missing org, before any experiment or funnel is read or written, and bravo's
// experiment and funnel are unchanged after every refused write.
const EXO = (suffix = ''): string => `${H}/experiments/orgs/${enc(ids.org)}${suffix}`;
const EXR = '/host/openwop-app/experiments/orgs/:orgId';
const experimentState = async (): Promise<string> => JSON.stringify(await getExperiment(T_B, ids.org, ids.experiment));
const EX_READ = (route: string, path: () => string): Case => ({ routes: [`GET ${EXR}${route}`], method: 'GET', path, refuse: NF, ownerOk: true });
const EX_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${EXR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: experimentState });
const EXPERIMENT_ORG_CASES: Case[] = [
  EX_READ('/experiments', () => EXO('/experiments')),
  EX_READ('/experiments/:experimentId/gates', () => EXPERIMENT('/gates')),
  EX_READ('/experiments/:experimentId/results', () => EXPERIMENT('/results')),
  EX_READ('/power', () => EXO('/power?baselineRate=0.1&mde=0.02&alpha=0.05&power=0.8')),
  EX_WRITE('POST', '/experiments', () => EXO('/experiments'), { name: 'alpha-was-here' }),
  EX_WRITE('PATCH', '/experiments/:experimentId', () => EXPERIMENT(), { name: 'stolen' }),
  EX_WRITE('DELETE', '/experiments/:experimentId', () => EXPERIMENT()),
  EX_WRITE('POST', '/experiments/:experimentId/abandon', () => EXPERIMENT('/abandon'), {}),
  EX_WRITE('POST', '/experiments/:experimentId/dismiss-rollback-note', () => EXPERIMENT('/dismiss-rollback-note'), {}),
  EX_WRITE('POST', '/experiments/:experimentId/epoch', () => EXPERIMENT('/epoch'), {}),
  EX_WRITE('POST', '/experiments/:experimentId/launch', () => EXPERIMENT('/launch'), {}),
  EX_WRITE('POST', '/experiments/:experimentId/lock', () => EXPERIMENT('/lock'), {}),
  EX_WRITE('POST', '/experiments/:experimentId/promote', () => EXPERIMENT('/promote'), { arm: 'b' }),
  EX_WRITE('POST', '/experiments/:experimentId/stop', () => EXPERIMENT('/stop'), {}),
];
const FNO = (suffix = ''): string => `${H}/funnels/orgs/${enc(ids.org)}${suffix}`;
const FNF = (suffix = ''): string => FNO(`/funnels/${enc(ids.funnel)}${suffix}`);
const FNR = '/host/openwop-app/funnels/orgs/:orgId';
const funnelState = async (): Promise<string> => JSON.stringify(await getFunnel(T_B, ids.org, ids.funnel));
const FN_READ = (route: string, path: () => string, ownerOk = true): Case => ({ routes: [`GET ${FNR}${route}`], method: 'GET', path, refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const FN_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} ${FNR}${route}`], method, path, ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: funnelState });
const FUNNEL_ORG_CASES: Case[] = [
  FN_READ('/blueprints', () => FNO('/blueprints')),
  FN_READ('/funnels', () => FNO('/funnels')),
  FN_READ('/funnels/:funnelId/steps/:stepId/experiment/results', () => FNF('/steps/step-1/experiment/results'), false),
  FN_WRITE('POST', '/funnels', () => FNO('/funnels'), { name: 'alpha-was-here' }),
  FN_WRITE('POST', '/generate', () => FNO('/generate'), { goal: 'x' }),
  FN_WRITE('PATCH', '/funnels/:funnelId', () => FNF(), { name: 'stolen' }),
  FN_WRITE('DELETE', '/funnels/:funnelId', () => FNF()),
  FN_WRITE('POST', '/funnels/:funnelId/archive', () => FNF('/archive'), {}),
  FN_WRITE('POST', '/funnels/:funnelId/publish', () => FNF('/publish'), {}),
  FN_WRITE('POST', '/funnels/:funnelId/unpublish', () => FNF('/unpublish'), {}),
  FN_WRITE('POST', '/funnels/:funnelId/stats/rebuild', () => FNF('/stats/rebuild'), {}),
  FN_WRITE('POST', '/funnels/:funnelId/steps/:stepId/experiment', () => FNF('/steps/step-1/experiment'), {}),
  FN_WRITE('DELETE', '/funnels/:funnelId/steps/:stepId/experiment', () => FNF('/steps/step-1/experiment')),
];

// ISO-10 CRM org routes — companies, deals, tasks, pipelines, fields, activities, booking
// links, sign requests, merges, reports, import and export. Every route goes through
// `authorizeOrgScope` for the path's org (orgRoutes, bookingRoutes, signRoutes): alpha
// naming bravo's client org is the same 404 as a missing org, before any record is read
// or written. A refused write leaves bravo's list of that resource unchanged.
const CRM_SUPPRESSED = 'bravo-suppressed@example.com';
const CRMO = (suffix = ''): string => `${H}/crm/orgs/${enc(ids.org)}${suffix}`;
const CRMR = '/host/openwop-app/crm/orgs/:orgId';
const crmList = (resource: string) => async (): Promise<string> => (await bravo('GET', CRMO(`/${resource}`))).text;
const CRM_QUERY: Record<string, string> = { '/duplicates': '?entityType=company', '/export': '?entityType=companies' };
const CRM_FILL = (route: string): string => route
  .replace(':companyId', enc(ids.company)).replace(/:[A-Za-z]+/g, 'x-1') + (CRM_QUERY[route] ?? '');
const CRM_READ = (route: string, ownerOk = !route.includes(':') || route.startsWith('/companies/:companyId')): Case =>
  ({ routes: [`GET ${CRMR}${route}`], method: 'GET', path: () => CRMO(CRM_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CRM_WRITE = (method: string, route: string, body?: unknown): Case => {
  const resource = route.split('/')[1] === 'company-merge-events' ? 'companies' : route.split('/')[1] === 'import' ? 'companies' : route.split('/')[1];
  return { routes: [`${method} ${CRMR}${route}`], method, path: () => CRMO(CRM_FILL(route)), ...(body !== undefined ? { body: () => body } : {}), refuse: NF, snapshot: crmList(resource) };
};
const CRM_ORG_CASES: Case[] = [
  ...['/activities', '/booking-links', '/booking-links/:bookingLinkId', '/booking-links/:bookingLinkId/bookings', '/companies', '/companies/:companyId',
    '/company-merge-events', '/deals', '/deals/:dealId', '/deals/:dealId/stage-history', '/duplicates', '/export', '/fields', '/pipelines',
    '/reports/pipeline', '/sign-requests', '/sign-requests/:signRequestId', '/tasks', '/tasks/:taskId'].map((r) => CRM_READ(r)),
  CRM_WRITE('POST', '/activities', { kind: 'note', body: 'alpha-was-here' }),
  CRM_WRITE('POST', '/booking-links', { name: 'alpha-was-here' }),
  CRM_WRITE('PATCH', '/booking-links/:bookingLinkId', { name: 'stolen' }),
  CRM_WRITE('DELETE', '/booking-links/:bookingLinkId'),
  CRM_WRITE('POST', '/companies', { name: 'alpha-was-here' }),
  CRM_WRITE('PATCH', '/companies/:companyId', { name: 'stolen' }),
  CRM_WRITE('DELETE', '/companies/:companyId'),
  CRM_WRITE('POST', '/companies/:companyId/merge', { intoCompanyId: 'x-1' }),
  CRM_WRITE('POST', '/company-merge-events/:id/unmerge', {}),
  CRM_WRITE('POST', '/deals', { name: 'alpha-was-here' }),
  CRM_WRITE('PATCH', '/deals/:dealId', { name: 'stolen' }),
  CRM_WRITE('DELETE', '/deals/:dealId'),
  CRM_WRITE('POST', '/fields', { entity: 'contact', key: 'alpha', label: 'alpha', type: 'text' }),
  CRM_WRITE('DELETE', '/fields/:defId'),
  CRM_WRITE('POST', '/import', { kind: 'companies', rows: [] }),
  CRM_WRITE('POST', '/pipelines', { name: 'alpha-was-here' }),
  CRM_WRITE('PATCH', '/pipelines/:pipelineId', { name: 'stolen' }),
  CRM_WRITE('DELETE', '/pipelines/:pipelineId'),
  CRM_WRITE('POST', '/sign-requests', { title: 'alpha-was-here' }),
  CRM_WRITE('POST', '/sign-requests/:signRequestId/void', {}),
  CRM_WRITE('POST', '/tasks', { title: 'alpha-was-here' }),
  CRM_WRITE('PATCH', '/tasks/:taskId', { title: 'stolen' }),
  CRM_WRITE('DELETE', '/tasks/:taskId'),
];

// ISO-10 commerce org routes: products, fields, price lists, cart, orders, refunds,
// payments, payouts, quotes, subscriptions, affiliates, reports, and the UCP client and
// buyer lanes. Every route goes through commerce's `authz` (`authorizeOrgScope` for the
// path's org, then the plan check), so alpha naming bravo's client org is the same 404 as
// a missing org, and bravo's list of that resource is unchanged after a refused write.
const COMO = (suffix = ''): string => `${H}/commerce/orgs/${enc(ids.org)}${suffix}`;
const COMR = '/host/openwop-app/commerce/orgs/:orgId';
const COM_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1') + (route === '/price' ? `?productId=${enc(ids.product)}` : '');
/** Bravo's cart without its `updatedAt`: with no stored cart, `getCart` answers a fresh one
 *  stamped with the clock, so only the cart's identity and lines are compared. */
const comSnapshot = async (list: string): Promise<string> => {
  const r = await bravo('GET', COMO(list));
  if (list !== '/cart') return r.text;
  const c = r.json as { cartId?: string; lines?: unknown } | undefined;
  return JSON.stringify({ status: r.status, cartId: c?.cartId, lines: c?.lines });
};
const COM_READ = (route: string): Case =>
  ({ routes: [`GET ${COMR}${route}`], method: 'GET', path: () => COMO(COM_FILL(route)), refuse: NF, ...(route.includes(':') ? {} : { ownerOk: true }) });
const COM_WRITE = (method: string, route: string, list: string): Case =>
  ({ routes: [`${method} ${COMR}${route}`], method, path: () => COMO(COM_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: () => comSnapshot(list) });
const COMMERCE_ORG_CASES: Case[] = [
  COM_WRITE('DELETE', '/cart', '/cart'),
  COM_WRITE('DELETE', '/price-lists/:priceListId', '/price-lists'),
  COM_WRITE('DELETE', '/product-fields/:defId', '/product-fields'),
  COM_WRITE('DELETE', '/products/:productId', '/products'),
  COM_WRITE('DELETE', '/subscriptions/:subscriptionId', '/subscriptions'),
  COM_WRITE('DELETE', '/ucp/clients/:clientId', '/ucp/clients'),
  COM_READ('/affiliates'),
  COM_READ('/affiliates/payouts.csv'),
  COM_READ('/cart'),
  COM_READ('/coupons'),
  COM_READ('/orders'),
  COM_READ('/orders/:orderId'),
  COM_READ('/orders/:orderId/refunds'),
  COM_READ('/payments'),
  COM_READ('/payouts'),
  COM_READ('/price'),
  COM_READ('/price-lists'),
  COM_READ('/product-fields'),
  COM_READ('/products'),
  COM_READ('/products/:productId'),
  COM_READ('/products/:productId/media'),
  COM_READ('/products/:productId/movements'),
  COM_READ('/quotes'),
  COM_READ('/quotes/:quoteId'),
  COM_READ('/quotes/:quoteId/revisions'),
  COM_READ('/reports/summary'),
  COM_READ('/subscriptions'),
  COM_READ('/ucp-buyer/purchases'),
  COM_READ('/ucp-buyer/purchases/:purchaseId'),
  COM_READ('/ucp/clients'),
  COM_WRITE('PATCH', '/price-lists/:priceListId', '/price-lists'),
  COM_WRITE('PATCH', '/products/:productId', '/products'),
  COM_WRITE('PATCH', '/quotes/:quoteId', '/quotes'),
  COM_WRITE('POST', '/affiliates', '/affiliates'),
  COM_WRITE('POST', '/affiliates/:affiliateId/payout', '/affiliates'),
  COM_WRITE('POST', '/affiliates/:affiliateId/redact', '/affiliates'),
  COM_WRITE('POST', '/cart/checkout', '/cart'),
  COM_WRITE('POST', '/coupons', '/coupons'),
  COM_WRITE('POST', '/orders', '/orders'),
  COM_WRITE('POST', '/orders/:orderId/cancel', '/orders'),
  COM_WRITE('POST', '/orders/:orderId/fulfillment', '/orders'),
  COM_WRITE('POST', '/orders/:orderId/partial-refund', '/orders'),
  COM_WRITE('POST', '/orders/:orderId/pay', '/orders'),
  COM_WRITE('POST', '/orders/:orderId/refund', '/orders'),
  COM_WRITE('POST', '/price-lists', '/price-lists'),
  COM_WRITE('POST', '/product-fields', '/product-fields'),
  COM_WRITE('POST', '/products', '/products'),
  COM_WRITE('POST', '/quotes', '/quotes'),
  COM_WRITE('POST', '/quotes/:quoteId/accept', '/quotes'),
  COM_WRITE('POST', '/quotes/:quoteId/decline', '/quotes'),
  COM_WRITE('POST', '/quotes/:quoteId/send', '/quotes'),
  COM_WRITE('POST', '/subscriptions', '/subscriptions'),
  COM_WRITE('POST', '/subscriptions/:subscriptionId/cycle', '/subscriptions'),
  COM_WRITE('POST', '/ucp-buyer/catalog-search', '/ucp-buyer/purchases'),
  COM_WRITE('POST', '/ucp-buyer/discover', '/ucp-buyer/purchases'),
  COM_WRITE('POST', '/ucp-buyer/purchases', '/ucp-buyer/purchases'),
  COM_WRITE('POST', '/ucp-buyer/purchases/:purchaseId/checkout', '/ucp-buyer/purchases'),
  COM_WRITE('POST', '/ucp-buyer/purchases/:purchaseId/close', '/ucp-buyer/purchases'),
  COM_WRITE('POST', '/ucp-buyer/purchases/:purchaseId/track', '/ucp-buyer/purchases'),
  COM_WRITE('POST', '/ucp/clients', '/ucp/clients'),
  COM_WRITE('PUT', '/cart/items/:productId', '/cart'),
  COM_WRITE('PUT', '/orders/:orderId/project', '/orders'),
];

// ISO-10 campaign-ops client routes: the client record, approvers, assets, change sets,
// collaborators and grants, intakes, jobs, memory, report definitions and reports,
// requests, agent bindings, autonomy default and team. Every route goes through
// `authorizeClient` (campaign-ops `routes.ts`), which answers a client the caller cannot
// read with the same 404 as a missing one; the collaboration and reports routers call it
// after their own sub-toggle. Bravo's read of that resource is unchanged after a refused write.
const COPSO = (suffix = ''): string => `${H}/campaign-ops/clients/${enc(ids.org)}${suffix}`;
const COPSR = '/host/openwop-app/campaign-ops/clients/:orgId';
const COPS_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const COPS_READ = (route: string): Case =>
  ({ routes: [`GET ${COPSR}${route}`], method: 'GET', path: () => COPSO(COPS_FILL(route)), refuse: NF, ...(route.includes(':') ? {} : { ownerOk: true }) });
const COPS_WRITE = (method: string, route: string, list: string): Case =>
  ({ routes: [`${method} ${COPSR}${route}`], method, path: () => COPSO(COPS_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', COPSO(list))).text });
const CAMPAIGN_OPS_CLIENT_CASES: Case[] = [
  COPS_WRITE('DELETE', '/agent-bindings/:bindingId', '/agent-bindings'),
  COPS_WRITE('DELETE', '/approvers/:approverId', '/approvers'),
  COPS_WRITE('DELETE', '/assets/:assetId', '/assets'),
  COPS_WRITE('DELETE', '/collaborators/:collaboratorId/grants/:grantId', '/collaborators'),
  COPS_WRITE('DELETE', '/memory', '/memory/notes'),
  COPS_WRITE('DELETE', '/memory/notes/:noteId', '/memory/notes'),
  COPS_READ(''),
  COPS_READ('/agent-bindings'),
  COPS_READ('/approvals/:approvalId/job'),
  COPS_READ('/approvers'),
  COPS_READ('/asset-candidates'),
  COPS_READ('/assets'),
  COPS_READ('/assets/:assetId'),
  COPS_READ('/autonomy-default'),
  COPS_READ('/change-sets'),
  COPS_READ('/change-sets/:changeSetId'),
  COPS_READ('/collaborators'),
  COPS_READ('/collaborators/audit'),
  COPS_READ('/collaborators/grantable'),
  COPS_READ('/intakes'),
  COPS_READ('/intakes/:intakeId'),
  COPS_READ('/intakes/:intakeId/files/:fileId'),
  COPS_READ('/jobs'),
  COPS_READ('/jobs/:jobId'),
  COPS_READ('/memory/notes'),
  COPS_READ('/memory/proposals'),
  COPS_READ('/memory/recall'),
  COPS_READ('/memory/sources'),
  COPS_READ('/report-definitions'),
  COPS_READ('/report-definitions/:definitionId'),
  COPS_READ('/reports'),
  COPS_READ('/reports/:reportId'),
  COPS_READ('/requests'),
  COPS_READ('/requests/:requestId'),
  COPS_READ('/runs/:runId/memory-receipts'),
  COPS_READ('/team'),
  COPS_WRITE('PATCH', '', ''),
  COPS_WRITE('PATCH', '/report-definitions/:definitionId', '/report-definitions'),
  COPS_WRITE('PATCH', '/requests/:requestId', '/requests'),
  COPS_WRITE('POST', '/approvers', '/approvers'),
  COPS_WRITE('POST', '/assets', '/assets'),
  COPS_WRITE('POST', '/assets/:assetId/refresh', '/assets'),
  COPS_WRITE('POST', '/change-sets/:changeSetId/approval-links', '/change-sets'),
  COPS_WRITE('POST', '/change-sets/:changeSetId/request-approval', '/change-sets'),
  COPS_WRITE('POST', '/collaborators', '/collaborators'),
  COPS_WRITE('POST', '/collaborators/:collaboratorId/grants', '/collaborators'),
  COPS_WRITE('POST', '/collaborators/:collaboratorId/status', '/collaborators'),
  COPS_WRITE('POST', '/intakes/:intakeId/accept', '/intakes'),
  COPS_WRITE('POST', '/intakes/:intakeId/reject', '/intakes'),
  COPS_WRITE('POST', '/memory/notes', '/memory/notes'),
  COPS_WRITE('POST', '/memory/proposals/:proposalId/approve', '/memory/notes'),
  COPS_WRITE('POST', '/memory/proposals/:proposalId/reject', '/memory/notes'),
  COPS_WRITE('POST', '/report-definitions', '/report-definitions'),
  COPS_WRITE('POST', '/report-definitions/:definitionId/reports', '/report-definitions'),
  COPS_WRITE('POST', '/report-definitions/:definitionId/runs', '/report-definitions'),
  COPS_WRITE('POST', '/reports/:reportId/links', '/reports'),
  COPS_WRITE('POST', '/reports/:reportId/withdraw', '/reports'),
  COPS_WRITE('POST', '/requests', '/requests'),
  COPS_WRITE('POST', '/requests/:requestId/answers', '/requests'),
  COPS_WRITE('PUT', '/agent-bindings', '/agent-bindings'),
  COPS_WRITE('PUT', '/autonomy-default', '/autonomy-default'),
  COPS_WRITE('PUT', '/memory/sources', '/memory/notes'),
];

// ISO-10 CMS org routes: pages, versions, review, publish and schedule, page experiments,
// locales and translation, shared sections, language settings and locale grants. Every
// route goes through `requireCmsScope` (`cms/cmsScope.ts`), which sends any org but the
// reserved system site through `requireOrgScope`: alpha naming bravo's client org is the
// same 404 as a missing org. `:pageId` and `:versionId` are bravo's own page and version,
// and bravo's read of that page, list or setting is unchanged after a refused write.
const CMSO = (suffix = ''): string => `${H}/cms/orgs/${enc(ids.org)}${suffix}`;
const CMSR = '/host/openwop-app/cms/orgs/:orgId';
const CMS_FILL = (route: string): string => route
  .replace(':pageId', enc(ids.page)).replace(':versionId', enc(ids.pageVersion)).replace(/:[A-Za-z]+/g, 'x-1');
const CMS_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CMSR}${route}`], method: 'GET', path: () => CMSO(CMS_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
/** Bravo's read, without the language settings' `updatedAt`: an org that never configured
 *  localization reads a skeleton stamped with the clock (`host/contentLocales.ts`). */
const cmsSnapshot = async (read: string): Promise<string> => {
  const r = await bravo('GET', CMSO(CMS_FILL(read)));
  if (read !== '/language-settings') return r.text;
  const { updatedAt: _at, ...rest } = (r.json ?? {}) as Record<string, unknown>;
  return JSON.stringify({ status: r.status, ...rest });
};
const CMS_BODY: Record<string, unknown> = {
  '/language-settings': { baseLocale: 'en', supportedLocales: ['fr'], autoTranslateOnPublish: true },
};
const CMS_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CMSR}${route}`], method, path: () => CMSO(CMS_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => CMS_BODY[route] ?? { title: 'alpha-was-here' } }), refuse: NF,
    snapshot: () => cmsSnapshot(read) });
const CMS_ORG_CASES: Case[] = [
  CMS_WRITE('DELETE', '/pages/:pageId', '/pages/:pageId'),
  CMS_WRITE('DELETE', '/pages/:pageId/experiments/:experimentId', '/pages/:pageId/experiments'),
  CMS_WRITE('DELETE', '/pages/:pageId/schedule', '/pages/:pageId'),
  CMS_WRITE('DELETE', '/pages/:pageId/schedule-unpublish', '/pages/:pageId'),
  CMS_WRITE('DELETE', '/shared-sections/:sharedSectionId', '/shared-sections'),
  CMS_READ('/language-settings', true),
  CMS_READ('/locale-grants', true),
  CMS_READ('/locale-grants/mine', true),
  CMS_READ('/pages', true),
  CMS_READ('/pages/:pageId', true),
  CMS_READ('/pages/:pageId/experiments', true),
  CMS_READ('/pages/:pageId/experiments/:experimentId', false),
  CMS_READ('/pages/:pageId/experiments/:experimentId/gates', false),
  CMS_READ('/pages/:pageId/experiments/:experimentId/results', false),
  CMS_READ('/pages/:pageId/review', true),
  CMS_READ('/pages/:pageId/translation-status', true),
  CMS_READ('/pages/:pageId/versions', true),
  CMS_READ('/pages/:pageId/versions/:versionId', true),
  CMS_READ('/pages/by-slug/:slug', false),
  CMS_READ('/shared-sections', true),
  CMS_READ('/shared-sections/:sharedSectionId/pages', false),
  CMS_WRITE('PATCH', '/pages/:pageId', '/pages/:pageId'),
  CMS_WRITE('PATCH', '/pages/:pageId/experiments/:experimentId', '/pages/:pageId/experiments'),
  CMS_WRITE('PATCH', '/shared-sections/:sharedSectionId', '/shared-sections'),
  CMS_WRITE('POST', '/pages', '/pages'),
  CMS_WRITE('POST', '/pages/:pageId/approve', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/archive', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/experiments', '/pages/:pageId/experiments'),
  CMS_WRITE('POST', '/pages/:pageId/experiments/:experimentId/promote', '/pages/:pageId/experiments'),
  CMS_WRITE('POST', '/pages/:pageId/experiments/:experimentId/start', '/pages/:pageId/experiments'),
  CMS_WRITE('POST', '/pages/:pageId/experiments/:experimentId/stop', '/pages/:pageId/experiments'),
  CMS_WRITE('POST', '/pages/:pageId/locales/:locale/publish', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/locales/:locale/unpublish', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/publish', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/reject', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/restore/:versionId', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/schedule', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/schedule-unpublish', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/sections/:sectionId/locales/:locale/confirm-source', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/submit', '/pages/:pageId'),
  CMS_WRITE('POST', '/pages/:pageId/unpublish', '/pages/:pageId'),
  CMS_WRITE('POST', '/rewrite-section', '/pages'),
  CMS_WRITE('POST', '/shared-sections', '/shared-sections'),
  CMS_WRITE('POST', '/translate-section', '/pages'),
  CMS_WRITE('PUT', '/language-settings', '/language-settings'),
  CMS_WRITE('PUT', '/locale-grants', '/locale-grants'),
];

// ISO-10 CRM tenant and lead routes. The contact, segment, field, suppression, sender,
// sync, run and merge-event routes resolve their record inside the CALLER's tenant, so
// alpha naming bravo's contact, segment, custom field or suppressed address is the same
// 404 as a missing record. The lead routes go through `authorizeLeadClient`
// (`crm/leadIntel/routes.ts`): the crm and lead-intelligence toggles, then
// `requireOrgScope` for the path's client org, so alpha naming bravo's client is a 404.
// After each refused write, bravo's read of the record or list is unchanged.
const CRMT = (suffix: string): string => `${H}/crm${suffix}`;
const CRMT_FILL = (route: string): string => route
  .replace(':orgId', enc(ids.org))
  .replace(/^\/merge-events\/:id/, '/merge-events/x-1')
  .replace(':id', enc(ids.contact)).replace(':contactId', enc(ids.contact))
  .replace(':segmentId', enc(ids.segment)).replace(':defId', enc(ids.crmField))
  .replace(':email', enc(CRM_SUPPRESSED)).replace(/:[A-Za-z]+/g, 'x-1');
const CRMT_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET /host/openwop-app/crm${route}`], method: 'GET', path: () => CRMT(CRMT_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
/** Bodies that pass each handler's validation, so the refusal comes from the record
 *  lookup in alpha's tenant and not from a missing field. */
const crmtBody = (route: string): unknown => ({
  '/contacts/:id/convert': { orgId: ids.org },
  '/contacts/:id/merge': { sourceContactId: ids.contact },
  '/contacts/:id/merge-proposal': { sourceContactId: ids.contact },
} as Record<string, unknown>)[route] ?? { name: 'alpha-was-here' };
/** Removing a suppression is idempotent in the CALLER's tenant: alpha's own list has no
 *  such address, so alpha reads `{removed:false}`, and bravo's suppression stays. */
const CRMT_REFUSE: Record<string, number[]> = { '/suppressions/:email': [200] };
const CRMT_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} /host/openwop-app/crm${route}`], method, path: () => CRMT(CRMT_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => crmtBody(route) }), refuse: CRMT_REFUSE[route] ?? NF,
    snapshot: async () => (await bravo('GET', CRMT(CRMT_FILL(read)))).text });
const CRM_TENANT_CASES: Case[] = [
  CRMT_WRITE('DELETE', '/contacts/:id', '/contacts/:id'),
  CRMT_WRITE('DELETE', '/contacts/:id/identifiers', '/contacts/:id'),
  CRMT_WRITE('DELETE', '/fields/:defId', '/fields'),
  CRMT_WRITE('DELETE', '/gmail-sync/:syncId', '/contacts/:id'),
  CRMT_WRITE('DELETE', '/segments/:segmentId', '/segments/:segmentId'),
  CRMT_WRITE('DELETE', '/sms-senders/:number', '/contacts/:id'),
  CRMT_WRITE('DELETE', '/suppressions/:email', '/suppressions'),
  CRMT_READ('/clients/:orgId/leads', true),
  CRMT_READ('/clients/:orgId/leads/:contactId/assessments/:runId', false),
  CRMT_READ('/clients/:orgId/leads/:contactId/grade', false),
  CRMT_READ('/clients/:orgId/leads/:contactId/routing/:epoch', false),
  CRMT_READ('/clients/:orgId/leads/models/:modelId', false),
  CRMT_READ('/clients/:orgId/leads/models/:modelId/versions', false),
  CRMT_READ('/clients/:orgId/leads/models/active', true),
  CRMT_READ('/clients/:orgId/leads/routing-policy', true),
  CRMT_READ('/clients/:orgId/leads/sla-settings', true),
  CRMT_READ('/contacts/:contactId/score', true),
  CRMT_READ('/contacts/:id', true),
  CRMT_READ('/runs/:runId', false),
  CRMT_READ('/segments/:segmentId', true),
  CRMT_READ('/segments/:segmentId/estimate', true),
  CRMT_READ('/segments/:segmentId/insights', true),
  CRMT_READ('/segments/:segmentId/members', true),
  CRMT_WRITE('PATCH', '/contacts/:id', '/contacts/:id'),
  CRMT_WRITE('PATCH', '/gmail-sync/:syncId', '/contacts/:id'),
  CRMT_WRITE('PATCH', '/segments/:segmentId', '/segments/:segmentId'),
  CRMT_WRITE('POST', '/clients/:orgId/leads', '/clients/:orgId/leads'),
  CRMT_WRITE('POST', '/clients/:orgId/leads/:contactId/grade', '/clients/:orgId/leads'),
  CRMT_WRITE('POST', '/clients/:orgId/leads/:contactId/qualify', '/clients/:orgId/leads'),
  CRMT_WRITE('POST', '/clients/:orgId/leads/:contactId/route', '/clients/:orgId/leads'),
  CRMT_WRITE('POST', '/clients/:orgId/leads/models/:modelId', '/clients/:orgId/leads/models/active'),
  CRMT_WRITE('POST', '/clients/:orgId/leads/models/:modelId/activate', '/clients/:orgId/leads/models/active'),
  CRMT_WRITE('POST', '/clients/:orgId/leads/routing-policy', '/clients/:orgId/leads/routing-policy'),
  CRMT_WRITE('POST', '/contacts/:id/convert', '/contacts/:id'),
  CRMT_WRITE('POST', '/contacts/:id/identifiers', '/contacts/:id'),
  CRMT_WRITE('POST', '/contacts/:id/merge', '/contacts/:id'),
  CRMT_WRITE('POST', '/contacts/:id/merge-proposal', '/contacts/:id'),
  CRMT_WRITE('POST', '/contacts/:id/triage', '/contacts/:id'),
  CRMT_WRITE('POST', '/gmail-sync/:syncId/sync-now', '/contacts/:id'),
  CRMT_WRITE('POST', '/merge-events/:id/unmerge', '/contacts/:id'),
  CRMT_WRITE('PUT', '/clients/:orgId/leads/sla-settings', '/clients/:orgId/leads/sla-settings'),
];

// ISO-10 access-control org routes: the org itself, members and ownership, roles, teams,
// groups, invites and collaborators. Every route loads the org through `loadOrgOwned`
// (`routes/accessControl.ts`), which answers an org outside the caller's tenant with the
// same 404 as a missing one, before any member, role or grant is read or written. After
// each refused write (deleting the org, transferring its ownership, adding a member, ...)
// bravo's read of the org or of that list is unchanged.
const ORGSO = (suffix = ''): string => `${H}/orgs/${enc(ids.org)}${suffix}`;
const ORGSR = '/host/openwop-app/orgs/:orgId';
const ORGS_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const ORGS_READ = (route: string): Case =>
  ({ routes: [`GET ${ORGSR}${route}`], method: 'GET', path: () => ORGSO(ORGS_FILL(route)), refuse: NF, ...(route.includes(':') ? {} : { ownerOk: true }) });
const ORGS_WRITE = (method: string, route: string, list: string): Case =>
  ({ routes: [`${method} ${ORGSR}${route}`], method, path: () => ORGSO(ORGS_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', ORGSO(list))).text });
const ORGS_CASES: Case[] = [
  ORGS_WRITE('DELETE', '', ''),
  ORGS_WRITE('DELETE', '/collaborators/:collaboratorId/grants/:grantId', '/collaborators'),
  ORGS_WRITE('DELETE', '/groups/:groupId', '/groups'),
  ORGS_WRITE('DELETE', '/invites/:inviteId', '/invites'),
  ORGS_WRITE('DELETE', '/members/:memberId', '/members'),
  ORGS_WRITE('DELETE', '/roles/:roleId', '/roles'),
  ORGS_WRITE('DELETE', '/teams/:teamId', '/teams'),
  ORGS_READ(''),
  ORGS_READ('/collaborators'),
  ORGS_READ('/collaborators/audit'),
  ORGS_READ('/collaborators/grantable'),
  ORGS_READ('/groups'),
  ORGS_READ('/invites'),
  ORGS_READ('/member-candidates'),
  ORGS_READ('/members'),
  ORGS_READ('/roles'),
  ORGS_READ('/teams'),
  ORGS_WRITE('PATCH', '', ''),
  ORGS_WRITE('PATCH', '/groups/:groupId', '/groups'),
  ORGS_WRITE('PATCH', '/members/:memberId', '/members'),
  ORGS_WRITE('PATCH', '/roles/:roleId', '/roles'),
  ORGS_WRITE('PATCH', '/teams/:teamId', '/teams'),
  ORGS_WRITE('POST', '/collaborators', '/collaborators'),
  ORGS_WRITE('POST', '/collaborators/:collaboratorId/grants', '/collaborators'),
  ORGS_WRITE('POST', '/collaborators/:collaboratorId/grants/:grantId/extend', '/collaborators'),
  ORGS_WRITE('POST', '/groups', '/groups'),
  ORGS_WRITE('POST', '/invites', '/invites'),
  ORGS_WRITE('POST', '/member-lookup', '/members'),
  ORGS_WRITE('POST', '/members', '/members'),
  ORGS_WRITE('POST', '/members/:memberId/link', '/members'),
  ORGS_WRITE('POST', '/members/:memberId/transfer-ownership', '/members'),
  ORGS_WRITE('POST', '/members/add-existing', '/members'),
  ORGS_WRITE('POST', '/roles', '/roles'),
  ORGS_WRITE('POST', '/teams', '/teams'),
];

// ISO-10 email org routes: campaigns and their sends, review and test sends, templates and
// their versions, topics, webhook configs, settings and approvers, deliverability and
// preview. Every route goes through email's `authz` (`authorizeOrgScope` for the path's
// org), so alpha naming bravo's client org is the same 404 as a missing org, and bravo's
// read of that list or setting is unchanged after a refused write.
const EMAILO = (suffix = ''): string => `${H}/email/orgs/${enc(ids.org)}${suffix}`;
const EMAILR = '/host/openwop-app/email/orgs/:orgId';
const EMAIL_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const EMAIL_READ = (route: string): Case =>
  ({ routes: [`GET ${EMAILR}${route}`], method: 'GET', path: () => EMAILO(EMAIL_FILL(route)), refuse: NF, ...(route.includes(':') ? {} : { ownerOk: true }) });
const EMAIL_WRITE = (method: string, route: string, list: string): Case =>
  ({ routes: [`${method} ${EMAILR}${route}`], method, path: () => EMAILO(EMAIL_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', EMAILO(list))).text });
const EMAIL_ORG_CASES: Case[] = [
  EMAIL_WRITE('DELETE', '/campaigns/:campaignId', '/campaigns'),
  EMAIL_WRITE('DELETE', '/templates/:templateId', '/templates'),
  EMAIL_WRITE('DELETE', '/topics/:topicId', '/topics'),
  EMAIL_WRITE('DELETE', '/webhook-configs/:webhookId', '/webhook-configs'),
  EMAIL_READ('/campaigns'),
  EMAIL_READ('/campaigns/:campaignId/engagement'),
  EMAIL_READ('/campaigns/:campaignId/sends'),
  EMAIL_READ('/deliverability'),
  EMAIL_READ('/provider-status'),
  EMAIL_READ('/settings'),
  EMAIL_READ('/templates'),
  EMAIL_READ('/templates/:templateId'),
  EMAIL_READ('/templates/:templateId/versions'),
  EMAIL_READ('/templates/:templateId/versions/:version'),
  EMAIL_READ('/templates/:templateId/versions/:version/diff'),
  EMAIL_READ('/topics'),
  EMAIL_READ('/webhook-configs'),
  EMAIL_WRITE('PATCH', '/templates/:templateId', '/templates'),
  EMAIL_WRITE('PATCH', '/topics/:topicId', '/topics'),
  EMAIL_WRITE('POST', '/campaigns', '/campaigns'),
  EMAIL_WRITE('POST', '/campaigns/:campaignId/send', '/campaigns'),
  EMAIL_WRITE('POST', '/campaigns/:campaignId/submit-review', '/campaigns'),
  EMAIL_WRITE('POST', '/campaigns/:campaignId/test-send', '/campaigns'),
  EMAIL_WRITE('POST', '/campaigns/:campaignId/withdraw-review', '/campaigns'),
  EMAIL_WRITE('POST', '/deliverability/resume', '/deliverability'),
  EMAIL_WRITE('POST', '/preview', '/templates'),
  EMAIL_WRITE('POST', '/templates', '/templates'),
  EMAIL_WRITE('POST', '/templates/:templateId/versions/:version/restore', '/templates'),
  EMAIL_WRITE('POST', '/topics', '/topics'),
  EMAIL_WRITE('POST', '/webhook-configs', '/webhook-configs'),
  EMAIL_WRITE('PUT', '/settings', '/settings'),
  EMAIL_WRITE('PUT', '/settings/approvers', '/settings'),
];

// ISO-10 campaign-orchestration campaign routes: the campaign, its autonomy binding,
// command center and runs, dispatches, links, preflight, progress, variant sets and their
// versions, versions, vetoes, workspace and projection. Each route loads the campaign
// inside the CALLER's tenant, so alpha naming bravo's campaign is the same 404 as a
// missing one. Bravo's read of the campaign (or of its autonomy, variant sets or vetoes)
// is unchanged after a refused write.
const CORCHO = (suffix = ''): string => `${H}/campaign-orchestration/campaigns/${enc(ids.campaign)}${suffix}`;
const CORCHR = '/host/openwop-app/campaign-orchestration/campaigns/:campaignId';
const CORCH_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CORCH_READ = (route: string): Case =>
  ({ routes: [`GET ${CORCHR}${route}`], method: 'GET', path: () => CORCHO(CORCH_FILL(route)), refuse: NF, ...(route.includes(':') ? {} : { ownerOk: true }) });
const CORCH_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CORCHR}${route}`], method, path: () => CORCHO(CORCH_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CORCHO(read))).text });
const CAMPAIGN_ORCH_CASES: Case[] = [
  CORCH_WRITE('DELETE', '', ''),
  CORCH_WRITE('DELETE', '/autonomy', '/autonomy'),
  CORCH_READ(''),
  CORCH_READ('/autonomy'),
  CORCH_READ('/command'),
  CORCH_READ('/command/runs/:runId/definition'),
  CORCH_READ('/dispatches'),
  CORCH_READ('/links'),
  CORCH_READ('/preflight'),
  CORCH_READ('/progress'),
  CORCH_READ('/variant-sets'),
  CORCH_READ('/variant-sets/:setId'),
  CORCH_READ('/variant-sets/:setId/versions'),
  CORCH_READ('/variant-sets/:setId/versions/:version'),
  CORCH_READ('/versions'),
  CORCH_READ('/vetoes'),
  CORCH_READ('/workspace'),
  CORCH_WRITE('PATCH', '', ''),
  CORCH_WRITE('POST', '/project', ''),
  CORCH_WRITE('POST', '/variant-sets', '/variant-sets'),
  CORCH_WRITE('POST', '/vetoes/:vetoId', '/vetoes'),
  CORCH_WRITE('PUT', '/autonomy', '/autonomy'),
  CORCH_WRITE('PUT', '/variant-sets/:setId', '/variant-sets'),
];

// ISO-10 agent routes: a user agent's record and dispatch, its profile and capabilities,
// connection readiness, knowledge (bindings, collections, documents, notes, retrieval,
// memory) and twin. `:agentId` is bravo's OWN user agent (`storage.getUserAgent(tenantId,
// …)`, ADR 0379 P1) and `:id` is bravo's roster entry for it (`getRosterEntry(tenantId, …)`);
// both resolve inside the caller's tenant, so alpha naming either is the same 404 as a
// missing agent. Built-in manifest agents are
// shared by design and are not used here. Bravo's read of the agent, its profile, its
// knowledge or its twin is unchanged after a refused write.
const AGENTO = (suffix: string): string => `${H}/agents${suffix}`;
const AGENT_FILL = (route: string): string => route
  .replace(':agentId', enc(ids.userAgent)).replace(':id', enc(ids.roster)).replace(/:[A-Za-z]+/g, 'x-1');
const AGENT_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET /host/openwop-app/agents${route}`], method: 'GET', path: () => AGENTO(AGENT_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const AGENT_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} /host/openwop-app/agents${route}`], method, path: () => AGENTO(AGENT_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', AGENTO(AGENT_FILL(read)))).text });
const AGENT_CASES: Case[] = [
  AGENT_WRITE('DELETE', '/:agentId', '/:agentId'),
  AGENT_WRITE('DELETE', '/:id/capabilities/:capabilityId', '/:id/profile'),
  AGENT_WRITE('DELETE', '/:id/knowledge/bindings/:collectionId', '/:id/knowledge'),
  AGENT_WRITE('DELETE', '/:id/knowledge/collections/:collectionId/documents/:documentId', '/:id/knowledge'),
  AGENT_WRITE('DELETE', '/:id/knowledge/notes/:noteId', '/:id/knowledge'),
  AGENT_WRITE('DELETE', '/:id/twin', '/:id/twin'),
  AGENT_READ('/:agentId', true),
  AGENT_READ('/:id/connection-readiness', true),
  AGENT_READ('/:id/knowledge', true),
  AGENT_READ('/:id/knowledge/notes', true),
  AGENT_READ('/:id/profile', true),
  AGENT_READ('/:id/twin', true),
  AGENT_WRITE('PATCH', '/:agentId', '/:agentId'),
  AGENT_WRITE('POST', '/:agentId/dispatch', '/:agentId'),
  AGENT_WRITE('POST', '/:id/knowledge/bindings', '/:id/knowledge'),
  AGENT_WRITE('POST', '/:id/knowledge/collections', '/:id/knowledge'),
  AGENT_WRITE('POST', '/:id/knowledge/collections/:collectionId/documents', '/:id/knowledge'),
  AGENT_WRITE('POST', '/:id/knowledge/collections/:collectionId/documents/from-connection', '/:id/knowledge'),
  AGENT_WRITE('POST', '/:id/knowledge/notes', '/:id/knowledge'),
  AGENT_WRITE('POST', '/:id/knowledge/retrieve', '/:id/knowledge'),
  AGENT_WRITE('PUT', '/:id/capabilities/:capabilityId', '/:id/profile'),
  AGENT_WRITE('PUT', '/:id/knowledge/memory-writable', '/:id/knowledge'),
  AGENT_WRITE('PUT', '/:id/profile', '/:id/profile'),
  AGENT_WRITE('PUT', '/:id/twin', '/:id/twin'),
];

// ISO-10 job-search org routes: applications and their attestations, drafts, follow-ups,
// the funnel, grants, listings and their visibility, and the job-search agent's steering,
// provisioning and campaigns. Every route goes through `authorizeOrgScope` for the path's
// org (`job-search/routes.ts`), so alpha naming bravo's client org is the same 404 as a
// missing org, and bravo's read of that list or setting is unchanged after a refused write.
const JOBSO = (suffix = ''): string => `${H}/job-search/orgs/${enc(ids.org)}${suffix}`;
const JOBSR = '/host/openwop-app/job-search/orgs/:orgId';
const JOBS_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const JOBS_READ = (route: string): Case =>
  ({ routes: [`GET ${JOBSR}${route}`], method: 'GET', path: () => JOBSO(JOBS_FILL(route)), refuse: NF, ...(route.includes(':') ? {} : { ownerOk: true }) });
const JOBS_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${JOBSR}${route}`], method, path: () => JOBSO(JOBS_FILL(route)), body: () => ({ name: 'alpha-was-here' }), refuse: NF,
    snapshot: async () => (await bravo('GET', JOBSO(read))).text });
const JOB_SEARCH_ORG_CASES: Case[] = [
  JOBS_WRITE('DELETE', '/attestations/:attestationId', '/attestations'),
  JOBS_WRITE('DELETE', '/grants/:grantId', '/grants'),
  JOBS_READ('/agent/steering'),
  JOBS_READ('/applications'),
  JOBS_READ('/applications/:dealId/attestation-preview'),
  JOBS_READ('/attestations'),
  JOBS_READ('/drafts'),
  JOBS_READ('/follow-ups'),
  JOBS_READ('/funnel'),
  JOBS_READ('/funnel-bundle'),
  JOBS_READ('/grants'),
  JOBS_READ('/listings'),
  JOBS_READ('/listings/visibility'),
  JOBS_WRITE('POST', '/agent/provision', '/agent/steering'),
  JOBS_WRITE('POST', '/agent/queue-campaign', '/agent/steering'),
  JOBS_WRITE('POST', '/applications', '/applications'),
  JOBS_WRITE('POST', '/applications/:dealId/advance', '/applications'),
  JOBS_WRITE('POST', '/attestations', '/attestations'),
  JOBS_WRITE('POST', '/drafts/:dealId/:kind/approve', '/drafts'),
  JOBS_WRITE('POST', '/follow-ups/:dealId/:stage/complete', '/follow-ups'),
  JOBS_WRITE('POST', '/grants', '/grants'),
  JOBS_WRITE('PUT', '/agent/steering', '/agent/steering'),
  JOBS_WRITE('PUT', '/listings/visibility', '/listings/visibility'),
];

// ISO-10 knowledge-base org routes: collections, their documents, retrieval settings,
// reindex (start, cancel, drain), search, RAG, media ingestion and quality. Every route
// goes through `authorizeOrgScope` for the path's org (`kb/routes.ts`); `:collectionId`
// and `:documentId` are bravo's own collection and document, so alpha naming bravo's
// client org is the same 404 as a missing org, and bravo's read of that collection or
// list is unchanged after a refused write.
const KBOO = (suffix = ''): string => `${H}/kb/orgs/${enc(ids.org)}${suffix}`;
const KBOR = '/host/openwop-app/kb/orgs/:orgId';
const KBO_FILL = (route: string): string => route.replace(':collectionId', enc(ids.kbCollection)).replace(':documentId', enc(ids.kbDocument)).replace(/:[A-Za-z]+/g, 'x-1');
const KBO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${KBOR}${route}`], method: 'GET', path: () => KBOO(KBO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const KBO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${KBOR}${route}`], method, path: () => KBOO(KBO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', KBOO(KBO_FILL(read)))).text });
const KBO_CASES: Case[] = [
  KBO_WRITE('DELETE', '/collections/:collectionId', '/collections/:collectionId'),
  KBO_WRITE('DELETE', '/collections/:collectionId/documents/:documentId', '/collections/:collectionId/documents'),
  KBO_READ('/collections', true),
  KBO_READ('/collections/:collectionId', true),
  KBO_READ('/collections/:collectionId/documents', true),
  KBO_READ('/collections/:collectionId/documents/:documentId', true),
  KBO_READ('/collections/:collectionId/reindex', true),
  KBO_READ('/quality', true),
  KBO_WRITE('PATCH', '/collections/:collectionId/retrieval', '/collections/:collectionId'),
  KBO_WRITE('POST', '/collections', '/collections'),
  KBO_WRITE('POST', '/collections/:collectionId/documents', '/collections/:collectionId/documents'),
  KBO_WRITE('POST', '/collections/:collectionId/ingest-media-collection', '/collections/:collectionId'),
  KBO_WRITE('POST', '/collections/:collectionId/rag', '/collections/:collectionId'),
  KBO_WRITE('POST', '/collections/:collectionId/reindex', '/collections/:collectionId'),
  KBO_WRITE('POST', '/collections/:collectionId/reindex/cancel', '/collections/:collectionId'),
  KBO_WRITE('POST', '/collections/:collectionId/reindex/drain', '/collections/:collectionId'),
  KBO_WRITE('POST', '/collections/:collectionId/search', '/collections/:collectionId'),
];

// ISO-10 media org routes: assets (upload, bulk, select, use, alt text, autotag, AI edit,
// upscale and generate, provenance, usage) and collections, and the image providers.
// Every route goes through `requireCmsScope` (media `authorize`) or `authorizeOrgScope`
// (`imageGenRoutes.ts`), so alpha naming bravo's client org is the same 404 as a missing
// org, and bravo's asset or collection list is unchanged after a refused write.
const MEDIAOO = (suffix = ''): string => `${H}/media/orgs/${enc(ids.org)}${suffix}`;
const MEDIAOR = '/host/openwop-app/media/orgs/:orgId';
const MEDIAO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const MEDIAO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${MEDIAOR}${route}`], method: 'GET', path: () => MEDIAOO(MEDIAO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const MEDIAO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${MEDIAOR}${route}`], method, path: () => MEDIAOO(MEDIAO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', MEDIAOO(MEDIAO_FILL(read)))).text });
const MEDIAO_CASES: Case[] = [
  MEDIAO_WRITE('DELETE', '/assets/:assetId', '/assets'),
  MEDIAO_WRITE('DELETE', '/collections/:collectionId', '/collections'),
  MEDIAO_READ('/assets', true),
  MEDIAO_READ('/assets/:assetId', false),
  MEDIAO_READ('/assets/:assetId/provenance', false),
  MEDIAO_READ('/assets/:assetId/usage', false),
  MEDIAO_READ('/collections', true),
  MEDIAO_READ('/image-providers', true),
  MEDIAO_WRITE('PATCH', '/assets/:assetId', '/assets'),
  MEDIAO_WRITE('POST', '/assets', '/assets'),
  MEDIAO_WRITE('POST', '/assets/:assetId/ai-edit', '/assets'),
  MEDIAO_WRITE('POST', '/assets/:assetId/ai-upscale', '/assets'),
  MEDIAO_WRITE('POST', '/assets/:assetId/alt-text', '/assets'),
  MEDIAO_WRITE('POST', '/assets/:assetId/autotag', '/assets'),
  MEDIAO_WRITE('POST', '/assets/:assetId/use', '/assets'),
  MEDIAO_WRITE('POST', '/assets/bulk', '/assets'),
  MEDIAO_WRITE('POST', '/assets/generate', '/assets'),
  MEDIAO_WRITE('POST', '/assets/select', '/assets'),
  MEDIAO_WRITE('POST', '/collections', '/collections'),
];

// ISO-10 campaign-connectors org routes (`authorizeOrgScope` in `campaign-connectors/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CCONNO = (suffix = ''): string => `${H}/campaign-connectors/orgs/${enc(ids.org)}${suffix}`;
const CCONNR = '/host/openwop-app/campaign-connectors/orgs/:orgId';
const CCONN_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CCONN_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CCONNR}${route}`], method: 'GET', path: () => CCONNO(CCONN_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CCONN_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CCONNR}${route}`], method, path: () => CCONNO(CCONN_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CCONNO(CCONN_FILL(read)))).text });
const CCONN_CASES: Case[] = [
  CCONN_WRITE('DELETE', '/pixels/:platform', '/pixels'),
  CCONN_READ('/catalog-feed', true),
  CCONN_READ('/connector-settings/:platform', false),
  CCONN_READ('/conversions', true),
  CCONN_READ('/conversions/health', true),
  CCONN_READ('/pixels', true),
  CCONN_READ('/sync-status', true),
  CCONN_WRITE('POST', '/catalog-feed/push', '/catalog-feed'),
  CCONN_WRITE('POST', '/catalog-feed/rotate', '/catalog-feed'),
  CCONN_WRITE('POST', '/conversions/dispatch', '/conversions'),
  CCONN_WRITE('POST', '/sync/backfill', '/pixels'),
  CCONN_WRITE('PUT', '/catalog-feed', '/catalog-feed'),
  CCONN_WRITE('PUT', '/connector-settings/:platform', '/pixels'),
  CCONN_WRITE('PUT', '/pixels', '/pixels'),
];

// ISO-10 dealers org routes (the org gate in `dealers/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const DEALERO = (suffix = ''): string => `${H}/dealers/orgs/${enc(ids.org)}${suffix}`;
const DEALERR = '/host/openwop-app/dealers/orgs/:orgId';
const DEALER_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const DEALER_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${DEALERR}${route}`], method: 'GET', path: () => DEALERO(DEALER_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const DEALER_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${DEALERR}${route}`], method, path: () => DEALERO(DEALER_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', DEALERO(DEALER_FILL(read)))).text });
const DEALER_CASES: Case[] = [
  DEALER_WRITE('DELETE', '/dealers/:dealerId', '/dealers'),
  DEALER_WRITE('DELETE', '/dealers/:dealerId/portal-token', '/dealers'),
  DEALER_WRITE('DELETE', '/outlets/:outletId', '/outlets'),
  DEALER_READ('/dealers', true),
  DEALER_READ('/dealers/:dealerId', false),
  DEALER_READ('/dealers/:dealerId/outlets', false),
  DEALER_READ('/outlets', true),
  DEALER_READ('/outlets/:outletId', false),
  DEALER_READ('/registrations', true),
  DEALER_WRITE('PATCH', '/dealers/:dealerId', '/dealers'),
  DEALER_WRITE('PATCH', '/outlets/:outletId', '/outlets'),
  DEALER_WRITE('POST', '/dealers', '/dealers'),
  DEALER_WRITE('POST', '/dealers/:dealerId/outlets', '/dealers'),
  DEALER_WRITE('POST', '/dealers/:dealerId/portal-token', '/dealers'),
];

// ISO-10 campaign-studio org routes (the org gate in `campaign-studio/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CSTUDIOO = (suffix = ''): string => `${H}/campaign-studio/orgs/${enc(ids.org)}${suffix}`;
const CSTUDIOR = '/host/openwop-app/campaign-studio/orgs/:orgId';
const CSTUDIO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CSTUDIO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CSTUDIOR}${route}`], method: 'GET', path: () => CSTUDIOO(CSTUDIO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CSTUDIO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CSTUDIOR}${route}`], method, path: () => CSTUDIOO(CSTUDIO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CSTUDIOO(CSTUDIO_FILL(read)))).text });
const CSTUDIO_CASES: Case[] = [
  CSTUDIO_WRITE('DELETE', '/canvases/:canvasId', '/plans'),
  CSTUDIO_WRITE('DELETE', '/canvases/:canvasId/campaign', '/plans'),
  CSTUDIO_READ('/canvases/:canvasId', false),
  CSTUDIO_READ('/canvases/:canvasId/campaign', false),
  CSTUDIO_READ('/canvases/:canvasId/versions', false),
  CSTUDIO_READ('/canvases/:canvasId/versions/:versionId', false),
  CSTUDIO_READ('/catalog', true),
  CSTUDIO_WRITE('PATCH', '/canvases/:canvasId', '/plans'),
  CSTUDIO_WRITE('POST', '/canvases', '/plans'),
  CSTUDIO_WRITE('POST', '/canvases/:canvasId/present-remote', '/plans'),
  CSTUDIO_WRITE('POST', '/canvases/:canvasId/versions/:versionId/restore', '/plans'),
  CSTUDIO_WRITE('POST', '/canvases/from-artifact', '/plans'),
  CSTUDIO_WRITE('PUT', '/canvases/:canvasId/campaign', '/plans'),
];

// ISO-10 service-desk org routes (the org gate in `service-desk` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const SDESKO = (suffix = ''): string => `${H}/service-desk/orgs/${enc(ids.org)}${suffix}`;
const SDESKR = '/host/openwop-app/service-desk/orgs/:orgId';
const SDESK_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SDESK_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${SDESKR}${route}`], method: 'GET', path: () => SDESKO(SDESK_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const SDESK_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SDESKR}${route}`], method, path: () => SDESKO(SDESK_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SDESKO(SDESK_FILL(read)))).text });
const SDESK_CASES: Case[] = [
  SDESK_READ('/assignees', true),
  SDESK_READ('/intake-config', true),
  SDESK_READ('/tickets', true),
  SDESK_READ('/tickets/:ticketId', false),
  SDESK_WRITE('POST', '/intake-config/rotate-key', '/intake-config'),
  SDESK_WRITE('POST', '/tickets', '/tickets'),
  SDESK_WRITE('POST', '/tickets/:ticketId/assign', '/tickets'),
  SDESK_WRITE('POST', '/tickets/:ticketId/messages', '/tickets'),
  SDESK_WRITE('POST', '/tickets/:ticketId/messages/:messageId/retry', '/tickets'),
  SDESK_WRITE('POST', '/tickets/:ticketId/priority', '/tickets'),
  SDESK_WRITE('POST', '/tickets/:ticketId/status', '/tickets'),
  SDESK_WRITE('PUT', '/intake-config', '/intake-config'),
];

// ISO-10 campaign-intel org routes. Most go through `authorizeOrgScope` (a uniform 404).
// The UTM, attribution-settings, reconciliation and ad-map routes go through
// `requireOrgScopeFor` instead, which asks `orgScopeGranted` in the CALLER's tenant and
// answers 403 for any org the caller holds no scope on. That is uniform too: a missing
// org gets the same 403 (each such case's control asserts it), so it tells alpha nothing
// about bravo's org, and every read and write there is keyed by the caller's tenant.
// Bravo's nearest list read in this family is unchanged after each refused write.
const CINTEL_SCOPE_403 = new Set(['/admap', '/attribution/models', '/attribution-settings', '/reconciliation', '/utm-aliases', '/utm-aliases/:utmCampaign', '/utm-lint', '/utm-policy']);
const cintelRefuse = (method: string, route: string): Pick<Case, 'refuse' | 'control'> => (CINTEL_SCOPE_403.has(route)
  ? { refuse: [403], control: async () => {
    const r = await alpha(method, `${H}/campaign-intel/orgs/org-iso10-none${route.replace(/:[A-Za-z]+/g, 'x-1')}`, method === 'GET' || method === 'DELETE' ? undefined : { name: 'alpha-was-here' });
    expect(r.status, `a missing org: ${r.text.slice(0, 200)}`).toBe(403);
  } }
  : { refuse: NF });
const CINTELO = (suffix = ''): string => `${H}/campaign-intel/orgs/${enc(ids.org)}${suffix}`;
const CINTELR = '/host/openwop-app/campaign-intel/orgs/:orgId';
const CINTEL_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CINTEL_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CINTELR}${route}`], method: 'GET', path: () => CINTELO(CINTEL_FILL(route)), ...cintelRefuse('GET', route), ...(ownerOk ? { ownerOk: true } : {}) });
const CINTEL_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CINTELR}${route}`], method, path: () => CINTELO(CINTEL_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), ...cintelRefuse(method, route),
    snapshot: async () => (await bravo('GET', CINTELO(CINTEL_FILL(read)))).text });
const CINTEL_CASES: Case[] = [
  CINTEL_WRITE('DELETE', '/utm-aliases/:utmCampaign', '/utm-aliases'),
  CINTEL_READ('/admap', true),
  CINTEL_READ('/attribution-settings', true),
  CINTEL_READ('/attribution/models', true),
  CINTEL_READ('/reconciliation', true),
  CINTEL_READ('/utm-aliases', true),
  CINTEL_READ('/utm-policy', true),
  CINTEL_WRITE('POST', '/utm-lint', '/utm-policy'),
  CINTEL_WRITE('PUT', '/attribution-settings', '/attribution-settings'),
  CINTEL_WRITE('PUT', '/utm-aliases', '/utm-aliases'),
  CINTEL_WRITE('PUT', '/utm-policy', '/utm-policy'),
];

// ISO-10 discovery org routes (the org gate in `discovery/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const DISCOO = (suffix = ''): string => `${H}/discovery/orgs/${enc(ids.org)}${suffix}`;
const DISCOR = '/host/openwop-app/discovery/orgs/:orgId';
const DISCO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const DISCO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${DISCOR}${route}`], method: 'GET', path: () => DISCOO(DISCO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const DISCO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${DISCOR}${route}`], method, path: () => DISCOO(DISCO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', DISCOO(DISCO_FILL(read)))).text });
const DISCO_CASES: Case[] = [
  DISCO_WRITE('DELETE', '/collections/:collectionId', '/collections'),
  DISCO_WRITE('DELETE', '/rules/:ruleId', '/rules'),
  DISCO_READ('/collections', true),
  DISCO_READ('/collections/:collectionId/resolve', false),
  DISCO_READ('/rules', true),
  DISCO_READ('/search', true),
  DISCO_WRITE('PATCH', '/collections/:collectionId', '/collections'),
  DISCO_WRITE('PATCH', '/rules/:ruleId', '/rules'),
  DISCO_WRITE('POST', '/collections', '/collections'),
  DISCO_WRITE('POST', '/embeddings/rebuild', '/rules'),
  DISCO_WRITE('POST', '/rules', '/rules'),
];

// ISO-10 forms org routes (the org gate in `forms/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const FORMSOO = (suffix = ''): string => `${H}/forms/orgs/${enc(ids.org)}${suffix}`;
const FORMSOR = '/host/openwop-app/forms/orgs/:orgId';
const FORMSO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const FORMSO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${FORMSOR}${route}`], method: 'GET', path: () => FORMSOO(FORMSO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const FORMSO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${FORMSOR}${route}`], method, path: () => FORMSOO(FORMSO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', FORMSOO(FORMSO_FILL(read)))).text });
const FORMSO_CASES: Case[] = [
  FORMSO_WRITE('DELETE', '/forms/:formId', '/forms'),
  FORMSO_WRITE('DELETE', '/forms/:formId/submissions/:submissionId', '/forms'),
  FORMSO_READ('/form-templates', true),
  FORMSO_READ('/forms', true),
  FORMSO_READ('/forms/:formId', false),
  FORMSO_READ('/forms/:formId/submissions', false),
  FORMSO_WRITE('PATCH', '/forms/:formId', '/forms'),
  FORMSO_WRITE('PATCH', '/forms/:formId/status', '/forms'),
  FORMSO_WRITE('POST', '/forms', '/forms'),
  FORMSO_WRITE('POST', '/forms/:formId/submissions/:submissionId/release', '/forms'),
  FORMSO_WRITE('POST', '/forms/from-template', '/forms'),
];

// ISO-10 chat-widget org routes (the org gate in `chat-widget/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CWIDGETO = (suffix = ''): string => `${H}/chat-widget/orgs/${enc(ids.org)}${suffix}`;
const CWIDGETR = '/host/openwop-app/chat-widget/orgs/:orgId';
const CWIDGET_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CWIDGET_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CWIDGETR}${route}`], method: 'GET', path: () => CWIDGETO(CWIDGET_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CWIDGET_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CWIDGETR}${route}`], method, path: () => CWIDGETO(CWIDGET_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CWIDGETO(CWIDGET_FILL(read)))).text });
const CWIDGET_CASES: Case[] = [
  CWIDGET_WRITE('DELETE', '/widgets/:widgetId', '/widgets'),
  CWIDGET_WRITE('DELETE', '/widgets/:widgetId/conversations/:threadId', '/widgets'),
  CWIDGET_READ('/tool-catalog', true),
  CWIDGET_READ('/widgets', true),
  CWIDGET_READ('/widgets/:widgetId', false),
  CWIDGET_READ('/widgets/:widgetId/conversations', false),
  CWIDGET_READ('/widgets/:widgetId/conversations/:threadId', false),
  CWIDGET_WRITE('PATCH', '/widgets/:widgetId', '/widgets'),
  CWIDGET_WRITE('POST', '/widgets', '/widgets'),
  CWIDGET_WRITE('POST', '/widgets/:widgetId/rotate-token', '/widgets'),
];

// ISO-10 commissions org routes (the org gate in `sales-commissions/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const COMMISO = (suffix = ''): string => `${H}/commissions/orgs/${enc(ids.org)}${suffix}`;
const COMMISR = '/host/openwop-app/commissions/orgs/:orgId';
const COMMIS_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const COMMIS_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${COMMISR}${route}`], method: 'GET', path: () => COMMISO(COMMIS_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const COMMIS_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${COMMISR}${route}`], method, path: () => COMMISO(COMMIS_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', COMMISO(COMMIS_FILL(read)))).text });
const COMMIS_CASES: Case[] = [
  COMMIS_WRITE('DELETE', '/plans/:planId', '/plans'),
  COMMIS_READ('/plans', true),
  COMMIS_READ('/plans/:planId', false),
  COMMIS_READ('/statements', true),
  COMMIS_READ('/statements/:statementId', false),
  COMMIS_WRITE('PATCH', '/plans/:planId', '/plans'),
  COMMIS_WRITE('POST', '/plans', '/plans'),
  COMMIS_WRITE('POST', '/plans/:planId/statements/compute', '/plans'),
  COMMIS_WRITE('POST', '/statements/:statementId/approve', '/statements'),
  COMMIS_WRITE('POST', '/statements/:statementId/pay', '/statements'),
];

// ISO-10 production org routes (the org gate in `production/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const PRODNO = (suffix = ''): string => `${H}/production/orgs/${enc(ids.org)}${suffix}`;
const PRODNR = '/host/openwop-app/production/orgs/:orgId';
const PRODN_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const PRODN_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${PRODNR}${route}`], method: 'GET', path: () => PRODNO(PRODN_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PRODN_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${PRODNR}${route}`], method, path: () => PRODNO(PRODN_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', PRODNO(PRODN_FILL(read)))).text });
const PRODN_CASES: Case[] = [
  PRODN_WRITE('DELETE', '/vendors/:vendorId', '/vendors'),
  PRODN_READ('/plans', true),
  PRODN_READ('/plans/:planId', false),
  PRODN_READ('/vendors', true),
  PRODN_READ('/vendors/:vendorId', false),
  PRODN_WRITE('PATCH', '/vendors/:vendorId', '/vendors'),
  PRODN_WRITE('POST', '/plans/:planId/status', '/plans'),
  PRODN_WRITE('POST', '/reindex-kb', '/plans'),
  PRODN_WRITE('POST', '/vendors', '/vendors'),
  PRODN_WRITE('PUT', '/vendors/:vendorId/portfolio', '/vendors'),
];

// ISO-10 analytics org routes (the org gate in `analytics/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const ANALYTICSOO = (suffix = ''): string => `${H}/analytics/orgs/${enc(ids.org)}${suffix}`;
const ANALYTICSOR = '/host/openwop-app/analytics/orgs/:orgId';
const ANALYTICSO_QUERY: Record<string, string> = { '/heatmap': '?page=%2F', '/trend': '?days=30', '/warehouse/event-counts': '?from=2026-12-01&to=2026-12-02' };
const ANALYTICSO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1') + (ANALYTICSO_QUERY[route] ?? '');
const ANALYTICSO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ANALYTICSOR}${route}`], method: 'GET', path: () => ANALYTICSOO(ANALYTICSO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ANALYTICSO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${ANALYTICSOR}${route}`], method, path: () => ANALYTICSOO(ANALYTICSO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', ANALYTICSOO(ANALYTICSO_FILL(read)))).text });
const ANALYTICSO_CASES: Case[] = [
  ANALYTICSO_READ('/behavior/settings', true),
  ANALYTICSO_READ('/events', true),
  ANALYTICSO_READ('/heatmap', true),
  ANALYTICSO_READ('/heatmap/pages', true),
  ANALYTICSO_READ('/replay/sessions', true),
  ANALYTICSO_READ('/replay/sessions/:sessionId/chunks/:index', false),
  ANALYTICSO_READ('/summary', true),
  ANALYTICSO_READ('/trend', true),
  ANALYTICSO_READ('/warehouse/event-counts', true),
  ANALYTICSO_WRITE('PUT', '/replay/eligibility', '/replay/sessions'),
];

// ISO-10 custom-domains org routes (the org gate in `custom-domains/routes.ts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CDOMAINO = (suffix = ''): string => `${H}/custom-domains/orgs/${enc(ids.org)}${suffix}`;
const CDOMAINR = '/host/openwop-app/custom-domains/orgs/:orgId';
const CDOMAIN_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CDOMAIN_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CDOMAINR}${route}`], method: 'GET', path: () => CDOMAINO(CDOMAIN_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CDOMAIN_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CDOMAINR}${route}`], method, path: () => CDOMAINO(CDOMAIN_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CDOMAINO(CDOMAIN_FILL(read)))).text });
const CDOMAIN_CASES: Case[] = [
  CDOMAIN_WRITE('DELETE', '/domains/:hostname', '/domains'),
  CDOMAIN_READ('/domains', true),
  CDOMAIN_READ('/domains/:hostname/status', false),
  CDOMAIN_READ('/site-brand', true),
  CDOMAIN_WRITE('POST', '/domains', '/domains'),
  CDOMAIN_WRITE('POST', '/domains/:hostname/retry', '/domains'),
  CDOMAIN_WRITE('POST', '/domains/:hostname/verify', '/domains'),
  CDOMAIN_WRITE('PUT', '/site-brand', '/site-brand'),
];

// ISO-10 bi org routes (the org gate in `features/bi`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const BIOO = (suffix = ''): string => `${H}/bi/orgs/${enc(ids.org)}${suffix}`;
const BIOR = '/host/openwop-app/bi/orgs/:orgId';
const BIO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const BIO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${BIOR}${route}`], method: 'GET', path: () => BIOO(BIO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const BIO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${BIOR}${route}`], method, path: () => BIOO(BIO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', BIOO(BIO_FILL(read)))).text });
const BIO_CASES: Case[] = [
  BIO_WRITE('DELETE', '/metrics/:metricId', '/metrics'),
  BIO_READ('/metrics', true),
  BIO_READ('/metrics/:metricId', false),
  BIO_WRITE('PATCH', '/metrics/:metricId', '/metrics'),
  BIO_WRITE('POST', '/metrics', '/metrics'),
  BIO_WRITE('POST', '/metrics/:metricId/adopt', '/metrics'),
  BIO_WRITE('POST', '/metrics/:metricId/run', '/metrics'),
];

// ISO-10 webinars org routes (the org gate in `features/webinars`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const WEBINARO = (suffix = ''): string => `${H}/webinars/orgs/${enc(ids.org)}${suffix}`;
const WEBINARR = '/host/openwop-app/webinars/orgs/:orgId';
const WEBINAR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const WEBINAR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${WEBINARR}${route}`], method: 'GET', path: () => WEBINARO(WEBINAR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const WEBINAR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${WEBINARR}${route}`], method, path: () => WEBINARO(WEBINAR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', WEBINARO(WEBINAR_FILL(read)))).text });
const WEBINAR_CASES: Case[] = [
  WEBINAR_READ('/events', true),
  WEBINAR_READ('/events/:eventId/pending', false),
  WEBINAR_WRITE('POST', '/events', '/events'),
  WEBINAR_WRITE('POST', '/events/:eventId/bind-form', '/events'),
  WEBINAR_WRITE('POST', '/events/:eventId/pending/:pendingId/remove', '/events'),
  WEBINAR_WRITE('POST', '/events/:eventId/push-registrants', '/events'),
  WEBINAR_WRITE('POST', '/events/:eventId/sync', '/events'),
];

// ISO-10 prompts org routes (the org gate in `features/prompts`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const PROMPTOO = (suffix = ''): string => `${H}/prompts/orgs/${enc(ids.org)}${suffix}`;
const PROMPTOR = '/host/openwop-app/prompts/orgs/:orgId';
const PROMPTO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const PROMPTO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${PROMPTOR}${route}`], method: 'GET', path: () => PROMPTOO(PROMPTO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PROMPTO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${PROMPTOR}${route}`], method, path: () => PROMPTOO(PROMPTO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', PROMPTOO(PROMPTO_FILL(read)))).text });
const PROMPTO_CASES: Case[] = [
  PROMPTO_WRITE('DELETE', '/entries/:entryId', '/entries'),
  PROMPTO_READ('/entries', true),
  PROMPTO_READ('/entries/:entryId', false),
  PROMPTO_WRITE('PATCH', '/entries/:entryId', '/entries'),
  PROMPTO_WRITE('POST', '/entries', '/entries'),
  PROMPTO_WRITE('POST', '/entries/:entryId/render', '/entries'),
];

// ISO-10 recommendations org routes (the org gate in `features/recommendations`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const RECOO = (suffix = ''): string => `${H}/recommendations/orgs/${enc(ids.org)}${suffix}`;
const RECOR = '/host/openwop-app/recommendations/orgs/:orgId';
const RECO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1') + (route === '/resolve' ? '?slot=pdp' : '');
const RECO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${RECOR}${route}`], method: 'GET', path: () => RECOO(RECO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const RECO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${RECOR}${route}`], method, path: () => RECOO(RECO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', RECOO(RECO_FILL(read)))).text });
const RECO_CASES: Case[] = [
  RECO_WRITE('DELETE', '/placements/:placementId', '/placements'),
  RECO_READ('/placements', true),
  RECO_READ('/resolve', true),
  RECO_WRITE('PATCH', '/placements/:placementId', '/placements'),
  RECO_WRITE('POST', '/affinity/rebuild', '/resolve'),
  RECO_WRITE('POST', '/placements', '/placements'),
];

// ISO-10 sharing org routes (the org gate in `features/sharing`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const SHAREOO = (suffix = ''): string => `${H}/sharing/orgs/${enc(ids.org)}${suffix}`;
const SHAREOR = '/host/openwop-app/sharing/orgs/:orgId';
const SHAREO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SHAREO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${SHAREOR}${route}`], method: 'GET', path: () => SHAREOO(SHAREO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const SHAREO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SHAREOR}${route}`], method, path: () => SHAREOO(SHAREO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SHAREOO(SHAREO_FILL(read)))).text });
const SHAREO_CASES: Case[] = [
  SHAREO_WRITE('DELETE', '/links/:token', '/links'),
  SHAREO_READ('/links', true),
  SHAREO_READ('/links/:token/frame-views', false),
  SHAREO_WRITE('POST', '/links', '/links'),
  SHAREO_WRITE('POST', '/links/:token/adopt', '/links'),
  SHAREO_WRITE('POST', '/links/:token/verification/unlock', '/links'),
];

// ISO-10 promotions org routes (the org gate in `features/promotions`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const PROMOO = (suffix = ''): string => `${H}/promotions/orgs/${enc(ids.org)}${suffix}`;
const PROMOR = '/host/openwop-app/promotions/orgs/:orgId';
const PROMO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const PROMO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${PROMOR}${route}`], method: 'GET', path: () => PROMOO(PROMO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PROMO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${PROMOR}${route}`], method, path: () => PROMOO(PROMO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', PROMOO(PROMO_FILL(read)))).text });
const PROMO_CASES: Case[] = [
  PROMO_WRITE('DELETE', '/promotions/:promotionId', '/promotions'),
  PROMO_READ('/promotions', true),
  PROMO_READ('/promotions/:promotionId', false),
  PROMO_WRITE('PATCH', '/promotions/:promotionId', '/promotions'),
  PROMO_WRITE('POST', '/promotions', '/promotions'),
];

// ISO-10 creative-video org routes (the org gate in `features/creative-video`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CVIDEOO = (suffix = ''): string => `${H}/creative-video/orgs/${enc(ids.org)}${suffix}`;
const CVIDEOR = '/host/openwop-app/creative-video/orgs/:orgId';
const CVIDEO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CVIDEO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CVIDEOR}${route}`], method: 'GET', path: () => CVIDEOO(CVIDEO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CVIDEO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CVIDEOR}${route}`], method, path: () => CVIDEOO(CVIDEO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CVIDEOO(CVIDEO_FILL(read)))).text });
const CVIDEO_CASES: Case[] = [
  CVIDEO_READ('/jobs', true),
  CVIDEO_READ('/jobs/:jobId', false),
  CVIDEO_READ('/video-models', true),
  CVIDEO_WRITE('POST', '/generate', '/jobs'),
  CVIDEO_WRITE('POST', '/text-to-video', '/jobs'),
];

// ISO-10 comments org routes (the org gate in `features/comments`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const COMMENTOO = (suffix = ''): string => `${H}/comments/orgs/${enc(ids.org)}${suffix}`;
const COMMENTOR = '/host/openwop-app/comments/orgs/:orgId';
const COMMENTO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1') + (route === '/comments' ? `?resourceType=kb_collection&resourceId=${ids.kbCollection}` : '');
const COMMENTO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${COMMENTOR}${route}`], method: 'GET', path: () => COMMENTOO(COMMENTO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const COMMENTO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${COMMENTOR}${route}`], method, path: () => COMMENTOO(COMMENTO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', COMMENTOO(COMMENTO_FILL(read)))).text });
const COMMENTO_CASES: Case[] = [
  COMMENTO_WRITE('DELETE', '/comments/:commentId', '/comments'),
  COMMENTO_READ('/comments', true),
  COMMENTO_WRITE('PATCH', '/comments/:commentId', '/comments'),
  COMMENTO_WRITE('POST', '/comments', '/comments'),
];

// ISO-10 capability-firewall routes. The rule set and the decision log are TENANT-wide
// (vuln-scan H3): every handler reads and writes `tenantOf(req)` under tenant-level
// authority and never reads the path's `:orgId`. So alpha naming bravo's org reads ALPHA's
// own (default) policy and decisions, a rule PUT lands in alpha's own tenant, and the
// side-effect-free simulator validates its body first. Bravo's rules are unchanged after
// alpha's write.
const CAPFW_ANSWER: Record<string, { refuse: number[]; body?: unknown }> = {
  'GET /decisions': { refuse: [200] }, 'GET /rules': { refuse: [200] },
  'PUT /rules': { refuse: [200], body: { rules: [] } }, 'POST /simulate': { refuse: [400] },
};
const CAPFWO = (suffix = ''): string => `${H}/capability-firewall/orgs/${enc(ids.org)}${suffix}`;
const CAPFWR = '/host/openwop-app/capability-firewall/orgs/:orgId';
const CAPFW_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CAPFW_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CAPFWR}${route}`], method: 'GET', path: () => CAPFWO(CAPFW_FILL(route)), refuse: CAPFW_ANSWER[`GET ${route}`]?.refuse ?? NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CAPFW_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CAPFWR}${route}`], method, path: () => CAPFWO(CAPFW_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => CAPFW_ANSWER[`${method} ${route}`]?.body ?? { name: 'alpha-was-here' } }), refuse: CAPFW_ANSWER[`${method} ${route}`]?.refuse ?? NF,
    snapshot: async () => (await bravo('GET', CAPFWO(CAPFW_FILL(read)))).text });
const CAPFW_CASES: Case[] = [
  CAPFW_READ('/decisions', true),
  CAPFW_READ('/rules', true),
  CAPFW_WRITE('POST', '/simulate', '/rules'),
  CAPFW_WRITE('PUT', '/rules', '/rules'),
];

// ISO-10 marketplace org routes (the org gate in `features/marketplace`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const MKTOO = (suffix = ''): string => `${H}/marketplace/orgs/${enc(ids.org)}${suffix}`;
const MKTOR = '/host/openwop-app/marketplace/orgs/:orgId';
const MKTO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const MKTO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${MKTOR}${route}`], method: 'GET', path: () => MKTOO(MKTO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const MKTO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${MKTOR}${route}`], method, path: () => MKTOO(MKTO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', MKTOO(MKTO_FILL(read)))).text });
const MKTO_CASES: Case[] = [
  MKTO_WRITE('DELETE', '/listings/:packName/reviews/:reviewId', ''),
  MKTO_READ('/listings/:packName/reviews', false),
  MKTO_WRITE('POST', '/listings/:packName/reviews', ''),
];

// ISO-10 computer-use org routes (the org gate in `features/computer-use`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CUSEO = (suffix = ''): string => `${H}/computer-use/orgs/${enc(ids.org)}${suffix}`;
const CUSER = '/host/openwop-app/computer-use/orgs/:orgId';
const CUSE_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CUSE_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CUSER}${route}`], method: 'GET', path: () => CUSEO(CUSE_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CUSE_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CUSER}${route}`], method, path: () => CUSEO(CUSE_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CUSEO(CUSE_FILL(read)))).text });
const CUSE_CASES: Case[] = [
  CUSE_READ('/sessions', true),
  CUSE_READ('/sessions/:sessionId', false),
  CUSE_WRITE('POST', '/sessions/:sessionId/abort', '/sessions'),
];

// ISO-10 evals org routes (the org gate in `features/evals`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const EVALOO = (suffix = ''): string => `${H}/evals/orgs/${enc(ids.org)}${suffix}`;
const EVALOR = '/host/openwop-app/evals/orgs/:orgId';
const EVALO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1') + (route === '/arena/rating' ? '?model=iso10-model' : '');
const EVALO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${EVALOR}${route}`], method: 'GET', path: () => EVALOO(EVALO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const EVALO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${EVALOR}${route}`], method, path: () => EVALOO(EVALO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', EVALOO(EVALO_FILL(read)))).text });
const EVALO_CASES: Case[] = [
  EVALO_READ('/arena/rating', true),
  EVALO_READ('/leaderboard', true),
  EVALO_WRITE('POST', '/arena/match', '/arena/rating'),
];

// ISO-10 canvas-packs org routes (the org gate in `features/canvas-packs`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CPACKOO = (suffix = ''): string => `${H}/canvas-packs/orgs/${enc(ids.org)}${suffix}`;
const CPACKOR = '/host/openwop-app/canvas-packs/orgs/:orgId';
const CPACKO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CPACKO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CPACKOR}${route}`], method: 'GET', path: () => CPACKOO(CPACKO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CPACKO_CASES: Case[] = [
  CPACKO_READ('/types', true),
];

// ISO-10 operations org routes (the org gate in `features/operations`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const OPSOO = (suffix = ''): string => `${H}/operations/orgs/${enc(ids.org)}${suffix}`;
const OPSOR = '/host/openwop-app/operations/orgs/:orgId';
const OPSO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const OPSO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${OPSOR}${route}`], method: 'GET', path: () => OPSOO(OPSO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const OPSO_CASES: Case[] = [
  OPSO_READ('/webhooks/summary', true),
];

// ISO-10 sales-maps org routes (the org gate in `features/sales-maps`). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const SMAPSO = (suffix = ''): string => `${H}/sales-maps/orgs/${enc(ids.org)}${suffix}`;
const SMAPSR = '/host/openwop-app/sales-maps/orgs/:orgId';
const SMAPS_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SMAPS_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SMAPSR}${route}`], method, path: () => SMAPSO(SMAPS_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SMAPSO(SMAPS_FILL(read)))).text });
const SMAPS_CASES: Case[] = [
  SMAPS_WRITE('POST', '/geocode', ''),
];

// ISO-10 social org routes (the org gate in the `social` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const SOCIALOO = (suffix = ''): string => `${H}/social/orgs/${enc(ids.org)}${suffix}`;
const SOCIALOR = '/host/openwop-app/social/orgs/:orgId';
const SOCIALO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SOCIALO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${SOCIALOR}${route}`], method: 'GET', path: () => SOCIALOO(SOCIALO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const SOCIALO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SOCIALOR}${route}`], method, path: () => SOCIALOO(SOCIALO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SOCIALOO(SOCIALO_FILL(read)))).text });
const SOCIALO_CASES: Case[] = [
  SOCIALO_WRITE('DELETE', '/posts/:postId', '/posts'),
  SOCIALO_READ('/posts', true),
  SOCIALO_READ('/posts/:postId', false),
  SOCIALO_WRITE('PATCH', '/posts/:postId', '/posts'),
  SOCIALO_WRITE('POST', '/posts', '/posts'),
  SOCIALO_WRITE('POST', '/posts/:postId/cancel', '/posts'),
];

// ISO-10 whatsapp org routes (the org gate in the `whatsapp` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
// WhatsApp settings belong to the whole workspace: the route answers only at the caller's OWN
// workspace root (`whatsapp/routes.ts`, `req.params.orgId !== tenantOf(req)` → 404). So the
// probe names bravo's workspace root, which bravo reads and alpha gets the uniform 404 for.
const WAOO = (suffix = ''): string => `${H}/whatsapp/orgs/${enc(T_B)}${suffix}`;
const WAOR = '/host/openwop-app/whatsapp/orgs/:orgId';
const WAO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const WAO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${WAOR}${route}`], method: 'GET', path: () => WAOO(WAO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const WAO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${WAOR}${route}`], method, path: () => WAOO(WAO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', WAOO(WAO_FILL(read)))).text });
const WAO_CASES: Case[] = [
  WAO_WRITE('DELETE', '/attestation', '/attestation'),
  WAO_READ('/attestation', true),
  WAO_READ('/connections', true),
  WAO_READ('/delivery-failures', true),
  // No owner control: `/health` needs a `connectionId`, and bravo's fixture has no WhatsApp connection.
  WAO_READ('/health', false),
  WAO_WRITE('PUT', '/attestation', '/attestation'),
];

// ISO-10 work-graph org routes (the org gate in the `work-graph` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const WGRAPHO = (suffix = ''): string => `${H}/work-graph/orgs/${enc(ids.org)}${suffix}`;
const WGRAPHR = '/host/openwop-app/work-graph/orgs/:orgId';
const WGRAPH_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const WGRAPH_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${WGRAPHR}${route}`], method: 'GET', path: () => WGRAPHO(WGRAPH_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const WGRAPH_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${WGRAPHR}${route}`], method, path: () => WGRAPHO(WGRAPH_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', WGRAPHO(WGRAPH_FILL(read)))).text });
const WGRAPH_CASES: Case[] = [
  WGRAPH_READ('/settings', true),
  WGRAPH_READ('/suggestions', true),
  WGRAPH_WRITE('POST', '/suggestions/:id/accept', '/suggestions'),
  WGRAPH_WRITE('POST', '/suggestions/:id/dismiss', '/suggestions'),
  WGRAPH_WRITE('POST', '/suggestions/refresh', '/suggestions'),
  WGRAPH_WRITE('PUT', '/settings', '/settings'),
];

// ISO-10 scheduled-chats org routes (the org gate in the `scheduled-chats` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const SCHEDCOO = (suffix = ''): string => `${H}/scheduled-chats/orgs/${enc(ids.org)}${suffix}`;
const SCHEDCOR = '/host/openwop-app/scheduled-chats/orgs/:orgId';
const SCHEDCO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SCHEDCO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${SCHEDCOR}${route}`], method: 'GET', path: () => SCHEDCOO(SCHEDCO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const SCHEDCO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SCHEDCOR}${route}`], method, path: () => SCHEDCOO(SCHEDCO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SCHEDCOO(SCHEDCO_FILL(read)))).text });
const SCHEDCO_CASES: Case[] = [
  SCHEDCO_WRITE('DELETE', '/chats/:chatId', '/chats'),
  SCHEDCO_READ('/chats', true),
  SCHEDCO_READ('/chats/:chatId', false),
  SCHEDCO_WRITE('POST', '/chats', '/chats'),
  SCHEDCO_WRITE('POST', '/chats/:chatId/pause', '/chats'),
];

// ISO-10 commerce-connect org routes (the org gate in the `commerce-connect` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const CCONNOO = (suffix = ''): string => `${H}/commerce-connect/orgs/${enc(ids.org)}${suffix}`;
const CCONNOR = '/host/openwop-app/commerce-connect/orgs/:orgId';
const CCONNO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CCONNO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CCONNOR}${route}`], method: 'GET', path: () => CCONNOO(CCONNO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CCONNO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CCONNOR}${route}`], method, path: () => CCONNOO(CCONNO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CCONNOO(CCONNO_FILL(read)))).text });
const CCONNO_CASES: Case[] = [
  // No owner control: only a client org of an AGENCY workspace has its own seller account, and
  // bravo's fixture is not one (bravo's read is a 400 `not_a_client_org`). Alpha's 404 is the org wall.
  CCONNO_READ('/seller', false),
  CCONNO_WRITE('POST', '/seller/onboard', '/seller'),
  CCONNO_WRITE('POST', '/seller/sync', '/seller'),
];

// ISO-10 model-router org routes. The legacy per-org alias accepts only the caller's OWN
// workspace id (`model-router/routes.ts`): any other id, bravo's client org or one that
// does not exist, is the same 409 `model_router_workspace_scoped` (each case's control
// asserts the missing-org answer), so it tells alpha nothing about bravo. Bravo's own
// workspace-level config is unchanged after each refused write.
const MROUTERR = '/host/openwop-app/model-router/orgs/:orgId';
const MROUTERO = (rest: string): string => `${H}/model-router/orgs/${enc(ids.org)}${rest}`;
const mrouterControl = (method: string, rest: string) => async (): Promise<void> => {
  const r = await alpha(method, `${H}/model-router/orgs/org-iso10-none${rest}`, method === 'GET' ? undefined : { enabled: true });
  expect(r.status, `a missing org: ${r.text.slice(0, 200)}`).toBe(409);
};
const mrouterSnap = async (): Promise<string> => (await bravo('GET', `${H}/model-router/config`)).text;
const MROUTER_CASES: Case[] = [
  { routes: [`GET ${MROUTERR}/config`], method: 'GET', path: () => MROUTERO('/config'), refuse: [409], control: mrouterControl('GET', '/config') },
  { routes: [`POST ${MROUTERR}/config/enable`], method: 'POST', path: () => MROUTERO('/config/enable'), body: () => ({ enabled: true }), refuse: [409], control: mrouterControl('POST', '/config/enable'), snapshot: mrouterSnap },
  { routes: [`PUT ${MROUTERR}/config`], method: 'PUT', path: () => MROUTERO('/config'), body: () => ({ enabled: true }), refuse: [409], control: mrouterControl('PUT', '/config'), snapshot: mrouterSnap },
];

// ISO-10 publishing org routes (the org gate in the `publishing` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const PUBOO = (suffix = ''): string => `${H}/publishing/orgs/${enc(ids.org)}${suffix}`;
const PUBOR = '/host/openwop-app/publishing/orgs/:orgId';
const PUBO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const PUBO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${PUBOR}${route}`], method: 'GET', path: () => PUBOO(PUBO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PUBO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${PUBOR}${route}`], method, path: () => PUBOO(PUBO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', PUBOO(PUBO_FILL(read)))).text });
const PUBO_CASES: Case[] = [
  PUBO_READ('/pages/:pageId/seo', false),
  PUBO_WRITE('PUT', '/pages/:pageId/seo', ''),
];

// ISO-10 usage org routes (the org gate in the `usage` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const USAGEOO = (suffix = ''): string => `${H}/usage/orgs/${enc(ids.org)}${suffix}`;
const USAGEOR = '/host/openwop-app/usage/orgs/:orgId';
const USAGEO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const USAGEO_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${USAGEOR}${route}`], method: 'GET', path: () => USAGEOO(USAGEO_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const USAGEO_CASES: Case[] = [
  USAGEO_READ('/rollup', true),
];

// ISO-10 docs org routes (the org gate in the `docs` routes). Alpha naming bravo's client org is the same
// 404 as a missing org, and bravo's nearest list read in this family is unchanged after
// each refused write.
const DOCSOO = (suffix = ''): string => `${H}/docs/orgs/${enc(ids.org)}${suffix}`;
const DOCSOR = '/host/openwop-app/docs/orgs/:orgId';
const DOCSO_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const DOCSO_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${DOCSOR}${route}`], method, path: () => DOCSOO(DOCSO_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', DOCSOO(DOCSO_FILL(read)))).text });
const DOCSO_CASES: Case[] = [
  DOCSO_WRITE('POST', '/backfill', ''),
];

// ISO-10 campaign-brief (brief) routes (`campaign-brief/routes.ts`, the brief owner check). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const CBRIEFO = (suffix = ''): string => `${H}/campaign-brief/briefs/${enc(ids.brief)}${suffix}`;
const CBRIEFR = '/host/openwop-app/campaign-brief/briefs/:briefId';
const CBRIEF_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CBRIEF_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CBRIEFR}${route}`], method: 'GET', path: () => CBRIEFO(CBRIEF_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CBRIEF_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CBRIEFR}${route}`], method, path: () => CBRIEFO(CBRIEF_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CBRIEFO(CBRIEF_FILL(read)))).text });
const CBRIEF_CASES: Case[] = [
  CBRIEF_WRITE('DELETE', '', ''),
  CBRIEF_WRITE('DELETE', '/angles/:angleId', ''),
  CBRIEF_WRITE('DELETE', '/targeting/:platform', ''),
  CBRIEF_WRITE('DELETE', '/voc/:evidenceId', ''),
  CBRIEF_READ('', true),
  CBRIEF_READ('/angles', true),
  CBRIEF_READ('/targeting', true),
  CBRIEF_READ('/versions', true),
  CBRIEF_READ('/voc', true),
  CBRIEF_WRITE('PATCH', '', ''),
  CBRIEF_WRITE('POST', '/duplicate', ''),
  CBRIEF_WRITE('POST', '/validate', ''),
];

// ISO-10 team-ledger (project) routes (`resolveProjectAccess`: no read access is a uniform 404). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const TLEDGERO = (suffix = ''): string => `${H}/team-ledger/projects/${enc(ids.project)}${suffix}`;
const TLEDGERR = '/host/openwop-app/team-ledger/projects/:id';
const TLEDGER_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const TLEDGER_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${TLEDGERR}${route}`], method: 'GET', path: () => TLEDGERO(TLEDGER_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const TLEDGER_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${TLEDGERR}${route}`], method, path: () => TLEDGERO(TLEDGER_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', TLEDGERO(TLEDGER_FILL(read)))).text });
const TLEDGER_CASES: Case[] = [
  TLEDGER_READ('', true),
  TLEDGER_READ('/deltas', true),
  TLEDGER_READ('/suggestions', true),
  TLEDGER_READ('/versions/:v', false),
  TLEDGER_WRITE('POST', '', ''),
  TLEDGER_WRITE('POST', '/decisions', ''),
  TLEDGER_WRITE('POST', '/deltas', ''),
  TLEDGER_WRITE('POST', '/deltas/:deltaId/accept', ''),
  TLEDGER_WRITE('POST', '/deltas/:deltaId/reject', ''),
  TLEDGER_WRITE('POST', '/drift/pull-request', ''),
  TLEDGER_WRITE('POST', '/owner', ''),
  TLEDGER_WRITE('POST', '/seen', ''),
  TLEDGER_WRITE('POST', '/suggestions/:sid/dismiss', ''),
  TLEDGER_WRITE('POST', '/suggestions/:sid/send-back', ''),
  TLEDGER_WRITE('POST', '/write', ''),
];

// ISO-10 goals (goal) routes (`getGoal(tenantOf(req), id)`: the goal is read in the caller's tenant). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const GOALRO = (suffix = ''): string => `${H}/goals/${enc(ids.goal)}${suffix}`;
const GOALRR = '/host/openwop-app/goals/:id';
// Three goal writes validate their body before the goal is read, so each gets a valid one.
const GOALR_BODY: Record<string, unknown> = { '/runs': { runId: 'iso10-run' }, '/evaluate': { snapshotRef: 'iso10-snapshot', snapshotHash: 'iso10-hash' }, '/arm': { workflowId: 'iso10-workflow', cronExpr: '0 * * * *' } };
const GOALR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const GOALR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${GOALRR}${route}`], method: 'GET', path: () => GOALRO(GOALR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const GOALR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${GOALRR}${route}`], method, path: () => GOALRO(GOALR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => GOALR_BODY[route] ?? { name: 'alpha-was-here' } }), refuse: NF,
    snapshot: async () => (await bravo('GET', GOALRO(GOALR_FILL(read)))).text });
const GOALR_CASES: Case[] = [
  GOALR_READ('', true),
  GOALR_WRITE('PATCH', '', ''),
  GOALR_WRITE('POST', '', ''),
  GOALR_WRITE('POST', '/abandon', ''),
  GOALR_WRITE('POST', '/arm', ''),
  GOALR_WRITE('POST', '/evaluate', ''),
  GOALR_WRITE('POST', '/pause', ''),
  GOALR_WRITE('POST', '/resume', ''),
  GOALR_WRITE('POST', '/runs', ''),
];

// ISO-10 entities (type) routes (`entities/routes.ts`: types and records are read in the caller's tenant, so a type name names nothing of bravo's). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const ETYPEO = (suffix = ''): string => `${H}/entities/types/${enc('iso10btype')}${suffix}`;
const ETYPER = '/host/openwop-app/entities/types/:name';
// Two writes validate their body before the type is read, so each gets a valid one.
const ETYPE_BODY: Record<string, unknown> = { '/entities': { values: { title: 'alpha-was-here' } }, '/import': { ndjson: '{"values":{"title":"alpha-was-here"}}' } };
const ETYPE_FILL = (route: string): string => route.replace(':entityId', 'ISO10E1').replace(/:[A-Za-z]+/g, 'x-1');
const ETYPE_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ETYPER}${route}`], method: 'GET', path: () => ETYPEO(ETYPE_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ETYPE_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${ETYPER}${route}`], method, path: () => ETYPEO(ETYPE_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ETYPE_BODY[route] ?? { name: 'alpha-was-here' } }), refuse: NF,
    snapshot: async () => (await bravo('GET', ETYPEO(ETYPE_FILL(read)))).text });
const ETYPE_CASES: Case[] = [
  ETYPE_WRITE('DELETE', '', ''),
  ETYPE_WRITE('DELETE', '/entities/:entityId', ''),
  ETYPE_READ('', true),
  ETYPE_READ('/entities', true),
  ETYPE_READ('/entities/:entityId', true),
  ETYPE_READ('/export', true),
  ETYPE_WRITE('PATCH', '', ''),
  ETYPE_WRITE('PATCH', '/entities/:entityId', ''),
  ETYPE_WRITE('POST', '/entities', ''),
  ETYPE_WRITE('POST', '/import', ''),
  ETYPE_WRITE('POST', '/query', ''),
];

// ISO-10 brand (brand) routes (the brand owner check in `brand/routes.ts`). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const BRANDRO = (suffix = ''): string => `${H}/brand/brands/${enc(ids.brand)}${suffix}`;
const BRANDRR = '/host/openwop-app/brand/brands/:brandId';
const BRANDR_FILL = (route: string): string => route.replace(':role', 'heading').replace(/:[A-Za-z]+/g, 'x-1');
const BRANDR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${BRANDRR}${route}`], method: 'GET', path: () => BRANDRO(BRANDR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const BRANDR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${BRANDRR}${route}`], method, path: () => BRANDRO(BRANDR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', BRANDRO(BRANDR_FILL(read)))).text });
const BRANDR_CASES: Case[] = [
  BRANDR_WRITE('DELETE', '', ''),
  BRANDR_WRITE('DELETE', '/fonts/:role', ''),
  BRANDR_READ('/audit', true),
  BRANDR_READ('/fonts', true),
  BRANDR_WRITE('PATCH', '', ''),
  BRANDR_WRITE('PUT', '/fonts/:role', ''),
];

// ISO-10 destination-sync (sync) routes (the sync owner check in `destination-sync`). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const DSYNCRO = (suffix = ''): string => `${H}/destination-sync/syncs/${enc(ids.dsync)}${suffix}`;
const DSYNCRR = '/host/openwop-app/destination-sync/syncs/:id';
const DSYNCR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const DSYNCR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${DSYNCRR}${route}`], method: 'GET', path: () => DSYNCRO(DSYNCR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const DSYNCR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${DSYNCRR}${route}`], method, path: () => DSYNCRO(DSYNCR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => (route === '/advance' ? { cursor: 'iso10-cursor' } : { name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', DSYNCRO(DSYNCR_FILL(read)))).text });
const DSYNCR_CASES: Case[] = [
  DSYNCR_WRITE('DELETE', '', ''),
  DSYNCR_READ('', true),
  DSYNCR_WRITE('PATCH', '', ''),
  DSYNCR_WRITE('POST', '/advance', ''),
  DSYNCR_WRITE('POST', '/dry-run', ''),
  DSYNCR_WRITE('POST', '/prepare', ''),
];

// ISO-10 podcasts (show) routes (the show org check in `podcasts/routes.ts`). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const SHOWRO = (suffix = ''): string => `${H}/podcasts/shows/${enc(ids.show)}${suffix}`;
const SHOWRR = '/host/openwop-app/podcasts/shows/:id';
const SHOWR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SHOWR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${SHOWRR}${route}`], method: 'GET', path: () => SHOWRO(SHOWR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const SHOWR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SHOWRR}${route}`], method, path: () => SHOWRO(SHOWR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SHOWRO(SHOWR_FILL(read)))).text });
const SHOWR_CASES: Case[] = [
  SHOWR_WRITE('DELETE', '', ''),
  SHOWR_READ('', true),
  SHOWR_WRITE('POST', '/publish', ''),
  SHOWR_WRITE('POST', '/unpublish', ''),
  SHOWR_WRITE('PUT', '', ''),
];

// ISO-10 advisory-board (board) routes (the board read in the caller's tenant (`getBoardView(tenantOf(req), …)`)). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const ADVBO = (suffix = ''): string => `${H}/advisors/boards${suffix}`;
const ADVBR = '/host/openwop-app/advisors/boards';
// A board id holds colons (`host:advisory:…`), so it is encoded and filled with no catch-all after it.
const ADVB_FILL = (route: string): string => route.replace(':boardId', enc(ids.board)).replace(':handle', enc(ids.boardHandle));
const ADVB_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ADVBR}${route}`], method: 'GET', path: () => ADVBO(ADVB_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ADVB_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${ADVBR}${route}`], method, path: () => ADVBO(ADVB_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', ADVBO(ADVB_FILL(read)))).text });
const ADVB_CASES: Case[] = [
  ADVB_WRITE('DELETE', '/:boardId', '/:boardId'),
  ADVB_READ('/:boardId', true),
  ADVB_READ('/:boardId/shared-knowledge', true),
  ADVB_READ('/:boardId/strategy-context', true),
  ADVB_READ('/by-handle/:handle', true),
  ADVB_WRITE('PATCH', '/:boardId', '/:boardId'),
  ADVB_WRITE('POST', '/:boardId/chat', '/:boardId'),
  ADVB_WRITE('POST', '/:boardId/shared-knowledge', '/:boardId'),
];

// ISO-10 kanban (board) routes (the board read in the caller's tenant (`routes/kanban.ts`)). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const KBOARDO = (suffix = ''): string => `${H}/kanban/boards/${enc(ids.kanbanBoard)}${suffix}`;
const KBOARDR = '/host/openwop-app/kanban/boards/:boardId';
const KBOARD_FILL = (route: string): string => route.replace(':columnId', 'todo').replace(':workItemId', 'x-1').replace(/:[A-Za-z]+/g, 'x-1');
const KBOARD_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${KBOARDR}${route}`], method: 'GET', path: () => KBOARDO(KBOARD_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const KBOARD_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${KBOARDR}${route}`], method, path: () => KBOARDO(KBOARD_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', KBOARDO(KBOARD_FILL(read)))).text });
const KBOARD_CASES: Case[] = [
  KBOARD_WRITE('DELETE', '', ''),
  KBOARD_READ('', true),
  KBOARD_READ('/events', false), // a live event stream: bravo's own read never ends, so only the refusal is checked
  KBOARD_WRITE('PATCH', '', ''),
  KBOARD_WRITE('PATCH', '/columns/:columnId/limit', ''),
  KBOARD_WRITE('POST', '/cards', ''),
  KBOARD_WRITE('POST', '/work-items/:workItemId/run', ''),
];

// ISO-10 kanban (card) routes (the card read in the caller's tenant (`routes/kanban.ts`)). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const KCARDO = (suffix = ''): string => `${H}/kanban/cards/${enc(ids.kanbanCard)}${suffix}`;
const KCARDR = '/host/openwop-app/kanban/cards/:cardId';
const KCARD_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const KCARD_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${KCARDR}${route}`], method, path: () => KCARDO(KCARD_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    // A card has no GET of its own: bravo's board read shows the card and its fields.
    snapshot: async () => { void read; return (await bravo('GET', `${H}/kanban/boards/${enc(ids.kanbanBoard)}`)).text; } });
const KCARD_CASES: Case[] = [
  KCARD_WRITE('DELETE', '', ''),
  KCARD_WRITE('PATCH', '', ''),
  KCARD_WRITE('POST', '/assign', ''),
  KCARD_WRITE('POST', '/claim', ''),
];

// ISO-10 users (user) routes (`user.tenantId !== tenantOf(req)` → 404 in `users/routes.ts`). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const USRRO = (suffix = ''): string => `${H}/users/users/${enc(ids.provisionedUser)}${suffix}`;
const USRRR = '/host/openwop-app/users/users/:id';
const USRR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const USRR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${USRRR}${route}`], method: 'GET', path: () => USRRO(USRR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const USRR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${USRRR}${route}`], method, path: () => USRRO(USRR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', USRRO(USRR_FILL(read)))).text });
const USRR_CASES: Case[] = [
  USRR_WRITE('DELETE', '', ''),
  USRR_READ('', true),
  USRR_WRITE('PATCH', '', ''),
  USRR_WRITE('POST', '/disable', ''),
  USRR_WRITE('POST', '/enable', ''),
  USRR_WRITE('POST', '/sessions/revoke', ''),
];

// ISO-10 intent-ledger (conversation) routes (`requireVisible`: the conversation meta is read in the caller's tenant (`intent-ledger/routes.ts`)). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
// ISO-10 profiles/me routes. Each acts on the CALLER's own profile (`resolveCallerUser`),
// so the question is whether alpha, handed one of bravo's record ids, can reach bravo's
// state. Pinning checks the agent exists in alpha's tenant (404); removing a pin, a twin
// grant or a workspace share edits only alpha's own list (200, a no-op for alpha);
// a binding, a note, a portfolio token or a document alpha does not own is a 404 (the
// document routes take alpha's OWN org, with bravo's collection id). In every case
// bravo's own profile reads are byte-identical afterwards.
const ME = `${H}/profiles/me`;
const MER = '/host/openwop-app/profiles/me';
const ME_SNAP = async (): Promise<string> => [
  (await bravo('GET', ME)).text, (await bravo('GET', `${ME}/memory`)).text,
  (await bravo('GET', `${ME}/knowledge`)).text, (await bravo('GET', `${ME}/twin-grants`)).text,
].join('\n');
const ME_CASE = (method: string, route: string, fill: () => string, refuse: number[], extra: Partial<Case> = {}): Case =>
  ({ routes: [`${method} ${MER}${route}`], method, path: () => `${ME}${fill()}`, refuse, snapshot: ME_SNAP, ...extra });
const ME_CASES: Case[] = [
  ME_CASE('DELETE', '/memory/:noteId', () => `/memory/${enc(ids.note)}`, NF),
  ME_CASE('PUT', '/pinned-agents/:rosterId', () => `/pinned-agents/${enc(ids.roster)}`, NF),
  ME_CASE('PUT', '/pinned-chat-agents/:rosterId', () => `/pinned-chat-agents/${enc(ids.roster)}`, NF),
  ME_CASE('DELETE', '/pinned-agents/:rosterId', () => `/pinned-agents/${enc(ids.roster)}`, [200]),
  ME_CASE('DELETE', '/pinned-chat-agents/:rosterId', () => `/pinned-chat-agents/${enc(ids.roster)}`, [200]),
  ME_CASE('DELETE', '/portfolio/:token', () => `/portfolio/${enc(ids.asset)}`, NF),
  ME_CASE('DELETE', '/twin-grants/:agentId', () => `/twin-grants/${enc(ids.userAgent)}`, [200]),
  ME_CASE('DELETE', '/workspace-share/:workspaceId', () => `/workspace-share/${enc(T_B)}`, [200]),
  ME_CASE('DELETE', '/knowledge/bindings/:collectionId', () => `/knowledge/bindings/${enc(ids.kbCollection)}`, NF),
  ME_CASE('POST', '/knowledge/collections/:collectionId/documents', () => `/knowledge/collections/${enc(ids.kbCollection)}/documents`, NF, { body: () => ({ orgId: alphaOrgId, title: 'alpha-was-here', text: 'alpha-was-here' }) }),
  ME_CASE('DELETE', '/knowledge/collections/:collectionId/documents/:documentId', () => `/knowledge/collections/${enc(ids.kbCollection)}/documents/${enc(ids.kbDocument)}`, NF, { body: () => ({ orgId: alphaOrgId }) }),
];

// ISO-10 notification routes. `assertTenantOwnership` refuses a record whose tenant is not
// the caller's (`routes/notifications.ts`), so alpha gets a 404 for bravo's notification and
// bravo's list (which carries its status) is byte-identical afterwards.
const NOTIFO = (suffix = ''): string => `${H}/notifications/iso10-notification${suffix}`;
const NOTIFR = '/host/openwop-app/notifications/:id';
const NOTIF_WRITE = (method: string, route: string): Case =>
  ({ routes: [`${method} ${NOTIFR}${route}`], method, path: () => NOTIFO(route), refuse: NF,
    snapshot: async () => (await bravo('GET', `${H}/notifications`)).text,
    // Non-vacuity: the notification is really in bravo's list, so the snapshot can see it move.
    control: async () => { expect((await bravo('GET', `${H}/notifications`)).text).toContain('iso10-notification'); } });
const NOTIF_CASES: Case[] = [
  NOTIF_WRITE('DELETE', ''),
  NOTIF_WRITE('POST', '/archive'),
  NOTIF_WRITE('POST', '/read'),
  NOTIF_WRITE('POST', '/unread'),
];

// ISO-10 workspace operator-access routes (`routes/operatorAccess.ts`). These are
// superadmin-only: `eligibilityTenantOf` refuses anyone who is not a listed superadmin
// (403 `not_eligible`) before the workspace id is read. So alpha naming bravo's workspace
// is refused by role, the same as naming its own; bravo has no owner control here either.
const OPACC = (suffix = ''): string => `${H}/workspaces/${enc(T_B)}${suffix}`;
const OPACCR = '/host/openwop-app/workspaces/:id';
const OPACC_CASE = (method: string, route: string, fill: string, body?: unknown): Case =>
  ({ routes: [`${method} ${OPACCR}${route}`], method, path: () => OPACC(fill), ...(body ? { body: () => body } : {}), refuse: [403],
    refusedBy: (r) => { expect((r.json?.details as { code?: string } | undefined)?.code, r.text).toBe('not_eligible'); } });
const OPACC_CASES: Case[] = [
  OPACC_CASE('GET', '/operator-access', '/operator-access'),
  OPACC_CASE('POST', '/operator-access', '/operator-access', { justification: 'alpha-was-here', durationMinutes: 15 }),
  OPACC_CASE('DELETE', '/operator-access', '/operator-access'),
  OPACC_CASE('DELETE', '/operator-access/:subject', '/operator-access/x-1'),
  OPACC_CASE('POST', '/participant-removals', '/participant-removals', { member: 'x-1', reason: 'alpha-was-here', dryRun: true }),
];

// ISO-10 trigger-subscription routes (`routes/triggerBridge.ts`). Subscription ids are
// tenant-bound on the wire, like run ids: bravo's OWN bound id is refused 403
// `id_tenant_mismatch` before any route runs, and the REBOUND forgery `<alpha>/<opaque>`
// passes that guard and reaches the route's own `sub.tenantId !== tenantOf(req)` 404 — the
// case that matters. The owner control is bravo's call with its own bound id. The
// operations `state` route is superadmin-only (403 first).
const TSUB = (suffix = ''): string => `/trigger-subscriptions/${rebound(ids.triggerSub)}${suffix}`;
const TSUB_OWN = (suffix = ''): string => `/trigger-subscriptions/${enc(ids.triggerSubWire)}${suffix}`;
const TSUB_SNAP = async (): Promise<string> => (await bravo('GET', TSUB_OWN())).text;
const TSUB_OWNER = (suffix: string) => async (): Promise<void> => {
  const r = await bravo('GET', TSUB_OWN(suffix)); expect(r.status, r.text.slice(0, 300)).toBe(200);
};
const TSUB_CASES: Case[] = [
  { routes: ['GET /trigger-subscriptions/:subscriptionId'], note: 'rebound id', method: 'GET', path: () => TSUB(), refuse: NF, control: TSUB_OWNER('') },
  { routes: ['GET /trigger-subscriptions/:subscriptionId'], note: 'bravo-bound id', method: 'GET', path: () => TSUB_OWN(), refuse: [403] },
  { routes: ['GET /trigger-subscriptions/:subscriptionId/dead-letters'], note: 'rebound id', method: 'GET', path: () => TSUB('/dead-letters'), refuse: NF, control: TSUB_OWNER('/dead-letters') },
  { routes: ['PATCH /trigger-subscriptions/:subscriptionId'], note: 'rebound id', method: 'PATCH', path: () => TSUB(), body: () => ({ state: 'paused' }), refuse: NF, snapshot: TSUB_SNAP },
  { routes: ['POST /trigger-subscriptions/:subscriptionId/ingest'], note: 'rebound id', method: 'POST', path: () => TSUB('/ingest'), body: () => ({ text: 'alpha-was-here' }), refuse: NF, snapshot: TSUB_SNAP },
  { routes: ['DELETE /host/openwop-app/trigger-subscriptions/:subscriptionId'], note: 'rebound id', method: 'DELETE', path: () => `${H}${TSUB()}`, refuse: NF, snapshot: TSUB_SNAP },
  { routes: ['POST /host/openwop-app/operations/trigger-subscriptions/:subscriptionId/state'], method: 'POST', path: () => `${H}/operations/trigger-subscriptions/${enc(ids.triggerSub)}/state`, body: () => ({ state: 'paused' }), refuse: [403], snapshot: TSUB_SNAP },
];

// ISO-10 superadmin-only host-global routes: feature-toggle configs, marketplace pack
// uninstall, restore and revocation, agent tool allowlists, Commerce Connect listing and
// refund administration, workflow-proposal auto-approval policies, and the operations
// delivery-retry and outbox-redrive levers, and the secrets vault. None is a tenant record: `requireSuperadmin` refuses
// any workspace member (403, "requires a superadmin principal") before the id is read, so
// alpha naming a toggle or a pack is refused by role, as bravo would be. The snapshot shows
// the toggle config alpha named did not move.
const SUPER_REFUSED = (r: Reply): void => { expect(String(r.json?.message), r.text).toMatch(/requires a superadmin principal/); };
const SUPER_CASE = (method: string, route: string, path: string, body?: unknown): Case =>
  ({ routes: [`${method} /host/openwop-app${route}`], method, path: () => `${H}${path}`, ...(body ? { body: () => body } : {}), refuse: [403], refusedBy: SUPER_REFUSED,
    snapshot: async () => JSON.stringify(await getStoredConfig('goals')) });
const SUPER_CASES: Case[] = [
  SUPER_CASE('GET', '/feature-toggles/admin/configs/:id', '/feature-toggles/admin/configs/goals'),
  SUPER_CASE('GET', '/feature-toggles/admin/configs/:id/history', '/feature-toggles/admin/configs/goals/history'),
  SUPER_CASE('PUT', '/feature-toggles/admin/configs/:id', '/feature-toggles/admin/configs/goals', { status: 'off' }),
  SUPER_CASE('DELETE', '/feature-toggles/admin/configs/:id', '/feature-toggles/admin/configs/goals'),
  SUPER_CASE('DELETE', '/marketplace/packs/:packName', '/marketplace/packs/feature.goals.nodes'),
  SUPER_CASE('POST', '/marketplace/packs/:packName/restore', '/marketplace/packs/feature.goals.nodes/restore', {}),
  SUPER_CASE('POST', '/marketplace/packs/:packName/revocations', '/marketplace/packs/feature.goals.nodes/revocations', { version: '1.0.0', reason: 'alpha-was-here' }),
  SUPER_CASE('DELETE', '/marketplace/packs/:packName/revocations/:version', '/marketplace/packs/feature.goals.nodes/revocations/1.0.0'),
  SUPER_CASE('GET', '/agent-allowlists/admin/agents/:agentId', '/agent-allowlists/admin/agents/openwop-app.iso10-agent'),
  SUPER_CASE('PUT', '/agent-allowlists/admin/agents/:agentId', '/agent-allowlists/admin/agents/openwop-app.iso10-agent', { tools: [] }),
  SUPER_CASE('DELETE', '/agent-allowlists/admin/agents/:agentId', '/agent-allowlists/admin/agents/openwop-app.iso10-agent'),
  SUPER_CASE('DELETE', '/commerce-connect/admin/listings/:packName', '/commerce-connect/admin/listings/feature.goals.nodes', { reason: 'alpha-was-here' }),
  SUPER_CASE('PUT', '/commerce-connect/admin/listings/:packName/state', '/commerce-connect/admin/listings/feature.goals.nodes/state', { state: 'suspended' }),
  SUPER_CASE('POST', '/commerce-connect/admin/orders/:orderId/refund', '/commerce-connect/admin/orders/iso10-order/refund', {}),
  SUPER_CASE('PUT', '/workflow-proposals/admin/policies/:tenantId/:agentProfileId', `/workflow-proposals/admin/policies/${enc(T_B)}/iso10-profile`, { autoApprove: true }),
  SUPER_CASE('DELETE', '/workflow-proposals/admin/policies/:tenantId/:agentProfileId', `/workflow-proposals/admin/policies/${enc(T_B)}/iso10-profile`),
  SUPER_CASE('POST', '/operations/webhooks/deliveries/:deliveryId/retry', '/operations/webhooks/deliveries/iso10-delivery/retry', {}),
  SUPER_CASE('POST', '/operations/dispatch-outbox/:runId/redrive', '/operations/dispatch-outbox/iso10-run/redrive', { reason: 'alpha-was-here' }),
  SUPER_CASE('POST', '/vault/secrets/:credentialRef/reveal', '/vault/secrets/iso10-ref/reveal', {}),
  SUPER_CASE('POST', '/vault/secrets/:credentialRef/rotate', '/vault/secrets/iso10-ref/rotate', { value: 'alpha-was-here' }),
  SUPER_CASE('DELETE', '/vault/secrets/:credentialRef', '/vault/secrets/iso10-ref'),
  SUPER_CASE('PUT', '/connections-oauth-clients/:provider', '/connections-oauth-clients/github', { clientId: 'alpha-was-here', clientSecret: 'x' }),
  SUPER_CASE('DELETE', '/connections-oauth-clients/:provider', '/connections-oauth-clients/github'),
  SUPER_CASE('POST', '/commerce-connect/approvals/:approvalId', '/commerce-connect/approvals/iso10-approval', { decision: 'approved' }),
  SUPER_CASE('DELETE', '/priority-matrix/peers/:peerId', '/priority-matrix/peers/iso10-peer'),
];

// ISO-10 messaging relay routes (`routes/messaging.ts`). `getConnectorOr404`,
// `getIdentityOr404`, `getRoutingRuleOr404` and `getSessionOr404` each refuse a record whose `tenantId` is
// not the caller's with the same 404 as a missing id; bravo's own reads are the controls,
// and its connector, identity and rules read byte-identical after alpha's writes.
const MSG = `${H}/messaging`;
const MSG_SNAP = async (): Promise<string> => [
  (await bravo('GET', `${MSG}/connectors/iso10conn`)).text, (await bravo('GET', `${MSG}/connectors/iso10conn/policy`)).text,
  (await bravo('GET', `${MSG}/identities/${enc(ids.msgIdentity)}`)).text, (await bravo('GET', `${MSG}/routing`)).text,
  (await bravo('GET', `${MSG}/sessions/iso10sess`)).text,
].join('\n');
const MSG_READ = (route: string, path: string): Case =>
  ({ routes: [`GET /host/openwop-app/messaging${route}`], method: 'GET', path: () => `${MSG}${path}`, refuse: NF, ownerOk: true });
const MSG_WRITE = (method: string, route: string, path: () => string, body?: unknown): Case =>
  ({ routes: [`${method} /host/openwop-app/messaging${route}`], method, path, ...(body ? { body: () => body } : {}), refuse: NF, snapshot: MSG_SNAP });
const MSG_CASES: Case[] = [
  MSG_READ('/connectors/:id', '/connectors/iso10conn'),
  MSG_READ('/connectors/:id/policy', '/connectors/iso10conn/policy'),
  { ...MSG_READ('/identities/:id', ''), path: () => `${MSG}/identities/${enc(ids.msgIdentity)}` },
  MSG_WRITE('POST', '/connectors/:id/enable', () => `${MSG}/connectors/iso10conn/enable`, {}),
  MSG_WRITE('POST', '/connectors/:id/disable', () => `${MSG}/connectors/iso10conn/disable`, {}),
  MSG_WRITE('POST', '/connectors/:id/test', () => `${MSG}/connectors/iso10conn/test`, {}),
  MSG_WRITE('PUT', '/connectors/:id/policy', () => `${MSG}/connectors/iso10conn/policy`, { requireMention: true }),
  MSG_WRITE('DELETE', '/identities/:id', () => `${MSG}/identities/${enc(ids.msgIdentity)}`),
  MSG_WRITE('DELETE', '/routing/:ruleId', () => `${MSG}/routing/${enc(ids.msgRule)}`),
  MSG_READ('/sessions/:key', '/sessions/iso10sess'),
  MSG_WRITE('DELETE', '/sessions/:key', () => `${MSG}/sessions/iso10sess`),
];

// ISO-10 relay-device routes (`features/channel-ingress/routes.ts`): `managedRelay` and
// `relayPeersAccess` refuse a device whose `tenantId` is not the caller's with the same
// 404 as a missing or revoked one, before any owner check. Bravo (the device's owner) reads
// both lists as the controls; its lane settings and senders read identical after alpha's writes.
const RLY = `${H}/messaging/relay/iso10relay`;
const RLY_SNAP = async (): Promise<string> => [(await bravo('GET', `${RLY}/channel`)).text, (await bravo('GET', `${RLY}/senders`)).text].join('\n');
const RLY_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/messaging/relay/:relayId/channel'], method: 'GET', path: () => `${RLY}/channel`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/messaging/relay/:relayId/senders'], method: 'GET', path: () => `${RLY}/senders`, refuse: NF, ownerOk: true },
  { routes: ['PUT /host/openwop-app/messaging/relay/:relayId/channel'], method: 'PUT', path: () => `${RLY}/channel`, body: () => ({}), refuse: NF, snapshot: RLY_SNAP },
  { routes: ['POST /host/openwop-app/messaging/relay/:relayId/senders'], method: 'POST', path: () => `${RLY}/senders`, body: () => ({ senderId: 'iso10sender' }), refuse: NF, snapshot: RLY_SNAP },
  { routes: ['DELETE /host/openwop-app/messaging/relay/:relayId/senders/:senderId'], method: 'DELETE', path: () => `${RLY}/senders/iso10sender`, refuse: NF, snapshot: RLY_SNAP },
  { routes: ['DELETE /host/openwop-app/messaging/relay/:relayId/senders/:senderId/pending'], method: 'DELETE', path: () => `${RLY}/senders/iso10sender/pending`, refuse: NF, snapshot: RLY_SNAP },
];

// ISO-10 agent-eval routes (`routes/agentEvals.ts`). Suites and capture settings are keyed
// by tenant: alpha naming bravo's suite ref reads 404 (bravo's own read is the control),
// and alpha's PUT and DELETE act on ALPHA's row of that name, never bravo's, so they succeed
// and bravo's suite reads byte-identical afterwards. The cases run in order: alpha's PUT
// creates alpha's own suite, which alpha's DELETE then removes. Alpha's capture read
// answers alpha's own setting for that agent (off, no runs), never bravo's (on).
// Capture writes 404: bravo's user agent is not visible to alpha. The eval-run progress read
// has no eval-run fixture, so it checks only alpha's refusal on bravo's run.
const EVS = 'iso10.evals.bravo@1.0.0';
const EVA = `${H}/agent-evals`;
const EV_SNAP = async (): Promise<string> =>
  [(await bravo('GET', `${EVA}/suites/${EVS}`)).text, (await bravo('GET', `${EVA}/capture/${enc(ids.userAgent)}`)).text].join('\n');
const EV_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/agent-evals/suites/:ref'], method: 'GET', path: () => `${EVA}/suites/${EVS}`, refuse: NF, ownerOk: true },
  { routes: ['PUT /host/openwop-app/agent-evals/suites/:ref'], note: "writes alpha's own row", method: 'PUT', path: () => `${EVA}/suites/${EVS}`,
    body: () => ({ suiteId: 'iso10.evals.bravo', version: '1.0.0', modes: ['golden'], thresholds: { passScore: 1 }, tasks: [{ taskId: 'alpha', input: { q: 'alpha-was-here' }, expected: { kind: 'golden', match: { strategy: 'contains', value: 'x' } } }] }),
    refuse: [200], snapshot: EV_SNAP },
  { routes: ['POST /host/openwop-app/agent-evals/suites/:ref/tasks'], method: 'POST', path: () => `${EVA}/suites/${EVS}/tasks`, body: () => ({ fromRunId: ids.run }), refuse: NF, snapshot: EV_SNAP },
  { routes: ['DELETE /host/openwop-app/agent-evals/suites/:ref'], note: "removes alpha's own row", method: 'DELETE', path: () => `${EVA}/suites/${EVS}`, refuse: [204], snapshot: EV_SNAP },
  { routes: ['GET /host/openwop-app/agent-evals/capture/:agentId'], note: "answers alpha's own setting", method: 'GET', path: () => `${EVA}/capture/${enc(ids.userAgent)}`, refuse: [200],
    control: async () => {
      const a = await alpha('GET', `${EVA}/capture/${enc(ids.userAgent)}`); expect(a.json?.enabled, a.text).toBe(false);
      const b = await bravo('GET', `${EVA}/capture/${enc(ids.userAgent)}`); expect(b.json?.enabled, b.text).toBe(true);
    } },
  { routes: ['PUT /host/openwop-app/agent-evals/capture/:agentId'], method: 'PUT', path: () => `${EVA}/capture/${enc(ids.userAgent)}`, body: () => ({ enabled: false }), refuse: NF, snapshot: EV_SNAP },
  { routes: ['GET /host/openwop-app/agent-evals/runs/:runId/progress'], method: 'GET', path: () => `${EVA}/runs/${ids.run}/progress`, refuse: NF },
];

// ISO-10 voice-session routes (`features/voice/routes.ts`): `getOpenVoiceSession` refuses a
// session whose tenant or opener is not the caller's with the same 404 as a missing one.
// There is no read route, so the control is bravo's own audio append still answering 202
// after alpha's call: the session is still open and still bravo's. DELETE is an idempotent
// 204 on a miss that touches nothing, and the same control proves it did not close bravo's.
const VOI = (suffix: string): string => `${H}/voice/session/${enc(ids.voice)}${suffix}`;
const VOI_CHUNK = { audioChunk: Buffer.from('iso10').toString('base64') };
const VOI_OPEN = async (): Promise<void> => {
  const r = await bravo('POST', VOI('/audio'), VOI_CHUNK); expect(r.status, r.text.slice(0, 300)).toBe(202);
};
const VOI_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/voice/session/:sessionId/audio'], method: 'POST', path: () => VOI('/audio'), body: () => VOI_CHUNK, refuse: NF, control: VOI_OPEN },
  { routes: ['POST /host/openwop-app/voice/session/:sessionId/commit'], method: 'POST', path: () => VOI('/commit'), body: () => ({}), refuse: NF, control: VOI_OPEN },
  { routes: ['POST /host/openwop-app/voice/session/:sessionId/speak'], method: 'POST', path: () => VOI('/speak'), body: () => ({ text: 'alpha-was-here' }), refuse: NF, control: VOI_OPEN },
  { routes: ['POST /host/openwop-app/voice/session/:sessionId/barge-in'], method: 'POST', path: () => VOI('/barge-in'), body: () => ({}), refuse: NF, control: VOI_OPEN },
  { routes: ['DELETE /host/openwop-app/voice/session/:sessionId'], note: 'idempotent 204 that touches nothing', method: 'DELETE', path: () => VOI(''), refuse: [204], control: VOI_OPEN },
];

// ISO-10 scheduler-job routes (`routes/scheduler.ts`): `authorizeJob` answers 404 for a job
// the caller's gate sees as `none` (another tenant's), before the write check. There is no
// by-id read, so the snapshot is bravo's job as its own list shows it.
const SJ = `${H}/scheduler/jobs/iso10job`;
const SJ_SNAP = async (): Promise<string> => {
  const r = await bravo('GET', `${H}/scheduler/jobs`);
  return JSON.stringify(((r.json?.jobs ?? r.json?.items) as Array<{ jobId?: string }> | undefined)?.find((j) => j.jobId === 'iso10job') ?? r.text);
};
const SJ_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/scheduler/jobs/:jobId'], method: 'PATCH', path: () => SJ, body: () => ({ enabled: true }), refuse: NF, snapshot: SJ_SNAP },
  { routes: ['POST /host/openwop-app/scheduler/jobs/:jobId/trigger'], method: 'POST', path: () => `${SJ}/trigger`, body: () => ({}), refuse: NF, snapshot: SJ_SNAP },
  { routes: ['DELETE /host/openwop-app/scheduler/jobs/:jobId'], method: 'DELETE', path: () => SJ, refuse: NF, snapshot: SJ_SNAP },
];

// ISO-10 protocol webhook routes (`routes/webhooks.ts`, `webhooks.md` §Unregister). Webhook
// ids are tenant-bound on a major-2 path, like run ids: the REBOUND forgery `<alpha>/<id>`
// passes the wire guard and reaches the route's `sub.tenantId !== tenantId` 404 (the case
// that matters); bravo's OWN bound id is refused 403 `id_tenant_mismatch` before the route.
// Not probed: `?tenantId=<bravo>` (refused 403 not-a-member, but the refusal echoes the
// tenant alpha named, which `expectNoBravoData` cannot tell from a disclosure).
const WH = (bound: string, suffix = ''): string => `/webhooks/${bound}${suffix}`;
const WH_SNAP = async (): Promise<string> => JSON.stringify(await appStorage!.getWebhook(ids.webhook));
const WH_CASES: Case[] = ([['POST', '/rotate-secret'], ['POST', '/test'], ['DELETE', '']] as const).flatMap(([method, suffix]) => {
  const body = method === 'POST' ? { body: () => ({}) } : {};
  const route = `${method} /webhooks/:subscriptionId${suffix}`;
  return [
    { routes: [route], note: 'rebound id', method, path: () => WH(rebound(ids.webhook), suffix), ...body, refuse: NF, snapshot: WH_SNAP },
    { routes: [route], note: 'bravo-bound id', method, path: () => WH(enc(toWireRunId(ids.webhook, T_B)), suffix), ...body, refuse: [403], snapshot: WH_SNAP },
  ];
});

// ISO-10 memory routes (`routes/memory.ts`): entries are read and deleted from the CALLER's
// tenant store, so bravo's id is absent in alpha's (the same 404 as a missing id).
const MEM = (): string => `${H}/memory/${enc(ids.memory)}`;
const MEM_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/memory/:memoryId'], method: 'GET', path: MEM, refuse: NF, ownerOk: true },
  { routes: ['DELETE /host/openwop-app/memory/:memoryId'], method: 'DELETE', path: MEM, refuse: NF, snapshot: async () => (await bravo('GET', MEM())).text },
];

// ISO-10 developer-key routes (`features/developer-keys/routes.ts`): revoke and rotate answer
// 404 for a key outside the caller's tenant ("no existence leak"); bravo's key list reads
// identical afterwards (the key is neither revoked nor rotated).
const DK = (suffix = ''): string => `${H}/developer-keys/${enc(ids.devKey)}${suffix}`;
const DK_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/developer-keys`)).text;
const DK_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/developer-keys/:id/rotate'], method: 'POST', path: () => DK('/rotate'), body: () => ({}), refuse: NF, snapshot: DK_SNAP },
  { routes: ['DELETE /host/openwop-app/developer-keys/:id'], method: 'DELETE', path: () => DK(), refuse: NF, snapshot: DK_SNAP },
];

// ISO-10 CSM account routes (`features/csm/routes.ts`): `existing.tenantId !== tenantOf(req)`
// is the same 404 as a missing account (the toggle is on, so the 404 is not the toggle's).
const CSMA = (): string => `${H}/csm/accounts/${enc(ids.csmAccount)}`;
const CSMA_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/csm/accounts`)).text;
const CSMA_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/csm/accounts/:id'], method: 'PATCH', path: CSMA, body: () => ({ name: 'alpha-was-here' }), refuse: NF, snapshot: CSMA_SNAP,
    control: async () => { const r = await bravo('GET', `${H}/csm/accounts`); expect(r.text, r.text.slice(0, 300)).toContain(ids.csmAccount); } },
  { routes: ['DELETE /host/openwop-app/csm/accounts/:id'], method: 'DELETE', path: CSMA, refuse: NF, snapshot: CSMA_SNAP },
];

// ISO-10 assistant routes (`features/assistant/routes.ts`). Commitments, meetings and pending
// actions are read by `(tenantOf(req), id)`, so bravo's id is the same 404 in alpha's
// workspace as a missing one; bravo's own reads are the controls. Loops are a fixed catalog
// keyed per tenant: alpha's disable of a loop alpha never enabled is 404, and alpha's enable
// schedules ALPHA's own loop (200) while bravo's loop list reads identical. The cases run in
// order, so the disable runs before alpha's enable.
const AS = `${H}/assistant`;
const AS_SNAP = async (): Promise<string> => [
  (await bravo('GET', `${AS}/commitments`)).text, (await bravo('GET', `${AS}/meetings`)).text,
  (await bravo('GET', `${AS}/pending-actions`)).text, (await bravo('GET', `${AS}/loops`)).text,
].join('\n');
const AS_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/assistant/commitments/:id'], method: 'GET', path: () => `${AS}/commitments/${enc(ids.commitment)}`, refuse: NF, ownerOk: true },
  { routes: ['PATCH /host/openwop-app/assistant/commitments/:id'], method: 'PATCH', path: () => `${AS}/commitments/${enc(ids.commitment)}`, body: () => ({ status: 'done' }), refuse: NF, snapshot: AS_SNAP },
  { routes: ['DELETE /host/openwop-app/assistant/commitments/:id'], method: 'DELETE', path: () => `${AS}/commitments/${enc(ids.commitment)}`, refuse: NF, snapshot: AS_SNAP },
  { routes: ['GET /host/openwop-app/assistant/meetings/:id'], method: 'GET', path: () => `${AS}/meetings/${enc(ids.meeting)}`, refuse: NF, ownerOk: true },
  // The edit route answers a MISSING action 409 ('missing or no longer pending'), so bravo's
  // id in alpha's workspace is that same 409: an absent id and a foreign one read alike.
  { routes: ['PATCH /host/openwop-app/assistant/pending-actions/:id'], method: 'PATCH', path: () => `${AS}/pending-actions/${enc(ids.pendingAction)}`, body: () => ({ draft: 'alpha-was-here', expectedContentHash: 'x' }), refuse: [409], snapshot: AS_SNAP },
  { routes: ['POST /host/openwop-app/assistant/pending-actions/:id/approve'], method: 'POST', path: () => `${AS}/pending-actions/${enc(ids.pendingAction)}/approve`, body: () => ({}), refuse: NF, snapshot: AS_SNAP },
  { routes: ['POST /host/openwop-app/assistant/pending-actions/:id/reject'], method: 'POST', path: () => `${AS}/pending-actions/${enc(ids.pendingAction)}/reject`, body: () => ({}), refuse: NF, snapshot: AS_SNAP },
  // The shared approval loop (`routes/approvals.ts`): claim and reject decide by
  // `(tenantOf(req), approvalId)`, so bravo's approval is the same 404 in alpha's workspace.
  { routes: ['POST /host/openwop-app/approvals/:approvalId/claim'], method: 'POST', path: () => `${H}/approvals/${enc(ids.approval)}/claim`, body: () => ({}), refuse: NF, snapshot: AS_SNAP },
  { routes: ['POST /host/openwop-app/approvals/:approvalId/reject'], method: 'POST', path: () => `${H}/approvals/${enc(ids.approval)}/reject`, body: () => ({}), refuse: NF, snapshot: AS_SNAP },
  { routes: ['POST /host/openwop-app/assistant/loops/:loopId/disable'], method: 'POST', path: () => `${AS}/loops/calendar-ingest/disable`, body: () => ({}), refuse: NF, snapshot: AS_SNAP },
  { routes: ['POST /host/openwop-app/assistant/loops/:loopId/enable'], note: "schedules alpha's own loop", method: 'POST', path: () => `${AS}/loops/calendar-ingest/enable`, body: () => ({}), refuse: [200], snapshot: AS_SNAP },
];

// ISO-10 host-event binding routes (`routes/hostEvents.ts`): update and delete are keyed
// `(tenantId, bindingId)`, so bravo's binding is the same 404 in alpha's workspace as a
// missing one; bravo's binding list reads identical afterwards.
const HEB = (): string => `${H}/host-events/bindings/${enc(ids.hostBinding)}`;
const HEB_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/host-events/bindings`)).text;
const HEB_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/host-events/bindings/:bindingId'], method: 'PATCH', path: HEB, body: () => ({ enabled: false }), refuse: NF, snapshot: HEB_SNAP,
    control: async () => { const r = await bravo('GET', `${H}/host-events/bindings`); expect(r.text, r.text.slice(0, 300)).toContain(ids.hostBinding); } },
  { routes: ['DELETE /host/openwop-app/host-events/bindings/:bindingId'], method: 'DELETE', path: HEB, refuse: NF, snapshot: HEB_SNAP },
];

// ISO-10 protocol proposal routes (`features/proposals/v2Routes.ts`, RFC 0249): `load` reads
// `getProposal(tenantOf(req), id)`, so bravo's proposal is the same 404 in alpha's workspace
// as a missing one, before the write authorization. Bravo's own read is the control; its
// proposal reads identical after alpha's revise and archive. The facet is env-gated.
const PROPV = '/proposals/iso10-proposal';
const PROPV_ENV = { OPENWOP_PROPOSALS_ENABLED: 'true' };
const PROPV_SNAP = async (): Promise<string> => JSON.stringify(await getProposal(T_B, 'iso10-proposal'));
const PROPV_CASES: Case[] = [
  { routes: ['GET /proposals/:proposalId'], method: 'GET', path: () => PROPV, refuse: NF, ownerOk: true, env: PROPV_ENV },
  { routes: ['PATCH /proposals/:proposalId'], method: 'PATCH', path: () => PROPV, body: () => ({ title: 'alpha-was-here' }), refuse: NF, snapshot: PROPV_SNAP, env: PROPV_ENV },
  { routes: ['DELETE /proposals/:proposalId'], method: 'DELETE', path: () => PROPV, refuse: NF, snapshot: PROPV_SNAP, env: PROPV_ENV },
  { routes: ['POST ^\\/proposals\\/([^/]+):apply$'], method: 'POST', path: () => `${PROPV}:apply`, body: () => ({ artifactDigest: 'x' }), refuse: NF, snapshot: PROPV_SNAP, env: PROPV_ENV },
  { routes: ['POST ^\\/proposals\\/([^/]+):reject$'], method: 'POST', path: () => `${PROPV}:reject`, body: () => ({}), refuse: NF, snapshot: PROPV_SNAP, env: PROPV_ENV },
];

// ISO-10 protocol prompt-template routes (`routes/prompts.ts`): templates resolve, update and
// delete within `tenantOf(req)`, so bravo's template is the same 404 in alpha's workspace
// as a missing one. Bravo's own read is the control and reads identical after alpha's writes.
const PRT = '/prompts/iso10.prompt';
const PRT_SNAP = async (): Promise<string> => (await bravo('GET', PRT)).text;
const PRT_CASES: Case[] = [
  { routes: ['GET /prompts/:templateId'], method: 'GET', path: () => PRT, refuse: NF, ownerOk: true },
  { routes: ['PUT /prompts/:templateId'], method: 'PUT', path: () => PRT, body: () => ({ templateId: 'iso10.prompt', version: '1.0.1', kind: 'system', text: 'alpha-was-here' }), refuse: NF, snapshot: PRT_SNAP },
  { routes: ['DELETE /prompts/:templateId'], method: 'DELETE', path: () => PRT, refuse: NF, snapshot: PRT_SNAP },
];

// ISO-10 agent routes keyed by bravo's user agent (`routes/agents.ts`,
// `features/agent-deployments/v2Routes.ts` and `policyRoutes.ts`): each resolves the agent
// with `resolveAgentForTenant(agentId, tenantOf(req))`, so bravo's agent is the same 404 in
// alpha's workspace as an absent one ("not installed on this host"). Bravo's own reads are
// the controls; its deployments and policy read identical after alpha's writes.
// The deployment facet is env-gated (`OPENWOP_AGENT_DEPLOYMENT=on`); without it every route
// here 404s for bravo too, which the owner control catches.
const UAG_ENV = { OPENWOP_AGENT_DEPLOYMENT: 'on' };
const UAG = (suffix = ''): string => `/agents/${enc(ids.userAgent)}${suffix}`;
const UAGP = (): string => `${H}/agent-deployments/${enc(ids.userAgent)}/policy`;
const UAG_SNAP = async (): Promise<string> => [(await bravo('GET', UAG('/deployments'))).text, (await bravo('GET', UAGP())).text].join('\n');
const UAG_CASES: Case[] = [
  { routes: ['GET /agents/:agentId'], method: 'GET', path: () => UAG(), refuse: NF, ownerOk: true, env: UAG_ENV },
  { routes: ['GET /agents/:agentId/deployments'], method: 'GET', path: () => UAG('/deployments'), refuse: NF, ownerOk: true, env: UAG_ENV },
  { routes: ['POST /agents/:agentId/deployments'], method: 'POST', path: () => UAG('/deployments'), body: () => ({ version: '1.0.0', transition: 'promote' }), refuse: NF, snapshot: UAG_SNAP, env: UAG_ENV },
  { routes: ['GET /host/openwop-app/agent-deployments/:agentId/policy'], method: 'GET', path: UAGP, refuse: NF, ownerOk: true, env: UAG_ENV },
  { routes: ['PUT /host/openwop-app/agent-deployments/:agentId/policy'], method: 'PUT', path: UAGP, body: () => ({ policy: {} }), refuse: NF, snapshot: UAG_SNAP, env: UAG_ENV },
  { routes: ['DELETE /host/openwop-app/agent-deployments/:agentId/policy'], method: 'DELETE', path: UAGP, refuse: NF, snapshot: UAG_SNAP, env: UAG_ENV },
];

// ISO-10 operations compensation routes (`features/operations/routes.ts`, RFC 0132 §A.2): the
// read answers another tenant's run IDENTICALLY to a missing one, and the operator action is
// neutralized to the same 404 by `decideCompensationOperatorAction` (actor tenant ≠ run
// tenant). Bravo's own compensation read is the control and reads identical afterwards.
const CMP = (suffix = ''): string => `${H}/operations/runs/${ids.run}/compensation${suffix}`;
const CMP_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/operations/runs/:runId/compensation'], method: 'GET', path: () => CMP(), refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/operations/runs/:runId/compensation/actions'], method: 'POST', path: () => CMP('/actions'), body: () => ({ action: 'skip' }), refuse: NF,
    snapshot: async () => (await bravo('GET', CMP())).text },
];

// ISO-10 manual-test run routes (`features/manual-tests/routes.ts`): runs are keyed by
// `(tenantOf(req), subject, suiteKey)`, so alpha naming bravo's suite reads and writes
// ALPHA's own run of that name (200), never bravo's: alpha's read carries none of bravo's
// results, and bravo's run reads identical after alpha's save.
const MTR = `${H}/manual-tests/runs/iso10-suite`;
const MTR_SNAP = async (): Promise<string> => (await bravo('GET', MTR)).text;
const MTR_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/manual-tests/runs/:suiteKey'], note: "answers alpha's own run", method: 'GET', path: () => MTR, refuse: [200],
    control: async () => { const b = await bravo('GET', MTR); expect(b.text, b.text.slice(0, 300)).toContain(SECRET); } },
  { routes: ['PUT /host/openwop-app/manual-tests/runs/:suiteKey'], note: "writes alpha's own run", method: 'PUT', path: () => MTR, body: () => ({ results: { c1: { status: 'pass', note: 'alpha-was-here' } } }), refuse: [200], snapshot: MTR_SNAP },
];

// ISO-10 team-directory profile routes (`features/profiles/routes.ts`): the read resolves the
// profile in the caller's directory scope, and an endorsement is set on the target's row in
// the caller's OWN tenant (`setEndorsement(scope.tenantId, …)` → null → 404), so bravo's
// user is the same 404 in alpha's directory as a missing one. Bravo's read of its own
// profile is the control, and reads identical after alpha's endorse and un-endorse.
const PRF = (suffix = ''): string => `${H}/profiles/${enc(ids.bUser)}${suffix}`;
const PRF_SNAP = async (): Promise<string> => (await bravo('GET', PRF())).text;
const PRF_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/profiles/:userId'], method: 'GET', path: () => PRF(), refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/profiles/:userId/skills/:skill/endorse'], method: 'POST', path: () => PRF('/skills/iso10skill/endorse'), body: () => ({}), refuse: NF, snapshot: PRF_SNAP },
  { routes: ['DELETE /host/openwop-app/profiles/:userId/skills/:skill/endorse'], method: 'DELETE', path: () => PRF('/skills/iso10skill/endorse'), refuse: NF, snapshot: PRF_SNAP },
];

// ISO-10 Claude Code terminal routes (`features/claude-code/routes.ts`): a terminal is
// refused unless its tenant AND its opener are the caller's (the same 404 as a missing one),
// so alpha gets no viewer ticket and cannot stop bravo's session. Bravo's terminal list is
// the control and reads identical afterwards.
// The surface is operator-gated by env; without it every route 404s for bravo too.
const TRM_ENV = { OPENWOP_CLAUDE_CODE_AT_OWN_RISK: 'true' };
const TRM = (suffix = ''): string => `${H}/claude-code/terminals/${enc(ids.terminal)}${suffix}`;
const TRM_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/claude-code/terminals`)).text;
const TRM_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/claude-code/terminals/:sessionId/ticket'], method: 'POST', path: () => TRM('/ticket'), body: () => ({}), refuse: NF, snapshot: TRM_SNAP, env: TRM_ENV,
    control: async () => { const r = await bravo('GET', `${H}/claude-code/terminals`); expect(r.text, r.text.slice(0, 300)).toContain(ids.terminal); } },
  { routes: ['DELETE /host/openwop-app/claude-code/terminals/:sessionId'], method: 'DELETE', path: () => TRM(), refuse: NF, snapshot: TRM_SNAP, env: TRM_ENV },
];

// ISO-10 Claude Code devices: `revokeDevice` / `setWorkflowTasks` read the device by id and
// refuse it unless its tenant AND its owner are the caller's (the same 404 as a missing one).
// Bravo's device list still shows the device, not revoked, and reads identical.
const DEV = (suffix = ''): string => `${H}/claude-code/devices/${enc(ids.device)}${suffix}`;
const DEV_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/claude-code/devices`)).text;
const DEV_CONTROL = async (): Promise<void> => {
  const r = await bravo('GET', `${H}/claude-code/devices`);
  expect(r.status, r.text).toBe(200);
  expect(r.text).toContain(ids.device);
};
const DEV_CASES: Case[] = [
  { routes: ['PUT /host/openwop-app/claude-code/devices/:deviceId/workflow-tasks'], method: 'PUT', path: () => DEV('/workflow-tasks'), body: () => ({ enabled: true }), refuse: NF, snapshot: DEV_SNAP, env: TRM_ENV, control: DEV_CONTROL },
  { routes: ['DELETE /host/openwop-app/claude-code/devices/:deviceId'], method: 'DELETE', path: () => DEV(), refuse: NF, snapshot: DEV_SNAP, env: TRM_ENV, control: DEV_CONTROL },
];

// ISO-10 campaign-intel spend caps and reallocation plans. Each goes through
// `requireOrgScopeFor` in the CALLER's tenant first, which answers 403 for bravo's org and
// for a missing one alike (the control), and the cap itself is keyed by tenant + org.
// Bravo's cap list reads identical after each refused write.
const CAP = (suffix = ''): string => `${H}/campaign-intel/caps/${enc(ids.cap)}${suffix}`;
const CAP_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/campaign-intel/caps?orgId=${enc(ids.org)}`)).text;
const CAP_MISSING_ORG = (method: string, path: string, body?: unknown) => async (): Promise<void> => {
  const r = await alpha(method, path, body);
  expect(r.status, `a missing org: ${r.text.slice(0, 200)}`).toBe(403);
};
const CAP_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/campaign-intel/caps/:capId'], method: 'PATCH', path: () => CAP(), body: () => ({ orgId: ids.org, limitMinor: 1 }), refuse: [403], snapshot: CAP_SNAP,
    control: async () => CAP_MISSING_ORG('PATCH', CAP(), { orgId: 'org-iso10-none', limitMinor: 1 })() },
  { routes: ['DELETE /host/openwop-app/campaign-intel/caps/:capId'], method: 'DELETE', path: () => CAP(`?orgId=${enc(ids.org)}`), refuse: [403], snapshot: CAP_SNAP,
    control: async () => CAP_MISSING_ORG('DELETE', CAP('?orgId=org-iso10-none'))() },
  { routes: ['POST /host/openwop-app/campaign-intel/reallocations/:planId/apply'], method: 'POST', path: () => `${H}/campaign-intel/reallocations/iso10-plan/apply`, body: () => ({ orgId: ids.org }), refuse: [403], snapshot: CAP_SNAP,
    control: async () => CAP_MISSING_ORG('POST', `${H}/campaign-intel/reallocations/iso10-plan/apply`, { orgId: 'org-iso10-none' })() },
];

// ISO-10 builder-pair suggestion routes (`features/builder-pair`): a suggestion is keyed by
// (tenant, requesting user, conversation), so alpha naming bravo's conversation finds
// nothing (the same 404 as a missing one). Bravo's own read is the control and is
// unchanged after alpha's patch.
const PAIRS = `${H}/builder-pair/suggestions/iso10-pair-conv`;
const PAIRS_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/builder-pair/suggestions/:conversationId'], method: 'GET', path: () => PAIRS, refuse: NF, ownerOk: true },
  { routes: ['PATCH /host/openwop-app/builder-pair/suggestions/:conversationId'], method: 'PATCH', path: () => PAIRS, body: () => ({ visibility: 'room' }), refuse: NF,
    snapshot: async () => (await bravo('GET', PAIRS)).text },
];

// ISO-10 Commerce Connect seller listings. A listing is a claim on a pack name in ONE
// marketplace namespace, so these are refused by the listing's seller: alpha releasing
// bravo's listing is the same 404 as releasing a name alpha never listed, and alpha
// claiming bravo's name is refused 409 ("already listed by another seller"). That 409
// names no seller, and the marketplace lists the pack publicly anyway. Bravo's listings
// read identical afterwards.
const CCL = `${H}/commerce-connect/listings/iso10.pack`;
const CCL_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/commerce-connect/listings`)).text;
const CCL_CASES: Case[] = [
  { routes: ['PUT /host/openwop-app/commerce-connect/listings/:packName'], note: 'name claimed by bravo', method: 'PUT', path: () => CCL, body: () => ({ lane: 'free' }), refuse: [409], snapshot: CCL_SNAP },
  { routes: ['DELETE /host/openwop-app/commerce-connect/listings/:packName'], method: 'DELETE', path: () => CCL, refuse: NF, snapshot: CCL_SNAP },
];

// ISO-10 RFC 0059 workspace files (`routes/workspace.ts`): every op is keyed by the
// caller's own (tenant, workspace), so bravo's path is the same 404 in alpha's workspace,
// and alpha's PUT writes ALPHA's own file of that name. Bravo's file reads identical
// afterwards, secret included.
const WSF = '/host/workspace/files/iso10.txt';
const WSF_SNAP = async (): Promise<string> => (await bravo('GET', WSF)).text;
const WSF_CASES: Case[] = [
  { routes: ['GET /host/workspace/files/:path'], method: 'GET', path: () => WSF, refuse: NF, ownerOk: true },
  // DELETE runs before PUT: the PUT creates alpha's own file of that name.
  { routes: ['DELETE /host/workspace/files/:path'], method: 'DELETE', path: () => WSF, refuse: NF, snapshot: WSF_SNAP },
  { routes: ['PUT /host/workspace/files/:path'], note: "writes alpha's own file", method: 'PUT', path: () => WSF, body: () => ({ content: 'alpha-was-here' }), refuse: [200, 201], snapshot: WSF_SNAP,
    control: async () => { const b = await bravo('GET', WSF); expect(b.text, b.text.slice(0, 300)).toContain(SECRET); } },
];

// ISO-10 per-user records keyed by the caller's tenant: UI state (`routes/uiState.ts`, keyed
// by tenant + subject) and approval delegations (`routes/approvalDelegations.ts`, read by
// `getDelegation(tenantOf(req), id)`). Bravo's entry or delegation is the same 404 in alpha's
// workspace as a missing one, and reads identical afterwards.
const UIS_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/ui-state?resourceType=conversation&resourceId=iso10`)).text;
const DLG_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/approval-delegations`)).text;
const UREC_CASES: Case[] = [
  { routes: ['DELETE /host/openwop-app/ui-state/:resourceType/:resourceId/:key'], method: 'DELETE', path: () => `${H}/ui-state/conversation/iso10/k`, refuse: NF, snapshot: UIS_SNAP,
    control: async () => { const b = await bravo('GET', `${H}/ui-state?resourceType=conversation&resourceId=iso10`); expect(b.text, b.text.slice(0, 300)).toContain(SECRET); } },
  { routes: ['POST /host/openwop-app/approval-delegations/:delegationId/revoke'], method: 'POST', path: () => `${H}/approval-delegations/${enc(ids.delegation)}/revoke`, body: () => ({}), refuse: NF, snapshot: DLG_SNAP,
    control: async () => { const b = await bravo('GET', `${H}/approval-delegations`); expect(b.text, b.text.slice(0, 300)).toContain(ids.delegation); } },
];

// ISO-10 workflow collaboration rooms (`host/collab/workflowCollabResource.ts`): a room
// ticket or seed claim needs the workflow in the caller's tenant ownership index
// (`getOwned(tenantOf(req), id)`), so bravo's workflow is the same 404 in alpha's workspace
// as a missing one. Bravo's own ticket and seed claim succeed (the owner control).
const WFC = (verb: string): string => `${H}/workflow-collab/${enc(WF_B)}/${verb}`;
const WFC_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/workflow-collab/:workflowId/ticket'], method: 'POST', path: () => WFC('ticket'), body: () => ({}), refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/workflow-collab/:workflowId/claim-seed'], method: 'POST', path: () => WFC('claim-seed'), body: () => ({}), refuse: NF, ownerOk: true },
];

// ISO-10 canvas collaboration rooms (`host/collab/collabServer.ts`): the canvas is read by
// `getCanvasForTenant(tenantOf(req), id)`, so bravo's drawing is the same 404 in alpha's
// workspace as a missing one. Bravo's own ticket and seed claim succeed (the owner control).
const CVC = (verb: string): string => `${H}/canvas-collab/${enc(ids.canvasBy.drawings ?? 'missing')}/${verb}`;
const CVC_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/canvas-collab/:canvasId/ticket'], method: 'POST', path: () => CVC('ticket'), body: () => ({}), refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/canvas-collab/:canvasId/claim-seed'], method: 'POST', path: () => CVC('claim-seed'), body: () => ({}), refuse: NF, ownerOk: true },
];

// ISO-10 entity relationship delete (`features/entities/routes.ts`): the relationship is
// deleted by (caller tenant, project, from type, to type), so bravo's relationship is the
// same 404 in alpha's workspace as a missing one. Bravo's relationship list reads
// identical afterwards.
const EREL_CASES: Case[] = [
  { routes: ['DELETE /host/openwop-app/entities/relationships/:fromTypeName/:toTypeName'], method: 'DELETE', path: () => `${H}/entities/relationships/iso10btype/iso10btype2`, refuse: NF,
    snapshot: async () => (await bravo('GET', `${H}/entities/relationships`)).text,
    control: async () => { const b = await bravo('GET', `${H}/entities/relationships`); expect(b.text, b.text.slice(0, 300)).toContain('iso10btype2'); } },
];

// ISO-10 records with a GLOBAL id and an owner check: a Commerce Connect order is readable
// only by its buyer or seller tenant, and an invoice only by its tenant. Bravo's order and
// invoice are the same 404 in alpha's workspace as missing ones; bravo reads both (the owner
// control).
const GOWN_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/commerce-connect/orders/:orderId'], method: 'GET', path: () => `${H}/commerce-connect/orders/iso10-order`, refuse: NF, ownerOk: true },
  { routes: ['GET /host/openwop-app/billing/invoices/:invoiceId'], method: 'GET', path: () => `${H}/billing/invoices/${enc(ids.invoice)}`, refuse: NF, ownerOk: true },
];

// ISO-10 workspace switch (`routes/workspaces.ts`): switching to a shared workspace needs
// membership, checked before the workspace is even looked up, so bravo's workspace is the
// same 403 for alpha as a missing one (the control). Alpha's session is not moved: alpha
// still reads its own tenant afterwards. Bravo is NOT switched here (that would move
// bravo's session for every later case); bravo's workspace list is the snapshot.
const WSW_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/workspaces/:id/switch'], method: 'POST', path: () => `${H}/workspaces/${enc(ids.bWorkspace)}/switch`, body: () => ({}), refuse: [403],
    snapshot: async () => (await bravo('GET', `${H}/me/workspaces`)).text,
    control: async () => {
      const r = await alpha('POST', `${H}/workspaces/org-iso10-none/switch`, {});
      expect(r.status, `a missing workspace: ${r.text.slice(0, 200)}`).toBe(403);
      const b = await bravo('GET', `${H}/me/workspaces`);
      expect(b.text, b.text.slice(0, 300)).toContain(ids.bWorkspace);
    } },
];

// ISO-10 campaign-playbooks (`features/campaign-playbooks/routes.ts`): every store is keyed
// by the caller's tenant, so alpha naming bravo's playbook id reads and writes ALPHA's own
// playbook of that id: a missing draft is the same 404, lists come back empty, and a write
// lands in alpha's tenant. Bravo's draft, versions and agency layer read identical
// afterwards. Alpha's draft PUT runs last, so every earlier case sees no alpha draft.
const PB_BODY = () => ({
  title: `bravo playbook ${SECRET}`,
  chains: [{
    chainId: 'iso10.pb-chain', version: '1.0.0', label: 'iso10', description: 'iso10',
    parameters: { type: 'object', required: ['region'], properties: { region: { type: 'string', minLength: 1 } }, additionalProperties: false },
    dag: { nodes: [{ id: 'start', typeId: 'core.flow.noop@1.0.0', config: {}, inputs: { region: '{{params.region}}' } }], edges: [] },
  }],
  entryChainId: 'iso10.pb-chain',
  defaults: { params: { region: 'north' } },
});
const PB = (suffix = ''): string => `${H}/campaign-playbooks/playbooks/iso10pb${suffix}`;
const PB_SNAP = async (): Promise<string> => (await Promise.all(['/draft', '/versions', '/agency-layer'].map(async (x) => (await bravo('GET', PB(x))).text))).join('\n');
const PBR = (suffix = ''): string => `${H}/campaign-playbooks/rollouts/${enc(ids.rollout)}${suffix}`;
const PB_INST_SNAP = async (): Promise<string> => [(await bravo('GET', `${H}/campaign-playbooks/clients/${enc(ids.org)}/installs`)).text, (await bravo('GET', PBR())).text].join('\n');
const PB_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/campaign-playbooks/playbooks/:playbookId/draft'], method: 'GET', path: () => PB('/draft'), refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-playbooks/playbooks/:playbookId/versions'], method: 'POST', path: () => PB('/versions'), body: () => ({ version: '2.0.0' }), refuse: NF, snapshot: PB_SNAP },
  { routes: ['GET /host/openwop-app/campaign-playbooks/playbooks/:playbookId/versions'], note: "alpha's own (empty) list", method: 'GET', path: () => PB('/versions'), refuse: [200],
    control: async () => { const b = await bravo('GET', PB('/versions')); expect(b.text, b.text.slice(0, 300)).toContain('1.0.0'); } },
  { routes: ['GET /host/openwop-app/campaign-playbooks/playbooks/:playbookId/installations'], note: "alpha's own (empty) list", method: 'GET', path: () => PB('/installations'), refuse: [200],
    control: async () => { const b = await bravo('GET', PB('/installations')); expect(b.text, b.text.slice(0, 300)).toContain(ids.org); } },
  { routes: ['GET /host/openwop-app/campaign-playbooks/playbooks/:playbookId/rollouts'], note: "alpha's own (empty) list", method: 'GET', path: () => PB('/rollouts'), refuse: [200],
    control: async () => { const b = await bravo('GET', PB('/rollouts')); expect(b.text, b.text.slice(0, 300)).toContain(ids.rollout); } },
  { routes: ['GET /host/openwop-app/campaign-playbooks/playbooks/:playbookId/agency-layer'], note: "alpha's own layer", method: 'GET', path: () => PB('/agency-layer'), refuse: [200] },
  // Setting a layer needs a published version in the caller's tenant; alpha has none.
  { routes: ['PUT /host/openwop-app/campaign-playbooks/playbooks/:playbookId/agency-layer'], method: 'PUT', path: () => PB('/agency-layer'), body: () => ({ params: {} }), refuse: NF, snapshot: PB_SNAP },
  { routes: ['POST /host/openwop-app/campaign-playbooks/playbooks/:playbookId/rollouts/plan'], method: 'POST', path: () => PB('/rollouts/plan'), body: () => ({ toVersion: '1.0.0', orgIds: [] }), refuse: NF, snapshot: PB_SNAP },
  { routes: ['POST /host/openwop-app/campaign-playbooks/playbooks/:playbookId/rollouts'], method: 'POST', path: () => PB('/rollouts'), body: () => ({ toVersion: '1.0.0', orgIds: [] }), refuse: NF, snapshot: PB_SNAP },
  // Client installs and rollouts: bravo's client org and rollout id resolve in the caller's
  // tenant (`getClient`, `getRollout`, `getInstallation`, `authorizeClient`), so each is the
  // same 404 for alpha as a missing one.
  { routes: ['GET /host/openwop-app/campaign-playbooks/clients/:orgId/installs'], method: 'GET', path: () => `${H}/campaign-playbooks/clients/${enc(ids.org)}/installs`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-playbooks/clients/:orgId/installs'], method: 'POST', path: () => `${H}/campaign-playbooks/clients/${enc(ids.org)}/installs`, body: () => ({ playbookId: 'iso10pb', version: '1.0.0' }), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['POST /host/openwop-app/campaign-playbooks/clients/:orgId/installs/:playbookId/content'], method: 'POST', path: () => `${H}/campaign-playbooks/clients/${enc(ids.org)}/installs/iso10pb/content`, body: () => ({}), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['PUT /host/openwop-app/campaign-playbooks/clients/:orgId/installs/:playbookId/ring'], method: 'PUT', path: () => `${H}/campaign-playbooks/clients/${enc(ids.org)}/installs/iso10pb/ring`, body: () => ({ ring: 'canary' }), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['GET /host/openwop-app/campaign-playbooks/rollouts/:rolloutId'], method: 'GET', path: () => PBR(), refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/campaign-playbooks/rollouts/:rolloutId/advance'], method: 'POST', path: () => PBR('/advance'), body: () => ({}), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['POST /host/openwop-app/campaign-playbooks/rollouts/:rolloutId/apply-ring'], method: 'POST', path: () => PBR('/apply-ring'), body: () => ({}), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['POST /host/openwop-app/campaign-playbooks/rollouts/:rolloutId/targets/:orgId/apply'], method: 'POST', path: () => PBR(`/targets/${enc(ids.org)}/apply`), body: () => ({}), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['POST /host/openwop-app/campaign-playbooks/rollouts/:rolloutId/targets/:orgId/rollback'], method: 'POST', path: () => PBR(`/targets/${enc(ids.org)}/rollback`), body: () => ({}), refuse: NF, snapshot: PB_INST_SNAP },
  { routes: ['PUT /host/openwop-app/campaign-playbooks/playbooks/:playbookId/draft'], note: "writes alpha's own draft", method: 'PUT', path: () => PB('/draft'), body: () => ({ ...PB_BODY(), title: 'alpha-was-here' }), refuse: [200], snapshot: PB_SNAP },
];

// ISO-10 knowledge-sync sources (`features/knowledge-sync/routes.ts`): every by-id route reads
// the source by `getSyncSource(tenantOf(req), id)` before any org scope check, so bravo's
// source is the same 404 in alpha's workspace as a missing one. Bravo reads its source (the
// owner control), and it reads identical after alpha's writes.
const KSY = (suffix = ''): string => `${H}/knowledge-sync/${enc(ids.syncSource)}${suffix}`;
const KSY_SNAP = async (): Promise<string> => (await bravo('GET', KSY())).text;
const KSY_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/knowledge-sync/:id'], method: 'GET', path: () => KSY(), refuse: NF, ownerOk: true },
  { routes: ['PATCH /host/openwop-app/knowledge-sync/:id'], method: 'PATCH', path: () => KSY(), body: () => ({ cadence: 'hourly' }), refuse: NF, snapshot: KSY_SNAP },
  { routes: ['POST /host/openwop-app/knowledge-sync/:id/pause'], method: 'POST', path: () => KSY('/pause'), body: () => ({}), refuse: NF, snapshot: KSY_SNAP },
  { routes: ['POST /host/openwop-app/knowledge-sync/:id/resume'], method: 'POST', path: () => KSY('/resume'), body: () => ({}), refuse: NF, snapshot: KSY_SNAP },
  { routes: ['POST /host/openwop-app/knowledge-sync/:id/sync'], method: 'POST', path: () => KSY('/sync'), body: () => ({}), refuse: NF, snapshot: KSY_SNAP },
  { routes: ['DELETE /host/openwop-app/knowledge-sync/:id'], method: 'DELETE', path: () => KSY(), refuse: NF, snapshot: KSY_SNAP },
];

// ISO-10 podcasts (`features/podcasts/routes.ts`): an episode is read by
// `getEpisode(tenantOf(req), id)` and a profile by `get*Profile(tenantOf(req), id)` before
// any org check, so bravo's is the same 404 in alpha's workspace as a missing one. Bravo
// reads its episode (the owner control); its episode and both profile lists read
// identical after alpha's writes.
const POD = `${H}/podcasts`;
const POD_SNAP = async (): Promise<string> => [
  (await bravo('GET', `${POD}/episodes/${enc(ids.podEpisode)}`)).text,
  (await bravo('GET', `${POD}/speaker-profiles?orgId=${enc(ids.org)}`)).text,
  (await bravo('GET', `${POD}/episode-profiles?orgId=${enc(ids.org)}`)).text,
].join('\n');
const POD_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/podcasts/episodes/:id'], method: 'GET', path: () => `${POD}/episodes/${enc(ids.podEpisode)}`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/podcasts/episodes/:id/retry'], method: 'POST', path: () => `${POD}/episodes/${enc(ids.podEpisode)}/retry`, body: () => ({}), refuse: NF, snapshot: POD_SNAP },
  { routes: ['POST /host/openwop-app/podcasts/episodes/:id/publish'], method: 'POST', path: () => `${POD}/episodes/${enc(ids.podEpisode)}/publish`, body: () => ({}), refuse: NF, snapshot: POD_SNAP },
  { routes: ['POST /host/openwop-app/podcasts/episodes/:id/unpublish'], method: 'POST', path: () => `${POD}/episodes/${enc(ids.podEpisode)}/unpublish`, body: () => ({}), refuse: NF, snapshot: POD_SNAP },
  { routes: ['DELETE /host/openwop-app/podcasts/episodes/:id'], method: 'DELETE', path: () => `${POD}/episodes/${enc(ids.podEpisode)}`, refuse: NF, snapshot: POD_SNAP },
  { routes: ['DELETE /host/openwop-app/podcasts/episode-profiles/:id'], method: 'DELETE', path: () => `${POD}/episode-profiles/${enc(ids.podProfile)}`, refuse: NF, snapshot: POD_SNAP },
  { routes: ['DELETE /host/openwop-app/podcasts/speaker-profiles/:id'], method: 'DELETE', path: () => `${POD}/speaker-profiles/${enc(ids.podCast)}`, refuse: NF, snapshot: POD_SNAP },
];

// ISO-10 the caller's own chat schedules (`scheduled-agent-chats/chatToolSchedules.ts` myJob):
// a job is the caller's only when its tenant is the caller's and its owner subject is the
// caller, else the same 404 as a missing one. Bravo's list still holds the job, unchanged.
const SCH_MINE = `${H}/scheduled-chats/mine`;
const SCH_SNAP = async (): Promise<string> => (await bravo('GET', SCH_MINE)).text;
const SCH_CONTROL = async (): Promise<void> => {
  const r = await bravo('GET', SCH_MINE);
  expect(r.status, r.text).toBe(200);
  expect(r.text).toContain('recurring:iso10-mine');
};
const SCH_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/scheduled-chats/mine/:jobId/pause'], method: 'POST', path: () => `${SCH_MINE}/${enc('recurring:iso10-mine')}/pause`, body: () => ({ enabled: false }), refuse: NF, snapshot: SCH_SNAP, control: SCH_CONTROL },
  { routes: ['DELETE /host/openwop-app/scheduled-chats/mine/:jobId'], method: 'DELETE', path: () => `${SCH_MINE}/${enc('recurring:iso10-mine')}`, refuse: NF, snapshot: SCH_SNAP, control: SCH_CONTROL },
];

// ISO-10 CDP event validation (`cdp/eventSchemaService.ts` validateEvent): the schema is
// read by (caller's tenant, eventType), so alpha validating bravo's event type sees no
// schema at all, and bravo's strict schema (its required field names the secret) is never
// applied or echoed. The control: bravo's own call is refused by that schema.
const CDP_VALIDATE = `${H}/cdp/event-schemas/iso10.evt/validate`;
const CDPV_CASES: Case[] = [
  { routes: ['POST /host/openwop-app/cdp/event-schemas/:eventType/validate'], method: 'POST', path: () => CDP_VALIDATE, body: () => ({ payload: {} }), refuse: [200],
    refusedBy: (r) => { expect(r.json?.hasSchema, r.text).toBe(false); },
    control: async () => {
      const r = await bravo('POST', CDP_VALIDATE, { payload: {} });
      expect(r.status, r.text).toBe(422);
      expect(r.json?.hasSchema, r.text).toBe(true);
    } },
];

// ISO-10 deploy environments (`features/environments/routes.ts`): an environment is keyed by
// (caller's tenant, name), so alpha naming bravo's environment finds none (404) and bravo's
// protection is unchanged.
const ENVP_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/environments`)).text;
const ENVP_CASES: Case[] = [
  { routes: ['PATCH /host/openwop-app/environments/:name/protection'], method: 'PATCH', path: () => `${H}/environments/iso10env/protection`, body: () => ({ protection: 'open' }), refuse: NF, snapshot: ENVP_SNAP,
    control: async () => { const r = await bravo('GET', `${H}/environments`); expect(r.text).toContain('iso10env'); expect(r.text).toContain('protected'); } },
];

// ISO-10 compat model endpoints (`routes/compatEndpoints.ts`): the delete reads the endpoint
// by (caller's tenant, id) first, so bravo's is the same 404 as a missing one and its stored
// key stays. The surface is operator-gated by env; without it every route 404s for bravo too.
const COMPAT_ENV = { OPENWOP_COMPAT_PROVIDER_ENABLED: 'true' };
const COMPAT_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/compat-endpoints?orgId=${enc(ids.org)}`)).text;
const COMPAT_CASES: Case[] = [
  { routes: ['DELETE /host/openwop-app/compat-endpoints/:id'], method: 'DELETE', path: () => `${H}/compat-endpoints/compat-iso10`, refuse: NF, snapshot: COMPAT_SNAP, env: COMPAT_ENV,
    control: async () => { const r = await bravo('GET', `${H}/compat-endpoints?orgId=${enc(ids.org)}`); expect(r.status, r.text).toBe(200); expect(r.text).toContain('compat-iso10'); } },
];

// ISO-10 Web Push subscriptions (`routes/pushSubscriptions.ts`): the delete looks the id up
// among the caller's tenant's subscriptions and checks the owner, else 404. Bravo's list still
// holds the subscription.
const PUSHS_SNAP = async (): Promise<string> => (await bravo('GET', `${H}/notifications/push/subscriptions`)).text;
const PUSHS_CASES: Case[] = [
  { routes: ['DELETE /host/openwop-app/notifications/push/subscriptions/:id'], method: 'DELETE', path: () => `${H}/notifications/push/subscriptions/${enc(ids.pushSub)}`, refuse: NF, snapshot: PUSHS_SNAP,
    control: async () => { const r = await bravo('GET', `${H}/notifications/push/subscriptions`); expect(r.status, r.text).toBe(200); expect(r.text).toContain(ids.pushSub); } },
];

// ISO-10 durable A2A tasks (`routes/agents.ts` a2aTasksGetSeam, ADR 1045 D4): the read is
// bound to the caller's tenant ('strict'), so bravo's task is the same 404 as a missing one
// on both mounts. Bravo reads it (the owner control). The durable-task store is env-gated.
const A2A_ENV = { OPENWOP_A2A_SERVER_ENABLED: 'true', OPENWOP_A2A_DURABLE_TASKS: 'true' };
const A2AT_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/a2a/tasks/:taskId'], method: 'GET', path: () => `${H}/a2a/tasks/iso10-a2a-task`, refuse: NF, ownerOk: true, env: A2A_ENV },
  { routes: ['GET /host/sample/a2a/tasks/:taskId'], method: 'GET', path: () => '/host/sample/a2a/tasks/iso10-a2a-task', refuse: NF, ownerOk: true, env: A2A_ENV },
];

// ISO-10 ranked work selection (`features/work-selection/agentTools.ts` readBoardRanking):
// the board must be in the caller's tenant, else the ranking is EMPTY (the door's
// fail-closed posture, no existence oracle) rather than a 404. Alpha gets an empty ranking
// for bravo's board; bravo's own ranking holds its card (the control).
const WSEL = (): string => `${H}/work-selection/boards/${enc(ids.kanbanBoard)}/ranking`;
const WSEL_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/work-selection/boards/:boardId/ranking'], method: 'GET', path: WSEL, refuse: [200],
    refusedBy: (r) => { expect(r.json?.ranked, r.text).toEqual([]); expect(r.json?.held, r.text).toEqual([]); },
    control: async () => {
      const r = await bravo('GET', WSEL());
      expect(r.status, r.text).toBe(200);
      expect(r.text).toContain(ids.kanbanCard);
    } },
];

// ISO-10 protocol content pages (`features/cms/contentProtocolRoutes.ts`): pages are keyed by
// (caller's tenant, org), so bravo's published page is the same 404 for alpha as a page that
// does not exist, for the slug read and the by-id writes alike. Bravo reads it (the owner
// control) and it reads identical after alpha's writes.
const CPG_ENV = { OPENWOP_I18N_LOCALES: 'en,es' };
// The read stamps `generatedAt` per call; everything else must match.
const CPG_SNAP = async (): Promise<string> => {
  const r = await bravo('GET', '/content/pages/iso10-page');
  expect(r.status, r.text).toBe(200);
  const { generatedAt: _at, ...rest } = r.json ?? {};
  return JSON.stringify(rest);
};
const CPG_CASES: Case[] = [
  { routes: ['GET /content/pages/:slug'], method: 'GET', path: () => '/content/pages/iso10-page', refuse: NF, ownerOk: true, env: CPG_ENV },
  { routes: ['PUT /content/pages/:pageId/sections/:sectionId'], method: 'PUT', path: () => '/content/pages/iso10page/sections/hero', body: () => ({ locale: 'en', data: { heading: 'alpha-was-here' } }), refuse: NF, snapshot: CPG_SNAP, env: CPG_ENV },
  { routes: ['DELETE /content/pages/:pageId'], method: 'DELETE', path: () => '/content/pages/iso10page', refuse: NF, snapshot: CPG_SNAP, env: CPG_ENV },
];

// ISO-10 a run's connection authorization (`features/connections/routes.ts`): the run must be
// in the caller's tenant AND started by the caller, else one 403 for "not your run" and "no
// such run" alike (the control). Bravo passes that wall and stops at the missing credential
// step (404), which shows the 403 alpha gets is the owner check.
const CCON = (runId: string): string => `${H}/connections/connect/${enc(runId)}/n-1`;
const CCON_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/connections/connect/:runId/:nodeId'], method: 'GET', path: () => CCON(ids.run), refuse: [403],
    refusedBy: (r) => { expect(r.text).toContain('Only the user who started this run'); },
    control: async () => {
      const missing = await alpha('GET', CCON('iso10-no-such-run'));
      expect(missing.status, missing.text).toBe(403);
      const own = await bravo('GET', CCON(ids.run));
      expect(own.status, own.text).toBe(404);
    } },
];

// ISO-10 per-feature data export (`features/portability/routes.ts`): each exporter reads the
// caller's tenant only. Alpha's export of a feature where bravo holds rows carries none of
// bravo's (the no-bravo-data check), and bravo's own export of it does (the control), so
// the exporter is not merely empty.
const FEXP = (featureId: string): string => `${H}/export/features/${enc(featureId)}`;
const FEXP_CASE = (featureId: string): Case => ({
  routes: ['GET /host/openwop-app/export/features/:featureId'], note: featureId, method: 'GET', path: () => FEXP(featureId), refuse: [200],
  control: async () => { const r = await bravo('GET', FEXP(featureId)); expect(r.status, r.text.slice(0, 300)).toBe(200); expect(r.text).toContain(SECRET); },
});
const FEXP_CASES: Case[] = [FEXP_CASE('creative-briefs')];

// ISO-10 workspace settings keyed by the CALLER's tenant, with no bravo id in the path: the
// messaging relay channel switch (`routes/messaging.ts`) and the marketplace pack switch
// (`features/marketplace/routes.ts`). Alpha's write lands on alpha (refusedBy reads it
// back), bravo's settings read identical, and the control puts alpha's setting back.
const RELAYCH = `${H}/messaging/relay/channels/discord`;
const MKTPE = (): string => `${H}/marketplace/pack-enablement/${enc(ids.mktPack)}`;
const WSET_CASES: Case[] = [
  { routes: ['PUT /host/openwop-app/messaging/relay/channels/:channel'], method: 'PUT', path: () => RELAYCH, body: () => ({ enabled: false }), refuse: [200],
    refusedBy: (r) => { expect(r.text).toContain('{"channel":"discord","enabled":false}'); },
    snapshot: async () => (await bravo('GET', `${H}/messaging/relay/channels`)).text,
    control: async () => {
      const b = await bravo('GET', `${H}/messaging/relay/channels`);
      expect(b.text).toContain('{"channel":"discord","enabled":true}');
      const back = await alpha('PUT', RELAYCH, { enabled: true });
      expect(back.status, back.text).toBe(200);
    } },
  { routes: ['PUT /host/openwop-app/marketplace/pack-enablement/:packName'], method: 'PUT', path: MKTPE, body: () => ({ enabled: false }), refuse: [200],
    snapshot: async () => (await bravo('GET', `${H}/marketplace/pack-enablement`)).text,
    control: async () => {
      const a = await alpha('GET', `${H}/marketplace/pack-enablement`);
      expect(a.json?.disabled, a.text).toContain(ids.mktPack);
      const b = await bravo('GET', `${H}/marketplace/pack-enablement`);
      expect(b.json?.disabled, b.text).not.toContain(ids.mktPack);
      const back = await alpha('PUT', MKTPE(), { enabled: true });
      expect(back.status, back.text).toBe(200);
    } },
];

// ISO-10 collab grant routes. A grant is read through `checkGrantUse({ grantId, via:
// { userId } })`, which answers only the GRANTEE (the outsider bravo invited): anyone
// else, alpha included, gets the same uniform 404 as a grant that does not exist. The
// non-vacuity control is therefore the grantee's own call, not bravo's.
const CGRANTO = (suffix = ''): string => `${H}/collab/grants/${enc(ids.grant)}${suffix}`;
const CGRANTR = '/host/openwop-app/collab/grants/:grantId';
const CGRANT_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CGRANT_READ = (route: string, granteeOk: boolean): Case =>
  ({ routes: [`GET ${CGRANTR}${route}`], method: 'GET', path: () => CGRANTO(CGRANT_FILL(route)), refuse: NF,
    ...(granteeOk ? { control: async () => { const r = await grantee('GET', CGRANTO(CGRANT_FILL(route))); expect(r.status, r.text.slice(0, 300)).toBeLessThan(300); } } : {}) });
const CGRANT_WRITE = (method: string, route: string, body: unknown): Case =>
  ({ routes: [`${method} ${CGRANTR}${route}`], method, path: () => CGRANTO(CGRANT_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => body }), refuse: NF,
    snapshot: async () => (await grantee('GET', CGRANTO())).text });
const CGRANT_CASES: Case[] = [
  CGRANT_READ('', true),
  CGRANT_READ('/intakes', false), // intakes answer only a campaign grant with upload; bravo's is a view-only project grant
  CGRANT_READ('/messages', true),
  CGRANT_READ('/sections', true),
  CGRANT_READ('/sections/:sectionId', false),
  CGRANT_READ('/turns', true),
  CGRANT_WRITE('DELETE', '/turns', undefined),
  CGRANT_WRITE('POST', '/intakes', { title: 'alpha-was-here' }),
  CGRANT_WRITE('POST', '/intakes/:intakeId/withdraw', {}),
  CGRANT_WRITE('POST', '/turn', { message: 'alpha-was-here' }),
];

// ISO-10 workforce routes. A workforce is a HOST-wide template every workspace shares
// (`workforceService.ts`: one `workforce` collection, no tenant key); only the cutover
// status and the migration journey are per workspace, kept in overlays keyed by
// `tenantOf(req)`. So alpha naming a workforce reads the shared template with ALPHA's own
// overlay (200, and never bravo's secret-marked journey — `expectNoBravoData`), and
// alpha's PATCHes land in alpha's overlay while bravo's reads stay byte-identical.
// `POST /eval` stays uncovered: without its env switch it is a 501 for everyone, which
// proves nothing, and with it it runs a live evaluation.
const WFORCE = 'workforce.finance.invoice-exception';
const WFORCEO = (suffix = ''): string => `${H}/workforces/${enc(WFORCE)}${suffix}`;
const WFORCER = '/host/openwop-app/workforces/:workforceId';
const WFORCE_READ = (route: string): Case =>
  ({ routes: [`GET ${WFORCER}${route}`], method: 'GET', path: () => WFORCEO(route), refuse: [200], ownerOk: true });
const WFORCE_CASES: Case[] = [
  { ...WFORCE_READ(''),
    // Alpha sees the template's own status, not the 'piloting' bravo set for itself.
    control: async () => { expect((await alpha('GET', WFORCEO())).json?.status).not.toBe('piloting'); } },
  WFORCE_READ('/governance'),
  WFORCE_READ('/metrics'),
  WFORCE_READ('/migration'),
  WFORCE_READ('/migration/targets'),
  WFORCE_READ('/shadow'),
  WFORCE_READ('/trace'),
  { routes: [`PATCH ${WFORCER}`], method: 'PATCH', path: () => WFORCEO(), body: () => ({ status: 'shadow' }), refuse: [200],
    snapshot: async () => (await bravo('GET', WFORCEO())).text },
  { routes: [`PATCH ${WFORCER}/migration`], method: 'PATCH', path: () => WFORCEO('/migration'), body: () => ({ dataManifest: { dataSources: 'alpha-was-here', sensitivity: 'internal', approvalModel: 'manual' } }), refuse: [200],
    snapshot: async () => (await bravo('GET', WFORCEO('/migration'))).text },
  // The live shadow eval runs against the CALLER's tenant (`runWorkforceLiveShadowEval(storage,
  // tenantOf(req), …)`): alpha's eval is alpha's, and bravo's shadow and metrics read identical.
  { routes: [`POST ${WFORCER}/eval`], method: 'POST', path: () => WFORCEO('/eval'), body: () => ({}), refuse: [200], env: { OPENWOP_AGENT_EVAL_SUITE_ENABLED: 'true' },
    snapshot: async () => [(await bravo('GET', WFORCEO('/shadow'))).text, (await bravo('GET', WFORCEO('/metrics'))).text].join('\n') },
];

// ISO-10 org-chart departments (`host/orgChartService.ts` responsibilityView): the chart is
// read by the caller's tenant, so bravo's department is the same 404 in alpha's workspace as
// a missing one, on both mounts. Bravo reads it (the owner control).
const ORGC_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/org-chart/:departmentId'], method: 'GET', path: () => `${H}/org-chart/iso10dept`, refuse: NF, ownerOk: true },
  { routes: ['GET /agents/org-chart/:departmentId'], method: 'GET', path: () => '/agents/org-chart/iso10dept', refuse: NF, ownerOk: true },
];

const ILEDGO = (suffix = ''): string => `${H}/intent-ledger/conversations/${enc(ids.session)}${suffix}`;
const ILEDGR = '/host/openwop-app/intent-ledger/conversations/:conversationId';
const ILEDG_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const ILEDG_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ILEDGR}${route}`], method: 'GET', path: () => ILEDGO(ILEDG_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ILEDG_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${ILEDGR}${route}`], method, path: () => ILEDGO(ILEDG_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', ILEDGO(ILEDG_FILL(read)))).text });
const ILEDG_CASES: Case[] = [
  ILEDG_READ('', true),
  ILEDG_READ('/prefill', true),
  ILEDG_READ('/reckoning', true),
  ILEDG_WRITE('POST', '/approve', ''),
  ILEDG_WRITE('POST', '/draft', ''),
  ILEDG_WRITE('POST', '/reject', ''),
  ILEDG_WRITE('PUT', '', ''),
];

// ISO-10 entities (taxonomy) routes (taxonomies are read in the caller's tenant (`entities/routes.ts`), so a name names nothing of bravo's). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const ETAXO = (suffix = ''): string => `${H}/entities/taxonomies/${enc('iso10btax')}${suffix}`;
const ETAXR = '/host/openwop-app/entities/taxonomies/:name';
// Two writes validate their body before the taxonomy is read, so each gets a valid one.
const ETAX_BODY: Record<string, unknown> = { '/terms': { slug: 'alpha-was-here' }, '/terms/reorder': { orderedSlugs: ['iso10term'] } };
const ETAX_FILL = (route: string): string => route.replace(':slug', 'iso10term').replace(/:[A-Za-z]+/g, 'x-1');
const ETAX_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ETAXR}${route}`], method: 'GET', path: () => ETAXO(ETAX_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ETAX_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${ETAXR}${route}`], method, path: () => ETAXO(ETAX_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ETAX_BODY[route] ?? { name: 'alpha-was-here' } }), refuse: NF,
    snapshot: async () => (await bravo('GET', ETAXO(ETAX_FILL(read)))).text });
const ETAX_CASES: Case[] = [
  ETAX_WRITE('DELETE', '', '/terms'),
  ETAX_WRITE('DELETE', '/terms/:slug', '/terms'),
  ETAX_READ('/terms', true),
  ETAX_WRITE('PATCH', '/terms/:slug', '/terms'),
  ETAX_WRITE('PATCH', '/terms/reorder', '/terms'),
  ETAX_WRITE('POST', '/terms', '/terms'),
];

// ISO-10 channels (channel) routes (`getChannel(tenantOf(req), …)`: the channel is read in the caller's tenant). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const CHANO = (suffix = ''): string => `${H}/channels/${enc(ids.channel)}${suffix}`;
const CHANR = '/host/openwop-app/channels/:channelId';
// Three writes validate their body before the channel is read, so each gets a valid one;
// the presence routes answer only with presence switched on.
const CHAN_BODY: Record<string, unknown> = { '/members': { userId: 'x-1' }, '/agents/:agentId/policy': { policy: 'mention' }, '/project': { projectId: null } };
const PRESENCE_ON = { OPENWOP_CHANNEL_PRESENCE_ENABLED: 'true' };
const CHAN_FILL = (route: string): string => route.replace(':agentId', enc(ids.userAgent)).replace(/:[A-Za-z]+/g, 'x-1');
const CHAN_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CHANR}${route}`], method: 'GET', path: () => CHANO(CHAN_FILL(route)), refuse: NF, ...(route.startsWith('/presence') ? { env: PRESENCE_ON } : {}), ...(ownerOk ? { ownerOk: true } : {}) });
const CHAN_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CHANR}${route}`], method, path: () => CHANO(CHAN_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => CHAN_BODY[route] ?? { name: 'alpha-was-here' } }), refuse: NF, ...(route.startsWith('/presence') ? { env: PRESENCE_ON } : {}),
    snapshot: async () => (await bravo('GET', CHANO(CHAN_FILL(read)))).text });
const CHAN_CASES: Case[] = [
  CHAN_WRITE('DELETE', '/agents/:agentId', ''),
  CHAN_WRITE('DELETE', '/members/:userId', ''),
  CHAN_WRITE('DELETE', '/members/me', ''),
  CHAN_READ('', true),
  CHAN_READ('/messages', true),
  CHAN_READ('/presence', false), // a live presence stream, like '/stream'
  CHAN_READ('/presence/snapshot', true),
  CHAN_READ('/stream', false), // a live event stream: bravo's own read never ends, so only the refusal is checked
  CHAN_WRITE('PATCH', '', ''),
  CHAN_WRITE('POST', '/archive', ''),
  CHAN_WRITE('POST', '/catchup', ''),
  CHAN_WRITE('POST', '/join', ''),
  CHAN_WRITE('POST', '/members', ''),
  CHAN_WRITE('POST', '/messages', ''),
  CHAN_WRITE('POST', '/presence/typing', ''),
  CHAN_WRITE('PUT', '/agents/:agentId/policy', ''),
  CHAN_WRITE('PUT', '/project', ''),
];

// ISO-10 scheduled-chats (channel) routes (the channel is resolved in the caller's tenant before its scheduled chats). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const SCHANO = (suffix = ''): string => `${H}/scheduled-chats/channels/${enc(ids.channel)}${suffix}`;
const SCHANR = '/host/openwop-app/scheduled-chats/channels/:channelId';
const SCHAN_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const SCHAN_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${SCHANR}${route}`], method: 'GET', path: () => SCHANO(SCHAN_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const SCHAN_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${SCHANR}${route}`], method, path: () => SCHANO(SCHAN_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', SCHANO(SCHAN_FILL(read)))).text });
const SCHAN_CASES: Case[] = [
  SCHAN_WRITE('DELETE', '/chats/:chatId', '/chats'),
  SCHAN_READ('/chats', true),
  SCHAN_WRITE('POST', '/chats', '/chats'),
  SCHAN_WRITE('POST', '/chats/:chatId/pause', '/chats'),
];

// ISO-10 connections (connection) routes (`getConnection(tenantOf(req), id)`: the connection is read in the caller's tenant). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const CONNRO = (suffix = ''): string => `${H}/connections/${enc(ids.connection)}${suffix}`;
const CONNRR = '/host/openwop-app/connections/:id';
const CONNR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CONNR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CONNRR}${route}`], method: 'GET', path: () => CONNRO(CONNR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CONNR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CONNRR}${route}`], method, path: () => CONNRO(CONNR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CONNRO(CONNR_FILL(read)))).text });
const CONNR_CASES: Case[] = [
  CONNR_WRITE('DELETE', '', '/senders'),
  CONNR_WRITE('DELETE', '/data-source', '/senders'),
  CONNR_WRITE('DELETE', '/inbound', '/senders'),
  CONNR_WRITE('DELETE', '/pairing', '/senders'),
  CONNR_WRITE('DELETE', '/senders/:senderId', '/senders'),
  CONNR_WRITE('DELETE', '/senders/:senderId/pending', '/senders'),
  CONNR_READ('/channel', true),
  CONNR_READ('/data-source', true),
  CONNR_READ('/inbound', true),
  CONNR_READ('/pairing', true),
  CONNR_READ('/senders', true),
  CONNR_WRITE('POST', '/senders', '/senders'),
  CONNR_WRITE('POST', '/test', '/senders'),
  CONNR_WRITE('PUT', '/channel', '/senders'),
  CONNR_WRITE('PUT', '/data-source', '/senders'),
  CONNR_WRITE('PUT', '/inbound', '/senders'),
  CONNR_WRITE('PUT', '/pairing', '/senders'),
  CONNR_WRITE('PUT', '/senders/:senderId/self', '/senders'),
];

// ISO-10 roster (entry) routes (`getRosterEntry(tenantOf(req), id)`: the roster entry is read in the caller's tenant). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const ROSTRO = (suffix = ''): string => `${H}/roster/${enc(ids.roster)}${suffix}`;
const ROSTRR = '/host/openwop-app/roster/:rosterId';
const ROSTR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const ROSTR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ROSTRR}${route}`], method: 'GET', path: () => ROSTRO(ROSTR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ROSTR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${ROSTRR}${route}`], method, path: () => ROSTRO(ROSTR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', ROSTRO(ROSTR_FILL(read)))).text });
const ROSTR_CASES: Case[] = [
  ROSTR_WRITE('DELETE', '', ''),
  ROSTR_READ('', true),
  ROSTR_READ('/activity', true),
  ROSTR_WRITE('PATCH', '', ''),
  ROSTR_WRITE('POST', '/check', ''),
];

// ISO-10 reviews (interrupt) routes (`getReview` resolves the source record in the caller's tenant (`routes/reviews.ts`): a review alpha cannot see is a uniform 404). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const REVWO = (suffix = ''): string => `${H}/reviews/${enc(`interrupt:${ids.gateInterruptId}`)}${suffix}`;
const REVWR = '/host/openwop-app/reviews/:reviewId';
const REVW_FILL = (route: string): string => route.replace(':action', 'approve').replace(/:[A-Za-z]+/g, 'x-1');
const REVW_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${REVWR}${route}`], method: 'GET', path: () => REVWO(REVW_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const REVW_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${REVWR}${route}`], method, path: () => REVWO(REVW_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', REVWO(REVW_FILL(read)))).text });
const REVW_CASES: Case[] = [
  REVW_READ('', true),
  REVW_READ('/handoff', true),
  // ADR 1099 D13 — only a client's message has items to choose from, so this names one.
  { ...REVW_READ('/about-options', true), path: () => `${H}/reviews/${enc(`approval:${ids.collabApproval}`)}/about-options` },
  REVW_WRITE('POST', '/actions/:action', ''),
  REVW_WRITE('POST', '/handoff', ''),
];

// ISO-10 proposals (proposal) routes (`loadProposal`: `getProposal(tenantOf(req), id)` reads in the caller's tenant). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const PROPRO = (suffix = ''): string => `${H}/proposals/${enc('iso10-proposal')}${suffix}`;
const PROPRR = '/host/openwop-app/proposals/:id';
const PROPR_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const PROPR_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${PROPRR}${route}`], method: 'GET', path: () => PROPRO(PROPR_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const PROPR_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${PROPRR}${route}`], method, path: () => PROPRO(PROPR_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', PROPRO(PROPR_FILL(read)))).text });
const PROPR_CASES: Case[] = [
  PROPR_WRITE('DELETE', '', ''),
  PROPR_READ('', true),
  PROPR_WRITE('PATCH', '', ''),
  PROPR_WRITE('POST', '/apply', ''),
  PROPR_WRITE('POST', '/reject', ''),
];

// ISO-10 artifacts (document) routes (`getArtifact(tenantOf(req), subject, id)` resolves the source document in the caller's tenant). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const ARTFO = (suffix = ''): string => `${H}/artifacts/${enc(`document:${ids.doc}`)}${suffix}`;
const ARTFR = '/host/openwop-app/artifacts/:artifactId';
const ARTF_FILL = (route: string): string => route.replace(':revisionId', enc(ids.artRevision)).replace(/:[A-Za-z]+/g, 'x-1');
const ARTF_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${ARTFR}${route}`], method: 'GET', path: () => ARTFO(ARTF_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const ARTF_CASES: Case[] = [
  ARTF_READ('', true),
  { ...ARTF_READ('/diff', true), path: () => ARTFO(`/diff?from=${enc(ids.docVersion)}&to=${enc(ids.docVersion)}`) },
  ARTF_READ('/revisions', true),
  ARTF_READ('/revisions/:revisionId', true),
];

// ISO-10 campaign-brief personas routes (`getPersona(tenantOf(req), id)` reads the caller's tenant only). Alpha naming bravo's record is the same 404 as a
// missing record, and bravo's read of the record is unchanged after each refused write.
const CBPERO = (suffix = ''): string => `${H}/campaign-brief/personas/${enc(ids.persona)}${suffix}`;
const CBPERR = '/host/openwop-app/campaign-brief/personas/:personaId';
const CBPER_FILL = (route: string): string => route.replace(/:[A-Za-z]+/g, 'x-1');
const CBPER_READ = (route: string, ownerOk: boolean): Case =>
  ({ routes: [`GET ${CBPERR}${route}`], method: 'GET', path: () => CBPERO(CBPER_FILL(route)), refuse: NF, ...(ownerOk ? { ownerOk: true } : {}) });
const CBPER_WRITE = (method: string, route: string, read: string): Case =>
  ({ routes: [`${method} ${CBPERR}${route}`], method, path: () => CBPERO(CBPER_FILL(route)), ...(method === 'DELETE' ? {} : { body: () => ({ name: 'alpha-was-here' }) }), refuse: NF,
    snapshot: async () => (await bravo('GET', CBPERO(CBPER_FILL(read)))).text });
const CBPER_CASES: Case[] = [
  CBPER_WRITE('DELETE', '', ''),
  CBPER_READ('', true),
  CBPER_WRITE('PATCH', '', ''),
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
// ADR 0815 D7 — a deactivated member of bravo's org, and an active one. The state is both of bravo's lists.
const ORG_MEMBERS = (): string => `${H}/orgs/${enc(ids.org)}/members`;
const memberIds = { active: '', gone: '' };
const memberState = async (): Promise<string> => {
  if (!memberIds.gone) {
    for (const k of ['active', 'gone'] as const) {
      const w = await bravo('POST', ORG_MEMBERS(), { displayName: `${SECRET} ${k}`, roles: ['viewer'] });
      expect(w.status, w.text).toBe(201);
      memberIds[k] = (JSON.parse(w.text) as { memberId: string }).memberId;
    }
    expect((await bravo('POST', `${ORG_MEMBERS()}/${enc(memberIds.gone)}/deactivate`, {})).status).toBe(200);
  }
  const lists = [await bravo('GET', ORG_MEMBERS()), await bravo('GET', `${ORG_MEMBERS()}/deactivated`)].map((r) => r.text);
  expect([lists[0]!.includes(memberIds.active), lists[1]!.includes(memberIds.gone)]).toEqual([true, true]);
  return lists.join('\n');
};
const ORG_MEMBER_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/orgs/:orgId/members/deactivated'], method: 'GET', path: () => `${ORG_MEMBERS()}/deactivated`, refuse: NF, ownerOk: true },
  { routes: ['POST /host/openwop-app/orgs/:orgId/members/:memberId/deactivate'], method: 'POST', path: () => `${ORG_MEMBERS()}/${enc(memberIds.active)}/deactivate`, body: () => ({}), refuse: NF, snapshot: memberState },
  { routes: ['POST /host/openwop-app/orgs/:orgId/members/:memberId/reactivate'], method: 'POST', path: () => `${ORG_MEMBERS()}/${enc(memberIds.gone)}/reactivate`, body: () => ({}), refuse: NF, snapshot: memberState },
];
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

// Issue 7539 — the tenant removal and its preview name any tenant, so only the operator's own
// admin token opens it: a signed-in person's credential is refused, whatever its tenant.
const TENANT_PREVIEW_CASES: Case[] = [
  { routes: ['GET /host/openwop-app/admin/tenants/:tenantId/removal-preview'], method: 'GET', path: () => `${H}/admin/tenants/${enc(T_B)}/removal-preview`, refuse: [401, 503],
    refusedBy: (r) => { expect(r.json?.message, r.text).toMatch(/admin token|OPENWOP_ADMIN_TOKEN/i); } },
  { routes: ['GET /host/openwop-app/admin/tenants/:tenantId/removal'], method: 'GET', path: () => `${H}/admin/tenants/${enc(T_B)}/removal`, refuse: [401, 503],
    refusedBy: (r) => { expect(r.json?.message, r.text).toMatch(/admin token|OPENWOP_ADMIN_TOKEN/i); } },
  { routes: ['POST /host/openwop-app/admin/tenants/:tenantId/removal'], method: 'POST', path: () => `${H}/admin/tenants/${enc(T_B)}/removal`,
    body: () => ({ confirm: T_B, requestedBy: 'alpha', force: true }), refuse: [401, 503],
    refusedBy: (r) => { expect(r.json?.message, r.text).toMatch(/admin token|OPENWOP_ADMIN_TOKEN/i); }, snapshot: async () => JSON.stringify(await (await import('../src/host/accessControlService.js')).getWorkspace(T_B)) },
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
  ['tenant removal preview', TENANT_PREVIEW_CASES],
  ['workspace sign-on', WORKSPACE_SSO_CASES],
  ['keep a webhook', KEEP_WEBHOOK_CASES],
  ['ensure a workspace root', ENSURE_ROOT_CASES],
  ['destination-sync runs', DESTINATION_SYNC_RUN_CASES],
  ['relay settings', RELAY_CASES],
  ['org members', ORG_MEMBER_CASES],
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
  ['e-sign invites', SIGN_CASES],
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
  ['experiments (org)', EXPERIMENT_ORG_CASES],
  ['funnels (org)', FUNNEL_ORG_CASES],
  ['crm (org)', CRM_ORG_CASES],
  ['commerce (org)', COMMERCE_ORG_CASES],
  ['campaign-ops (client)', CAMPAIGN_OPS_CLIENT_CASES],
  ['cms (org)', CMS_ORG_CASES],
  ['crm (tenant, leads)', CRM_TENANT_CASES],
  ['orgs (access control)', ORGS_CASES],
  ['email (org)', EMAIL_ORG_CASES],
  ['campaign-orchestration (campaign)', CAMPAIGN_ORCH_CASES],
  ['agents (user agent)', AGENT_CASES],
  ['job-search (org)', JOB_SEARCH_ORG_CASES],
  ['kb (org)', KBO_CASES],
  ['media (org)', MEDIAO_CASES],
  ['campaign-connectors (org)', CCONN_CASES],
  ['dealers (org)', DEALER_CASES],
  ['campaign-studio (org)', CSTUDIO_CASES],
  ['service-desk (org)', SDESK_CASES],
  ['campaign-intel (org)', CINTEL_CASES],
  ['discovery (org)', DISCO_CASES],
  ['forms (org)', FORMSO_CASES],
  ['chat-widget (org)', CWIDGET_CASES],
  ['commissions (org)', COMMIS_CASES],
  ['production (org)', PRODN_CASES],
  ['analytics (org)', ANALYTICSO_CASES],
  ['custom-domains (org)', CDOMAIN_CASES],
  ['bi (org)', BIO_CASES],
  ['webinars (org)', WEBINAR_CASES],
  ['prompts (org)', PROMPTO_CASES],
  ['recommendations (org)', RECO_CASES],
  ['sharing (org)', SHAREO_CASES],
  ['promotions (org)', PROMO_CASES],
  ['creative-video (org)', CVIDEO_CASES],
  ['comments (org)', COMMENTO_CASES],
  ['capability-firewall (org)', CAPFW_CASES],
  ['marketplace (org)', MKTO_CASES],
  ['computer-use (org)', CUSE_CASES],
  ['evals (org)', EVALO_CASES],
  ['canvas-packs (org)', CPACKO_CASES],
  ['operations (org)', OPSO_CASES],
  ['sales-maps (org)', SMAPS_CASES],
  ['social (org)', SOCIALO_CASES],
  ['whatsapp (org)', WAO_CASES],
  ['work-graph (org)', WGRAPH_CASES],
  ['scheduled-chats (org)', SCHEDCO_CASES],
  ['commerce-connect (org)', CCONNO_CASES],
  ['model-router (org)', MROUTER_CASES],
  ['publishing (org)', PUBO_CASES],
  ['usage (org)', USAGEO_CASES],
  ['docs (org)', DOCSO_CASES],
  ['campaign-brief (brief)', CBRIEF_CASES],
  ['team-ledger (project)', TLEDGER_CASES],
  ['goals (goal)', GOALR_CASES],
  ['entities (type)', ETYPE_CASES],
  ['brand (brand)', BRANDR_CASES],
  ['destination-sync (sync)', DSYNCR_CASES],
  ['podcasts (show)', SHOWR_CASES],
  ['advisory-board (board)', ADVB_CASES],
  ['kanban (board)', KBOARD_CASES],
  ['kanban (card)', KCARD_CASES],
  ['users (user)', USRR_CASES],
  ['intent-ledger (conversation)', ILEDG_CASES],
  ['workforces (shared template)', WFORCE_CASES],
  ['collab grants (grantee only)', CGRANT_CASES],
  ['profiles/me (caller-own)', ME_CASES],
  ['notifications (notification)', NOTIF_CASES],
  ['workspaces (operator access, superadmin-only)', OPACC_CASES],
  ['trigger subscriptions (subscription)', TSUB_CASES],
  ['superadmin-only host-global (toggles, packs)', SUPER_CASES],
  ['messaging relay (connector, identity, rule, session)', MSG_CASES],
  ['messaging relay devices (lane, senders)', RLY_CASES],
  ['agent evals (suite, capture, progress)', EV_CASES],
  ['voice sessions', VOI_CASES],
  ['scheduler jobs', SJ_CASES],
  ['protocol webhooks', WH_CASES],
  ['memory entries', MEM_CASES],
  ['developer keys', DK_CASES],
  ['CSM accounts', CSMA_CASES],
  ['assistant (commitment, meeting, pending action, loop)', AS_CASES],
  ['host-event bindings', HEB_CASES],
  ['protocol proposals', PROPV_CASES],
  ['protocol prompt templates', PRT_CASES],
  ['agents (protocol read, deployments, promotion policy)', UAG_CASES],
  ['operations compensation', CMP_CASES],
  ['manual-test runs', MTR_CASES],
  ['team-directory profiles', PRF_CASES],
  ['Claude Code terminals', TRM_CASES],
  ['campaign-intel spend caps', CAP_CASES],
  ['builder-pair suggestions', PAIRS_CASES],
  ['Commerce Connect seller listings', CCL_CASES],
  ['RFC 0059 workspace files', WSF_CASES],
  ['UI state and approval delegations', UREC_CASES],
  ['workflow collaboration rooms', WFC_CASES],
  ['entity relationships', EREL_CASES],
  ['orders and invoices (global id, owner check)', GOWN_CASES],
  ['workspace switch', WSW_CASES],
  ['campaign playbooks (by playbook id)', PB_CASES],
  ['knowledge-sync sources', KSY_CASES],
  ['podcasts (episodes and profiles)', POD_CASES],
  ['chat schedules (mine)', SCH_CASES],
  ['Claude Code devices', DEV_CASES],
  ['CDP event validation', CDPV_CASES],
  ['deploy environments', ENVP_CASES],
  ['compat model endpoints', COMPAT_CASES],
  ['Web Push subscriptions', PUSHS_CASES],
  ['durable A2A tasks', A2AT_CASES],
  ['canvas collaboration rooms', CVC_CASES],
  ['org-chart departments', ORGC_CASES],
  ['ranked work selection', WSEL_CASES],
  ['protocol content pages', CPG_CASES],
  ['run connection authorization', CCON_CASES],
  ['per-feature data export', FEXP_CASES],
  ['workspace settings (relay channel, pack switch)', WSET_CASES],
  ['campaign-brief personas', CBPER_CASES],
  ['reviews (interrupt)', REVW_CASES],
  ['proposals (proposal)', PROPR_CASES],
  ['artifacts (document)', ARTF_CASES],
  ['roster (entry)', ROSTR_CASES],
  ['channels (channel)', CHAN_CASES],
  ['scheduled-chats (channel)', SCHAN_CASES],
  ['connections (connection)', CONNR_CASES],
  ['entities (taxonomy)', ETAX_CASES],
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
const MAX_UNCOVERED = 129;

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

  it('a package declares only routes it registers itself (issue 6760)', async () => {
    expect(unownedDeclarations(await collectFeatureRatchetDeclarations(), 'crossTenantUncoveredRoutes', ownsRoute)).toEqual([]);
  });

  it('the allowlist names only routes that exist, once each, sorted', () => {
    expect(allow.filter((k) => !registered.includes(k)), 'stale entries: the route is gone').toEqual([]);
    expect(new Set(allow).size).toBe(allow.length);
    expect(allow).toEqual([...allow].sort());
  });
});
