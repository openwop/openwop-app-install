/**
 * Core-shrink Wave 1 (ADR 1241, user decision Q16) — the host mail port an org's
 * TRANSACTIONAL mail rides: the org's configured sender identity and a send-once
 * transport brokered through the acting user's email connection.
 *
 * WHY A PORT. Org invitations (`features/orgs`) used to import the `email` feature
 * (`emailService.getEmailSettings`, `brokeredProvider.makeBrokeredCampaignProvider`)
 * directly. `email` ships in the crm bundle, so that edge pinned crm's email into
 * every build that carries invitations, and a distribution without `email` could
 * not compile orgs out of its closure honestly. The email feature now fills this
 * port when it loads (`features/email/emailService.ts`); orgs reads only the port.
 *
 * TOTAL WHEN EMPTY. With nothing registered (a build without `email`) the port
 * answers "no sender" and refuses to open a transport. That is exactly what a
 * build WITH email answers for an org that has no sender configured, so an
 * invitation fails the same honest way it does today: `422 undeliverable /
 * no_sender` before any mint, or the copy-link UX when the token is echoed.
 * It never pretends a mail went out.
 */

import type { Storage } from '../storage/storage.js';

/** One send-once transactional message (the shape `EmailCampaignProvider.send` takes). */
export interface OrgMailMessage {
  from: string;
  to: string;
  subject: string;
  body: string;
  html?: string;
  /** Deterministic per logical message: a retry with the same key never double-sends. */
  idempotencyKey: string;
}

export interface OrgMailTransport {
  send(message: OrgMailMessage): Promise<unknown>;
}

export interface OpenOrgMailInput {
  storage: Storage;
  tenantId: string;
  orgId: string;
  /** The person whose brokered email connection carries the mail. */
  actingUserId: string;
  /** The executing run, when the send happens inside a workflow (connection-use stamping). */
  runId?: string;
}

export interface OrgMailPort {
  /** The org's configured sender address, or `undefined` when none is set. */
  senderAddress(tenantId: string, orgId: string): Promise<string | undefined>;
  /** A transactional transport through the acting user's connection. Throws
   *  `credential_required` (an `OpenwopError`) when the user has none. */
  openTransactional(input: OpenOrgMailInput): Promise<OrgMailTransport>;
}

let port: OrgMailPort | null = null;

/** Filled by the email feature when its module loads. A second registration replaces the first. */
export function registerOrgMailPort(p: OrgMailPort): void {
  port = p;
}

/** The org's sender address; `undefined` when unset OR when no mail port is registered. */
export async function orgSenderAddress(tenantId: string, orgId: string): Promise<string | undefined> {
  if (!port) return undefined;
  const address = await port.senderAddress(tenantId, orgId);
  return address ? address : undefined;
}

/** Open a transactional transport. Throws `sender_address_missing` when no port is
 *  registered, the same error the brokered provider raises for an org without a
 *  sender, so callers keep a single `no_sender` path. */
export async function openOrgTransactionalMail(input: OpenOrgMailInput): Promise<OrgMailTransport> {
  if (!port) throw new Error('sender_address_missing');
  return port.openTransactional(input);
}

/** Tests only: drop the registration (an email-less build). Returns the previous port. */
export function __swapOrgMailPortForTest(next: OrgMailPort | null): OrgMailPort | null {
  const prev = port;
  port = next;
  return prev;
}
