/**
 * ADR 1365 D1/D3/D4 — making components, publishing versions of them, and seeing where they
 * are used. The rows are `componentStore.ts`.
 */
import { randomUUID } from 'node:crypto';
import { onOrgDeleted } from '../../host/accessControlService.js';
import { cleanString } from '../../host/boundedStrings.js';
import { assertMayDesign, type MayDesign } from '../../host/designPolicy.js';
import { OpenwopError } from '../../types.js';
import { auditCms, getPage, listPages, listSharedSections, listVersionsForOrg, liveDraftIdFor, openLiveDraft, updatePage, type Section } from './cmsService.js';
import { cleanDesign, lostFields, type ComponentDesign, type ComponentField } from './componentDesign.js';
import { components, componentVersions, deleteComponentsForOrg, getComponent, getComponentVersion, listComponents, versionIdOf, type ComponentRow } from './componentStore.js';
import { frozenItems } from './releaseStore.js';

const MAX_COMPONENTS = 100;
const nowIso = (): string => new Date().toISOString();
export interface Designer { userId: string; mayDesign: MayDesign }

async function load(tenantId: string, orgId: string, componentId: string): Promise<ComponentRow> {
  const c = await getComponent(tenantId, orgId, componentId);
  if (!c) throw new OpenwopError('not_found', 'Component not found.', 404, { componentId });
  return c;
}
const nameOf = (raw: unknown): string => {
  const name = cleanString(typeof raw === 'string' ? raw : '', 120);
  if (!name) throw new OpenwopError('validation_error', 'Give the component a name.', 400, { field: 'name' });
  return name;
};
const designOf = (raw: unknown): ComponentDesign => {
  const made = cleanDesign(raw);
  if ('problem' in made) throw new OpenwopError('validation_error', `The design cannot be saved: ${made.problem}.`, 400, { field: 'design', at: made.at, reason: 'design_invalid' });
  return made.design;
};
async function change(cur: ComponentRow, patch: Partial<Pick<ComponentRow, 'name' | 'design' | 'retired' | 'version'>>, actor: string): Promise<ComponentRow> {
  const next: ComponentRow = { ...cur, ...patch, revision: cur.revision + 1, updatedBy: actor, updatedAt: nowIso() };
  if (!next.retired) delete next.retired;
  if (!(await components.compareAndSwap(cur, next))) throw changed(cur.componentId);
  return next;
}
const changed = (componentId: string): OpenwopError =>
  new OpenwopError('conflict', 'Someone else changed this component. Open it again to see their version.', 409, { componentId, reason: 'component_changed' });

export async function createComponent(tenantId: string, orgId: string, input: { name: unknown; design: unknown }, by: Designer): Promise<ComponentRow> {
  await assertMayDesign(tenantId, orgId, by.mayDesign, 'component');
  const [name, design] = [nameOf(input.name), designOf(input.design)];
  if ((await listComponents(tenantId, orgId)).length >= MAX_COMPONENTS) {
    throw new OpenwopError('validation_error', `This organization has the maximum of ${MAX_COMPONENTS} components.`, 409, { max: MAX_COMPONENTS });
  }
  const at = nowIso();
  const c: ComponentRow = { componentId: `cmp-${randomUUID()}`, tenantId, orgId, name, version: 0, revision: 1, design, createdBy: by.userId, updatedBy: by.userId, createdAt: at, updatedAt: at };
  await components.put(c);
  auditCms('component-created', c, c.componentId, by.userId, { name });
  return c;
}

export async function updateComponent(tenantId: string, orgId: string, componentId: string, patch: { name?: unknown; design?: unknown; retired?: unknown }, expectedRevision: number, by: Designer): Promise<ComponentRow> {
  const cur = await load(tenantId, orgId, componentId);
  await assertMayDesign(tenantId, orgId, by.mayDesign, 'component');
  if (cur.revision !== expectedRevision) throw changed(componentId);
  const next = await change(cur, {
    ...(patch.name !== undefined ? { name: nameOf(patch.name) } : {}),
    ...(patch.design !== undefined ? { design: designOf(patch.design) } : {}),
    ...(typeof patch.retired === 'boolean' ? { retired: patch.retired as true } : {}),
  }, by.userId);
  auditCms('component-changed', next, componentId, by.userId, { fields: Object.keys(patch) });
  return next;
}

/** A new version. No page changes: each names the version it draws (`updateUses`). */
export async function publishComponent(tenantId: string, orgId: string, componentId: string, expectedRevision: number, by: Designer): Promise<ComponentRow> {
  const cur = await load(tenantId, orgId, componentId);
  await assertMayDesign(tenantId, orgId, by.mayDesign, 'component');
  if (cur.revision !== expectedRevision) throw changed(componentId);
  const last = cur.version > 0 ? await getComponentVersion(tenantId, orgId, componentId, cur.version) : null;
  if (last && JSON.stringify(last.design) === JSON.stringify(cur.design)) return cur;
  const version = cur.version + 1;
  const row = { versionId: versionIdOf(componentId, version), componentId, tenantId, orgId, version, design: cur.design, publishedBy: by.userId, publishedAt: nowIso() };
  // The version first: a component never names one that is not there. A row left by a
  // publish that stopped here is above the component's version, which no page may name
  // (`componentDesignOf`), so it is written over. The order
  // matters: read the row, then check that the component still stands where it did, then swap
  // against the row that was read. A publish that is late finds one of the two has moved.
  const left = await componentVersions.get(row.versionId);
  if ((await load(tenantId, orgId, componentId)).revision !== expectedRevision) throw changed(componentId);
  if (!(await componentVersions.compareAndSwap(left ?? null, row))) throw changed(componentId);
  const next = await change(cur, { version }, by.userId);
  auditCms('component-published', next, componentId, by.userId, { version });
  return next;
}

export interface ComponentUse {
  kind: 'page' | 'draft' | 'shared';
  id: string;
  title: string;
  /** The oldest version it draws. */
  version: number;
  live?: true;
  /** For a draft: the live page it belongs to. */
  pageId?: string;
}
const versionsIn = (sections: readonly Pick<Section, 'type' | 'data' | 'ref'>[], componentId: string): number[] =>
  sections.flatMap((s) => (!s.ref && s.type === 'component' && s.data.ref === componentId ? [Number(s.data.version)] : []));

export async function componentUses(tenantId: string, orgId: string, componentId: string): Promise<ComponentUse[]> {
  await load(tenantId, orgId, componentId);
  const [pages, shared] = await Promise.all([listPages(tenantId, orgId), listSharedSections(tenantId, orgId)]);
  return [
    ...pages.flatMap((p): ComponentUse[] => {
      const v = versionsIn(p.sections, componentId);
      if (v.length === 0) return [];
      return [{ kind: p.draftOf ? 'draft' : 'page', id: p.pageId, title: p.title, version: Math.min(...v), ...(p.status === 'published' ? { live: true as const } : {}), ...(p.draftOf ? { pageId: p.draftOf } : {}) }];
    }),
    ...shared.flatMap((s): ComponentUse[] => {
      const v = versionsIn([s], componentId);
      return v.length > 0 ? [{ kind: 'shared', id: s.sharedSectionId, title: s.name, version: v[0]! }] : [];
    }),
  ];
}

export interface UpdateOutcome { updated: { pageId: string; title: string; draftId?: string }[]; skipped: { pageId: string; title: string; reason: 'words_lost' | 'in_review' | 'failed'; message?: string }[] }
/**
 * Bring pages to the newest version. A live page gets it in its draft, which goes live the
 * way any change does. A page whose words the new design has no place for is left for a person.
 */
export async function updateUses(tenantId: string, orgId: string, componentId: string, pageIds: readonly string[], by: Designer): Promise<UpdateOutcome> {
  const c = await load(tenantId, orgId, componentId);
  const latest = c.version > 0 ? await getComponentVersion(tenantId, orgId, componentId, c.version) : null;
  if (!latest) throw new OpenwopError('conflict', 'Publish the component first.', 409, { componentId, reason: 'component_not_published' });
  const out: UpdateOutcome = { updated: [], skipped: [] };
  for (const pageId of new Set(pageIds)) {
    const page = await getPage(tenantId, orgId, pageId);
    if (!page) throw new OpenwopError('not_found', 'Page not found.', 404, { pageId });
    const skip = (reason: UpdateOutcome['skipped'][number]['reason'], message?: string): void => { out.skipped.push({ pageId, title: page.title, reason, ...(message ? { message } : {}) }); };
    if (page.status === 'in_review') { skip('in_review'); continue; }
    try {
      const target = page.status === 'published' ? ((await getPage(tenantId, orgId, liveDraftIdFor(pageId))) ?? page) : page;
      if (target.status === 'in_review') { skip('in_review'); continue; }
      const lost = await lostWords(target.sections, latest.design, tenantId, orgId, componentId, c.version);
      if (lost.length > 0) { skip('words_lost', lost.join(', ')); continue; }
      const edit = page.status === 'published' ? (await openLiveDraft(tenantId, orgId, pageId, by.userId)).draft : target;
      const sections = edit.sections.map((s) => (versionsIn([s], componentId).length > 0 ? { ...s, data: { ...s.data, version: c.version } } : s));
      await updatePage(tenantId, orgId, edit.pageId, { sections }, by.userId, { expectedVersion: edit.version, mayDesign: by.mayDesign });
      out.updated.push({ pageId, title: page.title, ...(edit.pageId !== pageId ? { draftId: edit.pageId } : {}) });
    } catch (err) {
      if (!(err instanceof OpenwopError)) throw err;
      skip('failed', err.message);
    }
  }
  return out;
}
/** The names of the fields that hold words on this page and have no place in the new design. */
async function lostWords(sections: readonly Section[], to: ComponentDesign, tenantId: string, orgId: string, componentId: string, latest: number): Promise<string[]> {
  const names = new Set<string>();
  for (const s of sections) {
    const [version] = versionsIn([s], componentId);
    if (version === undefined || version === latest) continue;
    const from = await getComponentVersion(tenantId, orgId, componentId, version);
    const gone = from ? lostFields(from.design, to) : [];
    const items = Array.isArray(s.data.items) ? (s.data.items as Record<string, { key: string }[] | undefined>[]) : [];
    const filled = (f: ComponentField): boolean => items.some((it) => (['texts', 'prose', 'links', 'images'] as const).some((l) => it[l]?.some((x) => x.key === f.key)));
    for (const f of gone.filter(filled)) names.add(f.label);
  }
  return [...names];
}

/** Only one that nothing draws, page history and releases included: they must still show
 *  what they showed. Anything else is retired. */
export async function deleteComponent(tenantId: string, orgId: string, componentId: string, by: Designer): Promise<void> {
  const cur = await load(tenantId, orgId, componentId);
  await assertMayDesign(tenantId, orgId, by.mayDesign, 'component');
  if (cur.version > 0) {
    const uses = await componentUses(tenantId, orgId, componentId);
    const inHistory = uses.length === 0 && ((await listVersionsForOrg(tenantId, orgId)).some((v) => versionsIn(v.snapshot.sections, componentId).length > 0)
      || (await frozenItems.listForTenantIndexed(tenantId)).some((f) => f.orgId === orgId && versionsIn(f.content.sections, componentId).length > 0));
    if (uses.length > 0 || inHistory) {
      throw new OpenwopError('conflict', inHistory ? 'Earlier versions of your pages use this component. Retire it instead.' : `This component is used in ${uses.length} place(s). Retire it, or remove it there first.`, 409, { componentId, reason: 'component_in_use', uses: uses.length });
    }
  }
  if (!(await components.compareAndDelete(cur))) throw changed(componentId);
  for (let v = cur.version; v > 0; v -= 1) await componentVersions.delete(versionIdOf(componentId, v));
  auditCms('component-deleted', cur, componentId, by.userId, { name: cur.name });
}

export function registerComponentOrgDeletedHook(): void {
  onOrgDeleted('cms.components', (d) => deleteComponentsForOrg(d.tenantId, d.orgId), { collections: ['cms:component', 'cms:componentversion'] });
}
