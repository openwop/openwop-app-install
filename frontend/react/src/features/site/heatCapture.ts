/**
 * ADR 0951 P1 D2 — heat capture for public pages: clicks, scroll depth and
 * attention, as AGGREGATE-ONLY events.
 *
 * Loaded with a dynamic `import()` only after the visitor's analytics decision
 * allows it (FrontPage), and it asks the site whether heat maps are on before
 * attaching a single listener — nothing is captured before consent or on a site
 * that does not collect.
 *
 * What leaves the browser: page-relative click coordinates (fractions of the
 * document) for every click, with the id of the nearest named element or section it
 * landed on when there is one (`data-owx-id`, `id` or `data-owx-section`, in a
 * markup-safe alphabet; never a wrapper around the whole page), the deepest scroll
 * fraction, and visible time per section (`data-owx-section`, which both page
 * renderers put on every section, else a `section`'s id). Never text, input
 * values, keystrokes, URLs with queries or the visitor's screen contents. The
 * session key and consent token ride along only so the server can re-check
 * consent; the server stores neither.
 *
 * The visitor withdrawing analytics stops capture: every flush re-reads the
 * decision, and a non-`allowed` decision drops the queue and detaches.
 */
import { visitorApiBase } from './visitorApi.js';
import { consentTokenFor, decisionFor } from './visitorConsent.js';
import { sectionAnchorId } from '../../lib/sectionAnchorId.js';
import { visitSource } from './visitorSignal.js';
import type { FormEvent } from './formCapture.js';

const FLUSH_MS = 10_000;
const BATCH_MAX = 50;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

type HeatEvent = { t: 'click'; x: number; y: number; sel?: string } | { t: 'scroll'; depth: number; fold?: number } | { t: 'attn'; section: string; ms: number } | FormEvent;

/** `version` (ADR 1279, BEH-09) — the page version whose sections are on screen, as
 *  the server told this page; the map is then drawn on that version's layout. */
export interface HeatCaptureOptions { orgId: string; visitorKey: string; page: string; experimentId?: string; version?: number }

/** The page version a server-rendered page names in its head, or undefined. */
export function layoutVersionFromHead(doc: Document = document): number | undefined {
  const raw = doc.querySelector('meta[name="owp-layout-version"]')?.getAttribute('content') ?? '';
  const n = /^\d{1,7}$/.test(raw) ? Number(raw) : NaN;
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function deviceClass(): 'mobile' | 'tablet' | 'desktop' {
  const w = window.innerWidth;
  return w < 768 ? 'mobile' : w < 1024 ? 'tablet' : 'desktop';
}

/** An element around the whole page, or around its sections, says nothing about
 *  where a click landed (the app shell's `<main id="site-main">` holds them all). */
const PAGE_WRAPPER = 'html, body, main, [role="main"]';
/** BEH-01 (ADR 1288) — nor does one that covers most of the page: a blog, pricing or
 *  store page has no sections, and its outer `<div id="…">` would otherwise name every
 *  click on it. Most = three quarters of the page's height and nine tenths of the
 *  window's width. */
function coversPage(el: Element): boolean {
  const pageH = document.documentElement.scrollHeight;
  if (pageH <= 0 || window.innerWidth <= 0) return false;
  const r = el.getBoundingClientRect();
  return r.height >= 0.75 * pageH && r.width >= 0.9 * window.innerWidth;
}
const isPageWrapper = (el: Element): boolean => el.matches(PAGE_WRAPPER) || el.querySelector(`${PAGE_WRAPPER}, [data-owx-section]`) !== null || coversPage(el);

/** BEH-01 — where this visit came from, for the server to sort into one source word:
 *  the campaign source and medium and the referring site's host. Never its path or
 *  query, never the other campaign tags. */
function sourceFor(orgId: string): { utmSource?: string; utmMedium?: string; referrerHost?: string } {
  const v = visitSource(orgId);
  let referrerHost: string | undefined;
  try { referrerHost = v.referrer ? new URL(v.referrer).hostname || undefined : undefined; } catch { referrerHost = undefined; }
  return {
    ...(v.utm?.source ? { utmSource: v.utm.source.slice(0, 200) } : {}),
    ...(v.utm?.medium ? { utmMedium: v.utm.medium.slice(0, 200) } : {}),
    ...(referrerHost ? { referrerHost } : {}),
  };
}

/** The nearest named element at or above the click, then its section. An id that is
 *  not a stable name (React's `:r1:`) is passed over, not taken as the answer. */
function clickedId(target: Element | null): string | undefined {
  for (let el = target; el && !isPageWrapper(el); el = el.parentElement) {
    // getAttribute, not `.id`: a form's `.id` is its field named "id".
    for (const id of [el.getAttribute('data-owx-id'), el.getAttribute('id')]) if (id && ID_RE.test(id)) return id;
    const section = sectionAnchorId(el.getAttribute('data-owx-section'));
    if (section) return section;
  }
  return undefined;
}

/** Where the click landed, in page pixels. A click made with the keyboard or by
 *  script carries no position, so it counts at the middle of what it activated. */
function clickPoint(e: MouseEvent, target: Element | null): { x: number; y: number } {
  if (target && e.detail === 0 && e.clientX === 0 && e.clientY === 0) {
    const r = target.getBoundingClientRect();
    return { x: r.left + window.scrollX + r.width / 2, y: r.top + window.scrollY + r.height / 2 };
  }
  return { x: e.pageX, y: e.pageY };
}

/** A section is in view when half of it is, or when it fills half the window: a
 *  section taller than two windows can never show half of itself. Reported in 2%
 *  steps so the second case is noticed while such a section scrolls. */
const VIEW_STEPS = Array.from({ length: 51 }, (_, i) => i / 50);
const inView = (en: IntersectionObserverEntry): boolean =>
  en.isIntersecting && (en.intersectionRatio >= 0.5 || en.intersectionRect.height >= window.innerHeight / 2);

const clamp01 = (n: number): number => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

async function heatmapsOn(orgId: string): Promise<boolean> {
  try {
    const r = await fetch(`${visitorApiBase()}/host/openwop-app/public-analytics/${encodeURIComponent(orgId)}/capture-config`);
    if (!r.ok) return false;
    return ((await r.json()) as { heatmaps?: unknown }).heatmaps === true;
  } catch { return false; }
}

/** Start capture. Resolves to a stop function (a no-op when heat maps are off). */
export async function startHeatCapture(opts: HeatCaptureOptions): Promise<() => void> {
  if (decisionFor(opts.orgId) !== 'allowed' || !(await heatmapsOn(opts.orgId))) return () => undefined;
  // Re-read after the await: the visitor may have refused while the config loaded.
  if (decisionFor(opts.orgId) !== 'allowed') return () => undefined;

  const doc = document.documentElement;
  const queue: HeatEvent[] = [];
  let maxDepth = 0;
  // BEH-02 — the first screen as a share of the page, as this visit first saw it. Read
  // once: a page that grows later (a lazy section) must not turn a visit that never
  // scrolled into one that "went past the first screen".
  const fold = clamp01(window.innerHeight / Math.max(doc.scrollHeight, 1));
  let stopped = false;
  const visibleSince = new Map<Element, number>();
  const attentionMs = new Map<string, number>();
  const sectionOf = (el: Element): string | null => sectionAnchorId(el.getAttribute('data-owx-section') ?? el.id);
  // Read once: the visit's source does not change while the page is open.
  const source = sourceFor(opts.orgId);
  // ADR 1322 D1 — form analysis rides this consent decision and batch, loaded on demand.
  let forms: { end(): void; stop(): void } | null = null;
  void import('./formCapture.js').then((m) => { if (!stopped) forms = m.startFormCapture((e) => { queue.push(e); }); }).catch(() => undefined);

  const send = (events: HeatEvent[]): void => {
    if (events.length === 0) return;
    for (let i = 0; i < events.length; i += BATCH_MAX) {
      const token = consentTokenFor(opts.orgId);
      void fetch(`${visitorApiBase()}/host/openwop-app/public-analytics/${encodeURIComponent(opts.orgId)}/heat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        keepalive: true,
        body: JSON.stringify({
          sessionKey: opts.visitorKey,
          ...(token ? { consentToken: token } : {}),
          page: opts.page,
          device: deviceClass(),
          source,
          ...(opts.experimentId ? { experiment: { id: opts.experimentId } } : {}),
          ...(opts.version !== undefined ? { version: opts.version } : {}),
          ...(navigator.webdriver ? { automation: true } : {}),
          events: events.slice(i, i + BATCH_MAX),
        }),
      }).catch(() => undefined); // measurement never breaks the page
    }
  };

  const stillAllowed = (): boolean => {
    if (stopped) return false;
    if (decisionFor(opts.orgId) === 'allowed') return true;
    stop(); // withdrawn mid-visit: drop what is queued and detach
    return false;
  };

  const flush = (): void => {
    if (!stillAllowed()) return;
    send(queue.splice(0, queue.length));
  };

  const accrueVisible = (now: number): void => {
    for (const [el, since] of visibleSince) {
      const id = sectionOf(el);
      if (id) attentionMs.set(id, (attentionMs.get(id) ?? 0) + (now - since));
      visibleSince.set(el, now);
    }
  };

  /** Page-view end: the scroll reach and the attention totals, once. */
  let ended = false;
  const endView = (): void => {
    if (ended || !stillAllowed()) return;
    ended = true;
    accrueVisible(performance.now());
    queue.push({ t: 'scroll', depth: clamp01(maxDepth), ...(fold > 0 ? { fold } : {}) });
    for (const [section, ms] of attentionMs) if (ms > 0) queue.push({ t: 'attn', section, ms: Math.round(ms) });
    forms?.end();
    flush();
  };

  const onClick = (e: MouseEvent): void => {
    const target = e.target instanceof Element ? e.target : null;
    // The consent banner is not the page. On a custom domain it sits in a shadow
    // root, so the click is seen on its host element.
    if (target?.closest('.visitor-consent, [data-owp-consent]')) return;
    const sel = clickedId(target);
    const at = clickPoint(e, target);
    const w = Math.max(doc.scrollWidth, 1);
    const h = Math.max(doc.scrollHeight, 1);
    queue.push({ t: 'click', x: clamp01(at.x / w), y: clamp01(at.y / h), ...(sel ? { sel } : {}) });
    if (queue.length >= BATCH_MAX) flush();
  };
  const onScroll = (): void => {
    const depth = (window.scrollY + window.innerHeight) / Math.max(doc.scrollHeight, 1);
    if (depth > maxDepth) maxDepth = depth;
  };
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') { accrueVisible(performance.now()); visibleSince.clear(); endView(); }
  };

  const io = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver((entries) => {
    const now = performance.now();
    for (const en of entries) {
      if (inView(en) && document.visibilityState === 'visible') { if (!visibleSince.has(en.target)) visibleSince.set(en.target, now); }
      else if (visibleSince.has(en.target)) {
        const id = sectionOf(en.target);
        if (id) attentionMs.set(id, (attentionMs.get(id) ?? 0) + (now - visibleSince.get(en.target)!));
        visibleSince.delete(en.target);
      }
    }
  }, { threshold: VIEW_STEPS });
  // Sections can arrive after capture starts (a lazy part of the page, the catalog
  // filter putting one back), so look again when the page changes. Observing a
  // section twice is a no-op.
  const watchSections = (): void => {
    document.querySelectorAll('[data-owx-section], main section[id]').forEach((el) => { if (sectionOf(el)) io?.observe(el); });
  };
  const added = io ? new MutationObserver(watchSections) : null;
  watchSections();
  added?.observe(document.body, { childList: true, subtree: true });

  document.addEventListener('click', onClick, { capture: true, passive: true });
  window.addEventListener('scroll', onScroll, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', endView);
  onScroll();
  const timer = window.setInterval(flush, FLUSH_MS);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    queue.length = 0;
    forms?.stop();
    io?.disconnect();
    added?.disconnect();
    document.removeEventListener('click', onClick, { capture: true });
    window.removeEventListener('scroll', onScroll);
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', endView);
    window.clearInterval(timer);
  }

  // Navigating away inside the SPA ends this page view like a real unload does.
  return () => { endView(); stop(); };
}
