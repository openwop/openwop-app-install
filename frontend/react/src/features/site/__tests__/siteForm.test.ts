/**
 * ADR 0295 correction 2026-12-15 — what the visitor runtime adds to a form the
 * server rendered on a custom domain: a conditional question shows only when it
 * applies, and the post carries the visitor key only when the visitor's decision
 * allows it, read at submit time. The markup below is the shape
 * `backend …/features/forms/siteForm.ts` emits (its own test pins the attributes).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enhanceSiteForms } from '../siteForm.js';
import { __resetVisitorConsentForTests, loadPosture, recordChoice } from '../visitorConsent.js';
import { setVisitorApiBase } from '../visitorApi.js';
import { __resetVisitorSignalForTests, noteLanding } from '../visitorSignal.js';
import { startSiteRuntime } from '../../../site-runtime/main.js';

const ORG = 'org-sf';
const WHEN = JSON.stringify({ type: 'equals', left: 'fields.topic', right: 'Sales' }).replace(/"/g, '&quot;');
const HTML = `<form data-owp-form method="post" action="?owp_form=s1#owp-form-s1">
<div data-owp-field="topic"><label for="t">Topic</label><select id="t" name="f_topic"><option value=""></option><option value="Sales">Sales</option><option value="Help">Help</option></select></div>
<div data-owp-field="company" data-owp-required data-owp-when="${WHEN}"><label for="c">Company</label><input type="text" id="c" name="f_company"><p data-owp-when-hint>Used only when…</p></div>
<button type="submit">Submit</button></form>`;

const regime = (value: 'opt-in' | 'opt-out') => vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
  if (url.endsWith('/posture')) return new Response(JSON.stringify({ regime: value }), { status: 200 });
  if (url.includes('/public-consent/') && init?.method === 'POST') return new Response(JSON.stringify({ ok: true, subjectToken: 'tok-1' }), { status: 201 });
  return new Response('{}', { status: 202 });
}));

const form = (): HTMLFormElement => document.querySelector('form')!;
const data = (): Record<string, unknown> => Object.fromEntries(new FormData(form()));
const box = (): HTMLElement => document.querySelector('[data-owp-field="company"]')!;
function choose(value: string): void {
  const select = document.querySelector<HTMLSelectElement>('#t')!;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}
const send = (): void => { form().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); };

beforeEach(() => { localStorage.clear(); __resetVisitorConsentForTests(); setVisitorApiBase(''); document.body.innerHTML = HTML; });
afterEach(() => { vi.unstubAllGlobals(); setVisitorApiBase('/api'); document.body.innerHTML = ''; });

describe('a server-rendered form with the visitor runtime', () => {
  it('shows a conditional question only when it applies, and never posts a hidden one', () => {
    const stop = enhanceSiteForms(ORG);
    const company = document.querySelector<HTMLInputElement>('#c')!;
    expect(box().hidden).toBe(true);
    choose('Sales');
    expect(box().hidden).toBe(false);
    expect(company.required).toBe(true);
    expect(box().querySelector<HTMLElement>('[data-owp-when-hint]')!.hidden).toBe(true);
    company.value = 'Acme';
    expect(data()).toMatchObject({ f_company: 'Acme' });
    choose('Help');
    expect(box().hidden).toBe(true);
    expect(data()).not.toHaveProperty('f_company');
    stop();
  });

  it('carries the visitor key only while the visitor allows it', async () => {
    regime('opt-in');
    await loadPosture(ORG);
    const stop = enhanceSiteForms(ORG);
    send();
    expect(data()).not.toHaveProperty('owp_session');
    await recordChoice(ORG, true);
    send();
    expect(data()).toMatchObject({ owp_session: expect.stringMatching(/^vk-/), owp_consent: 'tok-1' });
    await recordChoice(ORG, false);
    send();
    expect(data()).not.toHaveProperty('owp_session');
    expect(data()).not.toHaveProperty('owp_consent');
    stop();
  });

  it('carries the tags the visit arrived with on an earlier page, only while the visitor allows it', async () => {
    sessionStorage.clear(); __resetVisitorSignalForTests();
    regime('opt-in');
    await loadPosture(ORG);
    window.history.replaceState(null, '', '/?utm_campaign=aug');
    noteLanding(ORG);
    window.history.replaceState(null, '', '/p/contact');
    const stop = enhanceSiteForms(ORG);
    send();
    expect(data()).not.toHaveProperty('owp_utm_campaign');
    await recordChoice(ORG, true);
    send();
    expect(data()).toMatchObject({ owp_utm_campaign: 'aug' });
    stop(); __resetVisitorSignalForTests(); sessionStorage.clear(); window.history.replaceState(null, '', '/');
  });

  it('the runtime starts it on a page that has a form', async () => {
    regime('opt-out');
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: async () => undefined });
    await vi.waitFor(() => expect(box().hidden).toBe(true));
    stop();
  });
});
