/**
 * ADR 1170 P2 — ten more subject exporters (voice sessions, tutorial and
 * walkthrough progress, consent topic opt-outs, job-search drafts, answers and
 * parked questions, personal settings, navigation menu, prompt library), each a
 * read-only mirror of its eraser.
 *
 * Each case seeds rows for person A and person B in one tenant, and for A in a
 * second tenant, through the module's own writers, then exports A in the first
 * tenant. Red when: A's rows are missing, B's rows or B's id appear, the other
 * tenant's row appears, or a field the exporter must leave out is present.
 *
 *  1. voice: A's session without its streamRef; B's absent.
 *  2. tutorials + walkthroughs: A's progress; B's and the legacy tenant row absent.
 *  3. topic opt-outs: A's opt-out; B's absent.
 *  4. job-search: A's draft (B's approval masked), answer and parked question.
 *  5. settings: A's prefs and BYOK day counter; B's absent.
 *  6. navigation: A's own menu layer and the tenant edit, without the tenant menu.
 *  7. prompts: A's private entry with its text; the org entry B wrote and A edited
 *     with B masked and no text; B's private entry absent.
 *  8. registry: all ten are registered and mirror their erasers.
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { exportSubject, registeredSubjectExporterIds, subjectExportCoverage, type SubjectExportPart } from '../src/host/subjectExport.js';
import { createVoiceSession } from '../src/features/voice/voiceSession.js';
import { putTutorialProgress } from '../src/features/tutorials/progressStore.js';
import { putWalkthroughProgress } from '../src/features/walkthroughs/progressStore.js';
import { setTopicOptOut } from '../src/features/consent/topicOptOuts.js';
import { drafts } from '../src/features/job-search/lifecycle/drafts.js';
import { putAnswerRow } from '../src/features/job-search/autopilot/answerBank.js';
import { parkedQuestions } from '../src/features/job-search/autopilot/campaign.js';
import { putUserPrefs, incrementUserByokUsage } from '../src/features/settings/prefsStore.js';
import { putUserConfig, putTenantConfig } from '../src/features/navigation-settings/service.js';
import { createEntry, updateEntry } from '../src/features/prompts/promptLibraryService.js';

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
const seed = (): { T: string; T2: string; A: string; B: string } => ({ T: uniq('t-b7'), T2: uniq('t-b7x'), A: uniq('user:alice'), B: uniq('user:bob') });

describe('ADR 1170 P2 — exporters batch 7', () => {
  it('1. voice: A\'s session without its stream handle; B\'s absent', async () => {
    const { T, T2, A, B } = seed();
    await createVoiceSession(T, { sessionId: uniq('vs-a'), agentId: 'agent-1', conversationId: 'conv-a', subject: A, streamRef: 'stream-secret-a' });
    await createVoiceSession(T, { sessionId: uniq('vs-b'), subject: B, streamRef: 'stream-b' });
    await createVoiceSession(T2, { sessionId: uniq('vs-a2'), subject: A, streamRef: 'stream-elsewhere' });
    const p = await part(T, A, 'exportSubjectVoiceSessions');
    expect(rows(p, 'voiceSessions')).toEqual([expect.objectContaining({ subject: A, agentId: 'agent-1', conversationId: 'conv-a', status: 'open', turns: 0 })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('stream');
  });

  it('2. tutorials + walkthroughs: A\'s progress; B\'s, the legacy row and the other tenant absent', async () => {
    const { T, T2, A, B } = seed();
    await putTutorialProgress({ tenantId: T, userId: A, tutorialId: 'tut-a', completedStepIds: ['1.1', '2.1'] });
    await putTutorialProgress({ tenantId: T, userId: B, tutorialId: 'tut-b', completedStepIds: ['1.1'] });
    await putTutorialProgress({ tenantId: T2, userId: A, tutorialId: 'tut-elsewhere', completedStepIds: ['1.1'] });
    await putWalkthroughProgress({ tenantId: T, userId: A, walkthroughId: 'wt-a', status: 'completed', runId: 'run-a', updatedAt: new Date().toISOString() });
    await putWalkthroughProgress({ tenantId: T, userId: B, walkthroughId: 'wt-b', status: 'started', runId: 'run-b', updatedAt: new Date().toISOString() });
    await putWalkthroughProgress({ tenantId: T, walkthroughId: 'wt-legacy', status: 'started', runId: 'run-legacy', updatedAt: new Date().toISOString() });
    const tp = await part(T, A, 'exportTutorialProgressForSubject');
    expect(rows(tp, 'tutorialProgress')).toEqual([expect.objectContaining({ tutorialId: 'tut-a', userId: A, completedStepIds: ['1.1', '2.1'] })]);
    const wp = await part(T, A, 'exportWalkthroughProgressForSubject');
    expect(rows(wp, 'walkthroughProgress')).toEqual([expect.objectContaining({ walkthroughId: 'wt-a', status: 'completed', runId: 'run-a' })]);
    const s = JSON.stringify([tp.sections, wp.sections]);
    expect(s).not.toContain(B);
    expect(s).not.toContain('legacy');
    expect(s).not.toContain('elsewhere');
  });

  it('3. topic opt-outs: A\'s; B\'s and the other tenant\'s absent', async () => {
    const { T, T2, A, B } = seed();
    await setTopicOptOut(T, 'o-1', A, 'topic-news', true, 'preference-centre');
    await setTopicOptOut(T, 'o-1', B, 'topic-bob', true, 'preference-centre');
    await setTopicOptOut(T2, 'o-2', A, 'topic-elsewhere', true, 'preference-centre');
    const p = await part(T, A, 'exportTopicOptOuts');
    expect(rows(p, 'topicOptOuts')).toEqual([expect.objectContaining({ orgId: 'o-1', subjectKey: A, topicId: 'topic-news', source: 'preference-centre' })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('elsewhere');
  });

  it('4. job-search: A\'s draft (approver masked), answer and parked question; B\'s absent', async () => {
    const { T, T2, A, B } = seed();
    const now = new Date().toISOString();
    await drafts.put({ tenantId: T, dealId: 'deal-a', kind: 'interview-reply', subjectId: A, body: 'alice reply text', groundedIn: '<UNTRUSTED>\ninvite\n</UNTRUSTED>', createdAt: now, approvedAt: now, approvedBy: B });
    await drafts.put({ tenantId: T, dealId: 'deal-b', kind: 'prep-sheet', subjectId: B, body: 'bob sheet text', createdAt: now });
    await drafts.put({ tenantId: T2, dealId: 'deal-x', kind: 'warm-intro', subjectId: A, body: 'alice elsewhere', createdAt: now });
    await putAnswerRow({ tenantId: T, subjectId: A, questionKey: 'notice-period', questionText: 'Notice period?', value: 'two weeks', source: 'user', confirmedAt: now, usageCount: 2, updatedAt: now });
    await putAnswerRow({ tenantId: T, subjectId: B, questionKey: 'notice-period', questionText: 'Notice period?', value: 'bob value', source: 'user', usageCount: 0, updatedAt: now });
    await parkedQuestions.put({ tenantId: T, subjectId: A, questionKey: 'relocate', questionText: 'Will you relocate?', reason: 'unknown', blockedListings: ['listing-a'], firstSeenAt: now, updatedAt: now });
    await parkedQuestions.put({ tenantId: T, subjectId: B, questionKey: 'relocate', questionText: 'Will you relocate?', reason: 'unknown', blockedListings: ['listing-b'], firstSeenAt: now, updatedAt: now });
    const dp = await part(T, A, 'exportSubjectDrafts');
    expect(rows(dp, 'jobSearchDrafts')).toEqual([expect.objectContaining({ dealId: 'deal-a', body: 'alice reply text', approvedBy: 'other-participant' })]);
    const ap = await part(T, A, 'exportSubjectAnswers');
    expect(rows(ap, 'jobSearchAnswers')).toEqual([expect.objectContaining({ questionKey: 'notice-period', value: 'two weeks', usageCount: 2 })]);
    const pp = await part(T, A, 'exportSubjectParked');
    expect(rows(pp, 'jobSearchParkedQuestions')).toEqual([expect.objectContaining({ questionKey: 'relocate', blockedListings: ['listing-a'] })]);
    const s = JSON.stringify([dp.sections, ap.sections, pp.sections]);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob');
    expect(s).not.toContain('listing-b');
    expect(s).not.toContain('elsewhere');
  });

  it('5. settings: A\'s prefs and BYOK counter; B\'s and the other tenant\'s absent', async () => {
    const { T, T2, A, B } = seed();
    await putUserPrefs(T, A, { personalBudget: { dailyTokenCap: 5000 }, privacy: { analyticsOptOut: true } });
    await putUserPrefs(T, B, { personalBudget: { dailyTokenCap: 4_242_421 } });
    await putUserPrefs(T2, A, { personalBudget: { dailyTokenCap: 3_131_317 } });
    await incrementUserByokUsage(T, A, '2026-11-27', 10, 20);
    await incrementUserByokUsage(T, B, '2026-11-27', 7, 7);
    const p = await part(T, A, 'exportSettingsSubject');
    expect(rows(p, 'settingsPreferences')).toEqual([expect.objectContaining({ userId: A, personalBudget: { dailyTokenCap: 5000 }, privacy: { analyticsOptOut: true } })]);
    expect(rows(p, 'settingsByokUsage')).toEqual([expect.objectContaining({ userId: A, day: '2026-11-27', inputTokens: 10, outputTokens: 20 })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    // Sentinels, not '999'/'123': a 3-digit substring also matches export timestamps
    // and generated ids by chance (train red 2026-12-06, tree 1b8fa3c8ebeb).
    expect(s).not.toContain('4242421');
    expect(s).not.toContain('3131317');
  });

  it('6. navigation: A\'s own layer and the tenant edit, without the tenant menu', async () => {
    const { T, T2, A, B } = seed();
    await putUserConfig(T, A, { items: { inbox: { hidden: true } }, headers: [] });
    await putUserConfig(T, B, { items: { 'bob-item': { hidden: true } }, headers: [] });
    await putUserConfig(T2, A, { items: { 'elsewhere-item': { hidden: true } }, headers: [] });
    await putTenantConfig(T, A, { items: { 'tenant-item': { hidden: true } }, headers: [] });
    const p = await part(T, A, 'exportNavigationSettingsSubject');
    expect(rows(p, 'navigationMenuPersonal')).toEqual([expect.objectContaining({ subject: A, config: { items: { inbox: { hidden: true } }, headers: [] } })]);
    expect(rows(p, 'navigationMenuTenantEdits')).toEqual([expect.objectContaining({ scope: 'tenant', updatedBy: A })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob-item');
    expect(s).not.toContain('tenant-item');
    expect(s).not.toContain('elsewhere');
    // B did not edit the tenant menu, so B's export holds no tenant edit.
    const pb = await part(T, B, 'exportNavigationSettingsSubject');
    expect(rows(pb, 'navigationMenuTenantEdits')).toEqual([]);
  });

  it('7. prompts: A\'s private entry with text; B\'s org entry A edited, B masked, no text', async () => {
    const { T, T2, A, B } = seed();
    const mine = await createEntry(T, 'o-1', A, { name: 'Alice private', visibility: 'private', template: { kind: 'user', text: 'alice private prompt words' } });
    const org = await createEntry(T, 'o-1', B, { name: 'Bob org prompt', visibility: 'org', template: { kind: 'user', text: 'bob org prompt words' } });
    await updateEntry(T, 'o-1', org.entryId, A, { name: 'Bob org prompt v2' });
    await createEntry(T, 'o-1', B, { name: 'Bob private', visibility: 'private', template: { kind: 'user', text: 'bob private words' } });
    await createEntry(T2, 'o-2', A, { name: 'Alice elsewhere', visibility: 'private', template: { kind: 'user', text: 'elsewhere words' } });
    const p = await part(T, A, 'exportSubjectPromptEntries');
    expect(rows(p, 'promptEntriesPrivate')).toEqual([expect.objectContaining({
      entryId: mine.entryId, name: 'Alice private', createdBy: A,
      versions: [expect.objectContaining({ version: '1.0.0', kind: 'user', text: 'alice private prompt words' })],
    })]);
    expect(rows(p, 'promptEntriesAttributed')).toEqual([expect.objectContaining({ entryId: org.entryId, name: 'Bob org prompt v2', createdBy: 'other-participant', updatedBy: A })]);
    const s = JSON.stringify(p.sections);
    expect(s).not.toContain(B);
    expect(s).not.toContain('bob org prompt words');
    expect(s).not.toContain('Bob private');
    expect(s).not.toContain('elsewhere');
  });

  it('8. registry: all ten are registered and mirror their erasers', () => {
    const ids = registeredSubjectExporterIds();
    const pairs: Array<[string, string]> = [
      ['exportSubjectVoiceSessions', 'eraseSubjectVoiceSessions'],
      ['exportTutorialProgressForSubject', 'eraseTutorialProgressForSubject'],
      ['exportWalkthroughProgressForSubject', 'eraseWalkthroughProgressForSubject'],
      ['exportTopicOptOuts', 'eraseTopicOptOuts'],
      ['exportSubjectDrafts', 'eraseSubjectDrafts'],
      ['exportSubjectAnswers', 'eraseSubjectAnswers'],
      ['exportSubjectParked', 'eraseSubjectParked'],
      ['exportSettingsSubject', 'eraseSettingsSubject'],
      ['exportNavigationSettingsSubject', 'eraseNavigationSettingsSubject'],
      ['exportSubjectPromptEntries', 'eraseSubjectPromptEntries'],
    ];
    const cov = subjectExportCoverage();
    for (const [exp, er] of pairs) {
      expect(ids, exp).toContain(exp);
      expect(cov.covered, er).toContain(er);
    }
  });
});
