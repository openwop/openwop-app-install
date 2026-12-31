/** ADR 1377 item 7 — answers `host/pageAddressPort.ts`: the page at each address, in any language of the
 *  site. A draft kept beside a live page has the same address and is not what visitors see. */
import type { PageAddressResolver } from '../../host/pageAddressPort.js';
import { listPages } from './cmsService.js';
import { pageSlugOfPath, withoutLanguage } from './pagePath.js';

export const pagesAtAddressesOf: PageAddressResolver = async (tenantId, orgId, paths) => {
  const bySlug = new Map((await listPages(tenantId, orgId)).filter((p) => !p.draftOf).map((p) => [p.slug, p.pageId]));
  return new Map(paths.flatMap((path): Array<[string, string]> => {
    const slug = pageSlugOfPath(withoutLanguage(path.replace(/(?<=.)\/$/, '')));
    const pageId = slug === null ? undefined : bySlug.get(slug);
    return pageId ? [[path, pageId]] : [];
  }));
};
