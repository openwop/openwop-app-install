/**
 * Sales Maps — geocoding cache (ADR 0282 Phase 2).
 *
 * Address → {lat,lng} resolution, CACHED in a tenant-scoped collection so a repeat
 * lookup never re-spends a provider call. Three resolution paths:
 *   1. explicit lat/lng in the request → cache + return (manual geocode / seed),
 *   2. a cache hit → return the cached point,
 *   3. a miss → a `capability_not_provided` 503, never a fabricated coordinate.
 *
 * CORRECTED (ADR 1034 D11): this said (3) called "the BYOK geocoding Connection (ADR 0024,
 * SSRF-guarded server-side egress)". No such call exists, here or anywhere: no geocoding
 * provider ships, so no code path spends a paid geocoder call (ADR 0282's F4 correction).
 * The designed provider lane stays tracked there.
 *
 * @see docs/adr/0282-dynamic-sales-maps.md §3
 */

import { createHash } from 'node:crypto';
import { DurableCollection } from '../../../host/hostExtPersistence.js';
import { declareCollection } from '../../../host/dataCatalog.js';
import { registerKvAgeOut } from '../../../host/kvAgeOut.js';
import { OpenwopError } from '../../../types.js';
import { cleanString } from '../../../host/boundedStrings.js';
import { validateGeocode } from './rowGuards.js';

export interface GeocodeResult {
  cacheKey: string; // `g2|…|h:<sha256(normalized address)>` (see `cacheKey`)
  tenantId: string;
  orgId: string;
  /** Present only on rows written before CHAN-F19 follow-up B (2026-11-22), which held the
   *  raw address. New rows never store it; those legacy rows age out (`CACHE_TTL_DAYS`). */
  address?: string;
  lat: number;
  lng: number;
  source: 'manual' | 'provider';
  at: string;
}

const MAX_ADDRESS = 300;
const MAX_PER_ORG = 50000; // hard cap; LRU eviction keeps the org under it
const EVICT_BATCH = 500; // when at the cap, drop this many oldest entries to make room
const PROVIDER_TTL_MS = 365 * 24 * 60 * 60 * 1000; // provider results re-verify yearly (MAP-DATA-4)
const geocodes = new DurableCollection<GeocodeResult>('sales-maps:geocode', (g) => g.cacheKey, validateGeocode, (g) => g.tenantId);
declareCollection('sales-maps:geocode', { // ADR 1169 P2
  owner: 'sales-maps', description: 'A cached geocode of one address hash for an org: latitude, longitude, manual or provider source, and the raw address on legacy rows only', tenantKey: 'indexed', pii: ['address'], erasure: 'tenant-only', retention: { kind: 'operational', days: 90 },
});

/**
 * CHAN-F19 follow-up B (ADR 0464 §9, user decision 2026-11-22). A posted address can be a
 * person's, and no row names whose it is, so no DSAR could match it. So the cache holds no
 * address: the key carries a hash, the row no raw field, and EVERY row (manual ones too,
 * which used to be kept forever) ages out `CACHE_TTL_DAYS` after its last write. That bound
 * also removes the legacy rows that still hold a raw address, with no migration.
 */
export const CACHE_TTL_DAYS = 90;
registerKvAgeOut({ id: 'sales-maps:geocode', prefix: 'hostext:sales-maps:geocode:', ttlDays: CACHE_TTL_DAYS, timestampField: 'at', acceptIndexed: true });

const nowIso = (): string => new Date().toISOString();
const isStale = (g: GeocodeResult): boolean => g.source === 'provider' && Date.now() - Date.parse(g.at) > PROVIDER_TTL_MS;
const normalize = (address: string): string => address.trim().toLowerCase().replace(/\s+/g, ' ');
const addressHash = (address: string): string => `h:${createHash('sha256').update(normalize(address)).digest('hex')}`;
// tenantId folded into the key (DEAL-DATA — defense-in-depth) so a cross-tenant
// orgId collision can never clobber another tenant's cached point.
// ADR 1034 D11 — LENGTH-PREFIXED. The old `${tenantId}:${orgId}:${address}` was ambiguous,
// because tenant ids contain `:` (`org:acme`): tenant `a:b` + org `c` and tenant `a` + org
// `b:c` wrote the same key.
// CHAN-F19 follow-up B — `g2`: the address segment is a hash. A `g1` row (raw address) is
// never read again (a cache miss costs nothing: no provider ships) and ages out.
export const cacheKey = (tenantId: string, orgId: string, address: string): string =>
  `g2|${tenantId.length}|${tenantId}|${orgId.length}|${orgId}|${addressHash(address)}`;

function assertLatLng(lat: unknown, lng: unknown): { lat: number; lng: number } {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || Math.abs(lat) > 90) throw new OpenwopError('validation_error', '`lat` must be a number within ±90.', 400, { field: 'lat' });
  if (typeof lng !== 'number' || !Number.isFinite(lng) || Math.abs(lng) > 180) throw new OpenwopError('validation_error', '`lng` must be a number within ±180.', 400, { field: 'lng' });
  return { lat, lng };
}

/** LRU-ish eviction (MAP-DATA-4): when the org is at the cache cap, drop the oldest
 *  EVICT_BATCH entries by `at` to make room. Addresses churn slowly, so the oldest
 *  cached point is the cheapest to re-resolve later. */
async function evictIfAtCap(tenantId: string, orgId: string): Promise<void> {
  const orgRows = (await geocodes.listForTenantIndexed(tenantId)).filter((g) => g.orgId === orgId);
  if (orgRows.length < MAX_PER_ORG) return;
  const victims = orgRows.sort((a, b) => a.at.localeCompare(b.at)).slice(0, EVICT_BATCH);
  for (const v of victims) await geocodes.delete(v.cacheKey);
}

/** Resolve (and cache) an address to a point. Manual lat/lng and cache hits need no
 *  provider; a genuine miss requires a configured BYOK geocoding Connection. */
export async function geocode(tenantId: string, orgId: string, input: { address?: unknown; lat?: unknown; lng?: unknown }): Promise<GeocodeResult & { address: string }> {
  const address = cleanString(input.address, MAX_ADDRESS, '');
  if (!address) throw new OpenwopError('validation_error', '`address` is required.', 400, { field: 'address' });
  const key = cacheKey(tenantId, orgId, address);

  // (1) explicit coordinates — manual geocode / seed
  if (input.lat !== undefined || input.lng !== undefined) {
    const { lat, lng } = assertLatLng(input.lat, input.lng);
    const prior = await geocodes.get(key);
    // ADR 1034 D11 — never overwrite a row that belongs to another tenant or org (the key
    // makes that unreachable now; this keeps it true if the key ever regresses).
    if (prior && (prior.tenantId !== tenantId || prior.orgId !== orgId)) {
      throw new OpenwopError('conflict', 'This address cannot be cached for this organization.', 409, { field: 'address' });
    }
    if (!prior) await evictIfAtCap(tenantId, orgId); // a NEW key grows the cache
    const result: GeocodeResult = { cacheKey: key, tenantId, orgId, lat, lng, source: 'manual', at: nowIso() };
    await geocodes.put(result);
    return { ...result, address }; // the caller's own input, echoed, never stored
  }

  // (2) cache hit — a STALE provider entry (past its TTL) is dropped + re-resolved.
  const cached = await geocodes.get(key);
  if (cached && cached.tenantId === tenantId && cached.orgId === orgId) {
    if (!isStale(cached)) return { ...cached, address };
    await geocodes.delete(key); // expired provider result → fall through to (3)
  }

  // (3) miss → BYOK geocoding Connection (ADR 0024). Not fabricated: absent a
  // configured provider this fails LOUD, honoring the capability-honesty rule. The
  // address is not echoed into the error details (logs and error envelopes keep them).
  throw new OpenwopError('capability_not_provided', 'No geocoding provider is configured. Add a geocoding Connection, or supply explicit lat/lng.', 503, {});
}

/**
 * ADR 1034 D11 — the `rekey-geocode-cache` app migration: move every row whose key is not
 * the length-prefixed form to it. Idempotent and safe on two instances at once
 * (insert-if-absent, then a compare-and-delete of the exact legacy row).
 */
export async function rekeyLegacyGeocodes(): Promise<number> {
  let rekeyed = 0;
  for (const g of await geocodes.list()) {
    if (!g.address) continue; // a `g2` row: already keyed by its hash
    const key = cacheKey(g.tenantId, g.orgId, g.address);
    if (g.cacheKey === key) continue;
    // CHAN-F19 follow-up B — the moved row drops the raw address (the key now hashes it).
    const { address: _raw, ...rest } = g;
    if (await geocodes.putIfAbsent({ ...rest, cacheKey: key })) rekeyed += 1;
    await geocodes.compareAndDelete(g);
  }
  return rekeyed;
}

export async function getCachedGeocode(tenantId: string, orgId: string, address: string): Promise<GeocodeResult | null> {
  const g = await geocodes.get(cacheKey(tenantId, orgId, address));
  return g && g.tenantId === tenantId && g.orgId === orgId ? g : null;
}

