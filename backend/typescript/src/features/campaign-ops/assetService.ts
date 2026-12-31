/**
 * ADR 0922 D1 — the campaign asset registry. Every asset belongs to exactly one
 * client; the same destination target cannot be registered under two clients
 * (a per-target claim row, written by CAS before the asset).
 *
 * @see docs/adr/0922-campaign-ops-asset-registry-and-destinations.md
 */
import { randomUUID } from 'node:crypto';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { cleanString } from '../../host/boundedStrings.js';
import { OpenwopError } from '../../types.js';
import { assertCampaignRef } from '../../host/campaignRefs.js';
import { adapterFor } from './adapters/registry.js';
import { pageFields } from './adapters/cmsPage.js';
import { listPages } from '../cms/cmsService.js';
import { getClient } from './clientService.js';
import { DESTINATION_KINDS, type AssetLocator, type CampaignAsset, type DestinationKind } from './types.js';

const assets = new DurableCollection<CampaignAsset>(
  'campaign-ops:asset',
  (a) => `${a.tenantId}::${a.orgId}::${a.assetId}`,
  undefined,
  (a) => a.tenantId,
);
declareCollection('campaign-ops:asset', { // ADR 1169 P2
  owner: 'campaign-ops', description: 'A client campaign asset: destination page or email template, locator, label, editable fields, last known version and hash, and the creating user', tenantKey: 'indexed', pii: ['createdBy'], erasure: 'eraser', eraser: 'eraseCampaignOpsSubject', retention: { kind: 'permanent', reason: 'kept until a user removes the asset, which also deletes its claim' },
});

/** One row per destination target per tenant: the target's owning asset. */
interface AssetClaim { tenantId: string; claimKey: string; orgId: string; assetId: string }
const claims = new DurableCollection<AssetClaim>('campaign-ops:asset-claim', (c) => `${c.tenantId}::${c.claimKey}`, undefined, (c) => c.tenantId);
declareCollection('campaign-ops:asset-claim', { // ADR 1169 P2
  owner: 'campaign-ops', description: 'The claim of one destination page or template by the asset that owns it', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'kept until its asset is removed' }, references: [{ field: 'assetId', target: 'campaign-ops:asset', onDelete: 'cascade' }],
});

const MAX_EDITABLE_FIELDS = 50;
const nowIso = (): string => new Date().toISOString();
const claimKeyOf = (destination: DestinationKind, locator: AssetLocator): string =>
  `${destination}|${'pageId' in locator ? locator.pageId : locator.templateId}`;

/** The uniform not-found every wrong-client or missing read collapses to. */
function notFound(assetId?: string): OpenwopError {
  return new OpenwopError('not_found', 'Asset not found.', 404, assetId ? { assetId } : {});
}

function parseLocator(destination: DestinationKind, raw: unknown): AssetLocator {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const id = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200;
  if (destination === 'openwop.cms.page') {
    if (id(o.pageId)) return { pageId: o.pageId };
    throw new OpenwopError('validation_error', 'A CMS page asset needs `locator.pageId`.', 400, { field: 'locator' });
  }
  if (!id(o.templateId)) throw new OpenwopError('validation_error', 'An email asset needs `locator.templateId`.', 400, { field: 'locator' });
  if (o.campaignIds !== undefined && !(Array.isArray(o.campaignIds) && o.campaignIds.length <= 20 && o.campaignIds.every(id))) {
    throw new OpenwopError('validation_error', '`locator.campaignIds` must be up to 20 campaign ids.', 400, { field: 'locator' });
  }
  return { templateId: o.templateId, ...(Array.isArray(o.campaignIds) && o.campaignIds.length > 0 ? { campaignIds: [...new Set(o.campaignIds as string[])] } : {}) };
}

/** Load an asset of THIS client. A row of another client is the same 404 as none. */
export async function getAsset(tenantId: string, orgId: string, assetId: string): Promise<CampaignAsset | null> {
  const a = await assets.get(`${tenantId}::${orgId}::${assetId}`);
  return a && a.tenantId === tenantId && a.orgId === orgId ? a : null;
}

export async function listAssets(tenantId: string, orgId: string, campaignId?: string): Promise<CampaignAsset[]> {
  return (await assets.listForTenantIndexed(tenantId))
    .filter((a) => a.tenantId === tenantId && a.orgId === orgId && (!campaignId || a.campaignId === campaignId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** ADR-1302 — page id → campaign id for a tenant's registered pages (the calendar's page
 *  source). One asset owns a page, so a page has at most one campaign. */
export async function pageCampaignLinks(tenantId: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const a of await assets.listForTenantIndexed(tenantId)) if (a.campaignId && 'pageId' in a.locator) out.set(a.locator.pageId, a.campaignId);
  return out;
}

export async function addAsset(input: {
  tenantId: string;
  orgId: string;
  destination: unknown;
  locator: unknown;
  label: unknown;
  editableFields: unknown;
  campaignId?: string;
  createdBy: string;
  synthetic?: boolean;
}): Promise<CampaignAsset> {
  const client = await getClient(input.tenantId, input.orgId);
  if (!client) throw new OpenwopError('not_found', 'Client not found.', 404, { orgId: input.orgId });
  if (client.status !== 'active') throw new OpenwopError('validation_error', 'This client is not active.', 409, { reason: 'client_inactive' });
  if (typeof input.destination !== 'string' || !(DESTINATION_KINDS as readonly string[]).includes(input.destination)) {
    throw new OpenwopError('validation_error', `Unsupported destination. Supported: ${DESTINATION_KINDS.join(', ')}.`, 400, { field: 'destination' });
  }
  const destination = input.destination as DestinationKind;
  const adapter = adapterFor(destination);
  if (!adapter) throw new OpenwopError('validation_error', 'This destination is not available.', 409, { reason: 'destination_unavailable' });
  const locator = parseLocator(destination, input.locator);
  const label = cleanString(input.label, 120, '').trim();
  if (!label) throw new OpenwopError('validation_error', 'An asset needs a label.', 400, { field: 'label' });
  // ADR 0941 P2 — the campaign must exist in THIS client org (uniform 404 otherwise).
  const campaignId = input.campaignId ? (await assertCampaignRef(input.tenantId, input.orgId, input.campaignId)).campaignId : undefined;

  // The adapter reads IN THIS CLIENT ORG; another client's page reads as null.
  const snap = await adapter.read({ orgId: input.orgId, locator }, { tenantId: input.tenantId });
  if (!snap) throw new OpenwopError('not_found', destination === 'openwop.cms.page' ? 'That page was not found in this client.' : 'That email template was not found in this client.', 404, { reason: 'wrong_client_or_missing' });

  if (!Array.isArray(input.editableFields) || input.editableFields.length === 0 || input.editableFields.length > MAX_EDITABLE_FIELDS) {
    throw new OpenwopError('validation_error', `Pick 1–${MAX_EDITABLE_FIELDS} editable fields.`, 400, { field: 'editableFields' });
  }
  const editableFields = [...new Set(input.editableFields.map(String))];
  const unknown = editableFields.filter((f) => !(f in snap.fields));
  if (unknown.length > 0) {
    // CC-OPS-1 — point the caller at the list of paths that DO exist. The paths
    // themselves are not echoed here: a section path embeds the section's UUID,
    // which the error-envelope sanitizer (secret-leakage invariant) redacts as
    // high-entropy, so an inline list would arrive as `sections[<redacted…>]`.
    // The candidates route returns them in a 200 body, unredacted. The pointer is
    // a route NAME, not a path: a full URL path is itself ≥32 base64-class chars
    // (`/` is in the class), so the sanitizer would redact that too.
    throw new OpenwopError(
      'validation_error',
      `Some editable fields do not exist on this ${destination === 'openwop.cms.page' ? 'page' : 'template'}. The client's asset-candidates route lists every valid field path for each page.`,
      400,
      { field: 'editableFields', unknown, validFieldsRoute: 'asset-candidates' },
    );
  }

  const now = nowIso();
  const asset: CampaignAsset = {
    tenantId: input.tenantId,
    orgId: input.orgId,
    assetId: `ast:${randomUUID()}`,
    ...(campaignId ? { campaignId } : {}),
    destination,
    locator,
    label,
    editableFields,
    lastKnown: { version: snap.version, contentHash: snap.contentHash, readAt: now },
    ...(input.synthetic ? { synthetic: true as const } : {}),
    createdAt: now,
    createdBy: input.createdBy,
    updatedAt: now,
  };
  const claim: AssetClaim = { tenantId: input.tenantId, claimKey: claimKeyOf(destination, locator), orgId: input.orgId, assetId: asset.assetId };
  if (!(await claims.compareAndSwap(null, claim))) {
    throw new OpenwopError('conflict', `This ${destination === 'openwop.cms.page' ? 'page' : 'template'} is already registered as an asset.`, 409, { reason: 'asset_already_registered' });
  }
  await assets.put(asset);
  return asset;
}

/** One CMS page of the client org that could be registered, with its editable fields. */
export interface PageCandidate {
  pageId: string;
  title: string;
  status: string;
  /** Already registered as an asset of this client. */
  registered: boolean;
  /** The adapter's own field paths with a short preview of each current value. */
  fields: Array<{ path: string; preview: string }>;
}

/**
 * CC-OPS-1 — the client org's CMS pages an agency member can register as assets,
 * each with the field paths the CMS adapter accepts (the same `pageFields` the
 * adapter reads and `addAsset` validates against), so the UI never guesses.
 */
export async function listPageCandidates(tenantId: string, orgId: string): Promise<PageCandidate[]> {
  const client = await getClient(tenantId, orgId);
  if (!client) throw new OpenwopError('not_found', 'Client not found.', 404, { orgId });
  const registered = new Set(
    (await listAssets(tenantId, orgId)).flatMap((a) => ('pageId' in a.locator ? [a.locator.pageId] : [])),
  );
  const pages = await listPages(tenantId, orgId);
  return pages
    .map((p) => ({
      pageId: p.pageId,
      title: p.title,
      status: p.status,
      registered: registered.has(p.pageId),
      fields: Object.entries(pageFields(p)).slice(0, MAX_EDITABLE_FIELDS).map(([path, value]) => ({ path, preview: value.slice(0, 80) })),
    }))
    .sort((a, b) => a.title.localeCompare(b.title));
}

/** Re-read `lastKnown` through the adapter. The only writer of `lastKnown`. */
export async function refreshAsset(tenantId: string, orgId: string, assetId: string): Promise<CampaignAsset> {
  const cur = await getAsset(tenantId, orgId, assetId);
  if (!cur) throw notFound(assetId);
  const adapter = adapterFor(cur.destination);
  const snap = adapter ? await adapter.read(cur, { tenantId }) : null;
  if (!snap) throw new OpenwopError('not_found', 'The page behind this asset is gone.', 404, { reason: 'asset_gone', assetId });
  const now = nowIso();
  const next: CampaignAsset = { ...cur, lastKnown: { version: snap.version, contentHash: snap.contentHash, readAt: now }, updatedAt: now };
  if (!(await assets.compareAndSwap(cur, next))) throw new OpenwopError('conflict', 'The asset changed; try again.', 409, { reason: 'asset_changed' });
  return next;
}

export async function removeAsset(tenantId: string, orgId: string, assetId: string): Promise<boolean> {
  const cur = await getAsset(tenantId, orgId, assetId);
  if (!cur) return false;
  await assets.delete(`${tenantId}::${orgId}::${assetId}`);
  await claims.delete(`${tenantId}::${claimKeyOf(cur.destination, cur.locator)}`);
  return true;
}

/** ADR 0464 — re-attribute `createdBy` for an erased subject (rows are kept). */
export async function eraseAssetCreators(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  let n = 0;
  for (const a of await assets.listForTenantIndexed(tenantId)) {
    if (a.tenantId !== tenantId || !forms.has(a.createdBy)) continue;
    if (await assets.compareAndSwap(a, { ...a, createdBy: tombstone })) n++;
  }
  return n;
}

/** ADR 1170 P2 — read half of `eraseAssetCreators`. Read only. */
export async function assetsCreatedBy(tenantId: string, forms: ReadonlySet<string>): Promise<Array<{ orgId: string; assetId: string; label: string; destination: string; createdAt: string }>> {
  return (await assets.listForTenantIndexed(tenantId))
    .filter((a) => a.tenantId === tenantId && forms.has(a.createdBy))
    .map((a) => ({ orgId: a.orgId, assetId: a.assetId, label: a.label, destination: a.destination, createdAt: a.createdAt }));
}

/** Remove every asset (and its claim) of one client. */
export async function purgeAssetsForOrg(tenantId: string, orgId: string): Promise<number> {
  let n = 0;
  for (const a of await listAssets(tenantId, orgId)) if (await removeAsset(tenantId, orgId, a.assetId)) n++;
  return n;
}

/** ADR 1227 P5 (PRV-7) — the campaign assets, through each store's tenant index with the tenant
 *  re-checked on every row. Read only. */
export async function exportCampaignAssetRows(tenantId: string): Promise<{ assets: CampaignAsset[] }> {
  if (!tenantId) return { assets: [] };
  return {
    assets: (await assets.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId),
  };
}
