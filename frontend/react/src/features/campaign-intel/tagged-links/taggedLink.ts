/**
 * Building a tagged link (ADR 0956 D5, ANL-05): put the labels on a destination and
 * change nothing else. Rules about WHICH labels are allowed live on the server
 * (`POST …/utm-lint`); nothing here decides whether a label is good.
 *
 * Same stamping rule as the host's `buildTrackedUrl`: a label already on the address
 * wins. The rest of the query and the #fragment are kept byte for byte (they are not
 * re-encoded), because a destination may depend on its exact query string.
 */
import type { UtmParam } from '../campaignIntelClient.js';

/** The builder's fields. `id` is offered only when the organization requires it. */
export const LINK_FIELDS = ['source', 'medium', 'campaign', 'term', 'content', 'id'] as const;
export type LinkField = (typeof LINK_FIELDS)[number];
export type LinkTags = Record<LinkField, string>;
export const NO_TAGS: LinkTags = { source: '', medium: '', campaign: '', term: '', content: '', id: '' };

export const paramOf = (field: LinkField): UtmParam => `utm_${field}`;

/** Why a destination cannot carry labels yet; null when it can. */
export function destinationProblem(raw: string): 'empty' | 'scheme' | 'invalid' | null {
  const url = raw.trim();
  if (!url) return 'empty';
  if (!/^https?:\/\//i.test(url)) return 'scheme';
  if (/\s/.test(url)) return 'invalid';
  try { return new URL(url).hostname ? null : 'invalid'; } catch { return 'invalid'; }
}

export interface TaggedLink {
  url: string;
  /** Labels typed in the form that the destination already carries with another value. */
  kept: Array<{ field: LinkField; value: string }>;
}

/** Call only when `destinationProblem` is null. */
export function buildTaggedLink(raw: string, tags: LinkTags): TaggedLink {
  const url = raw.trim();
  const hashAt = url.indexOf('#');
  const head = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : url.slice(hashAt);
  const present = new URL(url).searchParams;
  const kept: TaggedLink['kept'] = [];
  const added = new URLSearchParams();
  for (const field of LINK_FIELDS) {
    const value = tags[field].trim();
    if (!value) continue;
    const existing = present.get(paramOf(field));
    if (existing === null) added.set(paramOf(field), value);
    else if (existing !== value) kept.push({ field, value: existing });
  }
  const query = added.toString();
  if (!query) return { url, kept };
  const joint = !head.includes('?') ? '?' : /[?&]$/.test(head) ? '' : '&';
  return { url: `${head}${joint}${query}${hash}`, kept };
}

/** The value a link carries for one label, for showing beside a problem. */
export function labelValue(link: string, param: UtmParam): string {
  try { return new URL(link, 'https://x.invalid').searchParams.get(param) ?? ''; } catch { return ''; }
}

/** A link with no address in front ("example.com/page"): the checker reads it as a
 *  page on the site it is placed on, which is rarely what was meant. */
export const lacksAddress = (link: string): boolean => !/^([a-z][a-z0-9+.-]*:|\/)/i.test(link.trim());

/** Comma- or line-separated values, trimmed, blanks and repeats dropped. */
export const parseValues = (text: string): string[] => [...new Set(text.split(/[\n,]/).map((v) => v.trim()).filter(Boolean))];
