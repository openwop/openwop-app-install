/**
 * The visitor's source (campaign tags, referrer) and key, from the page a visitor
 * opens to the analytics collect route.
 *
 * Drives the REAL `FrontPage` with the real consent core and beacon; only `fetch` is
 * stubbed. What breaks it: a page view sent only on an experiment page (the defect),
 * one without its tags or referrer, two for one visit, one before consent, tags kept
 * on the device without consent, or an internal page reported as the referrer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { __resetVisitorConsentForTests, loadPosture, recordChoice } from '../visitorConsent.js';
import { __resetVisitorSignalForTests, noteLanding, utmParams, visitorSignal } from '../visitorSignal.js';
import { FrontPage } from '../FrontPage.js';
import { BlogPage } from '../BlogPage.js';
import { BlogPostPage } from '../BlogPostPage.js';
import { PricingPage } from '../PricingPage.js';
import { StorefrontPage } from '../../commerce/StorefrontPage.js';
import { FunnelViewerPage } from '../../funnels/viewer/FunnelViewerPage.js';
import { SYSTEM_SITE_ORG } from '../../cms/cmsClient.js';

vi.mock('../../../client/useDemoMode.js', () => ({ useDemoMode: () => false }));
const heatStarts = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../heatCapture.js', () => ({ startHeatCapture: async (o: Record<string, unknown>) => { heatStarts.push(o); return () => {}; } }));
vi.mock('../webVitalsBeacon.js', () => ({ reportWebVitals: () => {} }));

const ORG = 'org-sig';
const SRC = `owp:src:${ORG}`;
interface Call { url: string; body: Record<string, unknown> }
const calls: Call[] = [];
let experiment: { experimentId: string; variant: string } | undefined;
let layoutVersion: number | undefined;

function stub(regime: 'opt-in' | 'opt-out'): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
    const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/posture')) return json({ regime });
    if (url.includes('/public-consent/')) return json({ ok: true, subjectToken: 'tok-1' }, 201);
    if (url.endsWith('/collect')) return json({ recorded: true }, 201);
    const slug = /\/pages\/([^/?]+)/.exec(url)?.[1];
    if (!slug) return json({}, 404);
    return json({
      slug, title: slug, updatedAt: '2026-12-15T00:00:00.000Z',
      sections: [{ sectionId: 's', type: 'richText', data: { heading: `Page ${slug}`, text: 'Body' } }],
      seo: { title: slug, description: '', canonicalUrl: '', ogTitle: slug, ogDescription: '', noindex: false },
      ...(experiment ? { experiment } : {}),
      ...(layoutVersion !== undefined ? { layoutVersion } : {}),
    });
  }));
}
const pageviews = (): Array<Record<string, unknown>> => calls.filter((c) => c.url.endsWith(`/public-analytics/${ORG}/collect`)).map((c) => c.body);
const ui = (slug: string): JSX.Element => <MemoryRouter><FrontPage orgId={ORG} slug={slug} surface="slug" /></MemoryRouter>;
const arriveAt = (path: string, referrer = ''): void => {
  window.history.replaceState(null, '', path);
  Object.defineProperty(document, 'referrer', { value: referrer, configurable: true });
};

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); calls.length = 0; experiment = undefined; layoutVersion = undefined; heatStarts.length = 0;
  __resetVisitorConsentForTests(); __resetVisitorSignalForTests();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); Reflect.deleteProperty(document, 'referrer'); window.history.replaceState(null, '', '/'); });

describe('the page view of a public page', () => {
  it('a page with no experiment sends one, with its campaign tags and external referrer', async () => {
    stub('opt-out');
    arriveAt('/p/launch?utm_source=news&utm_campaign=aug&utm_id=ad-7&gclid=x', 'https://social.example/post/1?token=secret');
    const view = render(ui('launch'));
    await screen.findByText('Page launch');
    await waitFor(() => expect(pageviews()).toHaveLength(1));
    const sent = pageviews()[0]!;
    expect(sent).toMatchObject({
      type: 'pageview', path: '/p/launch',
      utm: { source: 'news', campaign: 'aug', id: 'ad-7' },
      referrer: 'https://social.example/post/1',
    });
    expect(sent.sessionKey).toMatch(/^vk-/);
    expect(sent.experiment).toBeUndefined();
    view.rerender(ui('launch'));
    await act(async () => { await recordChoice(ORG, true); });
    expect(pageviews(), 'a rerender and a later consent change send no second page view').toHaveLength(1);
  });

  it('an experiment page sends one page view, stamped, not two', async () => {
    stub('opt-out');
    experiment = { experimentId: 'pexp:1', variant: 'b' };
    arriveAt('/p/launch?utm_source=news');
    render(ui('launch'));
    await waitFor(() => expect(pageviews()).toHaveLength(1));
    expect(pageviews()[0]).toMatchObject({ experiment: { id: 'pexp:1', variant: 'b' }, utm: { source: 'news' } });
  });

  it('a second page of the visit is its own page view and does not repeat the arrival', async () => {
    stub('opt-out');
    arriveAt('/p/one?utm_source=news', 'https://social.example/post');
    const view = render(ui('one'));
    await waitFor(() => expect(pageviews()).toHaveLength(1));
    window.history.replaceState(null, '', '/p/two');
    view.rerender(ui('two'));
    await waitFor(() => expect(pageviews()).toHaveLength(2));
    expect(pageviews()[1]).toMatchObject({ path: '/p/two' });
    expect(pageviews()[1]).not.toHaveProperty('utm');
    expect(pageviews()[1]).not.toHaveProperty('referrer');
  });

  it('opt-in: nothing is sent or kept until Accept, then the page view still has its source', async () => {
    stub('opt-in');
    arriveAt('/p/launch?utm_campaign=aug');
    render(ui('launch'));
    await screen.findByText('Page launch');
    await act(async () => { await loadPosture(ORG); });
    expect(pageviews()).toEqual([]);
    expect(sessionStorage.getItem(SRC)).toBeNull();
    await act(async () => { await recordChoice(ORG, true); });
    await waitFor(() => expect(pageviews()).toHaveLength(1));
    expect(pageviews()[0]).toMatchObject({ utm: { campaign: 'aug' }, consentToken: 'tok-1' });
  });
});

// ADR 1276 (Campaign Studio ANL-03) — an ad click is named on the arrival as a marker
// (the identifier is an ad platform's, never sent under analytics consent), and every
// public page type sends its own page view, not only CMS pages.
describe('ADR 1276 — ad clicks and every page type (ANL-03)', () => {
  const viewsOf = (org: string): Array<Record<string, unknown>> => calls.filter((c) => c.url.endsWith(`/public-analytics/${encodeURIComponent(org)}/collect`)).map((c) => c.body);

  it('the arrival names which ad platforms\' click ids it carried, never the ids, and a later page does not repeat it', async () => {
    stub('opt-out');
    arriveAt('/p/one?gclid=SECRET-G-123&fbclid=SECRET-F-456&utm_source=ads');
    const view = render(ui('one'));
    await waitFor(() => expect(pageviews()).toHaveLength(1));
    expect(pageviews()[0]!.clickIds).toEqual({ gclid: '1', fbclid: '1' });
    expect(JSON.stringify(calls.map((c) => c.body)), 'the identifier itself never leaves the page').not.toMatch(/SECRET-/);
    window.history.replaceState(null, '', '/p/two?gclid=SECRET-G-789');
    view.rerender(ui('two'));
    await waitFor(() => expect(pageviews()).toHaveLength(2));
    expect(pageviews()[1]).not.toHaveProperty('clickIds');
  });

  it('opt-in: the ad click the page opened with is named when the visitor accepts later, even if the address changed', async () => {
    stub('opt-in');
    arriveAt('/p/one?gclid=SECRET-G-1');
    render(ui('one'));
    await screen.findByText('Page one');
    window.history.replaceState(null, '', '/p/one');
    expect(pageviews()).toHaveLength(0);
    await act(async () => { await recordChoice(ORG, true); });
    await waitFor(() => expect(pageviews()).toHaveLength(1));
    expect(pageviews()[0]!.clickIds).toEqual({ gclid: '1' });
  });

  it.each([
    ['a blog listing', '/blog', () => <BlogPage orgId={ORG} route={{ kind: 'index' }} />, ORG],
    ['a blog post', '/blog/launch', () => <BlogPostPage orgId={ORG} slug="launch" />, ORG],
    ['the storefront', `/store/${ORG}`, () => <StorefrontPage orgId={ORG} />, ORG],
    ['a funnel', `/fn/${ORG}/spring`, () => <FunnelViewerPage orgId={ORG} slug="spring" />, ORG],
    ['the pricing page', '/pricing', () => <PricingPage />, SYSTEM_SITE_ORG],
  ])('%s sends one page view with its arrival', async (_name, path, page, org) => {
    stub('opt-out');
    arriveAt(`${path}?utm_source=news`, 'https://social.example/post');
    render(<MemoryRouter>{page()}</MemoryRouter>);
    await waitFor(() => expect(viewsOf(org)).toHaveLength(1));
    expect(viewsOf(org)[0]).toMatchObject({ type: 'pageview', path, utm: { source: 'news' }, referrer: 'https://social.example/post' });
  });

  it('a blog post that does not exist sends no page view', async () => {
    stub('opt-out');
    arriveAt('/blog/missing');
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
      if (url.endsWith('/posture')) return new Response(JSON.stringify({ regime: 'opt-out' }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ error: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }));
    render(<MemoryRouter><BlogPostPage orgId={ORG} slug="missing" /></MemoryRouter>);
    await waitFor(() => expect(calls.some((c) => c.url.includes('/pages/missing'))).toBe(true));
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(pageviews()).toHaveLength(0);
  });
});

describe('the signal a later conversion carries', () => {
  it('keeps the arrival tags for the visit under consent, and drops them on withdrawal', async () => {
    stub('opt-out');
    await loadPosture(ORG);
    arriveAt('/p/launch?utm_source=news&utm_campaign=aug');
    noteLanding(ORG);
    // A full page load later: module memory is gone, the address has no tags.
    __resetVisitorSignalForTests();
    arriveAt('/store/org-sig');
    noteLanding(ORG);
    expect(visitorSignal(ORG)).toMatchObject({ visitorKey: expect.stringMatching(/^vk-/), utm: { source: 'news', campaign: 'aug' } });
    expect(utmParams(visitorSignal(ORG)?.utm)).toEqual({ utm_source: 'news', utm_campaign: 'aug' });

    await recordChoice(ORG, false);
    expect(visitorSignal(ORG)).toBeNull();
    expect(sessionStorage.getItem(SRC)).toBeNull();
  });

  it('coming back from a payment page does not replace the campaign', async () => {
    stub('opt-out');
    sessionStorage.setItem(SRC, JSON.stringify({ utm: { campaign: 'aug' } }));
    arriveAt('/store/org-sig?paid=1', 'https://checkout.pay.example/c');
    noteLanding(ORG); // before the posture is known
    await loadPosture(ORG);
    expect(visitorSignal(ORG)?.utm).toEqual({ campaign: 'aug' });
    expect(JSON.parse(sessionStorage.getItem(SRC) ?? '{}')).toEqual({ utm: { campaign: 'aug' } });
  });

  it('a page of this same site is not a referrer', async () => {
    stub('opt-out');
    await loadPosture(ORG);
    arriveAt('/p/two', `${window.location.origin}/p/one`);
    noteLanding(ORG);
    expect(visitorSignal(ORG)).not.toHaveProperty('referrer');
  });
});

// ADR 1279 (BEH-09) — heat capture is told the version whose sections are on screen.
describe('the page layout heat is recorded against', () => {
  it('heat starts with the page version the server named, and with none when it named none', async () => {
    stub('opt-out');
    layoutVersion = 7;
    arriveAt('/p/launch');
    render(ui('launch'));
    await screen.findByText('Page launch');
    await waitFor(() => expect(heatStarts).toHaveLength(1));
    expect(heatStarts[0]).toMatchObject({ orgId: ORG, page: 'launch', version: 7 });
    cleanup(); heatStarts.length = 0; layoutVersion = undefined;
    render(ui('other'));
    await screen.findByText('Page other');
    await waitFor(() => expect(heatStarts).toHaveLength(1));
    expect(heatStarts[0]).not.toHaveProperty('version');
  });
});
