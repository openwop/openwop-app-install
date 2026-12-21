/**
 * A page test counts what its visitors go on to do (ADR 0236 / ADR 0949, correction
 * 2026-12-15).
 *
 * Every visitor here takes the real path, over the public routes: record a consent
 * choice, read the page with the visitor key (the server assigns the variant), send the
 * page view the page sends, then submit a form, pay an order, or click the main button.
 * The results are read from the two operator surfaces.
 *
 * Red when: a form submission or a paid order records no conversion for the visitor
 * (the defect: no page test could find a winner); the test's goal is ignored; one
 * visitor counts twice; someone who never saw the test, or who refused analytics,
 * counts; a click is stored as a conversion; or erasing a person by email leaves their
 * visit on the form's event, because they were already a contact, because the erasure ran
 * while the event was being written, or because its first run failed half-way.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createProduct, markAsPaid } from '../src/features/commerce/commerceService.js';
import { listConversions, type AnalyticsEvent } from '../src/features/analytics/analyticsService.js';
import { addDomain, invalidateHostCache, verifyDomain } from '../src/host/customDomains.js';
import { DurableCollection } from '../src/host/hostExtPersistence.js';
import { wakeSinkRetryBy } from '../src/features/forms/submissionSinks.js';
import { sweepSinkRetries } from '../src/features/forms/sinkRetry.js';
import { createContact, findContactByEmail } from '../src/features/crm/contactsService.js';
import { updateForm } from '../src/features/forms/formsService.js';
import { eraseFormsSubject } from '../src/features/forms/erasure.js';
import { eraseSubject } from '../src/host/subjectErasure.js';
import { CONVERSION_WINDOW_DAYS, tallyExperiment } from '../src/features/cms/experimentConversions.js';

// Campaign Studio EXP-01 — a plan locks only once the experiment says what it expects
// and why, so every fixture that locks one carries this.
const WHY = { hypothesis: 'A shorter hero lifts signups', rationale: { evidence: 'Most visitors leave before the form.', change: 'A shorter hero section.', audience: 'New visitors.' } } as const;

let BASE: string; let server: http.Server; let n = 0;

beforeAll(async () => {
  // These cases post the server-rendered form the instant it is rendered; the
  // timing signal (FRM-06, tested in frm06-form-timing-signal) is not under test here.
  process.env.OPENWOP_FORMS_MIN_FILL_MS = '0';
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_GEO_COUNTRY_HEADER; // unknown region: only a recorded yes allows
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'experiments', 'analytics', 'consent', 'forms', 'commerce', 'crm', 'custom-domains']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 300_000);
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Body {
  orgId?: string; pageId?: string; slug?: string; formId?: string; orderId?: string; subjectToken?: string; recorded?: boolean;
  experimentId?: string; experiment?: { experimentId: string; variant: string };
  arms?: Array<{ key: string; units: number; conversions: number }>;
  variants?: Array<{ key: string; sessions: number; conversions: number }>;
}
interface Res { status: number; body: Body }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Res> => {
    const res = await fetch(`${BASE}/host/openwop-app${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...extra }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m?.[1]) cookie = m[1]; }
    return { status: res.status, body: ((await res.json().catch(() => ({}))) ?? {}) as Body };
  };
  return {
    get: (p: string, h?: Record<string, string>) => call('GET', p, undefined, h),
    post: (p: string, b?: unknown) => call('POST', p, b ?? {}),
    patch: (p: string, b: unknown) => call('PATCH', p, b),
  };
}
const ok = (r: Res, status: number): Body => { expect(r.status, JSON.stringify(r.body)).toBe(status); return r.body; };
const ARMS = [{ key: 'control', ref: null, weight: 50 }, { key: 'b', ref: null, weight: 50 }];
const PLAN = { guardrails: [], baselineRate: 0.1, mde: 0.02, alpha: 0.05, power: 0.8, fdrQ: 0.05, minDays: 7, maxDays: 30 };

async function site() {
  const tenantId = `org:ptc-${Date.now()}-${n++}`;
  const owner = client();
  ok(await owner.post('/test/login', { email: `ptc-${n++}@acme.test`, tenantId }), 201);
  const orgId = ok(await owner.post('/orgs', { name: 'Tested Site' }), 201).orgId!;
  const form = ok(await owner.post(`/forms/orgs/${orgId}/forms`, { title: 'Sign up', createToContact: true, fields: [{ key: 'email', label: 'Email', type: 'email', required: true }] }), 201);
  ok(await owner.patch(`/forms/orgs/${orgId}/forms/${form.formId}/status`, { status: 'published' }), 200);
  const page = ok(await owner.post(`/cms/orgs/${orgId}/pages`, { title: `Landing ${n}`, sections: [{ type: 'hero', data: { heading: 'Hi' } }, { type: 'form', data: { formId: form.formId } }] }), 201);
  const slug = ok(await owner.post(`/cms/orgs/${orgId}/pages/${page.pageId}/publish`), 200).slug!;
  const product = await createProduct({ tenantId, orgId, createdBy: 'u', type: 'digital', name: 'Course', price: 40, currency: 'USD' });
  return { tenantId, orgId, owner, pageId: page.pageId!, slug, formId: form.formId!, productId: product.productId };
}
type Site = Awaited<ReturnType<typeof site>>;

/** A request to a custom domain: `fetch` cannot set Host. */
function onHost(method: string, path: string, host: string, body?: string): Promise<{ status: number; body: string }> {
  const at = new URL(BASE);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: at.hostname, port: at.port, method, path,
      headers: { host, origin: `https://${host}`, ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) } : {}) },
    }, (res) => { let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b })); });
    req.on('error', reject);
    req.end(body);
  });
}

const pub = client();
interface Visitor { sessionKey: string; consentToken?: string; experiment?: { id: string; variant: string } }
/** A visitor who answered the banner with yes. */
async function visitor(s: Site): Promise<Visitor> {
  const g = ok(await pub.post(`/public-consent/${s.orgId}`, { categories: { analytics: true } }), 201);
  return { sessionKey: `vk-ptc-${n++}`, consentToken: g.subjectToken! };
}
/** What the front page does on load: read the page with the key, then one page view. */
async function open(s: Site, v: Visitor): Promise<void> {
  const page = ok(await pub.get(`/public/${s.orgId}/pages/${s.slug}?vk=${v.sessionKey}`, v.consentToken ? { 'x-openwop-consent-token': v.consentToken } : {}), 200);
  if (page.experiment) v.experiment = { id: page.experiment.experimentId, variant: page.experiment.variant };
  await pub.post(`/public-analytics/${s.orgId}/collect`, { type: 'pageview', path: `/p/${s.slug}`, ...v });
}
const who = ({ sessionKey, consentToken }: Visitor) => ({ sessionKey, ...(consentToken ? { consentToken } : {}) });
const submit = async (s: Site, v: Visitor) => ok(await pub.post(`/public-forms/${s.formId}/submit`, { values: { email: `v-${n++}@x.test` }, utm: { utm_campaign: 'aug' }, ...who(v) }), 201);
async function buy(s: Site, v: Visitor): Promise<void> {
  const o = ok(await pub.post(`/public-store/${s.orgId}/checkout`, { email: `b-${n++}@x.test`, lines: [{ productId: s.productId, quantity: 1 }], visitorKey: v.sessionKey, consentToken: v.consentToken }), 201);
  await markAsPaid(s.tenantId, s.orgId, o.orderId!, `pi_${n++}`, { actor: 'webhook' });
}
const clickCta = async (s: Site, v: Visitor) => ok(await pub.post(`/public-analytics/${s.orgId}/collect`, { type: 'event', name: 'cta.clicked', ...v }), 201);

/** One visitor per behaviour. Three of them convert, each in a different way. */
async function traffic(s: Site): Promise<void> {
  const formFan = await visitor(s); await open(s, formFan); await submit(s, formFan); await submit(s, formFan);
  const buyer = await visitor(s); await open(s, buyer); await buy(s, buyer);
  const clicker = await visitor(s); await open(s, clicker); await clickCta(s, clicker); await clickCta(s, clicker);
  const looker = await visitor(s); await open(s, looker);
  const stranger = await visitor(s); await submit(s, stranger); // never opened the tested page
  const refuser: Visitor = { sessionKey: `vk-no-${n++}` }; await open(s, refuser); await submit(s, refuser);
  expect(refuser.experiment).toBeUndefined();
}

describe('page test conversions', () => {
  it.each([
    ['conversion', 2],
    ['form.submitted', 1],
    ['commerce.order.paid', 1],
    ['cta.clicked', 1],
    ['newsletter', 0],
  ])('a Decide test with goal "%s" counts %i of its four visitors', async (name, expected) => {
    const s = await site();
    const x = `/experiments/orgs/${s.orgId}/experiments`;
    const id = ok(await s.owner.post(x, { name: 'Hero', ...WHY, surface: { kind: 'cms.page', ref: s.pageId }, arms: ARMS }), 201).experiment!.experimentId;
    ok(await s.owner.post(`${x}/${encodeURIComponent(id)}/lock`, { plan: { ...PLAN, primaryMetric: { kind: 'conversion', name } } }), 200);
    ok(await s.owner.post(`${x}/${encodeURIComponent(id)}/launch`), 200);
    await traffic(s);
    const arms = ok(await s.owner.get(`${x}/${encodeURIComponent(id)}/results`), 200).arms!;
    expect(arms.reduce((a, b) => a + b.units, 0)).toBe(4);
    expect(arms.reduce((a, b) => a + b.conversions, 0)).toBe(expected);
  });

  it('the page editor\'s own test, which has no goal, counts a form and an order, in the arm each visitor saw', async () => {
    const s = await site();
    const x = `/cms/orgs/${s.orgId}/pages/${s.pageId}/experiments`;
    const id = ok(await s.owner.post(x, { name: 'Hero', variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId: null, weight: 50 }] }), 201).experimentId!;
    ok(await s.owner.post(`${x}/${encodeURIComponent(id)}/start`), 200);
    const v = await visitor(s); await open(s, v); await submit(s, v);
    const first = ok(await s.owner.get(`${x}/${encodeURIComponent(id)}/results`), 200).variants!;
    expect(first.filter((a) => a.conversions > 0).map((a) => a.key)).toEqual([v.experiment!.variant]);
    await traffic(s);
    const all = ok(await s.owner.get(`${x}/${encodeURIComponent(id)}/results`), 200).variants!;
    expect(all.reduce((a, b) => a + b.sessions, 0)).toBe(5);
    expect(all.reduce((a, b) => a + b.conversions, 0)).toBe(3);
  });

  it('a form posted from the custom domain is ONE conversion in the visitor\'s arm, through a double post and a CRM retry', async () => {
    const s = await site();
    const x = `/cms/orgs/${s.orgId}/pages/${s.pageId}/experiments`;
    const id = ok(await s.owner.post(x, { name: 'Hero', variants: [{ key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId: null, weight: 50 }] }), 201).experimentId!;
    ok(await s.owner.post(`${x}/${encodeURIComponent(id)}/start`), 200);
    const host = `ptc-${n++}.acme.test`;
    const added = await addDomain({ tenantId: s.tenantId, orgId: s.orgId, createdBy: 'u', hostname: host });
    await verifyDomain(s.tenantId, s.orgId, host, async () => [[added.verificationToken]]);
    invalidateHostCache();
    const v = await visitor(s); await open(s, v);
    expect(v.experiment, 'the visitor must be in the test, or this proves nothing').toBeTruthy();

    const path = `/p/${s.slug}`;
    const html = (await onHost('GET', `${path}?utm_campaign=aug`, host)).body;
    const form = /<form [\s\S]*?<\/form>/.exec(html)?.[0] ?? '';
    const attr = (tag: string, name: string): string => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1]?.replace(/&amp;/g, '&') ?? '';
    const posted = new URLSearchParams();
    for (const [tag] of form.matchAll(/<input [^>]*>/g)) posted.set(attr(tag, 'name'), attr(tag, 'value'));
    expect([...posted.keys()]).toContain('f_email');
    const email = `cd-${n++}@x.test`;
    posted.set('f_email', email);
    // The two controls the site runtime adds at submit, only under consent (`siteForm.ts`).
    posted.set('owp_session', v.sessionKey); posted.set('owp_consent', v.consentToken!);
    const action = new URL(attr(/<form [^>]*>/.exec(form)?.[0] ?? '', 'action'), `https://${host}${path}`);

    // The CRM is down for the first post, so the lead is delivered by the retry sweep.
    // A contact with a caller-given id is inserted with a compare-and-swap.
    const swap = DurableCollection.prototype.compareAndSwap;
    let refusals = 0;
    const down = vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(async function (this: DurableCollection<unknown>, expected: unknown, next: unknown) {
      if (Reflect.get(this, 'name') === 'crm:contact') { refusals += 1; throw new Error('store down'); }
      return swap.call(this, expected, next);
    });
    try { expect((await onHost('POST', action.pathname + action.search, host, posted.toString())).status).toBe(200); } finally { down.mockRestore(); }
    expect(refusals, 'the outage must have hit the contact write').toBeGreaterThan(0);
    expect((await onHost('POST', action.pathname + action.search, host, posted.toString())).status).toBe(200); // a double click
    wakeSinkRetryBy(0);
    expect(await sweepSinkRetries(Date.now() + 61_000)).toBe(1);
    expect(await findContactByEmail(s.tenantId, email, { orgId: s.orgId })).toBeTruthy();

    const rows = await listConversions(s.tenantId, s.orgId);
    expect(rows.map((e) => [e.name, e.sessionKey, e.utm])).toEqual([['form.submitted', v.sessionKey, { campaign: 'aug' }]]);
    const arms = ok(await s.owner.get(`${x}/${encodeURIComponent(id)}/results`), 200).variants!;
    expect(arms.filter((a) => a.conversions > 0).map((a) => [a.key, a.conversions])).toEqual([[v.experiment!.variant, 1]]);
  });

  it('the recorded conversions: forms carry the campaign and no answers, refusals leave none, a click is not one', async () => {
    const s = await site();
    await traffic(s);
    const rows = await listConversions(s.tenantId, s.orgId);
    expect(rows.map((e) => e.name).sort()).toEqual(['commerce.order.paid', 'form.submitted', 'form.submitted', 'form.submitted']);
    expect(rows.every((e) => e.sessionKey?.startsWith('vk-ptc-'))).toBe(true);
    const form = rows.find((e) => e.name === 'form.submitted')!;
    expect(form.utm).toEqual({ campaign: 'aug' });
    expect(Object.keys(form.props ?? {}).sort()).toEqual(['formId', 'submissionId']);
  });

  it('with analytics off for the workspace, a form is stored and records no conversion', async () => {
    const s = await site();
    const v = await visitor(s);
    await saveConfig({ ...getToggleDefault('analytics')!, status: 'on', tenantOverrides: { [s.tenantId]: { status: 'off' } } }, 'test');
    await submit(s, v);
    expect(await listConversions(s.tenantId, s.orgId)).toEqual([]);
  });
});

describe('erasing the person who sent a form', () => {
  const send = async (s: Site, v: Visitor, email: string) =>
    ok(await pub.post(`/public-forms/${s.formId}/submit`, { values: { email }, utm: { utm_campaign: 'aug' }, referrer: 'https://social.example/p', ...who(v) }), 201);
  const formEvents = async (s: Site) => (await listConversions(s.tenantId, s.orgId)).filter((e) => e.name === 'form.submitted');
  const expectNoVisit = (e: AnalyticsEvent | undefined): void => {
    expect(e).toMatchObject({ type: 'conversion', props: { formId: expect.any(String), submissionId: expect.any(String) } });
    for (const gone of ['sessionKey', 'utm', 'referrer']) expect(e).not.toHaveProperty(gone);
  };

  it('takes the visit off the event when the email was already a contact, and keeps everyone else', async () => {
    const s = await site();
    const email = `known-${n++}@x.test`;
    await createContact({ tenantId: s.tenantId, name: 'Known', email });
    const v = await visitor(s); await send(s, v, email);
    const other = await visitor(s); await submit(s, other);
    const before = (await formEvents(s)).find((e) => e.sessionKey === v.sessionKey);
    expect(before).toMatchObject({ utm: { campaign: 'aug' }, referrer: 'https://social.example/p' });

    expect((await eraseSubject(s.tenantId, email)).failed).toBe(0);
    const after = await formEvents(s);
    expect(after).toHaveLength(2);
    expectNoVisit(after.find((e) => e.eventId === before!.eventId));
    expect(after.find((e) => e.eventId !== before!.eventId)).toMatchObject({ sessionKey: other.sessionKey, utm: { campaign: 'aug' } });
  });

  it('an erasure that finishes just before the event is stored leaves no visit on it', async () => {
    const s = await site();
    const email = `race-${n++}@x.test`;
    const v = await visitor(s);
    const put = DurableCollection.prototype.put;
    let erased = 0;
    const store = vi.spyOn(DurableCollection.prototype, 'put').mockImplementation(async function (this: DurableCollection<unknown>, item: unknown) {
      if (Reflect.get(this, 'name') === 'analytics:event' && Reflect.get(Object(item), 'name') === 'form.submitted') erased = (await eraseFormsSubject(s.tenantId, email)).rowsTouched;
      return put.call(this, item);
    });
    try { await send(s, v, email); } finally { store.mockRestore(); }
    expect(erased, 'the erasure must have cleared the submission first').toBe(1);
    const after = await formEvents(s);
    expect(after).toHaveLength(1);
    expectNoVisit(after[0]);
  });

  it('a run that cleared the submission and failed on its event is finished by running it again', async () => {
    const s = await site();
    await updateForm(s.tenantId, s.orgId, s.formId, { createToContact: false }); // the email is the only way to find it
    const email = `again-${n++}@x.test`;
    const v = await visitor(s); await send(s, v, email);
    const swap = DurableCollection.prototype.compareAndSwap;
    const stuck = vi.spyOn(DurableCollection.prototype, 'compareAndSwap').mockImplementation(async function (this: DurableCollection<unknown>, expected: unknown, next: unknown) {
      return Reflect.get(this, 'name') === 'analytics:event' ? false : swap.call(this, expected, next);
    });
    try { expect((await eraseSubject(s.tenantId, email)).failedFeatures).toContain('eraseFormsSubject'); } finally { stuck.mockRestore(); }
    expect((await formEvents(s))[0]?.sessionKey).toBe(v.sessionKey);
    expect((await eraseSubject(s.tenantId, email)).failed).toBe(0);
    expectNoVisit((await formEvents(s))[0]);
  });
});

describe('tallyExperiment (pure)', () => {
  const at = (days: number): string => new Date(Date.parse('2026-12-01T00:00:00.000Z') + days * 86_400_000).toISOString();
  const ev = (over: Partial<AnalyticsEvent>): AnalyticsEvent => ({ eventId: `e${n++}`, tenantId: 't', orgId: 'o', type: 'pageview', ts: at(1), sessionKey: 's', ...over });
  const seen = ev({ experiment: { id: 'x', variant: 'b', derived: true } });
  const converted = (over: Partial<AnalyticsEvent>, goal?: string): boolean | undefined =>
    tallyExperiment([seen, ev({ type: 'conversion', ts: at(2), ...over })], 'x', goal).visitors.get('s')?.converted;

  it('counts only after the visitor saw the test, and only within the window', () => {
    expect(converted({})).toBe(true);
    expect(converted({ ts: at(0) })).toBe(false);
    expect(converted({ ts: at(1 + CONVERSION_WINDOW_DAYS) })).toBe(true);
    expect(converted({ ts: at(2 + CONVERSION_WINDOW_DAYS) })).toBe(false);
  });

  it('a refused or client-claimed stamp for this test never converts; an unnamed conversion serves any goal', () => {
    expect(converted({ experimentDropped: { reason: 'not_running', id: 'x' } })).toBe(false);
    expect(converted({ experiment: { id: 'x', variant: 'b' } })).toBe(false);
    expect(converted({}, 'signup')).toBe(true);
    expect(converted({ name: 'Signup ' }, 'signup')).toBe(true);
    expect(converted({ name: 'other' }, 'signup')).toBe(false);
  });

  it('a click counts only for the test whose page it was on', () => {
    expect(converted({ type: 'event', name: 'cta.clicked', experiment: { id: 'x', variant: 'b', derived: true } }, 'cta.clicked')).toBe(true);
    expect(converted({ type: 'event', name: 'cta.clicked' }, 'cta.clicked')).toBe(false);
    expect(converted({ type: 'event', name: 'cta.clicked', experiment: { id: 'x', variant: 'b', derived: true } })).toBe(false);
  });
});
