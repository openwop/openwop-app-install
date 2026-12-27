/**
 * ADR 0955 P4(a) — the per-sender deliverability breaker and the sender-domain precondition.
 *
 * Exit criteria (ADR 0955 phase table, P4): a synthetic complaint spike pauses only that sender;
 * resume needs a person. Warm-up caps and the resume approval kind are P4b.
 *
 * Sabotage witnessed (each reds the named case, restored after):
 *  - the minimum-volume floor removed (one complaint on a tiny list pauses)   → "below the floor"
 *  - the bounce dedup removed (a redelivered batch counts twice)             → "redelivery"
 *  - the pause scoped tenant-wide (no orgId in the state key)                → "only that sender"
 *  - `checkChannelEligibility` ignoring the pause                            → "the journey refuses"
 *  - the sender-auth check ignoring DMARC                                     → "SPF and DMARC"
 *
 *  - the route's `req.cookieSession` person check removed                    → "resume needs a person"
 *
 * ADR 0955 D12 (P7, LIF-07), the sending-domain guide. Sabotage witnessed:
 *  - `unknown` (a key that cannot read) mapped to verified                    → "SendGrid is read live"
 *  - a domain SendGrid does not know mapped to pending, not failed            → "SendGrid is read live"
 *  - the send guard ignoring a DKIM `failed`                                   → "DKIM failed refuses"
 *  - the guard refusing on `unknown` too                                       → "DKIM failed refuses"
 *  - the refresh limit removed                                                 → "the guide route"
 *
 * CORRECTED (grade-tests w73, TST-DRH): this note used to say the auth layer refuses a caller
 * with no browser session first (a 401), so the route's `req.cookieSession` check could not be
 * witnessed. MEASURED at 9f4cca7d4: the bare POST is answered 403 `forbidden_scope` /
 * `person_required` by the route itself, so the case now pins that exact refusal and the check
 * is the gate it reaches.
 */
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { recordBounceSignal, recordSends, senderPaused, getSenderHealth } from '../src/features/crm/senderHealth.js';
import { checkChannelEligibility } from '../src/features/crm/channelEligibility.js';
import { createContact } from '../src/features/crm/contactsService.js';
import { recordConsent } from '../src/features/consent/consentService.js';
import { createCampaign, createTemplate, sendCampaign, setEmailSender, type EmailProvider } from '../src/features/email/emailService.js';
import { __setSenderAuthResolverForTests, checkSenderDomain } from '../src/features/email/senderAuth.js';
import { __resetDomainAuthForTests, claimDomainRefresh, readDomainAuth, type DomainAuth } from '../src/features/email/domainAuth.js';

// ADR 0955 D12 — the provider read goes through the real `brokeredFetch` everywhere else; here
// one fake answers for SendGrid, because the broker pins requests to api.sendgrid.com.
const sg = vi.hoisted(() => ({ calls: [] as Array<{ url: string; method?: string; provider: string }>, answer: null as null | ((deps?: { actingUserId?: string }) => unknown) }));
vi.mock('../src/host/brokeredEgress.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/host/brokeredEgress.js')>();
  return {
    ...actual,
    brokeredFetch: async (deps: Parameters<typeof actual.brokeredFetch>[0], opts: Parameters<typeof actual.brokeredFetch>[1]) => {
      if (!sg.answer) return actual.brokeredFetch(deps, opts);
      sg.calls.push({ url: opts.url, ...(opts.method ? { method: opts.method } : {}), provider: opts.provider });
      return sg.answer(deps);
    },
  };
});
const sgReply = (status: number, body: unknown) => () => ({ outcome: 'sent', res: new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }), provenance: {} });

let BASE = '';
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  process.env.OPENWOP_EMAIL_LINK_BASE_URL = 'https://app.example';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server has no TCP address');
  BASE = `http://127.0.0.1:${address.port}`;
  for (const id of ['email', 'crm', 'consent', 'users']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
}, 120_000);
afterAll(async () => { __setSenderAuthResolverForTests(null); await new Promise<void>((r) => server.close(() => r())); });

const T = () => `org:p4-${randomBytes(3).toString('hex')}`;
const NOW = new Date('2026-10-20T12:00:00Z');

describe('ADR 0955 D7 — the breaker', () => {
  it('below the floor nothing pauses; a complaint spike over the floor pauses only that sender', async () => {
    const t = T();
    await recordSends(t, 'org-a', 100, NOW);
    expect(await recordBounceSignal(t, 'org-a', 'complaint', 'x1@example.test', NOW)).toBe(false); // 100 < 500
    await recordSends(t, 'org-a', 900, NOW);
    await recordSends(t, 'org-b', 1000, NOW);
    // 1000 sent, 2 complaints = 0.2 % > 0.1 %
    expect(await recordBounceSignal(t, 'org-a', 'complaint', 'x2@example.test', NOW)).toBe(true);
    expect(await senderPaused(t, 'org-a')).toBe(true);
    expect(await senderPaused(t, 'org-b')).toBe(false);
    expect((await getSenderHealth(t, 'org-a', NOW)).state).toMatchObject({ paused: true, reason: 'complaints' });
  });

  it('a redelivered bounce counts once', async () => {
    const t = T();
    await recordSends(t, 'org-a', 1000, NOW);
    for (let i = 0; i < 25; i++) await recordBounceSignal(t, 'org-a', 'bounced', 'same@example.test', NOW);
    expect((await getSenderHealth(t, 'org-a', NOW)).window.hardBounces).toBe(1);
    expect(await senderPaused(t, 'org-a')).toBe(false);
  });

  it('the journey refuses a paused sender’s marketing email, never its receipts', async () => {
    const t = T();
    const c = await createContact({ tenantId: t, name: 'Rae', email: `rae-${randomBytes(3).toString('hex')}@example.test` });
    await recordConsent({ tenantId: t, subjectKey: c.contactId, categories: { 'marketing.email': true }, source: 'test' });
    await recordSends(t, 'org-p', 1000, new Date());
    await recordBounceSignal(t, 'org-p', 'complaint', 'a@example.test', new Date());
    await recordBounceSignal(t, 'org-p', 'complaint', 'b@example.test', new Date());
    expect(await checkChannelEligibility(t, 'org-p', c.contactId, 'email')).toMatchObject({ eligible: false, reason: 'deliverability_paused' });
    expect(await checkChannelEligibility(t, 'org-p', c.contactId, 'email', { purpose: 'transactional' })).toMatchObject({ eligible: true });
    expect(await checkChannelEligibility(t, 'org-other', c.contactId, 'email')).toMatchObject({ eligible: true });
  });

  it('the broadcast refuses up front with 409 sending_paused', async () => {
    const t = T();
    await setEmailSender(t, t, { senderAddress: 'news@mailco.test', postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, 'u');
    await createContact({ tenantId: t, name: 'Ann', email: `ann-${randomBytes(3).toString('hex')}@x.test` });
    const tpl = await createTemplate({ tenantId: t, orgId: t, name: 'T', subject: 'S', body: 'B', createdBy: 'u' });
    const cmp = await createCampaign({ tenantId: t, orgId: t, templateId: tpl.templateId, createdBy: 'u' });
    await recordSends(t, t, 1000, new Date());
    await recordBounceSignal(t, t, 'complaint', 'a@example.test', new Date());
    await recordBounceSignal(t, t, 'complaint', 'b@example.test', new Date());
    const provider: EmailProvider = { id: 'capture', async send() { throw new Error('must not send'); } };
    await expect(sendCampaign(t, t, cmp.campaignId, { provider })).rejects.toMatchObject({ httpStatus: 409, details: { reason: 'sending_paused' } });
  });
});

// ── Resume through the HTTP boundary ──
interface Res { status: number; body: Record<string, unknown> }
function client(): { call: (m: string, p: string, b?: unknown, h?: Record<string, string>) => Promise<Res> } {
  let cookie = '';
  return {
    call: async (method, path, body, headers = {}) => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
      const parsed: unknown = await res.json().catch(() => ({}));
      const out: Record<string, unknown> = {};
      if (typeof parsed === 'object' && parsed !== null) for (const [k, v] of Object.entries(parsed)) out[k] = v;
      return { status: res.status, body: out };
    },
  };
}

describe('ADR 0955 D7 — resume needs a person', () => {
  it('a signed-in admin resumes through the page; a call without a browser session is refused', async () => {
    const tenantId = T();
    const owner = client();
    expect((await owner.call('POST', '/host/openwop-app/test/login', { email: `p4-${randomBytes(3).toString('hex')}@acme.test`, tenantId })).status).toBe(201);
    const org = await owner.call('POST', '/host/openwop-app/orgs', { name: 'Client (synthetic)' });
    const orgId = String(org.body.orgId);
    await recordSends(tenantId, orgId, 1000, new Date());
    await recordBounceSignal(tenantId, orgId, 'complaint', 'a@example.test', new Date());
    await recordBounceSignal(tenantId, orgId, 'complaint', 'b@example.test', new Date());
    const health = await owner.call('GET', `/host/openwop-app/email/orgs/${orgId}/deliverability`);
    expect(health.status, JSON.stringify(health.body)).toBe(200);
    expect(health.body).toMatchObject({ state: { paused: true }, canResume: true });
    // No browser session and no credentials: the route's own person check answers
    // (MEASURED w73: 403, not an auth-layer 401 — see the header note).
    const bare = await fetch(`${BASE}/host/openwop-app/email/orgs/${orgId}/deliverability/resume`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(bare.status).toBe(403);
    const refusal: unknown = await bare.json();
    expect(refusal).toMatchObject({ error: 'forbidden_scope', details: { reason: 'person_required' } });
    expect(await senderPaused(tenantId, orgId)).toBe(true);
    const ok = await owner.call('POST', `/host/openwop-app/email/orgs/${orgId}/deliverability/resume`, {});
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(await senderPaused(tenantId, orgId)).toBe(false);
    expect((await getSenderHealth(tenantId, orgId)).state).toMatchObject({ paused: false, resumedBy: expect.any(String) });
  });
});

describe('ADR 0955 D7 — the sender-domain precondition', () => {
  it('SPF and DMARC must both be published; an outage is its own refusal; DKIM is not claimed', async () => {
    const zone: Record<string, string[][] | Error> = {
      'good.test': [['v=spf1 include:_spf.example ~all']],
      '_dmarc.good.test': [['v=DMARC1; p=none']],
      'nodmarc.test': [['v=spf1 -all']],
      '_dmarc.nodmarc.test': Object.assign(new Error('nx'), { code: 'ENOTFOUND' }),
      'down.test': Object.assign(new Error('timeout'), { code: 'ETIMEOUT' }),
    };
    __setSenderAuthResolverForTests(async (name) => {
      const v = zone[name];
      if (!v) throw Object.assign(new Error('nx'), { code: 'ENODATA' });
      if (v instanceof Error) throw v;
      return v;
    });
    expect(await checkSenderDomain('good.test')).toMatchObject({ ok: true, missing: [] });
    expect(await checkSenderDomain('nodmarc.test')).toMatchObject({ ok: false, missing: ['dmarc'] });
    expect(await checkSenderDomain('down.test')).toMatchObject({ ok: false, unverifiable: true });

    const t = T();
    await setEmailSender(t, t, { senderAddress: 'news@nodmarc.test', postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, 'u');
    await createContact({ tenantId: t, name: 'Bo', email: `bo-${randomBytes(3).toString('hex')}@x.test` });
    const tpl = await createTemplate({ tenantId: t, orgId: t, name: 'T', subject: 'S', body: 'B', createdBy: 'u' });
    const cmp = await createCampaign({ tenantId: t, orgId: t, templateId: tpl.templateId, createdBy: 'u' });
    const provider: EmailProvider = { id: 'capture', async send() { /* ok */ } };
    // Toggle OFF: no precondition.
    await expect(sendCampaign(t, t, cmp.campaignId, { provider })).resolves.toBeTruthy();
    const d = getToggleDefault('email.sender-auth');
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    try {
      const cmp2 = await createCampaign({ tenantId: t, orgId: t, templateId: tpl.templateId, createdBy: 'u' });
      await expect(sendCampaign(t, t, cmp2.campaignId, { provider })).rejects.toMatchObject({ details: { reason: 'sender_unauthenticated', missing: ['dmarc'] } });
    } finally { if (d) await saveConfig({ ...d, status: 'off' }, 'test'); }
  });
});

describe('ADR 0955 D12 — the sending-domain guide', () => {
  const deps = { tenantId: 't-d12', orgId: 'o-d12', actingUserId: 'u-d12' };
  const row = (valid: boolean) => ({ id: 1, domain: 'brand.test', subdomain: 'em1', valid, dns: {
    mail_cname: { valid, type: 'cname', host: 'em1.brand.test', data: 'u1.wl.sendgrid.net' },
    dkim1: { valid, type: 'cname', host: 's1._domainkey.brand.test', data: 's1.domainkey.u1.wl.sendgrid.net' },
  } });

  it('SendGrid is read live; anything it cannot answer is unknown, never passed; others are checked by hand', async () => {
    __resetDomainAuthForTests(); sg.calls.length = 0;
    try {
      sg.answer = sgReply(200, [row(true)]);
      const ok = await readDomainAuth(deps, 'sendgrid', 'Brand.Test');
      expect(ok).toMatchObject({ provider: 'sendgrid', domain: 'brand.test', status: 'verified' });
      expect(ok.records).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'dkim', type: 'CNAME', host: 's1._domainkey.brand.test', valid: true }),
        expect.objectContaining({ kind: 'return-path', host: 'em1.brand.test' }),
      ]));
      expect(sg.calls[0]).toMatchObject({ provider: 'sendgrid', method: 'GET' });
      expect(sg.calls[0]!.url).toContain('/v3/whitelabel/domains?domain=brand.test');
      // Cached for an hour: a second look does not ask again.
      await readDomainAuth(deps, 'sendgrid', 'brand.test');
      expect(sg.calls).toHaveLength(1);

      const fresh = async (answer: () => unknown, provider = 'sendgrid'): Promise<DomainAuth> => { __resetDomainAuthForTests(); sg.answer = answer; return readDomainAuth(deps, provider, 'brand.test'); };
      expect(await fresh(sgReply(200, [row(false)]))).toMatchObject({ status: 'pending' });
      expect(await fresh(sgReply(200, [{ ...row(true), domain: 'other.test' }]))).toMatchObject({ status: 'failed', reason: 'not_set_up' });
      expect(await fresh(sgReply(403, { errors: [{ message: 'access forbidden' }] }))).toMatchObject({ status: 'unknown', reason: 'key_cannot_read' });
      expect(await fresh(sgReply(503, {}))).toMatchObject({ status: 'unknown', reason: 'provider_unreachable' });
      expect(await fresh(() => ({ outcome: 'no_connection' }))).toMatchObject({ status: 'unknown', reason: 'not_connected' });
      // An unknown is not cached: the next look asks again.
      const before = sg.calls.length;
      await readDomainAuth(deps, 'sendgrid', 'brand.test');
      expect(sg.calls.length).toBe(before + 1);
      // Each user reads with their own connection: one user's answer is never served to another.
      __resetDomainAuthForTests();
      sg.answer = (d) => sgReply(200, d?.actingUserId === 'u-other' ? [row(true)] : [])();
      const mine = await readDomainAuth(deps, 'sendgrid', 'brand.test');
      const theirs = await readDomainAuth({ ...deps, actingUserId: 'u-other' }, 'sendgrid', 'brand.test');
      expect([mine.status, theirs.status]).toEqual(['failed', 'verified']);
      expect((await readDomainAuth(deps, 'sendgrid', 'brand.test')).status, 'each answer is cached for its own user').toBe('failed');
      // Postmark's server token cannot read domains; SES connects as SMTP: both by hand, no call.
      for (const p of ['postmark', 'ses', 'smtp']) {
        const n = sg.calls.length;
        expect(await fresh(sgReply(200, [row(true)]), p)).toMatchObject({ status: 'unknown', reason: 'manual_check' });
        expect(sg.calls.length).toBe(n);
      }
    } finally { sg.answer = null; __resetDomainAuthForTests(); }
  });

  it('DKIM failed refuses a broadcast; pending and unknown do not', async () => {
    __setSenderAuthResolverForTests(async (name) => {
      if (name === 'brand.test') return [['v=spf1 -all']];
      if (name === '_dmarc.brand.test') return [['v=DMARC1; p=none']];
      throw Object.assign(new Error('nx'), { code: 'ENODATA' });
    });
    const t = T();
    await setEmailSender(t, t, { senderAddress: 'news@brand.test', postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, 'u');
    await createContact({ tenantId: t, name: 'Di', email: `di-${randomBytes(3).toString('hex')}@x.test` });
    const tpl = await createTemplate({ tenantId: t, orgId: t, name: 'T', subject: 'S', body: 'B', createdBy: 'u' });
    const withDkim = (status: DomainAuth['status']): EmailProvider => ({
      id: 'capture', async send() { /* ok */ },
      async domainAuth(domain) { return { provider: 'sendgrid', domain, status, records: [], checkedAt: NOW.toISOString() }; },
    });
    const d = getToggleDefault('email.sender-auth');
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    try {
      const c1 = await createCampaign({ tenantId: t, orgId: t, templateId: tpl.templateId, createdBy: 'u' });
      await expect(sendCampaign(t, t, c1.campaignId, { provider: withDkim('failed') })).rejects.toMatchObject({ details: { reason: 'sender_dkim_failed', domain: 'brand.test', provider: 'sendgrid' } });
      for (const s of ['pending', 'unknown'] as const) {
        const c = await createCampaign({ tenantId: t, orgId: t, templateId: tpl.templateId, createdBy: 'u' });
        await expect(sendCampaign(t, t, c.campaignId, { provider: withDkim(s) })).resolves.toBeTruthy();
      }
    } finally { if (d) await saveConfig({ ...d, status: 'off' }, 'test'); }
  });

  it('the guide route shows SPF and DMARC from DNS, no provider without a connection, and limits refresh', async () => {
    __resetDomainAuthForTests();
    __setSenderAuthResolverForTests(async (name) => {
      if (name === 'guide.test') return [['v=spf1 include:_spf.example ~all']];
      throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
    });
    const tenantId = T();
    const owner = client();
    expect((await owner.call('POST', '/host/openwop-app/test/login', { email: `d12-${randomBytes(3).toString('hex')}@acme.test`, tenantId })).status).toBe(201);
    const orgId = String((await owner.call('POST', '/host/openwop-app/orgs', { name: 'Client (synthetic)' })).body.orgId);
    const path = `/host/openwop-app/email/orgs/${orgId}/domain-auth`;
    expect((await owner.call('GET', path)).body).toMatchObject({ domain: null });
    await setEmailSender(tenantId, orgId, { senderAddress: 'hi@guide.test' }, 'u');
    const r = await owner.call('GET', path);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ domain: 'guide.test', provider: null, auth: null, spf: 'present', dmarc: 'missing', dmarcStart: 'v=DMARC1; p=none' });
    for (let i = 0; i < 6; i++) expect((await owner.call('GET', `${path}?refresh=1`)).status).toBe(200);
    const limited = await owner.call('GET', `${path}?refresh=1`);
    expect(limited.status).toBe(429);
    expect(limited.body).toMatchObject({ details: { reason: 'domain_check_rate_limited' } });
    // A plain read is never limited.
    expect((await owner.call('GET', path)).status).toBe(200);
    expect(() => claimDomainRefresh({ tenantId, orgId })).toThrow();
    __resetDomainAuthForTests();
  });
});
