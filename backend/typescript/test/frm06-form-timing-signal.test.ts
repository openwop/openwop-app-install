/**
 * unique-kill: backend/typescript/src/features/forms/submitTiming.ts — a public form submission sent faster than a person can type being delivered as a clean lead, or a slow or token-less real visitor being held on a form that did not opt in.
 *
 * Campaign Studio FRM-06 — the timing signal on the public submit.
 *
 * The claim: a submission that arrives sooner than MIN_FILL_MS after the form
 * was handed out is HELD (stored, flagged `timing`, delivered nowhere, same 201);
 * being slow never holds; a missing, forged or day-old token holds only on a form
 * that opted into the strict check; and an unreadable signing secret holds nothing.
 *
 * Sabotage (each run, each red): the lower bound never judged; a forged
 * signature accepted; a token for another form accepted; the public schema not
 * issuing a token; the submit path not reading the token; a strict form not
 * holding a missing token; a non-strict form holding a missing token; an
 * unreadable secret holding a strict form's lead; the strict setting not saved.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { issueTimingToken, judgeTiming, timingHolds, timingTokenReusable, MIN_FILL_MS, TOKEN_MAX_AGE_MS } from '../src/features/forms/submitTiming.js';

const SECRET = 'test-session-secret-at-least-32-characters-long';
let BASE: string; let server: http.Server; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = SECRET;
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_FORMS_MIN_FILL_MS;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'forms', 'crm']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });
afterEach(() => { process.env.OPENWOP_SESSION_SECRET = SECRET; delete process.env.OPENWOP_FORMS_MIN_FILL_MS; });

const T0 = 1_797_600_000_000;

describe('judgeTiming (pure)', () => {
  it('holds only the lower bound: under it is too_fast, at it and any time later the same day is ok', () => {
    const token = issueTimingToken('form:a', T0)!;
    expect(judgeTiming('form:a', token, T0)).toBe('too_fast');
    expect(judgeTiming('form:a', token, T0 + MIN_FILL_MS - 1)).toBe('too_fast');
    expect(judgeTiming('form:a', token, T0 + MIN_FILL_MS)).toBe('ok');
    // Twenty minutes with a screen reader, or a tab left open all afternoon: still ok.
    expect(judgeTiming('form:a', token, T0 + 20 * 60_000)).toBe('ok');
    expect(judgeTiming('form:a', token, T0 + TOKEN_MAX_AGE_MS)).toBe('ok');
    expect(judgeTiming('form:a', token, T0 + TOKEN_MAX_AGE_MS + 1)).toBe('stale');
  });

  it('a token is bound to its form and to this host\'s signature', () => {
    const token = issueTimingToken('form:a', T0)!;
    const later = T0 + 5_000;
    expect(judgeTiming('form:b', token, later)).toBe('invalid');
    const [stamp, sig] = token.split('.') as [string, string];
    // An attacker back-dating the stamp to look slow, keeping the old signature.
    expect(judgeTiming('form:a', `${(T0 - 60_000).toString(36)}.${sig}`, T0)).toBe('invalid');
    expect(judgeTiming('form:a', `${stamp}.${sig.slice(0, -2)}AA`, later)).toBe('invalid');
    expect(judgeTiming('form:a', stamp, later)).toBe('invalid');
    expect(judgeTiming('form:a', 'x'.repeat(200), later)).toBe('invalid');
    expect(judgeTiming('form:a', 42, later)).toBe('invalid');
    // Signed by this host but dated well in the future: not a render that happened.
    expect(judgeTiming('form:a', issueTimingToken('form:a', T0 + 10 * 60_000), T0)).toBe('invalid');
    for (const none of [undefined, null, '']) expect(judgeTiming('form:a', none, later)).toBe('missing');
  });

  it('what holds: too_fast always; missing, invalid and stale only on a strict form; never ok or unavailable', () => {
    const table = (form: { strictSpamCheck?: boolean }) => (['ok', 'too_fast', 'missing', 'invalid', 'stale', 'unavailable'] as const).map((v) => timingHolds(form, v));
    expect(table({})).toEqual([false, true, false, false, false, false]);
    expect(table({ strictSpamCheck: true })).toEqual([false, true, true, true, true, false]);
  });

  it('an unreadable secret issues no token and judges unavailable', () => {
    const token = issueTimingToken('form:a', T0)!;
    process.env.OPENWOP_SESSION_SECRET = 'short';
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(issueTimingToken('form:a', T0)).toBeUndefined();
      expect(judgeTiming('form:a', token, T0 + 5_000)).toBe('unavailable');
    } finally { process.env.NODE_ENV = prevEnv; }
  });

  it('the lower bound is configurable, and a nonsense value keeps the default', () => {
    const token = issueTimingToken('form:a', T0)!;
    process.env.OPENWOP_FORMS_MIN_FILL_MS = '0';
    expect(judgeTiming('form:a', token, T0)).toBe('ok');
    process.env.OPENWOP_FORMS_MIN_FILL_MS = '5000';
    expect(judgeTiming('form:a', token, T0 + 4_999)).toBe('too_fast');
    for (const bad of ['-1', 'fast', '1.5', '600000']) {
      process.env.OPENWOP_FORMS_MIN_FILL_MS = bad;
      expect(judgeTiming('form:a', token, T0 + MIN_FILL_MS - 1), bad).toBe('too_fast');
      expect(judgeTiming('form:a', token, T0 + MIN_FILL_MS), bad).toBe('ok');
    }
  });

  it('a re-rendered form may keep only a token this host signed that has not expired', () => {
    const token = issueTimingToken('form:a', T0)!;
    expect(timingTokenReusable('form:a', token, T0 + 100)).toBe(true);
    expect(timingTokenReusable('form:a', token, T0 + 60_000)).toBe(true);
    expect(timingTokenReusable('form:a', token, T0 + TOKEN_MAX_AGE_MS + 1)).toBe(false);
    expect(timingTokenReusable('form:b', token, T0 + 60_000)).toBe(false);
    expect(timingTokenReusable('form:a', undefined, T0)).toBe(false);
  });
});

type Row = { submissionId: string; flagged?: string; contactId?: string };
type Body = { orgId?: string; formId?: string; submissionId?: string; ok?: boolean; timingToken?: string; strictSpamCheck?: boolean; submissions?: Row[]; flaggedCount?: number };
interface Res { status: number; body: Body }
function client() {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]; }
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Body };
  };
  return { get: (p: string) => call('GET', p), post: (p: string, b?: unknown) => call('POST', p, b), patch: (p: string, b?: unknown) => call('PATCH', p, b) };
}
const FIELDS = [{ key: 'name', label: 'Name', type: 'text', required: true }, { key: 'email', label: 'Email', type: 'email', required: true }];
async function fixture(extra: Record<string, unknown> = {}): Promise<{ user: ReturnType<typeof client>; formId: string; F: string; PUB: string }> {
  const user = client();
  await user.post('/host/openwop-app/test/login', { email: `frm06-${Date.now()}-${n++}@acme.test` });
  const orgId = (await user.post('/host/openwop-app/orgs', { name: 'Timing Co' })).body.orgId!;
  const form = await user.post(`/host/openwop-app/forms/orgs/${orgId}/forms`, { title: 'Contact', fields: FIELDS, createToContact: true, ...extra });
  expect(form.status).toBe(201);
  const formId = form.body.formId!;
  const F = `/host/openwop-app/forms/orgs/${orgId}/forms/${formId}`;
  await user.patch(`${F}/status`, { status: 'published' });
  return { user, formId, F, PUB: `/host/openwop-app/public-forms/${encodeURIComponent(formId)}` };
}
const person = (i: number) => ({ name: `Person ${i}`, email: `p${i}-${Date.now()}@x.com` });
const rowsOf = async (user: ReturnType<typeof client>, F: string) => (await user.get(`${F}/submissions?limit=50`)).body;

describe('the public JSON door', () => {
  it('hands out a token with the form; sent straight back it is held, with the same answer a clean lead gets', async () => {
    const { user, F, PUB, formId } = await fixture();
    const schema = await client().get(PUB);
    expect(schema.status).toBe(200);
    expect(judgeTiming(formId, schema.body.timingToken)).toBe('too_fast');

    const fast = await client().post(`${PUB}/submit`, { values: person(1), timing: schema.body.timingToken });
    // The same form, the same visitor, three seconds after it was handed out.
    const slow = await client().post(`${PUB}/submit`, { values: person(2), timing: issueTimingToken(formId, Date.now() - 3_000) });
    expect([fast.status, slow.status]).toEqual([201, 201]);
    expect(Object.keys(fast.body).sort()).toEqual(Object.keys(slow.body).sort());

    const page = await rowsOf(user, F);
    const byId = new Map(page.submissions!.map((r) => [r.submissionId, r]));
    expect(byId.get(fast.body.submissionId!)).toMatchObject({ flagged: 'timing' });
    // Held means delivered nowhere: no CRM contact was made from it.
    expect(byId.get(fast.body.submissionId!)!.contactId).toBeUndefined();
    expect(byId.get(slow.body.submissionId!)!.flagged).toBeUndefined();
    expect(typeof byId.get(slow.body.submissionId!)!.contactId).toBe('string');
    expect(page.flaggedCount).toBe(1);
  });

  it('a form that did not opt in delivers a submission with no token, a forged one or a day-old one', async () => {
    const { user, F, PUB, formId } = await fixture();
    const stale = issueTimingToken(formId, Date.now() - TOKEN_MAX_AGE_MS - 60_000);
    for (const [i, timing] of [undefined, 'zzz.forged', stale].entries()) {
      const r = await client().post(`${PUB}/submit`, { values: person(10 + i), ...(timing !== undefined ? { timing } : {}) });
      expect(r.status).toBe(201);
    }
    const page = await rowsOf(user, F);
    expect(page.submissions!.map((r) => r.flagged)).toEqual([undefined, undefined, undefined]);
    expect(page.flaggedCount).toBe(0);
  });

  it('a strict form holds those three, still delivers a slow valid one, and the setting is saved and cleared', async () => {
    const { user, F, PUB, formId } = await fixture({ strictSpamCheck: true });
    expect((await user.get(F)).body.strictSpamCheck).toBe(true);
    const stale = issueTimingToken(formId, Date.now() - TOKEN_MAX_AGE_MS - 60_000);
    for (const [i, timing] of [undefined, 'zzz.forged', stale].entries()) {
      await client().post(`${PUB}/submit`, { values: person(20 + i), ...(timing !== undefined ? { timing } : {}) });
    }
    const ok = await client().post(`${PUB}/submit`, { values: person(29), timing: issueTimingToken(formId, Date.now() - 3_000) });
    let page = await rowsOf(user, F);
    expect(page.flaggedCount).toBe(3);
    expect(page.submissions!.filter((r) => r.flagged === 'timing')).toHaveLength(3);
    expect(page.submissions!.find((r) => r.submissionId === ok.body.submissionId)!.flagged).toBeUndefined();

    // Turned off again: a token-less submission is a clean lead once more.
    expect((await user.patch(F, { strictSpamCheck: false })).status).toBe(200);
    expect((await user.get(F)).body.strictSpamCheck).toBeUndefined();
    const after = await client().post(`${PUB}/submit`, { values: person(30) });
    page = await rowsOf(user, F);
    expect(page.submissions!.find((r) => r.submissionId === after.body.submissionId)!.flagged).toBeUndefined();
    // Anything but a boolean true is not an opt-in.
    expect((await user.patch(F, { strictSpamCheck: 'yes' })).status).toBe(200);
    expect((await user.get(F)).body.strictSpamCheck).toBeUndefined();
  });

  it('a filled decoy is still reported as the decoy, not as timing', async () => {
    const { user, F, PUB, formId } = await fixture();
    await client().post(`${PUB}/submit`, { values: { ...person(40), _hp_ref: 'x' }, timing: issueTimingToken(formId) });
    expect((await rowsOf(user, F)).submissions!.map((r) => r.flagged)).toEqual(['honeypot']);
  });
});
