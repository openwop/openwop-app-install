/**
 * ADR 0951 P1 D2 — heat capture sends nothing before consent or on a site that
 * does not collect, sends only coordinates / author ids / depth / section time
 * (never text), and stops when the visitor withdraws.
 *
 * Sabotage (each reds the named case): skip the first consent read; read any
 * `heatmaps` value as on; add the page text or the input value to a click; send raw
 * pixels; drop the scroll event; post to another lane; skip the re-read at flush.
 *
 * Double guards, by design: after the config read `startHeatCapture` re-reads the
 * decision and every flush reads it again, so a refusal during that read sends nothing
 * even with the first re-read gone; `stop()` clears the queue and also blocks every
 * flush, so deleting the clear sends nothing either. Neither has a case of its own.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { __resetVisitorConsentForTests, loadPosture, recordChoice } from '../visitorConsent.js';
import { layoutVersionFromHead, startHeatCapture } from '../heatCapture.js';
import { fieldKeyOf, startFormCapture, type FormEvent } from '../formCapture.js';
import { renderHook } from '@testing-library/react';
import { usePublicHeat } from '../usePublicHeat.js';
import { HEAT_PAGE } from '../heatPages.js';
import { visitorApiBase } from '../visitorApi.js';

type HeatBody = { page?: string; sessionKey?: string; events?: Array<Record<string, unknown>> };
type Call = { url: string; body?: HeatBody };
const calls: Call[] = [];
let heatOn = true;
function stubFetch(regime: 'opt-in' | 'opt-out'): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, ...(init?.body ? { body: JSON.parse(String(init.body)) as HeatBody } : {}) });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.endsWith('/posture')) return json({ regime });
    if (url.endsWith('/capture-config')) return json({ heatmaps: heatOn });
    if (url.includes('/public-consent/') && init?.method === 'POST') return json({ ok: true, subjectToken: 'tok-h' }, 201);
    return new Response(null, { status: 204 });
  }));
}
const heatPosts = () => calls.filter((c) => c.url.endsWith('/heat'));
const ORG = 'org-h';

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  localStorage.clear(); calls.length = 0; heatOn = true; __resetVisitorConsentForTests();
  document.body.innerHTML = '<main><section id="hero"><button id="cta-buy">Buy now for Jane Doe</button></section><input id="email" value="jane@example.com"></main>';
});
afterEach(() => {
  vi.useRealTimers(); vi.unstubAllGlobals();
  Reflect.deleteProperty(document.documentElement, 'scrollWidth');
  Reflect.deleteProperty(document.documentElement, 'scrollHeight');
});

describe('ADR 0951 P1 — heat capture', () => {
  it('before consent: no config read, no listener, nothing sent', async () => {
    stubFetch('opt-in');
    await loadPosture(ORG);
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.click();
    stop();
    expect(calls.some((c) => c.url.endsWith('/capture-config'))).toBe(false);
    expect(heatPosts()).toHaveLength(0);
  });

  it('heat maps off for the site: nothing is attached or sent', async () => {
    heatOn = false;
    stubFetch('opt-out');
    await loadPosture(ORG);
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.click();
    stop();
    expect(heatPosts()).toHaveLength(0);
  });

  it('allowed: sends element ids and fractions, the scroll reach on page end — never page text or input values', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    Object.defineProperty(document.documentElement, 'scrollWidth', { configurable: true, value: 1000 });
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 2000 });
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 250, clientY: 500 }));
    document.getElementById('email')!.click();
    vi.advanceTimersByTime(10_000);
    stop();
    const posts = heatPosts();
    expect(posts.length).toBeGreaterThanOrEqual(1);
    expect(posts[0]!.url).toBe(`${visitorApiBase()}/host/openwop-app/public-analytics/org-h/heat`);
    const events = posts.flatMap((p) => p.body?.events ?? []);
    expect(events).toContainEqual({ t: 'click', x: 0.25, y: 0.25, sel: 'cta-buy' });
    expect(events.some((e) => e.t === 'click' && e.sel === 'email')).toBe(true);
    const all = JSON.stringify(posts.map((p) => p.body));
    expect(all).toContain('"t":"scroll"');
    for (const leak of ['Jane', 'jane@example.com', 'Buy now']) expect(all).not.toContain(leak);
    expect(posts[0]!.body).toMatchObject({ page: 'pricing', sessionKey: 'vk-1' });
  });

  // BEH-02 — sabotage: reading the first screen at page end reds the first case (the
  // page grew); sending a first screen of 0 reds the second.
  it('sends the first screen as a share of the page, as the visit first saw it, even when the page grows later', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    const inner = window.innerHeight;
    Object.assign(window, { innerHeight: 500 });
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 2000 });
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 4000 }); // a lazy section arrived
    stop();
    Object.assign(window, { innerHeight: inner });
    const scrolls = heatPosts().flatMap((p) => p.body?.events ?? []).filter((e) => e.t === 'scroll');
    expect(scrolls).toEqual([{ t: 'scroll', depth: 0.25, fold: 0.25 }]); // never scrolled: reach and first screen agree
  });

  it('a window with no height sends no first screen', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    const inner = window.innerHeight;
    Object.assign(window, { innerHeight: 0 });
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 2000 });
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    stop();
    Object.assign(window, { innerHeight: inner });
    const scrolls = heatPosts().flatMap((p) => p.body?.events ?? []).filter((e) => e.t === 'scroll');
    expect(scrolls).toEqual([{ t: 'scroll', depth: 0 }]);
  });

  it('withdrawing analytics mid-visit drops the queue and stops capture', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.click();
    await recordChoice(ORG, false);
    vi.advanceTimersByTime(10_000);
    document.getElementById('cta-buy')!.click();
    stop();
    expect(heatPosts()).toHaveLength(0);
  });
});

// Campaign Studio BEH-01 (ADR 1288). Red when: the batch carries no source, or the
// referrer's path and query, or other campaign tags; an element covering most of the
// page names the clicks on it; the hook starts capture before consent, or not after a
// later yes, or keeps capturing after the page goes away.
describe('BEH-01 — source, page-wide wrappers, app-served pages', () => {
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    Reflect.deleteProperty(document, 'referrer');
  });

  it('every batch says where the visit came from: campaign source and medium, the referrer host only', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    window.history.replaceState(null, '', '/pricing?utm_source=spring-news&utm_medium=email&utm_campaign=SECRET-campaign');
    Object.defineProperty(document, 'referrer', { configurable: true, value: 'https://www.google.com/search?q=private+words' });
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    stop();
    const body = heatPosts()[0]!.body as Record<string, unknown>;
    expect(body.source).toEqual({ utmSource: 'spring-news', utmMedium: 'email', referrerHost: 'www.google.com' });
    const all = JSON.stringify(heatPosts().map((p) => p.body));
    for (const leak of ['private', 'SECRET-campaign', '/search']) expect(all).not.toContain(leak);
  });

  it('a visit with no link and no tags sends an empty source (the server reads it as direct)', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    stop();
    expect((heatPosts()[0]!.body as Record<string, unknown>).source).toEqual({});
  });

  it('an element around most of the page does not name the clicks on it', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    document.body.innerHTML = '<main><div id="blog-root"><article><p><a href="#x">Read</a></p></article></div></main>';
    Object.defineProperty(document.documentElement, 'scrollHeight', { configurable: true, value: 2000 });
    Object.defineProperty(document.documentElement, 'scrollWidth', { configurable: true, value: 1000 });
    const root = document.getElementById('blog-root')!;
    root.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: window.innerWidth, bottom: 1900, width: window.innerWidth, height: 1900, toJSON: () => ({}) });
    const stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: '/blog' });
    document.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 100 }));
    vi.advanceTimersByTime(10_000);
    stop();
    const clicks = heatPosts().flatMap((p) => p.body?.events ?? []).filter((e) => e.t === 'click');
    expect(clicks).toHaveLength(1);
    expect(clicks[0]!.sel).toBeUndefined();
    // A smaller element with an id still names it.
    root.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: 300, bottom: 200, width: 300, height: 200, toJSON: () => ({}) });
    calls.length = 0;
    const stop2 = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: '/blog' });
    document.querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 100, clientY: 100 }));
    vi.advanceTimersByTime(10_000);
    stop2();
    expect(heatPosts().flatMap((p) => p.body?.events ?? []).find((e) => e.t === 'click')?.sel).toBe('blog-root');
  });

  it('an app-served page starts capture only after a yes, under its own key, and stops when it goes away', async () => {
    stubFetch('opt-in');
    await loadPosture(ORG);
    const { unmount } = renderHook(() => usePublicHeat(ORG, HEAT_PAGE.blog));
    await vi.waitFor(() => expect(calls.some((c) => c.url.endsWith('/posture'))).toBe(true));
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    expect(calls.some((c) => c.url.endsWith('/capture-config'))).toBe(false);
    await recordChoice(ORG, true);
    await vi.waitFor(() => expect(calls.some((c) => c.url.endsWith('/capture-config'))).toBe(true));
    await new Promise((r) => setTimeout(r, 0));
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    await vi.waitFor(() => expect(heatPosts().length).toBeGreaterThan(0));
    expect(heatPosts()[0]!.body?.page).toBe('/blog');
    unmount();
    const sent = heatPosts().length;
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    expect(heatPosts().length).toBe(sent);
  });

  it('no page key, nothing starts', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    renderHook(() => usePublicHeat(ORG, null));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.some((c) => c.url.endsWith('/capture-config'))).toBe(false);
  });
});

// ADR 1279 (BEH-09) — the page version travels with every batch, so the map can be
// drawn on the layout the visitor saw.
describe('ADR 1279 — the page version', () => {
  it('every batch names the version it was given, and a page with none sends none', async () => {
    stubFetch('opt-out');
    await loadPosture(ORG);
    let stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing', version: 12 });
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    stop();
    expect(heatPosts().length).toBeGreaterThanOrEqual(1);
    for (const p of heatPosts()) expect(p.body).toMatchObject({ page: 'pricing', version: 12 });
    calls.length = 0;
    stop = await startHeatCapture({ orgId: ORG, visitorKey: 'vk-1', page: 'pricing' });
    document.getElementById('cta-buy')!.click();
    vi.advanceTimersByTime(10_000);
    stop();
    expect(heatPosts().length).toBeGreaterThanOrEqual(1);
    for (const p of heatPosts()) expect(p.body).not.toHaveProperty('version');
  });

  it('reads the version a server-rendered page names in its head, and nothing else', () => {
    const at = (content: string | null): number | undefined => {
      const doc = document.implementation.createHTMLDocument('x');
      if (content !== null) { const m = doc.createElement('meta'); m.setAttribute('name', 'owp-layout-version'); m.setAttribute('content', content); doc.head.appendChild(m); }
      return layoutVersionFromHead(doc);
    };
    expect(at('4')).toBe(4);
    expect(at(null)).toBeUndefined();
    for (const bad of ['0', '-2', '1.5', 'x', '', '12345678']) expect(at(bad)).toBeUndefined();
  });
});

describe('ADR 1322 D1 — form capture: keys, counts and timing, never what was typed', () => {
  const TYPED = 'jane.doe@example.com 4111-SECRET';
  afterEach(() => { document.body.innerHTML = ''; });
  function page(): { form: HTMLFormElement; company: HTMLInputElement; card: HTMLInputElement; trap: HTMLInputElement; site: HTMLInputElement } {
    document.body.innerHTML = `
      <form data-owx-form="form:f-1">
        <label>Company <input name="company"></label>
        <span data-owx-sensitivity="payment"><input name="card"></span>
        <div aria-hidden="true"><input name="hp_trap"></div>
      </form>
      <form data-owx-form="f-2"><div data-owp-field="email"><input name="owp_f_email"></div></form>
      <form data-owx-form="f-3"><input name="untouched"></form>`;
    const q = <T extends Element>(s: string): T => document.querySelector<T>(s)!;
    return { form: q('form[data-owx-form="form:f-1"]'), company: q('input[name="company"]'), card: q('input[name="card"]'), trap: q('input[name="hp_trap"]'), site: q('input[name="owp_f_email"]') };
  }
  const typeInto = (el: HTMLInputElement, text: string, inputType = 'insertText'): void => {
    el.value = text;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType }));
  };

  it('a field key comes from its box or its name, and never from a sensitive or hidden field', () => {
    const { company, card, trap, site } = page();
    expect(fieldKeyOf(company)).toBe('company');
    expect(fieldKeyOf(site)).toBe('email');
    expect(fieldKeyOf(card)).toBeNull();
    expect(fieldKeyOf(trap)).toBeNull();
  });

  it('a form filled with known strings sends none of them, and counts returns, deletions and errors', () => {
    const { company, card, trap, site } = page();
    const sent: FormEvent[] = [];
    const cap = startFormCapture((e) => { sent.push(e); });
    for (const el of [company, card, trap]) { el.focus(); typeInto(el, TYPED); el.blur(); }
    company.focus();
    typeInto(company, TYPED.slice(0, -1), 'deleteContentBackward');
    company.setAttribute('aria-invalid', 'true');
    company.blur();
    site.focus(); typeInto(site, TYPED);
    cap.end();
    return Promise.resolve().then(() => {
      const json = JSON.stringify(sent);
      for (const s of [TYPED, 'jane', '4111', 'SECRET', 'card', 'hp_trap', 'Company']) expect(json).not.toContain(s);
      const byId = Object.fromEntries(sent.map((e) => [e.formId, e]));
      expect(byId['form:f-1']).toMatchObject({ outcome: 'left', lastField: 'company', fields: [expect.objectContaining({ key: 'company', returns: 1, deletes: 1 })] });
      expect(byId['form:f-1']!.fields).toHaveLength(1);
      expect(byId['f-2']).toMatchObject({ outcome: 'left', lastField: 'email', fields: [expect.objectContaining({ key: 'email' })] });
      expect(byId['f-3']).toEqual({ t: 'form', formId: 'f-3', outcome: 'seen', fields: [] });
    });
  });

  it('a field counts an error each time it becomes invalid', async () => {
    const { company } = page();
    const sent: FormEvent[] = [];
    const cap = startFormCapture((e) => { sent.push(e); });
    company.focus(); company.blur();
    company.setAttribute('aria-invalid', 'true');
    await Promise.resolve();
    company.setAttribute('aria-invalid', 'false');
    await Promise.resolve();
    company.setAttribute('aria-invalid', 'true');
    await Promise.resolve();
    cap.end();
    expect(sent.find((e) => e.formId === 'form:f-1')!.fields[0]).toMatchObject({ key: 'company', errors: 2 });
  });

  it('a send counts as submitted, and nothing is sent after stop', async () => {
    const { form, company } = page();
    const sent: FormEvent[] = [];
    const cap = startFormCapture((e) => { sent.push(e); });
    company.focus();
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 0));
    cap.end();
    expect(sent.find((e) => e.formId === 'form:f-1')).toMatchObject({ outcome: 'submitted' });
    expect(sent.find((e) => e.formId === 'form:f-1')!.lastField).toBeUndefined();
    const after: FormEvent[] = [];
    const cap2 = startFormCapture((e) => { after.push(e); });
    cap2.stop();
    cap2.end();
    expect(after).toEqual([]);
  });
});
