/**
 * ADR 1365 D1 — the rows of the components an organisation arranges on screen.
 *
 * `cms:component` is what people edit. Publishing copies the design into
 * `cms:componentversion`, which is never written again, and a page names the version it
 * draws. So a page changes only when someone changes the page: its review, its release and
 * its history cover its components too.
 *
 * `cmsService.ts` imports this file, so it takes types from there and nothing else.
 */
import { declarePiiFields } from '../../host/dataClassification.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import type { ComponentDesign } from './componentDesign.js';
import type { Section } from './cmsService.js';

export interface ComponentRow {
  componentId: string;
  tenantId: string;
  orgId: string;
  name: string;
  /** Out of the picker. Pages that use it keep drawing it. */
  retired?: true;
  /** The newest published version; 0 = never published. */
  version: number;
  /** Counts every save, for compare-and-swap. */
  revision: number;
  design: ComponentDesign;
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface ComponentVersionRow {
  versionId: string;
  componentId: string;
  tenantId: string;
  orgId: string;
  version: number;
  design: ComponentDesign;
  publishedBy: string;
  publishedAt: string;
}

const id = { type: 'string', minLength: 1 };
export const components = new DurableCollection<ComponentRow>('cms:component', (c) => c.componentId, undefined, (c) => c.tenantId);
declareCollection('cms:component', {
  owner: 'cms', description: 'A page component an organisation arranged on screen: its parts, fields and looks, and the people who made and last changed it', tenantKey: 'field',
  pii: ['createdBy', 'updatedBy'], erasure: 'eraser', eraser: 'eraseCmsSubject',
  retention: { kind: 'permanent', reason: 'pages draw it; removed by a person or with its organisation' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['componentId', 'tenantId', 'orgId', 'name', 'version', 'revision', 'design', 'createdBy', 'updatedBy', 'createdAt', 'updatedAt'],
    properties: {
      componentId: id, tenantId: id, orgId: id, name: id, retired: { const: true }, version: { type: 'integer', minimum: 0 }, revision: { type: 'integer', minimum: 1 },
      design: { type: 'object' }, createdBy: id, updatedBy: id, createdAt: id, updatedAt: id,
    },
  },
});
export const componentVersions = new DurableCollection<ComponentVersionRow>('cms:componentversion', (v) => v.versionId, undefined, (v) => v.tenantId);
declareCollection('cms:componentversion', {
  owner: 'cms', description: 'One published version of a page component, never changed after it is written, and the person who published it', tenantKey: 'field',
  pii: ['publishedBy'], erasure: 'eraser', eraser: 'eraseCmsSubject',
  retention: { kind: 'permanent', reason: 'pages and page history draw it; removed with its organisation' },
  references: [{ field: 'orgId', target: 'access-orgs', onDelete: 'cascade' }],
  schema: {
    type: 'object', additionalProperties: false,
    required: ['versionId', 'componentId', 'tenantId', 'orgId', 'version', 'design', 'publishedBy', 'publishedAt'],
    properties: { versionId: id, componentId: id, tenantId: id, orgId: id, version: { type: 'integer', minimum: 1 }, design: { type: 'object' }, publishedBy: id, publishedAt: id },
  },
});
// `publishedBy` is the member who published the version; eraseCmsSubject re-attributes it.
declarePiiFields('cms:componentversion', ['publishedBy'], { maskGloballyByFieldName: false });

export const versionIdOf = (componentId: string, version: number): string => `${componentId}@${version}`;

export async function getComponent(tenantId: string, orgId: string, componentId: string): Promise<ComponentRow | null> {
  const c = await components.get(componentId);
  return c && c.tenantId === tenantId && c.orgId === orgId ? c : null;
}
export async function listComponents(tenantId: string, orgId: string): Promise<ComponentRow[]> {
  return (await components.listForTenantIndexed(tenantId)).filter((c) => c.orgId === orgId).sort((a, b) => a.name.localeCompare(b.name));
}
export async function getComponentVersion(tenantId: string, orgId: string, componentId: string, version: number): Promise<ComponentVersionRow | null> {
  const v = await componentVersions.get(versionIdOf(componentId, version));
  return v && v.tenantId === tenantId && v.orgId === orgId ? v : null;
}
export async function listComponentVersions(tenantId: string, orgId: string): Promise<ComponentVersionRow[]> {
  return (await componentVersions.listForTenantIndexed(tenantId)).filter((v) => v.orgId === orgId);
}

const useOf = (data: Record<string, unknown>): string | null =>
  (typeof data.ref === 'string' && Number.isInteger(data.version) ? versionIdOf(data.ref, data.version as number) : null);

/** The design a component section names, or null when it is not this organisation's. */
export async function componentDesignOf(tenantId: string, orgId: string, data: Record<string, unknown>): Promise<ComponentDesign | null> {
  if (!useOf(data)) return null;
  const [ref, version] = [String(data.ref), Number(data.version)];
  // A row above the component's own version is what a stopped publish left: it is not
  // published, and the next publish writes over it. No page may name or draw it.
  const c = await getComponent(tenantId, orgId, ref);
  if (!c || c.version < version) return null;
  return (await getComponentVersion(tenantId, orgId, ref, version))?.design ?? null;
}

/** A save may not name a component version that is not there: the section would be blank and
 *  the save would have said it worked. What the page already held is not asked again. */
export async function assertComponentsExist(tenantId: string, orgId: string, before: readonly Section[], after: readonly Section[]): Promise<void> {
  const uses = (list: readonly Section[]): Section[] => list.filter((s) => !s.ref && s.type === 'component');
  const held = new Set(uses(before).map((s) => useOf(s.data)));
  for (const s of uses(after)) {
    if (held.has(useOf(s.data)) || (await componentDesignOf(tenantId, orgId, s.data))) continue;
    throw new OpenwopError('validation_error', 'This organization has no published component with that id and version.', 400, { field: 'ref', reason: 'component_not_found' });
  }
}

type Hit = (v: unknown) => boolean;
export async function eraseComponentSubject(tenantId: string, hit: Hit, sentinel: string): Promise<number> {
  let touched = 0;
  for (const listed of await components.listForTenantIndexed(tenantId)) {
    for (let cur: ComponentRow | null = listed, tries = 0; cur && (hit(cur.createdBy) || hit(cur.updatedBy)); cur = await components.get(listed.componentId), tries += 1) {
      const next: ComponentRow = { ...cur, createdBy: hit(cur.createdBy) ? sentinel : cur.createdBy, updatedBy: hit(cur.updatedBy) ? sentinel : cur.updatedBy };
      if (await components.compareAndSwap(cur, next)) { touched += 1; break; }
      if (tries > 3) throw new OpenwopError('conflict', 'A component kept changing during erasure.', 409, {});
    }
  }
  for (const v of await componentVersions.listForTenantIndexed(tenantId)) {
    if (hit(v.publishedBy)) { await componentVersions.put({ ...v, publishedBy: sentinel }); touched += 1; }
  }
  return touched;
}
export async function componentsOfSubject(tenantId: string, hit: Hit, mask: (v: string | undefined) => string | undefined): Promise<object[]> {
  const published = (await componentVersions.listForTenantIndexed(tenantId)).filter((v) => hit(v.publishedBy));
  return (await components.listForTenantIndexed(tenantId)).flatMap((c) => {
    const versions = published.filter((v) => v.componentId === c.componentId).map((v) => ({ version: v.version, publishedBy: v.publishedBy, publishedAt: v.publishedAt }));
    return hit(c.createdBy) || hit(c.updatedBy) || versions.length > 0
      ? [{ componentId: c.componentId, orgId: c.orgId, name: c.name, createdAt: c.createdAt, updatedAt: c.updatedAt, createdBy: mask(c.createdBy), updatedBy: mask(c.updatedBy), ...(versions.length > 0 ? { versions } : {}) }]
      : [];
  });
}

export async function deleteComponentsForOrg(tenantId: string, orgId: string): Promise<number> {
  let n = 0;
  for (const v of await componentVersions.listForTenantIndexed(tenantId)) if (v.orgId === orgId && (await componentVersions.delete(v.versionId))) n += 1;
  for (const c of await components.listForTenantIndexed(tenantId)) if (c.orgId === orgId && (await components.delete(c.componentId))) n += 1;
  return n;
}
