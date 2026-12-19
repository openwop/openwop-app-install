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
 * Not witnessed by a break: case 3's "held alerts nobody" rests on the capture
 * service not running sinks for a held row (existing behaviour, tested in
 * `adr0850-forms-capture-boundary`), and case 2's repeat is stopped by the
 * capture's own client key before the sink, so the stable id is a second guard.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openStorage } from '../src/storage/index.js';
import type { Storage } from '../src/storage/storage.js';
import { initHostExtPersistence, __resetHostExtPersistence } from '../src/host/hostExtPersistence.js';
import { ensureNotificationEmitterInstalled } from '../src/bootstrap/notifications.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { createForm, updateForm, recordSubmission, releaseSubmission, getForm, type FormDef } from '../src/features/forms/formsService.js';
import { registerSubmissionAlertSink, submissionAlertId, FORM_SUBMITTED_TYPE } from '../src/features/forms/submissionAlert.js';

let store: Storage;
let tenantId = '';
let orgId = '';
const OWNER = 'user:frm11-owner';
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
});
