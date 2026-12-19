/** ADR 0955 — real template-store and standalone-node boundaries, no provider calls.
 * Low-level host eligibility/messaging seams are captured only after real body admission.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { smsBodyProblem, smsSegments } from '../src/host/smsText.js';
import { openStorage, type Storage } from '../src/storage/index.js';
import { __hostExtStorage, __resetHostExtPersistence, initHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { createTemplate, getTemplate, updateTemplate } from '../src/features/email/emailService.js';
import { smsTemplateBody } from '../src/features/campaign-journeys/smsSend.js';

let storage: Storage | undefined;
const previousStorage = __hostExtStorage();
let sendSms: (ctx: Record<string, unknown>) => Promise<unknown>;
beforeAll(async () => {
  storage = await openStorage('memory://');
  initHostExtPersistence(storage);
  const packModule: unknown = await import(new URL('../../../packs/feature.campaign-journeys.nodes/index.mjs', import.meta.url).href);
  if (!packModule || typeof packModule !== 'object' || !('sendSms' in packModule) || typeof packModule.sendSms !== 'function') throw new Error('Actual sendSms export required');
  const actual = packModule.sendSms;
  sendSms = async (ctx) => actual(ctx);
});
afterAll(async () => {
  if (previousStorage) initHostExtPersistence(previousStorage);
  else __resetHostExtPersistence();
  await storage?.close();
});
const T = 'sms-segment-1426';
const O = 'sms-segment-own-org';
let sequence = 0;
const input = (body: string) => ({ tenantId: T, orgId: O, name: 'Synthetic SMS encoding test', subject: '', body, format: 'sms' as const, createdBy: 'encoding-test', templateId: `sms-encoding-${++sequence}` });
function node(text: string) {
  const eligible = vi.fn(async () => ({ ok: true, to: '+15550140001', from: '+15550140002' }));
  const sent = vi.fn(async () => ({ sent: true, sid: 'SM-synthetic-counted' }));
  const ctx = { runId: 'sms-encoding-run', nodeId: 'sms-encoding-node', inputs: { contactId: 'synthetic-contact', orgId: O, text },
    features: { 'campaign-journeys': { enroll: vi.fn(), checkEligibility: vi.fn(), smsSendContext: eligible } }, messaging: { sendSms: sent } };
  return { ctx, eligible, sent };
}
const ceilingCases = [
  { name: 'basic', ten: 'A'.repeat(1525) + ' STOP', eleven: 'A'.repeat(1526) + ' STOP' },
  { name: 'extension atoms', ten: 'STOP ' + '^'.repeat(758), eleven: 'STOP ' + '^'.repeat(759) },
  { name: 'BMP Unicode', ten: 'STOP ' + '漢'.repeat(665), eleven: 'STOP ' + '漢'.repeat(666) },
  { name: 'surrogate atoms', ten: 'STOP ' + '😎'.repeat(328), eleven: 'STOP ' + '😎'.repeat(329) },
];

describe('ADR 0955 exact SMS admission', () => {
  it.each(ceilingCases)('$name: ten parts admitted, eleven refused before store/send', async ({ ten, eleven }) => {
    expect(smsSegments(ten)).toEqual({ kind: 'counted', segments: 10 });
    expect(smsSegments(eleven)).toEqual({ kind: 'counted', segments: 11 });
    expect(smsBodyProblem(ten)).toBeNull();
    expect(smsBodyProblem(eleven)).toBe('The text is 11 segments; the limit is 10.');
    const saved = await createTemplate(input(ten));
    expect(saved.body).toBe(ten);
    const pinned = await smsTemplateBody(T, O, saved.templateId, 1);
    expect(pinned).toMatchObject({ ok: true, text: ten, templateVersion: 1 });
    const refused = input(eleven);
    await expect(createTemplate(refused)).rejects.toMatchObject({ code: 'validation_error', httpStatus: 400, details: { reason: 'sms_body_invalid' } });
    expect(await getTemplate(T, O, refused.templateId)).toBeNull();
    await expect(updateTemplate(T, O, saved.templateId, { body: eleven })).rejects.toMatchObject({ code: 'validation_error', details: { reason: 'sms_body_invalid' } });
    expect((await getTemplate(T, O, saved.templateId))?.body).toBe(ten);
    const denied = node(eleven);
    expect(await sendSms(denied.ctx)).toMatchObject({ status: 'failed', error: { code: 'sms_body_invalid', message: 'The text is 11 segments; the limit is 10.' } });
    expect(denied.eligible).not.toHaveBeenCalled();
    expect(denied.sent).not.toHaveBeenCalled();
    const admitted = node(ten);
    expect(await sendSms(admitted.ctx)).toMatchObject({ status: 'success', outputs: { sent: true, sid: 'SM-synthetic-counted' } });
    expect(admitted.eligible).toHaveBeenCalledTimes(1);
    expect(admitted.sent).toHaveBeenCalledTimes(1);
    expect(admitted.sent).toHaveBeenCalledWith(expect.objectContaining({ text: ten }));
  });

  it('missing native segmentation refuses store, pinned template and node with an accurate reason', async () => {
    const saved = await createTemplate(input('STOP exact original'));
    const descriptor = Object.getOwnPropertyDescriptor(Intl, 'Segmenter');
    if (!descriptor) throw new Error('Native positive capability required');
    Object.defineProperty(Intl, 'Segmenter', { ...descriptor, value: undefined });
    try {
      expect(smsBodyProblem('STOP exact original')).toBe('SMS segment counting is unavailable in this runtime.');
      const refused = input('STOP exact original');
      await expect(createTemplate(refused)).rejects.toMatchObject({ details: { reason: 'sms_body_invalid' }, message: 'SMS segment counting is unavailable in this runtime.' });
      expect(await getTemplate(T, O, refused.templateId)).toBeNull();
      expect(await smsTemplateBody(T, O, saved.templateId, 1)).toEqual({ ok: false, code: 'sms_body_invalid', message: 'SMS segment counting is unavailable in this runtime.' });
      const denied = node('STOP exact original');
      expect(await sendSms(denied.ctx)).toMatchObject({ status: 'failed', error: { code: 'sms_body_invalid', message: 'SMS segment counting is unavailable in this runtime.' } });
      expect(denied.eligible).not.toHaveBeenCalled();
      expect(denied.sent).not.toHaveBeenCalled();
    } finally { Object.defineProperty(Intl, 'Segmenter', descriptor); }
    expect((await getTemplate(T, O, saved.templateId))?.body).toBe('STOP exact original');
  });

  it('an oversized grapheme is unavailable, not a fabricated eleven-part count', async () => {
    const text = 'STOP ' + 'e' + '\u0301'.repeat(70);
    expect(smsSegments(text)).toEqual({ kind: 'unavailable', reason: 'grapheme_too_large' });
    expect(smsBodyProblem(text)).toBe('This text contains a grapheme that cannot fit in one multipart SMS segment.');
    await expect(createTemplate(input(text))).rejects.toMatchObject({ details: { reason: 'sms_body_invalid' }, message: 'This text contains a grapheme that cannot fit in one multipart SMS segment.' });
    const denied = node(text);
    expect(await sendSms(denied.ctx)).toMatchObject({ status: 'failed', error: { code: 'sms_body_invalid', message: 'This text contains a grapheme that cannot fit in one multipart SMS segment.' } });
    expect(denied.eligible).not.toHaveBeenCalled();
    expect(denied.sent).not.toHaveBeenCalled();
  });

  it('keeps empty and uppercase standalone STOP rules independent of counting', async () => {
    expect(smsSegments('')).toEqual({ kind: 'counted', segments: 0 });
    expect(smsBodyProblem('')).toBe('The text is empty.');
    expect(smsBodyProblem(' \r\n')).toBe('The text is empty.');
    expect(smsBodyProblem('please stop')).toContain('word STOP');
    expect(smsBodyProblem('STOPPED')).toContain('word STOP');
    expect(smsBodyProblem('Reply STOP')).toBeNull();
    const denied = node('please stop');
    expect(await sendSms(denied.ctx)).toMatchObject({ status: 'failed', error: { code: 'sms_body_invalid' } });
    expect(denied.eligible).not.toHaveBeenCalled();
    expect(denied.sent).not.toHaveBeenCalled();
  });
});
