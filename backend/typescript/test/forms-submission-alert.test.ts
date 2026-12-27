/**
 * unique-kill: backend/typescript/src/features/forms/submissionAlert.ts — a submission alert sent for a form that did not opt in, carrying submitted values, or broadcast to the tenant
 *
 * Campaign Studio FRM-11 (part) — a form that opted in tells its creator when a
 * response arrives.
 *
 * Sabotages (each run, each red): the alert on for a form that did not opt in reds
 * 1 and 2; a random notification id reds 1; submitted values copied into the
 * notification reds 1; the access check removed reds 4; the alert addressed to
 * nobody (a tenant broadcast) reds 1, 2 and 3.
 *
 * ADR 0330 addition A1 (cases 5–6): the people a form names are each told once, even
 * after a retry; one without access, or who muted `form.submitted`, gets nothing; the
 * email copy is asked for only when the form says so, and names no answer. Sabotage:
 * skip the per-person access check (reds 5); ignore the mute (reds 5); always ask for
 * email (reds 6). Case 7: past 20 emails a form's hour stops asking for email, the 21st
 * says so, and a retry keeps its slot (sabotage: no cap reds 7). Case 8: erasing a person
 * takes them off every alert list, and export names those forms. Case 9: an edit saved
 * while that erasure runs is kept (sabotage: read the form, then `forms.put` the copy
 * without compare-and-swap, reds 9).
 *
 * Not witnessed by a break: case 3's "held alerts nobody" rests on the capture
 * service not running sinks for a held row (existing behaviour, tested in
 * `adr0850-forms-capture-boundary`), and case 2's repeat is stopped by the
 * capture's own client key before the sink, so the stable id is a second guard.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { DurableCollection, initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { ensureNotificationEmitterInstalled } from '../src/bootstrap/notifications.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { createForm, updateForm, recordSubmission, releaseSubmission, getForm, eraseFormDefinitionsSubject, exportFormDefinitionsSubject, type FormDef } from '../src/features/forms/formsService.js';
import { registerSubmissionAlertSink, submissionAlertId, recipientAlertId, alertEmailStatus, FORM_SUBMITTED_TYPE } from '../src/features/forms/submissionAlert.js';
import { setEmailApprovalPref } from '../src/host/emailApprovalDelivery.js';
import { setNotificationMuteResolver } from '../src/host/notificationPolicy.js';
import { runSubmissionSinks } from '../src/features/forms/submissionSinks.js';
import { renderTransactional } from '../src/host/transactionalEmail.js';
import { FORM_RESPONSE_NOTICE_KIND, type FormResponseNoticeData } from '../src/host/formResponseNoticeTemplates.js';

let store: Storage;
let tenantId = '';
let orgId = '';
const OWNER = 'user:frm11-owner';
const SALES = 'user:frm11-sales';
const QUIET = 'user:frm11-quiet';
const GONE = 'user:frm11-gone';
const FIELDS = [{ key: 'email', label: 'Email', type: 'email', required: true }, { key: 'note', label: 'Note', type: 'text', required: false }];
const SECRET = 'lead-secret-7731';

beforeAll(async () => {
  store = await openStorage('memory://');
  initHostExtPersistence(store);
  ensureNotificationEmitterInstalled(store);
  registerSubmissionAlertSink();
  tenantId = (await createWorkspace({ name: 'FRM-11', ownerSubject: 'oidc:frm11' })).tenantId;
  orgId = (await createOrg({ tenantId, createdBy: OWNER, name: 'Leads', ownerSubject: OWNER })).orgId;
  await createMember({ tenantId, orgId, subject: OWNER, displayName: 'Owner', roles: ['editor'] });
  await createMember({ tenantId, orgId, subject: SALES, displayName: 'Sales', roles: ['viewer'] });
  await createMember({ tenantId, orgId, subject: QUIET, displayName: 'Quiet', roles: ['viewer'] });
});
afterAll(async () => { __resetHostExtPersistence(); await store.close(); });

const form = (over: { alert?: boolean; createdBy?: string } = {}): Promise<FormDef> =>
  createForm({ tenantId, orgId, title: 'Demo request', fields: FIELDS, createdBy: over.createdBy ?? OWNER, ...(over.alert === undefined ? {} : { alertOnSubmission: over.alert }) });
const inbox = (who: string) => store.listNotifications({ tenantId, recipientUserId: who });
const alertsFor = async (who: string, formId: string) => (await inbox(who)).filter((n) => n.type === FORM_SUBMITTED_TYPE && (n.metadata as { formId?: string } | undefined)?.formId === formId);
const submit = (f: FormDef, key?: string, flagged?: 'burst') => recordSubmission(f, { email: 'lead@example.test', note: SECRET }, {}, key, flagged);

describe('FRM-11 — form response alert', () => {
  it('1. off by default; on, the creator gets one addressed notification with no submitted values', async () => {
    const quiet = await form();
    expect(quiet.alertOnSubmission).toBeUndefined();
    await submit(quiet);
    expect(await alertsFor(OWNER, quiet.formId)).toHaveLength(0);

    const loud = await form({ alert: true });
    expect(loud.alertOnSubmission).toBe(true);
    const sub = await submit(loud);
    const got = await alertsFor(OWNER, loud.formId);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      notificationId: submissionAlertId(tenantId, sub.submissionId), recipientUserId: OWNER, type: 'form.submitted',
      title: 'New response: Demo request', actionUrl: `/forms/${encodeURIComponent(loud.formId)}`,
      metadata: { kind: 'forms.submission', formId: loud.formId, submissionId: sub.submissionId, orgId },
    });
    const text = JSON.stringify(got[0]);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('lead@example.test');
    // Addressed: another person's inbox does not hold it.
    expect(await alertsFor('user:someone-else', loud.formId)).toHaveLength(0);
  });

  it('2. a repeated capture of the same submission alerts once; the switch can be turned off again', async () => {
    const f = await form({ alert: true });
    await submit(f, 'same-click');
    await submit(f, 'same-click');
    expect(await alertsFor(OWNER, f.formId)).toHaveLength(1);
    await submit(f, 'another');
    expect(await alertsFor(OWNER, f.formId)).toHaveLength(2);
    const off = await updateForm(tenantId, orgId, f.formId, { alertOnSubmission: false });
    expect(off?.alertOnSubmission).toBeUndefined();
    await submit((await getForm(tenantId, orgId, f.formId))!, 'after-off');
    expect(await alertsFor(OWNER, f.formId)).toHaveLength(2);
  });

  it('3. a held submission alerts nobody until a person releases it', async () => {
    const f = await form({ alert: true });
    const held = await submit(f, 'held-one', 'burst');
    expect(held.flagged).toBe('burst');
    expect(await alertsFor(OWNER, f.formId)).toHaveLength(0);
    const out = await releaseSubmission(f, held.submissionId, OWNER);
    expect(out?.released).toBe(true);
    expect(await alertsFor(OWNER, f.formId)).toHaveLength(1);
  });

  it('4. a creator who can no longer read the workspace gets nothing', async () => {
    const f = await form({ alert: true, createdBy: GONE }); // never a member of this org
    await submit(f);
    expect(await alertsFor(GONE, f.formId)).toHaveLength(0);
    expect((await store.listNotifications({ tenantId })).filter((n) => (n.metadata as { formId?: string } | undefined)?.formId === f.formId)).toHaveLength(0);
  });

  it('5. A1: each named person is told once, even after a retry; no access or a mute means nothing', async () => {
    setNotificationMuteResolver(async (_t, userId, ctx) => userId === QUIET && ctx.type === FORM_SUBMITTED_TYPE);
    try {
      const f = await createForm({ tenantId, orgId, title: 'Team alert', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertUserIds: [SALES, GONE, QUIET, SALES] });
      expect(f.alertUserIds).toEqual([SALES, GONE, QUIET]); // once each
      const sub = await submit(f, 'team-1');
      await runSubmissionSinks(f, { ...sub }); // a retry of the sinks
      const sales = await alertsFor(SALES, f.formId);
      expect(sales).toHaveLength(1);
      expect(sales[0]!.notificationId).toBe(recipientAlertId(f, sub.submissionId, SALES));
      expect(await alertsFor(GONE, f.formId)).toHaveLength(0); // not a member
      expect(await alertsFor(QUIET, f.formId)).toHaveLength(0); // muted the type
      expect(await alertsFor(OWNER, f.formId)).toHaveLength(0); // a list replaces the creator
      expect(JSON.stringify(sales[0])).not.toContain(SECRET);
    } finally {
      setNotificationMuteResolver(async () => false);
    }
  });

  it('6. A1: the email copy is asked for only when the form says so, and names the form, never an answer', async () => {
    const plain = await createForm({ tenantId, orgId, title: 'No mail', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true });
    await submit(plain, 'plain-1');
    expect((await alertsFor(OWNER, plain.formId))[0]!.metadata).not.toHaveProperty('email');
    const mailed = await createForm({ tenantId, orgId, title: 'Mail me', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertEmail: true });
    await submit(mailed, 'mail-1');
    expect((await alertsFor(OWNER, mailed.formId))[0]!.metadata).toMatchObject({ email: true, formTitle: 'Mail me' });
    const mail = renderTransactional<FormResponseNoticeData>(FORM_RESPONSE_NOTICE_KIND, { formTitle: 'Mail me', formUrl: 'https://app.example/forms/f1' });
    expect(mail.subject).toBe('New response: Mail me');
    expect(mail.text).toContain('https://app.example/forms/f1');
    expect(mail.text).not.toContain(SECRET);
  });

  it('6b. A1: a form tells at most ten people; the eleventh is refused, and ten is fine', async () => {
    const ids = Array.from({ length: 11 }, (_, n) => `user:frm11-many-${n}`);
    await expect(createForm({ tenantId, orgId, title: 'Too many', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertUserIds: ids })).rejects.toMatchObject({ details: { field: 'alertUserIds', reason: 'too_many' } });
    const ok = await createForm({ tenantId, orgId, title: 'Ten', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertUserIds: ids.slice(0, 10) });
    expect(ok.alertUserIds).toHaveLength(10);
    await expect(updateForm(tenantId, orgId, ok.formId, { alertUserIds: ids })).rejects.toMatchObject({ details: { field: 'alertUserIds', reason: 'too_many' } });
  });

  it('7. A1: at most 20 response emails per form and hour; the 21st says so; a retry keeps its slot', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-23T10:05:00Z')); // one hour for all 22
    try {
    const f = await createForm({ tenantId, orgId, title: 'Busy', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertEmail: true });
    const subs = [];
    for (let i = 0; i < 22; i += 1) subs.push(await submit(f, `busy-${i}`));
    const meta = async () => new Map((await alertsFor(OWNER, f.formId)).map((n) => [(n.metadata as { submissionId: string }).submissionId, n.metadata as { email?: boolean; emailLast?: boolean }]));
    let m = await meta();
    expect(subs.slice(0, 20).every((x) => m.get(x.submissionId)?.email === true && !m.get(x.submissionId)?.emailLast)).toBe(true);
    expect(m.get(subs[20]!.submissionId)).toMatchObject({ email: true, emailLast: true });
    expect(m.get(subs[21]!.submissionId)).not.toHaveProperty('email');
    expect(m.size).toBe(22); // every response still has its in-app notice
    // A retried submission keeps its slot and takes no new one: 25 retries of one
    // response leave room for the next.
    const g = await createForm({ tenantId, orgId, title: 'Retried', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertEmail: true });
    const first = await submit(g, 'retried-1');
    for (let i = 0; i < 25; i += 1) await runSubmissionSinks(g, { ...first });
    const second = await submit(g, 'retried-2');
    m = new Map((await alertsFor(OWNER, g.formId)).map((n) => [(n.metadata as { submissionId: string }).submissionId, n.metadata as { email?: boolean }]));
    expect(m.get(second.submissionId)?.email).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('8. A1: erasing a person takes them off every alert list; export lists those forms; the page sees email off', async () => {
    const f = await createForm({ tenantId, orgId, title: 'Erase me', fields: FIELDS, createdBy: OWNER, alertOnSubmission: true, alertEmail: true, alertUserIds: [SALES, QUIET] });
    await setEmailApprovalPref({ tenantId, userId: SALES, email: 'sales@example.test', enabled: true });
    expect(await alertEmailStatus(f)).toEqual([{ userId: SALES, emailOn: true }, { userId: QUIET, emailOn: false }]);
    expect((await exportFormDefinitionsSubject(tenantId, QUIET)).formAlerts).toEqual(expect.arrayContaining([{ formId: f.formId, orgId, title: 'Erase me', alertEmail: true }]));
    const report = await eraseFormDefinitionsSubject(tenantId, QUIET);
    expect(report.rowsTouched).toBeGreaterThanOrEqual(1);
    expect((await getForm(tenantId, orgId, f.formId))!.alertUserIds).toEqual([SALES]);
    expect((await exportFormDefinitionsSubject(tenantId, QUIET)).formAlerts).toBeUndefined();
  });

  it('9. A1: an edit saved while the erasure runs is kept (the alert list is rewritten by compare-and-swap)', async () => {
    // GONE also created the form, so the creator is re-attributed first and the alert
    // rewrite must re-read the row; the edit lands right after that read, once.
    // (The hook waits for that state: the creator's own CAS can re-read the row too.)
    const f = await createForm({ tenantId, orgId, title: 'Before', fields: FIELDS, createdBy: GONE, alertOnSubmission: true, alertUserIds: [SALES, GONE] });
    const realGet = DurableCollection.prototype.get;
    let fired = false;
    const spy = vi.spyOn(DurableCollection.prototype, 'get').mockImplementation(async function (this: DurableCollection<unknown>, id: string) {
      const row = await realGet.call(this, id) as FormDef | null;
      // Only between the creator's re-attribution and the alert-list rewrite.
      if (!fired && id === f.formId && row && row.createdBy !== GONE && row.alertUserIds?.includes(GONE)) {
        fired = true;
        await updateForm(tenantId, orgId, f.formId, { title: 'Edited meanwhile' });
      }
      return row;
    });
    try {
      await eraseFormDefinitionsSubject(tenantId, GONE);
    } finally { spy.mockRestore(); }
    const after = (await getForm(tenantId, orgId, f.formId))!;
    expect([fired, after.title, after.alertUserIds, after.createdBy === GONE]).toEqual([true, 'Edited meanwhile', [SALES], false]);
  });
});
