/**
 * ADR 1170 — subject access export (GDPR Art. 15 / Art. 20).
 *
 * WHY THIS EXISTS. The app could erase a person's data across ~80 stores but
 * could not show it to them first. `exportSubject` is the mirror of
 * `eraseSubject`: same key resolution, a read-only exporter per store, one
 * document with a per-exporter outcome. These cases pin its honesty rules and
 * the two doors that serve it.
 *
 * Red when: an exporter failure or timeout is dropped instead of counted (2, 3);
 * a linked key is not followed (1); a credential-shaped field reaches the
 * document (4); a row reached through two keys is listed twice, or the row cap is
 * silent (5); an anonymous exporter registers (6); the boot registry loses an
 * exporter or the uncovered-eraser count rises above zero (7); a mirror or an export
 * exemption names an eraser that does not exist, or the exempt set changes (7); the self-serve door returns someone else's data, skips the
 * throttle, or answers an anonymous caller (8, 9); the admin door answers a
 * non-member (10); in a shared workspace one person's export holds another's rows
 * or unmasked id, or another workspace's rows (11); a shared-counter failure during
 * the self-serve throttle serves an export (or a 500, or no Retry-After) instead of a
 * typed 503, or spends the person's unit (12 — ADR 0934 D2 correction 2026-12-07).
 *
 * Sabotage (12), run 2026-12-07: `failure: 'open'` restored in routes/account.ts →
 * red (the per-process fallback answers 200 with the export body).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  exportSubject, registerSubjectExporter, registeredSubjectExporterIds, scrubSecrets, subjectExportCoverage,
  __resetSubjectExporters, type SubjectExportResult, type SubjectExportSections,
} from '../src/host/subjectExport.js';
import { registerSubjectKeyResolver, registeredSubjectEraserIds, __resetSubjectKeyResolvers } from '../src/host/subjectErasure.js';
import { setMessageFeedback } from '../src/host/messageFeedbackStore.js';
import { addReaction } from '../src/host/messageReactionsStore.js';
import { ensureConversationMeta, dmKeyOf } from '../src/host/conversationStore.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { SHARED_RATE_LIMIT_PREFIX } from '../src/host/sharedRateLimit.js';

/** MEASURED 2026-11-28 on a booted app: registered erasers that no exporter
 *  mirrors and no exemption names. Zero since batch 13: a new eraser now needs an
 *  exporter (or a reviewed exemption) in the same change. NEVER raise it. */
const UNCOVERED_ERASER_CEILING = 0;

/** Erasers declared to have no per-person export shape (`declareSubjectExportExempt`),
 *  each with its reason in the coverage report. Adding one needs a reason a reviewer
 *  accepts; it is not a way to lower the ceiling. */
const EXPORT_EXEMPT_ERASERS = ['eraseCliLoginSubject', 'eraseNotebookSourceStateSubject', 'eraseReplayToggleWriteSubject', 'eraseSubjectRunnerDispatches'];

describe('ADR 1170 — exportSubject (synthetic registry)', () => {
  it('1. follows linked keys, and returns each exporter\'s rows with its name', async () => {
    __resetSubjectExporters();
    __resetSubjectKeyResolvers();
    registerSubjectKeyResolver(async function emailOf(_t, key) { return key === 'u1' ? ['u1@x.test'] : []; });
    registerSubjectExporter(async function notesOf(tenantId, key): Promise<SubjectExportSections> {
      if (tenantId !== 't1') return {};
      return key === 'u1@x.test' ? { notes: [{ id: 'n1', body: 'hello' }] } : {};
    });
    const r = await exportSubject('t1', 'u1');
    expect(r.keysResolved).toBe(2);
    expect(r.parts).toEqual([expect.objectContaining({ exporter: 'notesOf', ok: true, rowCount: 1, sections: { notes: [{ id: 'n1', body: 'hello' }] } })]);
    expect(r).toMatchObject({ failed: 0, rowCount: 1, foundNothing: false, tenantScope: 'this-tenant-only' });
    // Another tenant sees nothing: the exporter is handed the tenant, and honours it.
    expect((await exportSubject('t2', 'u1')).rowCount).toBe(0);
  });

  it('2. a throwing exporter is counted and named, and the others still run', async () => {
    __resetSubjectExporters();
    __resetSubjectKeyResolvers();
    registerSubjectExporter(async function broken() { throw new Error('db down'); });
    registerSubjectExporter(async function fine() { return { rows: [{ a: 1 }] }; });
    const r = await exportSubject('t1', 'u1');
    expect(r).toMatchObject({ total: 2, failed: 1, failedExporters: ['broken'], rowCount: 1, foundNothing: false });
    expect(r.parts.find((p) => p.exporter === 'broken')).toMatchObject({ ok: false, error: 'failed' });
  });

  it('3. an exporter that never answers times out as a failure, and a failed resolver counts', async () => {
    __resetSubjectExporters();
    __resetSubjectKeyResolvers();
    registerSubjectKeyResolver(async function badResolver() { throw new Error('link store down'); });
    registerSubjectExporter(async function hangs() { return new Promise<never>(() => {}); });
    const r = await exportSubject('t1', 'u1', { timeoutMs: 30 });
    expect(r.failedExporters).toEqual(['hangs', 'identity-link-resolution']);
    expect(r.parts[0]).toMatchObject({ ok: false, error: 'timeout' });
    expect(r.foundNothing).toBe(false); // an incomplete export is never "nothing found"
  });

  it('4. credential-shaped fields are dropped and counted; look-alikes survive', async () => {
    expect(scrubSecrets({ a: 1, passwordHash: 'x', nested: [{ refreshToken: 'y', tokenCount: 3 }], ApiKey: 'z' }))
      .toEqual({ value: { a: 1, nested: [{ tokenCount: 3 }] }, dropped: 3 });
    __resetSubjectExporters();
    __resetSubjectKeyResolvers();
    registerSubjectExporter(async function leaky() { return { creds: [{ id: 'c1', secret: 's', passwordUpdatedAt: 'kept' }] } as const; });
    const r = await exportSubject('t1', 'u1');
    expect(r.parts[0]!.sections.creds).toEqual([{ id: 'c1', passwordUpdatedAt: 'kept' }]);
    expect(r.secretFieldsDropped).toBe(1);
  });

  it('5. a row reached through two keys is listed once; the row cap is reported', async () => {
    __resetSubjectExporters();
    __resetSubjectKeyResolvers();
    registerSubjectKeyResolver(async function alias(_t, key) { return key === 'u1' ? ['alias-u1'] : []; });
    registerSubjectExporter(async function same() { return { rows: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }] }; });
    const r = await exportSubject('t1', 'u1', { maxRows: 2 });
    expect(r.keysResolved).toBe(2);
    expect(r.parts[0]).toMatchObject({ rowCount: 2, truncated: ['rows'] });
  });

  it('6. an anonymous exporter is refused at registration', () => {
    expect(() => registerSubjectExporter((async () => ({})) as never)).toThrow(/NAMED function/);
  });
});

interface Res<T> { status: number; body: T | undefined; headers: Headers }
interface LoginBody { tenantId?: string; user?: { tenantId?: string; userId?: string } }
type Call = <T>(path: string, body?: unknown) => Promise<Res<T>>;
function client(base: () => string): { get: Call; post: Call } {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${base()}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) {
      const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!;
    }
    const text = res.status === 204 ? '' : await res.text();
    return { status: res.status, body: text ? (JSON.parse(text) as T) : undefined, headers: res.headers };
  };
  return { get: (p, b) => call('GET', p, b), post: (p, b) => call('POST', p, b) };
}

interface SelfExport { ok: boolean; workspaces: Array<{ tenantId: string; personal: boolean; export: SubjectExportResult }> }

describe('ADR 1170 — a booted app', () => {
  let server: http.Server;
  let BASE = '';
  const base = (): string => BASE;
  let n = 0;
  const login = async (): Promise<{ c: ReturnType<typeof client>; email: string; userId: string; tenantId: string }> => {
    const c = client(base);
    const email = `export-${Date.now()}-${n++}@acme.test`;
    const r = await c.post<LoginBody>('/host/openwop-app/test/login', { email });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { c, email, userId: r.body?.user?.userId ?? '', tenantId: r.body?.user?.tenantId ?? r.body?.tenantId ?? '' };
  };

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    // The synthetic cases above emptied the module registries; a real boot
    // re-registers the host stores (the boot step is idempotent by reference).
    __resetSubjectExporters();
    __resetSubjectKeyResolvers();
    const { createApp } = await import('../src/index.js');
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  }, 300_000);
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  it('7. the boot registry has the first exporters, every mirror is a real eraser, and the uncovered count only goes down', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportSubjectFeedback', 'exportSubjectTwinGrants', 'exportSubjectReactions', 'exportSubjectReadState', 'exportSubjectEmailPrefs', 'exportSubjectMemory', 'exportSubjectConversations', 'exportConsentSubject', 'exportProfileSubject', 'exportFormsSubject', 'exportCommentsSubject', 'exportNotificationSubject', 'exportSubjectKanban', 'exportSubjectProjects', 'exportSubjectChatPosts', 'exportSubjectTickets', 'exportSubjectSchedules', 'exportApprovalSubject', 'exportDocumentSubject', 'exportSubjectCanvas', 'exportSubjectStrategy', 'exportSubjectPriorityMatrix', 'exportSubjectKb', 'exportCmsSubject', 'exportTeamLedgerSubject', 'exportMediaSubject', 'exportWhatsAppSubject', 'exportAssistantSubject', 'exportOrgInvitationsSubject', 'exportSubjectConnections', 'exportGoalsForSubject', 'exportSubjectFollowUps', 'exportCreativeBriefsSubject', 'exportCreativeVideoSubject', 'exportBrandSubject', 'exportPodcastsSubject', 'exportSocialPublishingSubject', 'exportMarketplaceSubject', 'exportSalesCommissionsSubject', 'exportSubjectDealers', 'exportSubjectTerritories', 'exportSubjectApplications', 'exportSubjectVoiceSessions', 'exportTutorialProgressForSubject', 'exportWalkthroughProgressForSubject', 'exportTopicOptOuts', 'exportSubjectDrafts', 'exportSubjectAnswers', 'exportSubjectParked', 'exportSettingsSubject', 'exportNavigationSettingsSubject', 'exportSubjectPromptEntries', 'exportSubjectAttestations', 'exportScheduledChatsSubject', 'exportSubjectCampaignDays', 'exportSubjectCampaignQueue', 'exportSubjectSteering', 'exportSubjectDebugPins', 'exportSubjectToolSummaries', 'exportSubjectWorkflowBudgets', 'exportSubjectProposalPolicies', 'exportSubjectWorkspaceJoins', 'exportClientThreadSubject', 'exportMemoryProposalsSubject', 'exportSuggestionSubject', 'exportComputerUseSubject', 'exportBuilderPairSubject', 'exportAgentDraftStashForSubject', 'exportSubjectKnowledge', 'exportTeamsDeliverySubject', 'exportReviewDecisionsSubject', 'exportSubjectProposals', 'exportCsmSubject', 'exportSharingSubject', 'exportLeadIntelSubject', 'exportChannelIngressSubject', 'exportExternalCollaboratorSubject', 'exportCompensationSubject', 'exportDashboardSubject', 'exportExtractionGrants', 'exportRouterConfigSubject', 'exportManualTestRunsSubject', 'exportClientChannelGrants', 'exportApprovalDelegationsSubject', 'exportRelayOwnerSubject', 'exportRelayDeliveryLogSubject', 'exportArenaRaterSubject', 'exportExperimentFirstExposures', 'exportSubjectBiMetrics', 'exportSubjectSiteBrand', 'exportPromotionSubject', 'exportSubjectWorkflowRevisions', 'exportSubjectUserAgentRevisions', 'exportSubjectOperatorActivations', 'exportSubjectLinkDeny', 'exportSubjectPendingPushes', 'exportWorkspaceShare', 'exportSyncBindingSubject', 'exportSubjectAccessControl', 'exportSubjectAnalytics', 'exportDeveloperKeysForSubject', 'exportKnowledgeSyncSubject', 'exportPortabilitySubject', 'exportSuggesterQueueSubject', 'exportSubjectUcpPurchases', 'exportCommerceConnectSubject', 'exportJourneyEnrollmentSubject', 'exportAutonomyPolicySubject', 'exportCampaignIntelSubject', 'exportCampaignPlaybooksSubject', 'exportApprovalHandoffSubject', 'exportConversationToolApprovalsSubject', 'exportEntitiesSubject', 'exportEnvironmentsSubject', 'exportFeatureToggleSubject', 'exportInsightsSuiteSubject', 'exportIntentLedgerSubject', 'exportProfileKnowledgeSubject', 'exportSubjectReplays', 'exportIdentityLinksSubject', 'exportSubjectAgentTwinLinks', 'exportSubjectApplyGrants', 'exportSubjectEvalRows', 'exportSubjectEvalSuites', 'exportSubjectToolBoundary', 'exportAmbientWorkGraphSubject', 'exportCampaignOpsSubject', 'exportCampaignVariantSetSubject', 'exportCampaignConversions', 'exportCrmTaskAssignees', 'exportClaudeCodeSubjectKey', 'exportCdpCollectedEvents', 'exportSegmentSnapshotSubject', 'exportSubjectManagedUsage']) expect(ids, id).toContain(id);
    const cov = subjectExportCoverage();
    const erasers = new Set(registeredSubjectEraserIds());
    for (const id of cov.covered) expect(erasers.has(id), `mirror ${id} names a registered eraser`).toBe(true);
    expect(cov.covered).toEqual(expect.arrayContaining(['eraseSubjectFeedback', 'eraseSubjectTwinGrants']));
    expect(cov.erasers).toBeGreaterThan(20);
    // ADR 1170 P2 — an exemption names a registered eraser, carries its reason, and is
    // listed rather than hidden.
    expect(cov.unknownExemptions).toEqual([]);
    expect(cov.exempt.map((e) => e.eraser).sort()).toEqual(EXPORT_EXEMPT_ERASERS);
    for (const e of cov.exempt) expect(e.reason.length, e.eraser).toBeGreaterThan(20);
    expect(cov.uncovered, `uncovered: ${cov.uncovered.join(', ')}`).toHaveLength(UNCOVERED_ERASER_CEILING);
  });

  it('8. self-serve: a signed-in user downloads their own account record, then is throttled', async () => {
    const me = await login();
    // The export throttle is a FIXED window aligned to the epoch
    // (`sharedRateLimit.ts`: index = floor(now / 60 s)), so two takes that
    // straddle a minute boundary land in different windows and the second is
    // admitted, however close together they are. The odds are the gap over
    // 60 s; under a loaded gate this case took 2.5 s and went red with 200
    // (train D, 2026-12-07). Freeze only `Date` (timers and I/O run normally) so
    // both takes read the same instant: the second one is inside the first's
    // window by construction, whatever the machine's speed.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
    try {
      const r = await me.c.get<SelfExport>('/host/openwop-app/account/data-export');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="openwop-data-export-\d{4}-\d{2}-\d{2}\.json"$/);
      expect(r.headers.get('cache-control')).toBe('no-store');
      const personal = r.body!.workspaces.find((w) => w.personal)!;
      expect(personal.tenantId).toBe(me.tenantId);
      const account = personal.export.parts.find((p) => p.exporter === 'userExporter');
      expect(account?.sections.account?.[0]).toMatchObject({ email: me.email });
      expect(JSON.stringify(r.body)).not.toMatch(/sessionEpoch|revokedFamilies/);
      // Another user's export never contains this user's address.
      const other = await login();
      const o = await other.c.get<SelfExport>('/host/openwop-app/account/data-export');
      expect(o.status).toBe(200);
      expect(JSON.stringify(o.body)).not.toContain(me.email);
      const again = await me.c.get<{ error?: { code?: string } }>('/host/openwop-app/account/data-export');
      expect(again.status).toBe(429);
      expect(Number(again.headers.get('retry-after'))).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('9. self-serve refuses an anonymous caller', async () => {
    const r = await client(base).get('/host/openwop-app/account/data-export');
    expect([401, 403]).toContain(r.status);
  });

  it('10. the admin export answers the workspace admin, and refuses a stranger', async () => {
    const owner = await login();
    const org = await owner.c.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const path = `/host/openwop-app/consent/orgs/${org.body!.orgId}/subjects/${encodeURIComponent(owner.userId)}/export`;
    const r = await owner.c.get<SubjectExportResult & { ok: boolean }>(path);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ ok: true, tenantId: owner.tenantId, tenantScope: 'this-tenant-only' });
    expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="subject-export-[0-9a-f]{16}\.json"$/);
    const stranger = await login();
    const s = await stranger.c.get(path);
    expect([403, 404]).toContain(s.status);
  });

  it('11. in a shared workspace, each person exports only their own rows; the other participant is masked', async () => {
    const T = `ws:iso-${Date.now().toString(36)}`;
    const A = 'user:alice-iso';
    const B = 'user:bob-iso';
    const OTHER_T = `ws:other-${Date.now().toString(36)}`;
    await ensureConversationMeta(T, 'dm-1', { type: 'person', participants: [A, B], dmKey: dmKeyOf(A, B) });
    await setMessageFeedback({ tenantId: T, conversationId: 'dm-1', messageId: 'm1', subjectRef: A, rating: 'up', reason: 'alice reason' });
    await setMessageFeedback({ tenantId: T, conversationId: 'dm-1', messageId: 'm1', subjectRef: B, rating: 'down', reason: 'bob reason' });
    await addReaction({ tenantId: T, conversationId: 'dm-1', messageId: 'm1', subjectRef: B, emoji: '👍' });
    await setMessageFeedback({ tenantId: OTHER_T, conversationId: 'c9', messageId: 'm9', subjectRef: A, rating: 'up', reason: 'alice elsewhere' });

    const a = await exportSubject(T, A);
    const text = JSON.stringify(a);
    expect(text).toContain('alice reason');
    expect(text).not.toContain('bob reason'); // B's rating is B's
    expect(text).not.toContain('bob-iso');    // B's id appears nowhere in A's export
    expect(text).not.toContain('alice elsewhere'); // another workspace is not in this one's export
    const conv = a.parts.find((p) => p.exporter === 'exportSubjectConversations')?.sections.conversations?.[0] as { participants: Array<{ subjectRef: string }>; dmKey?: string } | undefined;
    expect(conv?.participants.map((p) => p.subjectRef).sort()).toEqual([A, 'other-participant'].sort());
    expect(conv?.dmKey).toBeUndefined();
    expect(a.parts.find((p) => p.exporter === 'exportSubjectReactions')?.rowCount ?? 0).toBe(0); // only B reacted
  });

  it('12. self-serve: a shared-counter failure is a typed 503 with Retry-After, serves no export, and spends nothing', async () => {
    const me = await login();
    // Fault-inject ONLY the export throttle's row in the shared store (the way the
    // ADR 0934 tests break the counter), so the rest of the booted app still works.
    const store = hostExtStorage();
    const isExportRow = (k: string): boolean => k.startsWith(`${SHARED_RATE_LIMIT_PREFIX}account.data-export:`);
    const realGet = store.kvGet.bind(store);
    const get = vi.spyOn(store, 'kvGet').mockImplementation(async (k: string) => {
      if (isExportRow(k)) throw new Error('db down');
      return realGet(k);
    });
    try {
      const down = await me.c.get<{ error?: string; details?: { reason?: string }; workspaces?: unknown }>('/host/openwop-app/account/data-export');
      expect(down.status, JSON.stringify(down.body)).toBe(503);
      expect(down.body?.error).toBe('service_unavailable');
      expect(down.body?.details?.reason).toBe('rate_limit_unavailable');
      expect(down.headers.get('retry-after')).toBe('5');
      expect(down.headers.get('content-disposition')).toBeNull();
      expect(down.body?.workspaces).toBeUndefined();
      expect(JSON.stringify(down.body)).not.toContain(me.email);
      // A second try while the store is still down is refused the same way: no
      // per-process window quietly takes over.
      expect((await me.c.get('/host/openwop-app/account/data-export')).status).toBe(503);
      expect(get.mock.calls.some(([k]) => isExportRow(k))).toBe(true);
    } finally {
      get.mockRestore();
    }
    // The refusals spent nothing: once the store answers, the export runs.
    const back = await me.c.get<SelfExport>('/host/openwop-app/account/data-export');
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body!.workspaces.find((w) => w.personal)?.tenantId).toBe(me.tenantId);
    expect((await me.c.get('/host/openwop-app/account/data-export')).status).toBe(429);
  });
});
