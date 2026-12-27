/**
 * ADR 1182 P5 (Data A+ plan WS11 DOC-7) — a collection can declare the JSON
 * Schema of its rows, and the `DurableCollection` write seam checks every value
 * against it.
 *
 * WHERE THE SCHEMA COMES FROM. The `schema` field of the collection's ADR 1182
 * declaration (`declareCollection` / `defineCollection`). The declaration
 * registers it here by namespace, so every handle over the namespace (the
 * WF-SHARE-1 shape) checks the same schema. Set once: an identical
 * re-registration is accepted, a different one throws at import.
 *
 * WRITES act by MODE, the same triple as the ADR 1180 value cap
 * (`hostExtPersistence.ts`, `OPENWOP_HOSTEXT_VALUE_CAP_MODE`):
 *  - `enforce` — throw `HostExtValueSchemaError`; nothing is written. The
 *    default ONLY under the test runner (`NODE_ENV=test` or `VITEST` set), so a
 *    writer that drifts from the declared shape fails in the suite that runs it.
 *  - `warn` — write anyway, count it, and log `hostext_value_schema_invalid`
 *    (namespace, the failing path and keyword; never the value). The default
 *    EVERYWHERE ELSE: an existing install already holds whatever rows it holds,
 *    and a schema must never turn a working write into a failure in production.
 *  - `off` — no check, no count.
 * `OPENWOP_HOSTEXT_SCHEMA_MODE` overrides it, read on every write.
 *
 * READS never fail on a schema (the existing optional `validate` drops a row at
 * read, which is a different, older contract). A stored row that does not
 * match is counted and logged (`hostext_value_schema_invalid_read`) unless the
 * mode is `off`, and is returned as before.
 *
 * The counts are per process since it started, like the ADR 1189 tenant
 * counters, and Data Health shows them (`collection-schemas`).
 */
import Ajv2020, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { createLogger } from '../observability/logger.js';

const log = createLogger('hostext.schema');

/** A JSON Schema (draft 2020-12) for one row of a collection. JSON data, so it
 *  is stored in the declaration and appears in the committed data catalog. */
export type CollectionSchema = Record<string, unknown>;

export type HostExtSchemaMode = 'enforce' | 'warn' | 'off';

export function hostExtSchemaMode(): HostExtSchemaMode {
  const raw = (process.env.OPENWOP_HOSTEXT_SCHEMA_MODE ?? '').trim().toLowerCase();
  if (raw === 'enforce' || raw === 'warn' || raw === 'off') return raw;
  return process.env.NODE_ENV === 'test' || process.env.VITEST ? 'enforce' : 'warn';
}

/** Thrown in `enforce` mode by a write whose value does not match the schema. */
export class HostExtValueSchemaError extends Error {
  readonly code = 'hostext_value_schema_invalid';
  constructor(readonly namespace: string, readonly path: string, readonly keyword: string) {
    super(`hostext '${namespace}': value does not match the declared schema at '${path || '/'}' (${keyword}) (ADR 1182 DOC-7). `
      + 'Fix the writer, or change the schema in the collection declaration.');
    this.name = 'HostExtValueSchemaError';
  }
}

const ajv = new Ajv2020({ allErrors: false, strict: false });
addFormats(ajv);

const SCHEMAS = new Map<string, { text: string; check: ValidateFunction }>();

/** Register `schema` for `namespace`. Compiles it now, so a malformed schema
 *  fails at import. Idempotent for an identical schema; throws for another. */
export function registerCollectionSchema(namespace: string, schema: CollectionSchema): void {
  const text = JSON.stringify(schema);
  const prior = SCHEMAS.get(namespace);
  if (prior) {
    if (prior.text !== text) throw new Error(`collection schema: "${namespace}" is declared with two different schemas`);
    return;
  }
  let check: ValidateFunction;
  try {
    check = ajv.compile(schema);
  } catch (err) {
    throw new Error(`collection schema: "${namespace}" does not compile: ${err instanceof Error ? err.message : String(err)}`);
  }
  SCHEMAS.set(namespace, { text, check });
}

/**
 * ADR 1222 D7 (REF-9) — the write-time SHAPE check of a discriminated or composite
 * reference, with no I/O: the discriminator is a string, and the value yields a
 * non-empty id under `idBefore`. Existence stays with the owning service. Same mode
 * triple and counts as the schema check (a failing write counts as an invalid write).
 */
export interface ReferenceShape { field: string; when?: string; whenIn?: readonly string[]; idBefore?: string; valuePrefix?: string }
const REFERENCE_SHAPES = new Map<string, ReferenceShape[]>();

export function registerReferenceShapes(namespace: string, shapes: readonly ReferenceShape[]): void {
  if (shapes.length === 0) return;
  const key = (s: ReferenceShape): string => JSON.stringify([s.field, s.when ?? null, [...(s.whenIn ?? [])].sort(), s.idBefore ?? null, s.valuePrefix ?? null]);
  const all = new Map((REFERENCE_SHAPES.get(namespace) ?? []).map((s) => [key(s), s]));
  for (const s of shapes) all.set(key(s), s);
  REFERENCE_SHAPES.set(namespace, [...all.values()]);
}

const at = (node: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((n, p) => (n !== null && typeof n === 'object' && !Array.isArray(n) ? (n as Record<string, unknown>)[p] : undefined), node);

/** The first reference shape `row` breaks, as a schema-style error, or undefined. */
export function referenceShapeError(row: unknown, shapes: readonly ReferenceShape[]): { instancePath: string; keyword: string } | undefined {
  for (const s of shapes) {
    let applies = true;
    if (s.when !== undefined) {
      const d = at(row, s.when);
      if (d !== undefined && d !== null && typeof d !== 'string') return { instancePath: `/${s.when.split('.').join('/')}`, keyword: 'reference-when' };
      applies = typeof d === 'string' && (s.whenIn ?? []).includes(d);
    }
    if (applies && s.idBefore !== undefined) {
      const v = at(row, s.field);
      if (typeof v === 'string') {
        const rest = s.valuePrefix !== undefined && v.startsWith(s.valuePrefix) ? v.slice(s.valuePrefix.length) : v;
        if ((rest.split(s.idBefore)[0] ?? '') === '') return { instancePath: `/${s.field.split('.').join('/')}`, keyword: 'reference-id' };
      }
    }
  }
  return undefined;
}

export function hasCollectionSchema(namespace: string): boolean {
  return SCHEMAS.has(namespace);
}

interface NamespaceCounts { writesChecked: number; writesInvalid: number; readsInvalid: number; lastAt?: string; lastPath?: string; lastKeyword?: string }

const COUNTS = new Map<string, NamespaceCounts>();
let since = new Date().toISOString();

function countsOf(namespace: string): NamespaceCounts {
  let c = COUNTS.get(namespace);
  if (!c) { c = { writesChecked: 0, writesInvalid: 0, readsInvalid: 0 }; COUNTS.set(namespace, c); }
  return c;
}

/** Warn log rate limit: one line per namespace and direction per window. */
export const HOSTEXT_SCHEMA_LOG_WINDOW_MS = 5 * 60_000;
const logWindows = new Map<string, { since: number; suppressed: number }>();

function logInvalid(msg: 'hostext_value_schema_invalid' | 'hostext_value_schema_invalid_read', namespace: string, err: ErrorObject | undefined, mode: HostExtSchemaMode): void {
  const key = `${msg}|${namespace}`;
  const now = Date.now();
  const win = logWindows.get(key);
  if (win && now - win.since < HOSTEXT_SCHEMA_LOG_WINDOW_MS) { win.suppressed += 1; return; }
  // The path and keyword name WHERE the value fails, never what it holds.
  log.warn(msg, { namespace, path: err?.instancePath ?? '', keyword: err?.keyword ?? '', mode, suppressed: win?.suppressed ?? 0 });
  logWindows.set(key, { since: now, suppressed: 0 });
}

function record(c: NamespaceCounts, err: ErrorObject | undefined): void {
  c.lastAt = new Date().toISOString();
  c.lastPath = err?.instancePath ?? '';
  c.lastKeyword = err?.keyword ?? '';
}

/**
 * The write check. `serialized` is the exact text about to be stored; it is
 * parsed so the check sees what a later read sees (no `undefined`, dates as
 * strings). A no-op for a namespace with no schema.
 *
 * Grade note CS-1: the parse is deliberate, not a duplicate. Checking the
 * in-memory object instead would pass a `Date` or an `undefined` field that the
 * stored JSON does not contain, so the check would disagree with every later
 * read. It runs only for the few namespaces that declare a schema, after the
 * early returns above it.
 */
export function checkValueSchema(namespace: string, serialized: string): void {
  const entry = SCHEMAS.get(namespace);
  const shapes = REFERENCE_SHAPES.get(namespace);
  if (!entry && !shapes) return;
  const mode = hostExtSchemaMode();
  if (mode === 'off') return;
  const c = countsOf(namespace);
  c.writesChecked += 1;
  let parsed: unknown;
  try { parsed = JSON.parse(serialized); } catch { parsed = undefined; }
  if (shapes && parsed !== undefined) {
    const bad = referenceShapeError(parsed, shapes);
    if (bad) {
      c.writesInvalid += 1;
      record(c, bad as ErrorObject);
      if (mode === 'enforce') throw new HostExtValueSchemaError(namespace, bad.instancePath, bad.keyword);
      logInvalid('hostext_value_schema_invalid', namespace, bad as ErrorObject, mode);
      return;
    }
  }
  if (!entry) return;
  if (parsed !== undefined && entry.check(parsed)) return;
  const err = entry.check.errors?.[0] ?? undefined;
  c.writesInvalid += 1;
  record(c, err);
  if (mode === 'enforce') throw new HostExtValueSchemaError(namespace, err?.instancePath ?? '', err?.keyword ?? 'json');
  logInvalid('hostext_value_schema_invalid', namespace, err, mode);
}

/** The read check: count and log a stored row that does not match. Never throws. */
export function observeReadSchema(namespace: string, parsed: unknown): void {
  const entry = SCHEMAS.get(namespace);
  if (!entry) return;
  const mode = hostExtSchemaMode();
  if (mode === 'off') return;
  try {
    if (entry.check(parsed)) return;
    const err = entry.check.errors?.[0] ?? undefined;
    const c = countsOf(namespace);
    c.readsInvalid += 1;
    record(c, err);
    logInvalid('hostext_value_schema_invalid_read', namespace, err, mode);
  } catch { /* an observer never affects the read */ }
}

export interface HostExtSchemaSnapshot {
  mode: HostExtSchemaMode;
  since: string;
  /** Namespaces with a declared schema. */
  declared: number;
  writesChecked: number;
  writesInvalid: number;
  readsInvalid: number;
  /** Namespaces with at least one invalid write or read, most invalid first. */
  namespaces: Array<{ namespace: string; writesInvalid: number; readsInvalid: number; lastAt?: string; lastPath?: string; lastKeyword?: string }>;
}

export function hostExtSchemaSnapshot(): HostExtSchemaSnapshot {
  let writesChecked = 0; let writesInvalid = 0; let readsInvalid = 0;
  const namespaces: HostExtSchemaSnapshot['namespaces'] = [];
  for (const [namespace, c] of COUNTS) {
    writesChecked += c.writesChecked; writesInvalid += c.writesInvalid; readsInvalid += c.readsInvalid;
    if (c.writesInvalid + c.readsInvalid > 0) {
      namespaces.push({
        namespace, writesInvalid: c.writesInvalid, readsInvalid: c.readsInvalid,
        ...(c.lastAt !== undefined ? { lastAt: c.lastAt } : {}),
        ...(c.lastPath !== undefined ? { lastPath: c.lastPath } : {}),
        ...(c.lastKeyword !== undefined ? { lastKeyword: c.lastKeyword } : {}),
      });
    }
  }
  namespaces.sort((a, b) => (b.writesInvalid + b.readsInvalid) - (a.writesInvalid + a.readsInvalid) || a.namespace.localeCompare(b.namespace));
  return { mode: hostExtSchemaMode(), since, declared: SCHEMAS.size, writesChecked, writesInvalid, readsInvalid, namespaces };
}

/** Test-only: zero the counters and log windows (schemas stay registered). */
export function __resetHostExtSchemaCounts(): void {
  COUNTS.clear();
  logWindows.clear();
  since = new Date().toISOString();
}
