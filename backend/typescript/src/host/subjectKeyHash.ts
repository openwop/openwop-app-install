/**
 * Core-shrink S9 (ADR 1241 Wave 0) — the pseudonymous subject reference, moved
 * to host from `features/consent/consentService.ts` (which re-exports it) because
 * core callers (`routes/account.ts`) need it in builds without consent. The
 * implementation is byte-identical.
 */
import { createHash } from 'node:crypto';

/** Pseudonymous subject reference for audit rows — TENANT-SALTED exactly
 *  like the subjectKeyHash pattern in consent (review F3: an unsalted hash split
 *  the subject's audit trail from its consent-change rows AND made identical
 *  keys linkable across tenants in the host-global stream). Never the raw key. */
export function hashSubjectKey(tenantId: string, subjectKey: string): string {
  return createHash('sha256').update(`${tenantId}:${subjectKey}`).digest('hex').slice(0, 16);
}
