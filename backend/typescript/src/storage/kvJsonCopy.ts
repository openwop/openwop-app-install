/**
 * ADR 1180 P7 (D5, DOC-10) — when a `host_ext_kv` value gets a JSONB copy.
 *
 * Postgres writes `v_json` beside the TEXT `v` on every write that sets `v`, but
 * only for a value that is JSON Postgres will accept. Raw `kvSet` callers may
 * store any string, and a write must never fail because of the copy, so:
 *
 *  1. {@link kvJsonCopyEligible} decides in Node, once per write, with one
 *     `JSON.parse` of the text that is already serialised (no second
 *     `JSON.stringify`). It also refuses the two escapes `JSON.parse` accepts and
 *     `jsonb` rejects: `\u0000` (22P05) and an unpaired surrogate escape
 *     (22P02). `JSON.stringify` never emits a PAIRED surrogate escape, so every
 *     surrogate escape is refused rather than paired up (a refused copy is NULL,
 *     never wrong).
 *  2. The adapter binds a boolean, not a second copy of the text
 *     (`(CASE WHEN $f::boolean THEN $v::text END)::jsonb`), so the value
 *     crosses the wire once.
 *  3. If Postgres still refuses the cast ({@link isJsonbRefusal}: a number
 *     outside `numeric`'s range, a non-UTF-8 database), the statement failed as
 *     a whole and wrote nothing; the adapter runs it again with the flag off.
 *     Inside the tenant fold's transaction the refusal aborts the transaction,
 *     so the fold rolls back and runs again without that key's copy.
 *
 * A value larger than {@link kvJsonCopyMaxBytes} (`OPENWOP_KV_JSON_COPY_MAX_BYTES`,
 * default 256 KiB) gets no copy: a JSON row is stored twice and logged to WAL
 * twice, and the large ones are where that costs most (ADR 1180 D5 cost).
 *
 * NULL is always a correct `v_json`: it means "no copy", and the reads that
 * will use the column (a later phase) fall back to `v` for it. A WRONG copy is
 * never correct, which is why every write that sets `v` also sets `v_json`, and
 * why mig 56's trigger clears the copy when an old binary sets `v` alone.
 */
import { createLogger } from '../observability/logger.js';

const SURROGATE_OR_NUL_ESCAPE = /\\u(?:0000|[dD][89a-fA-F][0-9a-fA-F]{2})/;

/** KVJ-6 — {@link SURROGATE_OR_NUL_ESCAPE} as a Postgres ARE (bound as a
 *  parameter, never interpolated): `\\` is a literal backslash there, as `\u`
 *  alone would be a Unicode escape. `kvCountWithoutJsonCopy` leaves these rows
 *  out, because the writers' rule refuses them for good. */
export const KV_JSON_COPY_REFUSED_ESCAPE_SQL = '\\\\u(0000|[dD][89a-fA-F][0-9a-fA-F]{2})';

const log = createLogger('storage.kv-json-copy');

/**
 * ADR 1180 grade fix W3WF-4 — namespaces whose values feed a content hash or a
 * replayed definition. They ALWAYS read the TEXT `v`, never `v_json`: `jsonb`
 * reorders keys, drops duplicate keys and normalises numbers, so a `v_json`
 * read would change the bytes ADR 0473's `expectedDefinitionHash` and revision
 * replay hash. Key prefixes, exactly as stored in `host_ext_kv.k`.
 * `test/adr1180-kv-json-copy-read-guard.test.ts` refuses any `v_json` read in
 * `src/` today, and pins this list.
 */
export const KV_JSON_COPY_NEVER_READ_PREFIXES: readonly string[] = Object.freeze([
  'wfreg:',
  'hostext:workflow:revision:',
]);

/** Whether a later read phase may serve `key` from `v_json`. False for every
 *  key under {@link KV_JSON_COPY_NEVER_READ_PREFIXES}; the read phase must call
 *  this and fall back to `v`. */
export function kvJsonCopyReadable(key: string): boolean {
  return !KV_JSON_COPY_NEVER_READ_PREFIXES.some((p) => key.startsWith(p));
}

/** Default for {@link kvJsonCopyMaxBytes}: 256 KiB, the size the host's other
 *  stored-value caps use. */
export const KV_JSON_COPY_DEFAULT_MAX_BYTES = 256 * 1024;

/** The largest value (UTF-8 bytes, as Postgres `octet_length(v)` counts them)
 *  that gets a copy. `OPENWOP_KV_JSON_COPY_MAX_BYTES`; a value that is not a
 *  non-negative integer falls back to the default. `0` turns the copy off. */
export function kvJsonCopyMaxBytes(): number {
  const raw = process.env.OPENWOP_KV_JSON_COPY_MAX_BYTES;
  if (raw === undefined || raw.trim() === '') return KV_JSON_COPY_DEFAULT_MAX_BYTES;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : KV_JSON_COPY_DEFAULT_MAX_BYTES;
}

/** Whether `v` is within the copy's size cap. The UTF-8 length is computed only
 *  when the UTF-16 length cannot decide (a UTF-8 byte count is between 1x and
 *  3x the UTF-16 length). */
export function kvJsonCopyWithinCap(v: string, maxBytes: number = kvJsonCopyMaxBytes()): boolean {
  if (v.length > maxBytes) return false;
  if (v.length * 3 <= maxBytes) return true;
  return Buffer.byteLength(v, 'utf8') <= maxBytes;
}

/** Whether `v` should get a JSONB copy: it is within the size cap, parses as
 *  JSON and carries no escape `jsonb` is known to reject. */
export function kvJsonCopyEligible(v: string, maxBytes: number = kvJsonCopyMaxBytes()): boolean {
  if (v.length === 0) return false;
  if (!kvJsonCopyWithinCap(v, maxBytes)) return false;
  // An escaped backslash before `u0000` is a false positive here, which only
  // costs that row its copy.
  if (v.includes('\\u') && SURROGATE_OR_NUL_ESCAPE.test(v)) return false;
  try {
    JSON.parse(v);
    return true;
  } catch {
    return false;
  }
}

/** SQLSTATEs a `::jsonb` cast of a `JSON.parse`-valid text can still raise:
 *  22P02 invalid_text_representation, 22P05 untranslatable_character,
 *  22003 numeric_value_out_of_range, 54000 program_limit_exceeded (a jsonb
 *  value over its size limits), 54001 statement_too_complex (nesting deeper
 *  than the stack allows).
 *
 *  Deliberately NOT every error. A refusal is retried, and the retry is safe
 *  only because these codes mean the statement wrote nothing. After an error
 *  whose outcome is unknown (a connection lost after COMMIT was sent), a
 *  retried CAS would find its own swap already landed and report it as lost. */
const JSONB_REFUSAL_CODES: ReadonlySet<string> = new Set(['22P02', '22P05', '22003', '54000', '54001']);

/** Whether `err` is Postgres refusing a `jsonb` cast (see the module doc). */
export function isJsonbRefusal(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' && JSONB_REFUSAL_CODES.has(code);
}

/** Run a write with the JSONB copy when `v` is eligible, and once more without
 *  it if Postgres refuses the cast. `run(false)` must write `v_json = NULL`.
 *  Only for a single statement outside a transaction (a failed statement there
 *  wrote nothing); inside one the refusal aborts the transaction (the tenant
 *  fold re-runs it instead, `FoldKvJsonCopyRefused`). */
export async function withKvJsonCopy<T>(v: string, run: (copy: boolean) => Promise<T>): Promise<T> {
  if (!kvJsonCopyEligible(v)) return run(false);
  try {
    return await run(true);
  } catch (err) {
    if (!isJsonbRefusal(err)) throw err;
    // KVJ-4 — say so, with the SQLSTATE and the size only: never the key (it
    // can carry a tenant or user id) and never the value.
    logKvJsonCopyRefused(err, v);
    return run(false);
  }
}

/** KVJ-4 — one `kv_json_copy_refused` line: the SQLSTATE and the value's UTF-8
 *  size, nothing else. Exported for the fold's retry path and for tests. */
export function logKvJsonCopyRefused(err: unknown, v: string): void {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  log.warn('kv_json_copy_refused', { code: typeof code === 'string' ? code : 'unknown', bytes: Buffer.byteLength(v, 'utf8') });
}
