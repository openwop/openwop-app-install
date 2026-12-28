/**
 * Invite email delivery (Deferred-Plan Phase A; extends ADR 0004 with
 * ADR 0193 real sending). Host-initiated TRANSACTIONAL send of the accept
 * link — composed from the existing owners only, through the host mail port
 * (`host/orgMailPort.ts`, core-shrink Wave 1 / ADR 1241 Q16) that the `email`
 * feature fills, so this feature never imports `email`:
 *   - transport: `openOrgTransactionalMail` (the inviter's brokered email
 *     connection; throws `credential_required` when none — we catch and fail
 *     SOFT to the copy-link UX);
 *   - sender identity: the org's configured sender (`orgSenderAddress`; absent,
 *     or no `email` feature in the build ⇒ skip);
 *   - send-once: the adapter's idempotency ledger via a deterministic
 *     `org-invite:<inviteId>` key — a route retry never double-sends.
 *
 * SECURITY: the accept link (which embeds the one-time token) is composed
 * here, handed ONLY to the provider payload, and never logged — log lines
 * carry the inviteId and outcome only. This is the delivery channel; the API
 * response's token exposure stays governed by EXPOSE_TOKENS (non-prod echo),
 * unchanged.
 */
import type { Storage } from '../../storage/storage.js';
import { OpenwopError } from '../../types.js';
import { openOrgTransactionalMail, orgSenderAddress } from '../../host/orgMailPort.js';
import { createLogger } from '../../observability/logger.js';
import { getOrg } from '../../host/accessControlService.js';
import type { OrgInvitation } from './invitationsService.js';
import { renderTransactionalMail } from '../../host/transactionalEmail.js';
import { ORG_INVITATION_KIND, type OrgInvitationData } from './inviteTemplates.js';

const log = createLogger('features.orgs.inviteDelivery');

/** R2 review F1 — 'skipped' alone conflated three causes with three different
 *  operator fixes. The reason rides along so the route/UI can tell the truth:
 *  `no_sender`/`no_connection` = configuration, `send_failed` = transient. */
export type InviteDeliveryOutcome = { outcome: 'sent' } | { outcome: 'skipped'; reason: 'no_sender' | 'no_connection' | 'send_failed' };

export interface DeliverInviteInput {
  storage: Storage;
  tenantId: string;
  /** The inviter (route caller) — the broker resolves THEIR email connection. */
  actingUserId: string | undefined;
  invite: OrgInvitation;
  /** The one-time token (plaintext exists only in this request's scope). */
  token: string;
  /** `publicBaseUrl(req)` — the deploy's public origin for the accept link. */
  baseUrl: string;
  /** ADR 0622 D2 — the executing run when the send is brokered from inside a
   *  workflow (`ctx.features.orgs.invite`), so `stampConnectionUse` records the
   *  REAL run's connection use instead of the provider's synthetic route id. */
  runId?: string;
}

/** Best-effort transactional delivery. NEVER throws — an invite must succeed
 *  even when no email transport is configured (copy-link remains the UX). */
export async function deliverInviteEmail(input: DeliverInviteInput): Promise<InviteDeliveryOutcome> {
  const { storage, tenantId, actingUserId, invite, token, baseUrl, runId } = input;
  try {
    if (!actingUserId) return { outcome: 'skipped', reason: 'no_connection' }; // no caller identity → no connection to broker
    const from = await orgSenderAddress(tenantId, invite.orgId);
    if (!from) return { outcome: 'skipped', reason: 'no_sender' }; // no verified sender identity for this org

    // ADR 0655 D1 — the port opens a TRANSACTIONAL transport: an invite is not
    // marketing, so a bounced address's owner still gets it.
    const provider = await openOrgTransactionalMail({
      storage, tenantId, orgId: invite.orgId, actingUserId,
      ...(runId ? { runId } : {}),
    });

    const acceptUrl = `${baseUrl.replace(/\/$/, '')}/invitations/accept?token=${encodeURIComponent(token)}`;
    // R2 IN-SP-4 — the email must name WHO invited and WHICH org (an email
    // asking you to click a token link with neither is the phishing shape the
    // competitors' invite emails exist to avoid), and the expiry must be a
    // human date, not a raw ISO instant.
    const org = await getOrg(invite.orgId);
    const inviter = invite.createdByName && !invite.createdByName.includes('@') ? invite.createdByName : undefined;
    // ADR 0905 D6 — the copy is a registered kind (4 locales, host default locale; the
    // invite carries no recipient locale). The registry strips header-breaking characters.
    const message = await renderTransactionalMail<OrgInvitationData>(ORG_INVITATION_KIND, {
      ...(inviter ? { inviter } : {}), orgName: org?.name ?? 'an organization', role: invite.role, acceptUrl, expiresDay: invite.expiresAt.slice(0, 10),
    });
    await provider.send({
      from,
      to: invite.email,
      subject: message.subject,
      body: message.text,
      ...(message.html !== undefined ? { html: message.html } : {}),
      // Send-once: deterministic per invite — a route retry (same inviteId)
      // dedups in the adapter's sent-ledger; a NEW invite gets a new key.
      idempotencyKey: `org-invite:${invite.inviteId}`,
    });
    log.info('org_invite_emailed', { tenantId, orgId: invite.orgId, inviteId: invite.inviteId });
    return { outcome: 'sent' };
  } catch (err) {
    // credential_required (no connection), provider rejects, transient errors —
    // all fail SOFT. Outcome only; the link/token never reaches a log line.
    // Coarse reason only — a provider error body can ECHO our payload (which
    // contains the accept link), so err.message must never reach a log line.
    const reason = err instanceof Error && err.message === 'sender_address_missing' ? 'no_sender'
      : err instanceof OpenwopError && err.code === 'credential_required' ? 'no_connection'
      : 'send_failed';
    log.info('org_invite_email_skipped', { tenantId, orgId: invite.orgId, inviteId: invite.inviteId, reason });
    return { outcome: 'skipped', reason };
  }
}
