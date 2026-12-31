/**
 * ADR 1015 — the tenant site visitor runtime.
 *
 *   - Its EAGER import graph never reaches React, the SPA's `client/config`
 *     (session, auth headers) or the SPA i18n bootstrap: those must not load on a
 *     customer's page just to read the consent posture.
 *   - It calls its own hostname (base `''`), measures only once the visitor's
 *     decision allows it, sends nothing after a refusal, and starts measuring the
 *     moment a visitor accepts in the banner.
 *   - The banner mounts in a shadow root with the shared component and the `site`
 *     catalog in the page's language, and links only the workspace's own privacy
 *     page.
 *   - The runtime's button rules use only tokens the SPA's button rule uses.
 *
 * Red on the old code: none of `site-runtime/` existed, and the visitor modules
 * read `client/config` (so the graph check failed through every one of them).
 *
 * Sabotage-checked (w83 probes): an eager `react` or `client/config` import; the
 * runtime not setting base `''`; dropping the measure-once latch; an opt-in
 * regime read as allowed; a stored refusal not honoured; no consent subscription;
 * the banner never offered; a `//host` privacy path admitted; the slug left
 * encoded; the page language ignored; the stylesheet installed without the
 * `:root` → `:host` rewrite, or with a bare `:host.x` compound; no live region; focus
 * not returned; a privacy link with no workspace page; a button token renamed.
 *
 * The measure-once latch is held by the opt-out case alone (it re-runs consent
 * after the pageview and asserts it is not sent again); the opt-in case sends its
 * one pageview on the single decision change and cannot see the latch.
 *
 * Copy is pinned as literals (not imported from the catalogs), and the
 * stylesheet `mountBanner` installs is the real `runtime.css` with its
 * `@import`s inlined as the build inlines them (vitest does not process CSS, so
 * the bare `?inline` import is empty here). Every runtime and banner a case
 * starts is stopped in `finally`: the consent listeners are module state that
 * `__resetVisitorConsentForTests` does not clear (SITE-LISTENER-RESET-1).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { __resetVisitorConsentForTests, recordChoice } from '../../features/site/visitorConsent.js';
import { __resetVisitorSignalForTests } from '../../features/site/visitorSignal.js';
import { setVisitorApiBase } from '../../features/site/visitorApi.js';
import { pageSlugOf, readTarget, startSiteRuntime } from '../main.js';
import { __resetPageTestForTests } from '../pageTest.js';
import { catalogLocale, mountBanner, shadowCss } from '../mountBanner.js';
import { interactionMeter, measureWebVitals, shiftMeter, type VitalSample } from '../../platform/measureWebVitals.js';
import { isSweptOnSignOut } from '../../platform/storage.js';

// The build inlines runtime.css's `@import`s; vitest returns '' for a CSS
// `?inline` import, so hand mountBanner the same inlined text.
vi.mock('../runtime.css?inline', async () => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const url = await import('node:url');
  const dir = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), '..');
  const css = fs.readFileSync(path.resolve(dir, 'runtime.css'), 'utf8')
    .replace(/@import '([^']+)';/g, (_m: string, file: string) => fs.readFileSync(path.resolve(dir, file), 'utf8'));
  return { default: css };
});

const ES_TITLE = 'Analítica en este sitio';
const ES_PRIVACY = 'Política de privacidad';
const EN_TITLE = 'Analytics on this site';
const EN_ACCEPT = 'Accept analytics';
const EN_SAVED_ON = 'Analytics turned on.';
const drain = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = resolve(HERE, '../..');

/** Static imports only (`import … from`, `export … from`, bare `import '…'`); a
 *  dynamic `import()` is a lazy chunk and is deliberately not followed. */
function staticImports(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(/^\s*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm)) {
    if (/^\s*(?:import|export)\s+type\s/.test(m[0])) continue;
    out.push(m[1]!);
  }
  return out;
}
function resolveLocal(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec.replace(/\.js$/, ''));
  for (const c of [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`, base]) if (existsSync(c) && !c.endsWith('/')) return c;
  return null;
}
function eagerGraph(entry: string): { files: Set<string>; packages: Set<string> } {
  const files = new Set<string>(); const packages = new Set<string>(); const queue = [entry];
  while (queue.length) {
    const f = queue.pop()!;
    if (files.has(f)) continue;
    files.add(f);
    for (const spec of staticImports(f)) {
      if (!spec.startsWith('.')) { packages.add(spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')); continue; }
      const r = resolveLocal(f, spec);
      if (r && /\.(?:ts|tsx)$/.test(r)) queue.push(r);
    }
  }
  return { files, packages };
}

type Route = (url: string, init?: RequestInit) => { status: number; body?: unknown };
const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
function stubFetch(route: Route): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const r = route(url, init);
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
  }));
}
const site = (regime: 'opt-in' | 'opt-out'): Route => (url, init) => {
  if (url.endsWith('/posture')) return { status: 200, body: { regime } };
  if (url.includes('/public-consent/') && init?.method === 'POST') return { status: 201, body: { ok: true, subjectToken: 'tok-1' } };
  if (url.endsWith('/capture-config')) return { status: 200, body: { heatmaps: false } };
  return { status: 202, body: { recorded: true } };
};
const ORG = 'org-rt';
const analyticsCalls = (): typeof calls => calls.filter((c) => c.url.includes('/public-analytics/'));
const noBanner = async (): Promise<void> => undefined;

beforeEach(() => { localStorage.clear(); calls.length = 0; __resetVisitorConsentForTests(); });
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); setVisitorApiBase('/api');
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('lang');
});

describe('ADR 1015 — the eager runtime graph', () => {
  it('never reaches React, client/config or the SPA i18n bootstrap', () => {
    const { files, packages } = eagerGraph(resolve(SRC, 'site-runtime/main.ts'));
    const rel = [...files].map((f) => f.slice(SRC.length + 1));
    expect(rel).toContain('features/site/visitorConsent.ts');
    // `client/baseUrlDefault.ts` is the one dependency-free constant allowed in.
    expect(rel.filter((f) => (f.startsWith('client/') && f !== 'client/baseUrlDefault.ts') || f.startsWith('i18n/') || f.startsWith('ui/') || f.startsWith('chrome/'))).toEqual([]);
    expect([...packages].filter((p) => p.startsWith('react') || p === 'i18next')).toEqual([]);
  });
});

describe('ADR 1015 — measuring', () => {
  it('opt-out: one same-origin pageview on load; the banner is offered', async () => {
    stubFetch(site('opt-out'));
    const mount = vi.fn(noBanner);
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: mount });
    try {
      const pv = analyticsCalls().filter((c) => c.url.endsWith('/collect'));
      expect(pv).toHaveLength(1);
      expect(pv[0]!.url).toBe(`/host/openwop-app/public-analytics/${ORG}/collect`);
      expect(JSON.parse(String(pv[0]!.init!.body))).toMatchObject({ type: 'pageview', path: '/', sessionKey: expect.stringMatching(/^vk-/) });
      expect(mount).toHaveBeenCalledTimes(1);
      // A later consent change re-runs the decision; the pageview is not sent again.
      await act(async () => { await recordChoice(ORG, true); });
      await drain();
      expect(analyticsCalls().filter((c) => c.url.endsWith('/collect'))).toHaveLength(1);
    } finally { stop(); }
  });

  it('the pageview carries the campaign tags and the external referrer', async () => {
    stubFetch(site('opt-out'));
    __resetVisitorSignalForTests();
    window.history.replaceState(null, '', '/?utm_source=news&utm_campaign=aug');
    Object.defineProperty(document, 'referrer', { value: 'https://social.example/post/1?t=1', configurable: true });
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: noBanner });
    try {
      const pv = analyticsCalls().filter((c) => c.url.endsWith('/collect'));
      expect(pv).toHaveLength(1);
      expect(JSON.parse(String(pv[0]!.init!.body))).toMatchObject({ utm: { source: 'news', campaign: 'aug' }, referrer: 'https://social.example/post/1' });
      await waitFor(() => expect(analyticsCalls().some((c) => c.url.endsWith('/capture-config'))).toBe(true)); // the last request a visit makes, inside the stub
    } finally {
      stop();
      Reflect.deleteProperty(document, 'referrer');
      window.history.replaceState(null, '', '/');
      sessionStorage.clear();
    }
  });

  // ADR 1351 (PAG-10) — the server rendered each token's default in a span; the
  // runtime fills it from this visit's link, as text, before any consent decision.
  it('fills dynamic-text spans from the link, as text, and leaves unsafe values at the default', async () => {
    stubFetch(site('opt-in'));
    document.body.innerHTML = '<h1><span data-owp-dt="utm_term">Running shoes</span> sale</h1><p><span data-owp-dt="utm_source">our store</span></p><p><span data-owp-dt="utm_content">Shop</span></p><div data-owp-dt="utm_term">not a span</div>';
    window.history.replaceState(null, '', `/?utm_term=Trail+%26+road&utm_source=evil.example&utm_content=${encodeURIComponent('<b>x</b>')}`);
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: noBanner });
    try {
      // The fill module loads lazily (site runtime eager budget), so wait for it.
      await waitFor(() => expect(document.querySelector('h1')!.innerHTML).toBe('<span data-owp-dt="utm_term">Trail &amp; road</span> sale'));
      expect(document.querySelector('[data-owp-dt="utm_source"]')!.textContent).toBe('our store');
      expect(document.querySelector('[data-owp-dt="utm_content"]')!.textContent).toBe('Shop');
      expect(document.querySelector('b')).toBeNull();
      expect(document.querySelector('div[data-owp-dt]')!.textContent).toBe('not a span'); // only the spans the server rendered
      expect(analyticsCalls()).toEqual([]); // opt-in, no choice: filling sent nothing
    } finally {
      stop();
      document.body.innerHTML = '';
      window.history.replaceState(null, '', '/');
    }
  });

  it('opt-in with no choice: nothing is measured until Accept, then it starts at once', async () => {
    stubFetch(site('opt-in'));
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: noBanner });
    try {
      expect(analyticsCalls()).toEqual([]);
      expect(localStorage.getItem(`owp:vk:${ORG}`)).toBeNull();
      await act(async () => { await recordChoice(ORG, true); });
      await waitFor(() => expect(analyticsCalls().filter((c) => c.url.endsWith('/collect'))).toHaveLength(1));
      expect(localStorage.getItem(`owp:vk:${ORG}`)).toMatch(/^vk-/);
    } finally { stop(); }
  });

  // ADR 1362 D6 — the cookie is written only after a yes and only while a test runs.
  it('page test: keeps the key in a cookie after a yes, reports the arm, and a refusal removes the cookie', async () => {
    const written: string[] = [];
    let jar = '';
    vi.spyOn(document, 'cookie', 'get').mockImplementation(() => jar);
    vi.spyOn(document, 'cookie', 'set').mockImplementation((v: string) => { written.push(v); jar = /Max-Age=0/.test(v) ? '' : v.split(';')[0]!; });
    __resetPageTestForTests();
    document.body.innerHTML = '<section data-owp-section="hero"><p><a href="#x" id="go">Go</a></p></section>';
    stubFetch(site('opt-in'));
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null, ab: '{"experimentId":"pexp:1","variant":"b"}' }, { mountBanner: noBanner });
    try {
      await drain();
      expect(jar).toBe('');
      await act(async () => { await recordChoice(ORG, true); });
      const key = localStorage.getItem(`owp:vk:${ORG}`)!;
      await waitFor(() => expect(jar).toBe(`owp_vk=${encodeURIComponent(`${key}|tok-1`)}`));
      expect(written.at(-1)).toMatch(/; Secure; SameSite=Lax$/);
      fireEvent.click(document.getElementById('go')!);
      fireEvent.click(document.getElementById('go')!);
      const sent = analyticsCalls().filter((c) => c.url.endsWith('/collect')).map((c) => JSON.parse(String(c.init?.body)) as { type: string; experiment?: unknown });
      expect(sent.map((b) => b.type)).toEqual(['pageview', 'event']);
      for (const b of sent) expect(b.experiment).toEqual({ id: 'pexp:1', variant: 'b' });
      await act(async () => { await recordChoice(ORG, false); });
      await waitFor(() => expect(jar).toBe(''));
    } finally { stop(); vi.restoreAllMocks(); }
  });

  // ADR 1289 D9 — the click code stays out of the eager entry; it still keeps a click
  // under an advertising yes and deletes it at once on a withdrawal.
  it('keeps the ad click only under an advertising yes, and a withdrawal deletes it', async () => {
    expect([...eagerGraph(resolve(SRC, 'site-runtime/main.ts')).files].some((f) => f.endsWith('/adClick.ts')), 'adClick is a lazy chunk').toBe(false);
    // A site visitor's click, not the signed-in person's: registered, and kept on sign-out on purpose.
    expect(isSweptOnSignOut(`owp:adclick:${ORG}`, 'local')).toBe(false);
    stubFetch((url, init) => (url.endsWith('/posture') ? { status: 200, body: { regime: 'opt-in', choices: ['advertising'] } } : site('opt-in')(url, init)));
    window.history.replaceState(null, '', '/?gclid=Cj0-rt');
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: noBanner });
    try {
      await drain();
      expect(localStorage.getItem(`owp:adclick:${ORG}`), 'nothing before a yes').toBeNull();
      await act(async () => { await recordChoice(ORG, false, { advertising: true }); });
      await waitFor(() => expect(JSON.parse(localStorage.getItem(`owp:adclick:${ORG}`) ?? '{}')).toMatchObject({ gclid: 'Cj0-rt' }));
      window.history.replaceState(null, '', '/');
      await act(async () => { await recordChoice(ORG, false, { advertising: false }); });
      await waitFor(() => expect(localStorage.getItem(`owp:adclick:${ORG}`)).toBeNull());
    } finally { stop(); window.history.replaceState(null, '', '/'); }
  });

  it('a stored refusal sends no analytics call at all', async () => {
    stubFetch(site('opt-out'));
    localStorage.setItem('owp:consent', JSON.stringify({ [ORG]: { analytics: false, at: '2026-10-31T00:00:00.000Z' } }));
    const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: noBanner });
    try {
      expect(analyticsCalls()).toEqual([]);
    } finally { stop(); }
  });

  // ADR 1279 (BEH-09) — the server names the page version it rendered in the head; the
  // runtime's heat batches carry it, so the map is drawn on that layout.
  it('heat batches carry the page version the prerendered head names', async () => {
    stubFetch((url, init) => (url.endsWith('/capture-config') ? { status: 200, body: { heatmaps: true } } : site('opt-out')(url, init)));
    window.history.replaceState(null, '', '/pricing');
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'owp-layout-version');
    meta.setAttribute('content', '5');
    document.head.appendChild(meta);
    document.body.innerHTML = '<main><section data-owx-section="sec:hero1"><button id="cta-buy" type="button">Buy</button></section></main>';
    try {
      const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null }, { mountBanner: noBanner });
      await drain(); await drain();
      document.getElementById('cta-buy')!.click();
      stop();
      await drain();
      const heat = analyticsCalls().filter((c) => c.url.endsWith('/heat'));
      expect(heat.length).toBeGreaterThanOrEqual(1);
      for (const h of heat) expect(JSON.parse(String(h.init!.body))).toMatchObject({ page: 'pricing', version: 5 });
    } finally {
      meta.remove();
      window.history.replaceState(null, '', '/');
    }
  });

  // ADR 1349 — on the pages host the page lives under `/<orgId>`: the pageview
  // reports the site's own path and heat maps still name the page.
  it('on the pages host, strips the workspace prefix before naming the page', async () => {
    stubFetch((url, init) => (url.endsWith('/capture-config') ? { status: 200, body: { heatmaps: true } } : site('opt-out')(url, init)));
    window.history.replaceState(null, '', '/org:x/p/offer');
    document.body.innerHTML = '<main><section data-owx-section="sec:hero1"><button id="cta-buy" type="button">Buy</button></section></main>';
    try {
      const stop = await startSiteRuntime({ orgId: ORG, privacyHref: null, pathBase: '/org:x' }, { mountBanner: noBanner });
      await drain(); await drain();
      document.getElementById('cta-buy')!.click();
      stop();
      await drain();
      const pv = analyticsCalls().filter((c) => c.url.endsWith('/collect'));
      expect(JSON.parse(String(pv[0]!.init!.body))).toMatchObject({ type: 'pageview', path: '/p/offer' });
      const heat = analyticsCalls().filter((c) => c.url.endsWith('/heat'));
      expect(heat.length).toBeGreaterThanOrEqual(1);
      for (const h of heat) expect(JSON.parse(String(h.init!.body))).toMatchObject({ page: 'offer' });
    } finally {
      window.history.replaceState(null, '', '/');
    }
    document.body.innerHTML = '<script type="module" data-owp-org="org-x" data-owp-base="/org:x"></script>';
    expect(readTarget()).toEqual({ orgId: 'org-x', privacyHref: null, pathBase: '/org:x' });
    document.body.innerHTML = '<script type="module" data-owp-org="org-x" data-owp-base="//evil.test"></script>';
    expect(readTarget()).toEqual({ orgId: 'org-x', privacyHref: null });
  });

  it('maps custom-domain paths to page slugs and reads its own tag', () => {
    expect(pageSlugOf('/')).toBe('home');
    expect(pageSlugOf('/p/about%20us')).toBe('about us');
    expect(pageSlugOf('/blog/launch')).toBe('launch');
    expect(pageSlugOf('/pricing')).toBe('pricing');
    // BEH-01 (ADR 1288) — the blog index lands on the key the app's own blog uses.
    expect(pageSlugOf('/blog')).toBe('/blog');
    expect(pageSlugOf('/blog/')).toBe('/blog');
    expect(pageSlugOf('/pod/show')).toBeNull();
    document.body.innerHTML = '<script type="module" data-owp-org="org-x" data-owp-privacy="/p/privacy"></script>';
    expect(readTarget()).toEqual({ orgId: 'org-x', privacyHref: '/p/privacy' });
    document.body.innerHTML = '<script type="module" data-owp-org="org-x" data-owp-privacy="//evil.test/x"></script>';
    expect(readTarget()).toEqual({ orgId: 'org-x', privacyHref: null });
  });
});

describe('ADR 1370 D4 — INP', () => {
  it('is the slowest interaction, counts one interaction once, and leaves out one in fifty', () => {
    const quiet = interactionMeter();
    quiet.add([{ duration: 900 }, { interactionId: 0, duration: 900 }]);
    expect(quiet.inp(), 'no interaction, no INP').toBeNull();
    const meter = interactionMeter();
    meter.add([{ interactionId: 1, duration: 48 }, { interactionId: 1, duration: 320 }, { interactionId: 2, duration: 104 }]);
    expect(meter.inp()).toBe(320);
    expect(meter.inp(49)).toBe(320);
    expect(meter.inp(50)).toBe(104);
    const busy = interactionMeter();
    busy.add(Array.from({ length: 100 }, (_, i) => ({ interactionId: i + 1, duration: (i + 1) * 10 })));
    expect(busy.inp()).toBe(980);
  });
});

describe('ADR 1377 item 7 — layout movement', () => {
  const shift = (startTime: number, value: number, hadRecentInput = false) => ({ startTime, value, hadRecentInput });
  it('is the largest burst, not the sum of a long visit, and leaves out what a tap caused', () => {
    const still = shiftMeter();
    expect(still.cls()).toBe(0);
    const m = shiftMeter();
    m.add([shift(100, 0.05), shift(600, 0.05), shift(700, 0.9, true)]);
    expect(m.cls()).toBeCloseTo(0.1);
    m.add([shift(5000, 0.02), shift(9000, 0.02)]);
    expect(m.cls(), 'later small moves are not added').toBeCloseTo(0.1);
    const long = shiftMeter();
    long.add(Array.from({ length: 12 }, (_, i) => shift(i * 900, 0.01)));
    expect(long.cls(), 'a burst ends after five seconds').toBeCloseTo(0.06);
  });
});

// Sabotage: always send CLS; measure a page that opened in the background.
describe('ADR 1377 item 7 — only what the browser measured is sent', () => {
  const visit = (types: string[], shown: 'visible' | 'hidden' = 'visible'): VitalSample[][] => {
    class Observer { static supportedEntryTypes = types; observe(): void {} disconnect(): void {} takeRecords(): [] { return []; } }
    vi.stubGlobal('PerformanceObserver', Observer);
    vi.spyOn(performance, 'getEntriesByType').mockImplementation((type) => (type === 'navigation' ? [{ startTime: 0, responseStart: 80 }] as unknown as PerformanceEntryList : []));
    let state = shown;
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => state);
    const sent: VitalSample[][] = [];
    try {
      measureWebVitals((s) => sent.push(s));
      state = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('pagehide'));
      return sent;
    } finally { vi.unstubAllGlobals(); vi.restoreAllMocks(); }
  };
  it('no layout movement from a browser that cannot tell it; a real 0 from one that can', () => {
    const names = (s: VitalSample[][]): string[] => s.flat().map((x) => x.metric);
    expect(names(visit(['largest-contentful-paint', 'event']))).not.toContain('CLS');
    expect(visit(['layout-shift']).flat()).toContainEqual({ metric: 'CLS', value: 0 });
  });
  it('nothing from a tab that opened in the background', () => {
    expect(visit(['layout-shift'], 'hidden')).toEqual([]);
  });
});

describe('ADR 1015 — the banner on a customer page', () => {
  it('mounts the shared banner in a shadow root, in the page language, with the workspace privacy link', async () => {
    stubFetch(site('opt-in'));
    setVisitorApiBase('');
    document.documentElement.setAttribute('lang', 'es');
    const stop = await mountBanner({ orgId: ORG, privacyHref: '/p/privacy' });
    try {
      const host = document.querySelector('[data-owp-consent]');
      const shadow = host?.shadowRoot;
      expect(shadow).toBeTruthy();
      await waitFor(() => expect(shadow!.textContent).toContain(ES_TITLE));
      expect(shadow!.querySelector('a[href="/p/privacy"]')?.textContent).toBe(ES_PRIVACY);
      // The installed sheet is the tokens + banner rules, rewritten for a shadow
      // root: `:root` matches nothing there, and the dark-mode compounds keep working.
      const css = shadow!.querySelector('style')!.textContent ?? '';
      expect(css).toContain('--clay-strong');
      expect(css).toContain(':host(.theme-dark)');
      expect(css).toContain(':host(:not(.theme-light))');
      expect(css).not.toMatch(/:root\b/);
      // The page outside the shadow root gets nothing but the host element.
      expect(document.body.textContent).not.toContain(ES_TITLE);
    } finally { stop(); }
  });

  it('a choice is announced and focus returns to where the visitor was', async () => {
    stubFetch(site('opt-in'));
    setVisitorApiBase('');
    const before = document.createElement('button');
    before.textContent = 'Page action';
    document.body.appendChild(before);
    const stop = await mountBanner({ orgId: ORG, privacyHref: null });
    try {
      const shadow = document.querySelector('[data-owp-consent]')!.shadowRoot!;
      const accept = await waitFor(() => {
        const b = [...shadow.querySelectorAll('button')].find((x) => x.textContent === EN_ACCEPT);
        expect(b).toBeTruthy();
        return b!;
      });
      before.focus();
      accept.focus(); // focus moves from the page into the shadow root
      await act(async () => { fireEvent.click(accept); });
      // The banner's own live region is mounted with it (there is no app shell here).
      await waitFor(() => expect(shadow.querySelector('[data-owp-live="polite"]')?.textContent).toBe(EN_SAVED_ON));
      await waitFor(() => expect(document.activeElement).toBe(before));
    } finally { stop(); }
  });

  it('shows no privacy link when the workspace has none', async () => {
    stubFetch(site('opt-in'));
    setVisitorApiBase('');
    const stop = await mountBanner({ orgId: ORG, privacyHref: null });
    try {
      const shadow = document.querySelector('[data-owp-consent]')!.shadowRoot!;
      await waitFor(() => expect(shadow.textContent).toContain(EN_TITLE));
      expect(shadow.querySelector('a')).toBeNull();
    } finally { stop(); }
  });

  it('picks a shipped catalog for the page language', () => {
    expect(catalogLocale('es-MX')).toBe('es');
    expect(catalogLocale('pt')).toBe('pt-BR');
    expect(catalogLocale('pt-BR')).toBe('pt-BR');
    expect(catalogLocale('de')).toBe('en');
    expect(catalogLocale(null)).toBe('en');
    // A compound `:root` moves INSIDE `:host(…)`: a bare `:host` takes no further
    // class or pseudo-class, so `:host:not(…)` would match nothing (no dark mode).
    expect(shadowCss(':root{--a:1}:root.theme-dark{--a:2}:root:not(.theme-light){--a:3}'))
      .toBe(':host{--a:1}:host(.theme-dark){--a:2}:host(:not(.theme-light)){--a:3}');
    expect(shadowCss('@media (prefers-color-scheme: dark) { :root:not(.theme-light) { --paper: x } }'))
      .toBe('@media (prefers-color-scheme: dark) { :host(:not(.theme-light)) { --paper: x } }');
  });
});

describe('ADR 1015 — the copied button rules', () => {
  it('use only tokens the SPA button rule uses', () => {
    const runtime = readFileSync(resolve(SRC, 'site-runtime/runtime.css'), 'utf8');
    const block = /\nbutton \{([^}]*)\}/.exec(runtime)![1]!;
    const global = readFileSync(resolve(SRC, 'styles/global.css'), 'utf8');
    // The primary-button rule: the `button, a.btn` block that sets the clay fill.
    // (Matched to the closing line: its comments contain braces.)
    const spa = [...global.matchAll(/\nbutton,\na\.btn \{\n([\s\S]*?)\n\}\n/g)].map((m) => m[1]!).find((b) => b.includes('--clay-strong'))!;
    expect(spa, 'the SPA primary button rule').toBeTruthy();
    const vars = (s: string): string[] => [...new Set([...s.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1]!))].sort();
    expect(vars(block)).toEqual(vars(spa));
  });
});
