/**
 * ADR 1362 D1 — the header, menu and footer around a page on a customer's own
 * address. The signed-in app draws the same data for our own site
 * (`frontend/react/src/chrome/PublicShell.tsx`); a customer's visitors get this.
 *
 * Only pages somebody PLACED (`siteNav.group`, `primary` or `links`) are listed. A
 * published page nobody placed may be a private landing page, so it is never put in
 * a menu on its owner's behalf; a site that placed nothing gets no frame at all.
 *
 * Works without script: the menu is a `<details>`. Links are root-relative, so
 * `finishPagesHostHtml` (ADR 1349) adds the organisation's prefix where one applies.
 */
import { createLogger } from '../../observability/logger.js';
import type { Page, SiteNavGroup } from '../cms/cmsService.js';
import { customDomainPageUrl, listPublicNav, type PublicNavPage } from './publishingService.js';
import { escapeHtml } from './sectionHtml.js';

const log = createLogger('features.publishing.siteFrame');

export interface FrameLink { href: string; label: string; description?: string }
export interface SiteFrame {
  brand: string;
  /** Shown in the header at every width that fits them. */
  primary: FrameLink[];
  groups: Array<{ heading: string; links: FrameLink[] }>;
  footer: FrameLink[];
  cta?: FrameLink;
}

const GROUPS: readonly SiteNavGroup[] = ['product', 'audience', 'resources', 'trust', 'company', 'legal'];
const FOOTER_GROUPS: ReadonlySet<SiteNavGroup> = new Set(['company', 'legal']);
const DEFAULT_ORDER = 500;
/** With no page marked primary, a menu this short is shown whole in the header. */
const MAX_INLINE = 6;

type Words = Record<SiteNavGroup | 'menu' | 'skip' | 'main' | 'footer', string>;
/** The app's own words (`i18n/locales/<locale>/chrome.ts`), by primary language. */
const WORDS: Record<string, Words> = {
  en: { product: 'Product', audience: 'Who it’s for', resources: 'Resources', trust: 'Trust', company: 'Company', legal: 'Legal', menu: 'Menu', skip: 'Skip to content', main: 'Main', footer: 'Footer' },
  fr: { product: 'Produit', audience: 'Pour qui', resources: 'Ressources', trust: 'Confiance', company: 'Entreprise', legal: 'Juridique', menu: 'Menu', skip: 'Aller au contenu', main: 'Principal', footer: 'Pied de page' },
  es: { product: 'Producto', audience: 'Para quién es', resources: 'Recursos', trust: 'Confianza', company: 'Empresa', legal: 'Legal', menu: 'Menú', skip: 'Ir al contenido', main: 'Principal', footer: 'Pie de página' },
  pt: { product: 'Produto', audience: 'Para quem é', resources: 'Recursos', trust: 'Confiança', company: 'Empresa', legal: 'Jurídico', menu: 'Menu', skip: 'Ir para o conteúdo', main: 'Principal', footer: 'Rodapé' },
};
function wordsFor(locale: string | undefined): Words {
  return WORDS[(locale ?? 'en').toLowerCase().split('-')[0] ?? 'en'] ?? WORDS['en']!;
}

/** The page's path on its own address (`/`, `/pricing`, `/p/about`). */
const pathOf = (slug: string): string => customDomainPageUrl('', { slug });

interface Entry extends FrameLink { group: SiteNavGroup; order: number; primary: boolean; groupLabel?: string; cta?: string; ctaHref?: string }

/** Pure: the frame for `pages`, or null when nobody placed a page. */
export function siteFrameFrom(pages: readonly PublicNavPage[], brand: string, locale?: string): SiteFrame | null {
  const words = wordsFor(locale);
  const published = new Set(['/', ...pages.map((p) => pathOf(p.slug))]);
  // A customer address serves pages, the blog and podcasts. An app route such as
  // `/discover` answers 404 there, so an authored link to one is left out.
  const served = (href: string): boolean => {
    const path = href.split(/[?#]/)[0] ?? '';
    return published.has(path) || path === '/blog' || path.startsWith('/blog/') || path.startsWith('/pod/');
  };
  const entries: Entry[] = [];
  for (const p of pages) {
    const own = pathOf(p.slug);
    const at = (href: string): string => (href.startsWith('#') ? `${own}${href}` : href);
    const nav = p.nav;
    if (!nav) continue;
    if (nav.group || nav.primary) {
      entries.push({
        href: own, label: nav.label ?? p.title, group: nav.group ?? 'product', order: nav.order ?? DEFAULT_ORDER, primary: nav.primary === true,
        ...(nav.description ? { description: nav.description } : {}),
        ...(nav.groupLabel ? { groupLabel: nav.groupLabel } : {}),
        ...(nav.cta ? { cta: nav.cta, ctaHref: nav.ctaHref && served(at(nav.ctaHref)) ? at(nav.ctaHref) : own } : {}),
      });
    }
    for (const l of nav.links ?? []) {
      const href = at(l.href);
      if (!served(href) || entries.some((e) => e.href === href)) continue;
      entries.push({
        href, label: l.label, group: l.group, order: l.order ?? DEFAULT_ORDER, primary: false,
        ...(l.description ? { description: l.description } : {}),
        ...(l.groupLabel ? { groupLabel: l.groupLabel } : {}),
      });
    }
  }
  if (entries.length === 0) return null;
  entries.sort((a, b) => GROUPS.indexOf(a.group) - GROUPS.indexOf(b.group) || a.order - b.order || a.label.localeCompare(b.label, locale));

  const link = ({ href, label, description }: Entry): FrameLink => ({ href, label, ...(description ? { description } : {}) });
  const groups = GROUPS.flatMap((g) => {
    const inGroup = entries.filter((e) => e.group === g);
    return inGroup.length > 0 ? [{ heading: inGroup.find((e) => e.groupLabel)?.groupLabel ?? words[g], links: inGroup.map(link) }] : [];
  });
  const menu = entries.filter((e) => e.group !== 'legal');
  const flagged = entries.filter((e) => e.primary);
  const primary = flagged.length > 0 ? flagged : menu.length <= MAX_INLINE ? menu : [];
  const ctaEntry = entries.find((e) => e.cta);
  return {
    brand,
    primary: primary.map(link),
    groups,
    footer: entries.filter((e) => FOOTER_GROUPS.has(e.group)).map(link),
    ...(ctaEntry?.cta ? { cta: { href: ctaEntry.ctaHref ?? ctaEntry.href, label: ctaEntry.cta } } : {}),
  };
}

/** Pure: draw the frame around `body` (which holds the page's one `<main>`). */
export function withSiteFrame(body: string, frame: SiteFrame | null, currentPath: string, locale?: string): string {
  if (!frame) return body;
  const w = wordsFor(locale);
  const a = (l: FrameLink, attrs = ''): string =>
    `<a href="${escapeHtml(l.href)}"${l.href === currentPath ? ' aria-current="page"' : ''}${attrs}>${escapeHtml(l.label)}</a>`;
  const list = (links: readonly FrameLink[]): string => `<ul>${links.map((l) => `<li>${a(l)}${l.description ? ` <small>${escapeHtml(l.description)}</small>` : ''}</li>`).join('')}</ul>`;
  const short = (links: readonly FrameLink[]): string => list(links.map(({ href, label }) => ({ href, label })));
  const header = [
    `<a href="/" data-owp-brand${currentPath === '/' ? ' aria-current="page"' : ''}>${escapeHtml(frame.brand)}</a>`,
    ...(frame.primary.length > 0 ? [`<nav aria-label="${escapeHtml(w.main)}" data-owp-primary>${short(frame.primary)}</nav>`] : []),
    ...(frame.cta ? [a(frame.cta, ' data-owp-cta')] : []),
    `<details data-owp-menu><summary>${escapeHtml(w.menu)}</summary><nav aria-label="${escapeHtml(w.menu)}">`
      + frame.groups.map((g) => `<div><p>${escapeHtml(g.heading)}</p>${list(g.links)}</div>`).join('')
      + '</nav></details>',
  ];
  const footer = `<footer data-owp-frame="footer"><p>${escapeHtml(frame.brand)}</p>${frame.footer.length > 0 ? `<nav aria-label="${escapeHtml(w.footer)}">${short(frame.footer)}</nav>` : ''}</footer>`;
  // The link's target must take focus, or the next Tab returns to the menu.
  const main = body.replace('<main', () => '<main id="owp-main" tabindex="-1"');
  return `<a href="#owp-main" data-owp-skip>${escapeHtml(w.skip)}</a>\n<header data-owp-frame="header">\n${header.join('\n')}\n</header>\n${main}\n${footer}`;
}

/** The frame for one page of `orgId`, or null: nothing placed, the page opted out
 *  (`siteNav.frame: 'none'`), or the menu could not be read. A failed read never
 *  takes the page down with it; the page is served without a menu. */
export async function siteFrameFor(orgId: string, slug: string, brand: string | undefined, locale?: string, site?: Page[]): Promise<SiteFrame | null> {
  try {
    const { pages, unframed } = await listPublicNav(orgId, site);
    if (unframed.includes(slug)) return null;
    return siteFrameFrom(pages, brand?.trim() || '', locale);
  } catch (err) {
    log.warn('site_frame_unavailable', { orgId, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}
