/**
 * ADR 1185, correction 2026-12-03 — the scope of every storage method that
 * touches a table row-level security can be enforced on.
 *
 * WHY IT EXISTS. Enforcement needs each statement to carry a tenant or a named
 * host reason. Most `Storage` methods take no tenant (ADR 1185 D7), so the
 * scope is declared here, once per method, and `rlsEnforce.ts` applies it to
 * every statement the call issues. This file is also the static half of the
 * enforce entry bar: a method on a tenant table is CLASSIFIED (an entry below),
 * or listed in `RLS_UNCLASSIFIED_METHODS`, or CI fails
 * (`test/adr1185-storage-scope-map.test.ts`, which reads the adapter's SQL and
 * compares the tables it finds with the ones declared here).
 *
 * THE THREE SCOPES.
 *  - `AMBIENT` — the method is keyed by an id (a run, a session). It runs as
 *    whoever calls it: the request's tenant, the run's tenant in the executor, or
 *    a worker's host job. Another tenant's id therefore finds nothing.
 *  - `tenantArg` — the method names its tenant. That tenant is bound. If it is
 *    not the request's own tenant, and the caller is not in a host scope, the
 *    call is a mismatch: counted in rehearsal, refused under enforcement.
 *  - `host(reason)` — the method reads or writes across tenants by design (a
 *    sweep, a drain, the fold). It always runs under the host marker, with the
 *    reason as its job name, whoever calls it. Every reason is listed here and
 *    nowhere else, so the set of cross-tenant statements is this file's diff.
 *
 * `tables` is what the adapter's SQL for the method names (checked by the
 * test). `'every-tenant-table'` is for a method that builds table names at run
 * time (teardown, the fold, the conversions): it counts for every table.
 *
 * NOT CLASSIFIED YET: methods that touch only tables outside rollout group 1.
 * They are in `RLS_UNCLASSIFIED_METHODS` with their tables, and a table with
 * an unclassified method is never ready to enforce.
 */
import type { Storage } from './storage.js';

type MethodArgs<K extends keyof Storage> = Storage[K] extends (...args: infer A) => unknown ? A : never;
type TenantPick = (args: readonly unknown[]) => string | undefined;

export type StorageScopeDecl =
  | { readonly kind: 'ambient' }
  | { readonly kind: 'tenant-arg'; readonly tenant: TenantPick }
  | { readonly kind: 'host'; readonly reason: string; readonly tenant?: TenantPick };

export interface StorageMethodScopeEntry {
  readonly scope: StorageScopeDecl;
  readonly tables: readonly string[] | 'every-tenant-table';
  readonly why: string;
}

const AMBIENT: StorageScopeDecl = { kind: 'ambient' };

/** A typed read of the method's own arguments. `_method` exists only to fix `K`. */
function tenantOf<K extends keyof Storage>(_method: K, pick: (...args: MethodArgs<K>) => string | undefined): TenantPick {
  return (args) => {
    // A caller that passes a malformed argument gets the method's own error, not one from here.
    let t: unknown;
    try { t = Reflect.apply(pick, undefined, args); } catch { t = undefined; }
    return typeof t === 'string' && t.length > 0 ? t : undefined;
  };
}

function tenantArg<K extends keyof Storage>(method: K, pick: (...args: MethodArgs<K>) => string | undefined): StorageScopeDecl {
  return { kind: 'tenant-arg', tenant: tenantOf(method, pick) };
}

function host(reason: string, tenant?: TenantPick): StorageScopeDecl {
  return tenant ? { kind: 'host', reason, tenant } : { kind: 'host', reason };
}

export const STORAGE_METHOD_SCOPE: Readonly<Partial<Record<keyof Storage, StorageMethodScopeEntry>>> = Object.freeze({
  insertRun: { scope: tenantArg('insertRun', (run) => run.tenantId), tables: ['dispatch_outbox', 'idempotent_response', 'runs'], why: 'The run record names its tenant.' },
  getRun: { scope: AMBIENT, tables: ['runs'], why: 'By run id; the caller acts for the run\'s tenant (request, executor) or is a host job.' },
  getRunsByIds: { scope: AMBIENT, tables: ['runs'], why: 'By run ids, as getRun.' },
  updateRun: { scope: AMBIENT, tables: ['runs'], why: 'By run id, as getRun.' },
  mergeRunMetadata: { scope: AMBIENT, tables: ['runs'], why: 'By run id, as getRun.' },
  listRuns: { scope: tenantArg('listRuns', (filter) => filter.tenantId), tables: ['runs'], why: 'With a tenantId it filters to that tenant. With none its SQL has no tenant filter and lists every tenant\'s runs: that is for host callers, and the run-list route refuses a tenant-less caller that is not one (#6611, hostRunListTenantFilter). Bound, a tenant-less call reads as its ambient scope.' },
  listRunSummaries: { scope: tenantArg('listRunSummaries', (filter) => filter.tenantId), tables: ['runs'], why: 'Filtered by tenant.' },
  countActiveRunsByNode: { scope: tenantArg('countActiveRunsByNode', (filter) => filter.tenantId), tables: ['runs'], why: 'ADR 1254 — one workflow\'s non-terminal runs of ONE tenant, counted per node; the SQL filters on tenant_id.' },
  listRunsByParent: { scope: AMBIENT, tables: ['runs'], why: 'By parent run id; children share the parent\'s tenant.' },
  hasRunForWorkflow: { scope: host('workflow-in-use-check'), tables: ['runs'], why: 'Host-wide by design: a workflow definition is stored once per id with no tenant in its key (wfreg:<id>), so the delete guard and the retention GC must see every tenant\'s runs of that shared id, or one tenant\'s delete would remove the definition another tenant\'s run history (replay, :fork) depends on. It reveals only that a definition the caller already owns is in use (#6611).' },
  listRunsPastRemoval: { scope: host('run-removal-sweep'), tables: ['runs'], why: 'The removal sweeper reads every tenant\'s expired runs.' },
  clearRunRemoval: { scope: AMBIENT, tables: ['runs'], why: 'By run id, as getRun.' },
  listRunIdsWithLiveDependents: { scope: host('run-removal-sweep'), tables: ['runs'], why: 'The removal sweeper checks dependents across tenants.' },
  listTenantActivity: { scope: host('tenant-activity-report'), tables: ['chat_sessions', 'runs'], why: 'Reads every tenant under a prefix (the anonymous-tenant report and sweep).' },
  listHostExtTenantActivity: { scope: host('tenant-activity-report'), tables: ['chat_sessions', 'host_ext_kv'], why: 'As listTenantActivity, over the feature store.' },
  appendEvent: { scope: AMBIENT, tables: ['analytics_event_outbox', 'events', 'runs'], why: 'By run id; the event log write of the run\'s own tenant.' },
  appendEventsBatch: { scope: AMBIENT, tables: ['analytics_event_outbox', 'events', 'runs'], why: 'By run id, as appendEvent.' },
  insertInterrupt: { scope: AMBIENT, tables: ['interrupts', 'runs'], why: 'By run id; the tenant is copied from the run row.' },
  listOpenInterruptsForTenant: { scope: tenantArg('listOpenInterruptsForTenant', (tenantId) => tenantId), tables: ['interrupts', 'runs'], why: 'Named tenant.' },
  getWorkspaceFile: { scope: tenantArg('getWorkspaceFile', (tenantId) => tenantId), tables: ['workspace_files'], why: 'Named tenant.' },
  listWorkspaceFiles: { scope: tenantArg('listWorkspaceFiles', (tenantId) => tenantId), tables: ['workspace_files'], why: 'Named tenant.' },
  putWorkspaceFile: { scope: tenantArg('putWorkspaceFile', (input) => input.tenantId), tables: ['workspace_files'], why: 'Named tenant.' },
  deleteWorkspaceFile: { scope: tenantArg('deleteWorkspaceFile', (tenantId) => tenantId), tables: ['workspace_files'], why: 'Named tenant.' },
  claimIdempotentResponse: { scope: tenantArg('claimIdempotentResponse', (input) => input.tenantId), tables: ['idempotent_response'], why: 'The idempotency ledger is keyed by tenant.' },
  completeIdempotentResponse: { scope: tenantArg('completeIdempotentResponse', (input) => input.tenantId), tables: ['idempotent_response'], why: 'As claimIdempotentResponse.' },
  releaseIdempotentResponse: { scope: tenantArg('releaseIdempotentResponse', (input) => input.tenantId), tables: ['idempotent_response'], why: 'As claimIdempotentResponse.' },
  pruneIdempotentResponses: { scope: host('idempotency-prune'), tables: ['idempotent_response'], why: 'Retention prune of every tenant\'s expired ledger rows.' },
  countAdmissionHolding: { scope: host('run-admission-count'), tables: ['runs'], why: 'The admission limit counts held runs across the host, not one tenant\'s.' },
  backfillRunChildrenTenant: { scope: host('tenant-key-conversion'), tables: 'every-tenant-table', why: 'ADR 1165 conversion: stamps child rows from their runs, every tenant.' },
  backfillParentTenant: { scope: host('tenant-key-conversion'), tables: 'every-tenant-table', why: 'ADR 1185 ISO-9 conversion, every tenant.' },
  countRowsMissingTenant: { scope: host('tenant-key-conversion'), tables: 'every-tenant-table', why: 'Counts unstamped rows across tenants (Data Health, conversions).' },
  putInvocation: { scope: AMBIENT, tables: ['invocation_log', 'runs'], why: 'By run id; the tenant is copied from the run row.' },
  claimInvocation: { scope: AMBIENT, tables: ['invocation_claim', 'runs'], why: 'By run id; the tenant is copied from the run row.' },
  appendEffectEscape: { scope: AMBIENT, tables: ['effect_escape_ledger', 'runs'], why: 'By run id; the tenant is copied from the run row.' },
  deleteRun: { scope: AMBIENT, tables: ['agent_run_activity', 'annotations', 'dispatch_outbox', 'effect_escape_ledger', 'events', 'host_ext_kv', 'interrupts', 'invocation_claim', 'invocation_log', 'notifications', 'runs'], why: 'By run id; the route checks ownership first, the sweeper is a host job.' },
  setRunDispatchLease: { scope: AMBIENT, tables: ['runs'], why: 'By run id; the dispatcher (a host job) or the run\'s own executor.' },
  claimRunExecution: { scope: AMBIENT, tables: ['runs'], why: 'By run id, as setRunDispatchLease.' },
  renewRunDispatchLeaseIfOwner: { scope: AMBIENT, tables: ['runs'], why: 'By run id, as setRunDispatchLease.' },
  claimOrphanedRuns: { scope: host('run-dispatch-recovery'), tables: ['runs'], why: 'Claims stalled runs of every tenant.' },
  claimDispatchOutbox: { scope: host('dispatch-outbox-drain'), tables: ['dispatch_outbox'], why: 'Drains the dispatch outbox across tenants.' },
  getDispatchOutbox: { scope: AMBIENT, tables: ['dispatch_outbox'], why: 'By run id.' },
  completeDispatchOutbox: { scope: AMBIENT, tables: ['dispatch_outbox'], why: 'By run id; only the dispatch sweeper calls it (runDispatchSweeper), under its host job.' },
  rescheduleDispatchOutbox: { scope: AMBIENT, tables: ['dispatch_outbox'], why: 'By run id; only the dispatch sweeper calls it (runDispatchSweeper), under its host job.' },
  dispatchOutboxStats: { scope: host('dispatch-outbox-stats'), tables: ['dispatch_outbox'], why: 'Host-wide queue depth (readiness, Data Health).' },
  listDispatchOutbox: { scope: host('dispatch-outbox-admin'), tables: ['dispatch_outbox'], why: 'The operator\'s dead-letter list, every tenant.' },
  redriveDispatchOutbox: { scope: host('dispatch-outbox-admin'), tables: ['dispatch_outbox'], why: 'The operator\'s redrive of one dead row, any tenant.' },
  pruneTerminalRuns: { scope: host('retention-prune'), tables: ['agent_run_activity', 'annotations', 'dispatch_outbox', 'effect_escape_ledger', 'events', 'host_ext_kv', 'interrupts', 'invocation_claim', 'invocation_log', 'notifications', 'runs'], why: 'Retention prune across tenants (ADR 1189 names the same job). ADR 1222 D1: it deletes the run-child tables through the one list, each by a literal statement (`RUN_CHILD_DELETE_SQL`), so the scan sees fixed tables again; before that a `DELETE FROM ${child}` loop made it dynamic.' },
  walkRunChildRuns: { scope: host('run-child-integrity-gauge'), tables: 'every-tenant-table', why: 'ADR 1222 D2: the nightly run-child orphan gauge walks each child table\'s distinct run ids across tenants (ids only). The table name is a checked RUN_CHILD_TABLES constant.' },
  countPrunableEngineRows: { scope: host('retention-prune'), tables: ['runs', 'webhook_deliveries'], why: 'Counts prunable rows across tenants.' },
  deleteAllTenantData: { scope: host('tenant-teardown', tenantOf('deleteAllTenantData', (tenantId) => tenantId)), tables: 'every-tenant-table', why: 'Tenant teardown; a host job that carries its tenant (ADR 1189).' },
  reassignTenant: { scope: host('tenant-fold'), tables: 'every-tenant-table', why: 'The sign-in fold names both tenants (ADR 1185 D2a).' },
  listChatSessions: { scope: tenantArg('listChatSessions', (tenantId) => tenantId), tables: ['chat_sessions'], why: 'Named tenant.' },
  createChatSession: { scope: tenantArg('createChatSession', (record) => record.tenantId), tables: ['chat_sessions'], why: 'The session record names its tenant.' },
  getChatSession: { scope: tenantArg('getChatSession', (tenantId) => tenantId), tables: ['chat_sessions'], why: 'Named tenant.' },
  updateChatSession: { scope: tenantArg('updateChatSession', (tenantId) => tenantId), tables: ['chat_sessions'], why: 'Named tenant.' },
  casChatSessionTitle: { scope: tenantArg('casChatSessionTitle', (tenantId) => tenantId), tables: ['chat_sessions'], why: 'Named tenant.' },
  claimChatSessionTitleSource: { scope: tenantArg('claimChatSessionTitleSource', (tenantId) => tenantId), tables: ['chat_sessions'], why: 'Named tenant.' },
  deleteChatSession: { scope: tenantArg('deleteChatSession', (tenantId) => tenantId), tables: ['chat_sessions'], why: 'Named tenant.' },
  appendChatMessage: { scope: AMBIENT, tables: ['chat_messages', 'chat_sessions'], why: 'By session id; the tenant is copied from the session row.' },
  redactChatMessagesByAuthor: { scope: tenantArg('redactChatMessagesByAuthor', (tenantId) => tenantId), tables: ['chat_messages', 'chat_sessions'], why: 'Named tenant.' },
  listChatMessagesByAuthor: { scope: tenantArg('listChatMessagesByAuthor', (tenantId) => tenantId), tables: ['chat_messages', 'chat_sessions'], why: 'Named tenant.' },
  deleteOrphanAgentRunActivity: { scope: host('agent-activity-orphan-sweep'), tables: ['agent_run_activity', 'runs'], why: 'Deletes activity rows whose run is gone, every tenant.' },
  listNotificationRetentionCandidates: { scope: host('notification-retention'), tables: ['notifications'], why: 'ADR 0566 retention sweep: reads every tenant\'s inbox rows past the age window or over the per-recipient cap, skipping the held tenants it names. Only `pruneNotificationRetention` and its dry-run twin call it, on the retention tick.' },
  deleteNotificationsForRetention: { scope: host('notification-retention'), tables: ['notifications'], why: 'ADR 0566 retention sweep: deletes the ids the candidate read returned, re-checking the age or status guard at delete time. Its one call site is `pruneNotificationRetention` (destructive-lane census).' },
  listAgentRunActivity: { scope: tenantArg('listAgentRunActivity', (filter) => filter.tenantId), tables: ['agent_run_activity', 'runs'], why: 'Filtered by tenant.' },
});

/** The host reasons above, for the ratchet and Data Health. */
export function storageHostReasons(): string[] {
  const out = new Set<string>();
  for (const e of Object.values(STORAGE_METHOD_SCOPE)) if (e.scope.kind === 'host') out.add(e.scope.reason);
  return [...out].sort();
}

/**
 * Methods on a tenant table with NO scope declared, and the tables each names.
 * Shrink-only: the test fails when a method here gains an entry above and stays
 * listed, when a listed method is gone, or when a method on a tenant table is in
 * neither place. Every table here is outside rollout group 1.
 */
export const RLS_UNCLASSIFIED_METHODS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  appendAnalyticsOutbox: ['analytics_event_outbox'],
  listPendingAnalyticsOutbox: ['analytics_event_outbox'],
  markAnalyticsOutboxExported: ['analytics_event_outbox'],
  analyticsOutboxBacklog: ['analytics_event_outbox'],
  deleteAnalyticsOutboxForTenant: ['analytics_event_outbox'],
  hasPendingAnalyticsOutbox: ['analytics_event_outbox'],
  analyticsOutboxTenantsPresent: ['analytics_event_outbox'],
  analyticsOutboxHasTenant: ['analytics_event_outbox'],
  pruneExportedAnalyticsOutbox: ['analytics_event_outbox'],
  listEvents: ['events'],
  findFirstEventByPayload: ['events'],
  getMaxSequence: ['events'],
  getInterrupt: ['interrupts'],
  getInterruptByToken: ['interrupts'],
  getInterruptByNode: ['interrupts'],
  getResolvedInterruptByKey: ['interrupts'],
  resolveInterrupt: ['interrupts'],
  listOpenInterrupts: ['interrupts'],
  listOpenInterruptsAll: ['interrupts'],
  insertWebhook: ['webhooks'],
  rotateWebhookSecret: ['webhooks'],
  retireExpiredWebhookSecrets: ['webhooks'],
  blankTerminalDeliverySecrets: ['webhook_deliveries'],
  getWebhook: ['webhooks'],
  deleteWebhook: ['webhook_deliveries', 'webhooks'],
  listWebhooks: ['webhooks'],
  enqueueWebhookDelivery: ['webhook_deliveries', 'webhooks'],
  claimDueWebhookDeliveries: ['webhook_deliveries'],
  markWebhookDeliveryDelivered: ['webhook_deliveries'],
  rescheduleWebhookDelivery: ['webhook_deliveries'],
  listWebhookDeliveries: ['webhook_deliveries'],
  retryWebhookDelivery: ['webhook_deliveries'],
  countAuditRows: ['audit_log'],
  backfillAuditTenant: ['audit_log'],
  appendAudit: ['audit_log'],
  listAudit: ['audit_log'],
  getInvocation: ['invocation_log'],
  getInvocationLlmCacheKey: ['invocation_log'],
  getLatestInvocation: ['invocation_log'],
  releaseInvocationClaim: ['invocation_claim'],
  listRunEffects: ['invocation_log'],
  listEffectEscapes: ['effect_escape_ledger'],
  runLogClosedBy: ['events'],
  insertAnnotation: ['annotations'],
  listAnnotations: ['annotations'],
  pruneWebhookDeliveries: ['webhook_deliveries'],
  incrementManagedUsage: ['managed_provider_usage'],
  deleteManagedUsageForTenant: ['managed_provider_usage'],
  sumManagedUsageForTenant: ['managed_provider_usage'],
  getManagedUsage: ['managed_provider_usage'],
  deleteMediaUsageForTenant: ['media_provider_usage'],
  incrementMediaUsage: ['media_provider_usage'],
  listUsageForBucket: ['managed_provider_usage', 'media_provider_usage'],
  getMediaUsage: ['media_provider_usage'],
  incrementByokChatUsage: ['byok_chat_usage'],
  getByokChatUsage: ['byok_chat_usage'],
  countChatSessionMessages: ['chat_messages'],
  searchChatMessages: ['chat_messages'],
  listChatSessionMessages: ['chat_messages'],
  updateChatMessageContent: ['chat_messages'],
  getChatMessageAuthor: ['chat_messages'],
  getChatMessage: ['chat_messages'],
  insertNotification: ['notifications'],
  listNotifications: ['notifications'],
  getNotification: ['notifications'],
  updateNotificationStatus: ['notifications'],
  resolveRequestNotifications: ['notifications'],
  listUnstampedRequestRows: ['notifications'],
  resolveRequestNotificationsOfKind: ['notifications'],
  markAllNotificationsRead: ['notifications'],
  deleteNotification: ['notifications'],
  deleteAllTenantNotifications: ['notifications'],
  deleteNotificationsForSubject: ['notifications'],
  listNotificationsForSubject: ['notifications'],
  insertPushSubscription: ['push_subscriptions'],
  listPushSubscriptions: ['push_subscriptions'],
  getPushSubscriptionByEndpoint: ['push_subscriptions'],
  deletePushSubscription: ['push_subscriptions'],
  deleteAllTenantPushSubscriptions: ['push_subscriptions'],
  insertUserAgent: ['user_agents'],
  listUserAgents: ['user_agents'],
  listAllUserAgents: ['user_agents'],
  getUserAgentAnyTenant: ['user_agents'],
  getUserAgent: ['user_agents'],
  deleteUserAgent: ['user_agents'],
  updateUserAgent: ['user_agents'],
  upsertRelayDevice: ['relay_devices'],
  activateRelayDevice: ['relay_devices'],
  touchRelayDeviceHeartbeat: ['relay_devices'],
  rotateRelayDeviceToken: ['relay_devices'],
  revokeRelayDevice: ['relay_devices'],
  getRelayDevice: ['relay_devices'],
  getRelayDeviceByTokenHash: ['relay_devices'],
  listRelayDevices: ['relay_devices'],
  consumeRunBudget: ['run_budget'],
  pruneRunBudget: ['run_budget'],
  recordAgentRunAttribution: ['agent_run_activity'],
  enqueueRelayOutbound: ['relay_devices', 'relay_outbound'],
  listRelayOutbound: ['relay_outbound'],
  ackRelayOutbound: ['relay_outbound'],
  deleteRelayOutbound: ['relay_outbound'],
  pruneRelayOutbound: ['relay_devices', 'relay_outbound'],
  upsertMessagingConnector: ['messaging_connectors'],
  getMessagingConnector: ['messaging_connectors'],
  listMessagingConnectors: ['messaging_connectors'],
  upsertMessagingSession: ['messaging_sessions'],
  getMessagingSession: ['messaging_sessions'],
  listMessagingSessions: ['messaging_sessions'],
  deleteMessagingSession: ['messaging_sessions'],
  upsertMessagingPolicy: ['messaging_policies'],
  getMessagingPolicy: ['messaging_policies'],
  upsertMessagingRoutingRule: ['messaging_routing_rules'],
  listMessagingRoutingRules: ['messaging_routing_rules'],
  deleteMessagingRoutingRule: ['messaging_routing_rules'],
  upsertMessagingIdentity: ['messaging_identities'],
  getMessagingIdentity: ['messaging_identities'],
  listMessagingIdentities: ['messaging_identities'],
  deleteMessagingIdentity: ['messaging_identities'],
  appendDeliveryLog: ['messaging_delivery_log'],
  listDeliveryLog: ['messaging_delivery_log'],
  pruneDeliveryLog: ['messaging_delivery_log'],
  deleteDeliveryLogForConversation: ['messaging_delivery_log'],
  deleteDeliveryLogForRelay: ['messaging_delivery_log'],
  appendMessagingTurn: ['messaging_turns'],
  listMessagingTurns: ['messaging_turns'],
  appendMessagingPairing: ['messaging_pairings'],
  getMessagingPairingByCode: ['messaging_pairings'],
  listMessagingPairings: ['messaging_pairings'],
  deleteMessagingPairing: ['messaging_pairings'],
  addMessagingAllowlist: ['messaging_allowlist'],
  getMessagingAllowlist: ['messaging_allowlist'],
  listMessagingAllowlist: ['messaging_allowlist'],
  deleteMessagingAllowlist: ['messaging_allowlist'],
  kvGet: ['host_ext_kv'],
  kvSet: ['host_ext_kv'],
  kvList: ['host_ext_kv'],
  kvListPage: ['host_ext_kv'],
  surfaceRowStats: ['host_ext_kv'],
  kvListUnstamped: ['host_ext_kv'],
  kvStampBatch: ['host_ext_kv'],
  kvCountUnstamped: ['host_ext_kv'],
  kvListWithoutJsonCopy: ['host_ext_kv'],
  kvCountJsonCopyTooLarge: ['host_ext_kv'],
  kvFillJsonCopyBatch: ['host_ext_kv'],
  kvCountWithoutJsonCopy: ['host_ext_kv'],
  kvCountOlderThan: ['host_ext_kv'],
  kvCount: ['host_ext_kv'],
  kvListContaining: ['host_ext_kv'],
  kvScanContaining: ['host_ext_kv'],
  kvDelete: ['host_ext_kv'],
  kvCompareAndDelete: ['host_ext_kv'],
  kvCompareAndSwap: ['host_ext_kv'],
  kvFenced: ['host_ext_kv'],
});

/**
 * Classified methods whose CALLERS have not been shown to carry a scope under
 * enforcement on a real Postgres in CI. That is: every method neither live file
 * ran, AND (ADR 1235 B1, RLS-1) every `ambient` method the route replay
 * (`adr1185-enforce-replay-postgres-live`) did not reach. A direct call
 * (`adr1185-enforce-postgres-live`) proves the method's SQL under the policy,
 * not its callers, and an ambient method's caller with no scope or the wrong
 * one is exactly what enforcement turns into a refused call or a silent no-op.
 * `test/adr1185-storage-scope-map.test.ts` pins this list to the two coverage
 * lists (`test/helpers/rlsReplayCoverage.ts`), so it cannot be emptied by hand.
 * A table with a method here is not ready to enforce on any install: no install
 * can measure this, so the build carries the answer.
 *
 * EMPTY since the run-lifecycle scenario ADR 1235 B1 calls for was written
 * (`test/helpers/rlsRunLifecycleScenario.ts`, run by the enforced replay). It
 * drove the eleven ambient run-table methods that were here (appendEffectEscape,
 * appendEventsBatch, claimInvocation, clearRunRemoval, completeDispatchOutbox,
 * deleteRun, getRunsByIds, putInvocation, renewRunDispatchLeaseIfOwner,
 * rescheduleDispatchOutbox, setRunDispatchLease) through their real callers
 * under enforcement, with zero refusals and each step's effect checked. A
 * method added to the map that neither live file reaches lands here again, and
 * the scope-map test says so.
 */
//
// countActiveRunsByNode (ADR 1254) was on this list briefly. The enforced
// replay reaches it through GET /workflows/:id/population with no refusal, so
// it is in RLS_ROUTE_REPLAYED.
//
// deleteNotificationsForRetention and listNotificationRetentionCandidates (ADR
// 0566) are new and host-scoped, on `notifications` (rollout group 3), and
// neither live file runs them yet.
export const RLS_REPLAY_UNCOVERED_METHODS: readonly string[] = Object.freeze(['deleteNotificationsForRetention', 'listNotificationRetentionCandidates']);

/**
 * ADR 1235 B1's overturn — ambient methods with NO caller in `src/` outside the
 * storage adapters, each with why. A method nothing calls cannot be called
 * without a scope, so it does not block its tables. The scope-map test greps
 * `src/` and fails the moment a caller appears: the entry must then go, and the
 * method is uncovered until the replay reaches it.
 */
export const RLS_CALLER_EXEMPT: Readonly<Record<string, string>> = Object.freeze({
  getDispatchOutbox: 'no caller outside the storage adapters (the dispatcher reads rows through claimDispatchOutbox, a host job)',
});
