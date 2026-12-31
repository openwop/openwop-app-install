/**
 * ADR 1221 D1. A file of its own that imports nothing: stores call this as they load, and the
 * sweep (`retentionClassSweep.ts`) reaches some of those stores through its own imports, so the
 * set must exist before either.
 */
/** D1 — the namespaces where a plain delete of an expired row leaves nothing behind.
 *  The sweep deletes only in these. A namespace whose row points at content outside kv
 *  (blobs, companion rows, subject pointers: `analytics:replay`, media) needs an expiry
 *  handler, which this phase does not build; such a namespace is reported
 *  `needsExpiryHandler` and never swept, even when covered (review of #7484). An owner
 *  declares one here only after checking its rows hold no outside reference. */
const PLAIN_EXPIRY = new Set<string>();
export function declarePlainClassExpiry(ns: string): void { PLAIN_EXPIRY.add(ns); }
export const isPlainClassExpiry = (ns: string): boolean => PLAIN_EXPIRY.has(ns);
