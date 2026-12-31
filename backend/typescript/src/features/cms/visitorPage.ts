/** ADR 1377 item 20 — hand a page, as it is now (a draft too), to the visitor reader. */
import { createHash } from 'node:crypto';
import { canonicalize } from '../../host/canonicalJson.js';
import { readAsVisitor, type LinkEnd, type ReadingScreen, type VisitorReading } from '../../host/visitorReadingPort.js';
import { getPage, resolveSharedRefs, type Page } from './cmsService.js';
import { readSite, visitorEndsAt } from './redirectService.js';
import { pastedPath } from './siteAddress.js';

/** Which words a page has: its title and its sections, the shared ones filled in. A page saved
 *  with no change keeps its mark; one whose shared section was edited does not. */
const markOf = (title: string, sections: Page['sections']): string =>
  createHash('sha256').update(canonicalize([title, sections.map((s) => [s.type, s.data])]), 'utf8').digest('hex').slice(0, 32);

/** The mark of a page now, or null: it is gone. */
export async function pageMark(tenantId: string, orgId: string, pageId: string): Promise<string | null> {
  const page = await getPage(tenantId, orgId, pageId);
  return page ? markOf(page.title, (await resolveSharedRefs(page)).sections) : null;
}

export async function readPageAsVisitor(at: { tenantId: string; orgId: string; pageId: string; screen: ReadingScreen }): Promise<VisitorReading | null> {
  const { tenantId, orgId } = at;
  const page = await getPage(tenantId, orgId, at.pageId);
  if (!page) return null;
  const site = await readSite(tenantId, orgId);
  const linkEnd = (href: string): LinkEnd => {
    if (!href || href.startsWith('#')) return {};
    const whole = href.startsWith('//') ? `https:${href}` : href;
    const path = pastedPath(whole, site);
    if (path === null) try { return { leavesTo: new URL(whole).host }; } catch { return { notReadable: true }; }
    const end = path.startsWith('/') ? visitorEndsAt(site, path.split(/[?#]/)[0] || '/') : null;
    if (end === 'missing') return { missing: true };
    if (!end) return { notReadable: true };
    if ('leavesTo' in end) return end;
    return end.page.pageId === at.pageId ? {} : { pageId: end.page.pageId };
  };
  const drawnSections = (await resolveSharedRefs(page)).sections;
  return readAsVisitor({ ...at, title: page.title, version: page.version, live: page.status === 'published', mark: markOf(page.title, drawnSections), sections: page.sections, drawnSections, linkEnd });
}
