/**
 * What a visitor does on a tested page reaches the server with their key: a form
 * submission (so the server can record it as their conversion) and a click on the main
 * button.
 *
 * Drives the REAL `FrontPage`, section renderer, form renderer, consent core and beacon;
 * only `fetch` is stubbed. Red when: the form posts without the visitor key (the defect),
 * posts it without consent, loses the campaign of an earlier page; a click is sent as a
 * conversion, twice, from a secondary button, or on a page with no test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { __resetVisitorConsentForTests, loadPosture, recordChoice } from '../visitorConsent.js';
import { __resetVisitorSignalForTests } from '../visitorSignal.js';
import { FrontPage } from '../FrontPage.js';

vi.mock('../../../client/useDemoMode.js', () => ({ useDemoMode: () => false }));
vi.mock('../heatCapture.js', () => ({ startHeatCapture: async () => () => {} }));
vi.mock('../webVitalsBeacon.js', () => ({ reportWebVitals: () => {} }));

const ORG = 'org-conv';
const EXP = { experimentId: 'pexp:1', variant: 'b' };
interface Call { url: string; body: Record<string, unknown> }
const calls: Call[] = [];
let tested = true;
let choices: string[] = [];

function stub(regime: 'opt-in' | 'opt-out'): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
    const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/posture')) return json({ regime, choices });
    if (init?.method === 'POST' && url.includes('/public-consent/')) return json({ ok: true, subjectToken: 'tok-ad' }, 201);
    if (url.endsWith('/collect')) return json({ recorded: true }, 201);
    if (url.endsWith('/submit')) return json({ ok: true, submissionId: 'sub:1' }, 201);
    if (url.includes('/public-forms/')) return json({ formId: 'form:1', title: 'Sign up', fields: [{ key: 'name', label: 'Your name', type: 'text' }], honeypotField: '_hp_ref' });
    if (!url.includes('/pages/launch')) return json({}, 404);
    return json({
      slug: 'launch', title: 'Launch', updatedAt: '2026-12-15T00:00:00.000Z',
      sections: [
        { sectionId: 'h', type: 'hero', data: { heading: 'Launch', ctaLabel: 'Get started', ctaUrl: '#signup', ctaLabel2: 'Read more', ctaUrl2: '#more' } },
        { sectionId: 'f', type: 'form', data: { formId: 'form:1' } },
      ],
      seo: { title: 'Launch', description: '', canonicalUrl: '', ogTitle: 'Launch', ogDescription: '', noindex: false },
      ...(tested ? { experiment: EXP } : {}),
    });
  }));
}
const open = async (): Promise<void> => {
  render(<MemoryRouter><FrontPage orgId={ORG} slug="launch" surface="slug" /></MemoryRouter>);
  await screen.findByRole('link', { name: /Get started/ });
  await act(async () => { await loadPosture(ORG); });
};
const submitted = async (): Promise<Record<string, unknown>> => {
  fireEvent.change(await screen.findByLabelText(/Your name/), { target: { value: 'Ada' } });
  fireEvent.click(screen.getByRole('button', { name: /submit/i }));
  await waitFor(() => expect(calls.some((c) => c.url.endsWith('/submit'))).toBe(true));
  return calls.find((c) => c.url.endsWith('/submit'))!.body;
};
const clicks = (): Array<Record<string, unknown>> => calls.filter((c) => c.url.endsWith('/collect') && c.body.name === 'cta.clicked').map((c) => c.body);

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); calls.length = 0; tested = true; choices = [];
  __resetVisitorConsentForTests(); __resetVisitorSignalForTests();
  window.history.replaceState(null, '', '/p/launch?utm_source=news&utm_campaign=aug');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('a form on a site page', () => {
  it('posts the visitor key of the page view, and the campaign of the visit', async () => {
    stub('opt-out');
    await open();
    const pageview = calls.find((c) => c.body.type === 'pageview')!.body;
    window.history.replaceState(null, '', '/p/launch'); // the tags were on an earlier page
    const body = await submitted();
    expect(pageview.sessionKey).toMatch(/^vk-/);
    expect(body).toMatchObject({ sessionKey: pageview.sessionKey, utm: { utm_source: 'news', utm_campaign: 'aug' } });
  });

  it('without consent it posts no visitor key, and still posts', async () => {
    stub('opt-in');
    await open();
    const body = await submitted();
    expect(body.values).toMatchObject({ name: 'Ada' });
    expect(body).not.toHaveProperty('sessionKey');
    expect(body).not.toHaveProperty('consentToken');
  });

  // ADR 1289 D9 — an app page keeps the click its address carried (the consent banner
  // syncs it; the site runtime does this only on custom domains), and the form sends it.
  it('under an advertising yes it posts the consent token and the ad click the page arrived with', async () => {
    choices = ['advertising'];
    window.history.replaceState(null, '', '/p/launch?gclid=Cj0-app');
    stub('opt-in');
    await open();
    await act(async () => { await recordChoice(ORG, false, { advertising: true }); });
    window.history.replaceState(null, '', '/p/launch'); // the click was on the landing address
    const body = await submitted();
    expect(body).toMatchObject({ consentToken: 'tok-ad', adClick: { gclid: 'Cj0-app' } });
    expect(body, 'no analytics yes: no visitor key').not.toHaveProperty('sessionKey');
  });
});

describe('the main button of a tested page', () => {
  it('sends one stamped click event, not a conversion, and only for the main button', async () => {
    stub('opt-out');
    await open();
    fireEvent.click(screen.getByRole('link', { name: /Read more/ }));
    expect(clicks()).toEqual([]);
    fireEvent.click(screen.getByRole('link', { name: /Get started/ }));
    fireEvent.click(screen.getByRole('link', { name: /Get started/ }));
    expect(clicks()).toHaveLength(1);
    expect(clicks()[0]).toMatchObject({ type: 'event', experiment: { id: 'pexp:1', variant: 'b' }, sessionKey: expect.stringMatching(/^vk-/) });
  });

  it('sends nothing without consent, or on a page with no test', async () => {
    stub('opt-in');
    await open();
    fireEvent.click(screen.getByRole('link', { name: /Get started/ }));
    cleanup();
    __resetVisitorConsentForTests(); __resetVisitorSignalForTests();
    tested = false;
    stub('opt-out');
    await open();
    fireEvent.click(screen.getByRole('link', { name: /Get started/ }));
    expect(clicks()).toEqual([]);
  });
});
