/**
 * FRM-10 (ADR-1324 D1/D2) — which forms may open over ONE public page.
 *
 * Anonymous. The tenant comes from the org row, never from the request, and only
 * that org's own PUBLISHED forms are read. An unknown org, `forms` switched off, an
 * org serving default pages (RTE-07) and a page with no display all answer the same
 * empty list, so the reply says nothing about which of those it was.
 *
 * The browser gets no page list: which OTHER pages a form opens on is not a
 * visitor's business.
 */
import { getOrg } from '../../host/accessControlService.js';
import { servingDefaults } from '../../host/experiments/serveDefaults.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { readDisplayPages, type FormDisplay } from './formDisplays.js';
import { listForms } from './formsService.js';

export interface PublicFormDisplay extends Omit<FormDisplay, 'pages' | 'enabled'> {
  formId: string;
  formTitle: string;
}

export async function publicDisplaysFor(orgId: string, pageSlug: string): Promise<PublicFormDisplay[]> {
  const org = await getOrg(orgId);
  if (!org) return [];
  const { tenantId } = org;
  if (!(await resolveOne('forms', { tenantId }))?.enabled) return [];
  const candidates = (await listForms(tenantId, orgId))
    .filter((f) => f.status === 'published')
    .flatMap((f) => (f.displays ?? []).filter((d) => d.enabled).map((display) => ({ form: f, display })));
  // The other reads happen only when some form could open here.
  if (candidates.length === 0 || await servingDefaults(tenantId, orgId)) return [];
  const named = [...new Set(candidates.flatMap(({ display: d }) => ('pageIds' in d.pages ? d.pages.pageIds : [])))];
  const here = new Set((await readDisplayPages(tenantId, orgId, named)).filter((p) => p.published && p.slug === pageSlug).map((p) => p.pageId));
  return candidates
    .filter(({ display: d }) => !('pageIds' in d.pages) || d.pages.pageIds.some((id) => here.has(id)))
    .map(({ form, display: { pages: _pages, enabled: _enabled, ...rest } }) => ({ ...rest, formId: form.formId, formTitle: form.title }));
}
