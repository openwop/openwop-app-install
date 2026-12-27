/**
 * Forms feature (ADR 0017) — ROUTE-level harness. Boots the real app and drives:
 * the authed org-scoped builder (RBAC write/read), the PUBLIC unauthed render +
 * submit, honeypot QUARANTINE, required-field validation, submission → CRM contact
 * (contactId set via crmService), the suppressed/erased sink markers, the public
 * refusals (draft, size caps, per-form cap), toggle-off 404, and cross-tenant IDOR.
 * Role tiers (viewer 403 vs writer) are witnessed in adr0850-forms-capture-boundary
 * D1/D3, not here.
 *
 * Sabotage-witnessed (grade-tests w8, probes w8g1-fr-*): unregistering the feature or its
 * surface, serving a draft, widening the 20k/5k caps, dropping the suppressed/erased/
 * crm-off sink decisions, delivering a held row to the sinks, skipping the 50k cap,
 * an off-by-one cursor, exempting the submit path from the IP limiter, and ignoring the
 * toggle each turn a case red. ("is registered as a backend feature" was cut: every
 * route case here reddens when forms is unregistered — probe fr-registered.)
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { addSuppression } from '../src/features/crm/suppressionService.js';
import { getContact, updateContact } from '../src/features/crm/contactsService.js';
import { deleteSubject } from '../src/features/consent/consentService.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true'; // mint authenticated users (ADR 0026)
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'forms', 'cms', 'crm' /* ADR 0892: CRM is opt-in */]) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

/** The response fields these cases read. */
type Row = { submissionId: string; contactId?: string; error?: string; flagged?: string; values: Record<string, string | number | boolean> };
type Body = {
  orgId?: string; formId?: string; tenantId?: string; status?: string; ok?: boolean; submissionId?: string;
  forms?: Array<{ formId: string }>; fields?: unknown[]; honeypotField?: string;
  submissions?: Row[]; flaggedCount?: number; nextCursor?: string | null;
  message?: string; linkUrl?: string; submitMessage?: string; endings?: Array<{ when: unknown; message: string; linkUrl?: string }>; details?: { reason?: string; field?: string };
  pageId?: string; displays?: Array<Record<string, unknown>>;
};
interface Res { status: number; body: Body }
function client(initialCookie = '') {
  let cookie = initialCookie;
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const h = res.headers as { getSetCookie?: () => string[] };
    const sc = typeof h.getSetCookie === 'function' ? h.getSetCookie() : [];
    for (const c of sc) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
    const out = res.status === 204 ? {} : ((await res.json().catch(() => ({}))) as Body);
    return { status: res.status, body: out };
  };
  return {
    get: (p: string) => call('GET', p),
    post: (p: string, b?: unknown) => call('POST', p, b),
    patch: (p: string, b?: unknown) => call('PATCH', p, b),
    del: (p: string) => call('DELETE', p),
  };
}
// public (unauthenticated) calls — no cookie
const pub = client();

let n = 0;
async function ownerWithOrg(): Promise<{ owner: ReturnType<typeof client>; orgId: string }> {
  // ADR 0026: mint an authenticated user via the env-gated auth test seam.
  const owner = client();
  const su = await owner.post('/host/openwop-app/test/login', { email: `forms-${Date.now()}-${n++}@acme.test` });
  expect(su.status, JSON.stringify(su.body)).toBe(201);
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { owner, orgId: org.body.orgId! };
}
const enableForms = async (status: 'on' | 'off'): Promise<void> => {
  const d = getToggleDefault('forms'); if (d) await saveConfig({ ...d, status }, 'test');
};
const CONTACT_FORM = {
  title: 'Contact us',
  createToContact: true,
  fields: [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'email', label: 'Email', type: 'email', required: true },
  ],
};

describe('Forms: authed org-scoped builder (RBAC)', () => {
  it('advertises the ctx.features.forms surface at /.well-known/openwop (ADR 0014)', async () => {
    // ADR 0812 P3c-0 — the v1 document's `hostExtensions.featureSurfaces` list retired
    // with major 1; the surface registry it was derived from + the v2 `forms` record replace it.
    const { registeredFeatureSurfaceIds } = await import('../src/host/featureSurfaces.js');
    expect(registeredFeatureSurfaceIds()).toContain('forms');
    const res = await fetch(`${BASE}/.well-known/openwop`, { headers: { 'OpenWOP-Version': '2' } });
    expect(res.status).toBe(200);
    const disco = (await res.json()) as { forms?: { status?: string } };
    expect(disco.forms?.status, 'the v2 forms family record').toBeTruthy();
  });

  it('owner creates a draft, lists, reads, and publishes', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const created = await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.status).toBe('draft');
    const formId = created.body.formId;

    const list = await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms`);
    expect(list.body.forms!.some((f) => f.formId === formId)).toBe(true);

    const pubd = await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${formId}/status`, { status: 'published' });
    expect(pubd.status).toBe(200);
    expect(pubd.body.status).toBe('published');
  });
});

describe('Forms: public render + submit', () => {
  it('renders a published form publicly (no auth) but not a draft', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const draft = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    // draft → public 404
    expect((await pub.get(`/host/openwop-app/public-forms/${draft.formId}`)).status).toBe(404);
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${draft.formId}/status`, { status: 'published' });
    const render = await pub.get(`/host/openwop-app/public-forms/${draft.formId}`);
    expect(render.status).toBe(200);
    expect(render.body.fields).toHaveLength(2);
    expect(render.body.honeypotField).toBe('_hp_ref');
  });

  it('ADR 0951 D2: the public render carries a field\'s sensitivity, so the page stays unrecorded', async () => {
    // The renderer's data-owx-sensitivity (and so the replay refusal) depends on
    // this key surviving the public projection; the frontend test stubs fetch.
    // Sabotage-witnessed: stripping `sensitivity` from the public GET's fields turns this red.
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, {
      ...CONTACT_FORM,
      fields: [...CONTACT_FORM.fields, { key: 'condition', label: 'Condition', type: 'text', required: false, sensitivity: 'health' }],
    })).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    const render = await pub.get(`/host/openwop-app/public-forms/${form.formId}`);
    expect(render.status).toBe(200);
    const fields = render.body.fields as Array<{ key: string; sensitivity?: string }>;
    expect(fields.find((f) => f.key === 'condition')?.sensitivity).toBe('health');
    expect(fields.find((f) => f.key === 'name')).not.toHaveProperty('sensitivity');
  });

  it('submit creates a CRM contact (contactId set via crmService)', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });

    const sub = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Lead', email: 'lead@x.com' } });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    expect(sub.body.ok).toBe(true);

    const subs = await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`);
    expect(subs.body.submissions).toHaveLength(1);
    expect(subs.body.submissions![0]!.contactId).toMatch(/^crm:/); // routed through createContact
    expect(subs.body.submissions![0]!.values.email).toBe('lead@x.com');
  });

  // Campaign Studio FRM-05 / CRM-01 — a form's new contact says where it came from,
  // and an anonymous resubmit is no authority over an existing contact's source.
  it('a form-created contact carries the visit\'s source; a later submit from the same address does not rewrite it', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    const submit = (utm: Record<string, string>) => pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Lead', email: 'lead-source@x.com' }, utm });

    expect((await submit({ utm_source: 'google', utm_medium: 'cpc' })).status).toBe(201);
    const first = (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`)).body.submissions!;
    const contactId = first[0]!.contactId!;
    expect(contactId).toMatch(/^crm:form-/);
    expect((await getContact(contactId))?.leadSource).toBe('google / cpc');

    expect((await submit({ utm_source: 'facebook', utm_medium: 'paid' })).status).toBe(201);
    const both = (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`)).body.submissions!;
    expect(both.map((r) => r.contactId)).toEqual([contactId, contactId]); // attached, not a second contact
    expect((await getContact(contactId))?.leadSource).toBe('google / cpc');
  });

  // ADR 1323 D5 (FRM-05) — a form's map fills a NEW contact (phone and custom fields
  // included); an EXISTING contact is never written by an anonymous post, and instead
  // shows "This person sent new details", which a person accepts or dismisses.
  it('ADR 1323 D5: the map fills a new contact; an existing one is untouched and gets suggestions to accept or dismiss', async () => {
    const { owner, orgId } = await ownerWithOrg();
    type Any = Record<string, unknown>;
    const body = (r: Res): Any => r.body as unknown as Any;
    const field = async (key: string, type: string, options?: string[]): Promise<string> => {
      const r = await owner.post('/host/openwop-app/crm/fields', { key, label: key, type, ...(options ? { options } : {}) });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return body(r).defId as string;
    };
    await field('plan', 'enum', ['basic', 'pro']);
    await field('visits', 'number');
    const budgetDef = await field('budget', 'string');
    const fields = [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'email', label: 'Email', type: 'email', required: true },
      { key: 'mobile', label: 'Mobile', type: 'tel', required: false },
      { key: 'plan', label: 'Plan', type: 'select', options: ['basic', 'pro'], required: false },
      { key: 'visits', label: 'Visits', type: 'number', required: false },
      { key: 'budget', label: 'Budget', type: 'text', required: false },
      { key: 'agree', label: 'Agree', type: 'checkbox', required: false },
      { key: 'src', label: 'Source', type: 'hidden', required: false, hidden: { value: 'spring' } },
    ];
    const contactMap = [
      { field: 'name', to: 'name' }, { field: 'email', to: 'email' }, { field: 'mobile', to: 'phone' },
      { field: 'plan', to: 'custom:plan' }, { field: 'visits', to: 'custom:visits' }, { field: 'budget', to: 'custom:budget' },
    ];
    const forms = `/host/openwop-app/forms/orgs/${orgId}/forms`;
    // Refused at save: a field the contact field cannot take, a contact field that does
    // not exist, a question that cannot be a phone.
    for (const [bad, reason] of [
      [{ field: 'agree', to: 'custom:budget' }, 'custom_kind'],
      [{ field: 'budget', to: 'custom:nope' }, 'custom_unknown'],
      [{ field: 'visits', to: 'phone' }, 'kind'],
      [{ field: 'src', to: 'name' }, 'hidden_identity'], // anyone can change a link
    ] as const) {
      const r = await owner.post(forms, { ...CONTACT_FORM, fields, contactMap: [bad] });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body.details?.reason).toBe(reason);
    }
    const form = (await owner.post(forms, { ...CONTACT_FORM, fields, contactMap })).body;
    expect(form.formId, JSON.stringify(form)).toBeTruthy();
    await owner.patch(`${forms}/${form.formId}/status`, { status: 'published' });
    const submit = (values: Any) => pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values });
    const rows = async (): Promise<Array<Row & { contactMapDropped?: string[] }>> => (await owner.get(`${forms}/${form.formId}/submissions`)).body.submissions! as Array<Row & { contactMapDropped?: string[] }>;

    // A NEW contact gets every mapped value.
    const made = await submit({ name: 'Ada', email: 'ada-map@x.com', mobile: '+15551234567', plan: 'pro', visits: '3', budget: '5k' }); // a browser posts a number as text
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const contactId = (await rows())[0]!.contactId!;
    const created = (await getContact(contactId))!;
    expect(created.phone).toBe('+15551234567');
    expect(created.customFields).toEqual({ plan: 'pro', visits: 3, budget: '5k' });

    // An EXISTING contact is byte-identical after an anonymous post with new details.
    const before = JSON.stringify(await getContact(contactId));
    expect((await submit({ name: 'Ada', email: 'ada-map@x.com', mobile: '+15559876543', plan: 'basic', visits: '3' })).status).toBe(201);
    expect(JSON.stringify(await getContact(contactId))).toBe(before);

    // ... and its page lists what is new: the phone and the plan, not what it already holds.
    const sugUrl = `/host/openwop-app/crm/contacts/${contactId}/form-suggestions`;
    type Sug = { submissionId: string; formTitle: string; contactVersion: string; values: Array<{ to: string; label: string; value: unknown; current?: unknown }> };
    const sugs = async (): Promise<Sug[]> => { const r = await owner.get(sugUrl); expect(r.status, JSON.stringify(r.body)).toBe(200); return body(r).suggestions as Sug[]; };
    const first = await sugs();
    expect(first).toHaveLength(1);
    expect(first[0]!.formTitle).toBe('Contact us');
    expect(first[0]!.values.map((v) => [v.to, v.label, v.value, v.current])).toEqual([
      ['phone', 'Mobile', '+15559876543', '+15551234567'],
      ['custom:plan', 'Plan', 'basic', 'pro'],
    ]);
    // An anonymous caller cannot read or accept them.
    expect((await pub.get(sugUrl)).status).not.toBe(200);
    expect((await pub.post(sugUrl, { submissionId: first[0]!.submissionId, contactVersion: first[0]!.contactVersion })).status).not.toBe(200);
    // ADR 1106 D4: with forms off (as in a build without it), neither route runs forms code.
    await enableForms('off');
    const offRead = await owner.get(sugUrl);
    expect(offRead.status, JSON.stringify(offRead.body)).toBe(200);
    expect(body(offRead).suggestions).toEqual([]);
    expect((await owner.post(sugUrl, { submissionId: first[0]!.submissionId, contactVersion: first[0]!.contactVersion, values: ['phone'] })).status).toBe(404);
    expect((await getContact(contactId))!.phone).toBe('+15551234567');
    await enableForms('on');
    // An accept must name the version it was shown.
    const unversioned = await owner.post(sugUrl, { submissionId: first[0]!.submissionId, values: ['phone'] });
    expect(unversioned.status).toBe(400);
    expect(unversioned.body.details?.field).toBe('contactVersion');

    // Accept one value: only it changes.
    const accepted = await owner.post(sugUrl, { submissionId: first[0]!.submissionId, contactVersion: first[0]!.contactVersion, values: ['phone'] });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect((await getContact(contactId))!.phone).toBe('+15559876543');
    expect((await getContact(contactId))!.customFields.plan).toBe('pro');
    const left = await sugs();
    expect(left[0]!.values.map((v) => v.to)).toEqual(['custom:plan']);
    // A value no longer new is refused as stale, never written, even at the current version.
    const stale = await owner.post(sugUrl, { submissionId: first[0]!.submissionId, contactVersion: left[0]!.contactVersion, values: ['phone'] });
    expect(stale.status).toBe(409);
    expect(stale.body.details?.reason).toBe('suggestion_stale');
    // The page that loaded `first` is behind the accept above: refused, nothing written.
    const behind = await owner.post(sugUrl, { submissionId: first[0]!.submissionId, contactVersion: first[0]!.contactVersion, values: ['custom:plan'] });
    expect(behind.status).toBe(409);
    expect(behind.body.details?.reason).toBe('suggestion_stale');
    expect((await getContact(contactId))!.customFields.plan).toBe('pro');
    // A colleague sets the plan to a THIRD value after `left` was read. The old
    // suggestion still differs from it, so only the version catches the edit: the
    // click is refused and the colleague's value stays (review of #7567).
    const shown = (await sugs())[0]!;
    await updateContact(contactId, { customFields: { ...(await getContact(contactId))!.customFields, plan: 'team' } });
    const overwrite = await owner.post(sugUrl, { submissionId: shown.submissionId, contactVersion: shown.contactVersion, values: ['custom:plan'] });
    expect(overwrite.status, JSON.stringify(overwrite.body)).toBe(409);
    expect(overwrite.body.details?.reason).toBe('suggestion_stale');
    expect((await getContact(contactId))!.customFields.plan).toBe('team');

    // Dismiss: the suggestion goes, the contact does not change.
    const mid = JSON.stringify(await getContact(contactId));
    expect((await owner.post(sugUrl, { submissionId: first[0]!.submissionId, dismiss: true })).status).toBe(200);
    // Nothing is left: not this submission, and never the one that created the
    // contact, whose old phone now differs from the accepted one.
    const afterDismiss = await sugs();
    expect(afterDismiss, JSON.stringify(afterDismiss)).toEqual([]);
    expect(JSON.stringify(await getContact(contactId))).toBe(mid);

    // A definition deleted after save drops that one value at delivery, and the
    // submission (never the contact) says which.
    expect((await owner.del(`/host/openwop-app/crm/fields/${budgetDef}`)).status).toBeLessThan(300);
    expect((await submit({ name: 'Bo', email: 'bo-map@x.com', budget: '9k', visits: '1' })).status).toBe(201);
    const bo = (await rows()).find((r) => r.values.email === 'bo-map@x.com')!;
    expect(bo.contactMapDropped).toEqual(['budget']);
    expect((await getContact(bo.contactId!))!.customFields).toEqual({ visits: 1 });
  });

  // FRMWF-2 / ADR 0648 D2 — an anonymous public submit must NOT resurrect a
  // suppressed or DSAR-erased subject as a CRM contact. `createContact` consulted
  // neither store; a comment 300 lines below it says `crm:suppression` is retained
  // "ON PURPOSE (the address is the key)" so that exactly this check can be made —
  // and nothing on the create path called it. The eraser anonymizes the SUBMISSION;
  // the sink then re-created the CONTACT. This is the one place in the lane where an
  // unauthenticated actor could undo erasure. The check lives in the SINK, not in
  // `createContact`: an operator re-adding a contact by hand through the authenticated
  // route is allowed to; an anonymous form is not.
  it('FRMWF-2: a public submit from a SUPPRESSED address creates no contact, and says so as a marker', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    const tenantId: string = form.tenantId ?? (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}`)).body.tenantId!;
    expect(tenantId, 'the fixture must expose the tenant — otherwise the suppression is seeded nowhere').toBeTruthy();

    const email = 'erased-subject@x.com';
    await addSuppression(tenantId, email, 'manual', 'dsar:test', 'erased subject — must never be re-created by a public form');

    const sub = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Ghost', email } });
    // Capture-before-effect (ADR 0017): the SUBMISSION still lands with the same
    // shape as a clean one — refusing it would turn suppression into an oracle.
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    // …but the CONTACT must not exist, and the sink must say WHY as a marker, not a
    // throw (sink throws are swallowed by design, so a throw would be invisible).
    const rows = (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`)).body.submissions!;
    const mine = rows.find((r) => r.values.email === email);
    expect(mine, 'the submission row must exist').toBeTruthy();
    expect(mine?.contactId, 'a suppressed subject must NOT get a contact').toBeUndefined();
    expect(mine?.error).toBe('suppressed');
  });

  // FRMWF-6 / ADR 0648 D5 — the two refusals on the app's highest-volume
  // unauthenticated write path that had ZERO backend witnesses. The GET refusal
  // for a draft was tested; the POST's was INFERRED from it. And the 20 000-char
  // values cap + 5 000-char field cap were referenced by nothing in `test/` — the
  // frontend test literally calls its client mirror "the 5k SERVER mirror".
  it('FRMWF-6a: POST /submit to a DRAFT form is refused with the uniform 404', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    // NOT published. The read refusal is already witnessed; this is the WRITE.
    const sub = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Early', email: 'early@x.com' } });
    expect(sub.status).toBe(404);
    // Non-vacuity: publish it and the same submit lands.
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    expect((await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Early', email: 'early@x.com' } })).status).toBe(201);
  });

  it('FRMWF-6b: an over-long values body is refused (413), an over-long single field too (400)', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    // 20 001 chars across the bag → MAX_VALUES_CHARS (20 000) → 413.
    const big = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'x'.repeat(10_001), email: 'y'.repeat(10_000) } });
    expect(big.status, JSON.stringify(big.body).slice(0, 200)).toBe(413);
    // 5 001 chars in ONE field, bag under the total cap → MAX_FIELD_LEN (5 000) → 400.
    const longField = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'z'.repeat(5_001), email: 'ok@x.com' } });
    expect(longField.status, JSON.stringify(longField.body).slice(0, 200)).toBe(400);
    // Non-vacuity: a bag just under both caps lands.
    const fine = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'n'.repeat(4_999), email: 'fine@x.com' } });
    expect(fine.status).toBe(201);
  });

  // FRMCD-1 / ADR 0648 D2 (corrected) — the ERASURE arm, witnessed through the
  // REAL eraser. The first D2 witness seeded `addSuppression` by hand and claimed
  // "suppressed or DSAR-erased"; it could only see the suppression half, and that
  // half was all D2 closed. No erasure path writes a suppression row — the DSAR
  // fan-out only REDACTS an existing one — so a respondent who became a contact
  // and then filed a DSAR without ever unsubscribing was still re-created from an
  // anonymous submit. The predicate that exists for exactly this is
  // `isErasureTombstoned`, written BEFORE the fan-out. This drives `deleteSubject`,
  // the real entry, so the witness sees whatever the eraser actually leaves behind.
  it('FRMCD-1: a public submit from a DSAR-ERASED address creates no contact', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    const tenantId: string = form.tenantId ?? (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}`)).body.tenantId!;
    const email = 'Dsar.Subject@X.com';   // mixed case on purpose — the tombstone hashes the RAW key

    // Non-vacuity: they become a contact the normal way first.
    const first = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Before', email } });
    expect(first.status).toBe(201);
    const before = (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`)).body.submissions!
      .find((r) => r.values.email === email);
    expect(before?.contactId, 'the first submit must have created a contact, or the erasure below proves nothing').toBeTruthy();

    // The REAL DSAR — through the subject-erasure seam, not a hand-seeded row.
    await deleteSubject(tenantId, email);

    // Now the same address, from an anonymous write.
    const again = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'After', email } });
    expect(again.status, 'the SUBMISSION still lands — refusing it would make erasure an oracle').toBe(201);
    const rows = (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`)).body.submissions!;
    const after = rows.find((r) => r.values.name === 'After');
    expect(after, 'the second submission row must exist').toBeTruthy();
    expect(after?.contactId, 'an ERASED subject must NOT be re-created as a contact').toBeUndefined();
    expect(after?.error).toBe('erased');
  });

  it('crm toggled off: submission persists with no contactId and NO error — the sink skips silently (ADR 0330)', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    const crmDefault = getToggleDefault('crm');
    expect(crmDefault).toBeTruthy();
    await saveConfig({ ...crmDefault!, status: 'off' }, 'test');
    try {
      const sub = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Lead', email: 'lead-off@x.com' } });
      expect(sub.status, JSON.stringify(sub.body)).toBe(201);
      const subs = await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`);
      expect(subs.body.submissions).toHaveLength(1);
      expect(subs.body.submissions![0]!.contactId).toBeUndefined();
      expect(subs.body.submissions![0]!.error).toBeUndefined(); // a skip is not an error
    } finally {
      await saveConfig({ ...crmDefault!, status: 'on' }, 'test');
    }
  });

  /**
   * FORM-UX-1 (ADR 0584) — this test used to be named "drops a honeypot-filled
   * submission (silent 200, no row)" and asserted exactly that. It was the
   * tests-that-pin-defects shape: a respondent whose browser extension filled
   * the hidden decoy was told "Thanks — your submission was received", a funnel
   * step advanced, and the lead existed nowhere.
   *
   * The honest contract, pinned here in its three separable halves:
   *   1. the row IS stored, marked `flagged` — nothing is silently lost;
   *   2. the response is INDISTINGUISHABLE from a clean submit (201 + a real
   *      submissionId), which is a strictly better anti-oracle posture than the
   *      old 200-without-an-id it replaces;
   *   3. the operator can see the rate (`flaggedCount` on the inbox read).
   * A VALIDATION failure is unaffected: it is still a visible 400, because a
   * missing required field is the respondent's to fix.
   */
  it('QUARANTINES a honeypot-filled submission (stored + flagged + counted) and rejects a missing required field', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });

    const honeypot = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: 'Bot', email: 'b@x.com', _hp_ref: 'spam' } });
    expect(honeypot.status).toBe(201);
    expect(typeof honeypot.body.submissionId).toBe('string');
    const missing = await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { email: 'noname@x.com' } });
    expect(missing.status).toBe(400);

    const subs = await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions`);
    // The quarantined lead is recoverable by a human; the 400 recorded nothing.
    expect(subs.body.submissions).toHaveLength(1);
    expect(subs.body.submissions![0]!.flagged).toBe('honeypot');
    expect(subs.body.submissions![0]!.contactId).toBeUndefined(); // sinks did NOT run
    expect(subs.body.flaggedCount).toBe(1);
  });

  // GC-FRM-7/FORMS-1 (grade pass 2026-07-10) — the abuse ceiling: at the
  // 50k/form cap a further submit refuses HONESTLY (429; a capture primitive
  // must never silently drop a lead), and the cap never affects other forms.
  it('refuses a submit at the per-form cap (429) without touching other forms', async () => {
    const { __setSubmissionCountForTests, MAX_SUBMISSIONS_PER_FORM } = await import('../src/features/forms/formsService.js');
    const { owner, orgId } = await ownerWithOrg();
    const capped = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${capped.formId}/status`, { status: 'published' });
    const healthy = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, { ...CONTACT_FORM, title: 'Healthy' })).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${healthy.formId}/status`, { status: 'published' });

    const tenantId = capped.tenantId ?? (await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${capped.formId}`)).body.tenantId!;
    await __setSubmissionCountForTests(capped.formId!, tenantId, MAX_SUBMISSIONS_PER_FORM);
    const refused = await pub.post(`/host/openwop-app/public-forms/${capped.formId}/submit`, { values: { name: 'N', email: 'n@x.com' } });
    expect(refused.status, JSON.stringify(refused.body)).toBe(429);
    const ok = await pub.post(`/host/openwop-app/public-forms/${healthy.formId}/submit`, { values: { name: 'M', email: 'm@x.com' } });
    expect(ok.status).toBe(201);
  });

  // FORMS-3 — the paged inbox read: newest-first, `limit`/`before` cursor.
  it('paginates submissions with a stable before-cursor', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    for (let i = 0; i < 5; i++) {
      expect((await pub.post(`/host/openwop-app/public-forms/${form.formId}/submit`, { values: { name: `P${i}`, email: `p${i}@x.com` } })).status).toBe(201);
    }
    const page1 = await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions?limit=2`);
    expect(page1.body.submissions).toHaveLength(2);
    expect(page1.body.nextCursor).toBeTruthy();
    const page2 = await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions?limit=2&before=${encodeURIComponent(page1.body.nextCursor!)}`);
    expect(page2.body.submissions).toHaveLength(2);
    const ids1 = page1.body.submissions!.map((s) => s.submissionId);
    const ids2 = page2.body.submissions!.map((s) => s.submissionId);
    expect(ids1.some((id) => ids2.includes(id))).toBe(false); // disjoint pages
    expect((await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/submissions?limit=999`)).status).toBe(400);
  });

  // GC-FRM-5 — the public submit path must stay under the IP budget: it is
  // NOT on the SSE exemption list (asserted at the matcher seam — exhausting
  // the shared per-process limiter in-suite would be order-dependent).
  it('the public submit path is not SSE-exempt from the IP rate limit', async () => {
    const { __isSseExemptPathForTests } = await import('../src/middleware/rateLimit.js');
    expect(__isSseExemptPathForTests('/host/openwop-app/public-forms/form:abc/submit')).toBe(false);
    expect(__isSseExemptPathForTests('/host/openwop-app/channels/ch1/stream')).toBe(true); // the list still works
  });
});

// Campaign Studio FRM-03 — endings chosen by answer. Sabotage (each run, each red):
// the first ending always chosen; the last match winning; a hidden question's
// answer choosing an ending; the endings listed on the public GET; a non-https
// link or one with a login kept; an ending on a missing question kept; an empty
// message kept; a fields-only save not re-checking; `null` not clearing; the
// held reply differing from the clean one.
describe('Forms: endings chosen by answer (FRM-03)', () => {
  const QUIZ = {
    title: 'Fit check', createToContact: false, submitMessage: 'Thanks, we will be in touch.',
    fields: [
      { key: 'email', label: 'Email', type: 'email', required: true },
      { key: 'size', label: 'Team size', type: 'select', required: true, options: ['1-10', '11-50', '51+'] },
      { key: 'budget', label: 'Budget', type: 'text', required: false, when: { type: 'equals', left: 'fields.size', right: '51+' } },
    ],
    endings: [
      { when: { type: 'equals', left: 'fields.budget', right: 'high' }, message: 'Book a call with sales.', linkUrl: 'https://example.com/book?src=form' },
      { when: { type: 'equals', left: 'fields.size', right: '51+' }, message: 'An account manager will write to you.' },
      { when: { type: 'equals', left: 'fields.size', right: '1-10' }, message: '  Start with the free plan.  ', linkUrl: '' },
    ],
  };
  async function quiz(over: Record<string, unknown> = {}): Promise<{ owner: ReturnType<typeof client>; F: string; PUB: string }> {
    const { owner, orgId } = await ownerWithOrg();
    const made = await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, { ...QUIZ, ...over });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const F = `/host/openwop-app/forms/orgs/${orgId}/forms/${made.body.formId}`;
    await owner.patch(`${F}/status`, { status: 'published' });
    return { owner, F, PUB: `/host/openwop-app/public-forms/${made.body.formId}` };
  }
  const answer = async (PUB: string, values: Record<string, unknown>): Promise<Body> => {
    const r = await pub.post(`${PUB}/submit`, { values: { email: `a${n++}@lead.test`, ...values } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return r.body;
  };

  it('saves endings trimmed and normalised, and never lists them on the public form', async () => {
    const { owner, F, PUB } = await quiz();
    expect((await owner.get(F)).body.endings).toEqual([
      { when: { type: 'equals', left: 'fields.budget', right: 'high' }, message: 'Book a call with sales.', linkUrl: 'https://example.com/book?src=form' },
      { when: { type: 'equals', left: 'fields.size', right: '51+' }, message: 'An account manager will write to you.' },
      { when: { type: 'equals', left: 'fields.size', right: '1-10' }, message: 'Start with the free plan.' },
    ]);
    const shown = (await pub.get(PUB)).body;
    expect(shown.endings).toBeUndefined();
    expect(JSON.stringify(shown)).not.toContain('Book a call');
    expect(shown.submitMessage).toBe('Thanks, we will be in touch.');
  });

  it('a visitor gets the first ending their kept answers meet, else the form\'s own message', async () => {
    const { PUB } = await quiz();
    const top = await answer(PUB, { size: '51+', budget: 'high' });
    expect([top.message, top.linkUrl]).toEqual(['Book a call with sales.', 'https://example.com/book?src=form']);
    const second = await answer(PUB, { size: '51+', budget: 'low' });
    expect([second.message, second.linkUrl]).toEqual(['An account manager will write to you.', undefined]);
    const small = await answer(PUB, { size: '1-10' });
    expect([small.message, small.linkUrl]).toEqual(['Start with the free plan.', undefined]);
    const none = await answer(PUB, { size: '11-50' });
    expect([none.message, none.linkUrl]).toEqual(['Thanks, we will be in touch.', undefined]);
    // `budget` is asked only of 51+ teams: an answer posted for it by a small team
    // is not kept, so it cannot choose the sales ending.
    const smuggled = await answer(PUB, { size: '1-10', budget: 'high' });
    expect([smuggled.message, smuggled.linkUrl]).toEqual(['Start with the free plan.', undefined]);
  });

  it('a held submission gets the same shape of reply as a clean one', async () => {
    const { owner, F, PUB } = await quiz();
    const clean = await answer(PUB, { size: '51+', budget: 'high' });
    const held = await answer(PUB, { size: '51+', budget: 'high', [(await pub.get(PUB)).body.honeypotField!]: 'bot' });
    expect(Object.keys(held).sort()).toEqual(Object.keys(clean).sort());
    expect([held.message, held.linkUrl]).toEqual([clean.message, clean.linkUrl]);
    const rows = (await owner.get(`${F}/submissions?includeFlagged=true`)).body;
    expect(rows.flaggedCount).toBe(1);
  });

  it('refuses an ending that could never be right, naming it', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const make = (endings: unknown) => owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, { ...QUIZ, endings });
    const ok = { when: { type: 'equals', left: 'fields.size', right: '51+' }, message: 'Hi' };
    for (const [bad, reason] of [
      [{ ...ok, linkUrl: 'http://example.com/' }, 'ending_link_invalid'],
      [{ ...ok, linkUrl: 'javascript:alert(1)' }, 'ending_link_invalid'],
      [{ ...ok, linkUrl: '/thanks' }, 'ending_link_invalid'],
      [{ ...ok, linkUrl: 'https://user:pw@example.com/' }, 'ending_link_invalid'],
      [{ ...ok, linkUrl: `https://example.com/${'a'.repeat(2_000)}` }, 'ending_link_invalid'],
      [{ ...ok, message: '   ' }, 'ending_message_missing'],
      [{ ...ok, when: { type: 'equals', left: 'fields.gone', right: 'x' } }, 'field_missing'],
    ] as const) {
      const r = await make([bad]);
      expect([r.status, r.body.details?.reason], JSON.stringify(bad)).toEqual([400, reason]);
    }
    expect((await make([{ ...ok, when: { type: 'regex', left: 'fields.size', right: '.' } }])).status).toBe(400);
    expect((await make({ not: 'a list' })).status).toBe(400);
    expect((await make(Array.from({ length: 10 }, () => ok))).status).toBe(201);
    const tooMany = await make(Array.from({ length: 11 }, () => ok));
    expect([tooMany.status, tooMany.body.details?.reason]).toEqual([400, 'too_many_endings']);
  });

  it('a save keeps, replaces, clears and re-checks endings', async () => {
    const { owner, F, PUB } = await quiz();
    // A save that does not mention endings keeps them.
    expect((await owner.patch(F, { title: 'Renamed' })).body.endings).toHaveLength(3);
    // Removing a question an ending depends on is refused, and nothing is saved.
    const cut = await owner.patch(F, { fields: QUIZ.fields.slice(0, 2) });
    expect([cut.status, cut.body.details?.reason]).toEqual([400, 'field_missing']);
    expect((await owner.get(F)).body.fields).toHaveLength(3);
    // Removing it together with the ending is fine.
    const both = await owner.patch(F, { fields: QUIZ.fields.slice(0, 2), endings: QUIZ.endings.slice(1) });
    expect(both.status, JSON.stringify(both.body)).toBe(200);
    expect(both.body.endings).toHaveLength(2);
    expect((await answer(PUB, { size: '51+' })).message).toBe('An account manager will write to you.');
    // null and [] both clear; every visitor then gets the form's own message.
    expect((await owner.patch(F, { endings: null })).body.endings).toBeUndefined();
    expect((await answer(PUB, { size: '51+' })).message).toBe('Thanks, we will be in touch.');
    await owner.patch(F, { endings: QUIZ.endings.slice(1) });
    expect((await owner.patch(F, { endings: [] })).body.endings).toBeUndefined();
  });

  it('a form with no endings and no message of its own replies with neither', async () => {
    const { PUB } = await quiz({ endings: undefined, submitMessage: undefined });
    const r = await answer(PUB, { size: '51+' });
    expect(Object.keys(r).sort()).toEqual(['ok', 'submissionId']);
  });
});

// Campaign Studio FRM-10 (ADR-1324 P1) — forms that open over a page. Red when: an
// out-of-range rule is clamped instead of refused; a page of another org is accepted;
// a deleted page blocks a later save; a draft form, a switched-off display, another
// org's form or another page's display is served; the page list reaches a visitor.
describe('Forms: displays over a page (FRM-10)', () => {
  const pop = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ displayId: 'd1', enabled: true, as: 'popup', pages: { all: true }, trigger: { kind: 'delay', seconds: 15 }, ...over });
  const formsOf = (orgId: string): string => `/host/openwop-app/forms/orgs/${orgId}/forms`;
  const shownOn = async (orgId: string, page: string): Promise<unknown[]> => {
    const r = await pub.get(`/host/openwop-app/public-forms/displays?${new URLSearchParams({ org: orgId, page }).toString()}`);
    expect(r.status).toBe(200);
    return (r.body.displays ?? []).map((d) => d.displayId);
  };
  async function livePage(owner: ReturnType<typeof client>, orgId: string, slug: string): Promise<string> {
    const base = `/host/openwop-app/cms/orgs/${orgId}/pages`;
    const made = await owner.post(base, { title: slug, slug, sections: [] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    for (const step of ['submit', 'approve']) {
      const r = await owner.post(`${base}/${made.body.pageId}/${step}`, {});
      expect(r.status, `${step}: ${JSON.stringify(r.body)}`).toBe(200);
    }
    return made.body.pageId!;
  }

  it('refuses an invalid display with a typed reason, and stores a valid one with its defaults', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const stranger = await ownerWithOrg();
    const foreignPage = await livePage(stranger.owner, stranger.orgId, 'theirs');
    const make = (displays: unknown): Promise<Res> => owner.post(formsOf(orgId), { ...CONTACT_FORM, displays });
    const refused: Array<[unknown, string]> = [
      ['x', 'display_shape'],
      [[pop({ trigger: { kind: 'delay', seconds: 4 } })], 'display_number'],
      [[pop({ trigger: { kind: 'scroll', percent: 91 } })], 'display_number'],
      [[pop({ trigger: { kind: 'button', label: ' ' } })], 'display_label'],
      [[pop({ trigger: { kind: 'hover' } })], 'display_trigger'],
      [[pop({ as: 'takeover' })], 'display_kind'],
      [[pop({ audience: 'vip' })], 'display_audience'],
      [[pop({ everyDays: 0 })], 'display_number'],
      [[pop({ enabled: 'yes' })], 'display_shape'],
      [[pop({ pages: {} })], 'display_pages'],
      [[pop({ pages: { pageIds: [] } })], 'display_no_page'],
      [[pop({ pages: { pageIds: [foreignPage] } })], 'display_page_unknown'],
      [[pop(), pop()], 'display_id'],
      [Array.from({ length: 6 }, (_, i) => pop({ displayId: `d${i}` })), 'too_many_displays'],
    ];
    for (const [displays, reason] of refused) {
      const r = await make(displays);
      expect([r.status, r.body.details?.reason], JSON.stringify(displays)).toEqual([400, reason]);
    }
    const made = await make([pop()]);
    expect(made.body.displays).toEqual([{ ...pop(), audience: 'everyone', everyDays: 30 }]);
    const F = `${formsOf(orgId)}/${made.body.formId}`;
    expect((await owner.patch(F, { title: 'Renamed' })).body.displays, 'a save that does not name them keeps them').toHaveLength(1);
    expect((await owner.patch(F, { displays: null })).body.displays).toBeUndefined();
  });

  it('a page deleted later is ignored and never blocks a save', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const kept = await livePage(owner, orgId, 'kept');
    const gone = await livePage(owner, orgId, 'gone');
    const made = await owner.post(formsOf(orgId), { ...CONTACT_FORM, displays: [pop({ pages: { pageIds: [kept, gone] } })] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await owner.del(`/host/openwop-app/cms/orgs/${orgId}/pages/${gone}`)).status).toBeLessThan(300);
    const again = await owner.patch(`${formsOf(orgId)}/${made.body.formId}`, { displays: made.body.displays });
    expect([again.status, again.body.displays?.[0]?.pages]).toEqual([200, { pageIds: [kept] }]);
    // Its last page goes too: the display is switched off, and later saves still work.
    expect((await owner.del(`/host/openwop-app/cms/orgs/${orgId}/pages/${kept}`)).status).toBeLessThan(300);
    const F = `${formsOf(orgId)}/${made.body.formId}`;
    const off = await owner.patch(F, { displays: again.body.displays });
    expect([off.status, off.body.displays?.[0]?.enabled, off.body.displays?.[0]?.pages]).toEqual([200, false, { pageIds: [] }]);
    expect((await owner.patch(F, { displays: off.body.displays })).status).toBe(200);
  });

  it('serves a visitor only what may open on that page, and never which other pages', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const other = await ownerWithOrg();
    const home = await livePage(owner, orgId, 'home');
    const make = async (displays: unknown, publish = true): Promise<string> => {
      const made = await owner.post(formsOf(orgId), { ...CONTACT_FORM, displays });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      if (publish) expect((await owner.patch(`${formsOf(orgId)}/${made.body.formId}/status`, { status: 'published' })).status).toBe(200);
      return made.body.formId!;
    };
    const live = await make([pop({ displayId: 'home-only', pages: { pageIds: [home] } }), pop({ displayId: 'off', enabled: false })]);
    await make([pop({ displayId: 'everywhere', as: 'bar' })]);
    await make([pop({ displayId: 'draft-form' })], false);
    expect(await shownOn(orgId, 'home')).toEqual(expect.arrayContaining(['home-only', 'everywhere']));
    expect(await shownOn(orgId, 'home')).toHaveLength(2);
    expect(await shownOn(orgId, 'pricing')).toEqual(['everywhere']);
    expect(await shownOn(other.orgId, 'home'), 'another org').toEqual([]);
    expect(await shownOn('org:nobody', 'home'), 'an unknown org').toEqual([]);
    const raw = await pub.get(`/host/openwop-app/public-forms/displays?${new URLSearchParams({ org: orgId, page: 'home' }).toString()}`);
    expect(raw.body.displays?.find((d) => d.displayId === 'home-only')).toEqual({
      formId: live, formTitle: 'Contact us', displayId: 'home-only', as: 'popup', trigger: { kind: 'delay', seconds: 15 }, audience: 'everyone', everyDays: 30,
    });
    expect(JSON.stringify((await pub.get(`/host/openwop-app/public-forms/${live}`)).body), 'the form itself does not list them').not.toContain('home-only');
    expect((await pub.get('/host/openwop-app/public-forms/displays?page=home')).status).toBe(400);
    await enableForms('off');
    try { expect(await shownOn(orgId, 'home'), 'forms switched off').toEqual([]); } finally { await enableForms('on'); }
  });
});

describe('Forms: isolation + gating', () => {
  it('cross-tenant access to another org 404s (IDOR)', async () => {
    const a = await ownerWithOrg();
    const b = await ownerWithOrg(); // different tenant
    const r = await b.owner.get(`/host/openwop-app/forms/orgs/${a.orgId}/forms`);
    expect(r.status).toBe(404);
  });

  it('toggle off ⇒ authed + public both 404', async () => {
    const { owner, orgId } = await ownerWithOrg();
    const form = (await owner.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, CONTACT_FORM)).body;
    await owner.patch(`/host/openwop-app/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' });
    try {
      await enableForms('off');
      expect((await owner.get(`/host/openwop-app/forms/orgs/${orgId}/forms`)).status).toBe(404);
      expect((await pub.get(`/host/openwop-app/public-forms/${form.formId}`)).status).toBe(404);
    } finally {
      await enableForms('on');
    }
  });
});
