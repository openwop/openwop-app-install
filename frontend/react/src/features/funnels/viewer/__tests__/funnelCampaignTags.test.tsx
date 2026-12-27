/**
 * The campaign tags of a visit reach the funnel API on every request, so a step's UTM
 * rule can match, and the checkout carries the same tags and visitor key.
 *
 * Drives the REAL viewer, consent core and tag reader; only `fetch` is stubbed. Red when:
 * the viewer stops sending the tags (the defect: rules passed their tests by calling the
 * API directly and never matched for a visitor); they are lost once the address changes
 * or on the return from the payment page; they are kept on the device without consent;
 * the checkout goes out on another identity than the steps.
 *
 * ADR 1326 D2 (FUN-03): the place the server kept is offered on the entry and wins over
 * the device's own; one outside the funnel is ignored; "Start again" asks the server to
 * forget it. Red when the viewer ignores `resume` or does not send the delete.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Suspense } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { __resetVisitorConsentForTests, loadPosture } from '../../../site/visitorConsent.js';
import { __resetVisitorSignalForTests } from '../../../site/visitorSignal.js';
// BEH-01 (ADR 1288): heat capture is not under test here (its own cases are in
// heatCapture.test.ts), and it would read the consent posture over the network.
vi.mock('../../../site/usePublicHeat.js', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), usePublicHeat: () => undefined }));
import { FunnelViewerPage } from '../FunnelViewerPage.js';
import { PLACE_MAX_AGE_MS, clearPlace, readPlace, resumeLinkUrl, savePlace } from '../funnelResume.js';

const ORG = 'org-tags';
const FUNNEL = { slug: 'launch', name: 'Launch' };
const formContext = (stepId: string) => ({ funnelId: 'fun:1', stepId });
const STEPS = [
  { ix: 0, stepId: 'in', kind: 'landing', pageSlug: 'p0', formContext: formContext('in') },
  { ix: 1, stepId: 'mid', kind: 'landing', pageSlug: 'p1', formContext: formContext('mid') },
  { ix: 2, stepId: 'buy', kind: 'checkout', pageSlug: 'p2', offer: { productIds: ['main'], bumpProductIds: [] }, formContext: formContext('buy') },
];
interface Call { url: URL; body: Record<string, unknown> }
const calls: Call[] = [];

function stub(regime: 'opt-in' | 'opt-out'): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://host.test');
    calls.push({ url, body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {} });
    const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    const at = (ix: number): Response => json({ funnel: FUNNEL, stepCount: 3, step: STEPS[ix] });
    const p = url.pathname;
    if (p.endsWith('/posture')) return json({ regime });
    const pageIx = /\/pages\/p(\d)$/.exec(p)?.[1];
    if (pageIx) return json({ slug: `p${pageIx}`, title: '', sections: [{ sectionId: 'x', type: 'richText', data: { text: `Page ${pageIx}` } }], updatedAt: '', seo: {} });
    if (p.endsWith('/funnels/launch/next')) return at(url.searchParams.get('from') === 'in' ? 1 : 2);
    const stepIx = /\/funnels\/launch\/steps\/(\d)$/.exec(p)?.[1];
    if (stepIx) return at(Number(stepIx));
    if (p.endsWith('/funnels/launch')) return at(0);
    if (p.endsWith('/products/main')) return json({ product: { productId: 'main', name: 'Course', price: 100, currency: 'USD' } });
    if (p.endsWith('/checkout')) return json({ orderId: 'o1', mode: 'demo' }, 201);
    return json({}, 404);
  }));
}
const funnelCalls = (): Call[] => calls.filter((c) => c.url.pathname.includes('/funnels/launch'));
const tags = (c: Call | undefined): Record<string, string> => Object.fromEntries([...(c?.url.searchParams ?? [])].filter(([k]) => k.startsWith('utm_')));
const TAGS = { utm_source: 'news', utm_campaign: 'aug' };
const open = async (path: string): Promise<void> => {
  await act(async () => { await loadPosture(ORG); });
  render(<MemoryRouter initialEntries={[path]}><FunnelViewerPage orgId={ORG} slug="launch" /></MemoryRouter>);
};

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); calls.length = 0;
  __resetVisitorConsentForTests(); __resetVisitorSignalForTests();
  window.history.replaceState(null, '', '/fn/org-tags/launch?utm_source=news&utm_campaign=aug');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('a tagged visit through a funnel', () => {
  it('sends the tags on entry and on every advance, and pays with the same tags and key', async () => {
    stub('opt-out');
    await open('/fn/org-tags/launch');
    await screen.findByText('Page 0');
    window.history.replaceState(null, '', '/fn/org-tags/launch?step=0'); // the tags leave the address
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Page 1');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.change(await screen.findByRole('textbox', { name: /Email/ }), { target: { value: 'a@b.test' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Continue to payment' }));
    await waitFor(() => expect(calls.some((c) => c.url.pathname.endsWith('/checkout'))).toBe(true));

    expect(funnelCalls().map((c) => [c.url.pathname.split('/funnels/launch')[1], tags(c)])).toEqual([['', TAGS], ['/next', TAGS], ['/next', TAGS]]);
    const key = funnelCalls()[0]!.url.searchParams.get('vk');
    expect(key).toMatch(/^vk-/);
    expect(calls.find((c) => c.url.pathname.endsWith('/checkout'))!.body).toMatchObject({ visitorKey: key, utm: { source: 'news', campaign: 'aug' } });
  });

  it('keeps them across the trip to the payment page when analytics is allowed', async () => {
    stub('opt-out');
    await open('/fn/org-tags/launch');
    await screen.findByText('Page 0');
    cleanup(); calls.length = 0;
    __resetVisitorSignalForTests(); // a new document: only what the device kept is left
    window.history.replaceState(null, '', '/fn/org-tags/launch?step=2&canceled=1');
    await open('/fn/org-tags/launch?step=2&canceled=1');
    await screen.findByText('Page 2');
    expect(tags(funnelCalls()[0])).toEqual(TAGS);
  });

  it('without a yes, still sends them while the page is open, and keeps nothing', async () => {
    stub('opt-in');
    await open('/fn/org-tags/launch');
    await screen.findByText('Page 0');
    window.history.replaceState(null, '', '/fn/org-tags/launch?step=0');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Page 1');
    expect(funnelCalls().map(tags)).toEqual([TAGS, TAGS]);
    expect(funnelCalls().every((c) => !c.url.searchParams.has('vk'))).toBe(true);
    expect(Object.keys(sessionStorage).filter((k) => k.startsWith('owp:src:'))).toEqual([]);
  });

  it('an untagged visit asks for exactly the plain address', async () => {
    window.history.replaceState(null, '', '/fn/org-tags/launch');
    stub('opt-in');
    await open('/fn/org-tags/launch');
    await screen.findByText('Page 0');
    expect(funnelCalls()[0]!.url.search).toBe('');
  });
});

/**
 * Campaign Studio FUN-03 — a returning visitor is offered the step they left.
 *
 * Drives the REAL viewer and consent core; only `fetch` is stubbed. Red when: the
 * place is written before the visitor allows device storage, or survives a refusal
 * (an unanswered opt-in visitor counts as a refusal, as for the visitor key)
 * or the end of the funnel; the entry link jumps to the saved step instead of
 * offering it; the offer shows on a link that already names a step, a registration
 * or a payment return, or for a funnel whose step count changed; an after-purchase
 * offer step is saved as a place; an old or malformed place is used.
 */
describe('FUN-03 — a returning funnel visitor is offered the step they left', () => {
  const ORG = 'org-resume';
  const KEY = `funnel-place:${ORG}:launch`;
  let FUNNEL: { slug: string; name: string; resumeLinks?: boolean } = { slug: 'launch', name: 'Launch' };
  const KINDS = ['landing', 'landing', 'landing', 'upsell'];
  let stepCount = 4;
  const requested: string[] = [];
  /** ADR 1326 D2 — the place the server kept, returned on the entry. */
  let SERVER_RESUME: { stepIx: number; stepId: string } | undefined;
  const forgot: string[] = [];

  function stub(regime: 'opt-in' | 'opt-out' | 'unreadable'): void {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://host.test');
      const json = (b: unknown, status = 200): Response => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
      const at = (ix: number): Response => ix >= stepCount
        ? json({ funnel: FUNNEL, stepCount, complete: true })
        : json({ funnel: FUNNEL, stepCount, step: { ix, stepId: `s${ix}`, kind: KINDS[ix], pageSlug: `p${ix}` } });
      const p = url.pathname;
      if (p.endsWith('/funnels/launch/visit') && init?.method === 'DELETE') { forgot.push(url.searchParams.get('vk') ?? ''); return new Response(null, { status: 204 }); }
      if (p.endsWith('/posture')) return regime === 'unreadable' ? json({}, 500) : json({ regime });
      if (p.endsWith(`/public-consent/${ORG}`)) return json({ subjectToken: 'tok-1' });
      const pageIx = /\/pages\/p(\d)$/.exec(p)?.[1];
      if (pageIx) return json({ slug: `p${pageIx}`, title: '', sections: [{ sectionId: 'x', type: 'richText', data: { text: `Page ${pageIx}` } }], updatedAt: '', seo: {} });
      if (p.endsWith('/funnels/launch/next')) { requested.push('next'); return at(Number((url.searchParams.get('from') ?? 's0').slice(1)) + 1); }
      const stepIx = /\/funnels\/launch\/steps\/(\d)$/.exec(p)?.[1];
      if (stepIx) { requested.push(`step:${stepIx}`); return at(Number(stepIx)); }
      if (p.endsWith('/funnels/launch')) {
        requested.push('entry');
        return SERVER_RESUME ? json({ funnel: FUNNEL, stepCount, step: { ix: 0, stepId: 's0', kind: KINDS[0], pageSlug: 'p0' }, resume: SERVER_RESUME }) : at(0);
      }
      return json({}, 404);
    }));
  }
  const open = async (path = '/fn/org-resume/launch'): Promise<void> => {
    await act(async () => { await loadPosture(ORG); });
    render(<MemoryRouter initialEntries={[path]}><FunnelViewerPage orgId={ORG} slug="launch" /></MemoryRouter>);
  };
  const next = async (page: string): Promise<void> => {
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText(page);
  };
  const stored = (): unknown => { const raw = localStorage.getItem(KEY); return raw === null ? null : JSON.parse(raw); };
  const offer = (): HTMLElement | null => screen.queryByTestId('funnel-resume');

  beforeEach(() => {
    localStorage.clear(); sessionStorage.clear(); requested.length = 0; stepCount = 4; FUNNEL = { slug: 'launch', name: 'Launch' };
    SERVER_RESUME = undefined; forgot.length = 0;
    __resetVisitorConsentForTests(); __resetVisitorSignalForTests();
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  describe('the saved place itself', () => {
    const NOW = 1_800_000_000_000;
    it('keeps a step past the entry and inside the funnel, and nothing else', () => {
      savePlace(ORG, 'launch', { ix: 0, stepCount: 4 }, NOW);
      savePlace(ORG, 'launch', { ix: 4, stepCount: 4 }, NOW);
      savePlace(ORG, 'launch', { ix: 1.5, stepCount: 4 }, NOW);
      savePlace('', 'launch', { ix: 2, stepCount: 4 }, NOW);
      expect(localStorage.length).toBe(0);
      savePlace(ORG, 'launch', { ix: 3, stepCount: 4 }, NOW);
      expect(stored()).toEqual({ ix: 3, stepCount: 4, at: NOW });
      expect(readPlace(ORG, 'launch', NOW)).toEqual({ ix: 3, stepCount: 4 });
      // Another funnel, or another org, has its own place.
      expect(readPlace(ORG, 'other', NOW)).toBeNull();
      expect(readPlace('org-b', 'launch', NOW)).toBeNull();
    });

    it('is good for 30 days to the millisecond, then removed', () => {
      savePlace(ORG, 'launch', { ix: 2, stepCount: 4 }, NOW);
      expect(readPlace(ORG, 'launch', NOW + PLACE_MAX_AGE_MS)).toEqual({ ix: 2, stepCount: 4 });
      expect(PLACE_MAX_AGE_MS).toBe(2_592_000_000);
      expect(readPlace(ORG, 'launch', NOW + PLACE_MAX_AGE_MS + 1)).toBeNull();
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it.each([
      ['not JSON', '{'],
      ['a place at the entry', JSON.stringify({ ix: 0, stepCount: 4, at: NOW })],
      ['a place past the end', JSON.stringify({ ix: 4, stepCount: 4, at: NOW })],
      ['a step that is not a whole number', JSON.stringify({ ix: 1.5, stepCount: 4, at: NOW })],
      ['a step given as text', JSON.stringify({ ix: '2', stepCount: 4, at: NOW })],
      ['no time', JSON.stringify({ ix: 2, stepCount: 4 })],
      ['a time in the future', JSON.stringify({ ix: 2, stepCount: 4, at: NOW + 1 })],
      ['no step count', JSON.stringify({ ix: 2, at: NOW })],
    ])('refuses and removes %s', (_name, raw) => {
      localStorage.setItem(KEY, raw);
      expect(readPlace(ORG, 'launch', NOW)).toBeNull();
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('ADR 0559 — the resume link is the page path with `?step=N` and nothing else', () => {
      expect(resumeLinkUrl('https://app.example', '/fn/org-resume/launch', 2)).toBe('https://app.example/fn/org-resume/launch?step=2');
      expect(resumeLinkUrl('https://app.example', '/fn/o/s', 3.7)).toBe('https://app.example/fn/o/s?step=3');
    });

    it('clearPlace removes only this funnel\'s place', () => {
      savePlace(ORG, 'launch', { ix: 2, stepCount: 4 }, NOW);
      savePlace(ORG, 'other', { ix: 1, stepCount: 3 }, NOW);
      clearPlace(ORG, 'launch');
      expect(readPlace(ORG, 'launch', NOW)).toBeNull();
      expect(readPlace(ORG, 'other', NOW)).toEqual({ ix: 1, stepCount: 3 });
    });
  });

  describe('a visitor moving through a funnel', () => {
    it('saves each step past the entry once device storage is allowed, never the entry', async () => {
      stub('opt-out');
      await open();
      await screen.findByText('Page 0');
      expect(stored()).toBeNull();
      await next('Page 1');
      expect(stored()).toMatchObject({ ix: 1, stepCount: 4 });
      await next('Page 2');
      expect(stored()).toMatchObject({ ix: 2, stepCount: 4 });
      // Back to an earlier step keeps the place there; back at the entry keeps the last one.
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByText('Page 1');
      expect(stored()).toMatchObject({ ix: 1 });
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByText('Page 0');
      expect(stored()).toMatchObject({ ix: 1 });
    });

    // The router moves the address in a React transition, so a step can be on screen
    // a moment before `?step` says so (under load, or behind anything that suspends).
    // A Back clicked in that moment writes the value the address already holds, which
    // changed nothing, and the visitor stayed on the later step. This holds the
    // address back deterministically and clicks Back inside the gap.
    it('Back on a step whose address has not caught up yet still goes back, with one load', async () => {
      stub('opt-out');
      let hold: Promise<void> | null = null;
      let release = (): void => {};
      const addresses: string[] = [];
      function HoldAddress(): null {
        const { search } = useLocation();
        if (hold && new URLSearchParams(search).get('step') === '2') throw hold;
        addresses.push(search);
        return null;
      }
      onTestFinished(() => release());
      await act(async () => { await loadPosture(ORG); });
      render(
        <MemoryRouter initialEntries={['/fn/org-resume/launch']}>
          <Suspense fallback={null}><FunnelViewerPage orgId={ORG} slug="launch" /><HoldAddress /></Suspense>
        </MemoryRouter>,
      );
      await screen.findByText('Page 0');
      await next('Page 1');
      hold = new Promise<void>((r) => { release = r; });
      await next('Page 2');
      expect(addresses.at(-1)).toBe('?step=1'); // the gap: step 3 shows, the address says 2
      requested.length = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByText('Page 1');
      expect(screen.queryByText('Page 2')).toBeNull();
      await waitFor(() => expect(addresses.at(-1)).toBe('?step=1'));
      expect(requested).toEqual(['step:1']);
      // An ordinary Back (address in step) still loads exactly once.
      release();
      requested.length = 0;
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByText('Page 0');
      await waitFor(() => expect(addresses.at(-1)).toBe('?step=0'));
      expect(requested).toEqual(['step:0']);
    });

    it('saves nothing while the visitor has not been asked or has not answered', async () => {
      stub('opt-in');
      await open();
      await screen.findByText('Page 0');
      await next('Page 1');
      await next('Page 2');
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('saves nothing when the site\'s consent rule could not be read', async () => {
      stub('unreadable');
      await open();
      await screen.findByText('Page 0');
      await next('Page 1');
      await next('Page 2');
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('an after-purchase offer step is not a place: the step before it stays saved', async () => {
      stub('opt-out');
      await open('/fn/org-resume/launch?step=2');
      await screen.findByText('Page 2');
      expect(stored()).toMatchObject({ ix: 2 });
      await next('Page 3');
      expect(stored()).toMatchObject({ ix: 2 });
    });

    it('finishing the funnel forgets the place', async () => {
      stub('opt-out');
      stepCount = 3;
      await open('/fn/org-resume/launch?step=2');
      await screen.findByText('Page 2');
      expect(stored()).toMatchObject({ ix: 2, stepCount: 3 });
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      await screen.findByText(/Launch/);
      await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
    });
  });

  describe('a visitor coming back on the entry link', () => {
    const comeBack = (ix: number, count = 4, at = Date.now()): void => localStorage.setItem(KEY, JSON.stringify({ ix, stepCount: count, at }));

    it('is shown the entry step with an offer, and moves only on asking', async () => {
      stub('opt-out');
      comeBack(2);
      await open();
      await screen.findByText('Page 0');
      const box = within(await screen.findByTestId('funnel-resume'));
      expect(box.getByText('You were on step 3 of 4 last time.')).toBeTruthy();
      // Nothing but the entry was requested: an offer, not a redirect.
      expect(requested).toEqual(['entry']);
      fireEvent.click(box.getByRole('button', { name: 'Continue from step 3' }));
      await screen.findByText('Page 2');
      expect(requested).toEqual(['entry', 'step:2']);
      expect(offer()).toBeNull();
      expect(stored()).toMatchObject({ ix: 2 });
    });

    it('"Start again" forgets the place and leaves the entry step on screen', async () => {
      stub('opt-out');
      comeBack(2);
      await open();
      await screen.findByText('Page 0');
      fireEvent.click(within(await screen.findByTestId('funnel-resume')).getByRole('button', { name: 'Start again' }));
      expect(offer()).toBeNull();
      expect(localStorage.getItem(KEY)).toBeNull();
      expect(screen.getByText('Page 0')).toBeTruthy();
      expect(requested).toEqual(['entry']);
    });

    it('ADR 1326 D2: the place the server kept is offered, and wins over the device\'s own', async () => {
      stub('opt-out');
      SERVER_RESUME = { stepIx: 1, stepId: 's1' };
      await open();
      await screen.findByText('Page 0');
      expect(within(await screen.findByTestId('funnel-resume')).getByText('You were on step 2 of 4 last time.')).toBeTruthy();
      fireEvent.click(within(await screen.findByTestId('funnel-resume')).getByRole('button', { name: 'Continue from step 2' }));
      await screen.findByText('Page 1');
      expect(requested).toEqual(['entry', 'step:1']);
      cleanup(); requested.length = 0;

      comeBack(2);
      await open();
      await screen.findByText('Page 0');
      expect(within(await screen.findByTestId('funnel-resume')).getByText('You were on step 2 of 4 last time.')).toBeTruthy();
      cleanup();

      // A kept place outside the funnel is ignored; the device's place is offered.
      SERVER_RESUME = { stepIx: 9, stepId: 's9' };
      comeBack(2);
      await open();
      await screen.findByText('Page 0');
      expect(within(await screen.findByTestId('funnel-resume')).getByText('You were on step 3 of 4 last time.')).toBeTruthy();
    });

    it('ADR 1326 D2: "Start again" also asks the server to forget the kept place, for this visitor key', async () => {
      stub('opt-out');
      SERVER_RESUME = { stepIx: 2, stepId: 's2' };
      await open();
      await screen.findByText('Page 0');
      fireEvent.click(within(await screen.findByTestId('funnel-resume')).getByRole('button', { name: 'Start again' }));
      expect(offer()).toBeNull();
      await waitFor(() => expect(forgot).toHaveLength(1));
      expect(forgot[0]).not.toBe('');
      expect(requested).toEqual(['entry']);
    });

    it('going on from the entry drops the offer and replaces the place', async () => {
      stub('opt-out');
      comeBack(2);
      await open();
      await screen.findByText('Page 0');
      expect(await screen.findByTestId('funnel-resume')).toBeTruthy();
      await next('Page 1');
      expect(offer()).toBeNull();
      expect(stored()).toMatchObject({ ix: 1 });
      // Back at the entry in the same visit: the offer was for the load, not for every return.
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByText('Page 0');
      expect(offer()).toBeNull();
    });

    it.each([
      ['a link that names a step', '/fn/org-resume/launch?step=0'],
      ['a registration return', '/fn/org-resume/launch?submission=sub_1'],
      ['a canceled payment return', '/fn/org-resume/launch?canceled=1'],
      ['a payment return', '/fn/org-resume/launch?paid=1'],
    ])('makes no offer on %s', async (_name, path) => {
      stub('opt-out');
      comeBack(2);
      await open(path);
      await screen.findByText('Page 0');
      expect(offer()).toBeNull();
      expect(stored()).toMatchObject({ ix: 2 });
    });

    it('makes no offer when the funnel has a different number of steps now, or the place is too old', async () => {
      stub('opt-out');
      comeBack(2, 5);
      await open();
      await screen.findByText('Page 0');
      expect(offer()).toBeNull();
      cleanup();
      comeBack(2, 4, Date.now() - PLACE_MAX_AGE_MS - 60_000);
      await open();
      await screen.findByText('Page 0');
      expect(offer()).toBeNull();
      expect(localStorage.getItem(KEY)).toBeNull();
    });

    it('a campaign tag on the entry link does not hide the offer', async () => {
      stub('opt-out');
      comeBack(1);
      await open('/fn/org-resume/launch?utm_source=news');
      await screen.findByText('Page 0');
      expect(within(await screen.findByTestId('funnel-resume')).getByText('You were on step 2 of 4 last time.')).toBeTruthy();
    });

    /*
     * ADR 0559 (A1) — the "copy a link to continue on another device" button. Red
     * when: it shows on a funnel the operator did not opt in; the copied link keeps
     * a campaign tag, a registration id or anything else from the address, or is
     * not the plain `?step=N` link to the saved step.
     */
    describe('ADR 0559 — copy a link to continue on another device', () => {
      const copyButton = (): HTMLElement | null => screen.queryByTestId('funnel-resume-copy');

      it('is not offered when the funnel has not opted in', async () => {
        stub('opt-out');
        comeBack(2);
        await open();
        await screen.findByText('Page 0');
        expect(await screen.findByTestId('funnel-resume')).toBeTruthy();
        expect(copyButton()).toBeNull();
        expect(screen.queryByRole('button', { name: 'Copy a link to continue on another device' })).toBeNull();
      });

      it('copies only the funnel path and the saved step, never anything else from the address', async () => {
        FUNNEL = { slug: 'launch', name: 'Launch', resumeLinks: true };
        const writeText = vi.fn(async (_s: string) => {});
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        onTestFinished(() => { Reflect.deleteProperty(navigator, 'clipboard'); });
        stub('opt-out');
        comeBack(2);
        await open('/fn/org-resume/launch?utm_source=news&utm_campaign=spring&vk=visitor-1#answers');
        await screen.findByText('Page 0');
        fireEvent.click(within(await screen.findByTestId('funnel-resume')).getByRole('button', { name: 'Copy a link to continue on another device' }));
        await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
        const copied = new URL(writeText.mock.calls[0]![0]);
        expect(copied.origin).toBe(window.location.origin);
        expect(copied.pathname).toBe('/fn/org-resume/launch');
        expect([...copied.searchParams.entries()]).toEqual([['step', '2']]);
        expect(copied.hash).toBe('');
        // Copying is not continuing: the entry step stays on screen and nothing was fetched.
        expect(screen.getByText('Page 0')).toBeTruthy();
        expect(requested).toEqual(['entry']);
      });
    });

    it('where visitors must opt in, one who has not said yes has the place removed and gets no offer; saying yes starts saving', async () => {
      stub('opt-in');
      comeBack(2);
      await open();
      await screen.findByText('Page 0');
      await waitFor(() => expect(localStorage.getItem(KEY)).toBeNull());
      expect(offer()).toBeNull();
      await next('Page 1');
      expect(localStorage.getItem(KEY)).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: 'Accept analytics' }));
      await waitFor(() => expect(stored()).toMatchObject({ ix: 1, stepCount: 4 }));
    });
  });
});
