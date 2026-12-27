import { mergeEdits, type Merged } from '../../lib/mergeEdits.js';
import type { PageSeo } from './publishingClient.js';

const SEO_FIELDS = ['metaTitle', 'metaDescription', 'ogTitle', 'ogDescription', 'ogImageToken', 'canonicalUrl', 'noindex'] as const;

export const mergeSeo = (mine: PageSeo, base: PageSeo | null, current: PageSeo): Merged<PageSeo, (typeof SEO_FIELDS)[number]> =>
  mergeEdits(mine, base, current, SEO_FIELDS);
