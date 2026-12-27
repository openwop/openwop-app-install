/**
 * A workspace's own logo (ADR 1193). A workspace (a tenant) names ONE of its
 * brands as its identity; the pointer is all that is stored. Nothing is copied:
 * every read resolves the brand's CURRENT `identity`, so editing the brand's logo
 * updates the workspace at once.
 *
 * D2 — the read is a NARROW projection: the name and the four logo slots, never
 * colors, typography, voice or governance. A pointer whose brand is gone reads
 * `null` (fail-closed to the app brand), and the brand read is tenant-keyed, so a
 * foreign tenant's brand can never resolve.
 *
 * D3 — the write takes a brand that exists in this tenant (404 otherwise) or
 * `null` (clear). Each change is written to the brand audit trail with the actor.
 * `setBy` is a person id, so the store is declared PII and the brand eraser
 * (`erasure.ts`) tombstones it.
 *
 * @see docs/adr/1193-workspace-identity-logo.md
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { getBrand, recordWorkspaceIdentityAudit } from './brandService.js';
import type { Brand } from './types.js';

/** The per-tenant pointer (D1). Keyed by `tenantId`: one per workspace. */
export interface WorkspaceIdentityPointer {
  tenantId: string;
  brandId: string;
  /** The person who set it (a user/principal id) — erased by `eraseWorkspaceIdentitySubject`. */
  setBy: string;
  setAt: string;
}

/** The narrow projection a member may read (D2). */
export interface WorkspaceIdentity {
  productName?: string;
  logo?: { markSrc?: string; lockupSrc?: string; markSrcDark?: string; lockupSrcDark?: string };
}

const pointers = new DurableCollection<WorkspaceIdentityPointer>('brand:workspace-identity', (p) => p.tenantId);
declareCollection('brand:workspace-identity', { // ADR 1169 P2 (release-manager merge: main's undeclared ceiling is 0)
  owner: 'brand', description: 'The brand a workspace shows as its identity (name and logo), with the member who set it and when', tenantKey: 'field', pii: ['setBy'], erasure: 'eraser', eraser: 'eraseBrandSubject', retention: { kind: 'permanent', reason: 'one row per workspace, kept until changed or its brand is deleted' }, references: [{ field: 'brandId', target: 'brand:brand', onDelete: 'cascade' }],
});
// `setBy` names a person under a field no erasure-census regex binds, so the row's
// PII is declared here (ADR 0464 §9 D2 — the census reads this declaration). Not
// masked globally by field name: `setBy` is a generic word.
declarePiiFields('brand:workspace-identity', ['setBy'], { maskGloballyByFieldName: false });

const LOGO_KEYS = ['markSrc', 'lockupSrc', 'markSrcDark', 'lockupSrcDark'] as const;

/** Project a brand to what crosses D2: the name and the logo slots, nothing else. */
export function projectWorkspaceIdentity(brand: Brand): WorkspaceIdentity {
  const out: WorkspaceIdentity = {};
  const name = brand.identity?.productName?.trim() || brand.name.trim();
  if (name) out.productName = name;
  const raw = brand.identity?.logo;
  if (raw) {
    const logo: NonNullable<WorkspaceIdentity['logo']> = {};
    for (const k of LOGO_KEYS) {
      const v = raw[k];
      if (typeof v === 'string' && v.length > 0) logo[k] = v;
    }
    if (Object.keys(logo).length > 0) out.logo = logo;
  }
  return out;
}

/** The stored pointer, or null. Tenant-keyed. */
export async function getWorkspaceIdentityPointer(tenantId: string): Promise<WorkspaceIdentityPointer | null> {
  if (!tenantId) return null;
  const p = await pointers.get(tenantId);
  return p && p.tenantId === tenantId ? p : null;
}

/**
 * The workspace's identity, resolved live: `{ identity, brandId }`, both null when
 * no pointer is set or its brand no longer exists in this tenant.
 */
export async function resolveWorkspaceIdentity(tenantId: string): Promise<{ identity: WorkspaceIdentity | null; brandId: string | null }> {
  const pointer = await getWorkspaceIdentityPointer(tenantId);
  if (!pointer) return { identity: null, brandId: null };
  const brand = await getBrand(tenantId, pointer.brandId);
  if (!brand || brand.tenantId !== tenantId) return { identity: null, brandId: null };
  return { identity: projectWorkspaceIdentity(brand), brandId: brand.id };
}

/** D5 — the server-side seam (the feature surface and exports read this). */
export async function getWorkspaceIdentity(tenantId: string): Promise<WorkspaceIdentity | null> {
  return (await resolveWorkspaceIdentity(tenantId)).identity;
}

/**
 * D3 — point the workspace at `brandId` (a brand in THIS tenant) or clear it with
 * `null`. Authority is the caller's (the route requires `host:members:manage`).
 * Writes an audit row on the newly chosen brand and on the brand it replaced.
 */
export async function setWorkspaceIdentity(tenantId: string, brandId: string | null, actor: string): Promise<{ identity: WorkspaceIdentity | null; brandId: string | null }> {
  if (!tenantId) throw new OpenwopError('validation_error', 'A tenant is required.', 400, { field: 'tenantId' });
  const previous = await getWorkspaceIdentityPointer(tenantId);
  if (brandId === null) {
    if (previous) {
      await pointers.delete(tenantId);
      await auditBestEffort(tenantId, previous.brandId, actor, true, false);
    }
    return { identity: null, brandId: null };
  }
  const brand = await getBrand(tenantId, brandId);
  if (!brand || brand.tenantId !== tenantId) {
    throw new OpenwopError('not_found', 'Brand not found.', 404, { brandId });
  }
  await pointers.put({ tenantId, brandId: brand.id, setBy: actor, setAt: new Date().toISOString() });
  if (previous?.brandId !== brand.id) {
    if (previous) await auditBestEffort(tenantId, previous.brandId, actor, true, false);
    await recordWorkspaceIdentityAudit(tenantId, brand.id, actor, false, true);
  }
  return { identity: projectWorkspaceIdentity(brand), brandId: brand.id };
}

/** The replaced brand may be gone (deleted); its audit row is then pointless. The
 *  NEW brand's row is not best-effort (a failure there surfaces to the caller). */
async function auditBestEffort(tenantId: string, brandId: string, actor: string, from: boolean, to: boolean): Promise<void> {
  if (!(await getBrand(tenantId, brandId))) return;
  await recordWorkspaceIdentityAudit(tenantId, brandId, actor, from, to);
}

/** Drop the pointer when it names `brandId` (called when that brand is deleted). */
export async function clearWorkspaceIdentityFor(tenantId: string, brandId: string): Promise<void> {
  const p = await getWorkspaceIdentityPointer(tenantId);
  if (p && p.brandId === brandId) await pointers.delete(tenantId);
}

/** ADR 0464 — tombstone `setBy` when it is the erased subject. The pointer itself
 *  is workspace configuration and stays. Returns the rows touched (0 or 1). */
export async function eraseWorkspaceIdentitySubject(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  const p = await getWorkspaceIdentityPointer(tenantId);
  if (!p || !forms.has(p.setBy)) return 0;
  await pointers.put({ ...p, setBy: tombstone });
  return 1;
}
