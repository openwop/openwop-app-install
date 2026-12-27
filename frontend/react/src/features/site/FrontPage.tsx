/**
 * Public CMS-driven front page (ADR 0027). Rendered at '/' for anonymous visitors
 * inside <PublicShell> (above <AppGate>). Fetches the configured site-org's
 * PUBLISHED home page via the public Publishing API and renders its typed
 * sections through the SHARED SectionRenderer (mode="public").
 *
 * TWO surfaces, TWO failure postures (UX_UPGRADE-site R2-G1):
 * - `surface="root"` ('/'): falls back to the built-in marketing page whenever
 *   the configured page can't be shown — unset org, unpublished, or the API is
 *   unreachable. The front page is never blank (ADR 0027).
 * - `surface="slug"` ('/p/:slug'): an HONEST deep link. A 404 renders a designed
 *   "page not found" state and a failed read renders a designed error state with
 *   a retry — never the home page under the wrong URL (a soft-404 wrong claim).
 *
 * SEO is set client-side (title + meta/OG/canonical — R2-G6) from the page's
 * merged SEO; bots additionally get the ADR 0384 prerender (JSON-LD) server-side.
 *
 * PageHeader exemption (DESIGN.md §5.5, UX AUTH-4): this surface intentionally
 * does NOT lead with <PageHeader>. It is a public marketing page rendered through
 * the CMS section system (hero/richText/cta/…), not a flat in-app index page — the
 * §5.5 "every top-level nav page leads with <PageHeader>" rule explicitly exempts
 * the public shell. The hero section carries the page's primary heading instead.
 */
import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import i18n from '../../i18n/index.js';
import { brand } from '../../brand/brand.js';
import { isStockOpenwopBrand } from '../../brand/defaults.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { PublicPageLoading } from './PublicPageLoading.js';
import { useDemoMode } from '../../client/useDemoMode.js';
import { RenderSections } from '../cms/SectionRenderer.js';
import type { Section } from '../cms/cmsClient.js';
import { fetchPublicPageResult, type PublicPage } from './siteClient.js';
import { applySeo } from './siteSeo.js';
import { getVisitorKey } from './visitorBeacon.js';
import { trackCtaClick, trackPageview } from './visitorSignal.js';
import { FormEmbedProvider } from './formEmbed.js';
import { consentTokenFor, loadPosture, replayAllowedFor } from './visitorConsent.js';
import { VisitorConsentBanner } from './VisitorConsentBanner.js';
import { reportWebVitals } from './webVitalsBeacon.js';
import { CatalogView, hasLargeCatalog } from './CatalogView.js';
import { EditThisPageLink } from './EditThisPageLink.js';
import { OpenAppLink } from './OpenAppLink.js';
import { PublicHeaderActions, PublicMenuActions } from '../../chrome/PublicShell.js';

/**
 * The PRE-BAKED default home page (ADR 0027 default-on) — a real, brand-aware
 * marketing page shown out of the box when no CMS page is configured. Authored in
 * the same typed-section model as a CMS page, so it renders identically and a
 * superadmin can later replace it by pointing the front page at a CMS `home` page.
 *
 * It tells one story, in order (ADR 0762): what you can build here (hero + the
 * intro film) → prompts to start from → four things to try, each drawn → the
 * app's own conformance evidence → why the run should be open → start.
 * The operator-publishable CMS twin lives at docs/site/front-page-story.sections.json.
 *
 * Built per call (not a module-level const) so its localized copy resolves against
 * the active UI locale at render time. Links to openwop.dev and the paper are
 * OpenWOP-showcase chrome, so they are DEMO-GATED like the PublicShell chips
 * (ADR 0196 Gate A: a white-label install's fallback page must not send its
 * visitors to openwop.dev).
 */
/** Where the default page's primary calls to action send a visitor — the hero
 *  button and the closing CTA share it, so repointing the page is one edit. */
const PRIMARY_CTA_URL = '/chat';

function buildDefaultSections(demo: boolean): Section[] {
  const t = (k: string): string => i18n.t(`site:${k}`);
  // #5226 — the story below is OpenWOP's own product copy. A white-label build
  // whose operator has not published a home yet gets a neutral page in its own
  // name instead (the demo is always the stock brand, so it never lands here).
  if (!demo && !isStockOpenwopBrand(brand)) return buildNeutralSections();
  return [
    { sectionId: 'd-hero', type: 'hero', data: {
      // ADR 0762 — the intro film is demo-only (SectionRenderer gates it too);
      // a white-label fallback keeps the run ledger.
      visual: demo ? 'film' : 'run',
      eyebrow: t('heroEyebrow'),
      heading: t('heroHeading'),
      subheading: t('heroSubheading'),
      ctaLabel: t('heroCtaLabel'), ctaUrl: PRIMARY_CTA_URL,
      ...(demo ? { ctaLabel2: t('heroCtaLabel2'), ctaUrl2: 'https://openwop.dev' } : {}),
    } },
    { sectionId: 'd-prompts', type: 'columns', data: { heading: t('promptsHeading'), lede: t('promptsLede'), layout: 'prompts',
      columns: [1, 2, 3, 4, 5, 6].map((i) => ({ title: t(`prompt${i}Tag`), text: t(`prompt${i}Text`), href: PRIMARY_CTA_URL })) } },
    { sectionId: 'd-try', type: 'columns', data: { eyebrow: t('divesEyebrow'), heading: t('divesHeading'), layout: 'dives',
      columns: (['canvas', 'ledger', 'approval', 'fork'] as const).map((icon, i) => ({ title: t(`dive${i + 1}Title`), text: t(`dive${i + 1}Text`), icon })) } },
    // The conformance figures describe THIS app's signed bundle — showcase
    // evidence, so a white-label fallback omits them (ADR 0196 Gate A).
    ...(demo ? [{ sectionId: 'd-evidence', type: 'columns' as const, data: {
      eyebrow: t('evidenceEyebrow'), heading: t('evidenceHeading'), lede: t('evidenceLede'), layout: 'stats',
      columns: ['296', '0', '3', '44'].map((value, i) => ({ title: value, text: t(`evidence${i + 1}Label`) })) } }] : []),
    { sectionId: 'd-shift', type: 'richText', data: { heading: t('shiftHeading'), text: t('shiftText') } },
    { sectionId: 'd-cta', type: 'cta', data: { heading: t('ctaHeading'), subheading: t('ctaSubheading'), label: t('ctaLabel'), url: PRIMARY_CTA_URL } },
  ];
}

/** The white-label fallback: the product's own name and tagline, one way in. */
function buildNeutralSections(): Section[] {
  return [{ sectionId: 'd-hero', type: 'hero', data: {
    visual: 'none',
    heading: brand.productName,
    ...(brand.tagline ? { subheading: brand.tagline } : {}),
    ctaLabel: i18n.t('site:neutralCtaLabel'), ctaUrl: PRIMARY_CTA_URL,
  } }];
}

/** Title + describe the document for the built-in default page (no CMS SEO to
 *  apply). SITE-R2-7: the localized hero subheading doubles as the meta
 *  description — a fresh install's '/' used to get an auto-generated search
 *  snippet despite marketing copy sitting right there. */
function applyDefaultTitle(): () => void {
  if (typeof document === 'undefined') return () => {};
  const prev = document.title;
  document.title = brand.tagline ? `${brand.productName} — ${brand.tagline}` : brand.productName;
  const undos: Array<() => void> = [() => { document.title = prev; }];
  // The story's subheading is OpenWOP copy, so a white-label build describes
  // itself with its own tagline (#5226).
  const desc = isStockOpenwopBrand(brand) ? i18n.t('site:heroSubheading') : brand.tagline;
  if (desc) {
    const existing = document.head.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (existing) {
      const prevDesc = existing.getAttribute('content');
      undos.push(() => { if (prevDesc === null) existing.removeAttribute('content'); else existing.setAttribute('content', prevDesc); });
      existing.setAttribute('content', desc);
    } else {
      const el = document.createElement('meta');
      el.setAttribute('name', 'description');
      el.setAttribute('content', desc);
      document.head.appendChild(el);
      undos.push(() => { el.remove(); });
    }
  }
  return () => { for (const u of undos.reverse()) u(); };
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'page'; page: PublicPage }
  /** Root only — render the pre-baked default (absent OR failed; never blank). */
  | { kind: 'default' }
  /** Slug only — the server said nothing is published here. */
  | { kind: 'notFound' }
  /** Slug only — the read failed; we don't know what's published. */
  | { kind: 'error' };

/** Where a slug-surface embed lives (UX_UPGRADE-docs R2-D1/D2). The docs shell
 *  passes `basePath: '/docs/'` + a "Back to docs" fallback so a renamed slug
 *  canonicalizes WITHIN docs and the 404/empty states never eject the reader
 *  to the marketing home. Default = the standalone `/p/` surface.
 *
 *  `isKnownSlug` (R2-D4, the collection guard) is consulted AFTER the fetch
 *  resolves and AFTER redirect canonicalization — so a renamed doc still
 *  redirects (its NEW slug passes the check), and only a page that exists but
 *  does not belong to the embedding surface renders the not-found state. The
 *  predicate must FAIL OPEN (return true) while its source list is loading. */
export interface SlugEmbed { basePath: string; fallbackTo: string; fallbackLabel: string; isKnownSlug?: (slug: string) => boolean }

export function FrontPage({ orgId, slug, surface, embed }: { orgId: string; slug: string; surface: 'root' | 'slug'; embed?: SlugEmbed }): JSX.Element {
  const { t } = useTranslation('site');
  const navigate = useNavigate();
  const location = useLocation();
  const demo = useDemoMode();
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [attempt, setAttempt] = useState(0);
  // A form on this page belongs to this site's visitor (its submission can convert them).
  const formEmbed = useMemo(() => (orgId ? { orgId } : null), [orgId]);
  // Latest-ref so the canonicalizing navigate reads the CURRENT query/hash
  // without making them fetch-effect deps (a hash change must not refetch).
  const locRef = useRef(location);
  locRef.current = location;
  // Same for the embed config: a per-render object literal must not refire the
  // fetch, and the navigate reads whatever is current.
  const embedRef = useRef(embed);
  embedRef.current = embed;

  useEffect(() => {
    // No configured org ⇒ the built-in pre-baked page; skip the network call.
    // (Only the root surface renders without an org — /p/:slug always has one.)
    if (!orgId) { setState({ kind: 'default' }); return; }
    let live = true;
    let undoSeo: (() => void) | null = null;
    let stopHeat: (() => void) | null = null;
    let stopReplay: (() => void) | null = null;
    let stopPageview: (() => void) | null = null;
    let stopCta: (() => void) | null = null;
    setState({ kind: 'loading' });
    // ADR 0236 (D1): send the anonymous visitor key so a RUNNING page
    // experiment can assign a variant (consent enforced server-side — no
    // consent/key ⇒ the plain published page, byte-identical to before).
    // ADR 0860 D5 — the key exists only when the visitor's decision allows it
    // (a recorded choice, or an already-loaded posture). A first visit with no
    // choice reads the page WITHOUT a key, never waiting on the posture request.
    const vk = getVisitorKey(orgId);
    const consentToken = consentTokenFor(orgId);
    void fetchPublicPageResult(orgId, slug, vk, consentToken).then((r) => {
      if (!live) return;
      if (r.status === 'ok') {
        // A renamed slug answers with the page's CURRENT slug — canonicalize the
        // address bar so the visitor keeps (and shares) the live URL. Root stays
        // put: '/' is already the canonical address of the home page.
        if (surface === 'slug' && r.page.slug && r.page.slug !== slug) {
          // Keep the query + hash: a renamed-slug hit from an ad must not shed
          // its UTM params mid-canonicalization (review R2-4). The base path is
          // the EMBEDDING surface's (R2-D1): a renamed doc canonicalizes to
          // /docs/new-slug, never ejecting the reader to /p/.
          navigate(`${embedRef.current?.basePath ?? '/p/'}${encodeURIComponent(r.page.slug)}${locRef.current.search}${locRef.current.hash}`, { replace: true });
          return;
        }
        setState({ kind: 'page', page: r.page });
        // R2R-2 — when the embed's guard rejects this page at resolve time,
        // skip SEO + beacons: a guard-blocked "Page not found" must not carry
        // the real page's canonical/OG meta, and an experiment must not record
        // an exposure for a body the reader never saw (ADR 0236 attribution).
        // Conservative direction: a guard list that arrives LATE misses one
        // exposure rather than fabricating one.
        const rejected = surface === 'slug' && Boolean(embedRef.current?.isKnownSlug) && !embedRef.current!.isKnownSlug!(r.page.slug);
        if (rejected) return;
        undoSeo = applySeo(r.page);
        // ONE pageview per page opened, with the visit's campaign tags and referrer,
        // stamped when this visitor was assigned a variant so the results projection
        // can attribute the exposure. Sent when the decision allows it, which may be
        // after the visitor answers the banner.
        stopPageview = trackPageview(orgId, r.page.experiment);
        stopCta = trackCtaClick(orgId, r.page.experiment);
        // ADR 0018 CWV fold-in — report real-user Core Web Vitals for this public
        // page (consent enforced server-side at the beacon, like the pageview).
        // ADR 0860 D5 — or as soon as the posture/choice allows it.
        // ADR 0951 P1 — heat capture, loaded only once the decision allows analytics
        // (the module then asks whether this site collects heat data at all).
        const startHeat = (k: string): void => {
          void import('./heatCapture.js')
            .then((m) => m.startHeatCapture({
              orgId, visitorKey: k, page: r.page.slug || '/',
              ...(r.page.experiment ? { experimentId: r.page.experiment.experimentId } : {}),
              // ADR 1279 — the version these sections are, so the map is drawn on them.
              ...(r.page.layoutVersion !== undefined ? { version: r.page.layoutVersion } : {}),
            }))
            .then((stop) => { if (live) stopHeat = stop; else stop(); })
            .catch(() => undefined);
        };
        // ADR 0951 P2 — session recording, loaded only on the visitor's explicit,
        // server-recorded yes to the separate replay choice (geometry only).
        const startReplay = (k: string): void => {
          if (!replayAllowedFor(orgId)) return;
          void import('./replayCapture.js')
            .then((m) => m.startReplayCapture({ orgId, visitorKey: k }))
            .then((stop) => { if (live) stopReplay = stop; else stop(); })
            .catch(() => undefined);
        };
        if (vk) { reportWebVitals(orgId, vk); startHeat(vk); startReplay(vk); }
        else void loadPosture(orgId).then(() => { const k = live ? getVisitorKey(orgId) : null; if (k) { reportWebVitals(orgId, k); startHeat(k); startReplay(k); } });
        return;
      }
      if (surface === 'root') {
        // ADR 0027 — the front page is never blank: absent AND failed both fall
        // back to the pre-baked page. (The failure is silent by design here; the
        // default page is a full, correct answer for '/'.)
        setState({ kind: 'default' });
        undoSeo = applyDefaultTitle();
        stopPageview = trackPageview(orgId);
        return;
      }
      setState({ kind: r.status === 'notFound' ? 'notFound' : 'error' });
      if (typeof document !== 'undefined') {
        const prev = document.title;
        document.title = `${i18n.t(r.status === 'notFound' ? 'site:pageNotFoundTitle' : 'site:pageLoadErrorTitle')} — ${brand.productName}`;
        undoSeo = () => { document.title = prev; };
      }
    });
    return () => { live = false; if (undoSeo) undoSeo(); if (stopHeat) stopHeat(); if (stopReplay) stopReplay(); if (stopPageview) stopPageview(); if (stopCta) stopCta(); };
  }, [orgId, slug, surface, navigate, attempt]);

  // The built-in page also sets a sensible title.
  useEffect(() => {
    if (orgId) return; // handled in the fetch effect
    return applyDefaultTitle();
  }, [orgId]);

  // R2-D4 — the embed's collection guard, at RENDER time (not fetch time): the
  // page fetch and the embed's own list race, so a resolution-time check loses
  // whenever the page lands first. Evaluated per render, it re-fires when the
  // list arrives; redirect canonicalization already happened at fetch time, so
  // a renamed slug never reaches here under its old name.
  const blocked = state.kind === 'page' && surface === 'slug'
    && Boolean(embed?.isKnownSlug) && !embed!.isKnownSlug!(state.page.slug);
  useEffect(() => {
    if (!blocked || typeof document === 'undefined') return;
    const prev = document.title;
    document.title = `${i18n.t('site:pageNotFoundTitle')} — ${brand.productName}`;
    return () => { document.title = prev; };
  }, [blocked]);

  if (state.kind === 'loading') return <PublicPageLoading />;

  if (state.kind === 'notFound' || state.kind === 'error' || blocked) {
    const notFound = state.kind === 'notFound' || blocked;
    return (
      <div className="cms-public-page">
        <section className="cms-public-section fp-section">
          <div className="fp-shell fp-shell--narrow">
            <div className="fp-blog__empty">
              <h1 className="fp-blog__empty-title">{t(notFound ? 'pageNotFoundTitle' : 'pageLoadErrorTitle')}</h1>
              <p className="fp-blog__empty-body">{t(notFound ? 'pageNotFoundBody' : 'pageLoadErrorBody')}</p>
              {notFound
                ? <Link to={embed?.fallbackTo ?? '/'} className="fp-btn fp-btn--ghost">{embed?.fallbackLabel ?? t('backToHome')}</Link>
                : <button type="button" className="fp-btn fp-btn--ghost" onClick={() => setAttempt((n) => n + 1)}>{t('common:retry')}</button>}
            </div>
          </div>
        </section>
      </div>
    );
  }

  const page = state.kind === 'page' ? state.page : null;
  // Root falls back to the pre-baked page when the answer has nothing to show;
  // a deep-linked slug never borrows the home content — a published-but-empty
  // page renders its own (honest) title instead.
  if (surface === 'slug' && page && page.sections.length === 0) {
    return (
      <div className="cms-public-page">
        <PublicMenuActions>
          <EditThisPageLink orgId={orgId} slug={page.slug} />
        </PublicMenuActions>
        <section className="cms-public-section fp-section">
          <div className="fp-shell fp-shell--narrow">
            <div className="fp-blog__empty">
              <h1 className="fp-blog__empty-title">{page.title}</h1>
              <Link to={embed?.fallbackTo ?? '/'} className="fp-btn fp-btn--ghost">{embed?.fallbackLabel ?? t('backToHome')}</Link>
            </div>
          </div>
        </section>
      </div>
    );
  }
  const sections = page && page.sections.length > 0 ? page.sections : buildDefaultSections(demo);
  // A large CHILD-page catalog (the Features page: many card grids) gets a
  // client-side search field. The root home page never does: a content-rich
  // home can legitimately use four card sections, and structural card count
  // alone must not turn its narrative into a feature finder.
  return (
    <div className="cms-public-page">
      <PublicMenuActions>
        {/* CMS-R2-3 — the authorized-editor jump link. Renders NOTHING (and
            issues NO request) for anonymous visitors; only a real CMS page has
            something to edit, so it is gated on `page` too. */}
        {page ? <EditThisPageLink orgId={orgId} slug={page.slug} /> : null}
      </PublicMenuActions>
      <PublicHeaderActions>
        {/* CORRECTION 2026-09-11 — `/` is the front page for signed-in visitors
            too, so give them the way back into the product. Root surface only. */}
        {surface === 'root' ? <OpenAppLink /> : null}
      </PublicHeaderActions>
      <FormEmbedProvider value={formEmbed}>
        <Suspense fallback={<div className="u-p-4"><Skeleton /></div>}>
          {surface === 'slug' && hasLargeCatalog(sections)
            ? <CatalogView sections={sections} pageTitle />
            : <RenderSections sections={sections} mode="public" pageTitle />}
        </Suspense>
      </FormEmbedProvider>
      {/* ADR 0860 D6 — after the content, so it never precedes the page in Tab order. */}
      {orgId ? <VisitorConsentBanner orgId={orgId} /> : null}
    </div>
  );
}
