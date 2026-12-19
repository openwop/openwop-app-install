/**
 * ADR 1170 P2 — ten more subject exporters (creative briefs, creative video,
 * brand, podcasts, social publishing, marketplace, sales commissions, dealers,
 * territories, job-search applications), each a read-only mirror of its eraser.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then exports A in the first
 * tenant. Red when: A's rows are missing, B's rows or B's id appear, the other
 * tenant's row appears, or a field the exporter must leave out is present.
 *
 *  1. creative briefs: A's brief attribution without the scene, A's version
 *     capture, A's grounding setting; B's brief absent.
 *  2. creative video: A's job with its snippet, B's job A submitted with B
 *     masked and B's snippet absent, A's consent record; no provider ids.
 *  3. brand: A's brand, B's brand listing A as editor with B masked; no
 *     description.
 *  4. podcasts: A's show by user key; the owner-contact rows by email key.
 *  5. social publishing: A's draft text, no account ref or connection id.
 *  6. marketplace: A's review and pack disable; B's review absent.
 *  7. sales commissions: A's statement and assigned plan, B's statement A
 *     approved without its id or lines, the plan A wrote for B with B masked.
 *  8. dealers: the registration A decided, without the partner's deal title.
 *  9. territories: A's membership (manager masked), model, own quota split and
 *     the rule naming A, without B's split or the filter.
 * 10. applications: A's application; B's absent.
 * 11. registry: all ten are registered and mirror their erasers.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSubject, registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportPart } from '../src/host/subjectExport.js';
import { createOrg } from '../src/host/accessControlService.js';
import { createBrief, updateBrief } from '../src/features/creative-briefs/creativeBriefsService.js';
import { setGroundingSettings } from '../src/features/creative-briefs/groundingSettings.js';
import { claimJob, putJob, requestHashFor } from '../src/features/creative-video/entities/videoJob.js';
import { recordLikenessConsent } from '../src/features/creative-video/likenessConsent.js';
import { createBrand } from '../src/features/brand/brandService.js';
import { createShow } from '../src/features/podcasts/podcastsService.js';
import { createDraft } from '../src/features/social-publishing/postService.js';
import { upsertReview } from '../src/features/marketplace/reviewService.js';
import { disablePack } from '../src/host/packEnablementStore.js';
import { createPlan } from '../src/features/sales-commissions/entities/plan.js';
import { persistStatement, type CommissionStatement } from '../src/features/sales-commissions/entities/statement.js';
import { createCompany } from '../src/features/crm/entities/companies.js';
import { createDealer } from '../src/features/dealers/entities/dealer.js';
import { createRegistration, decideRegistration } from '../src/features/dealers/entities/registration.js';
import { createModel, createTerritory } from '../src/features/territories/entities/territories.js';
import { setQuota } from '../src/features/territories/entities/quota.js';
import { createRule } from '../src/features/territories/entities/assignment.js';
import { createApplication } from '../src/features/job-search/domain/applications.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
async function part(tenantId: string, key: string, exporter: string): Promise<SubjectExportPart> {
  const r = await exportSubject(tenantId, key);
  const p = r.parts.find((x) => x.exporter === exporter);
  expect(p, `${exporter} registered`).toBeDefined();
  expect(p!.ok, p!.error).toBe(true);
  return p!;
}
type Row = Record<string, unknown>;
const rows = (p: SubjectExportPart, section: string): Row[] => (p.sections[section] ?? []) as Row[];
const org = async (tenantId: string): Promise<string> => (await createOrg({ tenantId, createdBy: 'u-seed', name: 'Acme', ownerSubject: 'u-seed' })).orgId;

describe('ADR 1170 P2 — exporters batch 6', () => {
  it('1. creative briefs: A\'s attribution without content; B\'s brief absent', async () => {
    const T = uniq('t-cbx'); const T2 = uniq('t-cbx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const mine = await createBrief(T, 'o-1', A, { title: 'Alice brief', sceneDescription: 'alice scene words' });
    const theirs = await createBrief(T, 'o-1', B, { title: 'Bob brief', sceneDescription: 'bob scene words' });
    await updateBrief(T, 'o-1', theirs.briefId, A, { title: 'Bob brief v2' });
    await createBrief(T, 'o-1', B, { title: 'Bob only brief', sceneDescription: 'bob only scene' });
    await setGroundingSettings(T, 'o-1', A, { editModeEnabled: true });
    await createBrief(T2, 'o-2', A, { title: 'Alice other tenant', sceneDescription: 'elsewhere' });
    const p = await part(T, A, 'exportCreativeBriefsSubject');
    const briefs = rows(p, 'creativeBriefsAttributed');
    expect(briefs.map((b) => b.title).sort()).toEqual(['Alice brief', 'Bob brief v2']);
    expect(briefs.find((b) => b.briefId === theirs.briefId)).toMatchObject({ createdBy: 'other-participant', updatedBy: A });
    expect(rows(p, 'creativeBriefVersionsCaptured').map((v) => v.briefId)).toEqual(expect.arrayContaining([mine.briefId, theirs.briefId]));
    expect(rows(p, 'creativeGroundingSettings')).toEqual([expect.objectContaining({ orgId: 'o-1', editModeEnabled: true, updatedBy: A })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('scene words');
    expect(s).not.toContain('snapshot');
    expect(s).not.toContain('Bob only brief');
    expect(s).not.toContain('other tenant');
  });

  it('2. creative video: A\'s jobs and consent; B masked, B\'s snippet and provider ids absent', async () => {
    const T = uniq('t-cvx'); const T2 = uniq('t-cvx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const hash = (script: string): string => requestHashFor({ provider: 'heygen', orgId: 'o-1', script, avatarId: 'av' });
    const own = await claimJob({ tenantId: T, orgId: 'o-1', requestHash: hash('alice'), kind: 'avatar', provider: 'heygen', createdBy: A });
    const consent = await recordLikenessConsent({ tenantId: T, orgId: 'o-1', userId: A, avatarId: 'av' });
    await putJob({ ...own.job, status: 'processing', providerJobId: 'prov-job-secret', connectionId: 'conn-secret', promptSnippet: 'alice script words', promptHash: 'phash-x', submitterUserId: A, likenessConsent: consent });
    const forB = await claimJob({ tenantId: T, orgId: 'o-1', requestHash: hash('bob'), kind: 'avatar', provider: 'heygen', createdBy: B });
    await putJob({ ...forB.job, promptSnippet: 'bob script words', submitterUserId: A });
    await claimJob({ tenantId: T, orgId: 'o-1', requestHash: hash('bob-only'), kind: 'avatar', provider: 'heygen', createdBy: B });
    await claimJob({ tenantId: T2, orgId: 'o-2', requestHash: hash('elsewhere'), kind: 'avatar', provider: 'heygen', createdBy: A });
    const p = await part(T, A, 'exportCreativeVideoSubject');
    const jobs = rows(p, 'creativeVideoJobs');
    expect(jobs).toHaveLength(2);
    expect(jobs.find((j) => j.jobId === own.job.jobId)).toMatchObject({ createdBy: A, submitterUserId: A, promptSnippet: 'alice script words', likenessConsent: expect.objectContaining({ attestedBy: A, avatarId: 'av' }) });
    expect(jobs.find((j) => j.jobId === forB.job.jobId)).toMatchObject({ createdBy: 'other-participant', submitterUserId: A });
    expect(rows(p, 'creativeVideoLikenessConsents')).toEqual([expect.objectContaining({ userId: A, avatarId: 'av' })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob script words');
    expect(s).not.toContain('prov-job-secret');
    expect(s).not.toContain('conn-secret');
    expect(s).not.toContain('phash-x');
    expect(s).not.toContain('o-2');
  });

  it('3. brand: A\'s brands and editor listing; B masked, no description', async () => {
    const T = uniq('t-brx'); const T2 = uniq('t-brx2');
    const A = uniq('user:alice'); const B = uniq('user:bob'); const C = uniq('user:carol');
    await createBrand(T, 'o-1', A, { name: 'Alice brand', description: 'alice brand description' });
    await createBrand(T, 'o-1', B, { name: 'Bob brand', governance: { lockLevel: 'partial', allowedEditors: [A, C], requireApproval: false } });
    await createBrand(T, 'o-1', B, { name: 'Bob only brand' });
    await createBrand(T2, 'o-2', A, { name: 'Alice other tenant' });
    const p = await part(T, A, 'exportBrandSubject');
    const brands = rows(p, 'brandsAttributed');
    expect(brands.map((b) => b.name).sort()).toEqual(['Alice brand', 'Bob brand']);
    expect(brands.find((b) => b.name === 'Bob brand')).toMatchObject({ createdBy: 'other-participant', listedEditor: true, otherEditorCount: 1, lockLevel: 'partial' });
    for (const a of rows(p, 'brandAuditEntries')) expect(Object.keys(a).sort()).toEqual(['actor', 'auditId', 'brandId', 'changedAt', 'fields']);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain(C);
    expect(s).not.toContain('alice brand description');
    expect(s).not.toContain('Bob only brand');
    expect(s).not.toContain('other tenant');
  });

  it('4. podcasts: A\'s show by user key; owner-contact rows by email key', async () => {
    const T = uniq('t-pdx'); const T2 = uniq('t-pdx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const EMAIL = `${uniq('alice')}@example.test`;
    await createShow(T, 'o-1', A, { title: 'Alice show', author: 'Alice', ownerEmail: 'producer@example.test', ownerName: 'Producer', appleUrl: 'https://podcasts.example.test/alice' });
    await createShow(T, 'o-1', B, { title: 'Bob show', author: 'Bob', ownerEmail: EMAIL.toUpperCase(), ownerName: 'Alice Owner' });
    await createShow(T, 'o-1', B, { title: 'Bob only show', author: 'Bob', ownerEmail: 'bob@example.test' });
    await createShow(T2, 'o-2', A, { title: 'Alice other tenant', author: 'Alice', ownerEmail: EMAIL });
    const p = await part(T, A, 'exportPodcastsSubject');
    expect(rows(p, 'podcastShowsCreated')).toEqual([expect.objectContaining({ title: 'Alice show', createdBy: A })]);
    expect(p.sections.podcastShowsOwnerContact).toBeUndefined();
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('producer@example.test');
    expect(s).not.toContain('podcasts.example.test');
    expect(s).not.toContain(B);
    const e = await part(T, EMAIL, 'exportPodcastsSubject');
    expect(rows(e, 'podcastShowsOwnerContact')).toEqual([expect.objectContaining({ title: 'Bob show', ownerName: 'Alice Owner' })]);
    expect(e.sections.podcastShowsCreated).toBeUndefined();
    const es = JSON.stringify(e.sections);
    expect(es).not.toContain('bob@example.test');
    expect(es).not.toContain('other tenant');
    expect(es).not.toContain(B);
  });

  it('5. social publishing: A\'s draft text, no account ref or connection id; B\'s absent', async () => {
    const T = uniq('t-spx'); const T2 = uniq('t-spx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await createDraft(T, 'o-1', { platform: 'linkedin', accountRef: 'urn-acct-secret', connectionId: 'conn-li-secret', text: 'alice post words' }, A);
    await createDraft(T, 'o-1', { platform: 'linkedin', accountRef: 'urn-bob', text: 'bob post words' }, B);
    await createDraft(T2, 'o-2', { platform: 'linkedin', accountRef: 'urn-x', text: 'other tenant words' }, A);
    const p = await part(T, A, 'exportSocialPublishingSubject');
    expect(rows(p, 'socialPostsCreated')).toEqual([expect.objectContaining({ platform: 'linkedin', text: 'alice post words', createdBy: A, status: 'draft' })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('urn-acct-secret');
    expect(s).not.toContain('conn-li-secret');
    expect(s).not.toContain('contentHash');
    expect(s).not.toContain('bob post words');
    expect(s).not.toContain(B);
    expect(s).not.toContain('other tenant');
  });

  it('6. marketplace: A\'s review and pack disable; B\'s review absent', async () => {
    const T = uniq('t-mpx'); const T2 = uniq('t-mpx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    await upsertReview({ tenantId: T, orgId: 'o-1', packName: 'pack.alpha', rating: 4, body: 'alice review words', authorId: A });
    await upsertReview({ tenantId: T, orgId: 'o-1', packName: 'pack.alpha', rating: 2, body: 'bob review words', authorId: B });
    await disablePack(T, 'pack.zeta', A);
    await disablePack(T, 'pack.omega', B);
    await upsertReview({ tenantId: T2, orgId: 'o-2', packName: 'pack.alpha', rating: 5, body: 'other tenant words', authorId: A });
    const p = await part(T, A, 'exportMarketplaceSubject');
    expect(rows(p, 'marketplaceReviews')).toEqual([expect.objectContaining({ packName: 'pack.alpha', rating: 4, body: 'alice review words', authorId: A })]);
    // Core-shrink S10 (ADR 1241): the pack deny store and its exporter are host code now.
    const d = await part(T, A, 'exportPackEnablementSubject');
    expect(rows(d, 'marketplacePackDisables')).toEqual([expect.objectContaining({ packName: 'pack.zeta', disabledBy: A })]);
    expect(rows(p, 'marketplacePackDisables')).toEqual([]);
    const s = JSON.stringify([p.sections, d.sections]);
    expect(s).not.toContain('bob review words');
    expect(s).not.toContain('pack.omega');
    expect(s).not.toContain(B);
    expect(s).not.toContain('other tenant');
  });

  it('7. sales commissions: A\'s statement and plan; B\'s statement A approved without its id or lines', async () => {
    const T = uniq('t-scx'); const T2 = uniq('t-scx2');
    const A = uniq('user:alice'); const B = uniq('user:bob'); const ADMIN = uniq('user:admin');
    const rules = [{ basis: 'deal-won', type: 'percentage', rate: 5 }];
    const planA = await createPlan(T, 'o-1', { name: 'Alice plan', currency: 'USD', assignment: { kind: 'rep', ref: A }, rules, effectiveFrom: '2026-01-01' }, ADMIN);
    const planB = await createPlan(T, 'o-1', { name: 'Bob plan', currency: 'USD', assignment: { kind: 'rep', ref: B }, rules, effectiveFrom: '2026-01-01' }, A);
    await createPlan(T2, 'o-2', { name: 'Alice other tenant', currency: 'USD', assignment: { kind: 'rep', ref: A }, rules, effectiveFrom: '2026-01-01' }, ADMIN);
    const now = new Date().toISOString();
    const st = (planId: string, subjectId: string, extra: Partial<CommissionStatement>): CommissionStatement => ({
      statementId: `${planId}:${subjectId}:2026-Q1`, tenantId: T, orgId: 'o-1', subjectId, period: '2026-Q1', planId, currency: 'USD',
      lines: [{ dealId: `deal-${subjectId}`, dealAmount: 1000, rate: 5, commission: 50 }], total: 50, status: 'approved', computedAt: now, updatedAt: now, ...extra,
    });
    await persistStatement(st(planA.planId, A, { approvedBy: ADMIN, approvedAt: now }));
    await persistStatement(st(planB.planId, B, { approvedBy: A, approvedAt: now }));
    const p = await part(T, A, 'exportSalesCommissionsSubject');
    expect(rows(p, 'commissionStatements')).toEqual([expect.objectContaining({ planId: planA.planId, subjectId: A, total: 50, approvedBy: 'other-participant' })]);
    expect(rows(p, 'commissionStatementActions')).toEqual([expect.objectContaining({ planId: planB.planId, period: '2026-Q1', approvedBy: A, subjectId: 'other-participant' })]);
    expect(rows(p, 'commissionStatementActions')[0]).not.toHaveProperty('lines');
    expect(rows(p, 'commissionPlansAssigned')).toEqual([expect.objectContaining({ name: 'Alice plan', createdBy: 'other-participant' })]);
    expect(rows(p, 'commissionPlansAuthored')).toEqual([expect.objectContaining({ name: 'Bob plan', createdBy: A, assignment: { kind: 'rep', ref: 'other-participant' } })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain(ADMIN);
    expect(s).not.toContain('other tenant');
  });

  it('8. dealers: the registration A decided, without the partner\'s deal title', async () => {
    const T = uniq('t-dlx'); const T2 = uniq('t-dlx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const O = await org(T); const O2 = await org(T2);
    const dealer = async (t: string, o: string): Promise<string> => {
      const company = await createCompany({ tenantId: t, orgId: o, name: 'Northwind', createdBy: 'u-seed' });
      return (await createDealer(t, o, { companyId: company.companyId, name: 'Northwind Dealer' }, 'u-seed')).dealerId;
    };
    const D = await dealer(T, O); const D2 = await dealer(T2, O2);
    const r1 = await createRegistration(T, O, D, { dealTitle: 'Partner secret deal', companyName: 'Globex' });
    const r2 = await createRegistration(T, O, D, { dealTitle: 'Bob decided deal', companyName: 'Initech' });
    await decideRegistration(T, O, r1.regId, 'approved', A);
    await decideRegistration(T, O, r2.regId, 'rejected', B);
    const r3 = await createRegistration(T2, O2, D2, { dealTitle: 'other tenant deal', companyName: 'Umbrella' });
    await decideRegistration(T2, O2, r3.regId, 'approved', A);
    const p = await part(T, A, 'exportSubjectDealers');
    expect(rows(p, 'dealerRegistrationDecisions')).toEqual([expect.objectContaining({ regId: r1.regId, dealerId: D, status: 'approved', decidedBy: A })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('Partner secret deal');
    expect(s).not.toContain('Globex');
    expect(s).not.toContain(r2.regId);
    expect(s).not.toContain(r3.regId);
    expect(s).not.toContain(B);
  });

  it('9. territories: A\'s membership, model, own split and rule; B\'s split and the filter absent', async () => {
    const T = uniq('t-trx'); const T2 = uniq('t-trx2');
    const A = uniq('user:alice'); const B = uniq('user:bob'); const C = uniq('user:carol');
    const O = await org(T); const O2 = await org(T2);
    const m = await createModel(T, O, { name: 'Alice FY27' }, A);
    const west = await createTerritory(T, O, m.modelId, { name: 'West', managerSubjectId: B, memberSubjectIds: [A, C] }, A);
    await createTerritory(T, O, m.modelId, { name: 'East', memberSubjectIds: [B] }, A);
    await setQuota(T, O, m.modelId, west.territoryId, { period: '2026-Q1', amount: 918273, currency: 'USD', repSplits: [{ subjectId: A, amount: 300 }, { subjectId: B, amount: 917973 }] });
    await createRule(T, O, m.modelId, { territoryId: west.territoryId, target: 'deal', filter: { field: 'owner', op: 'in', value: [A, B] } });
    await createRule(T, O, m.modelId, { territoryId: west.territoryId, target: 'deal', filter: { field: 'owner', op: 'eq', value: B } });
    const m2 = await createModel(T2, O2, { name: 'Alice other tenant' }, A);
    await createTerritory(T2, O2, m2.modelId, { name: 'Elsewhere', memberSubjectIds: [A] }, A);
    const p = await part(T, A, 'exportSubjectTerritories');
    expect(rows(p, 'territoryMemberships')).toEqual([expect.objectContaining({ territoryId: west.territoryId, name: 'West', role: 'member', managerSubjectId: 'other-participant', otherMemberCount: 1 })]);
    expect(rows(p, 'territoryModelsCreated')).toEqual([expect.objectContaining({ modelId: m.modelId, name: 'Alice FY27', createdBy: A })]);
    expect(rows(p, 'territoryQuotaSplits')).toEqual([expect.objectContaining({ territoryId: west.territoryId, period: '2026-Q1', amount: 300, currency: 'USD' })]);
    const ruleRows = rows(p, 'territoryRulesNamingThem');
    expect(ruleRows).toHaveLength(1);
    expect(ruleRows[0]).not.toHaveProperty('filter');
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain(C);
    // Six digits, so a random id in the export cannot contain the sentinel by chance.
    expect(s).not.toContain('918273');
    expect(s).not.toContain('917973');
    expect(s).not.toContain('East');
    expect(s).not.toContain('other tenant');
  });

  it('10. applications: A\'s application with its digest; B\'s absent', async () => {
    const T = uniq('t-apx'); const T2 = uniq('t-apx2');
    const A = uniq('user:alice'); const B = uniq('user:bob');
    const O = await org(T); const O2 = await org(T2);
    const digest = (title: string) => ({ title, companyName: 'Acme Corp', location: null, remote: true, skills: ['ts'], requirements: [], responsibilities: [], descriptionExcerpt: '', employmentType: 'w2' as const, sponsorship: 'silent' as const, citizenshipRequirementQuote: null, clearanceRequirementQuote: null, sponsorshipQuote: null, salaryMin: null, salaryMax: null, currency: null, sourceUrl: null, capturedAt: new Date().toISOString() });
    const apply = (tenantId: string, orgId: string, actor: string, title: string, id: string) => createApplication({
      tenantId, orgId, actor, dealId: `deal:${id}`, digest: digest(title),
      profile: { skills: ['ts'], targetTitles: [], salaryFloor: null, wantsRemote: null },
      applicant: { requiresSponsorship: false, meetsCitizenshipRequirement: true, holdsRequiredClearance: true },
    });
    const mine = await apply(T, O, A, 'Alice engineer', uniq('a'));
    await apply(T, O, B, 'Bob designer', uniq('b'));
    await apply(T2, O2, A, 'Alice other tenant', uniq('c'));
    expect(mine.deal).not.toBeNull();
    const p = await part(T, A, 'exportSubjectApplications');
    expect(rows(p, 'jobApplications')).toEqual([expect.objectContaining({ dealId: mine.deal!.dealId, title: 'Alice engineer — Acme Corp', createdBy: A, digest: expect.objectContaining({ title: 'Alice engineer' }) })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('Bob designer');
    expect(s).not.toContain(B);
    expect(s).not.toContain('other tenant');
  });

  it('11. all ten are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportCreativeBriefsSubject', 'exportCreativeVideoSubject', 'exportBrandSubject', 'exportPodcastsSubject', 'exportSocialPublishingSubject', 'exportMarketplaceSubject', 'exportSalesCommissionsSubject', 'exportSubjectDealers', 'exportSubjectTerritories', 'exportSubjectApplications']) expect(ids, id).toContain(id);
    expect(subjectExportCoverage().covered).toEqual(expect.arrayContaining(['eraseCreativeBriefsSubject', 'eraseCreativeVideoSubject', 'eraseBrandSubject', 'erasePodcastsSubject', 'eraseSocialPublishingSubject', 'eraseMarketplaceSubject', 'eraseSalesCommissionsSubject', 'eraseSubjectDealers', 'eraseSubjectTerritories', 'eraseSubjectApplications']));
  });
});
