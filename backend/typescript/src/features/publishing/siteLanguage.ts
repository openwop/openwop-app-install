/**
 * ADR 1370 D5 — on a customer's own address each extra language has an address of its
 * own: `/pt/p/about` beside `/p/about`. The base language keeps the address it had.
 *
 * The address decides the language. The browser's setting picks one only for an address
 * without a language, and never redirects. Pages on the platform origin are unchanged.
 */
import type { Response } from 'express';
import { boundSiteOf } from '../../host/boundSite.js';
import { getPublishedBySlug, getContentLanguageSettings, withheldLocales } from '../cms/cmsService.js';
import { languagePrefix } from './publishingService.js';

/**
 * The language the request's address names: `undefined` when it names none, the site's
 * own locale when it does, and `null` when that is no address: not a language of this
 * site, its base language (which has no prefix), or one this page holds back.
 */
export async function languageAsked(res: Response, slug?: string): Promise<string | null | undefined> {
  const site = boundSiteOf(res);
  if (!site?.language) return undefined;
  const { supportedLocales, baseLocale } = await getContentLanguageSettings(site.tenantId, site.orgId);
  const locale = supportedLocales.find((l) => l !== baseLocale && languagePrefix(l) === `/${site.language}`);
  if (!locale) return null;
  if (slug === undefined) return locale;
  const hit = await getPublishedBySlug(site.tenantId, site.orgId, slug);
  return hit && withheldLocales(hit.page).includes(locale) ? null : locale;
}

/** Links to pages of this site that exist in the language keep the visitor in it.
 *  Escaped text never holds a raw `href="`, so only real attributes match. */
export function withLanguageLinks(html: string, prefix: string, paths: ReadonlySet<string>): string {
  return html.replace(/\bhref="(\/(?!\/)[^"?#]*)/g, (whole, path: string) => (paths.has(path) ? `href="${prefix}${path === '/' ? '' : path}` : whole));
}
