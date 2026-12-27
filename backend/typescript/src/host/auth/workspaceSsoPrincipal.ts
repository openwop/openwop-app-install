/**
 * ADR-1345 D3 — the principal of a person who signs in through a WORKSPACE's own
 * identity provider: `saml:<connectionId>:<NameID>`.
 *
 * The connection id is part of the principal because the workspace, not this
 * host, chose the provider: two providers may assert the same NameID, and a
 * hostile one may assert anybody's. Qualifying the name is what ADR 0841 D3
 * requires before a second identity provider exists.
 *
 * A leaf module (no imports from features, middleware or storage), so the users
 * feature, the middleware and the SAML routes share this one spelling.
 */
import { randomUUID } from 'node:crypto';

const CONNECTION_ID = /^wsc-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const PRINCIPAL = /^saml:wsc-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}:/;

export function newWorkspaceSsoConnectionId(): string {
  return `wsc-${randomUUID()}`;
}

export function isWorkspaceSsoConnectionId(v: unknown): v is string {
  return typeof v === 'string' && CONNECTION_ID.test(v);
}

/** The connection-qualified subject: the leaver deny key, and the principal
 *  without its `saml:` prefix. */
export function workspaceSsoSubject(connectionId: string, nameId: string): string {
  return `${connectionId}:${nameId}`;
}

/** Was this principal asserted by a workspace's own provider (never by the
 *  host's)? Decides that its email proves nothing outside that workspace. */
export function isWorkspaceSsoPrincipal(principalId: string | undefined): boolean {
  return typeof principalId === 'string' && PRINCIPAL.test(principalId);
}
