/**
 * unique-kill: backend/typescript/src/features/email/sequencePlan.ts — a drafted email's delay or other subject lines dropped, clamped or invented when its draft is published
 *
 * Campaign Studio LIF-14 — a published email-sequence draft keeps what it planned.
 *
 * Real storage and the real email surface (the publish node's one write). No send.
 *
 * Sabotage (each reds a case here): the delay rounded, clamped or defaulted to 0;
 * the subject in use left out of the lines; lines not de-duplicated or uncapped; a
 * non-string or oversized value kept; `of` counting something other than the
 * sequence's emails; the plan left off the campaign row; a replay rewriting the plan;
 * a campaign made on the email page given a plan.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { buildEmailSurface } from '../src/features/email/surface.js';
import { createCampaign, createTemplate, listCampaigns, listTemplates, __resetEmailStore } from '../src/features/email/emailService.js';
import {
  sequenceStepOf, SEQUENCE_MAX_SUBJECT_LINES, SEQUENCE_MAX_DELAY_DAYS, SEQUENCE_SUBJECT_MAX, SEQUENCE_PREVIEW_MAX, SEQUENCE_CTA_MAX,
} from '../src/features/email/sequencePlan.js';

let storage: Storage;
beforeAll(async () => { storage = await openStorage('memory://'); initHostExtPersistence(storage); });
afterAll(async () => { await storage.close(); __resetHostExtPersistence(); });
beforeEach(async () => { await __resetEmailStore(); });

describe('LIF-14 — sequenceStepOf: the plan for one drafted email', () => {
  it('keeps the delay, every subject line, the preview text and the call to action', () => {
    expect(sequenceStepOf({ subjectLines: ['Welcome', 'Hi there', 'Glad you came'], previewText: ' A quick hello ', ctaText: 'Learn more', sendDelayDays: 3, body: 'x' }, 2, 4)).toEqual({
      position: 2, of: 4, delayDays: 3, subjectLines: ['Welcome', 'Hi there', 'Glad you came'], previewText: 'A quick hello', ctaText: 'Learn more',
    });
  });

  it('a delay of 0 is a plan (send at once); a missing one is no plan', () => {
    expect(sequenceStepOf({ sendDelayDays: 0 }, 1, 1)).toEqual({ position: 1, of: 1, delayDays: 0 });
    expect(sequenceStepOf({}, 1, 1)).toEqual({ position: 1, of: 1 });
    expect(sequenceStepOf({ sendDelayDays: SEQUENCE_MAX_DELAY_DAYS }, 1, 1).delayDays).toBe(365);
  });

  it.each([2.5, -1, SEQUENCE_MAX_DELAY_DAYS + 1, '3', null, Number.NaN, Number.POSITIVE_INFINITY, true])('a delay of %j is left out, not rounded or clamped', (bad) => {
    expect('delayDays' in sequenceStepOf({ sendDelayDays: bad }, 2, 3)).toBe(false);
  });

  it('every drafted line is kept in order, the first included, trimmed; a repeat in another case is kept once', () => {
    const step = sequenceStepOf({ subjectLines: ['  Welcome ', 'Hi there', 'HI THERE', 'Hi there', 'Last one'] }, 1, 1);
    expect(step.subjectLines).toEqual(['Welcome', 'Hi there', 'Last one']);
    expect(sequenceStepOf({ subjectLines: ['Welcome'] }, 1, 1).subjectLines).toEqual(['Welcome']);
    // No usable line: no list at all, not an empty one.
    expect('subjectLines' in sequenceStepOf({ subjectLines: [] }, 1, 1)).toBe(false);
  });

  it('keeps at most six subject lines, and skips what is not a usable line', () => {
    const many = Array.from({ length: 9 }, (_, i) => `Line ${i + 1}`);
    expect(sequenceStepOf({ subjectLines: many }, 1, 1).subjectLines).toEqual(['Line 1', 'Line 2', 'Line 3', 'Line 4', 'Line 5', 'Line 6']);
    expect(SEQUENCE_MAX_SUBJECT_LINES).toBe(6);
    const mixed = ['', '   ', 42, null, { a: 1 }, 'x'.repeat(SEQUENCE_SUBJECT_MAX + 1), 'x'.repeat(SEQUENCE_SUBJECT_MAX), 'Fine'];
    expect(sequenceStepOf({ subjectLines: mixed }, 1, 1).subjectLines).toEqual(['x'.repeat(SEQUENCE_SUBJECT_MAX), 'Fine']);
    expect('subjectLines' in sequenceStepOf({ subjectLines: 'Welcome' }, 1, 1)).toBe(false);
  });

  it('preview text and call to action: trimmed, kept at the limit, left out past it or when not text', () => {
    const at = sequenceStepOf({ previewText: 'p'.repeat(SEQUENCE_PREVIEW_MAX), ctaText: 'c'.repeat(SEQUENCE_CTA_MAX) }, 1, 1);
    expect([at.previewText?.length, at.ctaText?.length]).toEqual([SEQUENCE_PREVIEW_MAX, SEQUENCE_CTA_MAX]);
    const over = sequenceStepOf({ previewText: 'p'.repeat(SEQUENCE_PREVIEW_MAX + 1), ctaText: 'c'.repeat(SEQUENCE_CTA_MAX + 1) }, 1, 1);
    expect(over).toEqual({ position: 1, of: 1 });
    expect(sequenceStepOf({ previewText: '   ', ctaText: 7 }, 1, 1)).toEqual({ position: 1, of: 1 });
  });
});

describe('LIF-14 — a published sequence keeps its plan on each draft campaign', () => {
  const DRAFT = [
    { position: 1, subjectLines: ['Welcome', 'Hi there', 'Glad you came'], previewText: 'A quick hello', body: 'Email one body', ctaText: 'Learn more', sendDelayDays: 0 },
    { position: 2, subjectLines: ['Following up'], body: 'Email two body', sendDelayDays: 3 },
    { position: 3, subjectLines: ['Last call', 'Still interested?'], body: 'Email three body', sendDelayDays: 2.5 },
  ];
  const byPosition = async (): Promise<Array<{ status: string; sequence: unknown; subject: string | undefined }>> => {
    const tpls = await listTemplates('t1', 'o1');
    const cmps = await listCampaigns('t1', 'o1');
    return cmps
      .map((c) => ({ status: c.status, sequence: c.sequence, subject: tpls.find((t) => t.templateId === c.templateId)?.subject, at: c.sequence?.position ?? 0 }))
      .sort((a, b) => a.at - b.at)
      .map(({ status, sequence, subject }) => ({ status, sequence, subject }));
  };

  it('each campaign carries its place, delay and subject lines; the template keeps the first subject; nothing is sent', async () => {
    const email = buildEmailSurface({ tenantId: 't1', runId: 'run-L' });
    const res = await email.createDraftCampaign({ orgId: 'o1', name: 'Drip', emails: DRAFT, idemBase: 'n1:b1:h1' });
    expect(res.steps).toBe(3);
    expect(await byPosition()).toEqual([
      { status: 'draft', subject: 'Welcome', sequence: { position: 1, of: 3, delayDays: 0, subjectLines: ['Welcome', 'Hi there', 'Glad you came'], previewText: 'A quick hello', ctaText: 'Learn more' } },
      { status: 'draft', subject: 'Following up', sequence: { position: 2, of: 3, delayDays: 3, subjectLines: ['Following up'] } },
      // 2.5 days is not a plan this record can hold: no delay is recorded for email 3.
      { status: 'draft', subject: 'Last call', sequence: { position: 3, of: 3, subjectLines: ['Last call', 'Still interested?'] } },
    ]);
  });

  it('an email with no position takes its place in the list; one with no subject line records none', async () => {
    const email = buildEmailSurface({ tenantId: 't1', runId: 'run-L' });
    await email.createDraftCampaign({ orgId: 'o1', name: 'Drip', emails: [{ body: 'a', subjectLines: [] }, { body: 'b', subjectLines: ['Second', 'Other'] }], idemBase: 'n1:b1:h2' });
    expect(await byPosition()).toEqual([
      { status: 'draft', subject: 'Drip 1', sequence: { position: 1, of: 2 } },
      { status: 'draft', subject: 'Second', sequence: { position: 2, of: 2, subjectLines: ['Second', 'Other'] } },
    ]);
  });

  it('publishing the same draft again changes nothing: the plan recorded first stays', async () => {
    const email = buildEmailSurface({ tenantId: 't1', runId: 'run-L' });
    const first = await email.createDraftCampaign({ orgId: 'o1', name: 'Drip', emails: DRAFT, idemBase: 'n1:b1:h1' });
    const before = await byPosition();
    // A replay whose draft lost its delays must not rewrite the recorded plan.
    const again = await email.createDraftCampaign({ orgId: 'o1', name: 'Drip', emails: DRAFT.map(({ sendDelayDays: _d, ...e }) => ({ ...e, subjectLines: [e.subjectLines[0]] })), idemBase: 'n1:b1:h1' });
    expect(again.campaignIds).toEqual(first.campaignIds);
    expect(await byPosition()).toEqual(before);
    expect(await listCampaigns('t1', 'o1')).toHaveLength(3);
  });

  it('a campaign made on the email page has no plan, and another workspace sees none of these', async () => {
    const tpl = await createTemplate({ tenantId: 't1', orgId: 'o1', name: 'Hand made', subject: 'Hello', body: 'Body', createdBy: 'u1' });
    const cmp = await createCampaign({ tenantId: 't1', orgId: 'o1', templateId: tpl.templateId, createdBy: 'u1' });
    expect('sequence' in cmp).toBe(false);
    const email = buildEmailSurface({ tenantId: 't1', runId: 'run-L' });
    await email.createDraftCampaign({ orgId: 'o1', name: 'Drip', emails: DRAFT, idemBase: 'n1:b1:h1' });
    expect(await listCampaigns('t2', 'o1')).toEqual([]);
    expect((await listCampaigns('t1', 'o1')).filter((c) => c.sequence).length).toBe(3);
  });
});
