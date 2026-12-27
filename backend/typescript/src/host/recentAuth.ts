/**
 * "A signed-in person who signed in recently" — the step-up two surfaces ask for:
 * operator access (ADR 0910 G2/G4) and a workspace's own sign-on settings
 * (ADR-1345 D2). One definition, so the window and the refusal codes cannot drift.
 */
import type { Request } from 'express';
import { OpenwopError } from '../types.js';
import { isDelegatedSubject } from './delegatedSubject.js';

/** The ID token's `auth_time` must be at most this old. */
export const RECENT_AUTH_WINDOW_S = 900;

/** A person (a bound session) acting for THEMSELVES. Keys, env keys, anonymous
 *  sessions and delegated subjects are refused. */
export function requireSignedInPerson(req: Request, message: string): string {
  const userId = req.userId;
  const kind = req.principal?.auth?.kind;
  if (!userId || !userId.startsWith('user:') || kind !== 'subject' || isDelegatedSubject(userId)) {
    throw new OpenwopError('forbidden', message, 403, { code: 'person_required' });
  }
  return userId;
}

/** ADR-1345 D3 — refuse a session that came through a workspace's OWN sign-on.
 *  The caller says why; every such refusal carries one code. */
export function refuseWorkspaceSsoSession(req: Request, message: string): void {
  if (req.workspaceSsoConnectionId) throw workspaceOnlySession(message);
}

const workspaceOnlySession = (message: string): OpenwopError => new OpenwopError('forbidden', message, 403, { code: 'workspace_only_session' });

/** The refusal for {@link refuseLastingAccess}, for a caller that has a person
 *  and no request (the invite workflow node). */
export const lastingAccessRefused = (what: string): OpenwopError =>
  workspaceOnlySession(`You signed in through this workspace's own sign-on, so you cannot ${what}: it would keep working after that sign-on is turned off. Ask an owner or admin who signs in directly.`);

/**
 * ADR-1345 D3 — a workspace sign-on session ends with its connection, but what
 * the person made during it does not. These are refused, because each gives
 * someone or something access of its own:
 *  - an API key (created or rotated), a CLI sign-in, a paired device, a message relay;
 *  - an invitation, sent by the route or by the `feature.orgs.nodes.invite` node;
 *  - adding or linking a person, or giving one a further role (directly, through a
 *    group, or by widening a role), unless that person also signs in through a
 *    workspace's own sign-on (`refuseLastingGrant`);
 *  - an outgoing webhook, or a new secret for one; an incoming trigger, including a
 *    connection's public inbound address; an email bounce webhook;
 *  - an outside sender: approving one for a channel or a relay, or widening who may
 *    write in (a policy, a connector change that lifts one, a relay routing rule, or
 *    a relay channel turned back on); linking senders, which shares their messages;
 *  - a shop agent client.
 *
 * Everything else the person's role permits stays ALLOWED, and what it makes stays.
 * That includes access to one narrow thing: share links, dealer portal links, chat
 * widget tokens, the app sync webhook secret and outside collaborator invitations.
 * Turning a connection off or deleting it answers with what to review
 * (`features/workspace-sso/routes.ts`).
 */
export function refuseLastingAccess(req: Request, what: string): void {
  if (req.workspaceSsoConnectionId) throw lastingAccessRefused(what);
}

/** The key create, key rotate, CLI sign-in and device pairing routes share this one. */
export function refuseKeyFromWorkspaceSso(req: Request): void {
  refuseLastingAccess(req, 'create an API key or connect a device');
}

/** A FRESH ID token on this request (`auth_time` within the window). The cookie's
 *  `authAt` cannot prove a recent sign-in (it is re-stamped up to daily). */
export function requireRecentAuth(req: Request, nowMs: number, message: string): number {
  const at = req.oidcAuthTime;
  if (typeof at !== 'number' || Math.floor(nowMs / 1000) - at > RECENT_AUTH_WINDOW_S) {
    throw new OpenwopError('forbidden', message, 403, { code: 'reauth_required' });
  }
  return at;
}
