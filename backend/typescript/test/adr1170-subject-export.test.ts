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
 * typed 503, or spends the person's unit (12 — ADR 0934 D2 correction 2026-12-07);
 * ADR 1170 P3: with `OPENWOP_SUBJECT_EXPORT_DELIVERY=link` the stored zip does not
 * hold the same document, another person (another tenant) can resolve the link,
 * an expired link still resolves, erasure, account deletion or the sweep leaves
 * the object, or a failed store loses the export instead of streaming it (13).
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
import JSZip from 'jszip';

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
function client(base: () => string): { get: Call; post: Call; del: Call } {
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
  return { get: (p, b) => call('GET', p, b), post: (p, b) => call('POST', p, b), del: (p, b) => call('DELETE', p, b) };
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
    for (const id of ['exportSubjectFeedback', 'exportSubjectTwinGrants', 'exportSubjectReactions', 'exportSubjectReadState', 'exportSubjectEmailPrefs', 'exportSubjectMemory', 'exportSubjectConversations', 'exportConsentSubject', 'exportProfileSubject', 'exportFormsSubject', 'exportCommentsSubject', 'exportNotificationSubject', 'exportSubjectKanban', 'exportSubjectProjects', 'exportSubjectChatPosts', 'exportSubjectTickets', 'exportSubjectSchedules', 'exportApprovalSubject', 'exportDocumentSubject', 'exportSubjectCanvas', 'exportSubjectStrategy', 'exportSubjectPriorityMatrix', 'exportSubjectKb', 'exportCmsSubject', 'exportTeamLedgerSubject', 'exportMediaSubject', 'exportWhatsAppSubject', 'exportAssistantSubject', 'exportOrgInvitationsSubject', 'exportSubjectConnections', 'exportGoalsForSubject', 'exportSubjectFollowUps', 'exportCreativeBriefsSubject', 'exportCreativeVideoSubject', 'exportBrandSubject', 'exportPodcastsSubject', 'exportSocialPublishingSubject', 'exportMarketplaceSubject', 'exportSalesCommissionsSubject', 'exportSubjectDealers', 'exportSubjectTerritories', 'exportSubjectApplications', 'exportSubjectVoiceSessions', 'exportTutorialProgressForSubject', 'exportWalkthroughProgressForSubject', 'exportTopicOptOuts', 'exportSubjectDrafts', 'exportSubjectAnswers', 'exportSubjectParked', 'exportSettingsSubject', 'exportNavigationSettingsSubject', 'exportSubjectPromptEntries', 'exportSubjectAttestations', 'exportScheduledChatsSubject', 'exportSubjectCampaignDays', 'exportSubjectCampaignQueue', 'exportSubjectSteering', 'exportSubjectDebugPins', 'exportSubjectToolSummaries', 'exportSubjectWorkflowBudgets', 'exportSubjectProposalPolicies', 'exportSubjectWorkspaceJoins', 'exportClientThreadSubject', 'exportMemoryProposalsSubject', 'exportSuggestionSubject', 'exportComputerUseSubject', 'exportBuilderPairSubject', 'exportAgentDraftStashForSubject', 'exportSubjectKnowledge', 'exportTeamsDeliverySubject', 'exportReviewDecisionsSubject', 'exportSubjectProposals', 'exportCsmSubject', 'exportSharingSubject', 'exportLeadIntelSubject', 'exportChannelIngressSubject', 'exportExternalCollaboratorSubject', 'exportCompensationSubject', 'exportDashboardSubject', 'exportExtractionGrants', 'exportRouterConfigSubject', 'exportManualTestRunsSubject', 'exportClientChannelGrants', 'exportApprovalDelegationsSubject', 'exportRelayOwnerSubject', 'exportRelayDeliveryLogSubject', 'exportArenaRaterSubject', 'exportExperimentFirstExposures', 'exportSubjectBiMetrics', 'exportSubjectSiteBrand', 'exportPromotionSubject', 'exportSubjectWorkflowRevisions', 'exportSubjectUserAgentRevisions', 'exportSubjectOperatorActivations', 'exportSubjectLinkDeny', 'exportSubjectPendingPushes', 'exportWorkspaceShare', 'exportSyncBindingSubject', 'exportSubjectAccessControl', 'exportSubjectAnalytics', 'exportDeveloperKeysForSubject', 'exportKnowledgeSyncSubject', 'exportPortabilitySubject', 'exportSuggesterQueueSubject', 'exportSubjectUcpPurchases', 'exportCommerceConnectSubject', 'exportJourneyEnrollmentSubject', 'exportAutonomyPolicySubject', 'exportCampaignIntelSubject', 'exportCampaignPlaybooksSubject', 'exportApprovalHandoffSubject', 'exportConversationToolApprovalsSubject', 'exportEntitiesSubject', 'exportEnvironmentsSubject', 'exportFeatureToggleSubject', 'exportInsightsSuiteSubject', 'exportIntentLedgerSubject', 'exportProfileKnowledgeSubject', 'exportSubjectReplays', 'exportIdentityLinksSubject', 'exportSubjectAgentTwinLinks', 'exportSubjectApplyGrants', 'exportSubjectEvalRows', 'exportSubjectEvalSuites', 'exportSubjectToolBoundary', 'exportAmbientWorkGraphSubject', 'exportCampaignOpsSubject', 'exportCampaignVariantSetSubject', 'exportCampaignConversions', 'exportCrmTaskAssignees', 'exportClaudeCodeSubjectKey', 'exportCdpCollectedEvents', 'exportSegmentSnapshotSubject', 'exportSubjectManagedUsage', 'exportSubjectExportLinks']) expect(ids, id).toContain(id);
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

  it('13. ADR 1170 P3: behind a link, the zip holds the same document, only its owner can open it, and it expires and is deleted', async () => {
    const prev = { delivery: process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY, blob: process.env.OPENWOP_SURFACE_BLOB };
    process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY = 'link';
    // Imported here, not at the top: a top-level import loads the users store before
    // the boot above resets the exporter registry, and its exporter is lost (case 7).
    const { eraseSubjectExportLinks, exportSubjectExportLinks, sweepExpiredSubjectExports, SUBJECT_EXPORT_LINK_TTL_DEFAULT_S } = await import('../src/host/subjectExportLink.js');
    const { resolvePresignToken } = await import('../src/host/inMemorySurfaces.js');
    type LinkBody = { delivery?: string; ok?: boolean; linkId?: string; expiresAt?: string; download?: string; workspaces?: unknown };
    try {
      const me = await login();
      const r = await me.c.get<LinkBody>('/host/openwop-app/account/data-export');
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ delivery: 'link', ok: true });
      expect(r.headers.get('content-disposition')).toBeNull();
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(r.body?.workspaces).toBeUndefined();
      expect(JSON.stringify(r.body)).not.toContain(me.email);
      const linkId = r.body!.linkId!;
      expect(r.body!.download).toBe(`/host/openwop-app/account/data-export?link=${encodeURIComponent(linkId)}`);
      expect(Date.parse(r.body!.expiresAt!) - Date.now()).toBeLessThanOrEqual(SUBJECT_EXPORT_LINK_TTL_DEFAULT_S * 1000);

      // The owner gets a short-lived signed URL, and it serves a zip of the same document.
      const l = await me.c.get<{ url: string; expiresAt: string }>(r.body!.download!);
      expect(l.status, JSON.stringify(l.body)).toBe(200);
      expect(l.headers.get('cache-control')).toBe('no-store');
      expect(Date.parse(l.body!.expiresAt) - Date.now()).toBeLessThanOrEqual(60_000);
      // On the memory backend the signed URL is the in-process presign token (a
      // real backend signs a GCS / S3 URL through the same `presign`).
      const token = /^\/host\/openwop-app\/blob\/presigned\/(.+)$/.exec(l.body!.url)?.[1];
      expect(token, l.body!.url).toBeTruthy();
      const signed = resolvePresignToken(decodeURIComponent(token!));
      if (!signed.ok) throw new Error(`presign token did not resolve: ${signed.reason}`);
      expect(signed.entry.contentType).toBe('application/zip');
      expect(signed.entry.expiresAtMs - Date.now()).toBeLessThanOrEqual(60_000);
      const zip = await JSZip.loadAsync(Buffer.from(signed.entry.contentBase64, 'base64'));
      const names = Object.keys(zip.files);
      expect(names).toHaveLength(1);
      expect(names[0]).toMatch(/^openwop-data-export-\d{4}-\d{2}-\d{2}\.json$/);
      const doc = JSON.parse(await zip.file(names[0]!)!.async('string')) as SelfExport & { version: number };
      expect(doc.version).toBe(1);
      const personal = doc.workspaces.find((w) => w.personal)!;
      expect(personal.tenantId).toBe(me.tenantId);
      expect(personal.export.parts.find((p) => p.exporter === 'userExporter')?.sections.account?.[0]).toMatchObject({ email: me.email });

      // Another person, in another tenant, cannot resolve it (the prefix is their own).
      const other = await login();
      expect(other.tenantId).not.toBe(me.tenantId);
      expect((await other.c.get(r.body!.download!)).status).toBe(404);
      // Not signed in: refused.
      expect([401, 403]).toContain((await client(base).get(r.body!.download!)).status);
      // A malformed id, and a well-formed id that was never stored.
      expect((await me.c.get('/host/openwop-app/account/data-export?link=..%2F..%2Fx')).status).toBe(404);
      expect((await me.c.get(`/host/openwop-app/account/data-export?link=${Date.now() + 60_000}.AAAAAAAAAAAAAAAAAAAAAAAA`)).status).toBe(404);
      // Past its expiry the link is refused, even though the object is still there.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(r.body!.expiresAt!) + 1000 });
      try {
        const gone = await me.c.get<{ details?: { reason?: string } }>(r.body!.download!);
        expect(gone.status).toBe(410);
        expect(gone.body?.details?.reason).toBe('link_expired');
      } finally { vi.useRealTimers(); }

      // The person's export lists the stored copy (never its link); erasure deletes it.
      expect((await exportSubjectExportLinks(me.tenantId, me.userId)).storedDataExports).toHaveLength(1);
      expect(await eraseSubjectExportLinks(me.tenantId, me.userId)).toEqual({ rowsTouched: 1 });
      expect((await me.c.get(r.body!.download!)).status).toBe(404);
      expect(await exportSubjectExportLinks(me.tenantId, me.userId)).toEqual({});

      // The hourly sweep deletes an expired object; an unexpired one stays.
      const late = await login();
      const lr = await late.c.get<LinkBody>('/host/openwop-app/account/data-export');
      expect(lr.body?.delivery).toBe('link');
      expect((await sweepExpiredSubjectExports(Date.now())).deleted).toBe(0);
      expect((await late.c.get(lr.body!.download!)).status).toBe(200);
      expect((await sweepExpiredSubjectExports(Date.parse(lr.body!.expiresAt!) + 1)).deleted).toBeGreaterThanOrEqual(1);
      expect(await exportSubjectExportLinks(late.tenantId, late.userId)).toEqual({});

      // Deleting the account deletes the stored export at once, not at its expiry
      // (review of #7128: the delete route walked every tenant store but not this one).
      const leaver = await login();
      const lv = await leaver.c.get<LinkBody>('/host/openwop-app/account/data-export');
      expect(lv.body?.delivery).toBe('link');
      expect((await exportSubjectExportLinks(leaver.tenantId, leaver.userId)).storedDataExports).toHaveLength(1);
      const del = await leaver.c.del<{ error?: unknown }>('/host/openwop-app/account');
      expect(del.status, JSON.stringify(del.body)).toBe(200);
      expect(await exportSubjectExportLinks(leaver.tenantId, leaver.userId)).toEqual({});

      // A store that fails streams the document instead: the person still gets it.
      process.env.OPENWOP_SURFACE_BLOB = 'no-such-backend';
      const fb = await login();
      const s = await fb.c.get<SelfExport & LinkBody>('/host/openwop-app/account/data-export');
      expect(s.status, JSON.stringify(s.body)).toBe(200);
      expect(s.body?.delivery).toBeUndefined();
      expect(s.headers.get('content-disposition')).toMatch(/^attachment; filename="openwop-data-export-/);
      expect(s.body!.workspaces.find((w) => w.personal)?.tenantId).toBe(fb.tenantId);
    } finally {
      for (const [k, v] of [['OPENWOP_SUBJECT_EXPORT_DELIVERY', prev.delivery], ['OPENWOP_SURFACE_BLOB', prev.blob]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('14. ADR 1170 P3b: the admin door behind a link — only the admin who exported can open it, in that workspace, and the subject\'s erasure deletes it', async () => {
    const prev = process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY;
    process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY = 'link';
    // Imported here for the same reason as case 13 (the registries reset above).
    const { eraseSubjectExportLinks, exportSubjectExportLinks } = await import('../src/host/subjectExportLink.js');
    const { resolvePresignToken } = await import('../src/host/inMemorySurfaces.js');
    const { createWorkspace, createMember } = await import('../src/host/accessControlService.js');
    const { upsertFromPrincipal } = await import('../src/features/users/usersService.js');
    const { signSession, COOKIE_TTL_SECONDS } = await import('../src/middleware/cookieSession.js');
    const { saveConfig } = await import('../src/host/featureToggles/service.js');
    const { getToggleDefault } = await import('../src/host/featureToggles/registry.js');
    const { randomBytes } = await import('node:crypto');
    const consent = getToggleDefault('consent')!;
    await saveConfig({ ...consent, status: 'on' }, 'test');
    type AdminLinkBody = { delivery?: string; ok?: boolean; linkId?: string; expiresAt?: string; download?: string; tenantId?: string };
    // A seated member of a shared workspace, signed in with that workspace active.
    const seat = async (tenantId: string, who: string, roles: string[]): Promise<{ get: <T>(p: string) => Promise<Res<T>>; userId: string }> => {
      const user = await upsertFromPrincipal({ tenantId, principalId: `oidc:${who}`, source: 'oidc' });
      await createMember({ tenantId, orgId: tenantId, subject: user.userId, displayName: who, roles });
      const now = Math.floor(Date.now() / 1000);
      const cookie = `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId, tier: 'user', userId: user.userId, personalTenant: `ws:home-${who}`, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
      return {
        userId: user.userId,
        get: async <T>(p: string): Promise<Res<T>> => {
          const res = await fetch(`${BASE}${p}`, { headers: { cookie } });
          const text = await res.text();
          return { status: res.status, body: text ? (JSON.parse(text) as T) : undefined, headers: res.headers };
        },
      };
    };
    try {
      const tag = Date.now().toString(36);
      const ws = (await createWorkspace({ name: 'P3b', ownerSubject: `oidc:p3b-owner-${tag}` })).tenantId;
      const ws2 = (await createWorkspace({ name: 'P3b other', ownerSubject: `oidc:p3b-owner2-${tag}` })).tenantId;
      const admin = await seat(ws, `p3b-admin-${tag}`, ['admin']);
      const coAdmin = await seat(ws, `p3b-coadmin-${tag}`, ['admin']);
      const viewer = await seat(ws, `p3b-viewer-${tag}`, ['viewer']);
      const elsewhereAdmin = await seat(ws2, `p3b-admin2-${tag}`, ['admin']);
      const subjectKey = `person-${tag}@example.test`;
      const path = `/host/openwop-app/consent/orgs/${encodeURIComponent(ws)}/subjects/${encodeURIComponent(subjectKey)}/export`;
      const r = await admin.get<AdminLinkBody>(path);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body).toMatchObject({ delivery: 'link', ok: true });
      expect(r.headers.get('content-disposition')).toBeNull();
      expect(r.headers.get('cache-control')).toBe('no-store');
      expect(r.body?.tenantId).toBeUndefined(); // the document is in the zip, not the reply
      expect(r.body!.download).toBe(`${path}?link=${encodeURIComponent(r.body!.linkId!)}`);

      // The exporting admin gets a short-lived signed URL; the zip holds the streamed document.
      const l = await admin.get<{ url: string; expiresAt: string }>(r.body!.download!);
      expect(l.status, JSON.stringify(l.body)).toBe(200);
      expect(l.headers.get('cache-control')).toBe('no-store');
      const token = /^\/host\/openwop-app\/blob\/presigned\/(.+)$/.exec(l.body!.url)?.[1];
      const signed = resolvePresignToken(decodeURIComponent(token ?? ''));
      if (!signed.ok) throw new Error(`presign token did not resolve: ${signed.reason}`);
      const zip = await JSZip.loadAsync(Buffer.from(signed.entry.contentBase64, 'base64'));
      const names = Object.keys(zip.files);
      expect(names).toEqual([expect.stringMatching(/^subject-export-[0-9a-f]{16}\.json$/)]);
      const doc = JSON.parse(await zip.file(names[0]!)!.async('string')) as SubjectExportResult & { ok: boolean };
      expect(doc).toMatchObject({ ok: true, tenantId: ws, tenantScope: 'this-tenant-only' });

      // A second admin of the SAME workspace cannot open the first admin's copy, nor it theirs.
      const mine = await coAdmin.get<AdminLinkBody>(path);
      expect(mine.status, JSON.stringify(mine.body)).toBe(200);
      expect(mine.body?.delivery).toBe('link');
      expect((await coAdmin.get(r.body!.download!)).status).toBe(404);
      expect((await admin.get(mine.body!.download!)).status).toBe(404);
      // The same id under another subject's path is not this copy.
      const otherSubject = `/host/openwop-app/consent/orgs/${encodeURIComponent(ws)}/subjects/${encodeURIComponent('someone-else@example.test')}/export?link=${encodeURIComponent(r.body!.linkId!)}`;
      expect((await admin.get(otherSubject)).status).toBe(404);
      // An admin of another workspace, under their own workspace's path: not this copy.
      expect((await elsewhereAdmin.get(`/host/openwop-app/consent/orgs/${encodeURIComponent(ws2)}/subjects/${encodeURIComponent(subjectKey)}/export?link=${encodeURIComponent(r.body!.linkId!)}`)).status).toBe(404);
      // A viewer of this workspace, and nobody signed in, are refused before any lookup.
      expect((await viewer.get(r.body!.download!)).status).toBe(403);
      expect([401, 403, 404]).toContain((await client(base).get(r.body!.download!)).status);
      // Past its expiry: 410.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(r.body!.expiresAt!) + 1000 });
      try {
        expect((await admin.get(r.body!.download!)).status).toBe(410);
      } finally { vi.useRealTimers(); }

      // The subject's own export lists both copies made about them (never a link)…
      const listed = (await exportSubjectExportLinks(ws, subjectKey)).storedDataExports as Array<{ madeBy: string }> | undefined;
      expect(listed?.map((x) => x.madeBy)).toEqual(['workspace-admin', 'workspace-admin']);
      // …and the admin's own export does not count a copy about someone else as theirs.
      expect(await exportSubjectExportLinks(ws, admin.userId)).toEqual({});
      // The subject's erasure in this workspace deletes every admin's copy.
      expect(await eraseSubjectExportLinks(ws, subjectKey)).toEqual({ rowsTouched: 2 });
      expect((await coAdmin.get(mine.body!.download!)).status).toBe(404);
      expect(await exportSubjectExportLinks(ws, subjectKey)).toEqual({});
    } finally {
      if (prev === undefined) delete process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY; else process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY = prev;
      await saveConfig({ ...consent }, 'test');
    }
  });

  it('15. ADR 1170 P3b: the admin door follows the delivery flag exactly like self-serve (default and auto on memory stream; auto on a durable blob links)', async () => {
    const prev = { delivery: process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY, blob: process.env.OPENWOP_SURFACE_BLOB };
    const { subjectExportBlob } = await import('../src/host/inMemorySurfaces.js');
    const { registerSurfaceAdapter } = await import('../src/host/surfaceBackends.js');
    type Body = { delivery?: string; download?: string };
    try {
      const owner = await login();
      const org = await owner.c.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
      expect(org.status, JSON.stringify(org.body)).toBe(201);
      const path = `/host/openwop-app/consent/orgs/${org.body!.orgId}/subjects/${encodeURIComponent(`flag-${Date.now()}@example.test`)}/export`;
      const streams = async (): Promise<void> => {
        const r = await owner.c.get<Body>(path);
        expect(r.status, JSON.stringify(r.body)).toBe(200);
        expect(r.body?.delivery).toBeUndefined();
        expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="subject-export-[0-9a-f]{16}\.json"$/);
      };
      delete process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY;
      await streams();
      process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY = 'auto';
      await streams(); // the test host selects the process-local memory blob
      // A durable backend selected (a stand-in adapter over the same store): `auto` links.
      const store = subjectExportBlob();
      registerSurfaceAdapter('blob', 'p3b-durable-standin', () => store);
      process.env.OPENWOP_SURFACE_BLOB = 'p3b-durable-standin';
      const r = await owner.c.get<Body>(path);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body?.delivery).toBe('link');
      expect(r.headers.get('content-disposition')).toBeNull();
      expect((await owner.c.get(r.body!.download!)).status).toBe(200);
    } finally {
      for (const [k, v] of [['OPENWOP_SUBJECT_EXPORT_DELIVERY', prev.delivery], ['OPENWOP_SURFACE_BLOB', prev.blob]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('16. ADR 1170 P3b (review of #7145): deleting the account deletes the admin copies made in shared workspaces, except in one under legal hold, which the reply and the audit count as held', async () => {
    const prev = process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY;
    process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY = 'link';
    const { exportSubjectExportLinks, storeAdminSubjectExport, eraseSubjectExportLinks } = await import('../src/host/subjectExportLink.js');
    const { createWorkspace, createMember } = await import('../src/host/accessControlService.js');
    const { signSession, COOKIE_TTL_SECONDS } = await import('../src/middleware/cookieSession.js');
    const { saveConfig } = await import('../src/host/featureToggles/service.js');
    const { getToggleDefault } = await import('../src/host/featureToggles/registry.js');
    const { setRetentionHold, clearRetentionHold } = await import('../src/host/retentionHold.js');
    const { randomBytes } = await import('node:crypto');
    const consent = getToggleDefault('consent')!;
    await saveConfig({ ...consent, status: 'on' }, 'test');
    const tag = Date.now().toString(36);
    const ws = (await createWorkspace({ name: 'P3b leave', ownerSubject: `oidc:p3b-leave-owner-${tag}` })).tenantId;
    const held = (await createWorkspace({ name: 'P3b held', ownerSubject: `oidc:p3b-held-owner-${tag}` })).tenantId;
    const subjectKey = `third-party-${tag}@example.test`;
    try {
      // A real person (personal tenant `user:…`), seated as an admin of two shared workspaces.
      const me = await login();
      await createMember({ tenantId: ws, orgId: ws, subject: me.userId, displayName: 'Leaver', roles: ['admin'] });
      await createMember({ tenantId: held, orgId: held, subject: me.userId, displayName: 'Leaver', roles: ['admin'] });
      const now = Math.floor(Date.now() / 1000);
      const cookie = `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: ws, tier: 'user', userId: me.userId, personalTenant: me.tenantId, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
      const call = async <T>(method: string, p: string): Promise<Res<T>> => {
        const res = await fetch(`${BASE}${p}`, { method, headers: { cookie } });
        const text = await res.text();
        return { status: res.status, body: text ? (JSON.parse(text) as T) : undefined, headers: res.headers };
      };
      const r = await call<{ delivery?: string }>('GET', `/host/openwop-app/consent/orgs/${encodeURIComponent(ws)}/subjects/${encodeURIComponent(subjectKey)}/export`);
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(r.body?.delivery).toBe('link');
      expect((await exportSubjectExportLinks(ws, subjectKey)).storedDataExports).toHaveLength(1);
      // A copy in a workspace under legal hold.
      await storeAdminSubjectExport({ tenantId: held, adminSubject: me.userId, subjectKey, document: { ok: true }, filename: 'x.json' });
      await setRetentionHold(held, 'litigation (test)');

      const del = await call<{ deleted?: boolean; storedExportsFailed?: number; storedExportsHeld?: number }>('DELETE', '/host/openwop-app/account');
      expect(del.status, JSON.stringify(del.body)).toBe(200);
      // The held copy is reported as KEPT (a count, no workspace id), not as a failure.
      expect(del.body).toMatchObject({ deleted: true, storedExportsFailed: 0, storedExportsHeld: 1 });
      expect(JSON.stringify(del.body)).not.toContain(held);
      const audit = (await hostExtStorage().listAudit({ actionPrefix: 'account.delete' })).find((a) => a.resource === me.tenantId);
      expect(audit?.payload).toMatchObject({ storedExportsFailed: 0, storedExportsHeld: 1 });
      // Gone from the shared workspace at once, not at expiry…
      expect(await exportSubjectExportLinks(ws, subjectKey)).toEqual({});
      // …kept where a legal hold is on (the sweep's rule), and not counted as a failure.
      expect((await exportSubjectExportLinks(held, subjectKey)).storedDataExports).toHaveLength(1);
    } finally {
      await clearRetentionHold(held);
      await eraseSubjectExportLinks(held, subjectKey);
      if (prev === undefined) delete process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY; else process.env.OPENWOP_SUBJECT_EXPORT_DELIVERY = prev;
      await saveConfig({ ...consent }, 'test');
    }
  });
});
