/**
 * ADR 1169/1170 CAT-9 / CAT-10 — the personal-data erasure gaps the data catalog
 * named, driven through the REAL seams on a REAL boot: `eraseSubject` (the DSAR
 * fan-out over every registered eraser) and `exportSubject` (the access export).
 *
 * Each case seeds one store with rows for the subject (both key spellings, `alice`
 * and `user:alice`, or their email inside free text), a row for another subject,
 * and a row for the subject in ANOTHER tenant. It asserts:
 *  - the export, before erasure, returns the subject's rows;
 *  - erasure redacts (or deletes) exactly the subject's rows;
 *  - the other subject's rows, and the other tenant's, are untouched.
 *
 * Every store here was reported by the catalog as `tenant-only` (reachable only by
 * deleting the whole workspace) or as covered by an eraser that left a field
 * behind. Red on the commit before the fix: see the PR body for the run.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { exportSubject } from '../src/host/subjectExport.js';
import { DurableCollection, hostExtStorage } from '../src/host/hostExtPersistence.js';
import { getAgentToolAllowlistOverride, upsertAgentToolAllowlistOverride } from '../src/host/agentToolAllowlistService.js';
import { eraseGovernancePolicySubject, getGovernancePolicy, setGovernancePolicy } from '../src/host/governanceService.js';
import { addDomain, listDomains } from '../src/host/customDomains.js';
import { createHostEventBinding, listHostEventBindings } from '../src/host/hostEventDispatcher.js';
import { getHeadlessAiDefault } from '../src/host/headlessAi.js';
import { getA2aTask, upsertA2aTask } from '../src/host/a2aTaskStore.js';
import { listPackRevocations, revokePack, isPackRevoked } from '../src/host/packRevocations.js';
import { erasePackTombstoneSubject, restorePack, tombstonePack, isTombstoned } from '../src/host/packTombstones.js';
import { getSiteConfig, setSiteConfig } from '../src/host/siteConfig/service.js';
import { resolveActiveWorkspace, setActiveWorkspace } from '../src/host/activeWorkspacePref.js';
import { getIntakeConfig, setIntakeConfig } from '../src/features/service-desk/intake.js';
import { getExperimentRow, putExperimentRow } from '../src/host/experiments/store.js';
import type { Experiment } from '../src/host/experiments/types.js';
import { createStrategy, getStrategy } from '../src/features/strategy/strategyService.js';
import { appendStrategyRevision, listStrategyRevisions } from '../src/features/strategy/revisions.js';
import { appendCheckIn, listCheckIns } from '../src/features/strategy/checkIns.js';
import { createBrand, listBrandAudit, recordBrandAudit } from '../src/features/brand/brandService.js';
import { createSyncBinding, getSyncBinding } from '../src/features/app-builder/syncBinding.js';
import { createCanvasForTenant } from '../src/host/canvasSurface.js';
import { createEnvironment, movePointer, snapshotLiveConfig } from '../src/features/environments/environmentsService.js';
import { recordObligation, resolveObligation, obligationsForRun } from '../src/host/compensationLedger.js';
import { appendDecision, tallyDecisions, type ReviewDecision } from '../src/host/reviewDecisionLedger.js';
import { freeTextMentionForms, mentionsSubject, redactMentioningStrings, subjectKeyForms, subjectMentionForms } from '../src/host/subjectErasureRedaction.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const ERASED = '[erased]';
const SUBJECT = 'user:alice';
const RAW = 'alice';
const EMAIL = 'alice@example.com';
const BOB = 'user:bob';
const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

/** Every section every exporter returned for (tenant, key), merged by name. */
async function exported(tenantId: string, key: string): Promise<Record<string, unknown[]>> {
  const r = await exportSubject(tenantId, key);
  expect(r.failedExporters, 'no exporter failed').toEqual([]);
  const out: Record<string, unknown[]> = {};
  for (const p of r.parts) for (const [name, rows] of Object.entries(p.sections)) out[name] = [...(out[name] ?? []), ...rows];
  return out;
}

async function erase(tenantId: string, key: string): Promise<void> {
  const r = await eraseSubject(tenantId, key);
  expect(r.failedFeatures, 'no eraser failed').toEqual([]);
}

/** The raw stored rows of a namespace, with their storage keys. */
async function raw(ns: string): Promise<ReadonlyArray<{ key: string; value: string }>> {
  return hostExtStorage().kvList(`hostext:${ns}:`);
}

describe('ADR 1169/1170 CAT-10 — host config stores re-attribute the actor', () => {
  it('webhooks: the registrant is erased, the webhook keeps delivering', async () => {
    const T = uniq('t-hook'); const T2 = uniq('t-hook-other');
    const hook = async (tenantId: string, createdBy?: string): Promise<string> => {
      const subscriptionId = uniq('wh');
      await hostExtStorage().insertWebhook({ subscriptionId, tenantId, url: 'https://hooks.example.com/in?k=v', events: ['run.completed'], secret: 'whsec-cat10', createdAt: new Date().toISOString(), ...(createdBy ? { createdBy } : {}) });
      return subscriptionId;
    };
    const mine = await hook(T, SUBJECT); const rawKey = await hook(T, RAW); const bobs = await hook(T, BOB); const old = await hook(T); const elsewhere = await hook(T2, SUBJECT);

    const section = (await exported(T, SUBJECT)).webhooks;
    expect(section).toHaveLength(2);
    expect(JSON.stringify(section)).not.toMatch(/whsec-cat10|hooks\.example\.com/);

    await erase(T, SUBJECT);

    const by = async (id: string): Promise<string | undefined> => (await hostExtStorage().getWebhook(id))?.createdBy;
    expect(await Promise.all([mine, rawKey, bobs, old, elsewhere].map(by))).toEqual([ERASED, ERASED, BOB, undefined, SUBJECT]);
    // The delivery fan-out still selects it.
    expect((await hostExtStorage().listWebhooks({ tenantId: T, eventType: 'run.completed' })).map((w) => w.subscriptionId)).toContain(mine);
  }, 60_000);

  it('agent tool allowlist, governance, custom domains, host-event bindings, headless AI default, A2A tasks', async () => {
    const T = uniq('t-cat10'); const T2 = uniq('t-cat10-other');
    await upsertAgentToolAllowlistOverride(T, 'agent-a', { toolAllowlist: [], note: `asked for by ${EMAIL}`, updatedBy: RAW });
    await upsertAgentToolAllowlistOverride(T, 'agent-b', { toolAllowlist: [], note: 'bob kept this', updatedBy: BOB });
    await upsertAgentToolAllowlistOverride(T2, 'agent-a', { toolAllowlist: [], updatedBy: SUBJECT });
    await setGovernancePolicy(T, { requireMfa: true }, SUBJECT);
    await setGovernancePolicy(T2, { requireMfa: true }, SUBJECT);
    const host = `${uniq('alice')}.example.org`;
    await addDomain({ tenantId: T, orgId: 'o1', createdBy: SUBJECT, hostname: host });
    await addDomain({ tenantId: T, orgId: 'o1', createdBy: BOB, hostname: `${uniq('bob')}.example.org` });
    await createHostEventBinding({ tenantId: T, eventType: 'crm.contact.created', workflowId: 'wf-1', createdBy: SUBJECT });
    await createHostEventBinding({ tenantId: T2, eventType: 'crm.contact.created', workflowId: 'wf-1', createdBy: SUBJECT });
    // The headless default validates a stored BYOK ref on write; the row is seeded as stored.
    await hostExtStorage().kvSet(`hostext:host:headlessAiDefault:${T}`, JSON.stringify({ tenantId: T, provider: 'google', model: 'm', credentialRef: 'ref-1', updatedBy: SUBJECT, updatedAt: new Date().toISOString() }));
    const taskId = uniq('run');
    await upsertA2aTask({ taskId, runId: taskId, state: 'working', tenantId: T, principalId: RAW });
    const otherTask = uniq('run');
    await upsertA2aTask({ taskId: otherTask, runId: otherTask, state: 'working', tenantId: T, principalId: 'peer:remote-host' });

    const before = await exported(T, SUBJECT);
    for (const s of ['agentToolAllowlistOverrides', 'governancePolicy', 'customDomains', 'hostEventBindings', 'headlessAiDefault', 'a2aTasks']) {
      expect(before[s], `export section ${s}`).toHaveLength(1);
    }
    expect(JSON.stringify(before)).not.toContain('bob kept this');

    await erase(T, SUBJECT);

    const a = await getAgentToolAllowlistOverride(T, 'agent-a');
    expect(a).toMatchObject({ updatedBy: ERASED, note: ERASED, toolAllowlist: [] });
    expect(await getAgentToolAllowlistOverride(T, 'agent-b')).toMatchObject({ updatedBy: BOB, note: 'bob kept this' });
    expect(await getAgentToolAllowlistOverride(T2, 'agent-a')).toMatchObject({ updatedBy: SUBJECT });
    expect(await getGovernancePolicy(T)).toMatchObject({ updatedByUserId: ERASED, requireMfa: true });
    expect(await getGovernancePolicy(T2)).toMatchObject({ updatedByUserId: SUBJECT });
    const domains = await listDomains(T, 'o1');
    expect(domains.find((d) => d.hostname === host)?.createdBy).toBe(ERASED);
    expect(domains.filter((d) => d.createdBy === BOB)).toHaveLength(1);
    expect((await listHostEventBindings(T)).map((b) => b.createdBy)).toEqual([ERASED]);
    expect((await listHostEventBindings(T2)).map((b) => b.createdBy)).toEqual([SUBJECT]);
    expect(await getHeadlessAiDefault(T)).toMatchObject({ updatedBy: ERASED, credentialRef: 'ref-1' });
    expect((await getA2aTask(taskId))?.principalId).toBe(ERASED);
    expect((await getA2aTask(otherTask))?.principalId).toBe('peer:remote-host');
    expect(await exported(T, SUBJECT)).not.toHaveProperty('customDomains');
  }, 60_000);

  const savedSuperadmins = process.env.OPENWOP_SUPERADMIN_TENANTS;
  afterEach(() => {
    if (savedSuperadmins === undefined) delete process.env.OPENWOP_SUPERADMIN_TENANTS;
    else process.env.OPENWOP_SUPERADMIN_TENANTS = savedSuperadmins;
  });

  it('host-global: pack revocations and tombstones keep working, site config and the active-workspace pref', async () => {
    const T = uniq('t-cat10g');
    // Host-global rows are the host operator's: only a listed superadmin tenant erases them.
    process.env.OPENWOP_SUPERADMIN_TENANTS = T;
    const packA = uniq('pack-a'); const packB = uniq('pack-b'); const packC = uniq('pack-c');
    await revokePack({ packName: packA, version: '1.0.0', by: SUBJECT, reason: 'publisher compromised' });
    await revokePack({ packName: packB, version: '1.0.0', by: BOB, reason: 'bob revoked' });
    await tombstonePack(packC, RAW);
    await setSiteConfig({ enabled: false }, SUBJECT);
    await setActiveWorkspace(SUBJECT, T, 'switch');
    await setActiveWorkspace(BOB, T, 'switch');

    const before = await exported(T, SUBJECT);
    expect(before.packRevocations).toEqual([expect.objectContaining({ packName: packA, revokedBy: SUBJECT })]);
    expect(before.packTombstones).toEqual([expect.objectContaining({ packName: packC, tombstonedBy: RAW })]);
    expect(before.siteConfig).toHaveLength(1);
    expect(before.activeWorkspacePrefs).toEqual([expect.objectContaining({ workspaceId: T })]);

    await erase(T, SUBJECT);

    const revs = await listPackRevocations();
    expect(revs.find((r) => r.packName === packA)).toMatchObject({ revokedBy: ERASED, reason: 'publisher compromised' });
    expect(revs.find((r) => r.packName === packB)).toMatchObject({ revokedBy: BOB });
    expect(isPackRevoked(packA, '1.0.0'), 'erasure never lifts a revocation').toBe(true);
    expect(isTombstoned(packC), 'erasure never restores a tombstoned pack').toBe(true);
    const tomb = (await raw('pack-tombstone')).map((r) => r.value).find((v) => v.includes(packC));
    expect(tomb).toContain(`"tombstonedBy":"${ERASED}"`);
    expect(await getSiteConfig()).toMatchObject({ enabled: false, updatedBy: ERASED });
    const member = async (): Promise<boolean> => true;
    expect(await resolveActiveWorkspace(SUBJECT, 'personal', member)).toBe('personal');
    expect(await resolveActiveWorkspace(BOB, 'personal', member)).toBe(T);
  }, 60_000);

  it('a cross-tenant erase touches no host-global row and no other tenant\'s member\'s pref', async () => {
    const OPERATOR = uniq('t-operator'); const A = uniq('t-cat10-a');
    process.env.OPENWOP_SUPERADMIN_TENANTS = OPERATOR;
    const admin = uniq('user:root');
    const pack = uniq('pack-x'); const packT = uniq('pack-t');
    await revokePack({ packName: pack, version: '1.0.0', by: admin, reason: 'compromised' });
    await tombstonePack(packT, admin);
    await setSiteConfig({ enabled: true }, admin);
    const carol = uniq('user:carol');
    await setActiveWorkspace(carol, OPERATOR, 'switch');

    // Tenant A's admin names the operator and a member of another workspace.
    const fromA = await exported(A, admin);
    for (const s of ['packRevocations', 'packTombstones', 'siteConfig']) expect(fromA[s], `A sees no ${s}`).toBeUndefined();
    expect((await exported(A, carol)).activeWorkspacePrefs).toBeUndefined();
    await erase(A, admin);
    await erase(A, carol);

    expect((await listPackRevocations()).find((r) => r.packName === pack)?.revokedBy).toBe(admin);
    const tomb = (await raw('pack-tombstone')).map((r) => r.value).find((v) => v.includes(packT));
    expect(tomb).toContain(`"tombstonedBy":"${admin}"`);
    expect((await getSiteConfig())?.updatedBy).toBe(admin);
    expect(await resolveActiveWorkspace(carol, 'personal', async () => true)).toBe(OPERATOR);

    // The operator's own door reaches them.
    await erase(OPERATOR, admin);
    expect((await listPackRevocations()).find((r) => r.packName === pack)?.revokedBy).toBe(ERASED);
    expect((await getSiteConfig())?.updatedBy).toBe(ERASED);
  }, 60_000);
});

describe('ADR 1169/1170 CAT-10 — erasers compare-and-swap; a concurrent write survives', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  /** Run `concurrent` once, just before the eraser's first compare-and-swap lands. */
  function interleaveOnce(concurrent: () => Promise<void>): void {
    const original = DurableCollection.prototype.compareAndSwap;
    let fired = false;
    vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(async function (this: DurableCollection<object>, expected, next) {
      if (!fired) { fired = true; await concurrent(); }
      return original.call(this, expected, next);
    });
  }

  it('governance: an MFA change made between the read and the write is kept, and the actor is still erased', async () => {
    const T = uniq('t-cas-gov');
    await setGovernancePolicy(T, { requireMfa: true }, SUBJECT);
    interleaveOnce(async () => { await setGovernancePolicy(T, { requireMfa: false }, SUBJECT); });
    expect(await eraseGovernancePolicySubject(T, subjectKeyForms(SUBJECT).forms)).toBe(1);
    expect(await getGovernancePolicy(T)).toMatchObject({ requireMfa: false, updatedByUserId: ERASED });
  }, 60_000);

  it('pack tombstone: a restore made between the read and the write is not undone', async () => {
    const pack = uniq('pack-cas');
    await tombstonePack(pack, SUBJECT);
    interleaveOnce(async () => { await restorePack(pack); });
    await erasePackTombstoneSubject(subjectKeyForms(SUBJECT).forms);
    expect(isTombstoned(pack), 'the restore wins').toBe(false);
    expect((await raw('pack-tombstone')).some((r) => r.value.includes(pack)), 'no tombstone re-written').toBe(false);
  }, 60_000);

  it('an eraser that keeps losing the race throws instead of reporting clean', async () => {
    const T = uniq('t-cas-lose');
    await setGovernancePolicy(T, { requireMfa: true }, SUBJECT);
    vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockResolvedValue(false);
    await expect(eraseGovernancePolicySubject(T, subjectKeyForms(SUBJECT).forms)).rejects.toThrow(/still name the subject/);
  }, 60_000);
});

describe('ADR 1169/1170 — free-text mention matching (ADR 0582 §13)', () => {
  it('never matches a bare key; matches email and tagged forms on token boundaries', () => {
    const dana = subjectMentionForms('dana');
    expect(dana).not.toContain('dana');
    expect(mentionsSubject('Spoke with Dana Scully about the renewal', dana)).toBe(false);
    expect(mentionsSubject('ping user:dana when done', dana)).toBe(true);
    expect(mentionsSubject('ping user:dana-smith when done', dana)).toBe(false);

    const alice = subjectMentionForms(SUBJECT);
    expect(mentionsSubject('alice asked for this', alice), 'bare `alice` is not a mention').toBe(false);
    expect(mentionsSubject({ owner: 'user:alice' }, alice)).toBe(true);

    const bob = subjectMentionForms('bob@x.com');
    expect(mentionsSubject('write to Bob@X.com.', bob)).toBe(true);
    expect(mentionsSubject('write to jimbob@x.com', bob)).toBe(false);
    expect(mentionsSubject('write to jim.bob@x.com', bob)).toBe(false);
    expect(mentionsSubject('write to bob@x.com.au', bob)).toBe(false);
    expect(mentionsSubject('<bob@x.com>, carol@x.com', bob)).toBe(true);
    // Inside an object the same text is found, at the start of a line and as a key too.
    expect(mentionsSubject({ brief: ['Contact:\nbob@x.com'] }, bob)).toBe(true);
    expect(mentionsSubject({ brief: 'Contact:\n\tjimbob@x.com' }, bob)).toBe(false);
    expect(mentionsSubject({ byPerson: { 'bob@x.com': 3 } }, bob)).toBe(true);
    expect(redactMentioningStrings({ to: 'Hi\nBob@x.com', 'bob@x.com': 1, 'user:bob@x.com': [2, 'carol@x.com'] }, bob))
      .toEqual({ to: ERASED, [ERASED]: 1, [`${ERASED} 2`]: [2, 'carol@x.com'] });
    expect(freeTextMentionForms(new Set(['dana', 'user:dana', 'a@b']))).toEqual(['user:dana']);
  });
});

describe('ADR 1169/1170 CAT-9 — feature stores', () => {
  it('service-desk intake config and experiment creators', async () => {
    const T = uniq('t-cat9'); const T2 = uniq('t-cat9-other');
    await setIntakeConfig(T, 'org-1', SUBJECT);
    await setIntakeConfig(T2, 'org-1', SUBJECT);
    const exp = (id: string, tenantId: string, createdBy: string): Experiment => ({
      experimentId: id, tenantId, orgId: 'org-1', name: `exp ${id}`, hypothesis: 'h', surface: { kind: 'cms.page', ref: 'p1' },
      unit: 'visitor', design: { type: 'ab' }, arms: [], mode: 'decide', status: 'draft', salt: 's', epochs: [],
      createdBy, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    });
    await putExperimentRow(exp('e-alice', T, RAW));
    await putExperimentRow(exp('e-bob', T, BOB));
    await putExperimentRow(exp('e-alice-t2', T2, SUBJECT));

    const before = await exported(T, SUBJECT);
    expect(before.serviceDeskIntakeConfig).toEqual([expect.objectContaining({ defaultOrgId: 'org-1', updatedBy: SUBJECT })]);
    expect(before.experimentsCreated).toEqual([expect.objectContaining({ experimentId: 'e-alice' })]);

    await erase(T, SUBJECT);

    expect((await getIntakeConfig(T))?.updatedBy).not.toBe(SUBJECT);
    expect((await getIntakeConfig(T))?.defaultOrgId).toBe('org-1');
    expect((await getIntakeConfig(T2))?.updatedBy).toBe(SUBJECT);
    expect((await getExperimentRow(T, 'org-1', 'e-alice'))?.createdBy).not.toBe(RAW);
    expect((await getExperimentRow(T, 'org-1', 'e-bob'))?.createdBy).toBe(BOB);
    expect((await getExperimentRow(T2, 'org-1', 'e-alice-t2'))?.createdBy).toBe(SUBJECT);
  }, 60_000);

  it('strategy free text (row + revision copies) and check-in notes', async () => {
    const T = uniq('t-strat');
    const mine = await createStrategy(T, 'o-1', BOB, {
      title: 'Plan', summary: `Owned day to day by ${EMAIL}`, rationale: 'Because the market moved', accountableExecutive: EMAIL,
      objectives: [{ title: 'Grow', weight: 1, keyResults: [{ title: 'ARR', weight: 1, measure: { kind: 'currency', baseline: 0, target: 100, direction: 'increase', unit: 'USD' } }] }],
    });
    const other = await createStrategy(T, 'o-1', BOB, { title: 'Other', summary: 'names nobody', accountableExecutive: 'Bob Builder' });
    await appendStrategyRevision(mine, BOB);
    const krId = mine.objectives[0]!.keyResults[0]!.id;
    await appendCheckIn({ strategy: mine, krId, value: 10, note: 'my own progress note', origin: 'human', actor: SUBJECT });
    await appendCheckIn({ strategy: mine, krId, value: 20, note: `synced with ${EMAIL}`, origin: 'human', actor: BOB });
    await appendCheckIn({ strategy: mine, krId, value: 30, note: 'bob only', origin: 'human', actor: BOB });

    const before = await exported(T, EMAIL);
    expect(before.strategies).toEqual([expect.objectContaining({ strategyId: mine.id, summary: `Owned day to day by ${EMAIL}`, accountableExecutive: EMAIL })]);
    const beforeUser = await exported(T, SUBJECT);
    // Her own check-in only: Bob's note names her EMAIL, and a bare `alice` is
    // never searched for in free text (ADR 0582 §13).
    expect((beforeUser.strategyCheckIns ?? []).length).toBe(1);
    expect(JSON.stringify(beforeUser.strategyCheckIns)).not.toContain('bob only');
    expect(JSON.stringify(before.strategyCheckIns), 'the email key reaches Bob\'s note that names it').toContain(`synced with ${EMAIL}`);

    await erase(T, EMAIL);
    await erase(T, SUBJECT);

    const s = await getStrategy(T, mine.id);
    expect(s).toMatchObject({ summary: ERASED, accountableExecutive: ERASED, rationale: 'Because the market moved' });
    expect(await getStrategy(T, other.id)).toMatchObject({ summary: 'names nobody', accountableExecutive: 'Bob Builder' });
    const revs = await listStrategyRevisions(T, mine.id);
    expect(revs.length).toBeGreaterThan(0);
    expect(JSON.stringify(revs)).not.toContain(EMAIL);
    const notes = (await listCheckIns(T, mine.id)).map((c) => c.note).sort();
    expect(notes).toEqual([ERASED, ERASED, 'bob only'].sort());
  }, 60_000);

  it('brand audit diff values that mention the subject', async () => {
    const T = uniq('t-brand');
    const brand = await createBrand(T, 'o-1', BOB, { name: 'Acme' });
    const phrases = (approvedTaglines: string[]) => ({ approvedTaglines, valuePropositions: [], productDescriptors: [], bannedPhrases: [] });
    await recordBrandAudit(T, brand.id, BOB, { keyPhrases: phrases([]) }, { keyPhrases: phrases([`write to ${EMAIL}`]) });
    await recordBrandAudit(T, brand.id, BOB, { name: 'Acme' }, { name: 'Acme Two' });

    const before = await exported(T, EMAIL);
    expect(JSON.stringify(before.brandAuditEntries)).toContain(`write to ${EMAIL}`);

    await erase(T, EMAIL);

    const audit = await listBrandAudit(T, brand.id);
    const s = JSON.stringify(audit);
    expect(s).not.toContain(EMAIL);
    expect(s).toContain('Acme Two');
    // Find the entry by field, never by position: entry order is not part of the contract.
    // (createBrand may write its own keyPhrases entry, so match the erased one.)
    const keyPhrases = audit.flatMap((r) => r.changes).filter((c) => c.field === 'keyPhrases');
    expect(keyPhrases).toContainEqual(expect.objectContaining({ field: 'keyPhrases', to: ERASED }));
  }, 60_000);

  it('app-builder sync binding: both key spellings, and a binding to the subject\'s own GitHub account (github:<login> only)', async () => {
    const T = uniq('t-sync');
    await createSyncBinding(T, 'c-own', { owner: RAW, repo: 'site', branch: 'main', target: 'html-css', boundBy: BOB });
    await createSyncBinding(T, 'c-org', { owner: 'acme-org', repo: 'site', branch: 'main', target: 'html-css', boundBy: RAW });
    await createSyncBinding(T, 'c-bob', { owner: 'acme-org', repo: 'web', branch: 'main', target: 'html-css', boundBy: BOB });

    const before = await exported(T, SUBJECT);
    // A bare key equal to a GitHub login is not that account: only `github:<login>` is.
    expect((before.appBuilderRepoBindings ?? []).map((b) => (b as { canvasId: string }).canvasId).sort()).toEqual(['c-org']);

    await erase(T, SUBJECT);

    expect(await getSyncBinding(T, 'c-own'), 'a bare key never deletes a binding by owner').not.toBeNull();
    expect((await exported(T, 'github:Alice')).appBuilderRepoBindings).toEqual([expect.objectContaining({ canvasId: 'c-own' })]);
    await erase(T, 'github:Alice');
    expect(await getSyncBinding(T, 'c-own'), 'a binding to the subject\'s own account is deleted').toBeNull();
    expect((await getSyncBinding(T, 'c-org'))?.boundBy).not.toBe(RAW);
    expect((await getSyncBinding(T, 'c-org'))?.owner).toBe('acme-org');
    expect((await getSyncBinding(T, 'c-bob'))?.boundBy).toBe(BOB);
  }, 60_000);

  it('canvas idempotency cache serves no stale owner after erasure', async () => {
    const T = uniq('t-cidem');
    const args = { canvasTypeId: 'drawing', name: 'Alice canvas', ownerSubject: { kind: 'user' as const, id: SUBJECT }, idempotencyKey: uniq('k') };
    const first = await createCanvasForTenant(T, args);
    const bob = await createCanvasForTenant(T, { ...args, ownerSubject: { kind: 'user', id: BOB }, idempotencyKey: uniq('k') });

    await erase(T, SUBJECT);

    const retried = await createCanvasForTenant(T, args);
    expect(retried.canvasId).toBe(first.canvasId);
    expect(retried.ownerSubject).toEqual({ kind: 'user', id: ERASED });
    const cached = (await raw('canvas:idem')).map((r) => r.value).filter((v) => v.includes(T));
    expect(cached.join('\n')).not.toContain(SUBJECT);
    expect(cached.join('\n')).toContain(bob.canvasId);
    expect(cached.join('\n')).toContain(BOB);
  }, 60_000);

  it('environments: the promotion ledger KEEPS the actor (stated retention) and the export returns it', async () => {
    const T = uniq('t-env');
    await createEnvironment({ tenantId: T, name: 'staging', order: 1 });
    const snap = await snapshotLiveConfig({ tenantId: T, sourceEnv: 'staging', createdBy: RAW });
    await movePointer({ tenantId: T, fromEnvName: null, toEnvName: 'staging', snapshotHash: snap.hash, actor: SUBJECT });

    const before = await exported(T, SUBJECT);
    expect(before.configPromotionsMade).toEqual([expect.objectContaining({ toEnv: 'staging', actor: SUBJECT })]);
    expect(before.configSnapshotsCreated, 'the raw spelling matches too').toHaveLength(1);

    await erase(T, SUBJECT);

    const after = await exported(T, SUBJECT);
    expect(after.configPromotionsMade, 'kept by design').toHaveLength(1);
    expect(after.configSnapshotsCreated).toBeUndefined();
  }, 60_000);
});

describe('ADR 1169/1170 CAT-10 — incomplete host erasers', () => {
  it('compensation: startedBy re-attributed; a settled obligation\'s inverse input scrubbed, an open one kept', async () => {
    const T = uniq('t-comp'); const R = uniq('run');
    const base = { tenantId: T, runId: R, effectKind: 'payment' as const, shape: 'forward-effect' as const, resultDigest: 'd1', contractDigest: 'd2' };
    const settled = await recordObligation({ ...base, forwardLogicalInvocationId: 'inv-1', compensationOrdinal: 1, compensationInput: { refundTo: EMAIL, amount: 5 } });
    const open = await recordObligation({ ...base, forwardLogicalInvocationId: 'inv-2', compensationOrdinal: 2, compensationInput: { refundTo: EMAIL, amount: 7 } });
    const bobs = await recordObligation({ ...base, forwardLogicalInvocationId: 'inv-3', compensationOrdinal: 3, compensationInput: { refundTo: 'bob@example.com' } });
    await resolveObligation({ tenantId: T, inverseActionId: settled.inverseActionId, to: 'started', reason: 'go', startedBy: SUBJECT });
    await resolveObligation({ tenantId: T, inverseActionId: settled.inverseActionId, to: 'completed' });
    await resolveObligation({ tenantId: T, inverseActionId: open.inverseActionId, to: 'started', reason: 'go', startedBy: RAW });

    const before = await exported(T, SUBJECT);
    expect((before.compensationObligationsAttributed ?? []).length).toBe(2);

    await erase(T, SUBJECT);
    await erase(T, EMAIL);

    const rows = await obligationsForRun(T, R);
    const byId = (id: string) => rows.find((r) => r.inverseActionId === id)!;
    expect(byId(settled.inverseActionId).startedBy).toBe('user:[erased]');
    expect(byId(settled.inverseActionId).compensationInput).toEqual({ refundTo: ERASED, amount: 5 });
    expect(byId(open.inverseActionId).startedBy).toBe('user:[erased]');
    expect(byId(open.inverseActionId).compensationInput, 'the owed inverse still needs it').toEqual({ refundTo: EMAIL, amount: 7 });
    expect(byId(bobs.inverseActionId).compensationInput).toEqual({ refundTo: 'bob@example.com' });
  }, 60_000);

  it('review decisions: the erased voter\'s id leaves keyRef and the storage key; the tally is unchanged', async () => {
    const T = uniq('t-rev'); const gate = `appr:${uniq('g')}`;
    const vote = (reviewerRef: string, extra: Partial<ReviewDecision> = {}): ReviewDecision => ({ gateId: gate, reviewerRef, tenantId: T, outcome: 'approved', decidedAt: new Date().toISOString(), ...extra });
    await appendDecision(vote(SUBJECT));
    await appendDecision(vote(RAW, { gateId: `${gate}-2` }));
    await appendDecision(vote(BOB));

    await erase(T, SUBJECT);

    const stored = (await raw('review:decision')).filter((r) => r.key.includes(gate));
    expect(stored).toHaveLength(3);
    for (const r of stored) {
      expect(r.key.endsWith(`:${SUBJECT}`) || r.key.endsWith(`:${RAW}`), `storage key ${r.key}`).toBe(false);
      expect(r.value).not.toContain(`"${SUBJECT}"`);
      expect(r.value).not.toContain(`"${RAW}"`);
    }
    const tally = await tallyDecisions(gate);
    expect(tally.accepts).toHaveLength(2);
    expect(tally.accepts).toContain(BOB);
    expect((await tallyDecisions(`${gate}-2`)).accepts).toHaveLength(1);
  }, 60_000);
});
