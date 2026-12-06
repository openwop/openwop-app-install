/**
 * Workspace-identity client (ADR 1193). The workspace's own logo: a pointer from
 * the workspace (tenant) to one of its brands, read by every member and set by a
 * workspace admin. Uses the shared `requestJson` helper (structured `ApiError`).
 *
 * Owns the narrow brand-list read the Appearance picker needs (id, name, logo
 * slots), rather than importing the Brand feature package's client into the shell.
 */
import { requestJson } from '../client/requestJson.js';

const BASE = '/host/openwop-app/brand';

/** The logo slots a workspace identity carries (light + dark, mark + lockup). */
export interface WorkspaceLogoSlots {
  markSrc?: string;
  lockupSrc?: string;
  markSrcDark?: string;
  lockupSrcDark?: string;
}

/** The narrow projection the server returns: the name and the logo, nothing else. */
export interface WorkspaceIdentity {
  productName?: string;
  logo?: WorkspaceLogoSlots;
}

export interface WorkspaceIdentityRead {
  identity: WorkspaceIdentity | null;
  brandId: string | null;
}

/** A workspace brand as the picker shows it. */
export interface WorkspaceBrandOption {
  id: string;
  name: string;
  logo?: WorkspaceLogoSlots;
}

export async function getWorkspaceIdentity(): Promise<WorkspaceIdentityRead> {
  return requestJson<WorkspaceIdentityRead>(`${BASE}/workspace-identity`);
}

/** Point the workspace at `brandId`, or clear it with `null` (workspace admins only). */
export async function putWorkspaceIdentity(brandId: string | null): Promise<WorkspaceIdentityRead> {
  return requestJson<WorkspaceIdentityRead>(`${BASE}/workspace-identity`, { method: 'PUT', json: { brandId } });
}

interface BrandRow { id: string; name: string; identity?: { logo?: WorkspaceLogoSlots } }

/** The workspace's brands the caller can read, narrowed to what the picker shows. */
export async function listWorkspaceBrands(): Promise<WorkspaceBrandOption[]> {
  const r = await requestJson<{ brands: BrandRow[] }>(`${BASE}/brands`);
  return r.brands.map((b) => {
    const l = b.identity?.logo;
    const logo: WorkspaceLogoSlots = {};
    if (l?.markSrc) logo.markSrc = l.markSrc;
    if (l?.lockupSrc) logo.lockupSrc = l.lockupSrc;
    if (l?.markSrcDark) logo.markSrcDark = l.markSrcDark;
    if (l?.lockupSrcDark) logo.lockupSrcDark = l.lockupSrcDark;
    return { id: b.id, name: b.name, ...(Object.keys(logo).length ? { logo } : {}) };
  });
}

/** True when a logo has at least one image to show. */
export function hasLogo(logo: WorkspaceLogoSlots | undefined): boolean {
  return !!(logo && (logo.markSrc || logo.lockupSrc));
}
