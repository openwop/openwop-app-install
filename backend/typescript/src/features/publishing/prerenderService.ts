/**
 * Crawler prerender (ADR 0384 Phases 2–4) — composes the EXISTING public
 * projection (`publicPageBySlug` — published-only, org→tenant, locale
 * negotiation, redirect-follow) into a full HTML document for crawlers:
 * inline `<head>` (title/description/robots/OG/Twitter/canonical), semantic
 * body from `sectionHtml`, JSON-LD (Phase 3), hreflang (Phase 4).
 *
 * Invariants (test-enforced):
 *   - NO re-derivation: every head value comes from the projection's `seo`
 *     block or the localized page — the bot head equals the SPA's eventual
 *     head field-for-field, and matches sitemap.xml/feed.rss (same SSoT).
 *   - NO cloaking: bot and human resolve the SAME page through the SAME
 *     `publicPageBySlug` call; only the markup differs. Bots send no `vk`, so
 *     they get the plain published page (exactly what a consentless human
 *     gets — ADR 0236 assignment requires an explicit visitor key).
 *   - Honest-off: an unrenderable section (unknown future type) returns null
 *     and the caller serves the SPA shell — never a partial document.
 */
import type { Page, Section } from '../cms/cmsService.js';
import { videoUploadDateTime } from '../../host/videoUploadDate.js';
// ADR 0406 Phase 1 — settings are core-owned now; importing the core module
// directly removes the publishing→cms feature edge this line used to carry.
import { getOrg } from '../../host/accessControlService.js';
import { markedSection, type DrawnFields } from './fieldMarks.js';
import { withImageSizes } from './pageImages.js';
import { withLanguageLinks } from './siteLanguage.js';
import { editedPageProjection, publicPageBySlug, negotiatePublicLocale, listPublicBlog, publicPageUrl, customDomainPageUrl, languagePrefix, publicLanguages, sitePathsIn } from './publishingService.js';
import { escapeHtml, pageBodyHtml } from './sectionHtml.js';
import { siteFrameFor, withSiteFrame } from './siteFrame.js';
import type { PublicFormPlacement } from '../../host/publicFormPort.js';
import { resolveContentSection, isEssentialSectionType, type ResolvedContentSection } from '../../host/contentDataSources.js';
import { TtlLruCache } from './publicReadCache.js';
import { readSiteContentSeq } from '../../host/siteState.js';
import { aiCrawlerOf } from '../../host/traffic/aiCrawlers.js';
import { configuredPublicBaseUrl, vendorPublicBase } from '../featureRoute.js';
import type { VisitorConsentContext } from '../../host/consentSeam.js';
import { systemSiteProfile } from '../../host/systemSiteProfile.js';

// ─── bot detection (UA allowlist, env-extensible) ────────────────────────────

/** Social unfurlers + AI crawlers (superset of the MyndHyve list). */
const BOT_UA_TOKENS = [
  // social unfurlers
  'facebookexternalhit', 'facebot', 'twitterbot', 'linkedinbot', 'slackbot',
  'discordbot', 'whatsapp', 'telegrambot', 'pinterest', 'redditbot', 'applebot',
  // search engines (document parity with the sitemap they crawl)
  'googlebot', 'bingbot', 'duckduckbot', 'yandexbot', 'baiduspider',
  // Googlebot AS CLOUD RUN SEES IT behind Firebase Hosting (#5227). The Hosting
  // rewrite replaces the `Googlebot` token with `Google-Firebase` before it
  // forwards the request — `(compatible; Googlebot/2.1; +http://www.google.com/bot.html)`
  // arrives as `(compatible; Google-Firebase/2.1; …)`, desktop and smartphone
  // alike (MEASURED 2026-10-25 in the myndhyve-prod request logs). Without this
  // token every Google crawl of a Hosting-fronted deploy got the bare SPA shell,
  // so the public pages were unindexed while bingbot/GPTBot (passed through
  // unchanged) got the prerender.
  'google-firebase',
  // AI crawlers
  'gptbot', 'chatgpt-user', 'oai-searchbot', 'claudebot', 'claude-user',
  'anthropic-ai', 'perplexitybot', 'perplexity-user', 'google-extended',
  'applebot-extended', 'ccbot', 'bytespider', 'amazonbot', 'meta-externalagent',
  'cohere-ai', 'diffbot', 'youbot',
];

function extraBotTokens(): string[] {
  return (process.env.OPENWOP_SEO_BOT_UA_EXTRA ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Case-insensitive substring match against the allowlist, and every crawler the AI report
 *  names: one that is counted must also get the page (ADR 1377 item 19). */
export function isBotUserAgent(userAgent: string | undefined): boolean {
  if (!userAgent) return false;
  const ua = userAgent.toLowerCase();
  return aiCrawlerOf(ua) !== null || [...BOT_UA_TOKENS, ...extraBotTokens()].some((t) => ua.includes(t));
}

/** Operator kill-switch (env, NOT a tenant toggle — ADR 0384 "why no toggle"). */
export function prerenderDisabled(): boolean {
  return process.env.OPENWOP_SEO_PRERENDER_DISABLED === 'true';
}

/** Prerender cache TTL seconds (published-gated, low-churn content). */
export function prerenderTtlSeconds(): number {
  const raw = Number(process.env.OPENWOP_SEO_PRERENDER_TTL_S);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 3600;
}

/** `Cache-Control` for a published page (ADR 1370). A browser or CDN cannot see the
 *  site's change number, so it may keep a page for a minute, and may show that copy
 *  while it asks for a new one for a further minute. */
export function publicPageCacheControl(): string {
  const maxAge = Math.min(60, prerenderTtlSeconds());
  return `public, max-age=${maxAge}${maxAge > 0 ? ', stale-while-revalidate=60' : ''}`;
}

// ─── document assembly ───────────────────────────────────────────────────────

export interface HeadInput {
  seo: {
    title: string;
    description: string;
    canonicalUrl: string;
    ogTitle: string;
    ogDescription: string;
    ogImageUrl?: string;
    noindex: boolean;
  };
  /** PUB2-B2 — OPTIONAL. `locale` reaches `<html lang>` and `og:locale`, both of
   *  which are claims: `lang` selects a screen reader's pronunciation rules and
   *  a search engine's language targeting. When the negotiation could not be
   *  made there is no honest value, and a guess is worse than an omission — an
   *  absent `lang` means "unspecified", while `lang="en"` over Portuguese is
   *  wrong. Absent here ⇒ both are omitted, not defaulted. */
  locale?: string;
  /** Site display name for og:site_name / JSON-LD (org name — never invented). */
  siteName?: string;
  /** hreflang alternates (Phase 4): locale → absolute URL. */
  alternates?: Record<string, string>;
  /** JSON-LD blocks (Phase 3), already-serializable objects. */
  jsonLd?: object[];
  /** ADR 1279 (BEH-09) — the page version these sections are, for the visitor
   *  runtime's heat batches (`<meta name="owp-layout-version">`). */
  layoutVersion?: number;
}

function metaTags(h: HeadInput): string {
  const s = h.seo;
  const tags: string[] = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escapeHtml(s.title)}</title>`,
    `<meta name="description" content="${escapeHtml(s.description)}">`,
    `<meta name="robots" content="${s.noindex ? 'noindex, nofollow' : 'index, follow'}">`,
    `<link rel="canonical" href="${escapeHtml(s.canonicalUrl)}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeHtml(s.ogTitle)}">`,
    `<meta property="og:description" content="${escapeHtml(s.ogDescription)}">`,
    `<meta property="og:url" content="${escapeHtml(s.canonicalUrl)}">`,
  ];
  if (h.locale) tags.push(`<meta property="og:locale" content="${escapeHtml(h.locale)}">`);
  if (h.siteName) tags.push(`<meta property="og:site_name" content="${escapeHtml(h.siteName)}">`);
  if (s.ogImageUrl) {
    tags.push(
      `<meta property="og:image" content="${escapeHtml(s.ogImageUrl)}">`,
      `<meta property="og:image:width" content="1200">`,
      `<meta property="og:image:height" content="630">`,
      `<meta name="twitter:card" content="summary_large_image">`,
      `<meta name="twitter:image" content="${escapeHtml(s.ogImageUrl)}">`,
    );
  } else {
    tags.push(`<meta name="twitter:card" content="summary">`);
  }
  tags.push(
    `<meta name="twitter:title" content="${escapeHtml(s.ogTitle)}">`,
    `<meta name="twitter:description" content="${escapeHtml(s.ogDescription)}">`,
  );
  for (const [loc, url] of Object.entries(h.alternates ?? {})) {
    tags.push(`<link rel="alternate" hreflang="${escapeHtml(loc)}" href="${escapeHtml(url)}">`);
  }
  if (h.layoutVersion !== undefined && Number.isInteger(h.layoutVersion) && h.layoutVersion > 0) {
    tags.push(`<meta name="owp-layout-version" content="${h.layoutVersion}">`);
  }
  for (const block of h.jsonLd ?? []) {
    // `<` escaped inside JSON so `</script>` can never break out of the block.
    tags.push(`<script type="application/ld+json">${JSON.stringify(block).replace(/</g, '\\u003c')}</script>`);
  }
  return tags.join('\n');
}

export function buildHtmlDocument(head: HeadInput, bodyInner: string): string {
  return `<!doctype html>
<html${head.locale ? ` lang="${escapeHtml(head.locale)}"` : ''}>
<head>
${metaTags(head)}
</head>
<body>
${bodyInner}
</body>
</html>
`;
}

// ─── JSON-LD (Phase 3 — emitted from the projection + org, honestly scoped) ──

interface JsonLdInput {
  seo: HeadInput['seo'];
  page: { title: string; updatedAt: string; slug: string; sections: Section[]; kind?: 'post'; publishedAt?: string };
  locale: string;
  siteName?: string;
  baseUrl: string;
  /** ADR 0824 D3 — Organization `sameAs` (absent ⇒ omitted). */
  organizationSameAs?: string[];
}

/** ADR 0843 — a `video` section's `m:ss` length as an ISO 8601 duration
 *  (`1:57` → `PT1M57S`, `0:45` → `PT45S`, `75:00` → `PT1H15M`). Null when the
 *  length is not `m:ss`. */
export function videoIsoDuration(length: string): string | null {
  const m = /^(\d{1,3}):([0-5]\d)$/.exec(length.trim());
  if (!m) return null;
  const total = Number(m[1]) * 60 + Number(m[2]);
  const h = Math.floor(total / 3600);
  const min = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  if (total === 0) return null;
  return `PT${h ? `${h}H` : ''}${min ? `${min}M` : ''}${sec ? `${sec}S` : ''}`;
}

/** The player URL for a YouTube watch / short link (`embedUrl` names the
 *  player, not the watch page); the given URL when no video id parses. */
function youtubeEmbedUrl(url: string): string {
  try {
    const u = new URL(url);
    const id = u.hostname === 'youtu.be' ? u.pathname.slice(1) : u.searchParams.get('v') ?? '';
    return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? `https://www.youtube.com/embed/${id}` : url;
  } catch {
    return url;
  }
}

/** ADR 0843 — schema.org VideoObject from one validated `video` section, or
 *  null when a required field (name, description, thumbnailUrl, contentUrl)
 *  is absent or not https. With a `youtubeUrl`, `url` is that watch page and
 *  `embedUrl` its player. */
export function videoObject(d: Record<string, unknown>): object | null {
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const https = (v: unknown): string => (/^https:\/\//i.test(text(v)) ? text(v) : '');
  const name = text(d.title);
  const description = text(d.description);
  const thumbnailUrl = https(d.poster);
  const contentUrl = https(d.src);
  const youtube = https(d.youtubeUrl);
  // ADR 1243 D1 — a YouTube-only film has no file: Google accepts `embedUrl` in
  // place of `contentUrl`. A thumbnail is still required, so a posterless one emits nothing.
  if (!name || !description || !thumbnailUrl || (!contentUrl && !youtube)) return null;
  const duration = videoIsoDuration(text(d.length));
  // Google wants a datetime with a timezone; a stored date becomes midnight UTC.
  const uploadDate = videoUploadDateTime(d.uploadDate);
  return {
    '@context': 'https://schema.org',
    '@type': 'VideoObject',
    name,
    description,
    thumbnailUrl,
    ...(contentUrl ? { contentUrl } : {}),
    ...(duration ? { duration } : {}),
    ...(uploadDate ? { uploadDate } : {}),
    ...(youtube ? { embedUrl: youtubeEmbedUrl(youtube), url: youtube } : {}),
  };
}

/** Organization + WebSite + WebPage/Article + BreadcrumbList — plus FAQPage
 *  when the page holds typed `faq` sections. (ADR 0384 deferred FAQPage
 *  "until a typed `faq` section exists"; R2-G10 shipped that type, so the
 *  block is now emitted from the SAME validated section data — never
 *  fabricated from non-FAQ sections.) */
export function jsonLdBlocks(input: JsonLdInput): object[] {
  const { seo, page, locale, siteName, baseUrl } = input;
  const blocks: object[] = [];
  const faqItems = page.sections.filter((s) => s.type === 'faq').flatMap((s) => {
    const items = (s.data as { items?: unknown }).items;
    return Array.isArray(items)
      ? items.filter((it): it is { q: string; a: string } => {
        const ii = it as { q?: unknown; a?: unknown };
        return typeof ii.q === 'string' && ii.q.length > 0 && typeof ii.a === 'string' && ii.a.length > 0;
      })
      : [];
  });
  if (faqItems.length > 0) {
    blocks.push({
      '@context': 'https://schema.org',
      '@type': 'FAQPage',
      mainEntity: faqItems.map((it) => ({
        '@type': 'Question',
        name: it.q,
        acceptedAnswer: { '@type': 'Answer', text: it.a },
      })),
    });
  }
  // ADR 0843 — one VideoObject per `video` section, from the SAME validated
  // data the page renders (never fabricated: a section missing a required
  // VideoObject field, or carrying a non-https URL, emits nothing).
  for (const s of page.sections) {
    // ADR 1082 — a `films` section: one VideoObject per film, same rule.
    if (s.type === 'films') {
      const films = (s.data as { films?: unknown }).films;
      for (const f of Array.isArray(films) ? films : []) {
        const v = f && typeof f === 'object' ? videoObject(f as Record<string, unknown>) : null;
        if (v) blocks.push(v);
      }
      continue;
    }
    if (s.type !== 'video') continue;
    const v = videoObject(s.data as Record<string, unknown>);
    if (v) blocks.push(v);
    // ADR 1032 — a second film in the same section is its own VideoObject.
    const f2 = (s.data as { film2?: unknown }).film2;
    const v2 = f2 && typeof f2 === 'object' ? videoObject(f2 as Record<string, unknown>) : null;
    if (v2) blocks.push(v2);
  }
  if (siteName) {
    blocks.push({
      '@context': 'https://schema.org', '@type': 'Organization', name: siteName, url: baseUrl,
      ...(input.organizationSameAs && input.organizationSameAs.length > 0 ? { sameAs: input.organizationSameAs } : {}),
    });
    blocks.push({ '@context': 'https://schema.org', '@type': 'WebSite', name: siteName, url: baseUrl });
  }
  // Article when the page carries article semantics (hero + richText body), or
  // is a blog post (ADR 0813 — a post's title is post chrome, not a hero).
  // ADR 0824 D3 — never the `home` page: it is served at `/` and is the site's
  // front door, which is a WebPage whatever sections it happens to hold (the
  // live home was typed Article because it has a hero and a richText block).
  const isArticle = page.kind === 'post'
    || (page.slug !== 'home' && page.sections.some((s) => s.type === 'hero') && page.sections.some((s) => s.type === 'richText'));
  blocks.push({
    '@context': 'https://schema.org',
    '@type': isArticle ? 'Article' : 'WebPage',
    headline: seo.title,
    description: seo.description,
    ...(isArticle && page.publishedAt ? { datePublished: page.publishedAt } : {}),
    dateModified: page.updatedAt,
    inLanguage: locale,
    url: seo.canonicalUrl,
    ...(seo.ogImageUrl ? { image: seo.ogImageUrl } : {}),
  });
  blocks.push({
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: siteName ?? 'Home', item: baseUrl },
      { '@type': 'ListItem', position: 2, name: page.title, item: seo.canonicalUrl },
    ],
  });
  return blocks;
}

// ─── the composed prerender ──────────────────────────────────────────────────

export interface PrerenderResult {
  html: string;
  locale: string;
  noindex: boolean;
  /** The page carries a live form (a per-visit token, and a form that may be
   *  unpublished at any moment), so this document must not be stored or shared. */
  hasForm?: true;
  /** The page shows records read from another store (possibly another workspace's), so
   *  no change number covers it (ADR 1370): it is kept only briefly. */
  hasRecords?: true;
  /** ADR 1362 D6 — the page test and the arm this document shows. */
  experiment?: { experimentId: string; variant: string };
  /** ADR 1315 D3 — the page was renamed and asked for at its old address: the path it
   *  has now. A customer site sends the visitor there instead of drawing it twice. */
  movedTo?: string;
}

export interface PageTestVisitor { key: string; consent: VisitorConsentContext }

/** ADR 0948 D13 — a page drawn as a step of something else (a funnel step on the
 *  client's domain): the address that step is shared at, and the step's own
 *  navigation, placed at the end of `<main>`. */
export interface PrerenderStepDocument {
  /** Replaces the page's DERIVED canonical (and `og:url`); one the author set stays theirs. */
  canonicalUrl: string;
  /** Trusted HTML the caller built and escaped, placed before `</main>`. */
  afterMain?: string;
}

/** Renders one form reference of the page (`host/publicFormPort.ts`). Passed only
 *  for a bound custom domain, where no SPA runs to render it. */
export type PageFormRenderer = (at: PublicFormPlacement) => Promise<string>;

/** The form a section shows, when it shows one: a `form` section, or a hero whose
 *  visual is a form (ADR 1061). The same rule as `SectionRenderer.tsx`. */
export function formPlacementOf(section: Section, locale: string): PublicFormPlacement | null {
  const d = section.data as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  if (section.type !== 'form' && !(section.type === 'hero' && d.visual === 'form')) return null;
  const formId = text(d.formId);
  if (!formId) return null;
  const submitLabel = section.type === 'form' ? text(d.submitLabel) : '';
  return {
    sectionId: section.sectionId, formId, locale,
    showTitle: !text(section.type === 'form' ? d.heading : d.formHeading),
    ...(submitLabel ? { submitLabel } : {}),
  };
}

/**
 * Prerender one published page, or null when the body is unrenderable (the
 * caller serves the SPA shell). Throws the projection's own errors (404 for
 * unknown org/slug — the uniform-404 posture is inherited, not re-implemented).
 */
export async function prerenderPage(
  orgId: string,
  slug: string,
  baseUrl: string,
  acceptLanguage: string | null | undefined,
  siteName?: string,
  /** The verified custom domain this page is served on (`https://<host>`), from
   *  `boundSiteOrigin`. It becomes the canonical, `og:url` and JSON-LD site URL;
   *  asset URLs keep `baseUrl`. Absent on the platform origin. */
  siteOrigin?: string | null,
  renderForm?: PageFormRenderer,
  /** ADR 1362 D6 — the visitor's key and proven choice, for a page test. The caller
   *  must send the answer `private, no-store`; it is never put in the shared cache. */
  visitor?: PageTestVisitor,
  /** ADR 1367 D3 — later pages of the page's lists, from the address (`listPagesOf`). */
  listPages?: Record<string, number>,
  /** ADR 0948 D13 — set when the page is drawn as a step of a funnel. Never cached. */
  stepDocument?: PrerenderStepDocument,
): Promise<PrerenderResult | null> {
  return prerenderProjection(orgId, await publicPageBySlug(orgId, slug, baseUrl, acceptLanguage ?? null, visitor?.key ?? null, visitor?.consent), baseUrl, siteName, siteOrigin, renderForm, listPages, undefined, undefined, stepDocument);
}

/** ADR 1362 D3 — the document a visitor would get for a page as it is being edited.
 *  The SAME drawing as `prerenderPage`; only where the words come from differs. Its
 *  forms are headings only: a live form mints a visitor's token. */
export async function prerenderEditedPage(
  tenantId: string, orgId: string, pageId: string,
  /** `drawn` (ADR 1364 D7): mark each field in the document, and list the marked ones here. */
  edited: { title?: string; sections: unknown; locale?: string; drawn?: DrawnFields },
  baseUrl: string, siteOrigin: string, siteName?: string,
  /** The pages its menu is made of, when they are not the live ones (ADR 1366 D4). */
  site?: Page[],
): Promise<PrerenderResult | null> {
  return prerenderProjection(orgId, await editedPageProjection(tenantId, orgId, pageId, edited, baseUrl), baseUrl, siteName, siteOrigin, undefined, undefined, site, edited.drawn);
}

/** Draw a public projection as a whole document. */
async function prerenderProjection(
  orgId: string,
  found: Awaited<ReturnType<typeof publicPageBySlug>> & { unframed?: boolean },
  baseUrl: string,
  siteName?: string,
  siteOrigin?: string | null,
  renderForm?: PageFormRenderer,
  listPages?: Record<string, number>,
  site?: Page[],
  drawn?: DrawnFields,
  stepDocument?: PrerenderStepDocument,
): Promise<PrerenderResult | null> {
  const { locale, served } = found;
  // A canonical the author set stays theirs; only the derived app URL is replaced.
  // A copy, never a write into the projection (which may be shared).
  // ADR 1370 D5 — each language is one address, however the visitor arrived at it. A
  // funnel step has the one address it is shared at (ADR 0948 D13).
  const derived = found.page.seo.canonicalUrl === publicPageUrl(baseUrl, orgId, found.page);
  const addressIn = siteOrigin && derived && !stepDocument
    ? (l: string): string => customDomainPageUrl(siteOrigin, found.page, l === served[0] ? undefined : l) : null;
  const address = derived && stepDocument ? stepDocument.canonicalUrl : addressIn?.(locale);
  const page = address ? { ...found.page, seo: { ...found.page.seo, canonicalUrl: address } } : found.page;

  // og:site_name / JSON-LD Organization from the org record — never invented.
  // An operator-provided site name (env) overrides; absence omits the fields.
  // Resolved BEFORE the body so the tenant is available for entity resolution.
  let resolvedSiteName = siteName;
  // ADR 0824 D3 — the reference deployment's self-description (null for every
  // other org / a non-demo install, which then renders exactly as before).
  // Precedence: operator env > the profile > the org record's name.
  const profile = systemSiteProfile(orgId, page.slug, baseUrl, page.seo.description);
  if (!resolvedSiteName && profile) resolvedSiteName = profile.siteName;
  let tenantId: string | undefined;
  try {
    const org = await getOrg(orgId);
    if (org) {
      tenantId = org.tenantId;
      if (!resolvedSiteName && typeof org.name === 'string' && org.name.trim()) resolvedSiteName = org.name.trim();
    }
  } catch {
    // Org metadata is an enhancement here — publicPageBySlug already 404'd unknown orgs.
  }

  // ADR 0407 D3 — resolve referenced entity sections SERVER-SIDE for crawlers
  // via the core content-section registry (published + public + live rows only
  // — the same gate humans hit, so no cloaking). Bounded (≤ the section's limit,
  // rare per page); a resolver failure degrades to the section's chrome.
  const resolvedSections: Record<string, ResolvedContentSection> = {};
  let hasRecords = false;
  for (const s of page.sections) {
    // ADR 0641 decision 8 — an ESSENTIAL section type is resolved here too, and
    // `resolveContentSection` THROWS for it rather than returning null. That
    // exception is deliberately NOT caught: letting it propagate is what fails
    // the prerender for this page instead of emitting intact chrome around
    // nothing. Catching it here would rebuild the degradation the flag exists
    // to prevent, one layer down.
    if (s.type !== 'entityList' && s.type !== 'entityDetail' && s.type !== 'productGrid' && !isEssentialSectionType(s.type)) continue;
    hasRecords = true;
    const r = await resolveContentSection(s.type, s.data as Record<string, unknown>, {
      ...(tenantId ? { pageTenantId: tenantId } : {}),
      locale,
      ...(listPages?.[s.sectionId] ? { listPage: listPages[s.sectionId] } : {}),
    });
    if (r) resolvedSections[s.sectionId] = r;
  }

  const bodyOpts = {
    assetBase: baseUrl,
    ...(siteOrigin ? { customerSite: true } : {}),
    // ADR 1244 — a post's <h1> is its title (below); any other page with no
    // hero takes its first section heading as the <h1>.
    pageTitle: page.kind !== 'post',
    ...(drawn ? { markFields: (s: Section, draw: (x: Section) => string | null) => {
      const m = markedSection(s, draw);
      if (m) drawn[s.sectionId] = m.fields;
      return m?.html ?? draw(s);
    } } : {}),
    ...(Object.keys(resolvedSections).length > 0 ? { resolvedSections } : {}),
  };

  // Last, because taking a posted form happens here: a page that fails to render
  // for another reason must fail before the answers are recorded, not after. So a
  // page with a section this build cannot render is refused first; the form's own
  // markup never decides that.
  if (renderForm && pageBodyHtml(page.sections, bodyOpts) === null) return null;
  const formHtml: Record<string, string> = {};
  if (renderForm) {
    for (const s of page.sections) {
      const at = formPlacementOf(s, locale);
      if (at) formHtml[s.sectionId] = await renderForm(at);
    }
  }
  const hasForm = Object.keys(formHtml).length > 0;

  const body = pageBodyHtml(page.sections, { ...bodyOpts, ...(hasForm ? { formHtml } : {}) });
  if (body === null) return null; // unknown section type → SPA fallback
  // ADR 0813 — a post's title is SPA post chrome (BlogPostPage's <h1>), not a
  // section, so a crawler would otherwise get a body with no <h1>. A post that
  // authors its own hero already has one.
  const titled = page.kind === 'post' && !page.sections.some((s) => s.type === 'hero')
    // ADR 0836 D7 — a replacer FUNCTION: a string replacement interprets `$'`,
    // `` $` `` and `$&` in the (author-controlled) title as splice patterns.
    ? body.replace('<main>\n', () => `<main>\n<header>\n<h1>${escapeHtml(page.title)}</h1>\n</header>\n`)
    : body;
  const sized = await withImageSizes(titled, tenantId);
  // ADR 0948 D13 — the step's navigation closes `<main>` (the last one: section
  // HTML is escaped, so it holds no literal `</main>` of its own).
  const end = sized.lastIndexOf('</main>');
  const crawlerBody = stepDocument?.afterMain && end >= 0
    ? `${sized.slice(0, end)}${stepDocument.afterMain}${sized.slice(end)}`
    : sized;

  // ADR 1362 D1 — a customer's own address has no app shell around the page, so the
  // document carries the site's header, menu and footer itself. A funnel step carries
  // its own links instead (ADR 0948 D13).
  const drawnBody = siteOrigin && !found.unframed && !stepDocument
    ? withSiteFrame(crawlerBody, await siteFrameFor(orgId, page.slug, resolvedSiteName ?? new URL(siteOrigin).hostname, locale, site), new URL(customDomainPageUrl(siteOrigin, page)).pathname, locale)
    : crawlerBody;

  const framedBody = siteOrigin && !stepDocument && locale !== served[0] ? withLanguageLinks(drawnBody, languagePrefix(locale), await sitePathsIn(orgId, locale, site)) : drawnBody;

  // hreflang alternates (ADR 0064), only when the page serves more than the base
  // locale. On the site's own address each language has one (ADR 1370 D5). On the
  // platform origin, or under a canonical the author set, they share the canonical.
  // ADR 0861 D5 (CMSL2WF-5) — the locales THIS page serves (`served`, from
  // `localizePage` over the stored row), not every org locale: a withheld
  // translation was advertised to crawlers that the page then refused to serve.
  const all = served.filter(Boolean);
  const alternates: Record<string, string> | undefined = all.length > 1
    ? Object.fromEntries([...all.map((l) => [l, addressIn?.(l) ?? page.seo.canonicalUrl] as const), ['x-default', addressIn?.(all[0]!) ?? page.seo.canonicalUrl] as const])
    : undefined;

  const html = buildHtmlDocument(
    {
      seo: page.seo,
      locale,
      ...(resolvedSiteName !== undefined ? { siteName: resolvedSiteName } : {}),
      ...(alternates !== undefined ? { alternates } : {}),
      ...(page.layoutVersion !== undefined ? { layoutVersion: page.layoutVersion } : {}),
      jsonLd: [
        ...jsonLdBlocks({
          seo: page.seo, page, locale, baseUrl: siteOrigin ?? baseUrl,
          ...(resolvedSiteName !== undefined ? { siteName: resolvedSiteName } : {}),
          ...(profile ? { organizationSameAs: profile.organizationSameAs } : {}),
        }),
        ...(profile?.pageBlocks ?? []),
        // ADR 0407 D3 — an ItemList per resolved entityList/entityDetail (the
        // SEO-valuable structured data for entity collections). Honest: only
        // resolved (public, live) items appear.
        // ADR 0653 phase C — `url` on a ListItem when the resolver supplied an
        // `href`, ABSENT otherwise.
        //
        // `ResolvedContentItem.href` has been declared since ADR 0407 and read
        // by nobody: this emitter built `{name}` with no `url`, and the only
        // `.href` reader in the tree is a `columns` card's OWN href in
        // `sectionHtml.ts`, which is a different field entirely. So the producer
        // side and the consumer side were both dead, and closing either alone
        // would have been useless — found by the peer session while scoping the
        // entityDetail slug-binding deferral.
        //
        // Conditional rather than always-present, and that is the load-bearing
        // part. schema.org `url` on a ListItem is a CLAIM that the item has a
        // followable page. Entities have no public page routes yet — the
        // deferral ADR 0407 records "with cause" — so emitting a guessed URL
        // would put a 404 in structured data a crawler trusts. An absent field
        // is a smaller, honest gap; a present-and-wrong one is the quiet lie
        // this codebase keeps choosing against.
        ...Object.values(resolvedSections).filter((r) => r.items.length > 0).map((r) => ({
          '@context': 'https://schema.org',
          '@type': 'ItemList',
          itemListElement: r.items.map((it, i) => ({
            '@type': 'ListItem',
            position: i + 1,
            name: it.title,
            ...(it.href === undefined || it.href === '' ? {} : { url: it.href }),
          })),
        })),
      ],
    },
    framedBody,
  );
  return { html, locale, noindex: page.seo.noindex, ...(hasForm ? { hasForm: true as const } : {}), ...(hasRecords ? { hasRecords: true as const } : {}), ...(page.experiment ? { experiment: page.experiment } : {}), ...(page.redirectedFrom ? { movedTo: customDomainPageUrl('', page, siteOrigin && locale !== served[0] ? locale : undefined) } : {}) };
}

// ─── prerender HTML memo (SEO-2) ──────────────────────────────────────────────

// Per `(orgId, slug, negotiated-locale, change number)` memo over the full
// projection + render (TTL = the prerender TTL). The change number (ADR 1370,
// `host/siteState.ts`) rises with every visible change, so a publish is served at
// the next request, on every server; entries under the old number age out. The
// `Vary: User-Agent` on the platform-origin door otherwise fragments the CDN
// per-UA, so `max-age` is effectively uncached; this memo restores hit-rate at
// the origin. Bounded LRU so a hostile client varying Accept-Language cannot
// grow the map without bound. `baseUrl`/`siteName` are stable per deployment, so
// they are NOT in the key (they're bound at render time). Nulls (SPA-shell
// fallback) are not cached — rare and cheap.
const RECORDS_TTL_MS = 60_000;
const prerenderHtmlCache = new TtlLruCache<PrerenderResult>(() => prerenderTtlSeconds() * 1000, 500);

/**
 * `prerenderPage` behind the HTML memo. The route uses THIS; the raw
 * `prerenderPage` stays exported for tests/callers that need an uncached render.
 */
export async function prerenderPageCached(
  orgId: string,
  slug: string,
  baseUrl: string,
  acceptLanguage: string | null | undefined,
  siteName?: string,
  siteOrigin?: string | null,
  renderForm?: PageFormRenderer,
  listPages?: Record<string, number>,
): Promise<PrerenderResult | null> {
  // ADR 1367 D3 — a later page of a list is drawn fresh and never stored: the address is
  // the visitor's to write, so keeping these would let one of them push out every page.
  if (listPages && Object.keys(listPages).length > 0) return prerenderPage(orgId, slug, baseUrl, acceptLanguage, siteName, siteOrigin, renderForm, undefined, listPages);
  const locale = await negotiatePublicLocale(orgId, acceptLanguage);
  if (locale === null) {
    // PUB2-B1 — the negotiation failed, so there is no honest key to file this
    // document under. Caching it anyway is what served one visitor's language to
    // the next: every failing request collapsed to the same fabricated `'en'`
    // key, and the first render (correct for ITS visitor) became everyone's hit.
    // Render fresh and store nothing — degraded hit-rate, never wrong content.
    return prerenderPage(orgId, slug, baseUrl, acceptLanguage, siteName, siteOrigin, renderForm);
  }
  // ADR 0836 D7 — `baseUrl` is bound into every absolute URL of the document
  // (canonical, og, hreflang, JSON-LD, image src). It is stable only when it
  // comes from configuration; without `OPENWOP_PUBLIC_BASE_URL` it is derived
  // from `X-Forwarded-Host`, so caching it let one forged request serve its
  // origin to every visitor for the TTL. Request-derived ⇒ render fresh, store
  // nothing (the PUB2-B1 posture above). Keying on it instead would let forged
  // hosts evict the whole LRU.
  if (baseUrl !== configuredPublicBaseUrl()) return prerenderPage(orgId, slug, baseUrl, acceptLanguage, siteName, siteOrigin, renderForm);
  // Read BEFORE the content: a change landing in between is stored under the old
  // number, which nobody asks for again. Unreadable ⇒ render fresh, store nothing.
  const seq = await readSiteContentSeq(orgId).catch(() => null);
  if (seq === null) return prerenderPage(orgId, slug, baseUrl, acceptLanguage, siteName, siteOrigin, renderForm);
  // The site origin is part of the key: a page served on its custom domain names
  // that domain, so it must never be served from the platform-origin entry (or the
  // reverse). Safe to key on: it comes from a verified bound domain, never from a
  // request header, so a forged host cannot mint entries.
  const key = `${orgId}\n${slug}\n${locale}\n${siteOrigin ?? ''}\n${seq}`;
  const hit = prerenderHtmlCache.get(key);
  if (hit) return hit;
  const out = await prerenderPage(orgId, slug, baseUrl, acceptLanguage, siteName, siteOrigin, renderForm);
  // A page with a live form is never stored: its token is one visit's, and an
  // unpublished form must be gone on the next load, not an hour later.
  if (out && !out.hasForm) prerenderHtmlCache.set(key, out, out.hasRecords ? RECORDS_TTL_MS : undefined);
  return out;
}

// ─── blog-index prerender (ADR 0391 — custom-domain `/blog`) ──────────────────

/**
 * A semantic crawler document for the blog INDEX (title / date / byline /
 * excerpt links) over the `listPublicBlog` projection. Post links are relative
 * (`/blog/:slug`) so they resolve on the bound custom host (customDomain.ts maps
 * `/blog/:slug` → the page prerender) AND on the platform origin. Honest head:
 * no fabricated fields; unknown org 404s inside `listPublicBlog`.
 */
export async function prerenderBlogIndex(
  orgId: string,
  baseUrl: string,
  siteName?: string,
  acceptLanguage?: string | null,
  /** The verified custom domain (see `prerenderPage`); its `/blog` is the canonical. */
  siteOrigin?: string | null,
): Promise<string> {
  // ADR 0668 D3 (CMSLWF-20) — the reader's locale was dropped HERE. This function
  // negotiates a locale for `<html lang>` (below) but called `listPublicBlog` with no
  // `acceptLanguage`, so every excerpt and reading estimate stayed base-language while the
  // document declared `lang="es"` — the head and the body disagreeing about the same page,
  // which is the family this ADR exists to close. PUB2-B2's "it negotiates like every other
  // prerendered document now" was true of the ATTRIBUTE and false of the CONTENT.
  //
  // The two negotiations stay separate on purpose: `negotiatePublicLocale` returns `null`
  // on a failed settings read so the attribute is OMITTED rather than guessed (PUB2-B1),
  // whereas the content path falls back to the org's base locale. Same input, deliberately
  // different failure semantics.
  const { posts } = await listPublicBlog(orgId, undefined, acceptLanguage ?? null);
  // The site name resolves exactly as in `prerenderPage`: operator env > the system
  // site profile (ADR 0824 D3) > the org record's name. Without this the index was the
  // one prerendered document titled a bare "Blog" while every post on the same site
  // carried the site's name.
  let resolvedSiteName = siteName;
  if (!resolvedSiteName) resolvedSiteName = systemSiteProfile(orgId, 'blog', baseUrl, '')?.siteName;
  if (!resolvedSiteName) {
    try {
      const org = await getOrg(orgId);
      if (org && typeof org.name === 'string' && org.name.trim()) resolvedSiteName = org.name.trim();
    } catch {
      // Org metadata is an enhancement here — listPublicBlog already 404'd unknown orgs.
    }
  }
  const heading = resolvedSiteName ? `${resolvedSiteName} — Blog` : 'Blog';
  const items = posts.map((p) => {
    const byline = p.authorName ? `<span>${escapeHtml(p.authorName)}</span>` : '';
    return `<li><article>`
      + `<h2><a href="/blog/${encodeURIComponent(p.slug)}">${escapeHtml(p.title)}</a></h2>`
      + `<p><time datetime="${escapeHtml(p.publishedAt)}">${escapeHtml(p.publishedAt)}</time>${byline ? ` · ${byline}` : ''}</p>`
      + (p.excerpt ? `<p>${escapeHtml(p.excerpt)}</p>` : '')
      + `</article></li>`;
  }).join('\n');
  const body = `<main>
<header><h1>${escapeHtml(heading)}</h1></header>
<ul>
${items}
</ul>
</main>`;
  const languages = await publicLanguages(orgId, acceptLanguage);
  const locale = languages?.locale ?? null;
  // ADR 1370 D5 — the index in another language has its own address, as its posts do.
  const blogIn = (l: string): string => `${siteOrigin}${l === languages?.all[0] ? '' : languagePrefix(l)}/blog`;
  const canonical = siteOrigin ? (locale ? blogIn(locale) : `${siteOrigin}/blog`) : `${vendorPublicBase(baseUrl)}/public/${encodeURIComponent(orgId)}/blog`;
  const head: HeadInput = {
    seo: {
      title: heading,
      description: heading,
      canonicalUrl: canonical,
      ogTitle: heading,
      ogDescription: heading,
      noindex: false,
    },
    // PUB2-B2 — this was hardcoded `'en'` directly beneath a docstring promising
    // "Honest head: no fabricated fields". `locale` reaches `<html lang>`, which
    // is what a screen reader uses to choose pronunciation and what search
    // engines use for language targeting, so on a pt-BR or fr-FR site it was a
    // false declaration over the site's own posts. It negotiates like every
    // other prerendered document now; when the negotiation cannot be made, the
    // attribute is omitted rather than guessed (`buildHtmlDocument` emits a bare
    // `<html>`), because no claim is better than a wrong one.
    ...(locale !== null ? { locale } : {}),
    ...(resolvedSiteName ? { siteName: resolvedSiteName } : {}),
    ...(siteOrigin && languages && languages.all.length > 1
      ? { alternates: Object.fromEntries([...languages.all.map((l) => [l, blogIn(l)] as const), ['x-default', blogIn(languages.all[0]!)] as const]) } : {}),
  };
  const drawnBody = siteOrigin
    ? withSiteFrame(body, await siteFrameFor(orgId, '', resolvedSiteName ?? new URL(siteOrigin).hostname, locale ?? undefined), '/blog', locale ?? undefined)
    : body;
  const framedBody = siteOrigin && locale && locale !== languages?.all[0] ? withLanguageLinks(drawnBody, languagePrefix(locale), await sitePathsIn(orgId, locale)) : drawnBody;
  return buildHtmlDocument(head, framedBody);
}
