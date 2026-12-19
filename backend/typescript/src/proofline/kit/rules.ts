/**
 * ADR 1237 E3 — the conformance kit: whole-app rule tests as pure checks over a
 * host manifest. Nothing here boots the app or reads the app's registries; the
 * only inputs are the manifest JSON and, for rule 1, the committed data catalog.
 * The one app import is `compareOrgDeletedSubscribers`, itself a pure function
 * over catalog entries, so the kit and Data Health compute the org diff the
 * same way.
 *
 * Each rule returns its violations as strings; `ok` is `violations.length === 0`.
 * Each rule has a sabotage witness in test/proofline/kit.test.ts that feeds it a
 * broken manifest and expects red.
 *
 *  1. stores-declared          (was: test/steward/adr1182-data-catalog-ratchet cases 1-2,
 *                               test/adr1169-data-catalog case 1b)
 *  2. erasers-have-exporters   (was: test/adr1170-subject-export case 7)
 *  3. org-delete-covers-org-keyed (was: test/adr1191-teardown-catalog-walk M5)
 *  4. schemaless-ceiling       (was: test/steward/adr1182-data-catalog-ratchet case 2b; upstream only)
 *  5. purge-hooks-declared     (was: test/adr1169-data-catalog case 2c)
 */
import { isDeepStrictEqual } from 'node:util';
import { compareOrgDeletedSubscribers } from '../../host/orgDeleteSubscribers.js';
import { assertManifestShape, type HostManifest, type ManifestCatalog } from '../manifest.js';

export interface RuleResult {
  rule: string;
  ok: boolean;
  checked: number;
  violations: string[];
  /** Set when the rule does not apply in this mode (an upstream-only ratchet in an
   *  adopter's tree). A skipped rule is reported, never counted as a pass. */
  skipped?: string;
}

/** What the kit is told beyond the manifest. */
export interface KitOptions {
  /** docs/data-catalog.json, the committed catalog. */
  committed?: ManifestCatalog;
  /** `allow` in an adopter's tree (ADR 1217 D4): its own stores may be undeclared
   *  and absent from the upstream catalog, and upstream-only ratchets are skipped. */
  operatorOwn?: 'allow' | 'refuse';
  /** Upstream ratchet (ADR 1182 P5): the most catalog entries allowed without a
   *  row schema. Lower it when a schema lands; never raise it. */
  schemalessCeiling?: number;
  /** Stores that must keep their row schema (the reference consumers). */
  schemaRequired?: readonly string[];
}

const result = (rule: string, checked: number, violations: string[]): RuleResult => ({ rule, ok: violations.length === 0, checked, violations });

/**
 * Rule 1 — every store the app registers is declared in the data catalog.
 *
 *  - every registered namespace carries a declaration (ADR 1182 undeclared ceiling 0);
 *  - every declaration names a registered store (grade-code CAT-1);
 *  - with `committed` (docs/data-catalog.json): the committed catalog lists
 *    exactly the namespaces the app has, each with an equal entry. Adopter mode
 *    (`operatorOwn: 'allow'`, ADR 1217 D4) lets a namespace the committed file
 *    lacks pass, and skips upstream namespaces the app no longer registers.
 */
export function storesDeclared(m: HostManifest, opts: KitOptions = {}): RuleResult {
  const v: string[] = [];
  const entries = m.stores.catalog.entries;
  const byNs = new Map(entries.map((e) => [e.namespace, e]));
  const upstream = opts.committed ? new Set(opts.committed.entries.map((e) => e.namespace)) : null;
  // ADR 1217 D3: in an adopter's tree, its own (non-upstream) collections may be
  // undeclared; they are reported by the caller, not failed here.
  const ownMayBeUndeclared = opts.operatorOwn === 'allow' && upstream !== null;
  for (const ns of m.stores.registered) {
    const e = byNs.get(ns);
    if (!e) v.push(`registered store ${ns} is missing from the catalog the app built`);
    else if ((!e.declared || !e.declaration) && !(ownMayBeUndeclared && !upstream.has(ns))) v.push(`registered store ${ns} has no declaration`);
  }
  const registered = new Set(m.stores.registered);
  for (const e of entries) if (e.declared && !registered.has(e.namespace)) v.push(`declaration ${e.namespace} names no registered store`);
  const names = entries.map((e) => e.namespace);
  if (names.some((n, i) => i > 0 && names[i - 1]! >= n)) v.push('catalog entries are not sorted by namespace');
  if (opts.committed) {
    const refuseOwn = (opts.operatorOwn ?? 'refuse') === 'refuse';
    const want = new Map(opts.committed.entries.map((e) => [e.namespace, e]));
    for (const e of entries) {
      const c = want.get(e.namespace);
      if (!c) { if (refuseOwn) v.push(`store ${e.namespace} is not in the committed data catalog`); continue; }
      if (!isDeepStrictEqual(e, c)) v.push(`store ${e.namespace} differs from its committed catalog entry`);
    }
    if (refuseOwn) for (const ns of want.keys()) if (!byNs.has(ns)) v.push(`committed catalog lists ${ns}, which the app no longer has`);
    if (refuseOwn && !isDeepStrictEqual(m.stores.catalog.summary, opts.committed.summary)) v.push('catalog summary differs from the committed one');
    if (refuseOwn && !isDeepStrictEqual(m.stores.catalog.purgeHooks ?? null, opts.committed.purgeHooks ?? null)) v.push('purge-hook declarations differ from the committed catalog');
  }
  return result('stores-declared', m.stores.registered.length, v);
}

/**
 * Rule 2 — every subject eraser has a paired exporter: some exporter mirrors it,
 * or a reviewed exemption names it. An exemption must name a registered eraser,
 * and carry a reason; a mirror must name a registered eraser.
 */
export function erasersHaveExporters(m: HostManifest): RuleResult {
  const v: string[] = [];
  const erasers = new Set(m.dsar.erasers);
  const mirrored = new Set(m.dsar.exporters.flatMap((e) => e.mirrors));
  const exempt = new Map(m.dsar.exemptions.map((e) => [e.eraser, e.reason]));
  for (const id of [...erasers].sort()) if (!mirrored.has(id) && !exempt.has(id)) v.push(`eraser ${id} has no exporter that mirrors it and no exemption`);
  for (const [id, reason] of exempt) {
    if (!erasers.has(id)) v.push(`exemption names ${id}, which is not a registered eraser`);
    if (reason.trim().length === 0) v.push(`exemption for ${id} has no reason`);
  }
  for (const e of m.dsar.exporters) for (const id of e.mirrors) if (!erasers.has(id)) v.push(`exporter ${e.id} mirrors ${id}, which is not a registered eraser`);
  return result('erasers-have-exporters', erasers.size, v);
}

/**
 * Rule 3 — deleting an org reaches every org-keyed store: each collection that
 * declares a `cascade`/`unlink` reference to `access-orgs` is covered by
 * `deleteOrg`'s own cascade or a registered `onOrgDeleted` hook; no hook is
 * unmapped (names no collection); no hook deletes from a store whose org link
 * is neither declared nor in its key.
 */
export function orgDeleteCoversOrgKeyed(m: HostManifest): RuleResult {
  const d = compareOrgDeletedSubscribers(m.stores.catalog.entries, { ownCascade: m.orgDelete.ownCascade, hooks: m.orgDelete.hooks });
  const v = [
    ...d.missing.map((g) => `org-keyed store ${g.source} (${g.field}, ${g.onDelete}) is covered by no org-delete path`),
    ...d.unmapped.map((h) => `org-delete hook ${h} names no collection`),
    ...d.undeclared.map((u) => `org-delete hook ${u.hook} deletes ${u.collection}, which declares no org reference`),
  ];
  return result('org-delete-covers-org-keyed', d.generated.length, v);
}

/**
 * Rule 4 — the number of catalog entries without a row schema only goes down
 * (upstream ratchet, ADR 1182 P5), and the reference stores keep theirs.
 */
export function schemalessCeiling(m: HostManifest, opts: KitOptions): RuleResult {
  if (opts.operatorOwn === 'allow') return { ...result('schemaless-ceiling', 0, []), skipped: 'upstream-only ratchet (ADR 1217 D4)' };
  if (opts.schemalessCeiling === undefined) return result('schemaless-ceiling', 0, ['no schemalessCeiling given: the upstream kit needs its config']);
  const entries = m.stores.catalog.entries;
  const schemaless = entries.filter((e) => !e.declaration?.schema).length;
  const v: string[] = [];
  if (schemaless > opts.schemalessCeiling) v.push(`${schemaless} catalog entries have no row schema, over the ceiling of ${opts.schemalessCeiling}`);
  const byNs = new Map(entries.map((e) => [e.namespace, e]));
  for (const ns of opts.schemaRequired ?? []) if (!byNs.get(ns)?.declaration?.schema) v.push(`${ns} lost its row schema`);
  return result('schemaless-ceiling', entries.length, v);
}

/**
 * Rule 5 — every registered tenant purge hook declares what it deletes (or its
 * id is itself a declared store), and every store a hook says it covers is
 * declared or on the closed external list.
 */
export function purgeHooksDeclared(m: HostManifest): RuleResult {
  const v: string[] = [];
  const hooks = new Map((m.stores.catalog.purgeHooks ?? []).map((h) => [h.id, h]));
  const declared = new Set(m.stores.catalog.entries.filter((e) => e.declaration).map((e) => e.namespace));
  const external = new Set(m.stores.externalPurgeStores);
  for (const id of m.stores.tenantPurgeHooks) if (!hooks.has(id) && !declared.has(id)) v.push(`tenant purge hook ${id} has no declarePurgeHook`);
  for (const h of hooks.values()) for (const c of h.covers) if (!external.has(c) && !declared.has(c)) v.push(`purge hook ${h.id} covers ${c}, which is not a declared store`);
  return result('purge-hooks-declared', m.stores.tenantPurgeHooks.length, v);
}

export function runKit(manifest: unknown, opts: KitOptions = {}): RuleResult[] {
  assertManifestShape(manifest);
  return [
    storesDeclared(manifest, opts),
    erasersHaveExporters(manifest),
    orgDeleteCoversOrgKeyed(manifest),
    schemalessCeiling(manifest, opts),
    purgeHooksDeclared(manifest),
  ];
}
