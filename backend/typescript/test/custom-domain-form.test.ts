/**
 * ADR 0295 correction 2026-12-15 — a form on a workspace's custom domain works.
 *
 * The defect: the custom-domain page is the semantic prerender, and its `form`
 * section rendered a heading and a note. No fields, no button, no way to submit;
 * and a POST to any path on a customer hostname was the guard's 404. The SPA's
 * renderer never runs there.
 *
 * Driven end to end over HTTP: the real guard, the real page render, the HTML a
 * browser would get, and a post built from the controls in THAT HTML (never a
 * hand-made field list), through to the stored submission and the CRM contact.
 *
 * ADR 0948 D13 (P6b, FUN-03) — the last describe: a funnel on the same domain, as
 * plain pages at `/fn/:slug`. Red when: the rewrite reads an org from the path
 * instead of the bound one, or the document door serves without a bound site of the
 * funnel's org (another org's funnel, the platform origin); the step's canonical is
 * not its own address; Continue or a clean form post does not move on by the
 * funnel's rules with the tags and the submission; a money step is drawn here
 * instead of handed to the platform; the lead loses its step context.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { addDomain, verifyDomain, removeDomain, invalidateHostCache, getDomain, listDomains, __resetCustomDomains } from '../src/host/customDomains.js';
import type { EdgeCertificateProvider } from '../src/host/edgeCertificates/port.js';
import { __resetCustomDomainRateLimitsForTests } from '../src/middleware/customDomain.js';
import { createForm, listSubmissions, redirectTarget, setFormStatus, updateForm, type FormDef } from '../src/features/forms/formsService.js';
import { getContact } from '../src/features/crm/contactsService.js';
import { hostExtStorage } from '../src/host/hostExtPersistence.js';
import { registerSubmissionSink, type AdClick } from '../src/features/forms/submissionSinks.js';

// #7111 review — `failDomainReads.on` makes `listDomains` throw, to show a failed
// read after the lead is stored gives the link, not a 500. Off, it is the real one.
const failDomainReads = vi.hoisted(() => ({ on: false }));
vi.mock('../src/host/customDomains.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/host/customDomains.js')>();
  return {
    ...real,
    listDomains: async (...args: Parameters<typeof real.listDomains>) => {
      if (failDomainReads.on) throw new Error('storage blip');
      return real.listDomains(...args);
    },
  };
});

let BASE = ''; let PORT = 0; let server: http.Server;
const prevBase = process.env.OPENWOP_PUBLIC_BASE_URL;
const prevWrites = process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  // A configured origin is what turns the prerender's memo on, as in production.
  process.env.OPENWOP_PUBLIC_BASE_URL = 'https://app.acme.test';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  // Every case signs in, publishes and posts from one IP; the per-IP write budget is not under test.
  process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = '1000';
  // These cases post the form the instant it is rendered, as no person can. The
  // timing signal (FRM-06) has its own case below, which turns it back on.
  process.env.OPENWOP_FORMS_MIN_FILL_MS = '0';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { PORT = (server.address() as AddressInfo).port; BASE = `http://127.0.0.1:${PORT}`; res(); }); });
  for (const id of ['users', 'custom-domains', 'forms', 'crm']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
}, 120_000);
afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
  if (prevBase === undefined) delete process.env.OPENWOP_PUBLIC_BASE_URL; else process.env.OPENWOP_PUBLIC_BASE_URL = prevBase;
  if (prevWrites === undefined) delete process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN; else process.env.OPENWOP_RATELIMIT_IP_REQS_PER_MIN = prevWrites;
});

interface Body { user?: { tenantId?: string }; orgId: string; pageId: string; slug: string }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Body }> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    return { status: res.status, body: JSON.parse(text === '' ? '{}' : text) as Body };
  };
  return { post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}

interface Raw { status: number; headers: http.IncomingHttpHeaders; body: string }
function raw(method: string, path: string, host: string, headers: Record<string, string> = {}, body?: string): Promise<Raw> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: PORT, method, path,
      headers: { host, ...(body !== undefined ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(Buffer.byteLength(body)) } : {}), ...headers },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// ── a browser's view of the form ────────────────────────────────────────────

const unescapeHtml = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const attrOf = (tag: string, name: string): string | undefined => { const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag); return m ? unescapeHtml(m[1]!) : undefined; };

interface Parsed { action: string; controls: Map<string, string> }
/** What a browser would post: every named control with its current value. */
function readForm(html: string): Parsed {
  const form = /<form [\s\S]*?<\/form>/.exec(html)?.[0];
  expect(form, 'the page has a form').toBeTruthy();
  const open = /<form [^>]*>/.exec(form!)![0];
  expect(attrOf(open, 'method')).toBe('post');
  const controls = new Map<string, string>();
  for (const [tag] of form!.matchAll(/<input [^>]*>/g)) {
    if (attrOf(tag, 'type') === 'checkbox' && !/\schecked/.test(tag)) continue;
    controls.set(attrOf(tag, 'name')!, attrOf(tag, 'value') ?? '');
  }
  for (const m of form!.matchAll(/(<textarea [^>]*>)\n?([\s\S]*?)<\/textarea>/g)) controls.set(attrOf(m[1]!, 'name')!, unescapeHtml(m[2]!));
  for (const m of form!.matchAll(/(<select [^>]*>)([\s\S]*?)<\/select>/g)) {
    const on = /<option [^>]*selected[^>]*>/.exec(m[2]!)?.[0];
    controls.set(attrOf(m[1]!, 'name')!, on ? attrOf(on, 'value')! : '');
  }
  return { action: attrOf(open, 'action')!, controls };
}
/** Fill the named questions and post, as the browser would, to the form's action. */
function post(host: string, page: string, form: Parsed, answers: Record<string, string>): Promise<Raw> {
  const data = new URLSearchParams([...form.controls]);
  for (const [k, v] of Object.entries(answers)) data.set(k, v);
  const url = new URL(form.action, `https://${host}${page}`);
  return raw('POST', url.pathname + url.search, host, { origin: `https://${host}`, referer: `https://${host}${page}` }, data.toString());
}

// ── fixtures ────────────────────────────────────────────────────────────────

const FIELDS = [
  { key: 'name', label: 'Name <b>"quoted"</b>', type: 'text', required: true, autocomplete: 'name' },
  { key: 'email', label: 'Email', type: 'email', required: true, description: 'We reply here & nowhere else.' },
  { key: 'guests', label: 'Guests', type: 'number', required: false, min: 1, max: 5 },
  { key: 'about', label: 'About', type: 'textarea', required: false },
  { key: 'topic', label: 'Topic', type: 'select', required: false, options: ['Sales', 'Help'] },
  { key: 'company', label: 'Company', type: 'text', required: true, when: { type: 'equals', left: 'fields.topic', right: 'Sales' } },
  { key: 'news', label: 'Email me news', type: 'checkbox', required: false },
  // Campaign Studio FRM-01 — optional, so the cases above are unchanged by them.
  { key: 'phone', label: 'Phone', type: 'tel', required: false },
  { key: 'visit', label: 'Visit day', type: 'date', required: false },
];

let seq = 0;
interface Site { host: string; tenantId: string; orgId: string; form: FormDef; user: ReturnType<typeof client>; pageId: string }
async function site(opts: { fields?: unknown; section?: (form: FormDef) => unknown } = {}): Promise<Site> {
  __resetCustomDomainRateLimitsForTests();
  await __resetCustomDomains();
  const n = seq++;
  const user = client();
  const login = await user.post('/host/openwop-app/test/login', { email: `cdf-${Date.now()}-${n}@acme.test` });
  expect(login.status).toBe(201);
  const tenantId = login.body.user?.tenantId ?? '';
  const orgId = (await user.post('/host/openwop-app/orgs', { name: 'Form Co' })).body.orgId;
  const draft = await createForm({ tenantId, orgId, title: 'Talk to us', fields: opts.fields ?? FIELDS, createToContact: true, createdBy: 'u' });
  const form = (await setFormStatus(tenantId, orgId, draft.formId, 'published'))!;
  const base = `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`;
  const page = await user.post(base, { title: 'Contact', slug: 'contact' });
  const section = opts.section?.(form) ?? { type: 'form', data: { layout: 'card', heading: 'Get in touch', formId: form.formId, note: 'A person reads this.' } };
  expect((await user.patch(`${base}/${page.body.pageId}`, { sections: [section] })).status).toBe(200);
  expect((await user.post(`${base}/${page.body.pageId}/publish`)).status).toBe(200);
  const host = `forms-${n}.acme.test`;
  const added = await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
  await verifyDomain(tenantId, orgId, host, async () => [[added.verificationToken]]);
  invalidateHostCache();
  return { host, tenantId, orgId, form, user, pageId: page.body.pageId };
}
const rows = (s: Site) => listSubmissions(s.tenantId, s.orgId, s.form.formId);
const PAGE = '/p/contact';

describe('a published form on a custom domain', () => {
  it('renders every field type, labelled and escaped, with no script needed', async () => {
    const s = await site();
    const page = await raw('GET', PAGE, s.host);
    expect(page.status).toBe(200);
    expect(page.body).toContain('A person reads this.');
    const { controls } = readForm(page.body);
    expect([...controls.keys()].filter((k) => k.startsWith('f_'))).toEqual(['f_name', 'f_email', 'f_guests', 'f_company', 'f_phone', 'f_visit', 'f_about', 'f_topic']);
    expect(page.body).toMatch(/<input type="checkbox" [^>]*name="f_news"/);
    expect(page.body).toMatch(/<input type="number" [^>]*min="1" max="5" step="any"/);
    expect(page.body).toContain('<option value="Sales">Sales</option>');
    // Every visible control has a label naming it.
    for (const [, id] of page.body.matchAll(/<(?:input type="(?:text|email|number|checkbox)"|select|textarea) id="([^"]+)"/g)) {
      expect(page.body, id).toContain(`<label for="${id}">`);
    }
    expect(page.body).toContain('Name &lt;b&gt;&quot;quoted&quot;&lt;/b&gt;');
    expect(page.body).not.toContain('<b>"quoted"</b>');
    expect(page.body).toContain('We reply here &amp; nowhere else.');
    // The conditional question says when it counts, and is not natively required.
    expect(page.body).toContain('Used only when “Topic” is “Sales”.');
    expect(/<input type="text" [^>]*name="f_company"[^>]*>/.exec(page.body)![0]).not.toContain('required');
    expect(/<input type="text" [^>]*name="f_name"[^>]*>/.exec(page.body)![0]).toContain('required');
    // The attributes the visitor runtime reads (`features/site/siteForm.ts`).
    expect(page.body).toMatch(/<form [^>]*data-owp-form /);
    expect(page.body).toContain('<div data-owp-field="company" data-owp-required data-owp-when="{&quot;type&quot;:&quot;equals&quot;,&quot;left&quot;:&quot;fields.topic&quot;,&quot;right&quot;:&quot;Sales&quot;}">');
    expect(page.body).toMatch(/data-owp-when-hint>/);
    // One visit's token: the page is never shared or stored for an hour.
    expect(page.headers['cache-control']).toBe('private, no-cache');
  });

  it('a visitor submits it: the lead is stored with its source, and reaches the CRM', async () => {
    const s = await site();
    const page = await raw('GET', `${PAGE}?utm_source=news&utm_evil=x`, s.host, { referer: 'https://search.test/q' });
    const done = await post(s.host, PAGE, readForm(page.body), { f_name: 'Ana', f_email: 'ana@lead.test', f_guests: '3', f_about: 'Hi\r\nthere', f_topic: 'Help', f_company: 'Ignored', f_news: 'true' });
    expect(done.status, done.body.slice(0, 400)).toBe(200);
    expect(done.headers['cache-control']).toBe('no-store');
    expect(done.body).toContain('Thanks — your submission was received.');
    expect(done.body).not.toContain('<form');
    expect(done.body).toContain('Get in touch'); // the rest of the page is still there

    const [row, ...rest] = await rows(s);
    expect(rest).toEqual([]);
    // `company` did not apply (topic is not Sales), so its answer is not kept.
    expect(row!.values).toEqual({ name: 'Ana', email: 'ana@lead.test', guests: 3, about: 'Hi\nthere', topic: 'Help', news: true });
    expect(row!.meta).toEqual({ referrer: 'https://search.test/q', utm: { utm_source: 'news' } });
    expect(row!.contactId).toBeTruthy();
    expect((await getContact(row!.contactId!))?.email).toBe('ana@lead.test');
  });

  // ADR 1289 D9 — the runtime posts the ad click as hidden fields; the server hands it
  // to the sinks only with a consent token it verified, and never stores it.
  it('the posted ad click reaches the sinks only with a verified consent token, and is not stored', async () => {
    const seen: Array<AdClick | undefined> = [];
    registerSubmissionSink({ id: 'test-ad-click-probe', async onSubmission(_f, _s, capture) { seen.push(capture?.adClick); return undefined; } });
    const consent = getToggleDefault('consent')!;
    await saveConfig({ ...consent, status: 'on' }, 'test');
    try {
      const s = await site();
      const granted = await fetch(`${BASE}/host/openwop-app/public-consent/${encodeURIComponent(s.orgId)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ categories: { analytics: true } }),
      });
      const token = ((await granted.json()) as { subjectToken?: string }).subjectToken ?? '';
      expect(token).not.toBe('');
      const fbclidAt = String(Date.now() - 1_000);
      const click = { owp_gclid: 'Cj0KCQ-site_1', owp_fbclid: 'IwAR-site', owp_fbclid_at: fbclidAt, owp_gbraid: 'not valid!' };
      const answers = (email: string) => ({ f_name: 'Ana', f_email: email, f_topic: 'Help', ...click });
      const first = await post(s.host, PAGE, readForm((await raw('GET', PAGE, s.host)).body), { ...answers('a1@lead.test'), owp_consent: token });
      expect(first.status).toBe(200);
      const second = await post(s.host, PAGE, readForm((await raw('GET', PAGE, s.host)).body), answers('a2@lead.test'));
      expect(second.status).toBe(200);
      // ADR 1289 D10 — the thank-you names the lead (its server conversion id) only when
      // the post carried a consent token.
      const stored = await rows(s);
      const a1 = stored.find((r) => r.values.email === 'a1@lead.test')!;
      expect(first.body).toContain(`<span hidden data-owp-lead="form:${a1.submissionId}"></span>`);
      expect(second.body).not.toContain('data-owp-lead');
      expect((await post(s.host, PAGE, readForm((await raw('GET', PAGE, s.host)).body), { ...answers('a3@lead.test'), owp_consent: 'forged' })).status).toBe(200);
      expect(seen).toEqual([{ gclid: 'Cj0KCQ-site_1', fbclid: 'IwAR-site', fbclidAt: Number(fbclidAt) }, undefined, undefined]);
      expect(JSON.stringify(await rows(s)), 'the click is never stored on the lead').not.toContain('Cj0KCQ-site_1');
    } finally {
      await saveConfig(consent, 'test');
      registerSubmissionSink({ id: 'test-ad-click-probe', async onSubmission() { return undefined; } });
    }
  });

  it('a double click or a refresh of the thank-you is one lead; a changed answer is another', async () => {
    const s = await site();
    const form = readForm((await raw('GET', PAGE, s.host)).body);
    const answers = { f_name: 'Bo', f_email: 'bo@lead.test' };
    expect((await post(s.host, PAGE, form, answers)).status).toBe(200);
    expect((await post(s.host, PAGE, form, answers)).status).toBe(200);
    expect(await rows(s)).toHaveLength(1);
    expect((await post(s.host, PAGE, form, { ...answers, f_about: 'More' })).status).toBe(200);
    expect(await rows(s)).toHaveLength(2);
  });

  // Campaign Studio FRM-01 — the no-script form draws phone and date as their native
  // inputs and names a bad one with its own message, not "This field is required."
  // Sabotage (siteForm.ts): mapping both to `type="text"` reds the first two expects;
  // dropping the `tel`/`date` arms of the message chain reds the two message expects.
  it('FRM-01: phone and date are native inputs, a bad one gets its own message, a good one is stored', async () => {
    const s = await site();
    const page = (await raw('GET', PAGE, s.host)).body;
    expect(page).toMatch(/<input type="tel"[^>]*name="f_phone"/);
    expect(page).toMatch(/<input type="date"[^>]*name="f_visit"/);
    const form = readForm(page);
    const bad = await post(s.host, PAGE, form, { f_name: 'Bo', f_email: 'bo@lead.test', f_phone: 'call me', f_visit: '2026-02-30' });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('Fix 2 fields before submitting:');
    expect(bad.body).toContain('Enter a phone number, for example +1 555 010 0199.');
    expect(bad.body).toContain('Enter a date.');
    expect(await rows(s)).toHaveLength(0);
    const good = await post(s.host, PAGE, readForm(bad.body), { f_name: 'Bo', f_email: 'bo@lead.test', f_phone: ' +1 555 010 0199 ', f_visit: '2026-12-18' });
    expect(good.status).toBe(200);
    const stored = await rows(s);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.values).toMatchObject({ phone: '+1 555 010 0199', visit: '2026-12-18' });
  });

  it('ADR 1323 D1: a box group, a radio group and link-filled hidden fields, with the author\'s error text', async () => {
    const s = await site({ fields: [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'topics', label: 'Topics', type: 'multiselect', required: true, options: ['Pricing', 'Support', 'Demo'], errorMessage: 'Choose at least one topic.' },
      { key: 'size', label: 'Size', type: 'select', required: false, options: ['S', 'M'], display: 'radio' },
      { key: 'campaign', label: 'Campaign', type: 'hidden', required: false, hidden: { param: 'utm_campaign', value: 'direct' } },
      { key: 'source', label: 'Source', type: 'hidden', required: false, hidden: { value: 'fair' } },
    ] });
    const page = (await raw('GET', `${PAGE}?utm_campaign=launch%20%3Cb%3E`, s.host)).body;
    expect(page).toMatch(/<fieldset id="[^"]+-topics"[^>]*aria-required="true">\n<legend>Topics/);
    expect([...page.matchAll(/<input type="checkbox" [^>]*name="f_topics" value="([^"]+)"/g)].map((m) => m[1])).toEqual(['Pricing', 'Support', 'Demo']);
    expect([...page.matchAll(/<input type="radio" [^>]*name="f_size" value="([^"]+)"/g)].map((m) => m[1])).toEqual(['S', 'M']);
    expect(page).toContain('<input type="hidden" name="f_campaign" value="launch &lt;b&gt;">');
    expect(page).not.toContain('name="f_source"'); // a fixed value is the server's to apply
    expect(page).toContain('data-owp-multi');
    const plumbing = [...readForm(page).controls].filter(([k]) => k !== 'f_size' && k !== 'f_topics' && k !== 'f_name');
    const send = (extra: Array<[string, string]>) => {
      const url = new URL(readForm(page).action, `https://${s.host}${PAGE}`);
      return raw('POST', url.pathname + url.search, s.host, { origin: `https://${s.host}`, referer: `https://${s.host}${PAGE}` }, new URLSearchParams([...plumbing, ['f_name', 'Bo'], ...extra]).toString());
    };
    const missing = await send([]);
    expect(missing.status).toBe(400);
    expect(missing.body).toContain('Topics</a>: Choose at least one topic.');
    expect(missing.body).toContain('name="f_campaign" value="launch &lt;b&gt;"'); // kept across the error
    expect(await rows(s)).toHaveLength(0);
    const good = await send([['f_topics', 'Demo'], ['f_topics', 'Pricing'], ['f_size', 'M'], ['f_source', 'forged']]);
    expect(good.status, good.body.match(/Fix[\s\S]{0,600}/)?.[0] ?? good.body.slice(0, 400)).toBe(200);
    const stored = await rows(s);
    expect(stored.map((r) => r.values)).toEqual([{ name: 'Bo', topics: ['Pricing', 'Demo'], size: 'M', campaign: 'launch <b>', source: 'fair' }]);
  });

  it('ADR 1323 D2: shows the consent words under the box, and a tick on words that changed since is asked again', async () => {
    const fields = [
      { key: 'name', label: 'Name', type: 'text', required: true },
      { key: 'news', label: 'Email me news', type: 'checkbox', required: false, consent: { text: 'We email about <events>.' } },
    ];
    const s = await site({ fields });
    const page = (await raw('GET', PAGE, s.host)).body;
    expect(page).toMatch(/<p id="([^"]+)-news-consent" data-owp-consent>We email about &lt;events&gt;\.<\/p>/);
    expect(page).toMatch(/<input type="checkbox" [^>]*aria-describedby="[^"]*-news-consent/);
    expect(page).toContain('<input type="hidden" name="owp_cv_news" value="1">');
    const drawn = readForm(page);
    // The author changes the words after this visitor opened the page.
    await updateForm(s.tenantId, s.orgId, s.form.formId, { fields: fields.map((f) => (f.key === 'news' ? { ...f, consent: { text: 'We email and text you.' } } : f)) });
    const stale = await post(s.host, PAGE, drawn, { f_name: 'Bo', f_news: 'true' });
    expect(stale.status).toBe(409);
    expect(stale.body).toContain('We email and text you.');
    expect(stale.body).toContain('The wording of this consent has changed. Read it again, and tick the box if you agree.');
    expect(stale.body).toMatch(/<input type="checkbox" [^>]*name="f_news"(?![^>]*checked)[^>]*>/);
    expect(readForm(stale.body).controls.get('f_name')).toBe('Bo');
    expect(readForm(stale.body).controls.get('owp_cv_news')).toBe('2');
    expect(await rows(s)).toHaveLength(0);
    const good = await post(s.host, PAGE, readForm(stale.body), { f_name: 'Bo', f_news: 'true' });
    expect(good.status).toBe(200);
    const [row] = await rows(s);
    expect(row?.consents?.map((c) => [c.field, c.text, c.version, c.given])).toEqual([['news', 'We email and text you.', 2, true]]);
  });

  it('says everything that is wrong at once, keeps the answers, and stores nothing', async () => {
    const s = await site();
    const form = readForm((await raw('GET', `${PAGE}?utm_source=news`, s.host)).body);
    const bad = await post(s.host, PAGE, form, { f_email: 'not-an-email', f_guests: '9', f_about: '</textarea><script>1</script>', f_topic: 'Sales' });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('Fix 4 fields before submitting:');
    expect(bad.body).toContain('This field is required.');
    expect(bad.body).toContain('Enter a valid email address.');
    expect(bad.body).toContain('Must be at most 5.');
    expect(bad.body).not.toContain('<script>1</script>');
    const invalid = /<input type="email"[^>]*>/.exec(bad.body)![0];
    expect(invalid).toContain('aria-invalid="true"');
    for (const id of attrOf(invalid, 'aria-describedby')!.split(' ')) expect(bad.body, id).toContain(`id="${id}"`);
    expect(await rows(s)).toEqual([]);

    // Fixing it from THAT page works, and the source of the visit survives.
    const again = readForm(bad.body);
    expect(again.controls.get('f_about')).toBe('</textarea><script>1</script>');
    const ok = await post(s.host, PAGE, again, { f_name: 'Cy', f_email: 'cy@lead.test', f_guests: '2', f_company: 'Acme' });
    expect(ok.status).toBe(200);
    expect((await rows(s))[0]).toMatchObject({ values: { company: 'Acme' }, meta: { utm: { utm_source: 'news' } } });
  });

  it('a filled decoy gets the same answer and is held, not delivered', async () => {
    const s = await site();
    const form = readForm((await raw('GET', PAGE, s.host)).body);
    const done = await post(s.host, PAGE, form, { f_name: 'Bot', f_email: 'bot@lead.test', _hp_ref: 'x' });
    expect(done.status).toBe(200);
    expect(done.body).toContain('Thanks — your submission was received.');
    const [row] = await rows(s);
    expect(row!.flagged).toBe('honeypot');
    expect(row!.contactId).toBeUndefined();
  });

  // Campaign Studio FRM-06 — the timing signal through the no-script door.
  // Sabotage (each run, each red): the hidden input not rendered; the post not
  // passing the token on; a re-render minting a fresh token.
  it('FRM-06: carries a hidden timing token; posted at once it is held, and a correction keeps the first token', async () => {
    process.env.OPENWOP_FORMS_MIN_FILL_MS = '2000';
    try {
      const s = await site();
      const page = await raw('GET', PAGE, s.host);
      const form = readForm(page.body);
      // Nothing to see, focus or solve: a hidden input, outside the tab order by definition.
      expect(page.body).toMatch(/<input type="hidden" name="owp_timing" value="[0-9a-z]+\.[A-Za-z0-9_-]+">/);
      const first = form.controls.get('owp_timing')!;

      // An incomplete post re-renders the form; the clock must keep running from the first render.
      const again = await post(s.host, PAGE, form, { f_name: 'Ada' });
      expect(again.status).toBe(400);
      expect(readForm(again.body).controls.get('owp_timing')).toBe(first);

      // Complete, and still inside the two seconds no person could fill it in.
      const sent = await post(s.host, PAGE, form, { f_name: 'Ada', f_email: 'ada@x.com' });
      expect(sent.status).toBe(200);
      const stored = await rows(s);
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ flagged: 'timing' });
      expect(stored[0]!.contactId).toBeUndefined();
    } finally { process.env.OPENWOP_FORMS_MIN_FILL_MS = '0'; }
  });

  it('an oversized post is refused in words, and an unpublished form is gone at once', async () => {
    const s = await site();
    const form = readForm((await raw('GET', PAGE, s.host)).body);
    const big = await post(s.host, PAGE, form, { f_name: 'x'.repeat(300_000) });
    expect(big.status).toBe(413);
    expect(big.body).toContain('more than 20,000 characters');

    await setFormStatus(s.tenantId, s.orgId, s.form.formId, 'draft');
    const gone = await raw('GET', PAGE, s.host);
    expect(gone.status).toBe(200);
    expect(gone.body).not.toContain('<form');
    expect(gone.body).toContain('This form isn’t available right now.');
    // Someone who had it open is told, rather than thanked.
    const late = await post(s.host, PAGE, form, { f_name: 'Di', f_email: 'di@lead.test' });
    expect(late.status).toBe(404);
    expect(late.body).toContain('This form isn’t available right now.');
    expect(await rows(s)).toEqual([]);
  });

  it('uses the author\'s words: button, thank-you, and a form inside a hero', async () => {
    const s = await site({ section: (f) => ({ type: 'hero', data: { heading: 'Welcome', visual: 'form', formId: f.formId } }) });
    await updateForm(s.tenantId, s.orgId, s.form.formId, { submitMessage: 'We will call <you>.' });
    const page = await raw('GET', PAGE, s.host);
    expect(page.body).toContain('<h2>Talk to us</h2>'); // the hero names no form heading
    const done = await post(s.host, PAGE, readForm(page.body), { f_name: 'Ed', f_email: 'ed@lead.test' });
    expect(done.status).toBe(200);
    expect(done.body).toContain('We will call &lt;you&gt;.');
  });

  // Campaign Studio FRM-03. Sabotage (siteForm.ts, run, red): the form's own
  // message shown whatever the answers; the link dropped; the link unescaped.
  it('FRM-03: shows the ending the answers reached, with its link, escaped', async () => {
    const s = await site();
    await updateForm(s.tenantId, s.orgId, s.form.formId, { submitMessage: 'Default thanks.', endings: [
      { when: { type: 'equals', left: 'fields.topic', right: 'Sales' }, message: 'Sales will <call>.', linkUrl: 'https://example.com/book?a=1&b="2"' },
    ] });
    const page = await raw('GET', PAGE, s.host);
    expect(page.body).not.toContain('Sales will');
    const sales = await post(s.host, PAGE, readForm(page.body), { f_name: 'Ed', f_email: 'ed@lead.test', f_topic: 'Sales', f_company: 'Acme' });
    expect(sales.status, sales.body.slice(0, 300)).toBe(200);
    expect(sales.body).toContain('Sales will &lt;call&gt;.');
    expect(sales.body).toContain('<a href="https://example.com/book?a=1&amp;b=%222%22" rel="noopener" data-owp-form-ending-link>Continue</a>');
    expect(sales.body).not.toContain('Default thanks.');
    const help = await post(s.host, PAGE, readForm(page.body), { f_name: 'Flo', f_email: 'flo@lead.test', f_topic: 'Help' });
    expect(help.body).toContain('Default thanks.');
    expect(help.body).not.toContain('data-owp-form-ending-link');
  });

  it('FRM-03: an ending sends the visitor on by itself only to a live domain of this client, checked again at each submit', async () => {
    const s = await site();
    const sales = { when: { type: 'equals', left: 'fields.topic', right: 'Sales' }, message: 'Booking you in.' } as const;
    // Saving: another address, or one with no link, is refused in words.
    const elsewhere = await updateForm(s.tenantId, s.orgId, s.form.formId, { endings: [{ ...sales, linkUrl: 'https://example.com/book', redirect: true }] }).catch((e: unknown) => e as { details?: { reason?: string; hostname?: string } });
    expect(elsewhere).toMatchObject({ details: { reason: 'ending_redirect_domain', hostname: 'example.com' } });
    await expect(updateForm(s.tenantId, s.orgId, s.form.formId, { endings: [{ ...sales, redirect: true }] })).rejects.toMatchObject({ details: { reason: 'ending_redirect_no_link' } });
    // Another client's live domain, in the same workspace, is not this client's.
    const otherHost = `other-${seq}.acme.test`;
    const otherAdded = await addDomain({ tenantId: s.tenantId, orgId: `${s.orgId}-other`, createdBy: 'u', hostname: otherHost });
    await verifyDomain(s.tenantId, `${s.orgId}-other`, otherHost, async () => [[otherAdded.verificationToken]]);
    await expect(updateForm(s.tenantId, s.orgId, s.form.formId, { endings: [{ ...sales, linkUrl: `https://${otherHost}/x`, redirect: true }] })).rejects.toMatchObject({ details: { reason: 'ending_redirect_domain' } });
    // A domain of this client that is not verified yet is not one either.
    const pendingHost = `pending-${seq}.acme.test`;
    await addDomain({ tenantId: s.tenantId, orgId: s.orgId, createdBy: 'u', hostname: pendingHost });
    await expect(updateForm(s.tenantId, s.orgId, s.form.formId, { endings: [{ ...sales, linkUrl: `https://${pendingHost}/x`, redirect: true }] })).rejects.toMatchObject({ details: { reason: 'ending_redirect_domain' } });
    // The same check runs when a form is first created.
    await expect(createForm({ tenantId: s.tenantId, orgId: s.orgId, title: 'New', fields: FIELDS, createdBy: 'u', endings: [{ ...sales, linkUrl: 'https://example.com/book', redirect: true }] })).rejects.toMatchObject({ details: { reason: 'ending_redirect_domain' } });
    // A second live domain of this client: allowed.
    const thanks = `thanks-${seq}.acme.test`;
    const added = await addDomain({ tenantId: s.tenantId, orgId: s.orgId, createdBy: 'u', hostname: thanks });
    await verifyDomain(s.tenantId, s.orgId, thanks, async () => [[added.verificationToken]]);
    invalidateHostCache();
    const target = `https://${thanks}/booked?from=form`;
    await updateForm(s.tenantId, s.orgId, s.form.formId, { endings: [{ ...sales, linkUrl: target, redirect: true }] });
    const page = await raw('GET', PAGE, s.host);
    const sent = await post(s.host, PAGE, readForm(page.body), { f_name: 'Ed', f_email: 'ed@lead.test', f_topic: 'Sales', f_company: 'Acme' });
    expect(sent.status, sent.body.slice(0, 300)).toBe(303);
    expect(sent.headers.location).toBe(target);
    expect((await rows(s)).length, 'the lead is stored before the visitor is sent on').toBe(1);
    // An answer that reaches no redirecting ending gets the page as before.
    const help = await post(s.host, PAGE, readForm(page.body), { f_name: 'Flo', f_email: 'flo@lead.test', f_topic: 'Help' });
    expect(help.status).toBe(200);
    // The domain is removed after the ending was saved: the visitor gets the link to click instead.
    expect(await removeDomain(s.tenantId, s.orgId, thanks, null)).toBe('deleted');
    invalidateHostCache();
    const later = await post(s.host, PAGE, readForm((await raw('GET', PAGE, s.host)).body), { f_name: 'Gus', f_email: 'gus@lead.test', f_topic: 'Sales', f_company: 'Acme' });
    expect(later.status).toBe(200);
    expect(later.headers.location).toBeUndefined();
    expect(later.body).toContain(`<a href="${target.replace('&', '&amp;')}" rel="noopener" data-owp-form-ending-link>`);
  });
});

// ADR 0558 — a multi-page form with no script: every step is a named
// <fieldset> on the one page, a conditional step says when it applies, and an
// answer in a step the visitor's answers skip is refused at that question (the
// validator refuses it; dropping it silently is what the user decided against).
// Sabotage: removing the skipped-step arm of `problemsOf` turns the 400 into the
// generic banner (the message expect reds); removing the `<fieldset>` grouping
// in `fieldsHtml` reds the legend expects.
describe('ADR 0558 — a multi-page form on a custom domain', () => {
  const STEPS = [
    { key: 'name', label: 'Name', type: 'text', required: true },
    { key: 'kind', label: 'Kind', type: 'select', required: true, options: ['person', 'company'] },
    { key: 'step_co', label: 'Company details', type: 'pageBreak', when: { type: 'equals', left: 'fields.kind', right: 'company' } },
    { key: 'company', label: 'Company', type: 'text', required: true },
  ];
  it('draws each step as a named fieldset and refuses an answer in a skipped step at the question', async () => {
    const s = await site({ fields: STEPS });
    const page = (await raw('GET', PAGE, s.host)).body;
    expect(page).toMatch(/<fieldset data-owp-step="step_co" data-owp-when="[^"]+">\n<legend>Company details<\/legend>/);
    expect(page).toContain('Used only when “Kind” is “company”.');
    expect(page).not.toContain('name="f_step_co"');
    const form = readForm(page);
    const bad = await post(s.host, PAGE, form, { f_name: 'Ana', f_kind: 'person', f_company: 'Smuggled Ltd' });
    expect(bad.status).toBe(400);
    expect(bad.body).toContain('Your answers skip the step “Company details”, so this question doesn’t apply. Clear it to submit.');
    expect(await rows(s)).toEqual([]);
    const ok = await post(s.host, PAGE, readForm(bad.body), { f_name: 'Ana', f_kind: 'person', f_company: '' });
    expect(ok.status, ok.body.slice(0, 400)).toBe(200);
    expect((await rows(s))[0]!.values).toEqual({ name: 'Ana', kind: 'person' });
  });
});

describe('the post reaches only this page\'s own form', () => {
  it('another workspace\'s form is not shown or taken', async () => {
    const other = await site();
    const s = await site({ section: () => ({ type: 'form', data: { heading: 'Get in touch', formId: other.form.formId } }) });
    const page = await raw('GET', PAGE, s.host);
    expect(page.body).not.toContain('<form');
    expect(page.body).toContain('This form isn’t available right now.');
    // The real section id (`sec:<uuid>`), so the refusal is the form's, not a missing section's.
    const section = /id="owp-form-sec-([^"]+)"/.exec(page.body)![1]!.replace(/^/, 'sec:');
    const forged = await raw('POST', `${PAGE}?owp_form=${encodeURIComponent(section)}`, s.host, {}, 'f_name=Eve&f_email=eve%40lead.test');
    expect(forged.status).toBe(404);
    expect(forged.body).toContain('This form isn’t available right now.');
    expect(await rows(other)).toEqual([]);
  });

  it('a page this build cannot render refuses the post before the answers are stored', async () => {
    const s = await site();
    const form = readForm((await raw('GET', PAGE, s.host)).body);
    // The editor refuses an unknown section type, so it arrives as a future row would: in storage.
    const stored = (await hostExtStorage().kvList('hostext:entity:record:')).filter((r) => r.value.includes(s.form.formId));
    expect(stored).toHaveLength(1);
    const row = JSON.parse(stored[0]!.value) as { ext: { blocks: unknown[] } };
    row.ext.blocks.push({ sectionId: 'sec:future', type: 'holo-deck', data: {} });
    await hostExtStorage().kvSet(stored[0]!.key, JSON.stringify(row));

    expect((await raw('GET', PAGE, s.host)).status).toBe(404); // the page really is unrenderable now
    const refused = await post(s.host, PAGE, form, { f_name: 'Ivy', f_email: 'ivy@lead.test' });
    expect(refused.status).toBe(404);
    expect(refused.body).toContain('nothing was sent');
    expect(await rows(s)).toEqual([]);
  });

  it('naming a section that holds no form, or posting off a custom domain, is a 404', async () => {
    const s = await site();
    expect((await raw('POST', `${PAGE}?owp_form=nope`, s.host, {}, 'f_name=Eve&f_email=eve%40lead.test')).status).toBe(404);
    expect((await raw('POST', '/blog', s.host, {}, 'a=b')).status).toBe(404);
    const platform = `/host/openwop-app/public/${encodeURIComponent(s.orgId)}/prerender/contact`;
    expect((await raw('POST', platform, '127.0.0.1', {}, 'f_name=Eve')).status).toBe(404);
    // The platform origin's page is unchanged: the SPA has the form there.
    const bot = await raw('GET', platform, '127.0.0.1');
    expect(bot.status).toBe(200);
    expect(bot.body).not.toContain('<form');
    expect(bot.headers['cache-control']).toMatch(/^public/);
    expect(await rows(s)).toEqual([]);
  });
});

// Fix-forward for the post-merge review of #7111. `redirectTarget` uses the ONE
// shared serving predicate (`isServingDomain`, ADR 0948 P6a): a domain being
// removed whose edge certificate is still releasing keeps `status: 'live'` but no
// longer serves. And it runs after the lead is stored, so a failed domain read is
// the link to click (null), never a thrown error.
// Sabotage: put `.filter((d) => d.status === 'live')` back in `liveHostsOf` and
// the releasing case reds; drop the try/catch in `redirectTarget` and the failed
// read case rejects.
describe('FRM-03 redirectTarget — the serving predicate and a failed read', () => {
  const provider = (releaseOk: boolean): EdgeCertificateProvider => ({
    id: 'gcp-certificate-manager',
    async prepare(h) { return { done: true, value: { handle: { dnsAuthName: `auth:${h}` }, dnsRecords: [] } }; },
    async issue(h, handle) { return { done: true, value: { ...handle, certName: `cert:${h}`, mapEntryName: `entry:${h}` } }; },
    async status() { return { tls: 'awaiting_dns' }; },
    async release() { return releaseOk ? 'released' : 'partial'; },
  });
  const liveWithEdge = async (tenantId: string, orgId: string, host: string): Promise<void> => {
    await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
    const [row] = (await listDomains(tenantId, orgId)).filter((d) => d.hostname === host);
    await verifyDomain(tenantId, orgId, host, async () => [[row!.verificationToken]], provider(true));
  };

  it('a live domain is a target; one being removed, still releasing its certificate, is not, though its status reads live', async () => {
    const form = { tenantId: 't-frm-serving', orgId: `o-frm-${seq++}` };
    const host = `releasing-${seq}.frm.test`;
    const ending = { linkUrl: `https://${host}/booked`, redirect: true as const };
    await liveWithEdge(form.tenantId, form.orgId, host);
    expect(await redirectTarget(form, ending)).toBe(ending.linkUrl);
    expect(await removeDomain(form.tenantId, form.orgId, host, provider(false))).toBe('releasing');
    const row = await getDomain(form.tenantId, form.orgId, host);
    expect([row?.status, row?.edge?.tls], 'only the edge state tells').toEqual(['live', 'releasing']);
    expect(await redirectTarget(form, ending)).toBeNull();
  });

  it('a failed domain read gives the link to click, never a thrown error', async () => {
    const form = { tenantId: 't-frm-serving', orgId: `o-frm-${seq++}` };
    const host = `blip-${seq}.frm.test`;
    const ending = { linkUrl: `https://${host}/booked`, redirect: true as const };
    await liveWithEdge(form.tenantId, form.orgId, host);
    failDomainReads.on = true;
    try {
      expect(await redirectTarget(form, ending)).toBeNull();
    } finally { failDomainReads.on = false; }
  });
});

describe('ADR 0948 D13 — a funnel on the client\'s domain, with script off', () => {
  beforeAll(async () => {
    const d = getToggleDefault('funnels');
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  });

  /** Publish a plain page; returns its id. */
  async function plainPage(st: Site, slug: string, text: string): Promise<string> {
    const base = `/host/openwop-app/cms/orgs/${encodeURIComponent(st.orgId)}/pages`;
    const page = await st.user.post(base, { title: text, slug, siteNav: { group: 'trust', primary: true } });
    expect((await st.user.patch(`${base}/${page.body.pageId}`, { sections: [{ type: 'richText', data: { text } }] })).status).toBe(200);
    expect((await st.user.post(`${base}/${page.body.pageId}/publish`)).status).toBe(200);
    return page.body.pageId;
  }
  /** s1 opt-in (the form page; `utm_source=ads` goes to s3), s2 plain, s3 checkout, s4 thank-you. */
  async function funnelSite(): Promise<Site & { slug: string; funnelId: string }> {
    const st = await site();
    const [p2, p3, p4] = [await plainPage(st, 'more', 'More about us'), await plainPage(st, 'pay', 'Pay here'), await plainPage(st, 'thanks', 'All set')];
    const slug = `launch-${seq}`;
    const created = await st.user.post(`/host/openwop-app/funnels/orgs/${encodeURIComponent(st.orgId)}/funnels`, {
      name: 'Launch', slug,
      steps: [
        { stepId: 's1', kind: 'optin', pageId: st.pageId, routing: [{ when: { utm: { key: 'source', value: 'ads' } }, goto: 's3' }] },
        { stepId: 's2', kind: 'landing', pageId: p2 },
        { stepId: 's3', kind: 'checkout', pageId: p3 },
        { stepId: 's4', kind: 'thankyou', pageId: p4 },
      ],
    }) as unknown as { status: number; body: { funnel: { funnelId: string } } };
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const funnelId = created.body.funnel.funnelId;
    expect((await st.user.post(`/host/openwop-app/funnels/orgs/${encodeURIComponent(st.orgId)}/funnels/${funnelId}/publish`)).status).toBe(200);
    return { ...st, slug, funnelId };
  }
  const canonicalOf = (html: string): string | undefined => /<link rel="canonical" href="([^"]+)">/.exec(html)?.[1];
  const ogUrlOf = (html: string): string | undefined => /<meta property="og:url" content="([^"]+)">/.exec(html)?.[1];
  const hrefOf = (html: string, marker: string): string | undefined => {
    const tag = new RegExp(`<a [^>]*${marker}[^>]*>`).exec(html)?.[0];
    return tag ? attrOf(tag, 'href') : undefined;
  };

  it('serves each step as its page at its own address, and moves on by the funnel\'s rules through plain links', async () => {
    const st = await funnelSite();
    const entry = await raw('GET', `/fn/${st.slug}`, st.host);
    expect(entry.status, entry.body.slice(0, 300)).toBe(200);
    expect(entry.headers['cache-control']).toBe('private, no-cache');
    expect(entry.body).toContain('A person reads this.'); // the step's page, with its form
    readForm(entry.body);
    expect(canonicalOf(entry.body)).toBe(`https://${st.host}/fn/${st.slug}`);
    expect(ogUrlOf(entry.body)).toBe(`https://${st.host}/fn/${st.slug}`);
    expect(hrefOf(entry.body, 'data-owp-funnel-back')).toBeUndefined();
    // ADR 1362: a page of the site carries the site's menu; a funnel step keeps only its own links.
    expect((await raw('GET', '/p/more', st.host)).body).toContain('data-owp-frame=');
    expect(entry.body).not.toContain('data-owp-frame');
    expect(hrefOf(entry.body, 'data-owp-funnel-continue')).toBe(`/fn/${st.slug}/next?from=s1`);

    // Continue: a 303 to the step the rules pick, named in the address.
    const on = await raw('GET', `/fn/${st.slug}/next?from=s1`, st.host);
    expect(on.status).toBe(303);
    expect(on.headers.location).toBe(`/fn/${st.slug}/1`);
    const second = await raw('GET', `/fn/${st.slug}/1`, st.host);
    expect(second.status).toBe(200);
    expect(second.body).toContain('More about us');
    expect(canonicalOf(second.body)).toBe(`https://${st.host}/fn/${st.slug}/1`);
    expect(hrefOf(second.body, 'data-owp-funnel-back')).toBe(`/fn/${st.slug}`);

    // The thank-you, and finishing: the finished notice, no Continue.
    const last = await raw('GET', `/fn/${st.slug}/3`, st.host);
    expect(last.body).toContain('All set');
    const done = await raw('GET', `/fn/${st.slug}/next?from=s4`, st.host);
    expect(done.status).toBe(200);
    expect(done.body).toContain('All set');
    expect(done.body).toContain('Thanks — you’ve reached the end of this funnel.');
    expect(hrefOf(done.body, 'data-owp-funnel-continue')).toBeUndefined();
    expect(canonicalOf(done.body)).toBe(`https://${st.host}/fn/${st.slug}`);
  });

  it('a form post on a step moves on with its submission and the link tags; the lead keeps the step; checkout goes to the platform', async () => {
    const st = await funnelSite();
    const page = await raw('GET', `/fn/${st.slug}?utm_source=ads`, st.host);
    expect(hrefOf(page.body, 'data-owp-funnel-continue')).toBe(`/fn/${st.slug}/next?from=s1&utm_source=ads`);
    const sent = await post(st.host, `/fn/${st.slug}`, readForm(page.body), { f_name: 'Ana', f_email: 'ana@funnel.test' });
    expect(sent.status, sent.body.slice(0, 300)).toBe(303);
    const [row, ...rest] = await rows(st);
    expect(rest).toEqual([]);
    expect(row!.meta?.context).toEqual({ funnelId: st.funnelId, stepId: 's1' });
    expect(sent.headers.location).toBe(`/fn/${st.slug}/next?from=s1&submission=${encodeURIComponent(row!.submissionId)}&utm_source=ads`);

    // The tag rule sends this visitor to the checkout, which needs the application.
    const routed = await raw('GET', sent.headers.location!, st.host);
    expect(routed.status).toBe(303);
    expect(routed.headers.location).toBe(`/fn/${st.slug}/2?utm_source=ads`);
    const pay = await raw('GET', routed.headers.location!, st.host);
    expect(pay.status).toBe(303);
    expect(pay.headers.location).toBe(`https://app.acme.test/fn/${encodeURIComponent(st.orgId)}/${st.slug}?step=2&utm_source=ads`);
    expect(pay.body).not.toContain('Pay here');
  });

  it('another org\'s funnel is not found on this domain, and the door is shut off a bound domain', async () => {
    // `site()` resets the bound domains, so the other org comes first and only
    // this one's host is bound while we ask it.
    const other = await funnelSite();
    const st = await funnelSite();
    // Premise: this host serves its own funnel, so the 404s below are not an unbound host.
    expect((await raw('GET', `/fn/${st.slug}`, st.host)).status).toBe(200);
    expect((await raw('GET', `/fn/${other.slug}`, st.host)).status).toBe(404);
    expect((await raw('GET', `/fn/${other.slug}/next?from=s1`, st.host)).status).toBe(404);
    // The org-pinned paths themselves: another org's is refused by the guard.
    const pub = (org: string, slug: string): string => `/host/openwop-app/public/${encodeURIComponent(org)}/funnels/${slug}/prerender`;
    expect((await raw('GET', pub(other.orgId, other.slug), st.host)).status).toBe(404);
    // Off a bound domain (the platform origin) the document door does not answer.
    expect((await raw('GET', pub(st.orgId, st.slug), `127.0.0.1:${PORT}`)).status).toBe(404);
    // A step index that is not a number is not a funnel path.
    expect((await raw('GET', `/fn/${st.slug}/two`, st.host)).status).toBe(404);
  });
});

