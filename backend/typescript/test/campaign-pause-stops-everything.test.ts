/**
 * Pausing a campaign stops it (ADR 0942 D3 layer 5, ADR 0952 D1).
 *
 * Real app, real status route, real ads / SMS / email adapters against a local
 * fixture platform. The dispatch rows are what a live publish writes; the runs
 * carry the tag the one tag writer composes. The autonomy toggle stays OFF (its
 * default), because pausing must not depend on it.
 *
 * Sabotage that should turn each case red:
 *  - call `updateCampaignStatus` from the PATCH route again → "pauses running ads…";
 *  - treat `failed` / `unsupported` as confirmed in `unconfirmedReason` → "names the ads…";
 *  - drop the `runCampaignStopReason` arm in `enforceCampaignAction` → "with autonomy off…";
 *  - drop the hold in `sendCampaignSerialized` → "holds the broadcast…"; drop the
 *    per-recipient check → "stops mid-batch…";
 *  - drop `campaignSendStop` from the email adapter → "a campaign run's email waits…";
 *  - drop `unlessFrom` in `markLaunched` → "a launch run never un-pauses…";
 *  - call `deleteCampaign` from the DELETE route again → "refuses to delete…";
 *  - let the account-deletion hook throw → "erasing the tenant…";
 *  - drop `undoLateLaunch` / `stopBefore` in the adapter → "a launch that lands after…" / "a pause after the gate…";
 *  - make `campaignStopReason` answer null for a missing campaign → every "deleted" case;
 *  - resolve a brief-only email through `campaignForBrief` again → "an email that names only the brief…";
 *  - drop `replacedDeleted` in `campaignOfBriefRecord` → "through one restart and two…"; drop its `ignitedAt`
 *    half → "a brief's first campaign owns…" (legacy); compare with `>=` → "the same millisecond…";
 *  - drop `deleted` from its answer → "never released when a marker cannot be read…";
 *  - drop the `stopWithoutPolicy` verdict in `enforceCampaignAction` → "with autonomy off…";
 *  - drop `unanswered` in `undoLateLaunch` → "an activation the platform never answered clearly…";
 *  - drop `mayBeRunning` from a failed launch → "on a running campaign the same answer…";
 *  - reuse the old draft in `createDraftCampaign` → "publishing the same sequence again…";
 *  - drop `stoppedFrom` in `updateCampaignStatus` → "marking a paused campaign complete…";
 *  - drop the `at` guard in `setCampaignStatus` → "an older pause pass…";
 *  - drop `notifyNotSent` → "approving while the campaign is…".
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createMember, ensureWorkspaceRootOrg } from '../src/host/accessControlService.js';
import { __putDispatchRecordForTests, makeAdsAdapter, type AdPlatform } from '../src/host/adsAdapter.js';
import { makeSmsAdapter } from '../src/host/smsAdapter.js';
import { makeEmailAdapter } from '../src/host/emailAdapter.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { __resetRecipientEgressGuardsForTests, registerRecipientEgressGuard } from '../src/host/recipientEgressGuard.js';
import { __resetCircuitBreakers, __resetConnectionsStore, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { registerProvider } from '../src/features/connections/providerRegistry.js';
import { runAccountDeletionHooks, runAnonTeardownHooks } from '../src/host/accountDeletion.js';
import { getApproval, resolveApproval } from '../src/host/approvalService.js';
import { listChain } from '../src/host/auditChainService.js';
import { createBrief, getBrief } from '../src/features/campaign-brief/briefService.js';
import { __putCampaignRow, briefCampaignId, buildCampaignFromBrief, ensureDraftCampaign, getCampaign, updateCampaignStatus } from '../src/features/campaign-orchestration/campaignService.js';
import { setCampaignStatus } from '../src/features/campaign-orchestration/campaignPause.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { buildCampaignAutopilotSurface } from '../src/features/campaign-autopilot/surface.js';
import { launchPlan } from '../src/features/campaign-autopilot/golive.js';
import { LAUNCH_CHAIN_ID } from '../src/features/campaign-autopilot/ids.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { createCampaign, createTemplate, deleteCampaign as deleteEmail, getCampaign as getEmail, listSends, sendCampaign, setEmailSender, type EmailMessage, type EmailProvider } from '../src/features/email/emailService.js';
import { buildEmailSurface } from '../src/features/email/surface.js';
import { submitForReview } from '../src/features/email/sendApproval.js';
// @ts-expect-error TS7016 — untyped ESM pack; vitest resolves it at runtime.
import { nodes as integrationNodes } from '../../../packs/core.openwop.integration/index.mjs';

const T = 'org:pause-stops';
const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
let app: http.Server;
let platform: http.Server;
let BASE = '';
let cookie = '';
let storage: Storage;
let userId = '';
let orgId = '';
let n = 0;
/** platform campaign id → Meta status; a listed id in `broken` answers 500 to a write. */
const state: Record<string, string> = {};
const broken = new Set<string>();
/** How a listed id answers the write that turns it on. Undecided: the connection drops, a
 *  gateway answers a JSON 502, or the answer cannot be read. `refuse` is a clear no. */
const unanswered = new Map<string, 'drop' | 'gateway' | 'unreadable' | 'refuse'>();
/** Runs once, while the platform is answering: a read of the ad, or the write that turns it on. */
/** A listed id has its writes refused outright (a 403 with a reason). */
const refused = new Set<string>();
let duringRead: (() => Promise<void>) | null = null;
let duringActivation: (() => Promise<void>) | null = null;
let writes: string[] = [];
let mails = 0;
/** Every address the mail provider accepted, and what to do once it accepts one. */
let mailed: string[] = [];
let onMail: (() => Promise<void>) | null = null;

interface Res<B> { status: number; body: B }
async function call<B = Record<string, unknown>>(method: string, p: string, body?: unknown): Promise<Res<B>> {
  const res = await fetch(`${BASE}${p}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
  const parsed: unknown = await res.json().catch(() => undefined);
  return { status: res.status, body: parsed as B };
}
const remove = (id: string, query = '') => call('DELETE', `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(id)}${query}`);
const setStatus = (id: string, status: string) => call<{ campaign: MarketingCampaign }>('PATCH', `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(id)}`, { status });

async function campaign(status: 'draft' | 'active' = 'active'): Promise<MarketingCampaign> {
  const brief = await createBrief(T, orgId, userId, {
    name: `Pause ${n++}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
  const c = (await ensureDraftCampaign(T, brief, userId)).campaign;
  return status === 'draft' ? c : (await updateCampaignStatus(T, c.id, status, userId))!;
}
/** The ledger row a live publish of `platformCampaignId` writes. */
async function ad(c: MarketingCampaign, platformCampaignId: string, over: { adAccountId?: string | null; platform?: AdPlatform; platformAdId?: string } = {}): Promise<void> {
  await __putDispatchRecordForTests({
    tenantId: T, orgId, campaignId: c.id, ...(c.briefId ? { briefId: c.briefId } : {}), platform: over.platform ?? 'meta', platformCampaignId,
    platformAdSetId: `s-${platformCampaignId}`, platformAdId: over.platformAdId ?? `a-${platformCampaignId}`, campaignName: `Ad ${platformCampaignId}`,
    ...(over.adAccountId === null ? {} : { adAccountId: over.adAccountId ?? 'act_1' }), createdAt: new Date().toISOString(),
  });
}
/** Into a later millisecond: a brief-only record is placed by when it was made. */
const later = () => new Promise<void>((r) => setTimeout(r, 5));
async function run(c: MarketingCampaign | null, workflowId = 'wf.pause'): Promise<RunRecord> {
  const now = new Date().toISOString();
  const r: RunRecord = {
    runId: `r-pause-${n++}`, workflowId, tenantId: T, status: 'pending', inputs: {},
    metadata: { ...(c ? { campaignOrchestration: stampCampaignRun(c, { role: 'stage' }) } : {}), actingUserId: userId },
    configurable: {}, createdAt: now, updatedAt: now,
  };
  await insertRunWithStartContext(storage, r, { admission: { plan: 'exempt:test-fixture' } });
  return (await storage.getRun(r.runId)) ?? r;
}

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_WEBHOOK_ALLOW_PRIVATE = 'true';
  process.env.OPENWOP_ADS_VERIFIED_STATUS_WRITERS = 'meta';
  process.env.OPENWOP_EMAIL_LINK_BASE_URL = 'https://app.example';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_DEMO_MODE;
  const a = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = a.locals.storage as Storage;
  await new Promise<void>((r) => { app = a.listen(0, '127.0.0.1', () => r()); });
  BASE = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  for (const id of ['users', 'crm', 'email', 'campaign-orchestration', 'campaign-brief', 'campaign-channels', 'campaign-autopilot']) {
    const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
  platform = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (req.url?.startsWith('/sg')) {
        mails += 1;
        const { personalizations } = JSON.parse(raw) as { personalizations: Array<{ to: Array<{ email: string }> }> };
        mailed.push(...personalizations.flatMap((p) => p.to.map((x) => x.email)));
        void (onMail?.() ?? Promise.resolve()).then(() => { res.writeHead(202, { 'x-message-id': `sg-${mails}` }); res.end(); });
        return;
      }
      const id = /^\/meta\/(\d+)/.exec(req.url ?? '')?.[1] ?? '';
      const json = (status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      if (req.method === 'POST') {
        writes.push(id);
        if (refused.has(id)) { json(403, { error: { message: 'no permission' } }); return; }
        if (broken.has(id)) { json(500, { error: { message: 'down' } }); return; }
        const status = String((JSON.parse(raw) as { status?: unknown }).status);
        const during = status === 'ACTIVE' ? duringActivation : null;
        if (during) duringActivation = null;
        void (during?.() ?? Promise.resolve()).then(() => {
          const lost = status === 'ACTIVE' ? unanswered.get(id) : undefined;
          if (lost === 'refuse') { json(403, { error: { message: 'no permission' } }); return; }
          if (lost === 'drop') { res.destroy(); return; }
          if (lost === 'gateway') { json(502, { error: { message: 'upstream unavailable' } }); return; }
          if (lost === 'unreadable') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html>'); return; }
          state[id] = status; json(200, { success: true });
        });
        return;
      }
      const during = duringRead; duringRead = null;
      const answer = { id, status: state[id] ?? 'ACTIVE', account_id: '1' };
      void (during?.() ?? Promise.resolve()).then(() => json(200, answer));
    });
  });
  await new Promise<void>((r) => platform.listen(0, '127.0.0.1', () => r()));
  const base = `http://127.0.0.1:${(platform.address() as AddressInfo).port}`;
  process.env.OPENWOP_META_API_BASE = `${base}/meta`;
  process.env.OPENWOP_SENDGRID_API_BASE = `${base}/sg`;
  await __resetConnectionsStore();
  registerProvider({ id: 'meta-ads', label: 'meta-ads', kind: 'oauth2', authFlow: 'manual', reach: 'openapi', scopes: { read: [] }, refreshable: true, defaultScopes: [], consumerNodes: [], apiHosts: ['127.0.0.1'] });

  userId = (await call<{ user: { userId: string } }>('POST', '/host/openwop-app/test/login', { email: 'pause-owner@acme.test', tenantId: T })).body.user.userId;
  orgId = (await call<{ orgId: string }>('POST', '/host/openwop-app/orgs', { name: 'Client' })).body.orgId;
  await ensureWorkspaceRootOrg({ orgId: T, tenantId: T, name: 'Agency', createdBy: userId });
  await createMember({ tenantId: T, orgId: T, subject: userId, displayName: 'Owner', roles: ['owner'] }).catch(() => undefined);
  await createSecretConnection({ tenantId: T, provider: 'meta-ads', kind: 'bearer', secret: 'TOK', scope: 'user', userId });
  await createSecretConnection({ tenantId: T, provider: 'sendgrid', kind: 'api_key', secret: 'SG.k', scope: 'user', userId });
  await setEmailSender(T, orgId, { senderAddress: 'news@acme.test', postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, userId); // ADR 1249 — marketing email needs one
}, 120_000);
afterAll(async () => {
  for (const k of ['OPENWOP_META_API_BASE', 'OPENWOP_SENDGRID_API_BASE', 'OPENWOP_ADS_VERIFIED_STATUS_WRITERS', 'OPENWOP_EMAIL_LINK_BASE_URL']) delete process.env[k];
  await new Promise<void>((r) => platform.close(() => r()));
  await new Promise<void>((r) => app.close(() => r()));
});
beforeEach(() => { __resetCircuitBreakers(); writes = []; broken.clear(); unanswered.clear(); refused.clear(); duringRead = null; duringActivation = null; });

describe('the status route pauses the campaign\'s ads', () => {
  it.each(['paused', 'archived'] as const)('%s pauses running ads, once per platform campaign, and repeats without a write', async (status) => {
    const c = await campaign();
    const [x, y] = status === 'paused' ? ['1001', '1002'] : ['1011', '1012'];
    await ad(c, x); await ad(c, x, { platformAdId: 'second-creative' }); await ad(c, y);
    state[x] = 'ACTIVE'; state[y] = 'PAUSED';
    const r = await setStatus(c.id, status);
    expect(r.status).toBe(200);
    expect(r.body.campaign).toMatchObject({ status, adPause: { unconfirmed: [] } });
    expect(state[x]).toBe('PAUSED');
    expect(writes).toEqual([x]);
    expect((await setStatus(c.id, status)).body.campaign.adPause?.unconfirmed).toEqual([]);
    expect(writes).toEqual([x]);
  });

  it('never touches another campaign\'s ads', async () => {
    const c = await campaign(); const other = await campaign();
    await ad(c, '1101'); await ad(other, '1102');
    await setStatus(c.id, 'paused');
    expect(writes).toEqual(['1101']);
  });

  it('names the ads it could not confirm, keeps the campaign paused, and a retry clears them', async () => {
    const c = await campaign();
    await ad(c, '1201'); await ad(c, '1202'); await ad(c, '1203', { adAccountId: null }); await ad(c, '1204', { platform: 'google', adAccountId: '123' });
    broken.add('1202');
    const r = await setStatus(c.id, 'paused');
    expect(r.status).toBe(200);
    expect(r.body.campaign.status).toBe('paused');
    const left = new Map(r.body.campaign.adPause!.unconfirmed.map((u) => [u.platformCampaignId, u.reason]));
    expect([...left.keys()].sort()).toEqual(['1202', '1203', '1204']);
    expect(left.get('1202')).toBe('failed');
    expect(left.get('1203')).toBe('no_ad_account');
    expect(left.get('1204')).toBe('not_supported');
    // It survives a reload, then a retry confirms the one the platform now accepts.
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed).toHaveLength(3);
    broken.clear();
    const again = await setStatus(c.id, 'paused');
    expect(again.body.campaign.adPause!.unconfirmed.map((u) => u.platformCampaignId).sort()).toEqual(['1203', '1204']);
    expect(state['1202']).toBe('PAUSED');
  });

  it('an ad platform that never answers leaves the campaign paused and the ad listed', async () => {
    const c = await campaign();
    await ad(c, '1301');
    const out = await setCampaignStatus(
      { storage, budgetMs: 30, adapter: { setDeliveryStatus: () => new Promise(() => undefined) } },
      { tenantId: T, campaignId: c.id, status: 'paused', actor: userId },
    );
    expect(out).toMatchObject({ status: 'paused', adPause: { unconfirmed: [{ platformCampaignId: '1301', reason: 'timed_out' }] } });
  });

  it('resuming turns no ad back on', async () => {
    const c = await campaign();
    await ad(c, '1401');
    await setStatus(c.id, 'paused');
    writes = [];
    const r = await setStatus(c.id, 'active');
    expect(r.body.campaign.status).toBe('active');
    expect(r.body.campaign.adPause).toBeUndefined();
    expect(writes).toEqual([]);
    expect(state['1401']).toBe('PAUSED');
  });

  it.each(['completed', 'draft'] as const)('marking a paused campaign %s keeps it stopped, with its list; only active resumes it', async (status) => {
    const c = await campaign();
    const [x, y] = status === 'completed' ? ['1601', '1602'] : ['1611', '1612'];
    await ad(c, x); await ad(c, y);
    broken.add(x);
    await setStatus(c.id, 'paused');
    const moved = await setStatus(c.id, status);
    expect(moved.body.campaign).toMatchObject({ status, stoppedFrom: 'paused', adPause: { unconfirmed: [{ platformCampaignId: x, reason: 'failed' }] } });
    const r = await run(c);
    const sms = async () => (await makeSmsAdapter({ storage, tenantId: T, runId: r.runId, actingUserId: userId, orgId: T }).sendSms({ to: '+15550000001', from: '+15550000002', text: 'hi' })).error;
    expect(await sms()).toBe('campaign_paused');
    // The launch plan says why, and a launch run does not resume it either.
    expect((await launchPlan(T, (await getCampaign(T, c.id))!, async () => true)).blockers).toContainEqual({ reason: 'campaign-closed', status: 'paused' });
    const launchRun = await run(c, LAUNCH_CHAIN_ID);
    await expect(buildCampaignAutopilotSurface({ tenantId: T, runId: launchRun.runId, actingUserId: userId }).markLaunched({})).rejects.toMatchObject({ httpStatus: 409 });
    expect((await getCampaign(T, c.id))?.status).toBe(status);
    // The page's button sets the same status again: that is the retry.
    broken.clear();
    expect((await setStatus(c.id, status)).body.campaign.adPause?.unconfirmed).toEqual([]);
    expect(state[x]).toBe('PAUSED');
    const resumed = (await setStatus(c.id, 'active')).body.campaign;
    expect(resumed.stoppedFrom).toBeUndefined();
    expect(resumed.adPause).toBeUndefined();
    expect(await sms()).toBe('sms_not_connected');
  });

  it('completing a running campaign is the plain write it always was', async () => {
    const c = await campaign();
    await ad(c, '1621'); state['1621'] = 'ACTIVE';
    const done = (await setStatus(c.id, 'completed')).body.campaign;
    expect(done.status).toBe('completed');
    expect(done.stoppedFrom).toBeUndefined();
    expect(done.adPause).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('an older pause pass that finishes late does not overwrite a newer one', async () => {
    const c = await campaign();
    await ad(c, '1631'); state['1631'] = 'ACTIVE';
    let called = (): void => undefined;
    let answer = (): void => undefined;
    const asked = new Promise<void>((r) => { called = r; });
    const gate = new Promise<void>((r) => { answer = r; });
    const older = setCampaignStatus(
      { storage, adapter: { setDeliveryStatus: async () => { called(); await gate; return { outcome: 'failed', error: 'http_500' }; } } },
      { tenantId: T, campaignId: c.id, status: 'paused', actor: userId },
    );
    await asked;
    await new Promise((r) => setTimeout(r, 5)); // a later millisecond: each pass is named by when it started
    expect((await setStatus(c.id, 'paused')).body.campaign.adPause?.unconfirmed).toEqual([]);
    answer();
    expect((await older)?.adPause?.unconfirmed).toEqual([]);
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed).toEqual([]);
  });

  it('no other code writes a campaign status without the helper', () => {
    const callers = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && /\bupdateCampaignStatus\(/.test(fs.readFileSync(path.join(SRC, f), 'utf8')))
      .map((f) => f.split(path.sep).join('/')).sort();
    // surface.ts only ever writes `active` (the launch run), and never from `paused`.
    expect(callers).toEqual(['features/campaign-autopilot/surface.ts', 'features/campaign-orchestration/campaignPause.ts', 'features/campaign-orchestration/campaignService.ts']);
  });
});

describe('deleting a campaign', () => {
  const del = (id: string, keep = '') => call<{ deleted?: boolean; details?: { reason?: string; ads?: Array<{ platformCampaignId: string; reason: string }> } }>('DELETE', `/host/openwop-app/campaign-orchestration/campaigns/${encodeURIComponent(id)}${keep ? `?keepRunning=${encodeURIComponent(keep)}` : ''}`);

  it('pauses its running ads, then deletes it', async () => {
    const c = await campaign();
    await ad(c, '2001'); state['2001'] = 'ACTIVE';
    const r = await del(c.id);
    expect(r).toMatchObject({ status: 200, body: { deleted: true, adsMayBeRunning: [] } });
    expect(state['2001']).toBe('PAUSED');
    expect(await getCampaign(T, c.id)).toBeNull();
  });

  it('refuses to delete while an ad is unconfirmed, and needs each such ad accepted', async () => {
    const c = await campaign();
    await ad(c, '2101'); await ad(c, '2102'); await ad(c, '2103', { platform: 'google', adAccountId: '123' });
    broken.add('2102');
    const first = await del(c.id);
    expect(first.status).toBe(409);
    expect(first.body.details?.reason).toBe('campaign_ads_running');
    expect(first.body.details?.ads?.map((a) => a.platformCampaignId).sort()).toEqual(['2102', '2103']);
    // Kept, stopped, and still naming the ads.
    expect(await getCampaign(T, c.id)).toMatchObject({ status: 'paused' });
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed).toHaveLength(2);
    expect((await del(c.id, 'meta:2102')).status).toBe(409); // one of the two is not accepted
    expect(await getCampaign(T, c.id)).not.toBeNull();
    expect((await del(c.id, 'meta:2102,google:2103')).body.deleted).toBe(true);
    expect(await getCampaign(T, c.id)).toBeNull();
    const kept = (await storage.listAudit({ actionPrefix: 'campaign.campaign.deleted-with-ads-running' })).find((a) => a.resource === c.id);
    expect(kept?.payload).toMatchObject({ acknowledged: true, ads: expect.arrayContaining([{ ad: 'meta:2102', reason: 'failed' }]) });
  });

  it('a campaign with no ads is deleted as before', async () => {
    expect((await del((await campaign()).id)).body.deleted).toBe(true);
    expect(writes).toEqual([]);
  });

  it('only the helper deletes a campaign', () => {
    const importers = (fs.readdirSync(SRC, { recursive: true }) as string[])
      .filter((f) => f.endsWith('.ts') && /import \{[^}]*\bdeleteCampaign\b[^}]*\} from '[^']*(campaign-orchestration\/|\.\/)campaignService\.js'/.test(fs.readFileSync(path.join(SRC, f), 'utf8')))
      .map((f) => f.split(path.sep).join('/'));
    expect(importers).toEqual(['features/campaign-orchestration/campaignPause.ts']);
  });
});

describe('a launch already under way when the campaign is paused', () => {
  /** An approved launch of `id`, from a run outside the campaign: the ledger row is what links it. */
  async function approvedLaunch(id: string) {
    const r = await run(null);
    state[id] = 'PAUSED';
    const launch = () => makeAdsAdapter({ storage, tenantId: T, runId: r.runId, actingUserId: userId, orgId }).setDeliveryStatus({ platform: 'meta', adAccountId: 'act_1', campaignId: id, status: 'active', reason: { kind: 'launch' } });
    const ask = await launch();
    if (ask.outcome !== 'requires_approval') throw new Error(`expected an approval, got ${JSON.stringify(ask)}`);
    await resolveApproval(ask.approvalId, { status: 'approved' });
    return launch;
  }

  it('a launch that lands after the pause is paused again and reported', async () => {
    const c = await campaign();
    await ad(c, '3001');
    const launch = await approvedLaunch('3001');
    // The pause pass reads the ad while it is still off; the platform turns it on after.
    duringActivation = async () => { expect((await setStatus(c.id, 'paused')).body.campaign.adPause?.unconfirmed).toEqual([]); };
    expect(await launch()).toEqual({ outcome: 'refused', error: 'campaign_paused' });
    expect(state['3001']).toBe('PAUSED');
    expect(writes).toEqual(['3001', '3001']);
  });

  it('when that second pause fails, the ad is named on the campaign', async () => {
    const c = await campaign();
    await ad(c, '3101');
    const launch = await approvedLaunch('3101');
    duringActivation = async () => { await setStatus(c.id, 'paused'); broken.add('3101'); };
    expect(await launch()).toEqual({ outcome: 'refused', error: 'ad_may_be_running', stopReason: 'campaign_paused' });
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed).toMatchObject([{ platformCampaignId: '3101', reason: 'activated_late' }]);
    broken.clear();
    expect((await setStatus(c.id, 'paused')).body.campaign.adPause?.unconfirmed).toEqual([]);
    expect(state['3101']).toBe('PAUSED');
  });

  it('a campaign deleted during the activation does not leave its ad running', async () => {
    const c = await campaign();
    await ad(c, '3201');
    const launch = await approvedLaunch('3201');
    duringActivation = async () => { await remove(c.id); };
    expect(await launch()).toEqual({ outcome: 'refused', error: 'campaign_deleted' });
    expect(state['3201']).toBe('PAUSED');
  });

  it('when a deleted campaign\'s ad cannot be paused again, the audit trail names it', async () => {
    const c = await campaign();
    await ad(c, '3211');
    const launch = await approvedLaunch('3211');
    duringActivation = async () => { expect((await remove(c.id)).status).toBe(200); broken.add('3211'); };
    expect(await launch()).toEqual({ outcome: 'refused', error: 'ad_may_be_running', stopReason: 'campaign_deleted' });
    await expect.poll(async () => (await storage.listAudit({ actionPrefix: 'campaign.ads.launch-not-undone' })).find((a) => a.resource === '3211')?.payload)
      .toMatchObject({ campaignId: c.id, platformCampaignId: '3211', adAccountId: 'act_1', stopReason: 'campaign_deleted' });
  });

  it('a campaign deleted before the write gets no ad turned on: during the launch\'s read, or before it began', async () => {
    const c = await campaign();
    await ad(c, '3221'); await ad(c, '3222');
    const first = await approvedLaunch('3221');
    const second = await approvedLaunch('3222');
    duringRead = async () => { expect((await remove(c.id)).status).toBe(200); };
    expect(await first()).toEqual({ outcome: 'refused', error: 'campaign_deleted' });
    // The next ad of the same launch: the campaign was already gone when this call started.
    expect(await second()).toEqual({ outcome: 'refused', error: 'campaign_deleted' });
    expect(writes).toEqual([]);
    expect([state['3221'], state['3222']]).toEqual(['PAUSED', 'PAUSED']);
  });

  it.each([['drop', '3231'], ['gateway', '3232'], ['unreadable', '3233']] as const)('an activation the platform never answered clearly (%s) stays on the list, though the ad reads paused', async (how, id) => {
    const c = await campaign();
    await ad(c, id);
    const launch = await approvedLaunch(id);
    unanswered.set(id, how);
    duringActivation = async () => { await setStatus(c.id, 'paused'); };
    expect(await launch()).toEqual({ outcome: 'refused', error: 'ad_may_be_running', stopReason: 'campaign_paused' });
    expect(state[id]).toBe('PAUSED');
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed).toMatchObject([{ platformCampaignId: id, reason: 'activated_late' }]);
    state[id] = 'ACTIVE'; // the platform applies it after all
    expect((await setStatus(c.id, 'paused')).body.campaign.adPause?.unconfirmed).toEqual([]);
    expect(state[id]).toBe('PAUSED');
  });

  it('on a running campaign the same answer says the ad may be running; a plain refusal does not, and can be tried again', async () => {
    const c = await campaign();
    await ad(c, '3241'); await ad(c, '3242');
    const lost = await approvedLaunch('3241');
    const second = await approvedLaunch('3242');
    unanswered.set('3241', 'gateway');
    expect(await lost()).toEqual({ outcome: 'failed', error: 'upstream unavailable', mayBeRunning: true });
    refused.add('3242');
    expect(await second()).toEqual({ outcome: 'failed', error: 'no permission' });
    refused.clear();
    expect(await second()).toMatchObject({ outcome: 'updated', status: 'active' });
    expect(await lost()).toEqual({ outcome: 'refused', error: 'launch_outcome_unknown' });
  });

  it('an ad the platform refused while its campaign was being paused is a refusal, not one that may be running', async () => {
    const c = await campaign();
    await ad(c, '3251');
    const launch = await approvedLaunch('3251');
    duringActivation = async () => { await setStatus(c.id, 'paused'); };
    unanswered.set('3251', 'refuse');
    expect(await launch()).toEqual({ outcome: 'failed', error: 'no permission' });
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed).toEqual([]);
  });

  it('a pause after the gate but before the write turns nothing on and keeps the approval', async () => {
    const c = await campaign();
    await ad(c, '3301');
    const launch = await approvedLaunch('3301');
    duringRead = async () => { await setStatus(c.id, 'paused'); };
    expect(await launch()).toEqual({ outcome: 'refused', error: 'campaign_paused' });
    expect(writes).toEqual([]);
    await setStatus(c.id, 'active');
    expect(await launch()).toMatchObject({ outcome: 'updated', status: 'active' });
  });
});

describe('new work for a paused campaign', () => {
  it('with autonomy off, a paused campaign\'s run still cannot text or turn an ad on', async () => {
    const c = await campaign();
    const r = await run(c);
    const sms = () => makeSmsAdapter({ storage, tenantId: T, runId: r.runId, actingUserId: userId, orgId: T }).sendSms({ to: '+15550000001', from: '+15550000002', text: `hi ${n}` });
    expect((await sms()).error).toBe('sms_not_connected'); // past the gate while active
    await setStatus(c.id, 'paused');
    expect((await sms()).error).toBe('campaign_paused'); // the pause, not a policy nobody turned on
    await ad(c, '1501'); state['1501'] = 'PAUSED';
    const on = await makeAdsAdapter({ storage, tenantId: T, runId: r.runId, actingUserId: userId, orgId }).setDeliveryStatus({ platform: 'meta', adAccountId: 'act_1', campaignId: '1501', status: 'active', reason: { kind: 'launch' } });
    expect(on).toMatchObject({ outcome: 'refused', error: 'campaign_paused' });
    expect(writes).toEqual([]);
    expect((await remove(c.id)).status).toBe(200);
    expect((await sms()).error).toBe('campaign_deleted');
    // The audit row says what stopped it too, and for which campaign.
    const decided = (await listChain(T)).filter((e) => e.kind === 'campaign.autonomy.decision').map((e) => e.payload).filter((p) => p.runId === r.runId);
    const stopped = { orgId: c.orgId, campaignId: c.id, actionClass: 'sms.send', outcome: 'blocked', layer: 'live', ruleId: 'live:campaign-status' };
    expect(decided).toMatchObject([{ ...stopped, reasons: ['live:campaign_paused'] }, { ...stopped, reasons: ['live:campaign_deleted'] }]);
  });

  it('a run tagged with a campaign that has no row at all is stopped, never released', async () => {
    const c = await campaign();
    const r = await run({ ...c, id: 'cmp_removed_by_hand' });
    const out = await makeSmsAdapter({ storage, tenantId: T, runId: r.runId, actingUserId: userId, orgId: T }).sendSms({ to: '+15550000001', from: '+15550000002', text: 'hi' });
    expect(out).toMatchObject({ sent: false, error: 'campaign_deleted' });
  });

  it('a launch run never un-pauses a campaign, and the launch plan refuses one', async () => {
    const c = await campaign('draft');
    const r = await run(c, LAUNCH_CHAIN_ID);
    await setStatus(c.id, 'paused');
    await expect(buildCampaignAutopilotSurface({ tenantId: T, runId: r.runId, actingUserId: userId }).markLaunched({}))
      .rejects.toMatchObject({ httpStatus: 409, details: { reason: 'campaign_paused' } });
    const now = (await getCampaign(T, c.id))!;
    expect(now.status).toBe('paused');
    expect((await launchPlan(T, now, async () => true)).blockers).toContainEqual({ reason: 'campaign-closed', status: 'paused' });
  });
});

describe('campaign email', () => {
  async function broadcast(c: MarketingCampaign | null, link: 'id' | 'brief' = 'id') {
    const tpl = await createTemplate({ tenantId: T, orgId, name: 'T', subject: 'S', body: 'Hi', createdBy: userId });
    const e = await createCampaign({
      tenantId: T, orgId, templateId: tpl.templateId, createdBy: userId, stage: 'lead',
      ...(c ? (link === 'id' ? { marketingCampaignId: c.id } : { sourceBriefId: c.briefId }) : {}),
    });
    return e.campaignId;
  }
  const capture = (onSend?: () => Promise<void>): { provider: EmailProvider; to: string[] } => {
    const to: string[] = [];
    return { to, provider: { id: 'capture', async send(m: EmailMessage) { to.push(m.to); await onSend?.(); } } };
  };
  beforeAll(async () => {
    for (const who of ['ann', 'bob']) await createContact({ tenantId: T, name: who, email: `${who}@pause.test`, stage: 'lead' });
  });

  it.each(['id', 'brief'] as const)('holds the broadcast while paused (linked by %s), then sends to everyone once', async (link) => {
    const c = await campaign();
    const id = await broadcast(c, link);
    await setStatus(c.id, 'paused');
    const { provider, to } = capture();
    await expect(sendCampaign(T, orgId, id, { provider })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'campaign_paused' } });
    expect(to).toEqual([]);
    expect(await listSends(T, id)).toEqual([]);
    expect((await getEmail(T, orgId, id))?.status).toBe('draft');
    await setStatus(c.id, 'active');
    expect((await sendCampaign(T, orgId, id, { provider }))?.status).toBe('sent');
    expect([...to].sort()).toEqual(['ann@pause.test', 'bob@pause.test']);
  });

  it('stops mid-batch, and continuing after the resume sends only the rest', async () => {
    const c = await campaign();
    const id = await broadcast(c);
    let first = true;
    const { provider, to } = capture(async () => { if (first) { first = false; await setStatus(c.id, 'paused'); } });
    const held = await sendCampaign(T, orgId, id, { provider });
    expect(to).toHaveLength(1);
    expect(held).toMatchObject({ status: 'sending', stats: { sent: 1, failed: 0, skipped: 0 } });
    await expect(sendCampaign(T, orgId, id, { provider })).rejects.toMatchObject({ details: { reason: 'campaign_paused' } });
    await setStatus(c.id, 'active');
    expect((await sendCampaign(T, orgId, id, { provider }))?.status).toBe('sent');
    expect([...to].sort()).toEqual(['ann@pause.test', 'bob@pause.test']);
  });

  it('an email with no campaign sends as before, and so does one from a brief that never had one', async () => {
    const { provider, to } = capture();
    expect((await sendCampaign(T, orgId, await broadcast(null), { provider }))?.status).toBe('sent');
    expect(to).toHaveLength(2);
    const brief = await createBrief(T, orgId, userId, { name: `No campaign ${n++}`, channels: [] });
    const tpl = await createTemplate({ tenantId: T, orgId, name: 'T', subject: 'S', body: 'Hi', createdBy: userId });
    const e = await createCampaign({ tenantId: T, orgId, templateId: tpl.templateId, createdBy: userId, stage: 'lead', sourceBriefId: brief.id });
    expect((await sendCampaign(T, orgId, e.campaignId, { provider }))?.status).toBe('sent');
  });

  it('deleting the campaign mid-batch stops the rest, and Continue does not send them', async () => {
    const c = await campaign();
    const id = await broadcast(c);
    let first = true;
    const { provider, to } = capture(async () => { if (first) { first = false; expect((await remove(c.id)).status).toBe(200); } });
    expect(await sendCampaign(T, orgId, id, { provider })).toMatchObject({ status: 'sending', stats: { sent: 1, failed: 0, skipped: 0 } });
    await expect(sendCampaign(T, orgId, id, { provider })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'campaign_deleted' }, message: expect.not.stringMatching(/resume/i) });
    expect(to).toHaveLength(1);
  });

  it('an email that names only the brief stays stopped after the delete, also when the brief starts again', async () => {
    const c = await campaign();
    const id = await broadcast(c, 'brief');
    const { provider, to } = capture();
    const refused = { httpStatus: 409, details: { reason: 'campaign_deleted' } };
    expect((await remove(c.id)).status).toBe(200);
    await expect(sendCampaign(T, orgId, id, { provider })).rejects.toMatchObject(refused);
    await later();
    const next = (await ensureDraftCampaign(T, (await getBrief(T, c.briefId))!, userId)).campaign;
    expect(next.id).not.toBe(c.id);
    await expect(sendCampaign(T, orgId, id, { provider })).rejects.toMatchObject(refused);
    expect(to).toEqual([]);
    // One written for the new campaign goes.
    await later();
    expect((await sendCampaign(T, orgId, await broadcast(next, 'brief'), { provider }))?.status).toBe('sent');
  });

  describe('emails and ads that name only the brief, when its campaign is deleted and started again', () => {
    const INDEX = 'hostext:campaign-orchestration:brief-index:';
    const ROW = 'hostext:campaign-orchestration:campaign:';
    const mail = async (briefId: string): Promise<string> => {
      const tpl = await createTemplate({ tenantId: T, orgId, name: 'T', subject: 'S', body: 'Hi', createdBy: userId });
      return (await createCampaign({ tenantId: T, orgId, templateId: tpl.templateId, createdBy: userId, stage: 'lead', sourceBriefId: briefId })).campaignId;
    };
    /** A ledger row from before ads named their campaign; the ad is off. */
    const briefAd = async (briefId: string, id: string, createdAt = new Date().toISOString()): Promise<string> => {
      state[id] = 'PAUSED';
      await __putDispatchRecordForTests({
        tenantId: T, orgId, briefId, platform: 'meta', platformCampaignId: id, platformAdSetId: `s-${id}`, platformAdId: `a-${id}`, campaignName: `Ad ${id}`, adAccountId: 'act_1', createdAt,
      });
      return id;
    };
    /** What sending the email comes to: its new status, or why it was refused. */
    const send = (id: string): Promise<unknown> => sendCampaign(T, orgId, id, { provider: capture().provider })
      .then((e) => e?.status, (e: { details?: { reason?: unknown } }) => e.details?.reason);
    /** What launching the ad comes to: `requires_approval` is past every campaign check. */
    const launch = async (id: string): Promise<unknown> => {
      const r = await makeAdsAdapter({ storage, tenantId: T, runId: (await run(null)).runId, actingUserId: userId, orgId })
        .setDeliveryStatus({ platform: 'meta', adAccountId: 'act_1', campaignId: id, status: 'active', reason: { kind: 'launch' } });
      return 'error' in r ? r.error : r.outcome;
    };
    const start = async (briefId: string): Promise<MarketingCampaign> => {
      await later();
      const c = (await ensureDraftCampaign(T, (await getBrief(T, briefId))!, userId)).campaign;
      await later();
      return c;
    };
    const restart = async (c: MarketingCampaign): Promise<MarketingCampaign> => {
      expect((await remove(c.id)).status).toBe(200);
      const next = await start(c.briefId);
      expect(next.id).not.toBe(c.id);
      return next;
    };

    it('stay with the deleted campaign through one restart and two; the current campaign\'s own go', async () => {
      const first = await campaign();
      const mail1 = await mail(first.briefId); const ad1 = await briefAd(first.briefId, '5001');
      const second = await restart(first);
      // The start moved the index past the deleted campaign's marker.
      expect(JSON.parse((await storage.kvGet(`${INDEX}${T}::${first.briefId}`))!)).toMatchObject({ campaignId: second.id });
      expect([await send(mail1), await launch(ad1)]).toEqual(['campaign_deleted', 'campaign_deleted']);
      const mail2 = await mail(first.briefId); const ad2 = await briefAd(first.briefId, '5002');
      expect(await launch(ad2)).toBe('requires_approval');
      const third = await restart(second);
      expect(third.id).not.toBe(first.id);
      for (const m of [mail1, mail2]) expect(await send(m)).toBe('campaign_deleted');
      for (const a of [ad1, ad2]) expect(await launch(a)).toBe('campaign_deleted');
      expect(await send(await mail(first.briefId))).toBe('sent');
      expect(await launch(await briefAd(first.briefId, '5003'))).toBe('requires_approval');
      expect(writes).toEqual([]);
    });

    it.each(['derived', 'legacy'] as const)('a brief\'s first campaign owns what was made before it, until it is deleted (%s id)', async (kind) => {
      const brief = await createBrief(T, orgId, userId, { name: `Early ${n++}`, channels: [] });
      const [sent, kept] = [await mail(brief.id), await mail(brief.id)];
      const adId = await briefAd(brief.id, kind === 'derived' ? '5101' : '5102');
      let first: MarketingCampaign;
      if (kind === 'derived') first = await start(brief.id);
      else {
        // A row from before ADR 0941, and the index row its backfill writes.
        await later();
        const now = new Date().toISOString();
        first = { ...buildCampaignFromBrief(brief), id: `legacy-uuid-${n++}`, createdBy: userId, createdAt: now, updatedAt: now };
        await __putCampaignRow(first);
        await storage.kvSet(`${INDEX}${T}::${brief.id}`, JSON.stringify({ tenantId: T, briefId: brief.id, campaignId: first.id }));
      }
      expect(first.id === briefCampaignId(T, brief.id)).toBe(kind === 'derived');
      expect([await send(sent), await launch(adId)]).toEqual(['sent', 'requires_approval']);
      await restart(first);
      expect([await send(kept), await launch(adId)]).toEqual(['campaign_deleted', 'campaign_deleted']);
    });

    it('one made in the same millisecond the new campaign started counts as the deleted one\'s', async () => {
      const c = await campaign();
      const next = await restart(c);
      expect(await launch(await briefAd(c.briefId, '5201', next.createdAt))).toBe('campaign_deleted');
      expect(await launch(await briefAd(c.briefId, '5202', new Date(Date.parse(next.createdAt) + 1).toISOString()))).toBe('requires_approval');
    });

    it('are never released when a marker cannot be read or the chain of markers is broken', async () => {
      const c = await campaign();
      const id = await mail(c.briefId); const adId = await briefAd(c.briefId, '5301');
      await restart(c);
      const get = storage.kvGet.bind(storage);
      const spy = vi.spyOn(storage, 'kvGet').mockImplementation(async (key, onVersion) => {
        if (key === `${ROW}${T}::${c.id}`) throw new Error('store down');
        return get(key, onVersion);
      });
      try {
        expect([await send(id), await launch(adId)]).toEqual(['campaign_deleted', 'campaign_deleted']);
      } finally { spy.mockRestore(); }
      // The index still at the deleted campaign, whose marker leads nowhere.
      await storage.kvSet(`${INDEX}${T}::${c.briefId}`, JSON.stringify({ tenantId: T, briefId: c.briefId, campaignId: c.id }));
      await storage.kvSet(`${ROW}${T}::${c.id}`, JSON.stringify({ tenantId: T, id: c.id, orgId, retired: true, successorId: c.id }));
      expect([await send(id), await launch(adId)]).toEqual(['campaign_status_unreadable', 'campaign_status_unreadable']);
    });
  });

  it('publishing the same sequence again after the campaign was deleted and its brief restarted drafts new emails', async () => {
    const c = await campaign();
    const publish = async (): Promise<{ campaignIds: string[]; templateIds: string[] }> =>
      (await buildEmailSurface({ tenantId: T, runId: `publish-${n++}` }).createDraftCampaign!({
        orgId, name: 'Seq', stage: 'lead', sourceBriefId: c.briefId, idemBase: `seq-${c.id}`, emails: [{ position: 1, subjectLines: ['Hi'], body: 'Body' }],
      })) as { campaignIds: string[]; templateIds: string[] };
    const before = await publish();
    expect(await publish()).toEqual(before); // the same campaign: the same email
    expect((await remove(c.id)).status).toBe(200);
    const next = (await ensureDraftCampaign(T, (await getBrief(T, c.briefId))!, userId)).campaign;
    const after = await publish();
    expect(after.campaignIds[0]).not.toBe(before.campaignIds[0]);
    expect(after.templateIds[0]).not.toBe(before.templateIds[0]);
    expect(await publish()).toEqual(after);
    expect((await getEmail(T, orgId, after.campaignIds[0]!))?.marketingCampaignId).toBe(next.id);
    const { provider, to } = capture();
    expect((await sendCampaign(T, orgId, after.campaignIds[0]!, { provider }))?.status).toBe('sent');
    expect(to).toHaveLength(2);
    await expect(sendCampaign(T, orgId, before.campaignIds[0]!, { provider })).rejects.toMatchObject({ details: { reason: 'campaign_deleted' } });
    // Clearing the stopped draft away does not make a second email for the new campaign.
    expect(await deleteEmail(T, orgId, before.campaignIds[0]!)).toBe(true);
    expect(await publish()).toEqual(after);
  });

  it('publishing again while the campaign cannot be read fails typed, instead of returning the old draft', async () => {
    const c = await campaign();
    const runId = `publish-${n++}`;
    const publish = () => buildEmailSurface({ tenantId: T, runId }).createDraftCampaign!({
      orgId, name: 'Seq', stage: 'lead', sourceBriefId: c.briefId, idemBase: `unreadable-${runId}`, emails: [{ position: 1, subjectLines: ['Hi'], body: 'Body' }],
    });
    const before = await publish();
    const get = storage.kvGet.bind(storage);
    // Fail the campaign's row from its `from`-th read: the link itself, or only the stop check.
    for (const from of [1, 2]) {
      let reads = 0;
      const spy = vi.spyOn(storage, 'kvGet').mockImplementation(async (key) => {
        if (key.startsWith('hostext:campaign-orchestration:campaign:') && key.endsWith(c.id) && ++reads >= from) throw new Error('store down');
        return get(key);
      });
      try {
        await expect(publish(), `from read ${from}`).rejects.toMatchObject({ httpStatus: 503, details: { reason: 'campaign_status_unreadable' } });
        expect(reads).toBeGreaterThanOrEqual(from);
      } finally { spy.mockRestore(); }
    }
    expect(await publish()).toEqual(before);
  });

  it.each(['paused', 'deleted'] as const)('approving while the campaign is %s sends nothing and tells the approver why', async (stop) => {
    const c = await campaign();
    const id = await broadcast(c);
    const { approval } = await submitForReview(T, orgId, id, 'u-someone-else', undefined, { sendOnApproval: true });
    await setStatus(c.id, 'paused');
    if (stop === 'deleted') expect((await remove(c.id)).status).toBe(200);
    mailed = [];
    const row = await getApproval(approval.approvalId);
    const approved = await call('POST', `/host/openwop-app/approvals/${approval.approvalId}/claim`, { expectedContentHash: row?.emailSend?.reviewHash });
    expect(approved.status).toBe(200);
    expect(mailed).toEqual([]);
    expect((await getEmail(T, orgId, id))?.status).toBe('approved'); // the decision stands
    const inbox = (await call<{ notifications: Array<{ type: string; title: string; message: string; actionUrl?: string; metadata?: { campaignId?: string } }> }>('GET', '/host/openwop-app/notifications?limit=50')).body.notifications
      .filter((x) => x.type === 'approval.email-send-held' && x.metadata?.campaignId === id);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ title: expect.stringContaining('not sent'), message: expect.stringContaining(`campaign this email belongs to was ${stop}`), actionUrl: '/email' });
    const { provider, to } = capture();
    if (stop === 'deleted') {
      await expect(sendCampaign(T, orgId, id, { provider })).rejects.toMatchObject({ details: { reason: 'campaign_deleted' } });
    } else {
      await setStatus(c.id, 'active');
      expect((await sendCampaign(T, orgId, id, { provider }))?.status).toBe('sent');
      expect(to).toHaveLength(2);
    }
  });

  it('a campaign run\'s email is refused while paused or deleted; a receipt and an unlinked run are not', async () => {
    __resetRecipientEgressGuardsForTests();
    registerRecipientEgressGuard('email', async () => ({ ok: true }));
    const c = await campaign();
    const tagged = await run(c); const plain = await run(null);
    // The real pack node over the real chain-lane adapter.
    const send = (runId: string, subject: string, purpose?: 'transactional', to: string | string[] = 'ann@pause.test') => integrationNodes['core.openwop.integration.email-send']!({
      runId, nodeId: 'mail', config: { from: 'news@acme.test', provider: 'sendgrid', ...(purpose ? { purpose } : {}) }, inputs: { to, subject, text: 'b' },
      email: makeEmailAdapter({ storage, tenantId: T, runId, actingUserId: userId, orgId: T, lane: 'chain' }),
    });
    await setStatus(c.id, 'paused');
    mails = 0;
    await expect(send(tagged.runId, 'Series 1')).rejects.toMatchObject({ code: 'campaign_paused' });
    expect(mails).toBe(0);
    expect(await send(tagged.runId, 'Receipt', 'transactional')).toMatchObject({ outputs: { sent: true } });
    expect(await send(plain.runId, 'Plain')).toMatchObject({ outputs: { sent: true } });
    expect(mails).toBe(2);
    await setStatus(c.id, 'active');
    expect(await send(tagged.runId, 'Series 1')).toMatchObject({ outputs: { sent: true } });
    expect(await send(tagged.runId, 'Series 1')).toMatchObject({ outputs: { sent: true } }); // the same step again: the ledger answers
    expect(mails).toBe(3);

    // Two people, and the pause lands as the provider accepts the first message. However the
    // adapter splits it, after the resume each person has it exactly once.
    mailed = [];
    onMail = async () => { onMail = null; await setStatus(c.id, 'paused'); };
    const two = ['ann@pause.test', 'bob@pause.test'];
    const first = await send(tagged.runId, 'Series 2', undefined, [...two]).then(() => 'sent', (e: { code?: string }) => e.code);
    expect(['sent', 'campaign_paused']).toContain(first);
    await setStatus(c.id, 'active');
    expect(await send(tagged.runId, 'Series 2', undefined, [...two])).toMatchObject({ outputs: { sent: true } });
    expect([...mailed].sort()).toEqual(two);

    // The run was waiting when the campaign was deleted: it wakes up to a typed refusal.
    expect((await remove(c.id)).status).toBe(200);
    await expect(send(tagged.runId, 'Series 3')).rejects.toMatchObject({ code: 'campaign_deleted' });
    expect(await send(tagged.runId, 'Receipt 2', 'transactional')).toMatchObject({ outputs: { sent: true } });
    expect([...mailed].sort()).toEqual([two[0], ...two]);
  });
});

// Last: it stops every campaign in the tenant.
describe('erasing the tenant', () => {
  it('pauses what it can and is never blocked by an ad it cannot', async () => {
    const c = await campaign();
    await ad(c, '4001'); await ad(c, '4002');
    state['4001'] = 'ACTIVE'; broken.add('4002');
    await expect(runAccountDeletionHooks(T, { actingUserId: userId })).resolves.toBeDefined();
    expect(state['4001']).toBe('PAUSED');
    expect((await getCampaign(T, c.id))?.adPause?.unconfirmed.map((u) => u.platformCampaignId)).toEqual(['4002']);
    await expect(runAnonTeardownHooks(T)).resolves.toBeUndefined();
  });
});
