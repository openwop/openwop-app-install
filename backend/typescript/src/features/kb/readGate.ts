/**
 * ADR 1285 (Campaign Studio KNO-13) — who may read a restricted knowledge collection or
 * document, and which documents a brand's grounding may use.
 *
 * ── Restriction (D1) ──
 * A row with `restrictedTo` (role ids; an empty list = owners and admins only) is read
 * only by a PERSON in the org whose effective roles (`resolveEffectiveAccess`: direct
 * and group roles) include `owner` or `admin`, whose basis is the tenant owner, or who
 * holds one of the listed roles. Absent `restrictedTo` ⇒ unrestricted (today's rule).
 *
 * The person is `SubjectCaller.subject` and nothing else:
 *  - no subject (a schedule-fired or webhook run, an omitted caller) ⇒ restricted rows
 *    are refused — the user's decision 2026-12-21: a run with no person reads only
 *    unrestricted documents;
 *  - `preAuthorized` answers a different question (a membership door already checked
 *    its subject) and never stands in for a role;
 *  - the KB's own maintenance lane (re-embedding, reindex: it rebuilds vectors and
 *    returns no text) is the one exception, recognised by passing `maintenance`.
 *
 * ── Brands (D3) ──
 * A document's effective brands are its own, else its collection's, else none
 * (untagged). A retrieval for a brand uses documents of that brand and untagged ones,
 * never another brand's. Brand narrows grounding; it never hides a document from a
 * person (that is the restriction's job).
 */
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import type { SubjectCaller } from '../../host/subjectAccess.js';

export interface Restrictable { restrictedTo?: string[] }
export interface Brandable { brands?: string[] }

/** Roles that read every restricted row, and so are never listed in `restrictedTo`. */
export const ALWAYS_READ_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);
/** Bounds on the two lists. */
export const ACCESS_LIMITS = { roles: 20, brands: 20, idLength: 128 } as const;

export interface KbReadGate {
  /** Reads every restricted row (an owner, an admin, the tenant owner, maintenance). */
  readonly all: boolean;
  allows(row: Restrictable | null | undefined): boolean;
}

function gateFor(all: boolean, roles: ReadonlySet<string>): KbReadGate {
  return {
    all,
    allows(row) {
      if (!row || row.restrictedTo === undefined) return true;
      if (all) return true;
      return row.restrictedTo.some((r) => roles.has(r));
    },
  };
}

/** The gate for a caller with no person: unrestricted rows only. */
export const NO_PERSON_GATE: KbReadGate = gateFor(false, new Set());
/** The KB maintenance lane's gate: it rebuilds what it already stores. */
export const MAINTENANCE_GATE: KbReadGate = gateFor(true, new Set());

/**
 * Resolve the gate for one call. Cheap to call when nothing is restricted: callers
 * resolve it only once a restricted row is in play.
 */
export async function kbReadGate(tenantId: string, orgId: string, caller: SubjectCaller | undefined, maintenance = false): Promise<KbReadGate> {
  if (maintenance) return MAINTENANCE_GATE;
  const subject = caller?.subject;
  if (!subject) return NO_PERSON_GATE;
  const access = await resolveEffectiveAccess(tenantId, { subject, orgId }).catch(() => null);
  if (!access || access.basis === 'none') return NO_PERSON_GATE;
  const roles = new Set<string>(access.roles);
  const all = access.basis === 'tenant-owner' || [...ALWAYS_READ_ROLES].some((r) => roles.has(r));
  return gateFor(all, roles);
}

/** A document's effective brands: its own, else its collection's, else none. */
export function effectiveBrands(doc: Brandable, col: Brandable | null | undefined): readonly string[] {
  if (doc.brands && doc.brands.length > 0) return doc.brands;
  if (col?.brands && col.brands.length > 0) return col.brands;
  return [];
}

/** May grounding for `brandId` use this document? Untagged ⇒ yes; tagged ⇒ only its brands. */
export function brandAllows(doc: Brandable, col: Brandable | null | undefined, brandId: string | undefined): boolean {
  if (!brandId) return true;
  const brands = effectiveBrands(doc, col);
  return brands.length === 0 || brands.includes(brandId);
}

export class AccessInputError extends Error {
  constructor(readonly field: 'restrictedTo' | 'brands', readonly reason: 'shape' | 'too_many' | 'unknown' | 'implied', readonly value?: string) {
    super(`${field}: ${reason}${value ? ` (${value})` : ''}`);
    this.name = 'AccessInputError';
  }
}

function idList(raw: unknown, field: 'restrictedTo' | 'brands', max: number): string[] {
  if (!Array.isArray(raw)) throw new AccessInputError(field, 'shape');
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string') throw new AccessInputError(field, 'shape');
    const id = v.trim();
    if (!id || id.length > ACCESS_LIMITS.idLength) throw new AccessInputError(field, 'shape');
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > max) throw new AccessInputError(field, 'too_many');
  return out;
}

/**
 * `null` clears the restriction. A list must name roles that exist in the org
 * (`known`); `owner` and `admin` always read, so naming them is refused rather than
 * silently dropped (the screen never offers them).
 */
export function parseRestrictedTo(raw: unknown, known: ReadonlySet<string>): string[] | null {
  if (raw === null) return null;
  const ids = idList(raw, 'restrictedTo', ACCESS_LIMITS.roles);
  for (const id of ids) {
    if (ALWAYS_READ_ROLES.has(id)) throw new AccessInputError('restrictedTo', 'implied', id);
    if (!known.has(id)) throw new AccessInputError('restrictedTo', 'unknown', id);
  }
  return ids;
}

/** `null` or `[]` clears the brands. Each id must be one of the org's brands. */
export function parseBrands(raw: unknown, known: ReadonlySet<string>): string[] | null {
  if (raw === null) return null;
  const ids = idList(raw, 'brands', ACCESS_LIMITS.brands);
  for (const id of ids) if (!known.has(id)) throw new AccessInputError('brands', 'unknown', id);
  return ids.length ? ids : null;
}
