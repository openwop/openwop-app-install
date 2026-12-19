/**
 * ADR 0951 P1 — heat capture on the markup both page renderers really produce. The
 * page in `heatFixture.ts` is drawn by the app's renderer inside the app shell's
 * `<main id="site-main">`, and by the server renderer's HTML (which the backend half
 * pins to the fixture); the same clicks and section visibility must post the same
 * events from each.
 *
 * Sabotage (each should red a named case): report the nearest `[id]` without stopping
 * at `main`; drop the section attribute from a renderer; narrow the section id alphabet
 * to exclude `:` or `.`; count only half-visible sections; scan for sections once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSections } from '../../cms/SectionRenderer.js';
import { startHeatCapture } from '../heatCapture.js';
import { __resetVisitorConsentForTests, loadPosture } from '../visitorConsent.js';
import { HEAT_CLICKS, HEAT_EVENTS, HEAT_PAGE, HEAT_PAGE_SIZE, HEAT_SECTIONS, HEAT_SECTION_IDS, HEAT_SERVER_HTML, HEAT_VISITS } from './heatFixture.js';

type Posted = { page: string; events: Array<Record<string, unknown>> };
let posted: Posted[] = [];
let clock = 0;

/** The browser's observer: tells the capture what is on screen. */
class FakeIntersectionObserver {
  static last: FakeIntersectionObserver | null = null;
  readonly targets = new Set<Element>();
  constructor(private readonly callback: (entries: IntersectionObserverEntry[]) => void) { FakeIntersectionObserver.last = this; }
  observe(el: Element): void { this.targets.add(el); }
  unobserve(el: Element): void { this.targets.delete(el); }
  disconnect(): void { this.targets.clear(); }
  show(target: Element, ratio: number, height: number): void {
    const entry = { target, isIntersecting: ratio > 0, intersectionRatio: ratio, intersectionRect: { height } };
    this.callback([entry as unknown as IntersectionObserverEntry]);
  }
}
const observed = (id: string): Element | undefined =>
  [...(FakeIntersectionObserver.last?.targets ?? [])].find((el) => el.getAttribute('data-owx-section') === id);

const stayOnPage = (e: Event): void => e.preventDefault();
const sized = (el: HTMLElement, key: 'scrollWidth' | 'scrollHeight', value: number): void => { Object.defineProperty(el, key, { configurable: true, value }); };
const realWindow = { innerHeight: window.innerHeight, innerWidth: window.innerWidth };

beforeEach(async () => {
  posted = []; clock = 1000; localStorage.clear(); __resetVisitorConsentForTests();
  FakeIntersectionObserver.last = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/heat')) posted.push(JSON.parse(String(init?.body)) as Posted);
    const body = url.endsWith('/posture') ? { regime: 'opt-out' } : url.endsWith('/capture-config') ? { heatmaps: true } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  sized(document.documentElement, 'scrollWidth', HEAT_PAGE_SIZE.width);
  sized(document.documentElement, 'scrollHeight', HEAT_PAGE_SIZE.height);
  Object.assign(window, { innerHeight: HEAT_PAGE_SIZE.window, innerWidth: 1280 });
  window.addEventListener('click', stayOnPage, { capture: true });
  await loadPosture('org-h');
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
  window.removeEventListener('click', stayOnPage, { capture: true });
  Reflect.deleteProperty(document.documentElement, 'scrollWidth');
  Reflect.deleteProperty(document.documentElement, 'scrollHeight');
  Object.assign(window, realWindow);
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});

const appPage = (sections = HEAT_SECTIONS): JSX.Element => (
  <MemoryRouter><main id="site-main"><div className="cms-public-page"><RenderSections sections={sections} mode="public" /></div></main></MemoryRouter>
);
const start = async (): Promise<() => void> => {
  vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver);
  return startHeatCapture({ orgId: 'org-h', visitorKey: 'vk-1', page: HEAT_PAGE });
};
const clickAt = (el: Element, x: number, y: number): void => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: x, clientY: y })); };
const clicks = (): Array<Record<string, unknown>> => posted.flatMap((p) => p.events).filter((e) => e.t === 'click');

describe('ADR 0951 P1 — the same visit on each renderer posts the same events', () => {
  it.each([
    ['the app page', () => { render(appPage()); }],
    ['the server-rendered page (custom domains)', () => { document.body.innerHTML = HEAT_SERVER_HTML; }],
  ])('%s', async (_name, draw) => {
    draw();
    const stop = await start();
    for (const c of HEAT_CLICKS) clickAt(c.text ? screen.getByText(c.text) : document.querySelector('main')!, c.x, c.y);
    const began = clock;
    for (const v of HEAT_VISITS) {
      const el = observed(v.section);
      expect(el, `${v.section} is watched`).toBeTruthy();
      FakeIntersectionObserver.last!.show(el!, v.ratio, v.height);
    }
    for (const v of HEAT_VISITS) {
      clock = began + v.ms;
      FakeIntersectionObserver.last!.show(observed(v.section)!, 0, 0);
    }
    stop();
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ page: HEAT_PAGE, device: 'desktop' });
    expect(posted[0]!.events).toEqual(HEAT_EVENTS);
  });

  it('a section keeps its id when the page is reordered', () => {
    render(appPage([...HEAT_SECTIONS].reverse()));
    expect(screen.getByText('Plain words about the offer.').closest('[data-owx-section]')?.getAttribute('data-owx-section')).toBe(HEAT_SECTION_IDS.intro);
    expect([...document.querySelectorAll('[data-owx-section]')].map((el) => el.getAttribute('data-owx-section'))).toEqual(HEAT_SECTIONS.map((s) => s.sectionId).reverse());
  });
});

describe('ADR 0951 P1 — what a click is recorded against', () => {
  it('an id React made up is passed over for the section, and an author id wins over it', async () => {
    document.body.innerHTML = '<main id="site-main"><section data-owx-section="sec:a.b"><div id=":r1:"><b>made up</b></div><div data-owx-id="buy-box"><b>named</b></div></section></main>';
    const stop = await start();
    clickAt(screen.getByText('made up'), 10, 20);
    clickAt(screen.getByText('named'), 10, 20);
    stop();
    expect(clicks().map((e) => e.sel)).toEqual(['sec:a.b', 'buy-box']);
  });

  it('a wrapper around the sections is never the answer, whatever its id', async () => {
    document.body.innerHTML = '<div id="root"><div id="page"><section data-owx-section="sec:one"></section><p>between</p></div></div>';
    const stop = await start();
    clickAt(screen.getByText('between'), 500, 1000);
    stop();
    expect(clicks()).toEqual([{ t: 'click', x: 0.5, y: 0.5 }]);
  });

  it('a click made with the keyboard counts where its button is, not at the top left of the page', async () => {
    document.body.innerHTML = '<main><button id="cta-buy">Buy</button></main>';
    const button = screen.getByText('Buy');
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue({ left: 400, top: 900, width: 200, height: 200 } as DOMRect);
    const stop = await start();
    button.click();
    stop();
    expect(clicks()).toEqual([{ t: 'click', x: 0.5, y: 0.5, sel: 'cta-buy' }]);
  });

  it('the cookie banner of a custom domain, in its own shadow root, is not the page', async () => {
    document.body.innerHTML = '<main></main><div data-owp-consent></div>';
    const inside = document.querySelector('[data-owp-consent]')!.attachShadow({ mode: 'open' }).appendChild(document.createElement('button'));
    const stop = await start();
    inside.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, detail: 1, clientX: 5, clientY: 5 }));
    stop();
    expect(clicks()).toEqual([]);
  });
});

it('a section that appears after capture starts is watched too', async () => {
  document.body.innerHTML = '<main></main>';
  const stop = await start();
  document.querySelector('main')!.innerHTML = '<section data-owx-section="sec:late"></section>';
  await waitFor(() => expect(observed('sec:late')).toBeTruthy());
  stop();
});
