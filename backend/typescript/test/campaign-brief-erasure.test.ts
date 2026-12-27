/**
 * Data A+ assessment — the campaign-brief eraser re-attributes the author: the
 * persona stays, the erased member's id is replaced with the erased-user marker,
 * and another member's persona is untouched.
 *
 * Red when: an erased member's id survives as a persona's `createdBy`, the row is
 * deleted, or another member's id is touched (1).
 * Red when: the same holds for a competitor finding, or its author's access export
 * leaves the finding out (ADR-1306 P1) (3).
 */
import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPersona, listPersonas } from '../src/features/campaign-brief/personaService.js';
import { exportCampaignBriefSubject } from '../src/features/campaign-brief/erasure.js';
import { listVocEvidence, persistVocEvidence } from '../src/features/campaign-brief/vocService.js';
import { listAllHooks, recordHookVerdict, emitCandidateHooks } from '../src/features/campaign-brief/hookBankService.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  const { createApp } = await import('../src/index.js');
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => res()); });
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

describe('campaign-brief erasure', () => {
  it('1. the author is re-attributed; the row and other authors stay', async () => {
    const T = `t-cb-${Date.now().toString(36)}`;
    await createPersona(T, T, 'user:erase-me', { name: 'Busy founders' });
    await createPersona(T, T, 'user:keep-me', { name: 'Ops managers' });
    await eraseSubject(T, 'user:erase-me');
    const creators = (await listPersonas(T, T)).map((p) => p.createdBy).sort();
    expect(creators).toEqual([ERASED_USER_REF, 'user:keep-me'].sort());
  });

  it('3. a competitor finding is in its author\'s export, then keeps its row and loses the author', async () => {
    const T = `t-cbf-${Date.now().toString(36)}`;
    const finding = (quote: string) => ({ quote, theme: 'pricing', summary: 'Entry plan', subject: { kind: 'competitor' as const, name: 'Rival' }, observedAt: '2026-03-03T09:00:00.000Z', sourceRef: { documentId: 'https://rival.example/', sourceKind: 'web' as const, locator: 'page', contentHash: 'b'.repeat(64) } });
    await persistVocEvidence(T, T, 'b1', 'user:erase-me', [finding('From $19')]);
    await persistVocEvidence(T, T, 'b1', 'user:keep-me', [finding('From $29')]);
    expect(await exportCampaignBriefSubject(T, 'user:erase-me')).toMatchObject({ evidence: [{ quote: 'From $19', summary: 'Entry plan' }] });
    await eraseSubject(T, 'user:erase-me');
    expect((await listVocEvidence(T, 'b1', { subject: 'all' })).map((e) => [e.quote, e.createdBy]).sort()).toEqual([['From $19', ERASED_USER_REF], ['From $29', 'user:keep-me']]);
  });

  it('2. ADR-1347: a person who rejected a line gets that verdict in their export, and erasure removes only their id', async () => {
    const T = `t-cbv-${Date.now().toString(36)}`;
    await emitCandidateHooks(T, T, 'angle', [{ text: 'A line', format: 'headline' }], 'user:keep-me');
    expect(await recordHookVerdict(T, T, { text: 'A line', verdict: 'reject', reasonCode: 'legal_risk' }, 'user:erase-me')).toMatchObject({ ok: true });
    expect((await exportCampaignBriefSubject(T, 'user:erase-me')).hooks).toHaveLength(1);
    await eraseSubject(T, 'user:erase-me');
    expect(await listAllHooks(T, T)).toMatchObject([{ status: 'rejected', createdBy: 'user:keep-me', decidedBy: ERASED_USER_REF, verdict: { reasonCode: 'legal_risk' } }]);
  });
});
