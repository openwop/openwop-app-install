/**
 * Core-shrink S10 (ADR 1241 P5) — the pending-action queue's eraser is HOST code.
 *
 * The queue moved from `features/assistant` to `host/actionQueue/`, and the leg of
 * `eraseAssistantSubject` that redacted and cancelled its rows moved with it
 * (`eraseActionQueueSubject`, registered from the host eraser boot list). These
 * cases drive the host eraser ALONE — never `eraseAssistantSubject` — so they
 * fail if the queue's erasure still depends on the assistant feature.
 *
 * Red when: the host boot list stops registering the queue eraser or its export
 * mirror (1); the host eraser stops redacting or stops CANCELLING a pending row
 * addressed to the subject, so a later approval could still send it (2); the
 * source linker the assistant registers stops reaching an action through the
 * subject's commitment (3); a support reply's drafts stop being cancelled by the
 * ticket hop, which now lives in the host module (4); a malformed commitment row
 * stops the link walk instead of failing alone (ADR 1237 P5), or is dropped from the
 * link set with nothing reported (5).
 */// proofline-kit: drives the host eraser over real queue rows (redact and cancel); the registry read is one case beside that behaviour.

import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { enqueuePendingAction, getPendingAction } from '../src/host/actionQueue/store.js';
import { eraseActionQueueSubject, eraseServiceDeskReplyDrafts, exportActionQueueSubject, ERASED_VALUE } from '../src/host/actionQueue/erasure.js';
import { registeredSubjectEraserIds } from '../src/host/subjectErasure.js';
import { registeredSubjectExporterIds } from '../src/host/subjectExport.js';
import { upsertCommitmentBySource, contentHashOf } from '../src/features/assistant/assistantService.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';

let n = 0;
const tenant = (): string => `t-aq-erase-${Date.now()}-${n++}`;
const SUBJECT = 'dana@example.com';

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
});

describe('the host action-queue eraser', () => {
  it('1. is registered at boot, with its export mirror', () => {
    expect(registeredSubjectEraserIds()).toContain('eraseActionQueueSubject');
    expect(registeredSubjectExporterIds()).toContain('exportActionQueueSubject');
  });

  it('2. redacts and CANCELS a pending action addressed to the subject, on its own', async () => {
    const T = tenant();
    const mine = await enqueuePendingAction(T, { kind: 'email.send', payload: { to: SUBJECT }, draft: 'Hi Dana, the numbers.' });
    const other = await enqueuePendingAction(T, { kind: 'email.send', payload: { to: ['sam@example.com'] }, draft: 'Hi Sam.' });
    await eraseActionQueueSubject(T, SUBJECT);
    const a = await getPendingAction(T, mine.actionId);
    expect(a).toMatchObject({ status: 'rejected', draft: ERASED_VALUE, payload: {} });
    expect(a!.erasedAt).toBeDefined();
    expect(await getPendingAction(T, other.actionId)).toMatchObject({ status: 'pending', draft: 'Hi Sam.' });
  });

  it('3. reaches an action through the subject\'s commitment (the assistant\'s source linker)', async () => {
    const T = tenant();
    const { commitment } = await upsertCommitmentBySource(T, {
      owner: { kind: 'email', address: SUBJECT },
      description: 'Dana sends the deck',
      source: { kind: 'manual', externalId: 'm-1', contentHash: contentHashOf('m-1'), capturedAt: new Date().toISOString() },
    });
    const linked = await enqueuePendingAction(T, { kind: 'nudge', payload: { to: 'me@example.com' }, draft: 'Chase the deck', sourceCommitmentId: commitment.commitmentId });
    const exported = await exportActionQueueSubject(T, SUBJECT);
    expect((exported.assistantActions as Array<{ roles: string[] }>)[0]!.roles).toEqual(['commitment-owner']);
    await eraseActionQueueSubject(T, SUBJECT);
    expect(await getPendingAction(T, linked.actionId)).toMatchObject({ status: 'rejected', draft: ERASED_VALUE });
  });

  it('4. cancels a ticket\'s drafted support replies (the service-desk hop)', async () => {
    const T = tenant();
    const reply = await enqueuePendingAction(T, { kind: 'servicedesk.reply', payload: { ticketId: 'tkt-1' }, draft: 'Sorry Dana, refund sent.', reason: 'Support reply to "Dana\'s refund"' });
    const elsewhere = await enqueuePendingAction(T, { kind: 'servicedesk.reply', payload: { ticketId: 'tkt-2' }, draft: 'Other ticket.' });
    expect(await eraseServiceDeskReplyDrafts(T, 'tkt-1')).toBeGreaterThanOrEqual(1);
    expect(await getPendingAction(T, reply.actionId)).toMatchObject({ status: 'rejected', draft: ERASED_VALUE, reason: ERASED_VALUE });
    expect(await getPendingAction(T, elsewhere.actionId)).toMatchObject({ status: 'pending', draft: 'Other ticket.' });
  });

  it('5. a malformed commitment fails alone: the other rows are still erased, and the erasure reports the failure', async () => {
    const T = tenant();
    const commitments = new DurableCollection<Record<string, unknown>>('assistant:commitment', (c) => String(c.commitmentId), undefined, (c) => String(c.tenantId));
    // An owner whose address is not a string makes the subject match throw for THIS row only.
    await commitments.put({ commitmentId: 'cmt:bad', tenantId: T, owner: { kind: 'email', address: 42 }, description: 'x', status: 'open', confidence: 1, source: { kind: 'manual', externalId: 'bad', contentHash: 'h', capturedAt: new Date().toISOString() }, createdAt: '', updatedAt: '' });
    const { commitment } = await upsertCommitmentBySource(T, {
      owner: { kind: 'email', address: SUBJECT },
      description: 'Dana reviews the plan',
      source: { kind: 'manual', externalId: 'm-2', contentHash: contentHashOf('m-2'), capturedAt: new Date().toISOString() },
    });
    const linked = await enqueuePendingAction(T, { kind: 'nudge', payload: {}, draft: 'Chase the plan', sourceCommitmentId: commitment.commitmentId });
    const addressed = await enqueuePendingAction(T, { kind: 'email.send', payload: { to: SUBJECT }, draft: 'Hi Dana.' });
    await expect(eraseActionQueueSubject(T, SUBJECT)).rejects.toThrow();
    expect(await getPendingAction(T, linked.actionId), 'the good commitment still links its action').toMatchObject({ status: 'rejected', draft: ERASED_VALUE });
    expect(await getPendingAction(T, addressed.actionId)).toMatchObject({ status: 'rejected', draft: ERASED_VALUE });
    await expect(exportActionQueueSubject(T, SUBJECT), 'the export does not drop the bad row silently').rejects.toThrow();
  });
});
