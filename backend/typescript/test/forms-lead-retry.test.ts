/**
 * ADR 0330 correction 2026-12-15 — a captured lead whose CRM write failed is tried
 * again until it lands.
 *
 * The defect: `crm/formsSubmissionSink.ts` recorded `contact_create_failed` on the
 * submission and nothing ever read it back. A store fault at the wrong second lost the
 * lead to CRM for good, with no way to send it again.
 *
 * Every case captures through `recordSubmission` with the sinks the app registers at
 * boot, makes the real contact store fail, and then runs the real sweep (or the route).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';

const events = vi.hoisted(() => [] as Array<{ type: string; payload: Record<string, unknown> }>);
vi.mock('../src/host/hostEventDispatcher.js', async (orig) => {
  const real = await orig<typeof import('../src/host/hostEventDispatcher.js')>();
  return { ...real, emitHostEvent: async (e: Parameters<typeof real.emitHostEvent>[0]) => { events.push({ type: e.type, payload: e.payload as Record<string, unknown> }); await real.emitHostEvent(e); } };
});

import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createWorkspace, createMember } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { runTimerSweepPasses } from '../src/host/timerSweepPasses.js';
import { createForm, deleteSubmission, getSubmission, recordSubmission, setFormStatus, updateForm, validateValues, type FormDef, type Submission } from '../src/features/forms/formsService.js';
import { MAX_SINK_ATTEMPTS, wakeSinkRetryBy } from '../src/features/forms/submissionSinks.js';
import { sweepSinkRetries } from '../src/features/forms/sinkRetry.js';
import { eraseFormsSubject } from '../src/features/forms/erasure.js';
import { createContact, findContactByEmail, getContact, listContacts, updateContact } from '../src/features/crm/contactsService.js';
import { resolveContactIdByIdentifier } from '../src/features/crm/contactIdentityService.js';
import { eraseCrmSubject, ERASED_VALUE, exportCrmSubject } from '../src/features/crm/erasure.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { listTickets } from '../src/features/service-desk/tickets.js';
import { getConsent } from '../src/features/consent/consentService.js';

let server: http.Server;
let BASE = '';
let ws = '';
let editor = '';
let viewer = '';

const FIELDS = [
  { key: 'name', label: 'Name', type: 'text', required: true },
  { key: 'email', label: 'Email', type: 'email', required: false },
  { key: 'news', label: 'Email me news', type: 'checkbox', required: false },
];
const DAY = 86_400_000;

/** The store fault: a write to the named collection fails, or runs `during` first. */
const fault: { name: string; during?: () => Promise<void> } = { name: '' };

const seat = async (principalId: string, roles: string[]): Promise<string> => {
  const user = await upsertFromPrincipal({ tenantId: ws, principalId, source: 'oidc' });
  await createMember({ tenantId: ws, orgId: ws, subject: user.userId, displayName: principalId, roles });
  const now = Math.floor(Date.now() / 1000);
  return `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: ws, tier: 'user', userId: user.userId, personalTenant: `ws:home-${principalId}`, iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
};

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'forms', 'service-desk', 'crm', 'email', 'consent']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
  ws = (await createWorkspace({ name: 'Lead retry', ownerSubject: 'oidc:lr-owner' })).tenantId;
  editor = await seat('oidc:lr-editor', ['editor']);
  viewer = await seat('oidc:lr-viewer', ['viewer']);
  const faulty = async (collection: DurableCollection<unknown>): Promise<void> => {
    if (fault.name === '' || Reflect.get(collection, 'name') !== fault.name) return;
    if (!fault.during) throw new Error('store down');
    const act = fault.during;
    fault.name = ''; delete fault.during;
    await act();
  };
  // A contact with a caller-given id is inserted with a compare-and-swap, the rest with `put`.
  const { put, compareAndSwap } = DurableCollection.prototype;
  vi.spyOn(DurableCollection.prototype, 'put').mockImplementation(async function (this: DurableCollection<unknown>, item: unknown) {
    await faulty(this);
    return put.call(this, item);
  });
  vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(async function (this: DurableCollection<unknown>, expected: unknown, next: unknown) {
    await faulty(this);
    return compareAndSwap.call(this, expected, next);
  });
}, 120_000);
afterAll(async () => { vi.restoreAllMocks(); await new Promise<void>((res) => server.close(() => res())); });
beforeEach(() => { events.length = 0; wakeSinkRetryBy(0); });
afterEach(() => { fault.name = ''; delete fault.during; });

async function publishedForm(extra: Record<string, unknown> = {}): Promise<FormDef> {
  const form = await createForm({ tenantId: ws, orgId: ws, title: 'Contact', fields: FIELDS, createToContact: true, createdBy: 'own', ...extra });
  return (await setFormStatus(ws, ws, form.formId, 'published'))!;
}
/** Capture a lead while the contact store is down. */
async function failedLead(form: FormDef, values: Record<string, unknown>): Promise<string> {
  fault.name = 'crm:contact';
  const sub = await recordSubmission(form, validateValues(form, values), {});
  fault.name = '';
  return sub.submissionId;
}
const rowOf = (form: FormDef, id: string): Promise<Submission | null> => getSubmission(ws, ws, form.formId, id);
const raw = new DurableCollection<Submission>('forms:submission', (s) => s.submissionId, undefined, (s) => s.tenantId);
const created = (): string[] => events.filter((e) => e.type === 'host.crm.contact.created').map((e) => String(e.payload.contactId ?? e.payload.entityId ?? e.payload.id));
/** Run the sweep as if `ms` had passed. */
const later = (ms: number): Promise<number> => { wakeSinkRetryBy(0); return sweepSinkRetries(Date.now() + ms); };
async function retry(form: FormDef, id: string, cookie: string): Promise<{ status: number; body: { delivered?: boolean; submission?: Submission; details?: { reason?: string } } }> {
  const res = await fetch(`${BASE}/host/openwop-app/forms/orgs/${encodeURIComponent(ws)}/forms/${encodeURIComponent(form.formId)}/submissions/${encodeURIComponent(id)}/retry-contact`, { method: 'POST', headers: { 'content-type': 'application/json', cookie } });
  return { status: res.status, body: await res.json() as { delivered?: boolean } };
}

describe('a failed lead is retried', () => {
  it('lands once: one contact, one event, its email opt-in, and no second ticket or submission event', async () => {
    const form = await publishedForm({ emailOptInField: 'news', createTicket: true });
    const id = await failedLead(form, { name: 'Ann', email: 'ann@lead.test', news: true });
    expect(await rowOf(form, id)).toMatchObject({ error: 'contact_create_failed', sinkRetry: { sinkId: 'crm-contact', attempts: 1 } });
    expect(await findContactByEmail(ws, 'ann@lead.test', {})).toBeNull();

    expect(await later(0)).toBe(0); // not due yet
    expect(await later(61_000)).toBe(1);
    const row = await rowOf(form, id);
    expect(row).toMatchObject({ contactCreated: true });
    expect(row?.error).toBeUndefined();
    expect(row?.sinkRetry).toBeUndefined();
    const contact = await findContactByEmail(ws, 'ann@lead.test', {});
    expect(contact?.contactId).toBe(row?.contactId);
    // The consent sink had no contact to write to at capture.
    expect((await getConsent(ws, row!.contactId!))?.categories['marketing.email']).toBe(true);

    expect(await later(DAY)).toBe(0); // nothing left to do
    expect((await listContacts(ws)).filter((c) => c.email === 'ann@lead.test')).toHaveLength(1);
    expect(created()).toHaveLength(1);
    expect(events.filter((e) => e.type === 'host.forms.submission.created')).toHaveLength(1);
    expect((await listTickets(ws, ws)).filter((t) => JSON.stringify(t).includes(id))).toHaveLength(1);
  });

  it('is picked up by the timer tick the app already runs', async () => {
    const form = await publishedForm();
    const id = await failedLead(form, { name: 'Tick', email: 'tick@lead.test' });
    const row = (await raw.get(id))!;
    await raw.put({ ...row, sinkRetry: { ...row.sinkRetry!, nextAt: new Date(Date.now() - 1_000).toISOString() } });
    wakeSinkRetryBy(0);
    runTimerSweepPasses();
    await vi.waitFor(async () => { expect((await rowOf(form, id))?.contactId).toBeTruthy(); });
  });

  it('a lead this process knows of is retried without scanning the store', async () => {
    const form = await publishedForm();
    await later(0); // the scan that is due; the next one is ten minutes off
    const id = await failedLead(form, { name: 'Known', email: 'known@lead.test' });
    const scan = vi.spyOn(DurableCollection.prototype, 'listContainingText');
    const scans = (): number => scan.mock.calls.filter(([text]) => text === 'sinkRetry').length;
    try {
      // Still down: the failed attempt is remembered too, for five minutes later.
      fault.name = 'crm:contact';
      await sweepSinkRetries(Date.now() + 61_000);
      expect((await rowOf(form, id))?.sinkRetry?.attempts).toBe(2);
      fault.name = '';
      await sweepSinkRetries(Date.now() + 62_000 + 5 * 60_000);
      expect((await rowOf(form, id))?.contactId).toBeTruthy();
      expect(scans()).toBe(0);
      // The scan that finds leads it does not know of still comes at ten minutes.
      await sweepSinkRetries(Date.now() + 11 * 60_000);
      expect(scans()).toBe(1);
    } finally { scan.mockRestore(); }
  });

  it('a process that died between the capture and the CRM write leaves a lead the sweep finds', async () => {
    const form = await publishedForm();
    const id = await failedLead(form, { name: 'Crash', email: 'crash@lead.test' });
    const { error: _never, ...row } = (await raw.get(id))!;
    await raw.put({ ...row, sinkRetry: { sinkId: 'crm-contact', attempts: 0, nextAt: new Date(Date.now() + 120_000).toISOString() } });
    expect(await later(121_000)).toBe(1);
    expect((await rowOf(form, id))?.contactId).toBeTruthy();
  });

  it('a contact row whose index write failed is made whole, not adopted half-built', async () => {
    const form = await publishedForm();
    fault.name = 'cdp:contact-ident';
    const { submissionId: id } = await recordSubmission(form, validateValues(form, { name: 'Ida', email: 'ida@lead.test' }), {});
    fault.name = '';
    expect((await listContacts(ws)).filter((c) => c.email === 'ida@lead.test')).toEqual([]);
    expect(await later(61_000)).toBe(1);
    expect((await findContactByEmail(ws, 'ida@lead.test', {}))?.contactId).toBe((await rowOf(form, id))?.contactId);
    expect(created()).toHaveLength(1);
  });

  it('two attempts at one contact id: the one that fails never takes the other one down', async () => {
    const input = { tenantId: ws, contactId: 'crm:form-overlap', name: 'Ola', email: 'ola@lead.test' };
    // The second attempt finishes while the first is about to write its row; after that, every index write fails.
    fault.name = 'crm:contact';
    fault.during = async () => { await createContact(input); fault.name = 'cdp:contact-ident'; };
    expect((await createContact(input)).contactId).toBe(input.contactId);
    fault.name = '';
    expect((await findContactByEmail(ws, input.email, {}))?.contactId).toBe(input.contactId);
    expect(created()).toEqual([input.contactId]);
    await expect(createContact({ tenantId: ws, name: 'Copy', email: input.email })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('a failed attempt leaves a row that changed since it was written', async () => {
    const input = { tenantId: ws, contactId: 'crm:form-edited', name: 'Pia', email: 'pia@lead.test' };
    fault.name = 'cdp:contact-ident';
    fault.during = async () => { await updateContact(input.contactId, { name: 'Pia Edited' }); throw new Error('store down'); };
    await expect(createContact(input)).rejects.toThrow('store down');
    expect((await getContact(input.contactId))?.name).toBe('Pia Edited');
    expect((await findContactByEmail(ws, input.email, {}))?.contactId).toBe(input.contactId);
    await expect(createContact({ tenantId: ws, name: 'Copy', email: input.email })).rejects.toMatchObject({ httpStatus: 409 });
  });

  it('attaches to a contact that appeared in the meantime', async () => {
    const form = await publishedForm();
    const id = await failedLead(form, { name: 'Ben', email: 'ben@lead.test' });
    const existing = await createContact({ tenantId: ws, name: 'Ben B', email: 'ben@lead.test' });
    expect(await later(61_000)).toBe(1);
    expect((await rowOf(form, id))?.contactId).toBe(existing.contactId);
    expect((await rowOf(form, id))?.contactCreated).toBeUndefined();
    expect((await getContact(existing.contactId))?.name).toBe('Ben B');
  });

  it('a failure that cannot pass is never retried', async () => {
    const form = await publishedForm({ fields: [{ key: 'msg', label: 'Message', type: 'text', required: true }] });
    const { submissionId: id } = await recordSubmission(form, validateValues(form, { msg: 'hi' }), {});
    const row = await rowOf(form, id);
    expect(row?.error).toBe('no_contact_fields');
    expect(row?.sinkRetry).toBeUndefined();
    expect(await later(DAY)).toBe(0);
    expect((await retry(form, id, editor)).body.details?.reason).toBe('not_retryable');
  });
});

describe('a retry never records a consent the visitor was not asked for', () => {
  it.each(['sweep', 'button'] as const)('a box that became the email opt-in after the capture (%s)', async (via) => {
    const form = await publishedForm(); // `news` is an ordinary checkbox when this visitor ticks it
    const email = `asked-${via}@lead.test`;
    const id = await failedLead(form, { name: 'Una', email, news: true });
    expect((await raw.get(id))?.optIn).toBeUndefined();
    expect((await updateForm(ws, ws, form.formId, { emailOptInField: 'news' }))?.emailOptInField).toBe('news');
    if (via === 'sweep') expect(await later(61_000)).toBe(1);
    else expect((await retry(form, id, editor)).body.delivered).toBe(true);
    const contact = await findContactByEmail(ws, email, {});
    expect(contact?.contactId).toBe((await rowOf(form, id))?.contactId);
    expect(contact).not.toBeNull();
    expect(await getConsent(ws, contact!.contactId)).toBeNull();
  });
});

describe('after the last automatic attempt a person decides', () => {
  it('stops at the limit, then a writer (never a reader) can send it', async () => {
    const form = await publishedForm();
    const id = await failedLead(form, { name: 'Cal', email: 'cal@lead.test' });
    fault.name = 'crm:contact';
    let made = 0;
    for (let i = 1; i <= MAX_SINK_ATTEMPTS + 2; i += 1) made += await later(i * DAY);
    expect(made).toBe(MAX_SINK_ATTEMPTS - 1); // the first was the capture
    const row = await rowOf(form, id);
    expect(row?.error).toBe('contact_create_failed');
    expect(row?.sinkRetry).toEqual({ sinkId: 'crm-contact', attempts: MAX_SINK_ATTEMPTS });

    expect((await retry(form, id, viewer)).status).toBe(403);
    const still = await retry(form, id, editor);
    expect(still.status).toBe(200);
    expect(still.body.delivered).toBe(false);
    expect((await rowOf(form, id))?.sinkRetry?.nextAt).toBeUndefined();

    fault.name = '';
    const ok = await retry(form, id, editor);
    expect(ok.body).toMatchObject({ delivered: true });
    expect(ok.body.submission?.error).toBeUndefined();
    expect((await retry(form, id, editor)).body.delivered).toBe(true); // a second click changes nothing
    expect((await listContacts(ws)).filter((c) => c.email === 'cal@lead.test')).toHaveLength(1);
    expect(created()).toHaveLength(1);
  });

  it('a failure recorded before retries existed is left alone by the sweep and can be sent by hand', async () => {
    const form = await publishedForm();
    const id = await failedLead(form, { name: 'Old', email: 'old@lead.test' });
    const { sinkRetry: _none, ...legacy } = (await raw.get(id))!;
    await raw.put(legacy);
    expect(await later(DAY)).toBe(0);
    expect((await retry(form, id, editor)).body.delivered).toBe(true);
  });
});

describe('a process that died after the contact row and before its index entry', () => {
  const indexed = (email: string): Promise<string | null> => resolveContactIdByIdentifier(ws, 'email', email, {});
  /** Run `start` until its index write, which never returns: no cleanup code runs. */
  async function dieAtTheIndex(start: () => Promise<unknown>, email: string): Promise<string> {
    let died = false;
    fault.name = 'cdp:contact-ident';
    fault.during = () => new Promise<void>(() => { died = true; });
    void start();
    await vi.waitFor(() => { expect(died).toBe(true); });
    const row = (await listContacts(ws)).find((c) => c.email === email);
    expect(row, 'the contact row must be there, or this proves nothing').toBeTruthy();
    expect(await indexed(email)).toBeNull();
    return row!.contactId;
  }
  const capture = (form: FormDef, email: string) => () => recordSubmission(form, validateValues(form, { name: 'Dia', email }), {});

  it('the retry writes the missing index entry, and announces nothing twice', async () => {
    const form = await publishedForm();
    const email = 'half@lead.test';
    const contactId = await dieAtTheIndex(capture(form, email), email);
    expect(await later(121_000)).toBe(1);
    expect(await indexed(email)).toBe(contactId);
    const mine = (await raw.listForTenantIndexed(ws)).filter((s) => s.values.email === email);
    expect(mine.map((s) => [s.contactId, s.sinkRetry])).toEqual([[contactId, undefined]]);
    expect((await listContacts(ws)).filter((c) => c.email === email)).toHaveLength(1);
    expect(created().length).toBeLessThanOrEqual(1);
  });

  it('a person who changes the address while the index is completed keeps the change', async () => {
    const input = { tenantId: ws, contactId: 'crm:form-half-edited', name: 'Eli', email: 'eli@lead.test' };
    await dieAtTheIndex(() => createContact(input), input.email);
    fault.name = 'cdp:contact-ident';
    fault.during = async () => { await updateContact(input.contactId, { name: 'Eli Edited', email: 'eli-new@lead.test' }); };
    await createContact(input);
    expect(await getContact(input.contactId)).toMatchObject({ name: 'Eli Edited', email: 'eli-new@lead.test' });
    expect(await indexed('eli-new@lead.test')).toBe(input.contactId);
    expect(await indexed(input.email), 'the old address must not lead to this contact').toBeNull();
  });

  it('an entry that another live contact holds is left alone', async () => {
    const input = { tenantId: ws, contactId: 'crm:form-half-taken', name: 'Flo', email: 'flo@lead.test', phone: '+15550107777' };
    const other = await createContact({ tenantId: ws, name: 'Flo Two', phone: input.phone });
    await dieAtTheIndex(() => createContact(input), input.email);
    await createContact(input);
    expect(await indexed(input.email)).toBe(input.contactId);
    expect(await resolveContactIdByIdentifier(ws, 'phone', input.phone, {})).toBe(other.contactId);
  });

  it('erasing and exporting by email find the contact even when no retry ever ran', async () => {
    const form = await publishedForm();
    const email = 'lost@lead.test';
    const contactId = await dieAtTheIndex(capture(form, email), email);
    const bystander = await createContact({ tenantId: ws, name: 'Gil', email: 'gil@lead.test' });
    expect((await exportCrmSubject(ws, email)).contact).toMatchObject([{ contactId }]);
    expect((await eraseSubject(ws, 'Lost@Lead.test')).failed).toBe(0);
    const row = await getContact(contactId);
    expect(row?.name).toBe(ERASED_VALUE);
    expect(row?.email).toBeUndefined();
    expect((await getContact(bystander.contactId))?.name).toBe('Gil');
    expect(await later(DAY)).toBe(0);
  });

  it('an index entry written while the erasure runs goes too', async () => {
    const input = { tenantId: ws, contactId: 'crm:form-half-erased', name: 'Hal', email: 'hal@lead.test' };
    await dieAtTheIndex(() => createContact(input), input.email);
    // The retry completes the index just before the erasure clears the contact.
    let entry: string | null = null;
    fault.name = 'crm:contact';
    fault.during = async () => { await createContact(input); entry = await indexed(input.email); };
    await eraseCrmSubject(ws, input.contactId);
    expect(entry, 'the entry must have been written in the middle').toBe(input.contactId);
    expect((await getContact(input.contactId))?.name).toBe(ERASED_VALUE);
    expect(await indexed(input.email)).toBeNull();
  });
});

describe('a batch of retries', () => {
  it('an attempt that starts late in a slow sweep still holds its whole lease', async () => {
    const form = await publishedForm();
    const ids = [await failedLead(form, { name: 'One', email: 'one@lead.test' }), await failedLead(form, { name: 'Two', email: 'two@lead.test' })];
    const realNow = Date.now.bind(Date);
    let skew = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
    let heldFor: number[] = [];
    try {
      fault.name = 'crm:contact';
      fault.during = async () => {
        skew = 5 * 60_000; // the first contact write takes five minutes
        fault.name = 'crm:contact';
        fault.during = async () => {
          const waiting = (await Promise.all(ids.map((id) => rowOf(form, id)))).filter((r) => r && !r.contactId);
          heldFor = waiting.map((r) => Date.parse(r!.sinkRetry!.nextAt!) - (Date.now() + 61_000));
        };
      };
      expect(await later(61_000)).toBe(2);
    } finally { clock.mockRestore(); }
    expect(heldFor).toHaveLength(1);
    expect(heldFor[0]).toBeGreaterThan(60_000);
  });
});

describe('a lead that was deleted or erased does not come back', () => {
  it('between attempts', async () => {
    const form = await publishedForm();
    const gone = await failedLead(form, { name: 'Dee', email: 'dee@lead.test' });
    const erased = await failedLead(form, { name: 'Eve', email: 'eve@lead.test' });
    expect(await deleteSubmission(ws, ws, form.formId, gone)).toBe(true);
    await eraseFormsSubject(ws, 'eve@lead.test');
    expect((await rowOf(form, erased))?.sinkRetry).toBeUndefined();
    expect(await later(DAY)).toBe(0);
    expect(await findContactByEmail(ws, 'dee@lead.test', {})).toBeNull();
    expect(await findContactByEmail(ws, 'eve@lead.test', {})).toBeNull();
    expect((await retry(form, erased, editor)).body.details?.reason).toBe('submission_erased');
  });

  it('while an attempt is writing the contact', async () => {
    const form = await publishedForm();
    for (const [email, act] of [
      ['fay@lead.test', (id: string) => deleteSubmission(ws, ws, form.formId, id)],
      ['gus@lead.test', () => eraseFormsSubject(ws, 'gus@lead.test')],
    ] as Array<[string, (id: string) => Promise<unknown>]>) {
      const id = await failedLead(form, { name: 'Mid', email });
      fault.name = 'crm:contact';
      fault.during = async () => { await act(id); };
      await later(61_000);
      expect(await findContactByEmail(ws, email, {}), email).toBeNull();
      expect((await listContacts(ws)).filter((c) => c.email === email), email).toEqual([]);
    }
  });
});

describe('ADR 1323 D1 — a value from the link is never who the lead is', () => {
  it('a hidden field keyed like a name or company stays on the submission and never reaches the contact', async () => {
    const form = await publishedForm({ fields: [
      { key: 'email', label: 'Email', type: 'email', required: true },
      { key: 'name', label: 'Name', type: 'hidden', required: false, hidden: { param: 'who' } },
      { key: 'company', label: 'Company', type: 'hidden', required: false, hidden: { value: 'Spring fair' } },
    ] });
    const sub = await recordSubmission(form, validateValues(form, { email: 'kim@lead.test', name: 'Mallory Admin' }), {});
    expect(sub.values).toEqual({ email: 'kim@lead.test', name: 'Mallory Admin', company: 'Spring fair' });
    const contact = await findContactByEmail(ws, 'kim@lead.test', {});
    expect(contact?.contactId).toBe(sub.contactId);
    expect([contact?.name, contact?.company ?? null]).toEqual(['kim@lead.test', null]);
  });
});
