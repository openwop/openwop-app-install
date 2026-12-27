/**
 * ADR 1366 P5 — the site's look as one item of a release: read, held, put live and undone
 * with its pages. `cms` runs the release and may not import `brand`, so what touches a brand
 * is here, beside the look's own store.
 */
import type { Request } from 'express';
import { OpenwopError } from '../types.js';
import { getOrg } from './accessControlService.js';
import { changesColours, lookGoesLive, lookReleaseOf, recolour, rowOf, swap, themeOf, type BrandEditCheck, type SiteBrandSetting, type SiteLook } from './siteBrand.js';

type Brand = Parameters<BrandEditCheck>[0];

export type LookProblem = 'style_no_changes' | 'style_moved' | 'style_brand_gone' | 'style_brand_changed' | 'style_brand_locked' | 'other_release';

/** The look inside a release. Empty until the release is frozen. */
export interface ReleaseLook {
  next?: SiteLook;
  /** The live look it was built on. */
  baseVersion?: number;
  /** The draft it came from. Absent on an undo. */
  draftAt?: string;
  /** The brand's lock and colours as they were read. A later change to either is one here. */
  brandWas?: string;
  /** What it replaced. Set at the launch, for the undo. */
  replaced?: SiteLook;
}
export type FrozenLook = ReleaseLook & Required<Pick<ReleaseLook, 'next' | 'baseVersion'>>;
export const isFrozenLook = (l: ReleaseLook | undefined): l is FrozenLook => l?.next !== undefined && l.baseVersion !== undefined;

/** What a release needs of the brand feature, which registers it (ADR 1176). */
export interface ReleaseBrands {
  get(tenantId: string, brandId: string): Promise<Brand | null>;
  create(tenantId: string, orgId: string, by: string, input: { name: string; identity: { theme: SiteLook['theme'] } }, brandId: string): Promise<unknown>;
  mayEdit(req: Request, brand: Brand): Promise<void>;
}
let registered: ReleaseBrands | null = null;
export function registerReleaseBrands(b: ReleaseBrands): void { registered = b; }
function brands(): ReleaseBrands {
  if (!registered) throw new OpenwopError('capability_not_provided', 'Brands are not available on this host.', 503, {});
  return registered;
}
/** The brand's own lock rules, for the person making this request. */
export const brandEditCheckOf = (req: Request): BrandEditCheck => async (brand) => {
  await brands().mayEdit(req, brand);
};
const locked = (): OpenwopError => new OpenwopError('forbidden_scope', 'This brand is locked.', 403, {});
/** Nobody is asking (a workflow): an unlocked brand only. */
export const NO_PERSON: BrandEditCheck = async (brand) => { if (brand.governance.lockLevel !== 'none') throw locked(); };
/** Only to show what stands in the way. Whoever sends or launches is asked for real. */
export const LOOKING: BrandEditCheck = async () => undefined;

async function heldElsewhere(row: SiteBrandSetting, releaseId: string): Promise<boolean> {
  const r = await lookReleaseOf(row);
  return r !== null && r.releaseId !== releaseId;
}
async function brandOf(tenantId: string, orgId: string, look: SiteLook): Promise<Brand | null | undefined> {
  if (!look.brandId) return null;
  const brand = await brands().get(tenantId, look.brandId);
  return brand?.orgId === orgId ? brand : undefined;
}
const stateOf = (brand: Brand): string => JSON.stringify([brand.governance.lockLevel, themeOf(brand.identity)]);
async function mayGoLive(look: SiteLook, brand: Brand | null, check: BrandEditCheck): Promise<LookProblem | null> {
  if (!brand || !changesColours(brand, look)) return null;
  try { await check(brand); return null; } catch (err) {
    if (err instanceof OpenwopError && err.code === 'forbidden_scope') return 'style_brand_locked';
    throw err;
  }
}

/** The draft as it would go live now, or why it cannot. */
export async function freezeLook(tenantId: string, orgId: string, releaseId: string, check: BrandEditCheck): Promise<FrozenLook | LookProblem> {
  const row = await rowOf(tenantId, orgId);
  if (row && (await heldElsewhere(row, releaseId))) return 'other_release';
  if (!row?.draft) return 'style_no_changes';
  if (row.draft.baseVersion !== (row.version ?? 0)) return 'style_moved';
  const { brandId, theme, style } = row.draft;
  const next: SiteLook = { brandId, ...(theme ? { theme } : {}), style };
  const brand = await brandOf(tenantId, orgId, next);
  if (brand === undefined) return 'style_brand_gone';
  return (await mayGoLive(next, brand, check)) ?? { next, baseVersion: row.version ?? 0, draftAt: row.draft.updatedAt, ...(brand ? { brandWas: stateOf(brand) } : {}) };
}

/** Can what was frozen still go live as it is? Nothing is written. */
export async function checkLook(tenantId: string, orgId: string, releaseId: string, look: FrozenLook): Promise<LookProblem | null> {
  const row = await rowOf(tenantId, orgId);
  if (!row || (row.version ?? 0) !== look.baseVersion) return 'style_moved';
  if (await heldElsewhere(row, releaseId)) return 'other_release';
  const brand = await brandOf(tenantId, orgId, look.next);
  if (brand === undefined) return 'style_brand_gone';
  return brand && stateOf(brand) !== look.brandWas ? 'style_brand_changed' : null;
}
/** The draft was edited after it was frozen, so a reviewer would not see the newest. */
export async function lookDraftEdited(tenantId: string, orgId: string, look: FrozenLook): Promise<boolean> {
  return look.draftAt !== undefined && (await rowOf(tenantId, orgId))?.draft?.updatedAt !== look.draftAt;
}

export async function liveLookOf(tenantId: string, orgId: string): Promise<SiteLook & { version: number }> {
  const row = await rowOf(tenantId, orgId);
  const brand = row?.brandId ? await brands().get(tenantId, row.brandId) : null;
  return { brandId: row?.brandId ?? null, ...(brand?.orgId === orgId ? { theme: themeOf(brand.identity) } : {}), style: row?.style ?? {}, version: row?.version ?? 0 };
}
/** What puts the replaced look back. Null when the brand it used is gone. */
export async function undoLook(tenantId: string, orgId: string, replaced: SiteLook, check: BrandEditCheck): Promise<FrozenLook | LookProblem> {
  const brand = await brandOf(tenantId, orgId, replaced);
  if (brand === undefined) return 'style_brand_gone';
  return (await mayGoLive(replaced, brand, check)) ?? { next: replaced, baseVersion: (await liveLookOf(tenantId, orgId)).version, ...(brand ? { brandWas: stateOf(brand) } : {}) };
}

/** `change` returns the next row, or null to leave it. */
async function changeRow(tenantId: string, orgId: string, change: (row: SiteBrandSetting) => SiteBrandSetting | null): Promise<void> {
  for (let i = 0; ; i += 1) {
    const row = await rowOf(tenantId, orgId);
    const next = row ? change(row) : null;
    if (!row || !next) return;
    try { await swap(row, next); return; } catch (err) { if (i >= 7) throw err; }
  }
}
export const holdLook = (tenantId: string, orgId: string, releaseId: string): Promise<void> => changeRow(tenantId, orgId, (row) => (row.release?.releaseId === releaseId ? null : { ...row, release: { releaseId } }));
export const letGoOfLook = (tenantId: string, orgId: string, releaseId: string): Promise<void> => changeRow(tenantId, orgId, (row) => {
  if (row.release?.releaseId !== releaseId) return null;
  const { release: _held, ...rest } = row;
  return rest;
});
/** Before the switch: the look visitors get once the site's row names this release. */
export const lockLook = (tenantId: string, orgId: string, releaseId: string, look: FrozenLook): Promise<void> => changeRow(tenantId, orgId, (row) => {
  if ((row.version ?? 0) !== look.baseVersion) throw new OpenwopError('conflict', 'The site\'s look changed. Nothing went live.', 409, { reason: 'style_moved', releaseId });
  return { ...row, release: { releaseId, going: look.next } };
});
export const unlockLook = (tenantId: string, orgId: string, releaseId: string): Promise<void> => changeRow(tenantId, orgId, (row) => (row.release?.releaseId === releaseId && row.release.going ? { ...row, release: { releaseId } } : null));

/** After the switch: store it for good. Safe to repeat at any point. */
export async function settleLook(tenantId: string, orgId: string, releaseId: string, look: FrozenLook, by: string): Promise<void> {
  const waiting = async (): Promise<boolean> => { const r = (await rowOf(tenantId, orgId))?.release; return r?.releaseId === releaseId && r.going !== undefined; };
  if (!(await waiting())) return;
  let { brandId } = look.next;
  if (brandId) {
    for (let i = 0; ; i += 1) {
      const brand = await brands().get(tenantId, brandId);
      if (!brand || brand.orgId !== orgId || !changesColours(brand, look.next)) break;
      try { await recolour(brand, look.next.theme ?? {}, by); break; } catch (err) { if (i >= 7) throw err; } // edited meanwhile: its newest row, our colours
    }
  } else if (look.next.theme && Object.keys(look.next.theme).length > 0) {
    brandId = `site-look-${releaseId}`;
    if (!(await brands().get(tenantId, brandId))) await brands().create(tenantId, orgId, by, { name: (await getOrg(orgId))?.name ?? orgId, identity: { theme: look.next.theme } }, brandId);
  }
  await changeRow(tenantId, orgId, (row) => {
    if (row.release?.releaseId !== releaseId || !row.release.going) return null;
    const live = lookGoesLive(row, { ...look.next, brandId }, look.replaced ?? { brandId: row.brandId, style: row.style ?? {} }, by);
    // A draft someone wrote more in since stays, now measured against the look that is live.
    return row.draft && row.draft.updatedAt !== look.draftAt ? { ...live, draft: { ...row.draft, baseVersion: live.version ?? 0 } } : live;
  });
}
