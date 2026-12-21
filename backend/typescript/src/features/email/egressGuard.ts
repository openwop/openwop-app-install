/**
 * ADR 0655 D1 — the email feature's recipient egress guard, registered on the host
 * seam (`host/recipientEgressGuard.ts`) at boot, toggle-independent: it is a refusal
 * FLOOR, not a feature capability. Consulted by `makeEmailAdapter` for every recipient
 * of every send on every lane (chain node, campaign route, invites, receipts,
 * approval notices). Order: erasure tombstone → suppression → consent.
 *
 * Stated residuals (ADR 0655 D1): consent is contactId-keyed, so an address the CRM
 * has never seen is not consent-checked (the route lane only ever sent to contacts —
 * the same posture, now explicit); a pre-index legacy contact reads as "no contact";
 * with the `consent` feature OFF (the shipped default) `isAllowed` is permissive and
 * the floor is the first two legs.
 */
import { registerRecipientEgressGuard } from '../../host/recipientEgressGuard.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';
import { createLogger } from '../../observability/logger.js';
import { normalizeEmail, suppressionCheck } from '../crm/suppressionService.js';
import { resolveContactIdsByIdentifier } from '../crm/contactIdentityService.js';
import { resolveContactSurvivor } from '../crm/contactsService.js';
import { isAllowed, isErasureTombstoned } from '../consent/consentService.js';
import { orgAudience } from '../crm/contactAudience.js';

const log = createLogger('email.egressGuard');

export function registerEmailEgressGuard(): void {
  registerRecipientEgressGuard('email', async ({ tenantId, address, purpose, orgId }) => {
    const folded = normalizeEmail(address);
    // Leg 1 — erasure tombstone, on every key form a DSAR could have used for this
    // address (raw, folded, and the scoped forms): one witness per arm (it.8 FRMCD-1).
    const keys = new Set<string>([address, folded, ...subjectKeyForms(folded).forms]);
    for (const k of keys) {
      if (k && (await isErasureTombstoned(tenantId, k))) return { ok: false, code: 'email_recipient_erased' };
    }
    // Leg 2 — suppression (bounce / complaint / unsubscribe / manual). An `unsubscribed`
    // row is a MARKETING opt-out and no longer blocks a transactional send (ADR 0905 D7,
    // closing EMWF-18: "unsubscribe from everything" never touches transactional mail);
    // bounces, complaints and manual holds still block every purpose.
    // ADR 1256 P5 — a send from a named org also honours rows scoped to that org's sender
    // (a client's own unsubscribe list); a tenant-wide row blocks every sender.
    const sup = await suppressionCheck(tenantId, { channel: 'email', address: folded || address, purpose: purpose === 'transactional' ? 'transactional' : 'marketing', ...(orgId ? { senderOrgId: orgId } : {}) });
    if (sup === 'suppressed') return { ok: false, code: 'email_recipient_suppressed' };
    if (sup === 'unreadable') return { ok: false, code: 'email_suppression_unreadable' };
    // Leg 3 — consent, when a contact resolves through the INDEX (never a tenant scan).
    // ADR 1256 P3 — one address can be a contact in several clients.
    // ADR 1256 P5 (D7) — email consent belongs to the client that collected it. A
    // CLIENT's send is judged on that client's own contact for the address: another
    // client's yes does not permit it, and another client's no does not stop it (a
    // workspace-wide no is the suppression row of leg 2). A client with no contact for
    // the address has no consent to send on. Any other send (the workspace's own org, a
    // run, a send naming no org) still needs EVERY holder to allow it (D6, the safe
    // direction).
    if (purpose === 'marketing') {
      const client = orgId ? (await orgAudience(tenantId, orgId)).client : false;
      const holders = new Set<string>();
      let others = 0;
      for (const id of await resolveContactIdsByIdentifier(tenantId, 'email', folded || address)) {
        const contact = await resolveContactSurvivor(tenantId, id);
        if (!contact) continue;
        if (client && contact.orgId !== orgId) { others += 1; continue; }
        holders.add(contact.contactId);
      }
      if (client && holders.size === 0 && others > 0) return { ok: false, code: 'email_recipient_no_consent' };
      for (const contactId of holders) {
        if (!(await isAllowed(tenantId, contactId, 'marketing.email'))) return { ok: false, code: 'email_recipient_no_consent' };
      }
      if (holders.size === 0) log.debug('email egress: consent unresolvable (no contact for address)', { tenantId, purpose });
    }
    return { ok: true };
  });
}
