/**
 * The DSAR erasure fan-out's logger, with every subject identifier HASHED.
 *
 * A data-subject erasure is the one request whose whole purpose is to make a
 * person's identifier go away, and its failure paths logged that identifier raw:
 * `subject_key_resolver_failed` (the requested key and each resolved `input`),
 * `subject_eraser_failed` / `subject_eraser_timeout` (`subjectKey`,
 * `resolvedKey`), `subject_erasure_incomplete` and `subject_erasure_zero_rows`.
 * Log sinks keep lines far longer than the erasure takes, so each failed DSAR
 * re-recorded the key it was erasing.
 *
 * Wrapping the logger, rather than editing each call site, means a future log
 * line in `subjectErasure.ts` cannot reintroduce the raw key by naming a field
 * `subjectKey`. The hash is `dsarSubjectHash(tenantId, key)`, the same reference
 * the DSAR request log and the consent governance decision carry, so an operator
 * can still join a failure to its request.
 *
 * Fields hashed when the line also carries a string `tenantId`:
 *   subjectKey → subjectHash, resolvedKey → resolvedKeyHash, input → inputHash.
 * Without a `tenantId` there is nothing to salt with, so the field is dropped
 * (`<field>Redacted: true`) rather than written raw.
 */
import type { LogFields, Logger } from '../observability/logger.js';
import { dsarSubjectHash } from './dsarSubjectHash.js';

const HASHED_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['subjectKey', 'subjectHash'],
  ['resolvedKey', 'resolvedKeyHash'],
  ['input', 'inputHash'],
];

/** Pure: the fields with every subject identifier hashed (or dropped). */
export function hashErasureLogFields(fields: LogFields | undefined): LogFields | undefined {
  if (!fields) return fields;
  const tenantId = typeof fields.tenantId === 'string' ? fields.tenantId : undefined;
  let out: LogFields | undefined;
  for (const [from, to] of HASHED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(fields, from)) continue;
    out ??= { ...fields };
    const value = out[from];
    delete out[from];
    if (typeof value === 'string' && tenantId !== undefined) out[to] = dsarSubjectHash(tenantId, value);
    else if (value !== undefined) out[`${from}Redacted`] = true;
  }
  return out ?? fields;
}

/** Wrap a logger so every line it writes passes through `hashErasureLogFields`. */
export function subjectHashingLogger(inner: Logger): Logger {
  return {
    debug: (msg, fields) => inner.debug(msg, hashErasureLogFields(fields)),
    info: (msg, fields) => inner.info(msg, hashErasureLogFields(fields)),
    warn: (msg, fields) => inner.warn(msg, hashErasureLogFields(fields)),
    error: (msg, fields) => inner.error(msg, hashErasureLogFields(fields)),
    child: (component) => subjectHashingLogger(inner.child(component)),
  };
}
