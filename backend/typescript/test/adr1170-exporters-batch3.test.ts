/**
 * ADR 1170 P2 — five more subject exporters (consent, profile, forms, comments,
 * notifications), each a read-only mirror of its eraser.
 *
 * Each case seeds rows for TWO people through the module's public writers, then
 * exports person A. Red when: A's rows are missing, B's rows (or B's id) appear,
 * or a capability/bookkeeping field the exporter must drop is present.
 *
 *  1. consent: A's record by exact key; B's record absent; generation ids dropped.
 *  2. profile: A's own row; B's id on A's skill is masked; A's endorsement of B is
 *     listed by skill only; avatar token never exported.
 *  3. forms: A's submission by exact email answer; B's submission absent;
 *     `releasedBy` never present.
 *  4. notifications: A's inbox row with its text; a row addressed to B naming A as
 *     actor keeps no text and masks B; a row for B alone is absent.
 *  5. registry: all five exporters are registered and mirror their erasers.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSubject, registeredSubjectExporterIds, subjectExportCoverage } from '../src/host/subjectExport.js';
import { recordConsent } from '../src/features/consent/consentService.js';
import { getOrCreateProfile, setOwnSkills, setEndorsement, setAvatarToken } from '../src/features/profiles/profilesService.js';
import { createForm, recordSubmission, validateValues } from '../src/features/forms/formsService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const uniq = (p: string): string => `${p}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
async function part(tenantId: string, key: string, exporter: string) {
  const r = await exportSubject(tenantId, key);
  const p = r.parts.find((x) => x.exporter === exporter);
  expect(p, `${exporter} registered`).toBeDefined();
  expect(p!.ok, p!.error).toBe(true);
  return p!;
}

describe('ADR 1170 P2 — exporters batch 3', () => {
  it('1. consent: A gets their own record, never B', async () => {
    const T = uniq('t-cx');
    await recordConsent({ tenantId: T, subjectKey: 'anon-alice', categories: { analytics: true, marketing: false }, source: 'public:banner' });
    await recordConsent({ tenantId: T, subjectKey: 'anon-bob', categories: { analytics: false, marketing: true }, source: 'public:banner' });
    const p = await part(T, 'anon-alice', 'exportConsentSubject');
    expect(p.sections.consentRecords).toHaveLength(1);
    expect(p.sections.consentRecords?.[0]).toMatchObject({ subjectKey: 'anon-alice', categories: { analytics: true } });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('anon-bob');
    expect(s).not.toMatch(/strictGrantGenerations|strictConsentRevisions/);
  });

  it('2. profile: A sees their own row and the endorsements they gave, without naming B', async () => {
    const T = uniq('t-px');
    const A = uniq('user:alice');
    const B = uniq('user:bob');
    await getOrCreateProfile(T, A);
    await getOrCreateProfile(T, B);
    await setOwnSkills(T, A, [{ name: 'TypeScript', proficiency: 4 }], { silent: true });
    await setOwnSkills(T, B, [{ name: 'Go', proficiency: 3 }], { silent: true });
    await setEndorsement(T, A, 'TypeScript', B, true); // B endorses A
    await setEndorsement(T, B, 'Go', A, true); // A endorses B
    await setAvatarToken(T, A, 'avatar-capability-token-xyz').catch(() => undefined);
    const p = await part(T, A, 'exportProfileSubject');
    expect(p.sections.profile).toHaveLength(1);
    expect(p.sections.profile?.[0]).toMatchObject({ userId: A, skills: [{ name: 'TypeScript', endorsements: ['other-participant'] }] });
    expect(p.sections.endorsementsGiven).toEqual([{ skill: 'Go', endorsed: 'other-participant' }]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('avatar-capability-token-xyz');
    expect(s).not.toMatch(/avatarAssetToken|portfolioAssetTokens/);
  });

  it('3. forms: A gets the submission carrying their address, never B', async () => {
    const T = uniq('t-fx');
    const fields = [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'email', label: 'Email', type: 'email', required: true },
    ];
    const form = await createForm({ tenantId: T, orgId: 'o-fx', title: 'Contact', fields, createdBy: 'owner' });
    await recordSubmission(form, validateValues(form, { name: 'Alice', email: 'Alice@Acme.test' }), {});
    await recordSubmission(form, validateValues(form, { name: 'Bob', email: 'bob@acme.test' }), {});
    const p = await part(T, 'alice@acme.test', 'exportFormsSubject');
    expect(p.sections.formSubmissions).toHaveLength(1);
    expect(p.sections.formSubmissions?.[0]).toMatchObject({ values: { name: 'Alice' } });
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain('bob@acme.test');
    expect(s).not.toContain('releasedBy');
  });

  it('4. notifications: A gets their inbox, a row naming them in B\'s inbox is masked, B alone is absent', async () => {
    const T = uniq('t-nx');
    const s = hostExtStorage();
    const base = { tenantId: T, priority: 'normal' as const, status: 'unread' as const, createdAt: new Date().toISOString() };
    await s.insertNotification({ ...base, notificationId: uniq('n-a'), type: 'comment.added', title: 'For Alice', message: 'hello alice', recipientUserId: 'alice', metadata: { actorId: 'bob' } });
    await s.insertNotification({ ...base, notificationId: uniq('n-b-actor'), type: 'comment.added', title: 'For Bob', message: 'alice wrote to bob', recipientUserId: 'bob', metadata: { actorId: 'alice' } });
    await s.insertNotification({ ...base, notificationId: uniq('n-b'), type: 'comment.added', title: 'Bob only', message: 'private to bob', recipientUserId: 'bob' });
    const p = await part(T, 'alice', 'exportNotificationSubject');
    const rows = p.sections.notifications as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    const mine = rows.find((r) => r.recipientUserId === 'alice')!;
    expect(mine).toMatchObject({ title: 'For Alice', metadata: { actorId: 'other-participant' } });
    const theirs = rows.find((r) => r.recipientUserId === 'other-participant')!;
    expect(theirs).toMatchObject({ metadata: { actorId: 'alice' } });
    expect(theirs.title).toBeUndefined();
    const str = JSON.stringify(p.sections);
    expect(str).not.toContain('bob');
    expect(str).not.toContain('Bob only');
  });

  it('5. all five are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    for (const id of ['exportConsentSubject', 'exportProfileSubject', 'exportFormsSubject', 'exportCommentsSubject', 'exportNotificationSubject']) expect(ids, id).toContain(id);
    const cov = subjectExportCoverage();
    expect(cov.covered).toEqual(expect.arrayContaining(['consentSubjectEraser', 'profileEraser', 'eraseFormsSubject', 'commentsEraser', 'eraseNotificationSubject']));
  });
});
