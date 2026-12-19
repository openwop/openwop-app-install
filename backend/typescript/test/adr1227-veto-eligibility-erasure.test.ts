/**
 * ADR 1227 P2 (review of #6753) — erasing a subject never takes away an OPEN veto
 * window's vetoer.
 *
 * `mayVeto` (features/campaign-orchestration/routes.ts) reads who may veto a
 * window from its frozen `notify.subjectRefs`. The first cut of the notify scrub
 * stripped the erased subject from every window, so an open window that named
 * only them was left with no eligible vetoer and would proceed at its deadline.
 * `eraseVetoSubjects` now scrubs CLOSED windows only; an open one keeps its spec
 * until a later erasure pass after it closes (ADR 1227 D2, `D2_OPEN_VETO_WINDOWS`
 * in the PRV-5 test).
 *
 * Red when: an open window loses the subject from `notify.subjectRefs` or stops
 * being `open` (the sabotage: drop the `r.status !== 'open'` guard in
 * `eraseVetoSubjects`); a closed window keeps the subject, loses another
 * recipient, or keeps `vetoedBy` / `reason`; another tenant's window is touched.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import { initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { castVeto, eraseVetoSubjects, getVeto, openVetoWindow } from '../src/host/autonomyPolicy/veto.js';
import { subjectKeyForms, ERASED_USER_REF } from '../src/host/subjectErasureRedaction.js';

const T = 'tenant-veto-erasure';
const T2 = 'tenant-veto-other';
const SUBJECT = 'user:0123456789abcdef0123456789abcdef';
const PEER = 'user:fedcba9876543210fedcba9876543210';
const forms = subjectKeyForms(SUBJECT).forms;

beforeEach(async () => {
  initHostExtPersistence(await openStorage('memory://'));
});

const open = async (tenantId: string, runId: string, subjectRefs: string[]) => (await openVetoWindow({
  tenantId, campaignId: 'camp-1', runId, gateKey: 'g1', actionClass: 'social.post', ruleId: 'r1',
  notify: { subjectRefs, channels: ['inbox'], digest: 'immediate' }, windowMs: 3_600_000,
})).record;

describe('ADR 1227 — eraseVetoSubjects keeps an open window\'s vetoers', () => {
  it('an OPEN window naming only the subject still names them and is still open after erasure', async () => {
    const w = await open(T, 'run-open', [SUBJECT]);
    await eraseVetoSubjects(T, forms, ERASED_USER_REF);
    const after = await getVeto(T, 'camp-1', w.vetoId);
    expect(after?.status).toBe('open');
    // `mayVeto` reads exactly this list: the eligible vetoer is still there.
    expect(after?.notify.subjectRefs).toEqual([SUBJECT]);
  });

  it('a CLOSED window drops the subject, keeps the other recipients, and loses vetoedBy and reason', async () => {
    const w = await open(T, 'run-closed', [SUBJECT, PEER]);
    const v = await castVeto({ tenantId: T, campaignId: 'camp-1', vetoId: w.vetoId, by: SUBJECT, reason: 'wrong audience' });
    expect(v.ok).toBe(true);
    await eraseVetoSubjects(T, forms, ERASED_USER_REF);
    const after = await getVeto(T, 'camp-1', w.vetoId);
    expect(after?.status).toBe('vetoed');
    expect(after?.notify.subjectRefs).toEqual([PEER]);
    expect(after?.vetoedBy).toBe(ERASED_USER_REF);
    expect(after?.reason).toBeUndefined();
  });

  it('another tenant\'s window is untouched', async () => {
    const w = await open(T2, 'run-other', [SUBJECT]);
    await castVeto({ tenantId: T2, campaignId: 'camp-1', vetoId: w.vetoId, by: SUBJECT });
    await eraseVetoSubjects(T, forms, ERASED_USER_REF);
    const after = await getVeto(T2, 'camp-1', w.vetoId);
    expect(after?.notify.subjectRefs).toEqual([SUBJECT]);
    expect(after?.vetoedBy).toBe(SUBJECT);
  });
});
