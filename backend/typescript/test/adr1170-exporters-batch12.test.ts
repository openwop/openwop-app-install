/**
 * ADR 1170 P2 — twelve more subject exporters, each a read-only mirror of its
 * eraser: access-control memberships and orgs created, analytics events,
 * developer-key metadata, knowledge-sync sources, private-prompt import claims,
 * the decision-suggester queue, UCP agent purchases, Commerce Connect operator
 * actions, journey enrollments and send-policy edits, autonomy policy actors,
 * campaign-intel actors and campaign-playbook actors.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writer where one runs without a
 * booted app (a store a heavy writer guards is seeded on its own collection
 * name, the chan-f19 suggester-queue test's shape), then calls the exporter for
 * A in the first tenant. Red when: A's rows are missing, B's rows or B's id
 * appear (other than masked as `other-participant`), the other tenant's row
 * appears, or a field the exporter must leave out (a key token, hash or hint,
 * a click token, a visitor hash, a payment mandate proof, a provider error, an
 * operator reason, configuration bodies) is present.
 *
 *  1. access control: A's membership (name, email, roles) and the org A created.
 *  2. analytics: A's session events plus the visitor-hash sibling; no owx, no hash.
 *  3. developer keys: metadata only; no token, tokenHash or hint.
 *  4. knowledge sync, portability claims and the suggester queue.
 *  5. UCP purchases (no payment mandate) and Commerce Connect actions (no reason).
 *  6. journeys: a contact key reaches enrollments, a member key reaches send-policy edits.
 *  7. autonomy: bindings, policy versions, digest notices and vetoes.
 *  8. campaign intel: caps, plans (others masked), UTM policy and attribution settings.
 *  9. campaign playbooks: drafts, installs, agency layers and rollouts (others masked).
 * 10. registry: the four registered at module load or by a register call here mirror their erasers
 *     (the rest register in `registerRoutes` or the host-erasers boot step; case 7 of
 *     adr1170-subject-export.test.ts holds those on a booted app).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { initInMemorySurfaces } from '../src/host/inMemorySurfaces.js';
import { DurableCollection, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { openStorage } from '../src/storage/index.js';
import { registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportSections } from '../src/host/subjectExport.js';
import { createMember, createOrg, exportSubjectAccessControl, registerAccessControlErasure } from '../src/host/accessControlService.js';
import { exportSubjectAnalytics, recordEvent } from '../src/features/analytics/analyticsService.js';
import { exportDeveloperKeysForSubject, issueApiKey } from '../src/features/developer-keys/apiKeyService.js';
import { exportKnowledgeSyncSubject, type SyncSource } from '../src/features/knowledge-sync/knowledgeSyncService.js';
import { exportPortabilitySubject } from '../src/features/portability/portabilityService.js';
import { exportSuggesterQueueSubject, registerSuggesterQueueErasure } from '../src/features/team-intent-ledger/decisionSuggester.js';
import { buildPurchaseDraft, exportSubjectUcpPurchases } from '../src/features/commerce/ucpBuyer/ucpBuyerService.js';
import { paidListings } from '../src/features/commerce-connect/stores.js';
import { dissolveListing, setListingState } from '../src/features/commerce-connect/listings.js';
import { exportCommerceConnectSubject, registerCommerceConnectErasure } from '../src/features/commerce-connect/erasure.js';
import { enroll, exportJourneyEnrollmentSubject } from '../src/features/campaign-journeys/journeyService.js';
import { setSendPolicy } from '../src/features/campaign-journeys/sendPolicy.js';
import { getBinding, savePolicy } from '../src/host/autonomyPolicy/store.js';
import { castVeto, openVetoWindow } from '../src/host/autonomyPolicy/veto.js';
import { exportAutonomyPolicySubject } from '../src/host/autonomyPolicy/erasure.js';
import { createCap } from '../src/features/campaign-intel/spendCaps.js';
import { setUtmPolicy } from '../src/features/campaign-intel/utmGovernance.js';
import { DEFAULT_ATTRIBUTION_SETTINGS, setAttributionSettings } from '../src/features/campaign-intel/attributionSettings.js';
import type { ReallocationPlan } from '../src/features/campaign-intel/reallocation.js';
import { exportCampaignIntelSubject } from '../src/features/campaign-intel/erasure.js';
import { DEFAULT_UTM_POLICY } from '../src/host/trackedUrl.js';
import type { PlaybookDraft, PlaybookInstallation } from '../src/features/campaign-playbooks/types.js';
import type { PlaybookRollout } from '../src/features/campaign-playbooks/rolloutService.js';
import { exportCampaignPlaybooksSubject } from '../src/features/campaign-playbooks/erasure.js';

vi.mock('undici', async (importOriginal) => ({
  ...(await importOriginal<typeof import('undici')>()),
  fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
}));

beforeAll(async () => {
  initInMemorySurfaces({ dataDir: mkdtempSync(join(tmpdir(), 'openwop-b12-')) });
  initHostExtPersistence(await openStorage('memory://'));
  process.env.OPENWOP_UCP_BUYER_ORG_CAP_MINOR = '100000000';
  registerAccessControlErasure();
  registerSuggesterQueueErasure();
  registerCommerceConnectErasure();
});

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b12'), T2: uniq('t-b12x'), A: uniq('user:alice'), B: uniq('user:bob') });
type Row = Record<string, unknown>;
const rows = (s: SubjectExportSections, section: string): Row[] => (s[section] ?? []) as Row[];
const AT = '2026-10-26T00:00:00.000Z';

describe('ADR 1170 P2 — exporter batch 12', () => {
  it('1. access control: the person\'s memberships (the PII the eraser redacts) and the orgs they created', async () => {
    const { T, T2, A, B } = seed();
    const org = await createOrg({ tenantId: T, createdBy: A, name: 'Alice Org', ownerSubject: A, ownerDisplayName: 'Alice Owner' });
    await createMember({ tenantId: T, orgId: org.orgId, subject: B, displayName: 'Bob Member', email: 'bob@b12.test', roles: ['viewer'] });
    const bobOrg = await createOrg({ tenantId: T, createdBy: B, name: 'Bob Org' });
    await createMember({ tenantId: T, orgId: bobOrg.orgId, subject: A, displayName: 'Alice In Bob Org', email: 'alice@b12.test', roles: ['editor'] });
    await createOrg({ tenantId: T2, createdBy: A, name: 'Alice T2 Org', ownerSubject: A, ownerDisplayName: 'Alice T2' });
    const s = await exportSubjectAccessControl(T, A);
    expect(rows(s, 'orgMemberships')).toEqual(expect.arrayContaining([
      expect.objectContaining({ orgId: org.orgId, subject: A, displayName: 'Alice Owner', roles: ['owner'] }),
      expect.objectContaining({ orgId: bobOrg.orgId, subject: A, displayName: 'Alice In Bob Org', email: 'alice@b12.test', roles: ['editor'] }),
    ]));
    expect(rows(s, 'orgMemberships')).toHaveLength(2);
    expect(rows(s, 'orgsCreated')).toEqual([{ orgId: org.orgId, name: 'Alice Org', createdBy: A, createdAt: expect.any(String) }]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|Bob Member|bob@|"name":"Bob Org"|Alice T2`));
    expect(await exportSubjectAccessControl(T, uniq('user:nobody'))).toEqual({});
  });

  it('2. analytics: the person\'s events and their visitor-hash siblings, never the hash or the click token', async () => {
    const { T, T2 } = seed();
    const sa = uniq('sess-a');
    const vh = uniq('vh-a');
    await recordEvent({ tenantId: T, orgId: 'org-1', raw: { type: 'pageview', path: '/pricing?email=x', sessionKey: sa, clickIds: { gclid: 'g-alice' }, owx: 'OWX-SECRET-TOKEN' }, visitorHash: vh, device: 'mobile', country: 'DE' });
    await recordEvent({ tenantId: T, orgId: 'org-1', raw: { type: 'event', name: 'signup' }, visitorHash: vh });
    await recordEvent({ tenantId: T, orgId: 'org-1', raw: { type: 'pageview', path: '/bob', sessionKey: uniq('sess-b') } });
    await recordEvent({ tenantId: T2, orgId: 'org-1', raw: { type: 'pageview', path: '/t2', sessionKey: sa } });
    const s = await exportSubjectAnalytics(T, sa);
    const ev = rows(s, 'analyticsEvents');
    expect(ev).toHaveLength(2);
    expect(ev).toEqual(expect.arrayContaining([
      // ADR 1276 — the device class and country stored on the row are in the copy.
      expect.objectContaining({ type: 'pageview', path: '/pricing', sessionKey: sa, clickIds: { gclid: 'g-alice' }, device: 'mobile', country: 'DE' }),
      expect.objectContaining({ type: 'event', name: 'signup' }),
    ]));
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`OWX-SECRET|${vh}|/bob|/t2|visitorHash|owx`));
  });

  it('3. developer keys: metadata of the keys the person issued, never the token, its hash or the hint', async () => {
    const { T, T2, A, B } = seed();
    const mine = await issueApiKey({ tenantId: T, name: 'alice deploy key', createdBy: A, scopes: ['runs:read'] });
    const bobs = await issueApiKey({ tenantId: T, name: 'bob key', createdBy: B, scopes: ['*'] });
    await issueApiKey({ tenantId: T2, name: 'alice t2 key', createdBy: A, scopes: ['*'] });
    const s = await exportDeveloperKeysForSubject(T, A);
    expect(rows(s, 'developerKeys')).toEqual([expect.objectContaining({ keyId: mine.key.keyId, name: 'alice deploy key', scopes: ['runs:read'], createdBy: A })]);
    const text = JSON.stringify(s);
    expect(text).not.toContain(mine.token);
    expect(text).not.toMatch(new RegExp(`tokenHash|"hint"|${bobs.key.keyId}|bob key|t2 key`));
    if (mine.key.hint) expect(text).not.toContain(mine.key.hint);
  });

  it('4. knowledge sync, private-prompt import claims and the suggester queue', async () => {
    const { T, T2, A, B } = seed();
    const sources = new DurableCollection<SyncSource>('knowledge-sync:source', (r) => `${r.tenantId}:${r.id}`);
    const src = (tenantId: string, id: string, who: string): SyncSource => ({
      id, tenantId, orgId: 'org-1', connectionId: 'conn-1', provider: 'google', externalFolderId: `folder-${id}`, folderName: `Folder ${id}`,
      collectionId: 'col-1', cadence: 'daily', status: 'active', lastError: 'PROVIDER SAID NO', createdBy: who, createdAt: AT, updatedAt: AT,
    });
    await sources.put(src(T, 'ks-a', A));
    await sources.put(src(T, 'ks-b', B));
    await sources.put(src(T2, 'ks-t2', A));
    const ks = await exportKnowledgeSyncSubject(T, A);
    expect(rows(ks, 'knowledgeSyncSources')).toEqual([expect.objectContaining({ id: 'ks-a', externalFolderId: 'folder-ks-a', folderName: 'Folder ks-a', createdBy: A })]);
    expect(JSON.stringify(ks)).not.toMatch(/ks-b|ks-t2|PROVIDER SAID NO/);
    expect(await exportKnowledgeSyncSubject(T, 'erased:subject')).toEqual({});

    const claims = new DurableCollection<{ key: string; tenantId: string; createdAt: string; ownerUserId?: string }>('portability:import-claims', (c) => c.key);
    await claims.put({ key: `${T}:prompt:org-1:${A}:Weekly recap`, tenantId: T, createdAt: AT, ownerUserId: A });
    await claims.put({ key: `${T}:prompt:org-1:${A}:Legacy prompt`, tenantId: T, createdAt: AT });
    await claims.put({ key: `${T}:prompt:org-1:${B}:Bob prompt`, tenantId: T, createdAt: AT, ownerUserId: B });
    await claims.put({ key: `${T}:roster:persona-1`, tenantId: T, createdAt: AT });
    await claims.put({ key: `${T2}:prompt:org-1:${A}:T2 prompt`, tenantId: T2, createdAt: AT, ownerUserId: A });
    const pc = await exportPortabilitySubject(T, A);
    expect(rows(pc, 'privatePromptImportClaims').map((r) => r.claim)).toEqual(expect.arrayContaining([`prompt:org-1:${A}:Weekly recap`, `prompt:org-1:${A}:Legacy prompt`]));
    expect(rows(pc, 'privatePromptImportClaims')).toHaveLength(2);
    expect(JSON.stringify(pc)).not.toMatch(/Bob prompt|roster|T2 prompt/);

    const queue = new DurableCollection<{ key: string; tenantId: string; projectId: string; conversationId: string; messageRef: string; text: string; createdAt: string; authorUserId?: string }>('team-ledger:suggester-queue', (p) => p.key, undefined, (p) => p.tenantId);
    await queue.put({ key: `${T}:m-a`, tenantId: T, projectId: 'p1', conversationId: 'c1', messageRef: 'm-a', text: 'We decided to ship Friday.', createdAt: AT, authorUserId: A });
    await queue.put({ key: `${T}:m-b`, tenantId: T, projectId: 'p1', conversationId: 'c1', messageRef: 'm-b', text: 'Bob text here.', createdAt: AT, authorUserId: B });
    await queue.put({ key: `${T2}:m-a`, tenantId: T2, projectId: 'p1', conversationId: 'c1', messageRef: 'm-a', text: 'T2 text.', createdAt: AT, authorUserId: A });
    const q = await exportSuggesterQueueSubject(T, A);
    expect(rows(q, 'decisionSuggesterQueue')).toEqual([{ projectId: 'p1', conversationId: 'c1', messageRef: 'm-a', text: 'We decided to ship Friday.', authorUserId: A, createdAt: AT }]);
    expect(JSON.stringify(q)).not.toMatch(/Bob text|T2 text/);
  });

  it('5. UCP purchases (no payment mandate) and Commerce Connect operator actions (no reason)', async () => {
    const { T, T2, A, B } = seed();
    const draft = (tenantId: string, who: string, intent: string) => buildPurchaseDraft({
      tenantId, orgId: 'org-1', createdBy: who, merchantUrl: 'https://merchant.example', intent, maxAmountMinor: 50000, currency: 'USD',
      lines: [{ externalProductId: 'sku-1', name: 'Widget', quantity: 2, unitPriceMinor: 1200 }],
    });
    const mine = await draft(T, A, 'flowers for Jane at 12 Elm St');
    await draft(T, B, 'bob buys coffee');
    await draft(T2, A, 'alice in t2');
    const u = await exportSubjectUcpPurchases(T, A.toUpperCase());
    expect(rows(u, 'ucpPurchases')).toEqual([expect.objectContaining({
      purchaseId: mine.purchaseId, merchantUrl: 'https://merchant.example', createdBy: A, status: 'draft',
      intent: expect.objectContaining({ text: 'flowers for Jane at 12 Elm St', maxAmountMinor: 50000 }),
      cart: expect.objectContaining({ totalMinor: 2400, lines: [expect.objectContaining({ name: 'Widget', quantity: 2 })] }),
    })]);
    expect(JSON.stringify(u)).not.toMatch(/bob buys|in t2|paymentMandate|proof/);

    const listing = async (packName: string, seller: string) => paidListings.put({ packName, sellerTenantId: seller, lane: 'free', createdAt: AT, updatedAt: AT });
    const [p1, p2, p3, p4] = [uniq('pack-a'), uniq('pack-b'), uniq('pack-c'), uniq('pack-t2')];
    for (const p of [p1, p2, p3]) await listing(p, T);
    await listing(p4, T2);
    await dissolveListing(p1, A, 'OPERATOR REASON squatting');
    await setListingState(p2, 'suspended', A, 'OPERATOR REASON hold');
    await setListingState(p3, 'suspended', B, 'bob hold');
    await dissolveListing(p4, A, 'other tenant');
    const cc = await exportCommerceConnectSubject(T, A);
    expect(rows(cc, 'listingsDissolved')).toEqual([{ packName: p1, by: A, at: expect.any(String) }]);
    expect(rows(cc, 'listingStateChanges')).toEqual(expect.arrayContaining([
      { packName: p1, state: 'tombstoned', by: A, at: expect.any(String) },
      { packName: p2, state: 'suspended', by: A, at: expect.any(String) },
    ]));
    expect(rows(cc, 'listingStateChanges')).toHaveLength(2);
    expect(JSON.stringify(cc)).not.toMatch(new RegExp(`OPERATOR REASON|${p3}|${p4}|${B}`));
  });

  it('6. journeys: a contact key reaches its enrollments, a member key the send policies they saved', async () => {
    const { T, T2, A, B } = seed();
    const [ca, cb] = [uniq('crm:contact-a'), uniq('crm:contact-b')];
    await enroll(T, 'journey-welcome', ca, 'run-1');
    await enroll(T, 'journey-welcome', cb, 'run-2');
    await enroll(T2, 'journey-welcome', ca, 'run-3');
    const j = await exportJourneyEnrollmentSubject(T, ca);
    expect(rows(j, 'journeyEnrollments')).toEqual([expect.objectContaining({ journeyId: 'journey-welcome', contactId: ca, runId: 'run-1' })]);
    expect(JSON.stringify(j)).not.toMatch(new RegExp(`${cb}|run-2|run-3`));

    await setSendPolicy({ tenantId: T, orgId: 'org-a', updatedBy: A });
    await setSendPolicy({ tenantId: T, orgId: 'org-b', updatedBy: B });
    await setSendPolicy({ tenantId: T2, orgId: 'org-a', updatedBy: A });
    const sp = await exportJourneyEnrollmentSubject(T, A);
    expect(rows(sp, 'sendPolicyEdits')).toEqual([{ orgId: 'org-a', updatedBy: A, updatedAt: expect.any(String) }]);
    expect(rows(sp, 'journeyEnrollments')).toEqual([]);
    expect(JSON.stringify(sp)).not.toMatch(/org-b|windows/);
  });

  it('7. autonomy: bindings, policy versions, digest notices and vetoes, this tenant only', async () => {
    const { T, T2, A, B } = seed();
    const save = async (tenantId: string, orgId: string, who: string, name: string) => savePolicy({
      tenantId, orgId, actor: who, expected: await getBinding(tenantId, orgId), input: { kind: 'custom', name, basePreset: 'guarded@1', rules: [] },
    });
    await save(T, 'org-a', A, 'Alice policy');
    await save(T, 'org-b', B, 'Bob policy');
    await save(T2, 'org-a', A, 'T2 policy');

    const digest = new DurableCollection<{ key: string; tenantId: string; day: string; recipientUserId: string; actionClass: 'plan.approve'; summary: string; createdAt: string }>('autonomy:digest-item', (i) => i.key, undefined, (i) => i.tenantId);
    await digest.put({ key: `${T}::2026-10-26::${A}::1`, tenantId: T, day: '2026-10-26', recipientUserId: A, actionClass: 'plan.approve', summary: 'Plan approved for Alice', createdAt: AT });
    await digest.put({ key: `${T}::2026-10-26::${B}::1`, tenantId: T, day: '2026-10-26', recipientUserId: B, actionClass: 'plan.approve', summary: 'Plan approved for Bob', createdAt: AT });

    const veto = async (tenantId: string, runId: string, who: string, reason: string) => {
      const { record } = await openVetoWindow({ tenantId, campaignId: 'camp-1', runId, gateKey: 'g1', actionClass: 'plan.approve', ruleId: 'r1', notify: { channels: ['inbox'], digest: 'immediate' }, windowMs: 3_600_000 });
      await castVeto({ tenantId, campaignId: 'camp-1', vetoId: record.vetoId, by: who, reason });
    };
    await veto(T, 'run-a', A, 'too expensive says alice');
    await veto(T, 'run-b', B, 'bob reason');
    await veto(T2, 'run-c', A, 'alice in t2');

    const s = await exportAutonomyPolicySubject(T, A);
    expect(rows(s, 'autonomyBindingsSet')).toEqual([expect.objectContaining({ orgId: 'org-a', updatedBy: A })]);
    expect(rows(s, 'autonomyPoliciesSaved')).toEqual([expect.objectContaining({ name: 'Alice policy', version: 1, createdBy: A })]);
    expect(rows(s, 'autonomyDigestNotices')).toEqual([expect.objectContaining({ recipientUserId: A, summary: 'Plan approved for Alice' })]);
    expect(rows(s, 'autonomyVetoesCast')).toEqual([expect.objectContaining({ runId: 'run-a', status: 'vetoed', vetoedBy: A, reason: 'too expensive says alice' })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|Bob policy|T2 policy|bob reason|in t2|"rules"`));
  });

  it('8. campaign intel: caps, plans (others masked), UTM policy and attribution settings', async () => {
    const { T, T2, A, B } = seed();
    await createCap(T, 'org-a', { scope: { kind: 'client' }, limitMinor: 5000, currency: 'USD' }, A);
    await createCap(T, 'org-a', { scope: { kind: 'client' }, limitMinor: 7777, currency: 'USD' }, B);
    await createCap(T2, 'org-a', { scope: { kind: 'client' }, limitMinor: 9999, currency: 'USD' }, A);

    const plans = new DurableCollection<ReallocationPlan>('campaign-intel:realloc-plan', (p) => `${p.tenantId}::${p.orgId}::${p.planId}`);
    const plan = (tenantId: string, planId: string, createdBy: string, submitters: string[]): ReallocationPlan => ({
      key: `${tenantId}::org-a::${planId}`, planId, tenantId, orgId: 'org-a', source: { kind: 'route', recommendationHash: 'h' }, ops: [], dropped: [],
      planHash: 'ph', status: 'proposed', results: [], createdBy, createdAt: AT, expiresAt: AT, version: 1,
      approvalBinding: { policy: { requiredApprovals: 1, approverRoleRefs: ['owner'] }, orgId: 'org-a', submitters },
    });
    await plans.put(plan(T, 'plan-a', A, [A]));
    await plans.put(plan(T, 'plan-b', B, [B, A]));
    await plans.put(plan(T, 'plan-c', B, [B]));
    await plans.put(plan(T2, 'plan-t2', A, [A]));

    await setUtmPolicy(T, 'org-a', DEFAULT_UTM_POLICY, 0, A);
    await setUtmPolicy(T, 'org-b', DEFAULT_UTM_POLICY, 0, B);
    await setAttributionSettings(T, 'org-a', { ...DEFAULT_ATTRIBUTION_SETTINGS, lookbackDays: 14 }, 0, A);
    await setAttributionSettings(T2, 'org-a', DEFAULT_ATTRIBUTION_SETTINGS, 0, A);

    const s = await exportCampaignIntelSubject(T, A);
    expect(rows(s, 'spendCapsCreated')).toEqual([expect.objectContaining({ orgId: 'org-a', limitMinor: 5000, createdBy: A })]);
    expect(rows(s, 'reallocationPlans')).toEqual(expect.arrayContaining([
      expect.objectContaining({ planId: 'plan-a', createdBy: A, submitters: [A] }),
      expect.objectContaining({ planId: 'plan-b', createdBy: 'other-participant', submitters: ['other-participant', A] }),
    ]));
    expect(rows(s, 'reallocationPlans')).toHaveLength(2);
    expect(rows(s, 'utmPoliciesSaved')).toEqual([expect.objectContaining({ orgId: 'org-a', version: 1, updatedBy: A })]);
    expect(rows(s, 'attributionSettingsSaved')).toEqual([expect.objectContaining({ orgId: 'org-a', settings: expect.objectContaining({ lookbackDays: 14 }), updatedBy: A })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|7777|9999|plan-c|plan-t2|org-b`));
  });

  it('9. campaign playbooks: drafts, installs, agency layers and rollouts, with other people masked', async () => {
    const { T, T2, A, B } = seed();
    const drafts = new DurableCollection<PlaybookDraft>('campaign-playbooks:draft', (d) => d.key, undefined, (d) => d.tenantId);
    const draft = (tenantId: string, playbookId: string, who: string): PlaybookDraft => ({
      key: `${tenantId}::${playbookId}`, tenantId, playbookId, title: `METHOD BODY ${playbookId}`, chains: [], entryChainId: 'entry',
      defaults: { params: {} }, overridable: { params: [], slots: [] }, slots: [], changelog: '', updatedBy: who, updatedAt: AT,
    });
    await drafts.put(draft(T, 'pb-a', A));
    await drafts.put(draft(T, 'pb-b', B));
    await drafts.put(draft(T2, 'pb-t2', A));

    const installs = new DurableCollection<PlaybookInstallation>('campaign-playbooks:install', (i) => i.key, undefined, (i) => i.tenantId);
    await installs.put({
      key: `${T}::org-1::pb-a`, tenantId: T, orgId: 'org-1', playbookId: 'pb-a', status: 'installed', claimedAt: AT, pinnedVersion: '1.1.0', contentHash: 'c',
      layers: { client: { params: { secretish: 'LAYER VALUE' } } }, installedBy: B,
      history: [{ version: '1.0.0', revision: 'r0', at: AT, by: B }, { version: '1.1.0', revision: 'r1', at: AT, by: A }],
    });

    const rollouts = new DurableCollection<PlaybookRollout>('campaign-playbooks:rollout', (r) => r.key, undefined, (r) => r.tenantId);
    await rollouts.put({
      key: `${T}::ro-1`, tenantId: T, rolloutId: 'ro-1', playbookId: 'pb-a', toVersion: '1.1.0', plan: [], planHash: 'p', status: 'completed', approvalId: 'ap-1',
      requestedBy: B, createdAt: AT, decidedBy: A, decidedAt: AT,
      targets: { 'org-1': { status: 'applied', at: AT, by: A }, 'org-2': { status: 'applied', at: AT, by: B } },
    });

    const s = await exportCampaignPlaybooksSubject(T, A);
    expect(rows(s, 'playbookDraftsSaved')).toEqual([{ playbookId: 'pb-a', updatedBy: A, updatedAt: AT }]);
    expect(rows(s, 'playbookInstallations')).toEqual([expect.objectContaining({ playbookId: 'pb-a', installedBy: 'other-participant', history: [{ version: '1.1.0', at: AT, by: A }] })]);
    expect(rows(s, 'playbookRollouts')).toEqual([expect.objectContaining({ rolloutId: 'ro-1', requestedBy: 'other-participant', decidedBy: A, targetsMoved: [{ orgId: 'org-1', status: 'applied', at: AT, by: A }] })]);
    expect(JSON.stringify(s)).not.toMatch(new RegExp(`${B}|METHOD BODY|LAYER VALUE|pb-b|pb-t2|org-2`));
  });

  it('10. registry: the ones registered at module load or by their register call here mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportSubjectAccessControl', 'exportSubjectAnalytics', 'exportSuggesterQueueSubject', 'exportSubjectUcpPurchases', 'exportCommerceConnectSubject']) expect(ids, id).toContain(id);
    const covered = new Set(subjectExportCoverage().covered);
    for (const e of ['eraseSubjectAccessControl', 'eraseSubjectAnalytics', 'eraseSuggesterQueueSubject', 'eraseSubjectUcpPurchases', 'eraseCommerceConnectSubject']) expect(covered.has(e), e).toBe(true);
  });
});
