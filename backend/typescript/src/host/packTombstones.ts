/**
 * Pack tombstones (ADR 0194 Phase 4) — the host-global "removed from this host"
 * state behind the marketplace's two-tier uninstall:
 *
 *   TOMBSTONE — the pack's bytes STAY on disk (historical runs/replay/loader
 *     resolution untouched — the ARCHITECTURE.md replay invariant) but the pack
 *     is hidden from every AUTHORING/browse surface (node catalog, palette, AI
 *     author, marketplace install) host-wide. Fully reversible (restore).
 *   PURGE — the pack dir is deleted to reclaim footprint, allowed only while
 *     tombstoned AND while no registered workflow definition references the
 *     pack's node typeIds (the route owns that gate). The tombstone row is KEPT
 *     after purge so boot loaders never resurrect the pack; a later restore
 *     clears the row (the pack is then simply absent + installable again).
 *
 * NOT REVOCATION — see `host/packRevocations.ts` (ADR 0555 P0). A tombstoned
 * pack STILL EXECUTES: this module deliberately preserves loader resolution and
 * replay, and is a reversible PRODUCT action. A revoked pack never executes
 * again and deliberately breaks replay of runs that used it, because it is a
 * SECURITY action against code believed compromised. Do not route one through
 * the other; the guarantees are opposites.
 *
 * Why a DURABLE ROW and not a file marker: purge would delete its own marker,
 * and Cloud Run pack dirs are per-instance/ephemeral — a marker written on one
 * instance never exists on another. The row is loaded into an in-process cached
 * Set at boot (storage init precedes the pack loaders in index.ts) and refreshed
 * on every mutation; sync consumers (catalog scan, packPresence) read the cache.
 * Cross-instance freshness = next boot — the same freshness class as install
 * itself (ADR 0022: install is process-global).
 */

import { packNameForms, packStorageName } from '../executor/agentIdAliases.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { ERASED } from './subjectErasureRedaction.js';
import { rewriteRowsWithCas } from './subjectActorReattribution.js';

export interface PackTombstone {
  /** Pack name — the deterministic row key (idempotent tombstone/restore). */
  packName: string;
  tombstonedAt: string;
  tombstonedBy: string;
}

// ADR 0763 — keyed by the storage spelling so a renamed agent pack shares one
// tombstone with its pre-rename name.
const store = new DurableCollection<PackTombstone>('pack-tombstone', (r) => packStorageName(r.packName));
declareCollection('pack-tombstone', { // ADR 1169 P2
  owner: 'host', description: 'One removed pack name, who removed it and when, so the pack stays removed across instances and boots', tenantKey: 'host-global', pii: ['tombstonedBy'], erasure: 'eraser', eraser: 'eraseOperatorAttributionSubject', retention: { kind: 'permanent', reason: 'host pack list, kept until the pack is restored' },
});

/** In-process cache so sync surfaces (catalog scan, packPresence) can consult
 *  tombstones without an await. Loaded at boot; refreshed on every mutation. */
let cached = new Set<string>();

/** Load (or reload) the tombstone set from storage. Called at boot BEFORE the
 *  pack loaders, and after any mutation. */
export async function loadPackTombstones(): Promise<Set<string>> {
  // Both spellings are tombstoned (ADR 0763): a pack removed under its old name
  // stays removed under the new one.
  cached = new Set((await store.list()).flatMap((r) => [...packNameForms(r.packName)]));
  return cached;
}

/** Sync view of the tombstoned pack names (the boot-loaded cache). */
export function tombstonedPacks(): ReadonlySet<string> {
  return cached;
}

export function isTombstoned(packName: string): boolean {
  return cached.has(packName);
}

/** Tombstone (idempotent — deterministic key). Refreshes the cache. */
export async function tombstonePack(packName: string, by: string): Promise<void> {
  await store.put({ packName, tombstonedAt: new Date().toISOString(), tombstonedBy: by });
  await loadPackTombstones();
}

/** Restore (idempotent). Returns whether a tombstone existed. Refreshes the cache. */
export async function restorePack(packName: string): Promise<boolean> {
  const existed = await store.delete(packStorageName(packName));
  await loadPackTombstones();
  return existed;
}

/** Test-only: clear tombstones + cache. */
/** ADR 1169/1170 CAT-10 — DSAR erasure: the tombstone is KEPT (the pack stays
 *  removed); a `tombstonedBy` naming the subject becomes `[erased]`. Host-global,
 *  matched by key forms alone. The tombstoned SET is unchanged, so no reload. */
export async function erasePackTombstoneSubject(forms: ReadonlySet<string>): Promise<number> {
  // Compare-and-swap: a restore (or re-tombstone) between the read and the write
  // must win, never be undone by re-writing the stale row (CAT-10 review).
  return rewriteRowsWithCas(store, (r) => packStorageName(r.packName), (await store.list()).filter((r) => forms.has(r.tombstonedBy)),
    (cur) => (forms.has(cur.tombstonedBy) ? { ...cur, tombstonedBy: ERASED } : null), 'pack-tombstone erasure');
}

/** ADR 1170 — the read twin of `erasePackTombstoneSubject`. Read only. */
export async function listPackTombstonesForSubjectExport(forms: ReadonlySet<string>): Promise<unknown[]> {
  return (await store.list()).filter((r) => forms.has(r.tombstonedBy))
    .map((r) => ({ packName: r.packName, tombstonedBy: r.tombstonedBy, tombstonedAt: r.tombstonedAt }));
}

export async function __clearPackTombstones(): Promise<void> {
  await store.__clear();
  cached = new Set();
}
