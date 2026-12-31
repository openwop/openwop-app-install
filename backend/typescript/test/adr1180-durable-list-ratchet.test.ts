/**
 * ADR 1180 (plan DOC-5) — `DurableCollection.list()` may not grow.
 *
 * `list()` is a FULL CROSS-TENANT SCAN: it reads every row of the namespace for
 * every tenant into the process and leaves the filtering to the caller. ADR 1180
 * D6 moves `list()` off the `LIKE 'hostext:<name>:%'` prefix collection by
 * collection; until then the number of callers is the size of the problem, and
 * this pins it. Today's measured count is the ceiling. It is EXACT in both
 * directions, like `workflow-pin-site-ratchet`: a new call is red, and a removed
 * call is red until the table here is lowered in the same commit (so the number
 * never drifts above the truth and quietly re-admits growth).
 *
 * How the call sites are found, and what the scanner cannot see, is documented on
 * `scanDurableListSites` (`helpers/durableListSites.ts`). Because the binding
 * rules are heuristic, the test pins TWO tables:
 *  - `COLLECTION_LIST_SITES`: zero-arg `.list()` calls resolved to a
 *    `DurableCollection` handle, per file;
 *  - `UNRESOLVED_LIST_SITES`: every OTHER zero-arg `.list()` in `src/`, per file,
 *    with what it is. A full scan through a scanner blind spot (a destructured
 *    store, a structurally-typed parameter) still lands here and still turns the
 *    test red, so it gets reviewed rather than slipping past.
 *
 * WHAT NEITHER TABLE SEES. Both tables count `<expr>.list()` calls with zero
 * arguments, as syntax. A full scan written any other way is invisible to both:
 *  - an element access: `coll['list']()`;
 *  - a destructured method: `const { list } = coll; await list()` (an unqualified
 *    call is not a `.list()` call; it would also lose `this`, but a bound copy or
 *    an arrow wrapper would not);
 *  - an indirect call: `coll.list.call(coll)`, `.apply`, `.bind(coll)()`, or a
 *    handle passed to a helper that calls `list()` under another name;
 *  - the storage layer directly: `requireStorage().kvList('hostext:<name>:')` /
 *    `storage.kvList(...)` scans a namespace without going through a collection.
 * The empty-prefix read IS covered (KV-5, grade-data): `listByPrefix('')` is the
 * same full scan under another name, and `EMPTY_PREFIX_SCAN_SITES` below pins
 * every one, on any receiver. A prefix held in a variable that happens to be ''
 * is still invisible.
 * The last one is partly covered: `RAW_HOSTEXT_KVLIST_SITES` below pins every
 * `kvList(` whose first argument is a string or template literal starting with
 * `hostext` (rows or `hostextidx:` markers). A prefix held in a variable
 * (`kvList(prefix)`) is still invisible. Review `.list` and `kvList` additions with
 * this list in mind.
 *
 * Instead of adding a `list()`: read the tenant's slice (`listForTenantIndexed`,
 * `listForTenant` / `listByPrefix` on a tenant-keyed id, `listByPrefixPage` for a
 * bounded walk), or the org's (`listForOrg`), or a text-narrowed read
 * (`listContainingText`). A genuine system sweep that must see every row should
 * page with `listByPrefixPage('')` rather than load the namespace whole.
 *
 * Sabotage (witnessed when this landed): adding one `await members.list();` to
 * `host/accessControlService.ts` reds the collection table (35 → 36); deleting one
 * reds it with "lower the ceiling to 34".
 */
import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { collectFeatureRatchetDeclarations } from './helpers/featureRatchetDeclarations.js';
import { mergeFeatureDeclarations, reasonlessDeclarations } from './helpers/featureRatchetSeams.js';
import { SRC_ROOT, scanDurableListSites, scanEmptyPrefixScans, sourceFiles } from './helpers/durableListSites.js';
import { stripComments } from './helpers/stripComments.js';

/** src-relative file → resolved `DurableCollection.list()` calls (measured 2026-11-28 on the merged release train (origin/main + the Data A+ PRs), not origin/main alone: this PR lands last). */
const COLLECTION_LIST_SITES: Record<string, number> = {
  'features/agent-deployments/service.ts': 3,
  'features/analytics/heatStore.ts': 1,
  'features/analytics/identityLinkService.ts': 1,
  'features/analytics/replayStore.ts': 5,
  'features/analytics/visitorIdentity.ts': 1,
  'features/assistant/assistantService.ts': 1,
  'features/billing/billingService.ts': 5,
  'features/campaign-brief/briefService.ts': 1, // census wave F's CAS tombstone replaced the data A+ scrub's list()
  'features/campaign-connectors/pixelService.ts': 3,
  'features/campaign-ops/collaboration/intake.ts': 1,
  'features/campaign-orchestration/campaignService.ts': 1, // census wave F's CAS version-actor leg replaced eraseCampaignVersionActors' list()
  'features/cdp/visitorEventIndex.ts': 5,
  'features/chat-widget/capsTracker.ts': 4,
  'features/chat-widget/widgetService.ts': 2,
  'features/claude-code/pairingService.ts': 3,
  'features/claude-code/tasks.ts': 2,
  'features/claude-code/terminalStore.ts': 1,
  'features/cms/cmsService.ts': 12,
  'features/cms/pageExperimentsService.ts': 3,
  'features/cms/redirectStore.ts': 1,
  'features/commerce-connect/adminOps.ts': 3,
  'features/commerce-connect/listings.ts': 1,
  'features/commerce-connect/stores.ts': 12,
  'features/commerce/affiliate.ts': 1,
  'features/commerce/commerceService.ts': 3,
  'features/computer-use/revocation.ts': 1,
  'features/connections/connectionsService.ts': 6,
  'features/connections/inboundWebhooks.ts': 2,
  'features/connections/mcpReachVerifier.ts': 1,
  'features/connections/oauthClientStore.ts': 2,
  'features/connections/oauthFlow.ts': 2,
  'host/conversationTools/approvalLedger.ts': 2,
  'features/creative-briefs/creativeBriefsService.ts': 2,
  'features/creative-briefs/render/renderService.ts': 1,
  'features/crm/entities/pipelines.ts': 1,
  'features/crm/segmentsService.ts': 1,
  'features/dealers/entities/registration.ts': 1,
  'features/developer-keys/apiKeyService.ts': 4,
  'features/developer-keys/cliLogin.ts': 2, // census wave F eraseCliLoginSubject: sign-in rows carry no tenant index (24 h scratch, tenantKey field)
  'features/documents/documentsService.ts': 6,
  'features/documents/erasure.ts': 8,
  'host/contentKernel/entitiesService.ts': 4, // core-shrink W2c — moved from features/entities with the kernel
  'host/contentKernel/systemIndex.ts': 1,
  'features/environments/erasure.ts': 3,
  'features/funnels/funnelsService.ts': 2,
  'features/funnels/offerDecisions.ts': 1,
  'features/knowledge-sync/knowledgeSyncService.ts': 3,
  'features/media/erasure.ts': 5,
  'features/media/mediaService.ts': 4,
  'features/orgs/invitationsService.ts': 7,
  'features/priority-matrix/scoreHistory.ts': 1,
  'features/profiles/profilesService.ts': 1,
  'features/projects/projectsService.ts': 2,
  'features/publishing/publishingService.ts': 1,
  'features/recommendations/recommendationsService.ts': 1,
  'features/sales-maps/entities/geocode.ts': 1,
  'features/service-desk/sla.ts': 1,
  'features/sharing/sharingService.ts': 8,
  'features/sharing/verificationStore.ts': 2,
  'features/strategy/checkIns.ts': 2,
  'features/strategy/revisions.ts': 2,
  'features/strategy/strategyService.ts': 2,
  'features/team-intent-ledger/decisionSuggester.ts': 1,
  'features/team-intent-ledger/driftCheck.ts': 1,
  'features/tutorials/progressStore.ts': 1,
  'features/users/usersService.ts': 6,
  'features/walkthroughs/progressStore.ts': 1,
  'host/a2aTaskStore.ts': 2,
  'host/accessControlService.ts': 36,
  'host/agentProfileService.ts': 3,
  'host/approvalService.ts': 2,
  'host/approvalSla.ts': 3,
  'host/autonomyPolicy/waiters.ts': 1,
  'host/canvasSurface.ts': 4,
  'host/collab/collabRoom.ts': 2,
  'host/collab/collabServer.ts': 1,
  'host/collaboratorTurn.ts': 1,
  'host/collaboratorTurnMemory.ts': 1,
  'host/compensationLedger.ts': 6,
  'host/contentLocales.ts': 1,
  'host/customDomains.ts': 4,
  'features/email/demoContentMarketingSeed.ts': 1,
  'host/dsarRequestLog.ts': 1,
  'host/durableQueue.ts': 2,
  'host/egressSentLedger.ts': 1,
  'host/emailSentLedger.ts': 1,
  'host/examples/widgetService.ts': 1,
  'host/externalCollaborators.ts': 1,
  'host/featureToggles/service.ts': 6,
  'host/governanceService.ts': 1,
  'host/hostExtPersistence.ts': 3, // the third: listByIndex's fallback on a HOST-GLOBAL index, which has no tenant to slice by (ADR 1220 P8a)
  'host/ignitionGuard.ts': 1,
  'host/inMemorySurfaces.ts': 3, // ADR 1219 P6b — the media list sweep is gone
  'host/kanbanService.ts': 21,
  'host/operatorAccess.ts': 1,
  'host/packRevocations.ts': 4,
  'host/packTombstones.ts': 3,
  'host/paywallFunnel.ts': 1,
  'host/retentionHold.ts': 1,
  'host/reviewDecisionLedger.ts': 2,
  'host/rosterService.ts': 2,
  'host/runArtifactStore.ts': 1,
  'host/scheduleDaemon.ts': 2,
  'host/schedulingService.ts': 1,
  'host/selfHostedRunner.ts': 1,
  'host/triggerBridgeService.ts': 5,
  'host/triggerIngestionService.ts': 1,
  'host/usageEvidence.ts': 1,
  'host/userAgentRevisions.ts': 2,
  'host/workflowDebugPins.ts': 1,
  'host/workflowEvalOnline.ts': 1,
  'host/workforceService.ts': 1,
  'messaging/inboundClaims.ts': 1,
  'messaging/relayLifecycle.ts': 3,
  'routes/authBreakGlass.ts': 2,
};

/** The headline number: the sum of the table above. Moves with it, in the same commit. */
const COLLECTION_LIST_CEILING = 329;

/** src-relative file → [zero-arg `.list()` calls the scanner did NOT resolve, what they are]. */
const UNRESOLVED_LIST_SITES: Record<string, [number, string]> = {
  'features/agent-author/agentAuthorService.ts': [2, 'getAgentRegistry().list() / reg.list(): the in-memory agent registry, not a collection'],
  'features/campaign-ops/teamService.ts': [1, 'registry.list(): the in-memory agent registry'],
  'host/contentKernel/kernelAdapter.ts': [1, 'BLIND SPOT: cfg.legacy.list() — a config-object field; callers pass a DurableCollection (the legacy → kernel migration read)'],
  'features/priority-matrix/erasure.ts': [19, 'BLIND SPOT: stores destructured from __pmStoresForErasure() / __intakeStoresForErasure() / __federationStoreForErasure(), and __scoreChangesForErasure().list() — all DurableCollections (the DSAR eraser)'],
  'features/proposals/installedPacks.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
  'host/a2aCard.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
  'host/agentDispatch.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
  'host/agentVisibility.ts': [1, 'reg.list(): the in-memory agent registry'],
  'host/evals/packSuites.ts': [2, 'getAgentRegistry().list(): the in-memory agent registry'],
  'host/workflowBudgets.ts': [1, 'BLIND SPOT: a structurally-typed `store` parameter; the onWorkflowDeleted cascade passes DurableCollections (full scan only on the tenant-less path)'],
  'host/workflowEvalSets.ts': [1, 'BLIND SPOT: a structurally-typed `col` parameter; the onWorkflowDeleted cascade passes DurableCollections (full scan only on the tenant-less path)'],
  'host/workflowOwnership.ts': [2, "BLIND SPOT: store (the workflow:ownership DurableCollection) is not resolvable as a handle on the merged tree; allOwnershipByWorkflow (one scan per retention tick, legal-hold check) and authoredWorkflowIds (listing partition)"],
  'routes/agentAllowlists.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
  'routes/agentPackRegistry.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
  'routes/agents.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
  'routes/packs.ts': [1, 'getAgentRegistry().list(): the in-memory agent registry'],
};

/** src-relative file → [raw `kvList('hostext…')` / `` kvList(`hostext…`) `` calls, what they are] (same tree as above). */
const RAW_HOSTEXT_KVLIST_SITES: Record<string, [number, string]> = {
  'features/crm/orgScopeRetenant.ts': [2, "the tenant re-key migration reads every 'hostext:access-orgs:' and 'hostext:entity:record:' row raw (one-shot, not a request path)"],
  'host/appMigrations.ts': [7, "one-shot boot migrations: 'hostext:guided-tour-progress:', 'hostext:roster:host:' (x3), 'hostext:agent-profile:' (x2) rows, and the 'hostextidx:orgs:invite-hashidx:' markers"],
  'host/hostExtPersistence.ts': [3, "the seam itself: the 'hostext:' tenant teardown/inventory walk, and the per-collection 'hostextidx:<name>:' marker reconcile and purge"],
};

/** KV-5 (grade-data) — src-relative file → [`.listByPrefix('')` calls, what they are]: a
 *  prefix read on the EMPTY prefix is a full cross-tenant scan exactly like `list()`
 *  (measured 2026-11-28 on the merged release train, same tree as above). */
const EMPTY_PREFIX_SCAN_SITES: Record<string, [number, string]> = {
  'features/scheduled-agent-chats/scheduledChatService.ts': [1, "backfillScheduledChatSubjects: chats.listByPrefix('') at feature boot, one pass over every tenant's schedules (idempotent stamp)"],
  'host/approvalService.ts': [1, "listApprovalsByKindAndStatus: approvalsByTenantStatus.listByPrefix('') reads the whole (tenant, status) marker index for the retention-tick sweep"],
};

const RAW_KVLIST_RE = /\bkvList\(\s*[`'"]hostext/g;

/** Every raw `kvList(` on a literal `hostext…` prefix in `src/`, per file (comments stripped). */
function scanRawHostextKvList(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const file of sourceFiles()) {
    const code = stripComments(readFileSync(file, 'utf8'));
    const n = code.match(RAW_KVLIST_RE)?.length ?? 0;
    if (n > 0) out[relative(SRC_ROOT, file)] = n;
  }
  return out;
}

const HOW_TO_FIX = 'DurableCollection.list() is a full cross-tenant scan (ADR 1180 DOC-5). Read the tenant slice instead '
  + '(listForTenantIndexed / listForTenant / listByPrefix on a tenant-keyed id), the org (listForOrg), a text-narrowed '
  + 'read (listContainingText), or page a system sweep with listByPrefixPage. If a count DROPPED, lower its row here '
  + '(and COLLECTION_LIST_CEILING) in the same commit.';

/** Per-file growth/shrink lines, so the failure says WHICH file moved and to what. */
function diffLines(found: Record<string, number>, pinned: Record<string, number>): string[] {
  const out: string[] = [];
  for (const f of [...new Set([...Object.keys(found), ...Object.keys(pinned)])].sort()) {
    const now = found[f] ?? 0;
    const was = pinned[f] ?? 0;
    if (now > was) out.push(`  GREW   ${f}: ${was} → ${now}${was === 0 ? ' (new file — not in the table)' : ''}`);
    else if (now < was) out.push(`  SHRANK ${f}: ${was} → ${now} — lower the ceiling: set this row to ${now}${now === 0 ? ' (delete the row)' : ''}`);
  }
  return out;
}

describe('ADR 1180 DOC-5 — DurableCollection.list() no-growth ratchet', () => {
  const scan = scanDurableListSites();
  /** ADR 1031 P2 — a feature package's own reviewed sites (`durableListSites` in its
   *  ratchetDeclarations.ts), keyed src-relative like the host table. */
  let featureSites: Record<string, [number, string]> = {};
  beforeAll(async () => {
    featureSites = mergeFeatureDeclarations(await collectFeatureRatchetDeclarations(), 'durableListSites', true) as Record<string, [number, string]>;
  });

  it('the resolved list() call sites match the pinned table exactly', () => {
    const declared = Object.fromEntries(Object.entries(featureSites).map(([f, [n]]) => [f, n]));
    const overlap = Object.keys(declared).filter((f) => f in COLLECTION_LIST_SITES);
    expect(overlap, 'a file is pinned both here and in a feature\'s durableListSites').toEqual([]);
    const lines = diffLines(scan.perFile, { ...COLLECTION_LIST_SITES, ...declared });
    const total = Object.values(scan.perFile).reduce((a, b) => a + b, 0);
    expect(lines, `${HOW_TO_FIX}\nMeasured total ${total} (ceiling ${COLLECTION_LIST_CEILING}). Per-file change:\n${lines.join('\n')}`).toEqual([]);
  }, 120_000);

  it('the ceiling is the table total (exact — raising it without a site, or draining without lowering, is red)', () => {
    const total = Object.values(COLLECTION_LIST_SITES).reduce((a, b) => a + b, 0);
    expect(total, `set COLLECTION_LIST_CEILING to ${total}`).toBe(COLLECTION_LIST_CEILING);
  });

  it('every OTHER zero-arg .list() in src/ is reviewed (closes the scanner blind spots)', () => {
    const found: Record<string, number> = {};
    for (const site of scan.unresolved) {
      const f = site.slice(0, site.indexOf(':'));
      found[f] = (found[f] ?? 0) + 1;
    }
    const pinned = Object.fromEntries(Object.entries(UNRESOLVED_LIST_SITES).map(([f, [n]]) => [f, n]));
    const lines = diffLines(found, pinned);
    expect(
      lines,
      'A zero-arg .list() the scanner could not tie to a DurableCollection handle changed. If it IS a collection, '
        + `make it resolvable (a named handle) and it moves to COLLECTION_LIST_SITES; either way: ${HOW_TO_FIX}\n`
        + `${lines.join('\n')}\nSites now:\n  ${scan.unresolved.join('\n  ')}`,
    ).toEqual([]);
  }, 120_000);

  it('every feature-declared list() site says what it is', () => {
    for (const [f, [n]] of Object.entries(featureSites)) expect(n, f).toBeGreaterThan(0);
    expect(reasonlessDeclarations(featureSites)).toEqual([]);
  });

  it('every unresolved row says what it is', () => {
    for (const [f, [, why]] of Object.entries(UNRESOLVED_LIST_SITES)) expect(why.length, f).toBeGreaterThan(10);
    for (const [f, [, why]] of Object.entries(RAW_HOSTEXT_KVLIST_SITES)) expect(why.length, f).toBeGreaterThan(10);
    for (const [f, [, why]] of Object.entries(EMPTY_PREFIX_SCAN_SITES)) expect(why.length, f).toBeGreaterThan(10);
  });

  it('raw kvList() scans of a hostext prefix match the pinned table exactly (a scan that skips the collection)', () => {
    const pinned = Object.fromEntries(Object.entries(RAW_HOSTEXT_KVLIST_SITES).map(([f, [n]]) => [f, n]));
    const lines = diffLines(scanRawHostextKvList(), pinned);
    expect(lines, 'A raw storage kvList() on a hostext prefix reads a whole namespace without the collection (and without '
      + `its validator or tenant index). Go through the DurableCollection instead; ${HOW_TO_FIX}\n${lines.join('\n')}`).toEqual([]);
  }, 60_000);

  it('listByPrefix(\'\') full scans match the pinned table exactly (KV-5: list() under another name)', () => {
    const pinned = Object.fromEntries(Object.entries(EMPTY_PREFIX_SCAN_SITES).map(([f, [n]]) => [f, n]));
    const lines = diffLines(scanEmptyPrefixScans(), pinned);
    expect(lines, "listByPrefix('') on the empty prefix reads every tenant's rows, the same full scan as list(). Page a "
      + `system sweep with listByPrefixPage('') or read a tenant slice; ${HOW_TO_FIX}\n${lines.join('\n')}`).toEqual([]);
  }, 60_000);
});
