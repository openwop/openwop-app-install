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
import { AD_CLICK_MAX_AGE_MS, adClickFor, syncAdClick } from '../adClick.js';
import { setVisitorApiBase } from '../visitorApi.js';
import { __resetVisitorSignalForTests, noteLanding } from '../visitorSignal.js';
import { startSiteRuntime } from '../../../site-runtime/main.js';

const ORG = 'org-sf';
const WHEN = JSON.stringify({ type: 'equals', left: 'fields.topic', right: 'Sales' }).replace(/"/g, '&quot;');
const HTML = `<form data-owp-form method="post" action="?owp_form=s1#owp-form-s1">
<div data-owp-field="topic"><label for="t">Topic</label><select id="t" name="f_topic"><option value=""></option><option value="Sales">Sales</option><option value="Help">Help</option></select></div>
<div data-owp-field="company" data-owp-required data-owp-when="${WHEN}"><label for="c">Company</label><input type="text" id="c" name="f_company"><p data-owp-when-hint>Used only when…</p></div>
<button type="submit">Submit</button></form>`;

const regime = (value: 'opt-in' | 'opt-out', choices: string[] = []) => vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
  if (url.endsWith('/posture')) return new Response(JSON.stringify({ regime: value, choices }), { status: 200 });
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

  it('ADR 1323 D1: a condition on a box group reads every ticked option; a hidden group posts nothing and asks for nothing', () => {
    const has = JSON.stringify({ type: 'contains', left: 'fields.topics', right: 'Support' }).replace(/"/g, '&quot;');
    const onSize = JSON.stringify({ type: 'equals', left: 'fields.budget', right: 'big' }).replace(/"/g, '&quot;');
    document.body.innerHTML = `<form data-owp-form method="post" action="?owp_form=s1">
<div data-owp-field="topics" data-owp-multi><fieldset><legend>Topics</legend>
<input type="checkbox" id="p" name="f_topics" value="Pricing"><input type="checkbox" id="s" name="f_topics" value="Support"></fieldset></div>
<div data-owp-field="budget" data-owp-required data-owp-when="${has}"><fieldset><legend>Budget</legend>
<input type="radio" id="b1" name="f_budget" value="small"><input type="radio" id="b2" name="f_budget" value="big"></fieldset></div>
<div data-owp-field="size" data-owp-required data-owp-multi data-owp-when="${onSize}"><fieldset><legend>Size</legend>
<input type="checkbox" id="z1" name="f_size" value="S"><input type="checkbox" id="z2" name="f_size" value="M"></fieldset></div>
<input type="submit" value="Submit"></form>`;
    const stop = enhanceSiteForms(ORG);
    const field = (k: string): HTMLElement => document.querySelector(`[data-owp-field="${k}"]`)!;
    const tick = (id: string, on: boolean): void => { const i = document.querySelector<HTMLInputElement>(`#${id}`)!; i.checked = on; i.dispatchEvent(new Event('change', { bubbles: true })); };
    expect(field('budget').hidden).toBe(true);
    tick('p', true);
    expect(field('budget').hidden).toBe(true);
    tick('s', true); // the second box is the one the condition names
    expect(field('budget').hidden).toBe(false);
    const radios = ['b1', 'b2'].map((id) => document.querySelector<HTMLInputElement>(`#${id}`)!);
    expect(radios.map((r) => r.required)).toEqual([true, false]); // one required radio asks for one choice
    tick('b2', true);
    expect(field('size').hidden).toBe(false);
    const boxes = ['z1', 'z2'].map((id) => document.querySelector<HTMLInputElement>(`#${id}`)!);
    expect(boxes.map((b) => b.required)).toEqual([false, false]); // a box group is never "every box required"
    tick('z2', true);
    expect(new FormData(form()).getAll('f_topics')).toEqual(['Pricing', 'Support']);
    expect(data()).toMatchObject({ f_budget: 'big', f_size: 'M' });
    tick('s', false);
    expect(field('budget').hidden).toBe(true);
    expect(radios.every((r) => r.disabled && !r.required)).toBe(true);
    expect(data()).not.toHaveProperty('f_budget');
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

  // ADR 1289 D9 — the ad click the visit arrived with, under an advertising yes only.
  it('carries the consent token and the ad click only under an advertising yes; a withdrawal deletes the click', async () => {
    regime('opt-in', ['advertising']);
    await loadPosture(ORG);
    const landing = '?gclid=Cj0KCQ-x_1&fbclid=IwAR-1&gbraid=bad%20id';
    syncAdClick(ORG, landing);
    expect(localStorage.getItem(`owp:adclick:${ORG}`), 'nothing is kept before a yes').toBeNull();
    const stop = enhanceSiteForms(ORG);
    await recordChoice(ORG, false, { advertising: true });
    const now = Date.now(); // the form reads the click on the real clock
    syncAdClick(ORG, landing, now);
    send();
    expect(data()).toMatchObject({ owp_consent: 'tok-1', owp_gclid: 'Cj0KCQ-x_1', owp_fbclid: 'IwAR-1', owp_fbclid_at: String(now) });
    expect(data(), 'a malformed id is never kept').not.toHaveProperty('owp_gbraid');
    expect(data(), 'no analytics yes: no visitor key').not.toHaveProperty('owp_session');
    await recordChoice(ORG, false, { advertising: false });
    syncAdClick(ORG, '');
    expect(localStorage.getItem(`owp:adclick:${ORG}`)).toBeNull();
    send();
    expect(data()).not.toHaveProperty('owp_gclid');
    expect(data()).not.toHaveProperty('owp_consent');
    stop();
  });

  it('a kept click survives a page load before the settings arrive, and expires after 90 days', async () => {
    regime('opt-in', ['advertising']);
    await loadPosture(ORG);
    await recordChoice(ORG, false, { advertising: true });
    syncAdClick(ORG, '?gclid=Cj0-keep', 5_000);
    __resetVisitorConsentForTests(); // a new page: the stored yes, settings not loaded yet
    syncAdClick(ORG, '');
    expect(localStorage.getItem(`owp:adclick:${ORG}`), 'unknown is not a refusal').not.toBeNull();
    await loadPosture(ORG);
    expect(adClickFor(ORG, 5_000 + 1)).toEqual({ gclid: 'Cj0-keep' });
    expect(adClickFor(ORG, 5_000 + AD_CLICK_MAX_AGE_MS + 1)).toBeUndefined();
    expect(localStorage.getItem(`owp:adclick:${ORG}`)).toBeNull();
  });

  it('the runtime starts it on a page that has a form', async () => {
    regime('opt-out');
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: async () => undefined });
    await vi.waitFor(() => expect(box().hidden).toBe(true));
    stop();
  });
});
