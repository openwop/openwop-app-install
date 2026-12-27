import { isSamePerson, type DeciderIdentity } from '../../../host/approvalIdentity.js';
import { subjectKeyForms } from '../../../host/subjectErasureRedaction.js';

/** ADR 1034 D8 — do two subject spellings name the same person? `subjectKeyForms` covers
 *  the raw id, the `user:` scope and the `user:user:` double prefix; it never bridges a
 *  user to an IdP principal (principals are not issuer-qualified), so every form it
 *  matches is the SAME person — safe on the refuse paths (self-approval, self-pay) and on
 *  the visibility paths (own statements, own plan) alike. */
export function sameSubject(a: string, b: string): boolean {
  return subjectKeyForms(a).forms.has(b) || subjectKeyForms(b).forms.has(a);
}

/** ADR 1355 — REFUSE direction: is the person approving or releasing this payout the
 *  one being paid, under any id they are known by (a key they issued included)? */
export async function isPayee(tenantId: string, decider: DeciderIdentity, payee: string): Promise<boolean> {
  return decider.refuseIds.some((id) => sameSubject(payee, id)) || isSamePerson(tenantId, decider, payee);
}
