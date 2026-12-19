/**
 * ADR 1237 E3 — the host manifest: what start-up filled in, as data.
 *
 * After `createApp` returns, every registry the boot populated (durable stores,
 * routes, subject erasers and exporters, org-delete hooks, features, pack pins,
 * the OPENWOP_* settings it read, host adapter slots) is written out as one
 * deterministic JSON document. Whole-app rule tests then run as pure checks
 * over it (`./kit/rules.ts`) instead of booting the app themselves.
 *
 * This module is PURE: types, the declared section list, and the shape check.
 * Its only app import is type-only (erased at runtime), so an adopter repo (or a check that must not
 * boot anything) can load it. The collector that reads live registries is
 * `./collect.ts`; the CLI is `./emit.ts`.
 *
 * No gate that cannot fail: the manifest declares its own `sections`, and
 * {@link assertManifestShape} refuses a manifest whose declared list differs
 * from {@link MANIFEST_SECTIONS}, or in which any section is absent or empty.
 * An empty registry is never a pass: a broken collector looks exactly like an
 * app with nothing in it, and every rule over it would read clean.
 */

import type { DataCatalog, DataCatalogEntry } from '../host/dataCatalog.js';

export const MANIFEST_VERSION = 1;

/** Every section a manifest carries, in order. Adding one is a manifest change. */
export const MANIFEST_SECTIONS = [
  'stores',
  'routes',
  'dsar',
  'orgDelete',
  'features',
  'packPins',
  'settings',
  'hostSlots',
] as const;
export type ManifestSection = (typeof MANIFEST_SECTIONS)[number];

/** The ADR 1182 data catalog, as `buildDataCatalog()` returns it. A type-only
 *  import: erased at runtime, so this module still loads nothing from the app. */
export type ManifestCatalog = DataCatalog;
export type ManifestCatalogEntry = DataCatalogEntry;

export interface StoreFacts {
  namespace: string;
  /** The ADR 1180 per-value byte cap the write seam applies to this store. */
  valueCapBytes: number;
  capExempt: boolean;
  /** Tenant-scoped in the live registry (`registeredTenantNamespaces`). */
  tenantScoped: boolean;
  /** Declares a `cascade`/`unlink` reference to an org, or a hook says its key holds the org. */
  orgKeyed: boolean;
}

export interface HostManifest {
  manifestVersion: number;
  sections: ManifestSection[];
  stores: {
    /** `buildDataCatalog()` after boot, unchanged (so it compares with `docs/data-catalog.json`). */
    catalog: ManifestCatalog;
    /** `registeredHostExtNamespaces()`: every live DurableCollection namespace. */
    registered: string[];
    /** `registeredTenantPurgeHookIds()`. */
    tenantPurgeHooks: string[];
    /** `PURGE_HOOK_EXTERNAL_STORES`: stores a purge hook may cover that are not
     *  host-ext collections (SQL tables, blob buckets). */
    externalPurgeStores: string[];
    facts: StoreFacts[];
  };
  /** Every Express route, with the names of its route-local handlers before the last
   *  (the guards: `requireAuth`, `requireScope…`). Anonymous handlers read `<anon>`. */
  routes: Array<{ method: string; path: string; guards: string[] }>;
  dsar: {
    erasers: string[];
    exporters: Array<{ id: string; mirrors: string[] }>;
    exemptions: Array<{ eraser: string; reason: string }>;
  };
  orgDelete: {
    ownCascade: string[];
    hooks: Array<{ id: string; collections?: string[]; keyedByOrg?: boolean | string[] }>;
  };
  features: Array<{ id: string; dependsOn: string[]; recommends: string[]; toggle: { status: string; category?: string } | null }>;
  packPins: Array<{ feature: string; name: string; version: string }>;
  /** OPENWOP_* names start-up READ (get / has), sorted. Values are never recorded. */
  settings: string[];
  /** `createHostAdapterSuite` slot names. */
  hostSlots: string[];
}

export class ManifestShapeError extends Error {
  constructor(readonly problems: string[]) {
    super(`host manifest is malformed:\n  - ${problems.join('\n  - ')}`);
    this.name = 'ManifestShapeError';
  }
}

/** Size of a section, for the non-empty check and the report. */
export function sectionSize(m: HostManifest, s: ManifestSection): number {
  switch (s) {
    case 'stores': return m.stores?.registered?.length ?? 0;
    case 'routes': return m.routes?.length ?? 0;
    case 'dsar': return Math.min(m.dsar?.erasers?.length ?? 0, m.dsar?.exporters?.length ?? 0);
    case 'orgDelete': return (m.orgDelete?.ownCascade?.length ?? 0) > 0 ? (m.orgDelete?.hooks?.length ?? 0) : 0;
    case 'features': return m.features?.length ?? 0;
    case 'packPins': return m.packPins?.length ?? 0;
    case 'settings': return m.settings?.length ?? 0;
    case 'hostSlots': return m.hostSlots?.length ?? 0;
  }
}

/**
 * Throw unless `value` declares exactly {@link MANIFEST_SECTIONS} and each is
 * present and non-empty. Used by the emitter before it writes, and by the kit
 * before it checks, so neither can run over a hollow manifest.
 */
export function assertManifestShape(value: unknown): asserts value is HostManifest {
  const problems: string[] = [];
  if (value === null || typeof value !== 'object') throw new ManifestShapeError(['not an object']);
  const m = value as Partial<HostManifest> & Record<string, unknown>;
  if (m.manifestVersion !== MANIFEST_VERSION) problems.push(`manifestVersion is ${String(m.manifestVersion)}, want ${MANIFEST_VERSION}`);
  const declared = Array.isArray(m.sections) ? m.sections : [];
  const want = [...MANIFEST_SECTIONS];
  if (JSON.stringify(declared) !== JSON.stringify(want)) problems.push(`declared sections ${JSON.stringify(declared)} differ from ${JSON.stringify(want)}`);
  for (const s of want) {
    if (!(s in m) || m[s] === undefined || m[s] === null) { problems.push(`section '${s}' is missing`); continue; }
    if (sectionSize(m as HostManifest, s) === 0) problems.push(`section '${s}' is empty`);
  }
  if (problems.length === 0) {
    const mm = m as HostManifest;
    if (!Array.isArray(mm.stores.catalog?.entries) || mm.stores.catalog.entries.length === 0) problems.push(`section 'stores' has no catalog entries`);
    if (mm.dsar.exporters.some((e) => typeof e.id !== 'string' || !Array.isArray(e.mirrors))) problems.push(`section 'dsar' has an exporter without id/mirrors`);
  }
  if (problems.length > 0) throw new ManifestShapeError(problems);
}

/** Canonical JSON: object keys sorted at every depth, two-space indent, trailing newline. */
export function canonicalJson(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === 'object') {
      const o = v as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).sort().filter((k) => o[k] !== undefined).map((k) => [k, norm(o[k])]));
    }
    return v;
  };
  return `${JSON.stringify(norm(value), null, 2)}\n`;
}

/**
 * Every section as `key → canonical JSON of the entry`, with the key spellings
 * the Tracegate entry reads use (ADR 1237 P1, agreed with E1):
 *  stores `namespace` (catalog entry + facts), plus `purge-hook:<id>` and
 *  `tenant-purge-hook:<id>` and `external-store:<x>`; routes `METHOD path`; dsar the eraser or exporter
 *  id; orgDelete the hook id, plus `#ownCascade`; features the id; packPins
 *  `feature/pack`; settings the OPENWOP_* name; hostSlots the slot name.
 */
export function manifestEntries(m: HostManifest): Record<ManifestSection, Map<string, string>> {
  const j = (v: unknown): string => canonicalJson(v);
  const facts = new Map(m.stores.facts.map((f) => [f.namespace, f]));
  const stores = new Map<string, string>();
  for (const e of m.stores.catalog.entries) stores.set(e.namespace, j({ entry: e, facts: facts.get(e.namespace) ?? null }));
  for (const f of m.stores.facts) if (!stores.has(f.namespace)) stores.set(f.namespace, j({ entry: null, facts: f }));
  for (const h of m.stores.catalog.purgeHooks ?? []) stores.set(`purge-hook:${h.id}`, j(h));
  for (const id of m.stores.tenantPurgeHooks) stores.set(`tenant-purge-hook:${id}`, 'true');
  for (const x of m.stores.externalPurgeStores) stores.set(`external-store:${x}`, 'true');
  const dsar = new Map<string, string>();
  const exempt = new Map(m.dsar.exemptions.map((e) => [e.eraser, e.reason]));
  for (const id of m.dsar.erasers) dsar.set(id, j({ eraser: true, exemption: exempt.get(id) ?? null }));
  for (const [id, reason] of exempt) if (!dsar.has(id)) dsar.set(id, j({ eraser: false, exemption: reason }));
  for (const e of m.dsar.exporters) dsar.set(e.id, j({ exporter: true, mirrors: e.mirrors }));
  return {
    stores,
    routes: new Map(m.routes.map((r) => [`${r.method} ${r.path}`, j(r.guards)])),
    dsar,
    orgDelete: new Map([['#ownCascade', j(m.orgDelete.ownCascade)], ...m.orgDelete.hooks.map((h) => [h.id, j(h)] as [string, string])]),
    features: new Map(m.features.map((f) => [f.id, j(f)])),
    packPins: new Map(m.packPins.map((p) => [`${p.feature}/${p.name}`, p.version])),
    settings: new Map(m.settings.map((s) => [s, 'true'])),
    hostSlots: new Map(m.hostSlots.map((s) => [s, 'true'])),
  };
}

export interface SectionDiff { added: string[]; removed: string[]; changed: string[] }

/** Per section, the keys added, removed and changed from `a` to `b`. Pure. */
export function diffManifests(a: HostManifest, b: HostManifest): Record<ManifestSection, SectionDiff> {
  const ea = manifestEntries(a);
  const eb = manifestEntries(b);
  const out = {} as Record<ManifestSection, SectionDiff>;
  for (const s of MANIFEST_SECTIONS) {
    const x = ea[s];
    const y = eb[s];
    out[s] = {
      added: [...y.keys()].filter((k) => !x.has(k)).sort(),
      removed: [...x.keys()].filter((k) => !y.has(k)).sort(),
      changed: [...y.keys()].filter((k) => x.has(k) && x.get(k) !== y.get(k)).sort(),
    };
  }
  return out;
}
