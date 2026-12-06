/**
 * Grade-data (ADR 1169 RI-9 / RI-10): the orphaned rows the catalog declarations
 * exposed, each now removed by an existing lifecycle seam.
 *
 *  1. `autonomy:veto` — a deleted campaign takes its veto windows (campaign seam).
 *  2. `autonomy:creative-review` — a deleted media asset takes its review index
 *     rows (media-asset seam).
 *  3. `autonomy:approval-waiter` — a waiter whose run is gone or terminal ages out
 *     (default-window sweep); a waiter whose run still waits is kept.
 *  4. `channel-ingress:thread` / `:conversation` — a deleted conversation takes its
 *     thread mapping (conversation seam, through `deleteConversationCompletely`).
 *  5. `claude-code:task` — a finished task of a finished run ages out.
 *  6. `claude-code:terminal` — exited sessions and stale offline sessions age out.
 *  7. webinars — `deleteMarketingEvent` takes its form bindings, queued pushes and
 *     sync-state row.
 *  8. `triggerbridge:delivery` — attempts carry their tenant and age out at 30 days,
 *     except for a tenant under legal hold.
 *
 * Every case also asserts what must NOT be deleted (another campaign, asset,
 * conversation, tenant, a live run), so an over-wide delete is red too.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import { fireCampaignDeleted } from '../src/host/campaignLifecycle.js';
import { fireMediaAssetDeleted } from '../src/host/mediaAssetLifecycle.js';
import { getVeto, openVetoWindow } from '../src/host/autonomyPolicy/veto.js';
import { __getCreativeReviewBindingForTest, __putCreativeReviewBindingForTest } from '../src/features/campaign-orchestration/creativeReview.js';
import { approvalWaiterRunIds, recordApprovalWaiter, sweepOrphanedApprovalWaiters } from '../src/host/autonomyPolicy/waiters.js';
import {
  createThreadOnce, getThread, isChannelConversation, markChannelConversation, recordSenderInThread,
  registerChannelConversationCascade, channelIngressStores,
} from '../src/features/channel-ingress/stores.js';
import { deleteConversationCompletely } from '../src/host/conversationCascade.js';
import { __getTaskForTest, __putTaskForTest, sweepAgedClaudeCodeTasks, type TaskRecord } from '../src/features/claude-code/tasks.js';
import { __putTerminalSessionForTest, getTerminalSession, markPresent, sweepAgedTerminalSessions, type TerminalSessionRecord } from '../src/features/claude-code/terminalStore.js';
import { bindFormToEvent, deleteMarketingEvent, getFormBinding, upsertMarketingEvent } from '../src/features/webinars/entities/marketingEvent.js';
import { enqueuePendingPush, listPendingPushes } from '../src/features/webinars/pendingPush.js';
import { __hasWebinarSyncStateForTest, claimWebinarSync } from '../src/features/webinars/webinarSyncService.js';
import { deliver, listDeliveries, registerSubscription } from '../src/host/triggerBridgeService.js';
import { __runKvAgeOutOnce } from '../src/host/kvAgeOut.js';
import { clearRetentionHold, setRetentionHold } from '../src/host/retentionHold.js';
import { runDefaultWindowSweeps } from '../src/host/retentionPurger.js';
import { ACTION_CLASSES } from '../src/host/autonomyPolicy/types.js';

const DAY = 86_400_000;
let storage: Storage;
beforeAll(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });

const run = (runId: string, tenantId: string, status: RunRecord['status']): RunRecord => {
  const at = new Date().toISOString();
  return { runId, workflowId: 'wf-test', tenantId, status, inputs: {}, metadata: {}, configurable: {}, createdAt: at, updatedAt: at };
};

describe('ADR 1169 RI-9 / RI-10 orphan cascades', () => {
  it('1. a deleted campaign takes its veto windows, and nothing else', async () => {
    const open = (tenantId: string, campaignId: string | undefined, runId: string) => openVetoWindow({
      tenantId, ...(campaignId ? { campaignId } : {}), runId, gateKey: 'g', actionClass: ACTION_CLASSES[0], ruleId: 'r',
      notify: { channels: [], digest: 'immediate' }, windowMs: 60_000,
    });
    const a = (await open('vt1', 'c1', 'run-a')).record;
    const b = (await open('vt1', 'c1', 'run-b')).record;
    const other = (await open('vt1', 'c2', 'run-c')).record;
    const none = (await open('vt1', undefined, 'run-d')).record;
    const foreign = (await open('vt2', 'c1', 'run-a')).record;

    await fireCampaignDeleted({ tenantId: 'vt1', orgId: 'o1', campaignId: 'c1' });

    expect(await getVeto('vt1', 'c1', a.vetoId)).toBeNull();
    expect(await getVeto('vt1', 'c1', b.vetoId)).toBeNull();
    expect(await getVeto('vt1', 'c2', other.vetoId)).not.toBeNull();
    expect(await getVeto('vt1', undefined, none.vetoId)).not.toBeNull();
    expect(await getVeto('vt2', 'c1', foreign.vetoId)).not.toBeNull();
  });

  it('2. a deleted media asset takes its creative-review bindings, and nothing else', async () => {
    const put = (key: string, tenantId: string, orgId: string, assetId: string) =>
      __putCreativeReviewBindingForTest({ key, tenantId, orgId, assetId, verdictId: `v-${key}`, approvalIds: [`appr-${key}`] });
    await put('cr-1', 'ct1', 'o1', 'asset-1');
    await put('cr-2', 'ct1', 'o1', 'asset-1');
    await put('cr-3', 'ct1', 'o1', 'asset-2');
    await put('cr-4', 'ct1', 'o2', 'asset-1');
    await put('cr-5', 'ct2', 'o1', 'asset-1');

    await fireMediaAssetDeleted({ tenantId: 'ct1', orgId: 'o1', assetId: 'asset-1' });

    expect(await __getCreativeReviewBindingForTest('cr-1')).toBeNull();
    expect(await __getCreativeReviewBindingForTest('cr-2')).toBeNull();
    for (const k of ['cr-3', 'cr-4', 'cr-5']) expect(await __getCreativeReviewBindingForTest(k)).not.toBeNull();
  });

  it('3. an approval waiter whose run is gone or finished ages out; a live run keeps its waiter', async () => {
    await storage.insertRun(run('aw-done', 'at1', 'completed'));
    await storage.insertRun(run('aw-live', 'at1', 'running'));
    await recordApprovalWaiter('at1', 'appr-1', 'aw-done');
    await recordApprovalWaiter('at1', 'appr-1', 'aw-live');
    await recordApprovalWaiter('at1', 'appr-1', 'aw-missing');

    // Too young: nothing goes even for a finished run (the admission gap).
    expect((await sweepOrphanedApprovalWaiters(storage, Date.now() + DAY)).deleted).toBe(0);
    expect((await approvalWaiterRunIds('at1', 'appr-1')).sort()).toEqual(['aw-done', 'aw-live', 'aw-missing']);

    // Held tenant: kept.
    await setRetentionHold('at1', 'litigation');
    expect((await sweepOrphanedApprovalWaiters(storage, Date.now() + 8 * DAY)).deleted).toBe(0);
    await clearRetentionHold('at1');

    expect((await sweepOrphanedApprovalWaiters(storage, Date.now() + 8 * DAY)).deleted).toBe(2);
    expect(await approvalWaiterRunIds('at1', 'appr-1')).toEqual(['aw-live']);
  });

  it('4. deleting a conversation deletes its channel thread mapping, and nothing else', async () => {
    registerChannelConversationCascade();
    const now = new Date().toISOString();
    for (const sid of ['ch-conv-1', 'ch-conv-2']) {
      await storage.createChatSession({ sessionId: sid, tenantId: 'ch1', title: sid, createdAt: now, updatedAt: now, messageCount: 0 });
    }
    const thread = (threadKey: string, tenantId: string, conversationId: string) => createThreadOnce({
      threadKey, tenantId, lane: { kind: 'connection', connectionId: 'conn-1', provider: 'telegram' }, chatId: `chat-${threadKey}`,
      conversationId, ownerUserId: 'u1', createdAt: now, updatedAt: now,
    });
    await thread('tk-1', 'ch1', 'ch-conv-1');
    await thread('tk-2', 'ch1', 'ch-conv-2');
    await thread('tk-3', 'ch2', 'ch-conv-1');
    await markChannelConversation('ch1', 'ch-conv-1', 'tk-1');
    await markChannelConversation('ch1', 'ch-conv-2', 'tk-2');
    await markChannelConversation('ch2', 'ch-conv-1', 'tk-3');
    await recordSenderInThread('ch1', 'lane', 'sender-a', 'tk-1');
    await recordSenderInThread('ch1', 'lane', 'sender-a', 'tk-2');

    expect(await deleteConversationCompletely(storage, 'ch1', 'ch-conv-1')).toBe(true);

    expect(await getThread('tk-1')).toBeNull();
    expect(await isChannelConversation('ch1', 'ch-conv-1')).toBe(false);
    const senderRows = await channelIngressStores.senderThreads.listForTenantIndexed('ch1');
    expect(senderRows.map((r) => r.threadKey)).toEqual(['tk-2']);
    expect(await getThread('tk-2')).not.toBeNull();
    expect(await isChannelConversation('ch1', 'ch-conv-2')).toBe(true);
    expect(await getThread('tk-3')).not.toBeNull();
    expect(await isChannelConversation('ch2', 'ch-conv-1')).toBe(true);
  });

  it('5. a finished Claude Code task of a finished run ages out; a live run keeps its claim', async () => {
    const old = new Date(Date.now() - 91 * DAY).toISOString();
    const task = (taskId: string, runId: string, status: TaskRecord['status'], createdAt = old): TaskRecord => ({
      taskId, tenantId: 'cc1', subject: 'u1', deviceId: 'd1', runId, nodeId: 'n', status, createdAt, deadlineAt: createdAt,
    });
    await storage.insertRun(run('cc-done', 'cc1', 'completed'));
    await storage.insertRun(run('cc-live', 'cc1', 'running'));
    await __putTaskForTest(task('cct-done', 'cc-done', 'completed'));
    await __putTaskForTest(task('cct-gone', 'cc-missing', 'failed'));
    await __putTaskForTest(task('cct-live', 'cc-live', 'completed'));
    await __putTaskForTest(task('cct-dispatched', 'cc-done', 'dispatched'));
    await __putTaskForTest(task('cct-young', 'cc-done', 'completed', new Date().toISOString()));

    expect((await sweepAgedClaudeCodeTasks(storage)).deleted).toBe(2);
    expect(await __getTaskForTest('cct-done')).toBeNull();
    expect(await __getTaskForTest('cct-gone')).toBeNull();
    for (const id of ['cct-live', 'cct-dispatched', 'cct-young']) expect(await __getTaskForTest(id)).not.toBeNull();
  });

  it('6. exited and stale offline terminal sessions age out; a recent or online one stays', async () => {
    const at = (days: number) => new Date(Date.now() - days * DAY).toISOString();
    const s = (sessionId: string, deviceId: string, status: TerminalSessionRecord['status'], updatedAt: string): TerminalSessionRecord => ({
      sessionId, deviceId, tenantId: 'tm1', subject: 'u1', status, createdAt: updatedAt, updatedAt, title: 't',
    });
    await __putTerminalSessionForTest(s('tm-exited-old', 'dev-off', 'exited', at(31)));
    await __putTerminalSessionForTest(s('tm-exited-new', 'dev-off', 'exited', at(5)));
    await __putTerminalSessionForTest(s('tm-stale-off', 'dev-off', 'running', at(91)));
    await __putTerminalSessionForTest(s('tm-stale-on', 'dev-on', 'running', at(91)));
    await __putTerminalSessionForTest(s('tm-running', 'dev-off', 'running', at(31)));
    await markPresent('dev-on', 'tm1', 'inst-1');

    expect((await sweepAgedTerminalSessions()).deleted).toBe(2);
    expect(await getTerminalSession('tm-exited-old')).toBeNull();
    expect(await getTerminalSession('tm-stale-off')).toBeNull();
    for (const id of ['tm-exited-new', 'tm-stale-on', 'tm-running']) expect(await getTerminalSession(id)).not.toBeNull();
  });

  it('7. deleting a webinar deletes its form bindings, queued pushes and sync state, and nothing else', async () => {
    const e1 = await upsertMarketingEvent({ tenantId: 'wb1', orgId: 'o1', provider: 'zoom', providerEventId: 'p1' });
    const e2 = await upsertMarketingEvent({ tenantId: 'wb1', orgId: 'o1', provider: 'zoom', providerEventId: 'p2' });
    await bindFormToEvent('wb1', 'o1', 'form-1', e1.eventId);
    await bindFormToEvent('wb1', 'o1', 'form-2', e2.eventId);
    await enqueuePendingPush({ tenantId: 'wb1', orgId: 'o1', eventId: e1.eventId, providerEventId: 'p1', email: 'a@example.com' });
    await enqueuePendingPush({ tenantId: 'wb1', orgId: 'o1', eventId: e2.eventId, providerEventId: 'p2', email: 'a@example.com' });
    await claimWebinarSync('wb1', 'o1', e1.eventId);
    await claimWebinarSync('wb1', 'o1', e2.eventId);

    expect(await deleteMarketingEvent('wb1', 'o1', e1.eventId)).toBe(true);

    expect(await getFormBinding('wb1', 'form-1')).toBeNull();
    expect((await listPendingPushes('wb1', 'o1')).map((r) => r.eventId)).toEqual([e2.eventId]);
    expect(await __hasWebinarSyncStateForTest('wb1', 'o1', e1.eventId)).toBe(false);
    expect(await getFormBinding('wb1', 'form-2')).not.toBeNull();
    expect(await __hasWebinarSyncStateForTest('wb1', 'o1', e2.eventId)).toBe(true);
  });

  it('8. trigger delivery attempts age out at 30 days, except under legal hold, and never expose the tenant', async () => {
    await registerSubscription({ subscriptionId: 'tgsub-ri10-a', tenantId: 'tb1', source: 'webhook' });
    await registerSubscription({ subscriptionId: 'tgsub-ri10-b', tenantId: 'tb2', source: 'webhook' });
    await deliver({ subscriptionId: 'tgsub-ri10-a', dedupKey: 'k-a', fire: async () => 'run-x' });
    await deliver({ subscriptionId: 'tgsub-ri10-b', dedupKey: 'k-b', fire: async () => 'run-y' });
    const [wire] = await listDeliveries('tgsub-ri10-a');
    expect(wire).toBeDefined();
    expect(Object.keys(wire ?? {})).not.toContain('tenantId');

    await __runKvAgeOutOnce(storage, new Date(Date.now() + 29 * DAY));
    expect(await listDeliveries('tgsub-ri10-a')).toHaveLength(1);

    await setRetentionHold('tb2', 'litigation');
    try {
      await __runKvAgeOutOnce(storage, new Date(Date.now() + 31 * DAY));
    } finally {
      await clearRetentionHold('tb2');
    }
    expect(await listDeliveries('tgsub-ri10-a')).toHaveLength(0);
    expect(await listDeliveries('tgsub-ri10-b')).toHaveLength(1);
  });

  it('8b. a legacy delivery row with no tenant is attributed via its subscription and kept under its tenant\'s hold', async () => {
    await registerSubscription({ subscriptionId: 'tgsub-ri10-legacy-held', tenantId: 'tb3', source: 'webhook' });
    await registerSubscription({ subscriptionId: 'tgsub-ri10-legacy-free', tenantId: 'tb4', source: 'webhook' });
    const at = new Date().toISOString();
    // Rows as written before RI-10: no tenantId field.
    const legacy = (deliveryId: string, subscriptionId: string) => storage.kvSet(
      `hostext:triggerbridge:delivery:${deliveryId}:1`,
      JSON.stringify({ deliveryId, subscriptionId, dedupKey: `k-${deliveryId}`, attempt: 1, outcome: 'delivered', runId: `run-${deliveryId}`, at }),
    );
    await legacy('dl-legacy-held', 'tgsub-ri10-legacy-held');
    await legacy('dl-legacy-free', 'tgsub-ri10-legacy-free');
    await legacy('dl-legacy-gone', 'tgsub-ri10-no-such-subscription');

    await setRetentionHold('tb3', 'litigation');
    try {
      await __runKvAgeOutOnce(storage, new Date(Date.now() + 31 * DAY));
    } finally {
      await clearRetentionHold('tb3');
    }
    // Held tenant's legacy row kept; an unheld tenant's swept; an underivable one kept (fail closed).
    expect(await storage.kvGet('hostext:triggerbridge:delivery:dl-legacy-held:1')).not.toBeNull();
    expect(await storage.kvGet('hostext:triggerbridge:delivery:dl-legacy-free:1')).toBeNull();
    expect(await storage.kvGet('hostext:triggerbridge:delivery:dl-legacy-gone:1')).not.toBeNull();

    // With no hold in force the legacy rows age out as before.
    await __runKvAgeOutOnce(storage, new Date(Date.now() + 31 * DAY));
    expect(await storage.kvGet('hostext:triggerbridge:delivery:dl-legacy-held:1')).toBeNull();
    expect(await storage.kvGet('hostext:triggerbridge:delivery:dl-legacy-gone:1')).toBeNull();
  });

  it('9. the two module-scope sweeps are registered on the default-on lane', async () => {
    const features = (await runDefaultWindowSweeps()).map((r) => r.feature);
    expect(features).toContain('autonomy-approval-waiters');
    expect(features).toContain('claude-code-terminal-sessions');
  });
});
