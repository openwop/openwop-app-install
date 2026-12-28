/**
 * Separation of duties for approval kinds (ADR 0905 D3, hoisted from
 * `features/cms/contentApproval.ts`, ADR 0859 D4 / ADR 0845 D5).
 *
 * The submitter may not approve their own submission while someone else can. A sole
 * approver is never locked out (a one-admin workspace is the default state). A row with
 * no recorded submitter is allowed and logged: refusing would count every approver as
 * "distinct" and strand the review. An identity that cannot be canonicalised (an
 * unresolvable delegated key) is treated as the submitter: fail closed.
 *
 * Kind-specific questions stay with the kind: whether the check applies at all (its
 * kind, its status, whether its gate is in force) and WHO else could approve. This
 * module owns only the identity comparison, so two kinds cannot drift on it.
 */
import { canonicalDecider, issuerOfStoredKey } from './delegatedSubject.js';
import { isAnyOfThem, type DeciderIdentity } from './approvalIdentity.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.approvalSelfCheck');

export interface SelfApprovalQuestion {
  tenantId: string;
  approvalId: string;
  /** ADR 1355 — who is deciding. Required: a lane cannot pass a bare id. */
  decider: DeciderIdentity;
  /** Everyone who submitted (and, for CMS, caused an actorless submit). */
  submitters: readonly string[];
  /** Is there an approver who is neither `decider` nor any of `exclude`? */
  otherApproverExists: (decider: string, exclude: string[]) => Promise<boolean>;
  /** Log prefix, e.g. `cms_review` / `email_review`. */
  logTag: string;
}

/** `own_second_row`: the only other approver is a second membership of the decider's
 *  own, left from before they signed in for good. Still refused (ADR 1355). */
export type SelfApprovalVerdict = 'allowed' | 'other_approver' | 'own_second_row';

export async function selfApprovalVerdict(q: SelfApprovalQuestion): Promise<SelfApprovalVerdict> {
  if (q.submitters.length === 0) {
    log.warn(`${q.logTag}_unbound_submitter`, { tenantId: q.tenantId, approvalId: q.approvalId });
    return 'allowed';
  }
  // REFUSE direction: every id the decider is known by.
  if (!(await isAnyOfThem(q.tenantId, q.decider, q.submitters))) return 'allowed';
  // "Someone else can approve" means someone who is neither the decider nor ANY
  // submitter (code grade CMSA2CD-3): two approvers who both submitted must not each be
  // refused for the other. Unresolvable submitters are excluded in their raw form.
  // Leaving someone out here EXEMPTS the decider, so it is a grant: only the ids on
  // their own request (ADR 1355 D2), never the wide set. A stored key is read as the
  // refusal above reads it, dead or alive: its issuer is refused either way, so they are
  // nobody else's "someone else".
  const submitters = await Promise.all(q.submitters.map(async (s) => (await issuerOfStoredKey(q.tenantId, s)) ?? s));
  const self = (await canonicalDecider(q.tenantId, q.decider.ref)) ?? q.decider.ref;
  const exclude = [...new Set([...submitters, ...q.decider.grantIds])];
  if (!(await q.otherApproverExists(self, exclude))) return 'allowed';
  return (await q.otherApproverExists(self, [...new Set([...exclude, ...q.decider.refuseIds])])) ? 'other_approver' : 'own_second_row';
}

export async function selfApprovalBlockedCore(q: SelfApprovalQuestion): Promise<boolean> {
  return (await selfApprovalVerdict(q)) !== 'allowed';
}

/** The refusal for a verdict that is not `allowed`. `message` is the kind's own. */
export function selfApprovalRefusal(verdict: Exclude<SelfApprovalVerdict, 'allowed'>, message: string, details: Record<string, unknown> = {}): OpenwopError {
  return verdict === 'own_second_row'
    ? new OpenwopError('forbidden', 'The only other approver here is a second membership of your own. Sign out and sign in again to join the two, then approve.', 403, { ...details, reason: 'separation-of-duties', cause: 'own_second_membership' })
    : new OpenwopError('forbidden', message, 403, { ...details, reason: 'separation-of-duties' });
}
