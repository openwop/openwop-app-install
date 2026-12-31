/**
 * ADR 0508 correction, rule 6 — work an anonymous visitor saved before they signed up.
 *
 * Signing up folds the visitor's sandbox (`anon:<sid>`) into the person's own workspace
 * (`routes/migrate.ts`). The fold moves the rows; what a row says about who it acts as
 * stays `session:<sid>`, an id nobody has any more. This finds the account that session
 * became, and only from the record the fold wrote: the same source sandbox AND the same
 * destination workspace. No record, no answer. The shape of an id proves nothing.
 *
 * The caller stores the account on the row. The old id is never treated as a person by an
 * access check.
 */
import type { Storage } from '../storage/storage.js';
import { isSessionAuthorityRegistered, resolveSessionSubjectByPersonalTenant } from './sessionAuthority.js';

/** The audit action the anonymous-to-account fold records. */
export const TENANT_MOVE_ACTION = 'tenant.migrate';

const SESSION_PREFIX = 'session:';

/** The sandbox workspace of a visitor id. */
const sandboxOf = (visitor: string): string => `anon:${visitor.slice(SESSION_PREFIX.length)}`;

/** The account `subject` (`session:<sid>`) became when its sandbox was moved into the
 *  personal workspace `tenantId`. Undefined for any other id, for a move that is not on
 *  record, and for an account that no longer exists. Throws on a store error. */
async function accountOfMovedVisitor(storage: Pick<Storage, 'listAudit'>, tenantId: string, subject: string): Promise<string | undefined> {
  if (!isSessionAuthorityRegistered()) return undefined;
  const from = sandboxOf(subject);
  const moves = await storage.listAudit({ actionPrefix: TENANT_MOVE_ACTION, resource: tenantId, limit: 500 });
  const recorded = moves.some((m) => {
    const move = (m.payload ?? {}) as { from?: unknown; to?: unknown };
    return m.action === TENANT_MOVE_ACTION && m.outcome === 'success' && move.from === from && move.to === tenantId;
  });
  if (!recorded) return undefined;
  // `''`: only the workspace's own pointer may answer.
  const home = await resolveSessionSubjectByPersonalTenant(tenantId, '');
  return home && home.status !== 'erased' ? home.userId : undefined;
}

/** The metadata to store on a row in `tenantId` that still names a visitor who has since
 *  signed up, or undefined when there is nothing to change. The own-workspace stamp is
 *  replaced only where the row still carries this visitor's: one that was cleared stays
 *  cleared (`jobPersonalTenant` answers for a row without one). */
export async function movedVisitorStamp(
  storage: Pick<Storage, 'listAudit'>,
  tenantId: string,
  metadata: Readonly<Record<string, unknown>> | undefined,
): Promise<Record<string, string> | undefined> {
  if (!tenantId.startsWith('user:')) return undefined;
  const visitor = metadata?.actingUserId ?? metadata?.orgScopeSubject;
  if (typeof visitor !== 'string' || !visitor.startsWith(SESSION_PREFIX)) return undefined;
  const account = await accountOfMovedVisitor(storage, tenantId, visitor);
  if (account === undefined) return undefined;
  return {
    ...(metadata?.actingUserId === visitor ? { actingUserId: account } : {}),
    ...(metadata?.orgScopeSubject === visitor ? { orgScopeSubject: account } : {}),
    ...(metadata?.personalTenant === sandboxOf(visitor) ? { personalTenant: tenantId } : {}),
  };
}
