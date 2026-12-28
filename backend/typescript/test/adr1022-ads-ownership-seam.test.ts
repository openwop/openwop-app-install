/**
 * ADR 1022 follow-up (adapter seam) — `updateBudget` and `setDeliveryStatus`
 * refuse a campaign the acting org does not own, whoever calls them.
 *
 * #5467 put the ownership check in the core `ad-budget-update` node, but the
 * executor's `ctx.ads` hands both write methods to EVERY node, so a pack could
 * call them with another client's campaign id. The check now lives in the adapter:
 * the org comes from the stored run's host-written client stamp, else the
 * adapter's `deps.orgId` (the executor's `run.tenantId`, or the org a feature
 * route authorized), never from node config or call args. The campaign must be
 * that org's by the ONE predicate (`orgOwnsAdCampaign`, registered at boot).
 *
 * Booted through `createApp`, a pack-like node runs inside a real run so the call
 * goes through the executor-built, feature-gated `ctx.ads`, against real
 * dispatch-ledger rows for two orgs in one tenant on the same ad account.
 *
 * Sabotage (2026-11-02), each alone then reverted:
 * - skip the `updateBudget` ownership refusal → the budget cases go red;
 * - skip the `setDeliveryStatus` ownership refusal → the pause/activate cases go red;
 * - let `deps.orgId` (the executor's `run.tenantId`) win over the run's stamp →
 *   the positive control goes red;
 * - skip the refusal of a route org that differs from its run's stamp → the
 *   mismatch case goes red;
 * - let a missing checker allow the change → the no-checker case goes red;
 * - (w86) refuse the route lane's own org (`deps.orgId` with no stored run) →
 *   org B's route case goes red.
 *
 * The ad-account cases (2026-12-23; `publishAd` and `syncAudience`): each guard has
 * a runner sabotage named `acct-*` that must turn this file red.
 */
import { RUN_LIMITS_METADATA_KEY, withRunLimits } from '../src/host/runLimits.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import type { Storage } from '../src/storage/storage.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createCustomRole, createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import {
  __putDispatchRecordForTests, getAdsAccountHoldersReader, getAdsCampaignOwnershipChecker, makeAdsAdapter, setAdsAccountHoldersReader, setAdsCampaignOwnershipChecker, type AdsAdapter,
} from '../src/host/adsAdapter.js';
import { insertRunWithStartContext } from '../src/host/runInsert.js';
import { getNodeRegistry } from '../src/executor/nodeRegistry.js';
import { executeRun } from '../src/executor/executor.js';
import { registerWorkflow as registerHostWorkflow } from '../src/host/workflowsRegistry.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { stampCampaignRun } from '../src/features/campaign-orchestration/campaignRunTag.js';
import type { NodeContext, WorkflowDefinition } from '../src/executor/types.js';
import type { RunRecord } from '../src/types.js';
import type { HostAdapterSuite } from '../src/host/index.js';
import { setGovernancePolicy } from '../src/host/governanceService.js';
import { saveConnectorSettings } from '../src/features/campaign-connectors/syncService.js';
import { claimApproval, rejectApproval } from '../src/host/approvalDecision.js';
import { assertApprovalEligibility, getApproval, listApprovals, type PendingApproval } from '../src/host/approvalService.js';
import { mintDeciderIdentity, type DeciderIdentity } from '../src/host/approvalIdentity.js';
import { actor } from './helpers/deciderIdentity.js';
import { issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { nodes as channelNodes } from '../../../packs/feature.campaign-channels.nodes/index.mjs';
import { nodes as connectorNodes } from '../../../packs/feature.campaign-connectors.nodes/index.mjs';

const T = 'adr1022-ads-seam';
const ACCOUNT = '1234567890';
const PACK_NODE = 'test.pack.ads-writer';
const OWNED_A = '101';
const OWNED_B = '202';
const MISSING = '303';
let storage: Storage;
let orgA: string;
let orgB: string;
let stampA: unknown;
let briefA: string;
let briefB: string;
let hostSuite: HostAdapterSuite;
let n = 0;

type Op = 'budget' | 'pause' | 'activate' | 'budget-preview' | 'pause-preview';
let lastResult: { outcome: string; error?: unknown } | null = null;

/** The executor hands a node the whole gated adapter; `NodeContext['ads']` types
 *  only part of it, and a JS pack sees every method. Checked at runtime. */
function writerOf(ctx: NodeContext): Pick<AdsAdapter, 'updateBudget' | 'setDeliveryStatus'> | null {
  const a: object | undefined = ctx.ads;
  if (!a || !('updateBudget' in a) || !('setDeliveryStatus' in a)) return null;
  return a as Pick<AdsAdapter, 'updateBudget' | 'setDeliveryStatus'>;
}

/** What a third-party pack can do: call `ctx.ads` with ids from its own config. */
async function packNode(ctx: NodeContext) {
  const cfg = (ctx.config ?? {}) as { op: Op; campaignId: string };
  const ads = writerOf(ctx);
  if (!ads) return { status: 'failure' as const, error: { code: 'no_ads', message: 'ctx.ads missing' } };
  const target = { platform: 'google' as const, adAccountId: ACCOUNT, campaignId: cfg.campaignId };
  lastResult = cfg.op === 'budget' ? await ads.updateBudget({ ...target, dailyBudgetMinor: 9_000 })
    : cfg.op === 'budget-preview' ? await ads.updateBudget({ ...target, dailyBudgetMinor: 9_000, dryRun: true })
    : cfg.op === 'pause-preview' ? await ads.setDeliveryStatus({ ...target, status: 'paused', reason: { kind: 'operator', ref: 'test' }, dryRun: true })
    : await ads.setDeliveryStatus({ ...target, status: cfg.op === 'pause' ? 'paused' : 'active', reason: { kind: 'operator', ref: 'test' } });
  return { status: 'success' as const, outputs: {} };
}

/** Run the pack node once inside a real run; returns what `ctx.ads` answered. */
async function viaPack(metadata: Record<string, unknown>, config: Record<string, unknown>): Promise<{ outcome: string; error?: unknown }> {
  const workflowId = `wf.adr1022-seam.${n++}`;
  const def: WorkflowDefinition = { workflowId, nodes: [{ nodeId: 'pack', typeId: PACK_NODE, config }], edges: [] };
  registerHostWorkflow(def);
  const now = new Date().toISOString();
  const run: RunRecord = { runId: `r-seam-${n}`, workflowId, tenantId: T, status: 'pending', inputs: {}, metadata, configurable: {}, createdAt: now, updatedAt: now };
  await insertRunWithStartContext(storage, run, { admission: { plan: 'exempt:test-fixture' } });
  lastResult = null;
  const status = (await executeRun(storage, (await storage.getRun(run.runId)) ?? run, def)).status;
  if (!lastResult) throw new Error(`the pack node never answered (run ${status})`);
  return lastResult;
}

const refusedBudget = (error: string) => ({ outcome: 'failed', error });
const refusedStatus = (error: string) => ({ outcome: 'refused', error });

beforeAll(async () => {
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  hostSuite = app.locals.hostSuite as HostAdapterSuite;
  const d = getToggleDefault('campaign-channels');
  if (!d) throw new Error('no campaign-channels toggle');
  await saveConfig({ ...d, status: 'on' }, 'test');
  getNodeRegistry().register({ typeId: PACK_NODE, version: '1.0.0', execute: packNode });
  orgA = (await createOrg({ tenantId: T, createdBy: 'u-owner', name: 'Client A', ownerSubject: 'u-owner' })).orgId;
  orgB = (await createOrg({ tenantId: T, createdBy: 'u-owner', name: 'Client B', ownerSubject: 'u-owner' })).orgId;
  const campaignA = (await ensureDraftCampaign(T, await createBrief(T, orgA, 'u-owner', { name: 'A launch', channels: [{ type: 'email_sequence', enabled: true, config: {} }] }), 'u-owner')).campaign;
  const campaignB = (await ensureDraftCampaign(T, await createBrief(T, orgB, 'u-owner', { name: 'B launch', channels: [{ type: 'email_sequence', enabled: true, config: {} }] }), 'u-owner')).campaign;
  const at = new Date().toISOString();
  // The rows each org's launch would have written, on the SAME ad account.
  await __putDispatchRecordForTests({ tenantId: T, platform: 'google', platformCampaignId: OWNED_A, platformAdSetId: 'as-a', platformAdId: 'ad-a', adAccountId: ACCOUNT, createdAt: at, campaignId: campaignA.id, orgId: orgA });
  await __putDispatchRecordForTests({ tenantId: T, platform: 'google', platformCampaignId: OWNED_B, platformAdSetId: 'as-b', platformAdId: 'ad-b', adAccountId: ACCOUNT, createdAt: at, campaignId: campaignB.id, orgId: orgB });
  stampA = stampCampaignRun(campaignA, { role: 'optimizer' });
  briefA = campaignA.briefId;
  briefB = campaignB.briefId;
});

describe('ADR 1022 follow-up — a pack calling ctx.ads meets the ownership seam', () => {
  const runA = () => ({ campaignOrchestration: stampA });

  it('positive control: org A\'s run reaches past the seam for org A\'s campaign', async () => {
    // The preview is what a dry run past every gate returns: nothing refused it.
    expect(await viaPack(runA(), { op: 'budget-preview', campaignId: OWNED_A })).toEqual({ outcome: 'preview', platform: 'google', dailyBudgetMinor: 9_000, target: `customers/${ACCOUNT} campaign ${OWNED_A}` });
    expect(await viaPack(runA(), { op: 'pause-preview', campaignId: OWNED_A })).toMatchObject({ outcome: 'preview', status: 'paused' });
  });

  it('a budget change on ANOTHER org\'s campaign is refused', async () => {
    expect(await viaPack(runA(), { op: 'budget', campaignId: OWNED_B })).toEqual(refusedBudget('ad_campaign_not_in_org'));
    expect(await viaPack(runA(), { op: 'budget-preview', campaignId: OWNED_B })).toEqual(refusedBudget('ad_campaign_not_in_org'));
  });

  it('a cross-org pause and a cross-org activate (resume) are refused', async () => {
    expect(await viaPack(runA(), { op: 'pause', campaignId: OWNED_B })).toEqual(refusedStatus('ad_campaign_not_in_org'));
    expect(await viaPack(runA(), { op: 'activate', campaignId: OWNED_B })).toEqual(refusedStatus('ad_campaign_not_in_org'));
    expect(await viaPack(runA(), { op: 'pause-preview', campaignId: OWNED_B })).toEqual(refusedStatus('ad_campaign_not_in_org'));
  });

  it('a campaign no org owns (missing) gets the same answer', async () => {
    expect(await viaPack(runA(), { op: 'budget', campaignId: MISSING })).toEqual(refusedBudget('ad_campaign_not_in_org'));
    expect(await viaPack(runA(), { op: 'pause', campaignId: MISSING })).toEqual(refusedStatus('ad_campaign_not_in_org'));
  });

  it('a pack-set cfg.orgId cannot change which org the seam resolves', async () => {
    // Stamped for A, the pack names B: still A, so B's campaign is refused.
    expect(await viaPack(runA(), { op: 'budget', campaignId: OWNED_B, orgId: orgB })).toEqual(refusedBudget('ad_campaign_not_in_org'));
    // Unstamped, the pack names B: the run acts for its workspace, not B.
    expect(await viaPack({}, { op: 'budget', campaignId: OWNED_B, orgId: orgB })).toEqual(refusedBudget('ad_campaign_not_in_org'));
    expect(await viaPack({}, { op: 'pause', campaignId: OWNED_B, orgId: orgB })).toEqual(refusedStatus('ad_campaign_not_in_org'));
  });

  it('with no ownership checker registered, both doors fail closed', async () => {
    const registered = getAdsCampaignOwnershipChecker();
    expect(registered).not.toBeNull(); // campaign-intel registered it at boot
    setAdsCampaignOwnershipChecker(null);
    try {
      expect(await viaPack(runA(), { op: 'budget', campaignId: OWNED_A })).toEqual(refusedBudget('capability_not_provided'));
      expect(await viaPack(runA(), { op: 'pause', campaignId: OWNED_A })).toEqual(refusedStatus('capability_not_provided'));
    } finally { setAdsCampaignOwnershipChecker(registered); }
  });
});

describe('ADR 1022 follow-up — the route lane (no stored run) acts for the org it authorized', () => {
  const routeAdapter = (orgId: string) => makeAdsAdapter({ storage, tenantId: T, runId: `hostext:test-route:${n++}`, actingUserId: 'u-owner', orgId });

  it('org B\'s route reaches its own campaign and is refused org A\'s', async () => {
    expect(await routeAdapter(orgB).setDeliveryStatus({ platform: 'google', adAccountId: ACCOUNT, campaignId: OWNED_B, status: 'paused', reason: { kind: 'operator', ref: 'test' }, dryRun: true })).toMatchObject({ outcome: 'preview' });
    expect(await routeAdapter(orgB).setDeliveryStatus({ platform: 'google', adAccountId: ACCOUNT, campaignId: OWNED_A, status: 'paused', reason: { kind: 'operator', ref: 'test' } })).toEqual(refusedStatus('ad_campaign_not_in_org'));
    expect(await routeAdapter(orgB).updateBudget({ platform: 'google', adAccountId: ACCOUNT, campaignId: OWNED_A, dailyBudgetMinor: 9_000 })).toEqual(refusedBudget('ad_campaign_not_in_org'));
  });

  it('an adapter naming a client org other than its stored run\'s stamp is refused', async () => {
    const now = new Date().toISOString();
    const runId = `r-seam-mismatch-${n++}`;
    await storage.insertRun({ runId, workflowId: 'w', tenantId: T, status: 'running', inputs: {}, metadata: { campaignOrchestration: stampA }, configurable: {}, createdAt: now, updatedAt: now });
    const crossed = makeAdsAdapter({ storage, tenantId: T, runId, actingUserId: 'u-owner', orgId: orgB });
    expect(await crossed.updateBudget({ platform: 'google', adAccountId: ACCOUNT, campaignId: OWNED_B, dailyBudgetMinor: 9_000 })).toEqual(refusedBudget('forbidden_scope'));
  });
});

describe('ADR 1022 follow-up — the ad account must be the acting client\'s', () => {
  // Client B holds one account by its sync settings and one by a launch.
  const B_SETTINGS = 'act_5001';
  const B_LEDGER = 'act_5002';
  const ROOT_HELD = 'act_5003'; // the agency's own, in the shared workspace
  const FREE = 'act_5999';
  const OTHER = { outcome: 'failed', error: 'ad_account_other_client' };
  const publish = (adAccountId: string, briefId: string) => ({ platform: 'meta' as const, briefId, adAccountId, campaignName: 'C', copy: { headline: 'H', bodyText: 'P' }, pageId: 'page-1', dryRun: true });
  const upload = (adAccountId: string, audienceName = 'Customers') => ({ platform: 'meta' as const, adAccountId, audienceName, memberHashes: ['a'.repeat(64)], membersKey: 'k'.repeat(64) });

  async function storedRun(tenantId: string, metadata: Record<string, unknown>): Promise<string> {
    const now = new Date().toISOString();
    const runId = `r-acct-${n++}`;
    await storage.insertRun({ runId, workflowId: 'w', tenantId, status: 'running', inputs: {}, metadata, configurable: {}, createdAt: now, updatedAt: now });
    return runId;
  }
  /** What the executor builds for a run: the workspace as the org, the run's person as the actor. */
  const runAdapter = async (tenantId: string, metadata: Record<string, unknown>, actingUserId?: string) =>
    makeAdsAdapter({ storage, tenantId, runId: await storedRun(tenantId, metadata), ...(actingUserId ? { actingUserId } : {}), orgId: tenantId });
  const viaPublishNode = async (ads: AdsAdapter, adAccountId: string, briefId: string, dryRun = true) =>
    channelNodes['feature.campaign-channels.nodes.publish-ad-variants']({
      ads, features: {}, runId: 'r', nodeId: 'n',
      inputs: { platform: 'meta', adAccountId, briefId, pageId: 'page-1', dryRun, draft: { briefId, platformSets: [{ platform: 'meta', variants: [{ headline: 'H', bodyText: 'P' }] }] } },
    });
  const viaAudienceNode = async (ads: AdsAdapter, adAccountId: string) =>
    connectorNodes['feature.campaign-connectors.nodes.audience-sync']({
      ads, features: { 'campaign-connectors': { importCsv: async () => ({}), buildAudienceUpload: async () => ({ size: 1, memberHashes: ['a'.repeat(64)], membersKey: 'k'.repeat(64), excluded: {} }) } },
      inputs: { segmentId: 's', platform: 'meta', adAccountId },
    });
  const pending = async (tenantId: string) => (await listApprovals(tenantId, 'pending')).length;

  beforeAll(async () => {
    await saveConnectorSettings(T, orgB, 'meta', { syncScope: 'account', adAccountIds: [B_SETTINGS] });
    await __putDispatchRecordForTests({ tenantId: T, platform: 'meta', platformCampaignId: 'pb-acct', platformAdSetId: 's', platformAdId: 'x-acct', adAccountId: B_LEDGER, createdAt: new Date().toISOString(), campaignId: 'mc-b', orgId: orgB });
  });

  it('the publish node: client A\'s run is refused client B\'s account, live and as a preview, and no approval is opened', async () => {
    const ads = await runAdapter(T, { campaignOrchestration: stampA }, 'u-owner');
    const before = await pending(T);
    for (const account of [B_SETTINGS, B_LEDGER, B_SETTINGS.replace('act_', ''), B_SETTINGS.replace('act_', 'act_00')]) {
      for (const dryRun of [true, false]) {
        expect(await viaPublishNode(ads, account, briefA, dryRun)).toMatchObject({ status: 'failed', error: { code: 'ad_dispatch_failed', message: 'ad_account_other_client' } });
      }
    }
    expect(await pending(T)).toBe(before);
    // Positive control: an account nobody holds.
    expect(await viaPublishNode(ads, FREE, briefA)).toMatchObject({ status: 'success', outputs: { preview: { outcome: 'preview' } } });
  });

  it('the audience node: client A\'s run is refused client B\'s account before any approval; an unclaimed one asks', async () => {
    const ads = await runAdapter(T, { campaignOrchestration: stampA }, 'u-owner');
    const before = await pending(T);
    expect(await viaAudienceNode(ads, B_SETTINGS)).toMatchObject({ status: 'failed', error: { code: 'audience_sync_failed', message: 'ad_account_other_client' } });
    expect(await pending(T)).toBe(before);
    expect(await viaAudienceNode(ads, FREE)).toMatchObject({ status: 'failed', error: { code: 'audience_approval_pending' } });
    expect(await pending(T)).toBe(before + 1);
  });

  it('a run with no client stamp acts for the client of its brief\'s campaign', async () => {
    const ads = await runAdapter(T, {}, 'u-owner');
    expect((await ads.publishAd(publish(B_SETTINGS, briefB))).outcome).toBe('preview');
    expect(await ads.publishAd(publish(B_SETTINGS, briefA))).toEqual(OTHER);
  });

  it('a route\'s client org is not replaced by another client\'s brief', async () => {
    const asA = makeAdsAdapter({ storage, tenantId: T, runId: `hostext:acct:${n++}`, actingUserId: 'u-owner', orgId: orgA });
    expect(await asA.publishAd(publish(FREE, briefB))).toEqual({ outcome: 'failed', error: 'forbidden_scope' });
    expect(await asA.publishAd(publish(B_SETTINGS, 'brief-without-campaign'))).toEqual(OTHER);
    expect((await asA.publishAd(publish(FREE, briefA))).outcome).toBe('preview');
  });

  it('an account id that is not one is refused before the owner is looked up', async () => {
    const ads = await runAdapter(T, { campaignOrchestration: stampA }, 'u-owner');
    for (const bad of [`${FREE}/../${B_SETTINGS}`, `${FREE}?x=1`, 'acct']) {
      expect(await ads.publishAd(publish(bad, briefA))).toEqual({ outcome: 'failed', error: 'invalid_ad_account_id' });
      expect(await ads.syncAudience(upload(bad))).toEqual({ outcome: 'failed', error: 'invalid_ad_account_id' });
    }
  });

  it('with no owner reader, or one that cannot read, both doors refuse', async () => {
    const registered = getAdsAccountHoldersReader();
    expect(registered).not.toBeNull(); // campaign-connectors registered it at boot
    const ads = await runAdapter(T, { campaignOrchestration: stampA }, 'u-owner');
    try {
      setAdsAccountHoldersReader(null);
      expect(await ads.publishAd(publish(FREE, briefA))).toEqual({ outcome: 'failed', error: 'capability_not_provided' });
      expect(await ads.syncAudience(upload(FREE))).toEqual({ outcome: 'failed', error: 'capability_not_provided' });
      setAdsAccountHoldersReader(async () => { throw new Error('store down'); });
      expect(await ads.publishAd(publish(FREE, briefA))).toEqual({ outcome: 'failed', error: 'ad_account_owner_unreadable' });
      expect(await ads.syncAudience(upload(FREE))).toEqual({ outcome: 'failed', error: 'ad_account_owner_unreadable' });
    } finally { setAdsAccountHoldersReader(registered); }
  });

  it('where membership is enforced but there is no workspace root, a role in one client is not a role in another', async () => {
    const was = process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
    process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = 'true';
    try {
      await createMember({ tenantId: T, orgId: orgA, subject: 't-only-a', displayName: 'A', roles: ['editor'] });
      await createMember({ tenantId: T, orgId: orgB, subject: 't-only-b', displayName: 'B', roles: ['editor'] });
      expect(await (await runAdapter(T, {}, 't-only-a')).publishAd(publish(B_SETTINGS, 'brief-x'))).toEqual(OTHER);
      expect((await (await runAdapter(T, {}, 't-only-b')).publishAd(publish(B_SETTINGS, 'brief-x'))).outcome).toBe('preview');
    } finally {
      if (was === undefined) delete process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT;
      else process.env.OPENWOP_AUTHORIZATION_ENFORCEMENT = was;
    }
  });

  describe('in a shared workspace', () => {
    let ws: string;
    let clientB: string;
    let wsBriefB: string;
    beforeAll(async () => {
      ws = (await createWorkspace({ name: 'Agency', ownerSubject: 'ws-owner' })).tenantId;
      const clientA = (await createOrg({ tenantId: ws, createdBy: 'ws-owner', name: 'Client A' })).orgId;
      clientB = (await createOrg({ tenantId: ws, createdBy: 'ws-owner', name: 'Client B' })).orgId;
      await createMember({ tenantId: ws, orgId: ws, subject: 'ws-staff', displayName: 'Staff', roles: ['editor'] });
      await createMember({ tenantId: ws, orgId: clientA, subject: 'only-a', displayName: 'A', roles: ['editor'] });
      await createMember({ tenantId: ws, orgId: clientB, subject: 'only-b', displayName: 'B', roles: ['editor'] });
      wsBriefB = (await ensureDraftCampaign(ws, await createBrief(ws, clientB, 'ws-owner', { name: 'B', channels: [{ type: 'email_sequence', enabled: true, config: {} }] }), 'ws-owner')).campaign.briefId;
      await saveConnectorSettings(ws, ws, 'meta', { syncScope: 'account', adAccountIds: [ROOT_HELD] });
      await saveConnectorSettings(ws, clientB, 'meta', { syncScope: 'account', adAccountIds: [B_SETTINGS] });
    });

    it('only the workspace is known: staff and the client\'s own writer may use a held account, another client\'s writer may not', async () => {
      for (const who of ['ws-staff', 'only-b']) {
        expect((await (await runAdapter(ws, {}, who)).publishAd(publish(B_SETTINGS, 'brief-x'))).outcome, who).toBe('preview');
        expect((await (await runAdapter(ws, {}, who)).syncAudience(upload(B_SETTINGS, who))).outcome, who).toBe('requires_approval');
      }
      const asA = await runAdapter(ws, {}, 'only-a');
      expect(await asA.publishAd(publish(B_SETTINGS, 'brief-x'))).toEqual(OTHER);
      expect(await asA.syncAudience(upload(B_SETTINGS))).toEqual(OTHER);
      // Naming client B's brief does not make them client B's writer.
      expect(await asA.publishAd(publish(B_SETTINGS, wsBriefB))).toEqual(OTHER);
      // An actorless run answers for the member who caused it.
      expect(await (await runAdapter(ws, { orgScopeSubject: 'only-a' })).syncAudience(upload(B_SETTINGS))).toEqual(OTHER);
      // ... nor may they launch for client B on an account nobody holds; staff and client B's writer may.
      expect(await asA.publishAd(publish(FREE, wsBriefB))).toEqual({ outcome: 'failed', error: 'forbidden_scope' });
      for (const who of ['ws-staff', 'only-b']) expect((await (await runAdapter(ws, {}, who)).publishAd(publish(FREE, wsBriefB))).outcome, who).toBe('preview');
      // The workspace's own account is a held account: staff only.
      expect(await asA.publishAd(publish(ROOT_HELD, 'brief-x'))).toEqual(OTHER);
      expect((await (await runAdapter(ws, {}, 'ws-staff')).publishAd(publish(ROOT_HELD, 'brief-x'))).outcome).toBe('preview');
      // An account nobody holds stays open to them.
      expect((await asA.publishAd(publish(FREE, 'brief-x'))).outcome).toBe('preview');
    });

    it('the audience approval names the account\'s client and everyone who asked, and none of them may approve it while someone else can', async () => {
      const deps = { storage, hostSuite };
      const claimAs = (approvalId: string, decider: DeciderIdentity | undefined) => claimApproval(deps, { tenantId: ws, decider }, approvalId);
      const claim = (approvalId: string, who: string) => claimAs(approvalId, actor(who));
      const refused = { httpStatus: 403, details: { reason: 'autonomy_self_approval_refused' } };
      const ask = async (who: string, name: string) => {
        const r = await (await runAdapter(ws, {}, who)).syncAudience(upload(B_SETTINGS, name));
        if (r.outcome !== 'requires_approval') throw new Error(JSON.stringify(r));
        return r.approvalId;
      };
      const id = await ask('ws-staff', 'Asked once');
      const row = await getApproval(id);
      expect(row?.submitters).toEqual(['ws-staff']);
      expect(row?.proposal).toContain('The ad account belongs to client "Client B".');
      await expect(claim(id, 'ws-staff')).rejects.toMatchObject(refused);
      // The same person signed in under their other id is still the requester (ADR 1355).
      const otherId = mintDeciderIdentity({ ref: 'user:staff-again', grantIds: ['user:staff-again'], alsoKnownAs: ['ws-staff'] });
      await expect(claimAs(id, otherId)).rejects.toMatchObject(refused);
      // A decision that names nobody could be the requester's.
      await expect(claimAs(id, undefined)).rejects.toMatchObject(refused);
      await expect(claim(id, 'ws-owner')).resolves.toMatchObject({ status: 'approved' });

      // An upload nobody is recorded as asking for: any approver, but still a named one.
      const unasked = await (await runAdapter(ws, {})).syncAudience(upload(FREE, 'No requester'));
      if (unasked.outcome !== 'requires_approval') throw new Error(JSON.stringify(unasked));
      expect((await getApproval(unasked.approvalId))?.submitters).toBeUndefined();
      await expect(claimAs(unasked.approvalId, undefined)).rejects.toMatchObject(refused);
      await expect(claim(unasked.approvalId, 'ws-owner')).resolves.toMatchObject({ status: 'approved' });

      // A second person asking for the same upload shares the approval and is a requester too.
      await createMember({ tenantId: ws, orgId: ws, subject: 'ws-third', displayName: 'Third', roles: ['editor'] });
      const shared = await ask('ws-staff', 'Asked twice');
      expect(await ask('ws-owner', 'Asked twice')).toBe(shared);
      expect((await getApproval(shared))?.submitters).toEqual(['ws-staff', 'ws-owner']);
      await expect(claim(shared, 'ws-owner')).rejects.toMatchObject(refused);
      // The person who asked may still reject it: no client is named on this row, and their role covers the workspace.
      await expect(rejectApproval(deps, { tenantId: ws, decider: actor('ws-staff') }, shared)).resolves.toMatchObject({ status: 'rejected' });
    });

    it('a request made with a key is recorded as the person who issued it, so revoking the key strands nothing', async () => {
      const { key } = await issueApiKey({ scopes: ['workspace:write'], tenantId: ws, name: 'k', createdBy: 'ws-staff' });
      const r = await (await runAdapter(ws, {}, `apikey:${key.keyId}`)).syncAudience(upload(FREE, 'By key'));
      if (r.outcome !== 'requires_approval') throw new Error(JSON.stringify(r));
      expect((await getApproval(r.approvalId))?.submitters).toEqual(['ws-staff']);
    });

    it('the person behind a run that acts as a key may not approve its upload either (ADR 0787)', async () => {
      const deps = { storage, hostSuite };
      const { key } = await issueApiKey({ scopes: ['workspace:write'], tenantId: ws, name: 'k2', createdBy: 'ws-staff' });
      const subject = `apikey:${key.keyId}`;
      const r = await withRunLimits({ [RUN_LIMITS_METADATA_KEY]: { keys: [subject], people: ['ws-owner'] } }, async () =>
        (await runAdapter(ws, {}, subject)).syncAudience(upload(FREE, 'By key, started by a person')));
      if (r.outcome !== 'requires_approval') throw new Error(JSON.stringify(r));
      const claim = (who: string) => claimApproval(deps, { tenantId: ws, decider: actor(who) }, r.approvalId);
      for (const who of ['ws-owner', 'ws-staff']) await expect(claim(who), who).rejects.toMatchObject({ httpStatus: 403, details: { reason: 'autonomy_self_approval_refused' } });
      await createMember({ tenantId: ws, orgId: ws, subject: 'ws-unrelated', displayName: 'Unrelated', roles: ['admin'] });
      await expect(claim('ws-unrelated')).resolves.toMatchObject({ status: 'approved' });
    });

    it('the only person who can decide approvals is not locked out', async () => {
      const solo = (await createWorkspace({ name: 'Solo', ownerSubject: 'solo-owner' })).tenantId;
      const r = await (await runAdapter(solo, {}, 'solo-owner')).syncAudience(upload(FREE));
      if (r.outcome !== 'requires_approval') throw new Error(JSON.stringify(r));
      expect((await getApproval(r.approvalId))?.proposal).toContain('No client has claimed the ad account. The upload is for this workspace.');
      await expect(claimApproval({ storage, hostSuite }, { tenantId: solo, decider: actor('solo-owner') }, r.approvalId)).resolves.toMatchObject({ status: 'approved' });
    });

    /** A workspace with two clients. `sp-owner` owns it and has no seat in either; uploads are for the account's client. */
    const agencyWith = async (requireSpender: boolean, ...people: Array<{ subject: string; roles: string[]; at: 'root' | 'account' | 'other' }>) => {
      const deps = { storage, hostSuite };
      const t = (await createWorkspace({ name: 'Spender', ownerSubject: 'sp-owner' })).tenantId;
      const account = (await createOrg({ tenantId: t, createdBy: 'sp-owner', name: 'Account client' })).orgId;
      const other = (await createOrg({ tenantId: t, createdBy: 'sp-owner', name: 'Other client' })).orgId;
      const spendOnly = (await createCustomRole({ tenantId: t, orgId: t, name: 'Spender', scopes: ['host:ads:spend'] })).roleId;
      const stamp = stampCampaignRun((await ensureDraftCampaign(t, await createBrief(t, account, 'sp-owner', { name: 'B', channels: [{ type: 'email_sequence', enabled: true, config: {} }] }), 'sp-owner')).campaign, { role: 'optimizer' });
      await saveConnectorSettings(t, account, 'meta', { syncScope: 'account', adAccountIds: [B_SETTINGS] });
      for (const p of people) await createMember({ tenantId: t, orgId: p.at === 'root' ? t : p.at === 'account' ? account : other, subject: p.subject, displayName: p.subject, roles: p.roles.map((x) => (x === 'spend-only' ? spendOnly : x)) });
      if (requireSpender) await setGovernancePolicy(t, { adSpend: { requireSpender: true } }, 'test');
      return {
        ask: async (name: string) => {
          const r = await (await runAdapter(t, { campaignOrchestration: stamp }, 'sp-owner')).syncAudience(upload(B_SETTINGS, name));
          if (r.outcome !== 'requires_approval') throw new Error(JSON.stringify(r));
          expect((await getApproval(r.approvalId))?.orgId).toBe(account);
          return r.approvalId;
        },
        tenantId: t, account,
        claim: (id: string, who: string) => claimApproval(deps, { tenantId: t, decider: actor(who) }, id),
        reject: (id: string, who: string) => rejectApproval(deps, { tenantId: t, decider: actor(who) }, id),
      };
    };
    type Person = Parameters<typeof agencyWith>[1];
    const self = { httpStatus: 403, details: { reason: 'autonomy_self_approval_refused' } };
    const noRight = { httpStatus: 403, details: { reason: 'spender_required' } };
    const noRole = { httpStatus: 403, details: { requiredScope: 'approvals:respond' } };

    it('"someone else can approve" is asked by the rule that decides the row: the role in the account\'s client, or a workspace admin', async () => {
      // A workspace editor with no seat in the client may not decide, so the owner is not refused for them.
      const staff = await agencyWith(false, { subject: 'sp-editor', roles: ['editor'], at: 'root' });
      const a = await staff.ask('Editor without a seat');
      await expect(staff.claim(a, 'sp-editor')).rejects.toMatchObject(noRole);
      await expect(staff.claim(a, 'sp-owner')).resolves.toMatchObject({ status: 'approved' });

      // An editor seated only in the client may, so the owner is refused and they decide.
      const seated = await agencyWith(false, { subject: 'sp-client-editor', roles: ['editor'], at: 'account' });
      const b = await seated.ask('Client editor');
      await expect(seated.claim(b, 'sp-owner')).rejects.toMatchObject(self);
      await expect(seated.claim(b, 'sp-client-editor')).resolves.toMatchObject({ status: 'approved' });

      // An editor seated in another client is not someone else.
      const away = await agencyWith(false, { subject: 'sp-away', roles: ['editor'], at: 'other' });
      await expect(away.claim(await away.ask('Other client editor'), 'sp-owner')).resolves.toMatchObject({ status: 'approved' });
    });

    it('with a spender asked for, an audience decision takes the right on the workspace or in the account\'s client, and "someone else" is one person with both rights', async () => {
      const agency = (...people: Person[]) => agencyWith(true, ...people);

      // The only other approver may not spend, so the owner who asked is not refused for them.
      const one = await agency({ subject: 'sp-editor', roles: ['editor'], at: 'root' });
      const a = await one.ask('Editor only');
      await expect(one.claim(a, 'sp-editor')).rejects.toMatchObject(noRight);
      await expect(one.claim(a, 'sp-owner')).resolves.toMatchObject({ status: 'approved' });

      // The two rights in two people are not an approver either.
      const split = await agency({ subject: 'sp-editor', roles: ['editor'], at: 'account' }, { subject: 'sp-spender', roles: ['spend-only'], at: 'root' });
      await expect(split.claim(await split.ask('Split'), 'sp-owner')).resolves.toMatchObject({ status: 'approved' });

      // Both rights on the workspace, but no seat in the client and not an admin: the role check refuses them.
      const both = await agency({ subject: 'sp-both-root', roles: ['editor', 'spend-only'], at: 'root' });
      const e = await both.ask('Both, no seat');
      await expect(both.claim(e, 'sp-both-root')).rejects.toMatchObject(noRole);
      await expect(both.claim(e, 'sp-owner')).resolves.toMatchObject({ status: 'approved' });

      // Both rights through a seat in the client alone.
      const clientAdmin = await agency({ subject: 'sp-client-admin', roles: ['admin'], at: 'account' });
      const f = await clientAdmin.ask('Client admin');
      await expect(clientAdmin.claim(f, 'sp-owner')).rejects.toMatchObject(self);
      await expect(clientAdmin.claim(f, 'sp-client-admin')).resolves.toMatchObject({ status: 'approved' });

      // One other person with both: the owner is refused, and that person, who has no seat in the client, decides.
      const two = await agency({ subject: 'sp-admin', roles: ['admin'], at: 'root' });
      const b = await two.ask('Admin approves');
      await expect(two.claim(b, 'sp-owner')).rejects.toMatchObject(self);
      await expect(two.claim(b, 'sp-admin')).resolves.toMatchObject({ status: 'approved' });
      await expect(two.reject(await two.ask('Admin rejects'), 'sp-admin')).resolves.toMatchObject({ status: 'rejected' });

      // The workspace arm is for audience rows only.
      const publishRow = { approvalId: 'appr-sp-publish', tenantId: two.tenantId, orgId: two.account, kind: 'campaign-spend', spendKind: 'publish', status: 'pending' } as unknown as PendingApproval;
      await expect(assertApprovalEligibility(two.tenantId, actor('sp-admin'), publishRow, { outcome: 'approved' })).rejects.toMatchObject(noRight);

      // Both rights again, the spend right through the account's own client.
      const seat = await agency({ subject: 'sp-both', roles: ['editor'], at: 'root' }, { subject: 'sp-both', roles: ['admin'], at: 'account' });
      const c = await seat.ask('Client seat');
      await expect(seat.claim(c, 'sp-owner')).rejects.toMatchObject(self);
      await expect(seat.claim(c, 'sp-both')).resolves.toMatchObject({ status: 'approved' });

      // The right in another client only: refused, and not another approver.
      const away = await agency({ subject: 'sp-away', roles: ['editor'], at: 'root' }, { subject: 'sp-away', roles: ['admin'], at: 'other' });
      const d = await away.ask('Other client');
      await expect(away.claim(d, 'sp-away')).rejects.toMatchObject(noRight);
      await expect(away.reject(d, 'sp-away')).rejects.toMatchObject(noRight);
      await expect(away.claim(d, 'sp-owner')).resolves.toMatchObject({ status: 'approved' });
    });

    it('with a spender asked for and no workspace root, the right in another client is still refused', async () => {
      const t = 'adr1022-ads-seam-spender';
      const account = (await createOrg({ tenantId: t, createdBy: 'nr-owner', name: 'Account client', ownerSubject: 'nr-owner' })).orgId;
      const other = (await createOrg({ tenantId: t, createdBy: 'nr-owner', name: 'Other client', ownerSubject: 'nr-founder' })).orgId;
      await createMember({ tenantId: t, orgId: other, subject: 'nr-away', displayName: 'Away', roles: ['admin'] });
      await saveConnectorSettings(t, account, 'meta', { syncScope: 'account', adAccountIds: [B_SETTINGS] });
      await setGovernancePolicy(t, { adSpend: { requireSpender: true } }, 'test');
      const stamp = stampCampaignRun((await ensureDraftCampaign(t, await createBrief(t, account, 'nr-owner', { name: 'B', channels: [{ type: 'email_sequence', enabled: true, config: {} }] }), 'nr-owner')).campaign, { role: 'optimizer' });
      const r = await (await runAdapter(t, { campaignOrchestration: stamp }, 'nr-owner')).syncAudience(upload(B_SETTINGS, 'No root'));
      if (r.outcome !== 'requires_approval') throw new Error(JSON.stringify(r));
      expect((await getApproval(r.approvalId))?.orgId).toBe(account);
      const claim = (who: string) => claimApproval({ storage, hostSuite }, { tenantId: t, decider: actor(who) }, r.approvalId);
      await expect(claim('nr-away')).rejects.toMatchObject({ httpStatus: 403, details: { reason: 'spender_required' } });
      await expect(claim('nr-owner')).resolves.toMatchObject({ status: 'approved' });
    });
  });
});
