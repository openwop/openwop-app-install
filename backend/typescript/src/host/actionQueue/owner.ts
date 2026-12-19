/**
 * Who an action approval is attributed to — the roster agent whose "Waiting on
 * me" lane the approval appears in, and whose agentProfile policy is checked
 * before anything is drafted (ADR 0023 §12 T4, ADR 0036).
 *
 * Core-shrink S10 (ADR 1241 P5) — `host/actionQueue/approval.ts` used to call
 * `features/assistant/capability.ts ensureAssistantAgent` directly, so every
 * action on the queue, the service desk's replies included, needed the
 * assistant. The owner now arrives through this seam:
 *
 *  - an OWNER covers the kinds it lists (or every kind). The assistant
 *    registers its capability resolver for every kind, so with the assistant in
 *    the build attribution is exactly what it was;
 *  - a FALLBACK owner is consulted only when no owner covers the kind. The
 *    service desk registers one for `servicedesk.reply`, so a support reply is
 *    still owned, and still decidable, in a build without the assistant.
 *
 * A fallback is NOT a retry: when an owner covers the kind and refuses (the
 * assistant's typed 409 when no agent can be seeded), the refusal stands.
 */

import { OpenwopError } from '../../types.js';
import type { PendingActionKind } from './store.js';

/**
 * The owner an approval is attributed to. `rosterId` is the roster agent whose
 * lane shows it and whose agentProfile policy is enforced; an owner that is not a
 * roster agent (the service desk itself) has an empty `rosterId`, the same shape
 * a Claude Code permission approval has, and no agent policy applies.
 */
export interface ActionApprovalOwner {
  rosterId: string;
  persona: string;
}

/** Resolve (and, for the assistant, bootstrap) the owner in a tenant. May throw a
 *  typed refusal (the assistant's 409 when no agent can be seeded). */
export type ActionApprovalOwnerResolver = (tenantId: string, kind: PendingActionKind) => Promise<ActionApprovalOwner>;

interface Registration {
  id: string;
  resolve: ActionApprovalOwnerResolver;
  /** Absent ⇒ every kind. */
  kinds?: ReadonlySet<PendingActionKind>;
  fallback: boolean;
}

const registrations = new Map<string, Registration>();

/**
 * Register an owner of action approvals. `id` makes the registration idempotent
 * (a second boot in one process replaces, never duplicates). Owners are tried in
 * registration order.
 */
export function registerActionApprovalOwner(
  id: string,
  resolve: ActionApprovalOwnerResolver,
  opts: { kinds?: readonly PendingActionKind[]; fallback?: boolean } = {},
): void {
  registrations.set(id, {
    id,
    resolve,
    ...(opts.kinds ? { kinds: new Set(opts.kinds) } : {}),
    fallback: opts.fallback === true,
  });
}

const covers = (r: Registration, kind: PendingActionKind): boolean => !r.kinds || r.kinds.has(kind);

/** The registration that owns `kind`: the first owner covering it, else the
 *  first fallback covering it, else none. Exported for the seam's tests. */
export function actionApprovalOwnerFor(kind: PendingActionKind): string | null {
  const all = [...registrations.values()];
  return (all.find((r) => !r.fallback && covers(r, kind)) ?? all.find((r) => r.fallback && covers(r, kind)))?.id ?? null;
}

/** The owner for an action of `kind` in `tenantId`. A kind nobody owns refuses
 *  with a typed 409, the same shape the assistant's own bootstrap failure has,
 *  rather than drafting an approval nobody's lane shows. */
export async function resolveActionApprovalOwner(tenantId: string, kind: PendingActionKind): Promise<ActionApprovalOwner> {
  const id = actionApprovalOwnerFor(kind);
  const registration = id ? registrations.get(id) : undefined;
  if (!registration) {
    throw new OpenwopError(
      'conflict',
      `No agent owns '${kind}' approvals in this workspace. Add an agent that can draft actions before drafting one.`,
      409,
      { kind },
    );
  }
  return registration.resolve(tenantId, kind);
}

/** Test-only: drop one registration, to stand in for a build without that
 *  feature (the assistant leaving the build). Returns whether it was present. */
export function __unregisterActionApprovalOwner(id: string): boolean {
  return registrations.delete(id);
}
