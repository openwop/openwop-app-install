/**
 * CRM contact identity graph — the multi-identifier index (ADR 0263 / CDP-A).
 *
 * A CDP resolves a customer by ANY identifier (email, phone, loyalty, device,
 * cookie, external-system id), not just email. Today `contactsService.ts` carries
 * one optional `email` and resolves it with a linear tenant scan
 * (`findContactByEmail`). This module adds:
 *
 *  - a non-email `identifiers[]` set on the Contact (`ContactIdentifier`), and
 *  - a tenant-scoped by-identifier INDEX (`cdp:contact-ident`), keyed
 *    `${tenantId}::${type}::${normalizedValue}` → contactId, so resolution is an
 *    O(1) point lookup instead of a scan.
 *
 * §Boundary (ADR 0263 correction): the index lives in the **crm** package — crm
 * owns the customer record AND its lookup indexes; there is NO second identity
 * authority. The `cdp` feature package only READS this (`resolveContactIdByIdentifier`)
 * to compose a golden record; it never owns a contact store. (This refines the ADR's
 * "cdp owns the index" to avoid a crm→cdp write dependency, an ADR 0001 cross-feature
 * import smell.)
 *
 * §Per client (ADR 1256 D3, P3): one person is one contact PER CLIENT, so an
 * identifier is unique within a namespace, not across the workspace. A not-assigned
 * contact keeps the original key, `${tenantId}::${type}::${value}`; a client's
 * contact adds `::org::${orgId}`. No existing row moves, because every contact
 * existing before ADR 1256 is not assigned. Two lookups, and every caller picks
 * one: `resolveContactIdByIdentifier` (one namespace, for anything that creates,
 * matches or merges) and `resolveContactIdsByIdentifier` (every namespace, for
 * what belongs to the person across the workspace: erasure, suppression, consent
 * refusals, inbound STOP).
 *
 * §Consistency (review finding #5 / TOCTOU): the index is a derived structure kept
 * consistent with the contact on every create/update/merge/tombstone via
 * `reindexContact`. The index is last-writer-wins on a key; `resolveContactIdByIdentifier`
 * is therefore paired with a tombstone re-check at the read site (the caller follows
 * `mergedInto`), so a stale key can never resolve to a live-looking tombstone.
 */

import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';

/** The closed host vocabulary of identifier types. Adding one is a host change
 *  (host-ext), never a wire change. `external:<system>` is modeled as type
 *  `external` with the system encoded in the value by the caller. */
export const IDENTIFIER_TYPES = ['email', 'phone', 'loyalty', 'device', 'cookie', 'external'] as const;
export type IdentifierType = (typeof IDENTIFIER_TYPES)[number];

/** A non-email external identifier a contact resolves by. `email` is NOT stored
 *  here (it stays the `Contact.email` convenience field) but IS indexed uniformly
 *  by `computeIndexEntries`. */
export interface ContactIdentifier {
  type: IdentifierType;
  /** Raw as supplied; normalized only for the index key (`normalizeIdentifierValue`). */
  value: string;
  /** Who asserted it (e.g. 'form', 'import', 'manual', 'analytics'). */
  source: string;
  verifiedAt?: string;
}

export function isIdentifierType(t: string): t is IdentifierType {
  return (IDENTIFIER_TYPES as readonly string[]).includes(t);
}

/** Normalize a value for the index key ONLY (the stored `value` keeps the raw
 *  form). Deterministic + replay-stable: email→lowercased/trimmed; phone→digits
 *  and a leading `+`; everything else→trimmed. */
export function normalizeIdentifierValue(type: string, value: string): string {
  const v = value.trim();
  if (type === 'email') return v.toLowerCase();
  if (type === 'phone') return v.replace(/[^\d+]/g, '');
  return v;
}

interface IdentIndexRow {
  /** `${tenantId}::${type}::${normalizedValue}`, plus `::org::${orgId}` for a client's contact */
  key: string;
  tenantId: string;
  type: string;
  value: string; // normalized
  contactId: string;
  /** ADR 1256 P3 — the client namespace; absent for a not-assigned contact. */
  orgId?: string;
}

// Tenant secondary index armed (mirrors `crm:contact`) so a tenant slice is a
// bounded scan and the retention/erasure paths stay tenant-scoped.
const identIndex = new DurableCollection<IdentIndexRow>(
  'cdp:contact-ident',
  (r) => r.key,
  undefined,
  (r) => r.tenantId,
);
declareCollection('cdp:contact-ident', { // ADR 1169 P2
  owner: 'crm', description: 'The index from one normalized contact identifier (email, phone, loyalty, device, cookie or external id) to its contact id, per client (none for a not-assigned contact)', tenantKey: 'indexed', pii: ['key', 'value', 'contactId'], erasure: 'eraser', eraser: 'eraseCrmSubject', retention: { kind: 'permanent', reason: 'a derived index kept in step with its contact; a stale key is deleted on reindex and an erasure deletes the rows' },
  // ADR 1222 D9 — `deleteContact` removes the contact's identifier rows (`unindexContact`).
  references: [{ field: 'contactId', target: 'crm:contact', onDelete: 'cascade' }],
});

function indexKey(tenantId: string, type: string, normValue: string, orgId?: string): string {
  return `${tenantId}::${type}::${normValue}${orgId ? `::org::${orgId}` : ''}`;
}

/** The index row for one entry of `contact`, in the contact's own namespace. */
function indexRow(contact: IndexableContact, type: string, norm: string): IdentIndexRow {
  return { key: indexKey(contact.tenantId, type, norm, contact.orgId), tenantId: contact.tenantId, type, value: norm, contactId: contact.contactId, ...(contact.orgId ? { orgId: contact.orgId } : {}) };
}

/** A minimal contact shape the index needs (avoids importing the full Contact
 *  type + a cycle). */
export interface IndexableContact {
  tenantId: string;
  contactId: string;
  /** ADR 1256 — the contact's client; absent ⇒ not assigned. Picks the namespace. */
  orgId?: string;
  email?: string;
  identifiers?: ContactIdentifier[];
}

/** The full set of {type, normalizedValue} keys a contact should index under —
 *  the `email` field plus every entry in `identifiers[]`. */
function computeIndexEntries(contact: IndexableContact): { type: string; norm: string; raw: string }[] {
  const out: { type: string; norm: string; raw: string }[] = [];
  if (contact.email && contact.email.trim()) {
    out.push({ type: 'email', norm: normalizeIdentifierValue('email', contact.email), raw: contact.email });
  }
  for (const id of contact.identifiers ?? []) {
    if (!id.value || !id.value.trim()) continue;
    out.push({ type: id.type, norm: normalizeIdentifierValue(id.type, id.value), raw: id.value });
  }
  return out;
}

/**
 * Bring the index in line with a contact's current identifiers. Deletes keys the
 * contact no longer has and (re)points its current keys at `next.contactId`.
 * Idempotent; safe to call on every write. `prev` is the pre-write row (or null
 * on create) so stale keys are removed. A merge passes the survivor as `next` to
 * re-point the source's keys.
 */
export async function reindexContact(prev: IndexableContact | null, next: IndexableContact | null): Promise<void> {
  const tenantId = next?.tenantId ?? prev?.tenantId;
  if (!tenantId) return;
  // A contact moved between clients (ADR 1256 D5) has every key in a new namespace:
  // the old keys go, the new ones are written.
  const prevKeys = new Set((prev ? computeIndexEntries(prev) : []).map((e) => indexKey(prev!.tenantId, e.type, e.norm, prev!.orgId)));
  const nextRows = next ? computeIndexEntries(next).map((e) => indexRow(next, e.type, e.norm)) : [];
  const nextKeys = new Set(nextRows.map((r) => r.key));

  for (const k of prevKeys) {
    if (!nextKeys.has(k)) await identIndex.delete(k);
  }
  for (const row of nextRows) await identIndex.put(row);
}

/**
 * Write the entries `contact` should have and does not, for a contact whose writer died
 * between the row and its index. Insert-only: an entry another live contact holds is
 * left alone. Returns whether anything was written; the caller then re-reads the
 * contact and calls `dropOutdatedIndexEntries`.
 */
export async function fillMissingIndexEntries(contact: IndexableContact, isLive: (contactId: string) => Promise<boolean>): Promise<boolean> {
  let wrote = false;
  for (const e of computeIndexEntries(contact)) {
    const row = indexRow(contact, e.type, e.norm);
    const held = await identIndex.get(row.key);
    if (held && (held.contactId === contact.contactId || await isLive(held.contactId))) continue;
    if (await identIndex.compareAndSwap(held, row)) wrote = true;
  }
  return wrote;
}

/** Remove the entries that still name `contact` for identifiers it no longer has in
 *  `now` (`null`: it has none). An entry that names another contact is not touched. */
export async function dropOutdatedIndexEntries(contact: IndexableContact, now: IndexableContact | null): Promise<void> {
  const current = new Set((now ? computeIndexEntries(now) : []).map((e) => indexKey(now!.tenantId, e.type, e.norm, now!.orgId)));
  for (const e of computeIndexEntries(contact)) {
    const key = indexKey(contact.tenantId, e.type, e.norm, contact.orgId);
    if (current.has(key)) continue;
    const held = await identIndex.get(key);
    if (held?.contactId === contact.contactId) await identIndex.compareAndDelete(held);
  }
}

/** Drop every index entry a contact owns (hard delete of the contact). */
export async function unindexContact(contact: IndexableContact): Promise<void> {
  await reindexContact(contact, null);
}

/**
 * Resolve a contactId by any identifier WITHIN ONE NAMESPACE (O(1) point lookup):
 * `scope.orgId` names the client, absent means the not-assigned contacts (ADR 1256
 * D3). Returns null when unknown. Tenant-guarded. The caller MUST re-check the
 * resolved contact for a `mergedInto` tombstone and follow it (the index is
 * last-writer-wins and does not itself prune tombstones — the golden-record
 * resolver does). The scope is required so no caller reads one client's contact
 * by accident: a lookup for the person across clients is
 * `resolveContactIdsByIdentifier`.
 */
export async function resolveContactIdByIdentifier(tenantId: string, type: string, value: string, scope: { orgId?: string }): Promise<string | null> {
  if (!tenantId || !isIdentifierType(type)) return null;
  const norm = normalizeIdentifierValue(type, value);
  if (!norm) return null;
  const row = await identIndex.get(indexKey(tenantId, type, norm, scope.orgId || undefined));
  return row && row.tenantId === tenantId ? row.contactId : null;
}

/**
 * ADR 1256 D3/D6 — every contact the identifier names, in every namespace: the
 * not-assigned contact first, then each client's in key order. For what belongs to
 * the person across the workspace (erasure, suppression, consent refusals, an
 * inbound STOP), never to pick one contact to write to. One prefix read, then an
 * exact match on the stored value, so `a@b.co` never returns `a@b.com`'s contact.
 */
export async function resolveContactIdsByIdentifier(tenantId: string, type: string, value: string): Promise<string[]> {
  if (!tenantId || !isIdentifierType(type)) return [];
  const norm = normalizeIdentifierValue(type, value);
  if (!norm) return [];
  const base = indexKey(tenantId, type, norm);
  // The prefix also returns LONGER values (`a@b.co` reads `a@b.com`'s rows). The key
  // decides: a row is this value's only when its key is this value's key in its own
  // client (the key carries the type and the value, so they need no second check).
  const rows = (await identIndex.listByPrefix(base))
    .filter((r) => r.tenantId === tenantId && (r.key === base || r.key === indexKey(tenantId, type, norm, r.orgId)))
    .sort((a, b) => (a.key === base ? -1 : b.key === base ? 1 : a.key.localeCompare(b.key)));
  return [...new Set(rows.map((r) => r.contactId))];
}

/** Merge two identifier lists, de-duplicating by (type, normalizedValue); the
 *  survivor's entry wins on collision (keeps its `source`/`verifiedAt`). */
export function unionIdentifiers(survivor: ContactIdentifier[] | undefined, source: ContactIdentifier[] | undefined): ContactIdentifier[] {
  const seen = new Map<string, ContactIdentifier>();
  for (const id of survivor ?? []) seen.set(`${id.type}::${normalizeIdentifierValue(id.type, id.value)}`, id);
  for (const id of source ?? []) {
    const k = `${id.type}::${normalizeIdentifierValue(id.type, id.value)}`;
    if (!seen.has(k)) seen.set(k, id);
  }
  return [...seen.values()];
}

/** Validate + normalize a caller-supplied identifier for storage. Throws
 *  `validation_error` on an unknown type or empty value. */
export function validateIdentifier(input: { type: string; value: string; source?: string; verifiedAt?: string }): ContactIdentifier {
  if (!isIdentifierType(input.type)) {
    throw new OpenwopError('validation_error', `Unknown identifier type '${input.type}'.`, 400, { type: input.type });
  }
  const value = (input.value ?? '').trim();
  if (!value) throw new OpenwopError('validation_error', 'Identifier value is required.', 400, {});
  const out: ContactIdentifier = { type: input.type, value, source: input.source?.trim() || 'manual' };
  if (input.verifiedAt) out.verifiedAt = input.verifiedAt;
  return out;
}
