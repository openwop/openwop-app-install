/**
 * Storage ports: a partition of the `Storage` interface by domain
 * (ADR 1200 § SEC-5, phase P0).
 *
 * TYPES ONLY in effect. Nothing imports this file at runtime, no adapter or
 * caller changes, and `Storage` itself is untouched. It names the partition
 * the later phases build on:
 *
 * - ISO-5a/5c (ADR 1185 D7): each Postgres port gets one `scoped`/`host`
 *   executor, one port per PR.
 * - SEC-7: the method-complete contract suite keys its coverage ratchet on
 *   `STORAGE_PORT_METHODS`.
 * - DOC-8: a typed table is a port, not a second `Storage` (ADR 1203: the
 *   `tables` port).
 *
 * Every `Storage` member is in exactly one port. The type check at the end of
 * this file fails the build when a new `Storage` member is not mapped, and
 * `test/storage-ports.test.ts` fails on a member mapped twice or a name that
 * is not a member.
 *
 * Adding a `Storage` method: add its name to the one port whose tables it
 * reads or writes. A method that spans many domains for one tenant-wide
 * purpose (retention, hard delete, reassignment, backfills) goes in
 * `maintenance`.
 */
import type { Storage } from './storage.js';

export const STORAGE_PORT_METHODS = {
  /** `runs` rows: lifecycle, listing, removal stamps. */
  runs: [
    'insertRun', 'getRun', 'getRunsByIds', 'updateRun', 'mergeRunMetadata',
    'isRunMetadataFlagSet',
    'listRuns', 'listRunsCompletedBetween', 'listRunSummaries', 'listRunsByParent', 'listTenantActivity',
    'hasRunForWorkflow', 'countActiveRunsByNode', 'listRunsPastRemoval', 'listRunIdsWithLiveDependents',
    'clearRunRemoval', 'deleteRun', 'countAdmissionHolding',
  ],
  /** Run dispatch lease and the durable dispatch outbox (ADR 0551). */
  dispatch: [
    'setRunDispatchLease', 'claimRunExecution', 'renewRunDispatchLeaseIfOwner',
    'claimOrphanedRuns', 'claimDispatchOutbox', 'getDispatchOutbox',
    'completeDispatchOutbox', 'rescheduleDispatchOutbox', 'dispatchOutboxStats',
    'listDispatchOutbox', 'redriveDispatchOutbox',
  ],
  /** The run event log and RFC 0056 annotations. */
  events: [
    'appendEvent', 'appendEventsBatch', 'listEvents', 'runLogClosedBy',
    'findFirstEventByPayload', 'getMaxSequence', 'insertAnnotation',
    'listAnnotations',
  ],
  /** The analytics export outbox. */
  analyticsOutbox: [
    'appendAnalyticsOutbox', 'listPendingAnalyticsOutbox',
    'markAnalyticsOutboxExported', 'analyticsOutboxBacklog',
    'hasPendingAnalyticsOutbox', 'deleteAnalyticsOutboxForTenant',
    'listAnalyticsOutboxForSubject', 'deleteAnalyticsOutboxForSubject',
    'analyticsOutboxTenantsPresent', 'analyticsOutboxHasTenant',
    'pruneExportedAnalyticsOutbox',
  ],
  interrupts: [
    'insertInterrupt', 'getInterrupt', 'getInterruptByToken',
    'getInterruptByNode', 'getResolvedInterruptByKey', 'resolveInterrupt',
    'listOpenInterrupts', 'listOpenInterruptsAll', 'listOpenInterruptsForTenant',
  ],
  /** Webhook subscriptions and the delivery retry queue. */
  webhooks: [
    'insertWebhook', 'getWebhook', 'rotateWebhookSecret', 'setWebhookCreator',
    'listTenantsWithUnknownWebhookCreators',
    'retireExpiredWebhookSecrets', 'blankTerminalDeliverySecrets',
    'deleteWebhook', 'listWebhooks', 'enqueueWebhookDelivery',
    'claimDueWebhookDeliveries', 'markWebhookDeliveryDelivered',
    'rescheduleWebhookDelivery', 'listWebhookDeliveries', 'retryWebhookDelivery',
  ],
  /** Fire-once mutex and the HTTP idempotency ledger. */
  idempotency: [
    'claimOnce', 'putOnce', 'pruneOnceByPrefix', 'claimIdempotentResponse',
    'completeIdempotentResponse', 'releaseIdempotentResponse',
    'pruneIdempotentResponses',
  ],
  /** Engine-side invocation log, claims and effect escapes. */
  invocations: [
    'getInvocation', 'getLatestInvocation', 'putInvocation',
    'getInvocationLlmCacheKey', 'claimInvocation', 'releaseInvocationClaim',
    'appendEffectEscape', 'listEffectEscapes', 'listRunEffects',
  ],
  /** RFC 0059 agent workspace files. */
  workspace: [
    'getWorkspaceFile', 'listWorkspaceFiles', 'putWorkspaceFile',
    'deleteWorkspaceFile',
  ],
  /** ADR 1219 D3 — media bytes for installs with no object store. */
  mediaBytes: ['mediaBytesPut', 'mediaBytesGet', 'mediaBytesGetRange', 'mediaBytesDelete'],
  audit: ['appendAudit', 'listAudit', 'countAuditRows'],
  /** BYOK secrets, host-level and tenant-scoped (encrypted at rest). */
  secrets: [
    'upsertEncryptedSecret', 'getEncryptedSecret',
    'compareAndSwapEncryptedSecret', 'deleteSecret', 'listSecretRefs',
    'upsertTenantSecret', 'getTenantSecret', 'deleteTenantSecret',
    'listTenantSecretRefs', 'deleteAllTenantSecrets',
    'getTenantSecretWithExpiry', 'purgeExpiredTenantSecrets',
  ],
  /** Usage meters and the autonomous-run budget counter. */
  meters: [
    'incrementManagedUsage', 'getManagedUsage', 'sumManagedUsageForTenant',
    'deleteManagedUsageForTenant', 'listUsageForBucket', 'incrementMediaUsage',
    'getMediaUsage', 'deleteMediaUsageForTenant', 'incrementByokChatUsage',
    'getByokChatUsage', 'consumeRunBudget', 'pruneRunBudget',
  ],
  /** Chat sessions and messages. */
  chat: [
    'listChatSessions', 'createChatSession', 'getChatSession',
    'updateChatSession', 'casChatSessionTitle', 'claimChatSessionTitleSource',
    'deleteChatSession', 'listChatSessionMessages', 'countChatSessionMessages',
    'searchChatMessages', 'appendChatMessage', 'updateChatMessageContent',
    'redactChatMessagesByAuthor', 'listChatMessagesByAuthor',
    'getChatMessageAuthor', 'getChatMessage',
  ],
  /** Notifications and Web Push subscriptions. */
  notifications: [
    'insertNotification', 'listNotifications', 'getNotification',
    'updateNotificationStatus', 'markAllNotificationsRead',
    'resolveRequestNotifications', 'resolveRequestNotificationsOfKind',
    'listUnstampedRequestRows', 'deleteNotification',
    'deleteAllTenantNotifications', 'deleteNotificationsForSubject',
    'listNotificationsForSubject', 'listNotificationRetentionCandidates',
    'deleteNotificationsForRetention', 'insertPushSubscription',
    'listPushSubscriptions', 'getPushSubscriptionByEndpoint',
    'deletePushSubscription', 'deleteAllTenantPushSubscriptions',
  ],
  /** User-authored agents and the RFC 0086 agent run-activity index. */
  agents: [
    'insertUserAgent', 'listUserAgents', 'listAllUserAgents', 'getUserAgent',
    'getUserAgentAnyTenant', 'deleteUserAgent', 'updateUserAgent',
    'recordAgentRunAttribution', 'listAgentRunActivity',
    'deleteOrphanAgentRunActivity',
  ],
  /** The messaging relay gateway: devices, outbound queue, connectors,
   *  sessions, policies, routing, identities, delivery log, turns, pairing,
   *  allowlist. */
  messaging: [
    'upsertRelayDevice', 'getRelayDevice', 'getRelayDeviceByTokenHash',
    'listRelayDevices', 'activateRelayDevice', 'touchRelayDeviceHeartbeat',
    'rotateRelayDeviceToken', 'revokeRelayDevice', 'enqueueRelayOutbound',
    'listRelayOutbound', 'ackRelayOutbound', 'deleteRelayOutbound',
    'pruneRelayOutbound', 'upsertMessagingConnector', 'getMessagingConnector',
    'listMessagingConnectors', 'upsertMessagingSession', 'getMessagingSession',
    'listMessagingSessions', 'deleteMessagingSession', 'upsertMessagingPolicy',
    'getMessagingPolicy', 'upsertMessagingRoutingRule',
    'listMessagingRoutingRules', 'deleteMessagingRoutingRule',
    'upsertMessagingIdentity', 'getMessagingIdentity', 'listMessagingIdentities',
    'deleteMessagingIdentity', 'appendDeliveryLog', 'listDeliveryLog',
    'pruneDeliveryLog', 'deleteDeliveryLogForConversation',
    'deleteDeliveryLogForRelay', 'appendMessagingTurn', 'listMessagingTurns',
    'appendMessagingPairing', 'getMessagingPairingByCode',
    'listMessagingPairings', 'deleteMessagingPairing', 'addMessagingAllowlist',
    'getMessagingAllowlist', 'listMessagingAllowlist', 'deleteMessagingAllowlist',
  ],
  /** The host-extension key/value store (`host_ext_kv`) and its upkeep. */
  kv: [
    'kvGet', 'kvSet', 'kvList', 'kvListContaining', 'kvScanContaining',
    'kvListPage', 'kvCount', 'kvCountOlderThan', 'kvNamespaceStats', 'kvTenantCounts',
    'kvListUnstamped', 'kvStampBatch', 'kvCountUnstamped',
    'kvListWithoutJsonCopy', 'kvCountJsonCopyTooLarge', 'kvFillJsonCopyBatch', 'kvClearStaleJsonCopyBatch',
    'kvCountWithoutJsonCopy', 'kvDelete', 'kvCompareAndDelete',
    'kvExpiredPage', 'kvCountExpired',
    'listHostExtIndexes', 'buildHostExtIndex', 'dropHostExtIndex', 'ensureHostExtNoCopyIndex', 'kvListByIndex',
    'kvListExpiryUnstamped', 'kvStampExpiryBatch', 'kvCountExpiryUnstamped', 'kvClearExpiryBatch',
    'kvCompareAndSwap', 'kvFenced', 'listHostExtTenantActivity',
  ],
  /** ADR 1203 — typed tables: every `defineTable` table, through one port so
   *  ISO-5a scopes it once and every typed table inherits the executor. */
  tables: [
    'tableGet', 'tableInsert', 'tablePut', 'tableDelete', 'tableQuery',
    'tableCount', 'tablePurgeBefore',
  ],
  /** Cross-instance pub/sub (LISTEN/NOTIFY on Postgres). */
  pubsub: ['publish', 'subscribe'],
  /** Tenant-wide work across many tables: engine-table retention, tenant hard
   *  delete and reassignment, the ADR 1165 tenant backfills, per-surface row
   *  statistics. */
  maintenance: [
    'pruneTerminalRuns', 'walkRunChildRuns', 'cleanRunChildOrphans', 'pruneWebhookDeliveries', 'countPrunableEngineRows',
    'deleteAllTenantData', 'countTenantData', 'reassignTenant', 'backfillAuditTenant',
    'backfillRunChildrenTenant', 'backfillParentTenant', 'countRowsMissingTenant', 'surfaceRowStats',
  ],
  /** App metadata, the migration lock, the isolation-posture probe, close. */
  host: [
    'getAppMeta', 'setAppMeta', 'withMigrationLock', 'dbIsolationPosture',
    'close',
  ],
} as const satisfies Record<string, ReadonlyArray<keyof Storage>>;

export type StoragePortName = keyof typeof STORAGE_PORT_METHODS;
export type StoragePortMethod<P extends StoragePortName = StoragePortName> =
  (typeof STORAGE_PORT_METHODS)[P][number];
export type StoragePort<P extends StoragePortName> = Pick<Storage, StoragePortMethod<P>>;

export type RunsPort = StoragePort<'runs'>;
export type DispatchPort = StoragePort<'dispatch'>;
export type EventsPort = StoragePort<'events'>;
export type AnalyticsOutboxPort = StoragePort<'analyticsOutbox'>;
export type InterruptsPort = StoragePort<'interrupts'>;
export type WebhooksPort = StoragePort<'webhooks'>;
export type IdempotencyPort = StoragePort<'idempotency'>;
export type InvocationsPort = StoragePort<'invocations'>;
export type WorkspacePort = StoragePort<'workspace'>;
export type AuditPort = StoragePort<'audit'>;
export type SecretsPort = StoragePort<'secrets'>;
export type MetersPort = StoragePort<'meters'>;
export type ChatPort = StoragePort<'chat'>;
export type NotificationsPort = StoragePort<'notifications'>;
export type AgentsPort = StoragePort<'agents'>;
export type MessagingPort = StoragePort<'messaging'>;
export type KvPort = StoragePort<'kv'>;
export type TablesPort = StoragePort<'tables'>;
export type PubSubPort = StoragePort<'pubsub'>;
export type MaintenancePort = StoragePort<'maintenance'>;
export type HostPort = StoragePort<'host'>;

/** `Storage` members no port maps. Must stay `never`. */
export type UnmappedStorageMethod = Exclude<keyof Storage, StoragePortMethod>;

/** Compile-time completeness: this line stops type-checking when a `Storage`
 *  member is added without being mapped, and the error names the member. */
export const STORAGE_PORTS_COMPLETE: [UnmappedStorageMethod] extends [never]
  ? true
  : { unmapped: UnmappedStorageMethod } = true;
