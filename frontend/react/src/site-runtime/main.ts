/**
 * ADR 1015 — the tenant site visitor runtime, loaded by the prerendered page on a
 * workspace's custom domain (the server injects
 * `<script type="module" src="…/_rt/main-….js" data-owp-org="…">` only when the
 * workspace turned it on).
 *
 * It runs the SAME visitor modules the SPA's FrontPage runs, against the public
 * routes on this same hostname (base `''`): the consent posture, a pageview and
 * the web vitals once the visitor's decision allows analytics, heat capture where
 * the site collects it, session recording only on an explicit, server-recorded
 * yes, and Google's tag under Consent Mode only on an explicit advertising yes
 * (ADR 1289). Nothing here decides consent: the core does, and the server enforces it
 * again on every write.
 *
 * Eager graph: no React, no SPA config or session code. The banner is a lazy
 * chunk (`mountBanner.tsx`), so a visitor who never needs it never loads React.
 */
import { setVisitorApiBase, setVisitorPathBase, visitorPath } from '../features/site/visitorApi.js';
import {
  advertisingAllowedFor, getVisitorKey, loadPosture, replayAllowedFor, storedChoice, subscribeVisitorConsent,
} from '../features/site/visitorConsent.js';
import type { PageTestStamp } from './pageTest.js';
import { trackPageview } from '../features/site/visitorSignal.js';
import { HEAT_PAGE } from '../features/site/heatPages.js';
import { AD_CLICK_PREFIX, readRaw, type StorageKeySpec } from '../platform/storage.js';

/** The heat page key of the page this document shows, as the custom-domain rewrite
 *  maps paths: the CMS slug (`/` → home, `/p/:slug`, `/blog/:slug`, `/pricing`), or
 *  `/blog` for the blog index (BEH-01, ADR 1288: the key the app's own blog uses, so
 *  the two land on one map). Null elsewhere. */
export function pageSlugOf(pathname: string): string | null {
  if (pathname === '/') return 'home';
  if (pathname === '/blog' || pathname === '/blog/') return HEAT_PAGE.blog;
  if (pathname === '/pricing') return 'pricing';
  const m = /^\/(?:p|blog)\/([^/]+)$/.exec(pathname);
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

/** `pathBase`: the workspace's prefix on the pages host (ADR 1349), else ''. */
export interface RuntimeTarget { orgId: string; privacyHref: string | null; pathBase?: string; ab?: string | undefined }

/** A path on this site: one leading slash, never `//host`. */
const ON_SITE = /^\/(?!\/)/;

/** The org (and privacy page) the server stamped on our own script tag. */
export function readTarget(doc: Document = document): RuntimeTarget | null {
  const el = doc.querySelector<HTMLScriptElement>('script[data-owp-org]');
  const orgId = el?.dataset.owpOrg?.trim();
  if (!orgId) return null;
  const privacy = el?.dataset.owpPrivacy?.trim();
  const base = el?.dataset.owpBase?.trim() ?? '';
  return {
    orgId,
    privacyHref: privacy && ON_SITE.test(privacy) ? privacy : null,
    ...(ON_SITE.test(base) ? { pathBase: base } : {}),
    ab: el?.dataset.owpAb,
  };
}

// ADR 1289 D9 — the ad-click code is a lazy chunk, loaded only when this address
// carries a click id or one is already kept (so a refusal or withdrawal still
// deletes it). Read through platform/storage, under the registered prefix.
// Kept short: every byte here is in the eager entry (ADR 1289 budget, 12000 B).
const AD_CLICK_PARAM = /[?&](gclid|[gw]braid|fbclid)=/;
const adClickInPlay = (orgId: string): boolean =>
  AD_CLICK_PARAM.test(location.search) || readRaw({ key: AD_CLICK_PREFIX + orgId, area: 'local' } as StorageKeySpec) !== null;

/** Start everything for `target`. Resolves to a stop function (tests). */
export async function startSiteRuntime(target: RuntimeTarget, opts: { mountBanner?: (t: RuntimeTarget) => Promise<void> } = {}): Promise<() => void> {
  setVisitorApiBase('');
  setVisitorPathBase(target.pathBase ?? '');
  // ADR 1351 (PAG-10) — dynamic text: the server rendered each token's default;
  // a safe value from this visit's link replaces it, as text. No storage, no
  // request, so it runs before (and regardless of) the consent decision.
  // Loaded only for a page with dynamic spans and a query string, so the eager
  // entry stays inside its budget (the fill is text-only; the default shows meanwhile).
  if (location.search && document.querySelector('span[data-owp-dt]')) {
    void import('../features/cms/dynamicText.js').then((m) => m.fillFromLocation()).catch(() => undefined); // the server-rendered defaults stay
  }
  const { orgId, ab } = target;
  const stops: Array<() => void> = [];
  /** Keep what a lazy chunk returns to stop it. A chunk that fails to load is skipped. */
  const keep = (chunk: Promise<() => void>): void => { chunk.then((stop) => stops.push(stop)).catch(() => undefined); };
  let measured = false;
  let recording = false;
  let advertising = false;

  // Each capture starts once, the first time the decision allows it (on load,
  // or later when the visitor answers the banner).
  const apply = (): void => {
    // ADR 1289 D9 — keep the ad click this address carries under an advertising yes;
    // delete what was kept on a refusal or a withdrawal.
    if (adClickInPlay(orgId)) {
      void import('../features/site/adClick.js').then((m) => { m.syncAdClick(orgId); }).catch(() => undefined);
    }
    const vk = getVisitorKey(orgId);
    // ADR 1362 D6 — a page test runs on this site. A lazy chunk.
    if (ab !== undefined) keep(import('./pageTest.js').then((m) => m.syncPageTest(orgId, vk, ab)));
    if (vk && !measured) {
      measured = true;
      stops.push(trackPageview(orgId, ab ? JSON.parse(ab) as PageTestStamp : undefined)); // with the visit's campaign tags and referrer
      // Lazy: the browser keeps the early measurements for whoever asks later.
      void import('../features/site/webVitalsBeacon.js').then((m) => { m.reportWebVitals(orgId, vk); }).catch(() => undefined);
      const page = pageSlugOf(visitorPath());
      if (page) {
        keep(import('../features/site/heatCapture.js')
          // ADR 1279 — the server named the page version it rendered in the head.
          .then((m) => { const version = m.layoutVersionFromHead(); return m.startHeatCapture({ orgId, visitorKey: vk, page, ...(version !== undefined ? { version } : {}) }); }));
      }
    }
    if (vk && !recording && replayAllowedFor(orgId)) {
      recording = true;
      keep(import('../features/site/replayCapture.js').then((m) => m.startReplayCapture({ orgId, visitorKey: vk })));
    }
    // ADR 1289 D4 — Google's tag, only on an explicit advertising yes the server
    // issued a token for. It needs no visitor key: the pixel route judges the
    // consent token. A lazy chunk, so a page without that yes never loads it.
    if (!advertising && advertisingAllowedFor(orgId)) {
      advertising = true;
      keep(import('../features/site/googleTag.js').then((m) => m.startGoogleTag(orgId)));
    }
  };

  // A form the server put on this page (ADR 0295 correction 2026-12-15). It works
  // without this; a lazy chunk, so a page with no form never loads it.
  if (document.querySelector('form[data-owp-form]')) {
    keep(import('../features/site/siteForm.js').then((m) => m.enhanceSiteForms(orgId)));
  }

  const regime = await loadPosture(orgId);
  stops.push(subscribeVisitorConsent(apply));
  apply();
  // The banner is needed when the lane answered (to ask, or to offer "Privacy
  // choices") or when a choice is already stored (withdrawal stays one click away).
  if (regime !== null || storedChoice(orgId)) {
    const mount = opts.mountBanner ?? ((t: RuntimeTarget) => import('./mountBanner.js').then((m) => m.mountBanner(t)));
    await mount(target).catch(() => undefined);
  }
  return () => { for (const s of stops) s(); };
}

// Boot: only in a real page that carries our tag (never on import in tests).
if (typeof document !== 'undefined' && !import.meta.env.VITEST) {
  const target = readTarget();
  if (target) void startSiteRuntime(target);
}
