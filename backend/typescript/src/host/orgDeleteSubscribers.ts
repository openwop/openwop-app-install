/**
 * ADR 1191 (Data A+ plan WS12 REF-4, step 1) — the `onOrgDeleted` subscribers
 * the data catalog IMPLIES, compared with the ones registered by hand.
 *
 * Deleting an org (`accessControlService.deleteOrg`) removes its access-control
 * scaffolding itself, then runs the ADR 1161 `onOrgDeleted` hooks each feature
 * registered by hand. The catalog (ADR 1182) declares, per collection, every
 * reference to an org (`target: 'access-orgs'`) and what deleting the org must
 * do to it. So the subscriber list can be GENERATED:
 *
 *  - `cascade` / `unlink`: the org delete must remove or clear these rows, so a
 *    subscriber is implied (`planOrgDeletedSubscribers`);
 *  - `refuse`: the refuse-while-populated guard (RI-7) covers these; deleteOrg
 *    refuses while any exist. Counted, never a subscriber. This module does not
 *    change that guard;
 *  - `keep`: the rows outlive the org by declaration. No subscriber.
 *
 * `compareOrgDeletedSubscribers` diffs the generated list against the hand
 * coverage (deleteOrg's own cascade plus each hook's declared `collections`):
 *
 *  - `missing`: implied, nobody covers it;
 *  - `undeclared`: a hook deletes from a collection that declares no
 *    `cascade`/`unlink` reference to the org (its org link is in a key, a
 *    derived index, or undeclared);
 *  - `unmapped`: a hook that names no collection, so it cannot be compared;
 *  - `coveredByKey` (review M4): a hook collection whose org link is in the row
 *    KEY, not a field (`keyedByOrg`), so no reference can declare it. Reported,
 *    never counted as a diff.
 *
 * Pure and read-only: it compares registrations and declarations, never rows,
 * and deletes nothing. Data Health shows the live diff (`org-subscribers`).
 */
import type { CatalogEntryLike } from './orphanScan.js';
import type { ReferenceDeclaration } from './dataCatalog.js';

export const ORG_TARGET = 'access-orgs';

export interface GeneratedOrgSubscriber {
  /** A stable id for the generated subscriber: `catalog:<source>.<field>`. */
  id: string;
  source: string;
  field: string;
  onDelete: Extract<ReferenceDeclaration['onDelete'], 'cascade' | 'unlink'>;
}

/** Every `cascade`/`unlink` reference to an org, sorted: the generated subscribers. */
export function planOrgDeletedSubscribers(entries: readonly CatalogEntryLike[], target: string = ORG_TARGET): GeneratedOrgSubscriber[] {
  const out: GeneratedOrgSubscriber[] = [];
  for (const e of entries) {
    for (const r of e.declaration?.references ?? []) {
      if (r.target !== target) continue;
      if (r.onDelete !== 'cascade' && r.onDelete !== 'unlink') continue;
      out.push({ id: `catalog:${e.namespace}.${r.field}`, source: e.namespace, field: r.field, onDelete: r.onDelete });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export interface HandOrgCoverage {
  /** Collections `deleteOrg` deletes from itself. */
  ownCascade: readonly string[];
  hooks: ReadonlyArray<{ id: string; collections?: readonly string[]; keyedByOrg?: boolean | readonly string[] }>;
}

/** The hook collections whose org link is in the key: all of them for
 *  `keyedByOrg: true`, the named ones for a list. */
function keyedCollections(h: HandOrgCoverage['hooks'][number]): Set<string> {
  if (h.keyedByOrg === true) return new Set(h.collections ?? []);
  return new Set(Array.isArray(h.keyedByOrg) ? h.keyedByOrg : []);
}

export interface OrgSubscriberDiff {
  generated: GeneratedOrgSubscriber[];
  /** Generated subscribers some hand path covers, and which. */
  covered: Array<{ id: string; by: string }>;
  missing: GeneratedOrgSubscriber[];
  undeclared: Array<{ hook: string; collection: string }>;
  /** Hook collections keyed by org (`keyedByOrg`): covered by the key, not a declaration. */
  coveredByKey: Array<{ hook: string; collection: string }>;
  unmapped: string[];
  /** `refuse` references to the org: the RI-7 guard's, not a subscriber's. */
  refuseGuarded: number;
  /** `missing` + `undeclared` + `unmapped` (never `coveredByKey`). */
  diffs: number;
}

export function compareOrgDeletedSubscribers(entries: readonly CatalogEntryLike[], hand: HandOrgCoverage, target: string = ORG_TARGET): OrgSubscriberDiff {
  const generated = planOrgDeletedSubscribers(entries, target);
  const coveredBy = new Map<string, string>();
  for (const c of hand.ownCascade) if (!coveredBy.has(c)) coveredBy.set(c, 'deleteOrg');
  for (const h of hand.hooks) for (const c of h.collections ?? []) if (!coveredBy.has(c)) coveredBy.set(c, `hook:${h.id}`);
  const implied = new Set(generated.map((g) => g.source));
  const covered: OrgSubscriberDiff['covered'] = [];
  const missing: GeneratedOrgSubscriber[] = [];
  for (const g of generated) {
    const by = coveredBy.get(g.source);
    if (by) covered.push({ id: g.id, by }); else missing.push(g);
  }
  const undeclared: OrgSubscriberDiff['undeclared'] = [];
  const coveredByKey: OrgSubscriberDiff['coveredByKey'] = [];
  for (const h of hand.hooks) {
    const keyed = keyedCollections(h);
    for (const c of h.collections ?? []) {
      if (implied.has(c)) continue;
      if (keyed.has(c)) coveredByKey.push({ hook: h.id, collection: c }); else undeclared.push({ hook: h.id, collection: c });
    }
  }
  for (const c of hand.ownCascade) if (!implied.has(c)) undeclared.push({ hook: 'deleteOrg', collection: c });
  const unmapped = hand.hooks.filter((h) => !h.collections || h.collections.length === 0).map((h) => h.id).sort();
  let refuseGuarded = 0;
  for (const e of entries) for (const r of e.declaration?.references ?? []) if (r.target === target && r.onDelete === 'refuse') refuseGuarded += 1;
  const byCollection = (a: { hook: string; collection: string }, b: { hook: string; collection: string }): number => a.collection.localeCompare(b.collection) || a.hook.localeCompare(b.hook);
  undeclared.sort(byCollection);
  coveredByKey.sort(byCollection);
  return { generated, covered, missing, undeclared, coveredByKey, unmapped, refuseGuarded, diffs: missing.length + undeclared.length + unmapped.length };
}
