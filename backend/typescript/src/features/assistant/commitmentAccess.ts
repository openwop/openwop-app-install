/**
 * Whose commitments a person may read and change (issue 7364, ADR 0023).
 *
 * A commitment owned by `{ kind: 'member' }` is private: its owner and anyone who manages
 * members see it, and nobody else learns that it exists. Every other owner kind keeps its
 * meaning, the workspace's shared record. The ONE copy of the rule: the routes, the chat
 * tools, the briefing and the workflow surface all ask here.
 */
import type { Scope } from '../../host/accessControlService.js';
import { resolveSubjectScopesUnion } from '../../host/accessControlService.js';
import { OpenwopError } from '../../types.js';
import { isPersonalTenantId } from '../../host/requestSubject.js';
import { getCommitment, listCommitments, type Commitment, type CommitmentStatus, type PersonRef } from './assistantService.js';

export const COMMITMENT_MANAGER_SCOPE: Scope = 'host:members:manage';

export interface CommitmentViewer {
  /** Every spelling of the person's subject. */
  subjects: readonly string[];
  /** May read everyone's, and close them. */
  manager: boolean;
}

/** The viewer for work done as `subject` (a chat turn, a run). No person ⇒ null, who reads
 *  shared commitments only: a scheduled briefing goes to the whole workspace. */
export async function commitmentViewerOf(tenantId: string, subject: string | undefined): Promise<CommitmentViewer | null> {
  if (!subject) return null;
  const manager = tenantId === subject || (await resolveSubjectScopesUnion(tenantId, subject)).scopes.includes(COMMITMENT_MANAGER_SCOPE);
  return { subjects: [subject], manager };
}

const isOwner = (c: Commitment, viewer: CommitmentViewer | null): boolean =>
  c.owner.kind === 'member' && viewer?.subjects.includes(c.owner.subject) === true;

export const mayReadCommitment = (c: Commitment, viewer: CommitmentViewer | null): boolean =>
  c.owner.kind !== 'member' || viewer?.manager === true || isOwner(c, viewer);

/** May they change what it says, or put it on a board? */
export const mayEditCommitment = (c: Commitment, viewer: CommitmentViewer | null): boolean =>
  c.owner.kind !== 'member' || isOwner(c, viewer);

export async function listCommitmentsFor(
  tenantId: string,
  viewer: CommitmentViewer | null,
  filter?: { status?: CommitmentStatus; projectId?: string },
): Promise<Commitment[]> {
  return (await listCommitments(tenantId, filter)).filter((c) => mayReadCommitment(c, viewer));
}

/** The commitment, or null when there is none this viewer may see. */
export async function getCommitmentFor(tenantId: string, viewer: CommitmentViewer | null, commitmentId: string): Promise<Commitment | null> {
  const c = await getCommitment(tenantId, commitmentId);
  return c && mayReadCommitment(c, viewer) ? c : null;
}

/** Refuse a change to someone else's commitment. A manager may close one, nothing more.
 *  `patch` null = a delete. */
export function assertMayChangeCommitment(c: Commitment, viewer: CommitmentViewer | null, patch: Record<string, unknown> | null): void {
  if (mayEditCommitment(c, viewer)) return;
  const closes = patch !== null && Object.keys(patch).every((k) => k === 'status') && (patch.status === 'done' || patch.status === 'dropped');
  if (viewer?.manager && closes) return;
  throw new OpenwopError('forbidden', 'Only the person who owns this commitment can change it. You can mark it done or dropped.', 403, { commitmentId: c.commitmentId, reason: 'commitment_owner_only' });
}

/** Who a commitment kept for `subject` belongs to, when nobody else was named: that person
 *  in a shared workspace, the workspace itself in a personal one (one person, one record). */
export const ownerForPerson = (tenantId: string, subject: string | undefined): PersonRef =>
  subject && !isPersonalTenantId(tenantId) ? { kind: 'member', subject } : { kind: 'self' };
