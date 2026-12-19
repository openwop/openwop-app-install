import { createHash } from 'node:crypto';

/** Same derivation as the consent feature's `hashSubjectKey`, so a log row and a
 *  governance decision for one request carry the same subject reference.
 *  Its own module so the erasure fan-out can log it without importing the DSAR
 *  request log (which imports the fan-out). */
export function dsarSubjectHash(tenantId: string, subjectKey: string): string {
  return createHash('sha256').update(`${tenantId}:${subjectKey}`).digest('hex').slice(0, 16);
}
