/**
 * ADR 1185, correction 2026-12-03 — which classified storage methods have run
 * under ENFORCEMENT on a real Postgres, and in which of the two live files.
 *
 *  - `RLS_ROUTE_REPLAYED`: reached by the real app's routes and daemons in the
 *    enforced replay (`adr1185-enforce-replay-postgres-live`). The method's
 *    CALLERS are shown to carry a scope.
 *  - `RLS_DIRECT_VERIFIED`: called directly, under its declared scope, in
 *    `adr1185-enforce-postgres-live`. The method's SQL is shown to work under
 *    the enforcing policy and to stay inside its tenant; its callers are not.
 *    What that leaves is a caller with no scope, which enforcement turns into a
 *    refused call (an error, never another tenant's rows), and which each
 *    install's rehearsal counts before it may enforce.
 *
 * Each live file fails when what it observed differs from its list here, and
 * `adr1185-storage-scope-map.test.ts` fails when the build's
 * `RLS_REPLAY_UNCOVERED_METHODS` is not exactly the classified methods in
 * NEITHER list. So the list an install's gate reads is pinned to what ran.
 */
export const RLS_ROUTE_REPLAYED: readonly string[] = [
  'appendChatMessage', 'appendEvent', 'claimRunExecution', 'createChatSession', 'deleteOrphanAgentRunActivity', 'getChatSession', 'getRun',
  'insertInterrupt', 'insertRun', 'listChatSessions', 'listRuns', 'listRunsByParent', 'mergeRunMetadata', 'updateRun',
  // ADR 1185 ISO-10 batch 9 — the roster activity read (`GET /roster/:rosterId/activity`,
  // `routes/agentOps.ts`), reached by its owner control.
  'listAgentRunActivity',
  // ADR 1235 B1 — the run-lifecycle scenario (`rlsRunLifecycleScenario.ts`).
  // Its eleven targets, each through its real caller:
  'appendEffectEscape', 'claimInvocation', 'putInvocation', // step 1: the notification emitter, in a run
  'getRunsByIds', // step 2: the review inbox (reviewProjection loadRuns)
  'appendEventsBatch', // step 3: the era-2 event-log seed seam
  'completeDispatchOutbox', 'rescheduleDispatchOutbox', // step 4: the dispatch-outbox lane
  'renewRunDispatchLeaseIfOwner', 'setRunDispatchLease', // step 5: the executor, re-dispatched by the orphan lane
  'clearRunRemoval', 'deleteRun', // step 6 (DELETE /runs/:runId) and step 7 (the retention sweep)
  // ... and what those callers reach on the way, newly observed by the same steps:
  'listOpenInterruptsForTenant', // step 2: the review inbox's interrupt page (tenant-arg)
  'claimDispatchOutbox', 'dispatchOutboxStats', // step 4: the outbox pass (host jobs)
  'claimOrphanedRuns', // step 5: the orphan pass (host job)
  'listRunIdsWithLiveDependents', 'listRunsPastRemoval', // step 7: the retention pass (host jobs)
  // ADR 1254 P1 — GET /workflows/:id/population (routes/workflows.ts), reached by
  // the replay's workflow routes with the caller's tenant and no refusal.
  'countActiveRunsByNode',
  // ADR 1185 ISO-10 batch 10 — the workspace file routes (`routes/workspace.ts`),
  // read, written and deleted under the caller's tenant by the cross-tenant
  // route cases, with no refusal.
  'deleteWorkspaceFile', 'getWorkspaceFile', 'putWorkspaceFile',
  'isRunMetadataFlagSet', // ADR 0787 D5: the executor, before every step of every run above
];

/**
 * ADR 1185 group 2, step three — the 36 group-2 methods case 19 of
 * `adr1185-enforce-postgres-live` calls with `events`, `interrupts`,
 * `invocation_log`, `invocation_claim`, `webhooks`, `webhook_deliveries` and
 * `audit_log` enforced. Kept apart because cases 4 to 6 run before group 2 is
 * enforced, and their pin compares against the list without these.
 */
export const RLS_DIRECT_VERIFIED_GROUP2: readonly string[] = [
  'appendAudit', 'backfillAuditTenant', 'blankTerminalDeliverySecrets', 'claimDueWebhookDeliveries', 'countAuditRows', 'deleteWebhook',
  'enqueueWebhookDelivery', 'findFirstEventByPayload', 'getInterrupt', 'getInterruptByNode', 'getInterruptByToken', 'getInvocation',
  'getInvocationLlmCacheKey', 'getLatestInvocation', 'getMaxSequence', 'getResolvedInterruptByKey', 'getWebhook', 'insertWebhook',
  'listAudit', 'listEvents', 'listOpenInterrupts', 'listOpenInterruptsAll', 'listRunEffects', 'listTenantsWithUnknownWebhookCreators',
  'listWebhookDeliveries', 'listWebhooks', 'markWebhookDeliveryDelivered', 'pruneWebhookDeliveries', 'releaseInvocationClaim',
  'rescheduleWebhookDelivery', 'resolveInterrupt', 'retireExpiredWebhookSecrets', 'retryWebhookDelivery', 'rotateWebhookSecret',
  'runLogClosedBy', 'setWebhookCreator',
];

export const RLS_DIRECT_VERIFIED: readonly string[] = [
  'appendChatMessage', 'appendEffectEscape', 'appendEvent', 'appendEventsBatch', 'backfillParentTenant', 'backfillRunChildrenTenant',
  'casChatSessionTitle', 'claimChatSessionTitleSource', 'claimDispatchOutbox', 'claimIdempotentResponse', 'claimInvocation', 'claimOrphanedRuns',
  'claimRunExecution', 'clearRunRemoval', 'completeDispatchOutbox', 'completeIdempotentResponse', 'countAdmissionHolding', 'countPrunableEngineRows',
  'countRowsMissingTenant', 'countTenantData', 'createChatSession', 'deleteAllTenantData', 'deleteChatSession', 'deleteOrphanAgentRunActivity', 'deleteRun',
  'deleteWorkspaceFile', 'dispatchOutboxStats', 'getChatSession', 'getDispatchOutbox', 'getRun', 'getRunsByIds', 'getWorkspaceFile',
  'hasRunForWorkflow', 'insertInterrupt', 'insertRun', 'isRunMetadataFlagSet', 'listAgentRunActivity', 'listChatMessagesByAuthor', 'listChatSessions', 'listDispatchOutbox',
  'listHostExtTenantActivity', 'listOpenInterruptsForTenant', 'listRunIdsWithLiveDependents', 'listRunSummaries', 'listRuns', 'listRunsByParent',
  'listRunsPastRemoval', 'listTenantActivity', 'listWorkspaceFiles', 'mergeRunMetadata', 'pruneIdempotentResponses', 'pruneTerminalRuns',
  'putInvocation', 'putWorkspaceFile', 'reassignTenant', 'redactChatMessagesByAuthor', 'redriveDispatchOutbox', 'releaseIdempotentResponse',
  'renewRunDispatchLeaseIfOwner', 'rescheduleDispatchOutbox', 'setRunDispatchLease', 'updateChatSession', 'updateRun',
  'walkRunChildRuns', // ADR 1222 D2 — case 6, from inside tenant A's request and as a worker
  'cleanRunChildOrphans', // ADR 1222 P7c — case 6, the same, then the worker's delete
  // ADR 1185 group 2, step three — case 19, with the seven group-2 tables enforced.
  ...RLS_DIRECT_VERIFIED_GROUP2,
];
