/**
 * Campaign Studio BEH-01 (ADR 1288) — where a heat-map visit came from, as one of a
 * CLOSED set of sources.
 *
 * The browser sends the visit's campaign source and medium (`utm_source`,
 * `utm_medium`) and the referring site's HOST only, never its path or query. The
 * server turns them into one source and stores only that word: the heat row never
 * holds a campaign name, a referrer or anything else the visitor's link carried.
 *
 * Rules, first match wins:
 * 1. A known AI answer engine (ANL-15's maintained list) → `ai`.
 * 2. A campaign medium naming paid traffic → `paid`; email → `email`; social → `social`.
 * 3. Any other campaign tag → `campaign`.
 * 4. A referrer on the search-engine list → `search`; on the social list → `social`.
 * 5. Any other referrer → `referral`.
 * 6. Nothing → `direct`.
 * Hosts match exactly or as a parent domain, never as a substring, like ANL-15.
 */
import { answerEngineOf } from './answerEngines.js';

export const HEAT_SOURCES = ['direct', 'search', 'social', 'email', 'paid', 'campaign', 'referral', 'ai'] as const;
export type HeatSource = (typeof HEAT_SOURCES)[number];

const PAID_MEDIA = new Set(['cpc', 'ppc', 'paid', 'paidsearch', 'paid-search', 'paid_search', 'paidsocial', 'paid-social', 'paid_social', 'display', 'cpm', 'cpv', 'banner', 'ads', 'ad', 'retargeting']);
const EMAIL_MEDIA = new Set(['email', 'e-mail', 'newsletter', 'mail']);
const SOCIAL_MEDIA = new Set(['social', 'social-media', 'social_media', 'socialmedia', 'organic-social', 'organic_social', 'sm']);

/** Search engines by registrable host. `google` covers every country domain. */
const SEARCH_HOSTS = ['bing.com', 'duckduckgo.com', 'search.yahoo.com', 'yandex.ru', 'yandex.com', 'baidu.com', 'ecosia.org', 'search.brave.com', 'startpage.com', 'qwant.com', 'naver.com', 'seznam.cz'];
const SOCIAL_HOSTS = ['facebook.com', 'fb.com', 'instagram.com', 'l.instagram.com', 't.co', 'twitter.com', 'x.com', 'linkedin.com', 'lnkd.in', 'pinterest.com', 'reddit.com', 'youtube.com', 'youtu.be', 'tiktok.com', 'threads.net', 'bsky.app', 'mastodon.social', 'snapchat.com', 'whatsapp.com', 'telegram.org', 't.me'];

const under = (host: string, list: readonly string[]): boolean => list.some((h) => host === h || host.endsWith(`.${h}`));
/** google.com, google.co.uk, www.google.de… but not notgoogle.com. */
const isGoogle = (host: string): boolean => /(^|\.)google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host);

/** A referrer host as the browser sent it: lower case, no port, no trailing dot. Null
 *  when it is not a host name. */
export function cleanHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const h = raw.trim().toLowerCase().replace(/\.$/, '');
  return h.length > 0 && h.length <= 253 && /^[a-z0-9.-]+$/.test(h) && h.includes('.') ? h : null;
}

const tag = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase().slice(0, 100) : undefined);

export function heatSourceOf(visit: { utmSource?: unknown; utmMedium?: unknown; referrerHost?: unknown }): HeatSource {
  const utmSource = tag(visit.utmSource);
  const utmMedium = tag(visit.utmMedium);
  const host = cleanHost(visit.referrerHost);
  if (answerEngineOf({ referrer: host ?? undefined, utmSource })) return 'ai';
  if (utmMedium && PAID_MEDIA.has(utmMedium)) return 'paid';
  if (utmMedium && EMAIL_MEDIA.has(utmMedium)) return 'email';
  if (utmMedium && SOCIAL_MEDIA.has(utmMedium)) return 'social';
  if (utmSource || utmMedium) return 'campaign';
  if (host && (isGoogle(host) || under(host, SEARCH_HOSTS))) return 'search';
  if (host && under(host, SOCIAL_HOSTS)) return 'social';
  if (host) return 'referral';
  return 'direct';
}
