/**
 * The email feature's half of `host/marketingUnsubscribe.ts`: the SAME token, public route
 * (`/public-email/u/:token`) and suppression store a broadcast uses, for any other
 * marketing send. Toggle-independent like the egress guard.
 *
 * The contact is resolved through the identifier index (never a tenant scan). An address
 * the CRM does not know gets a token with no contact: following it suppresses the address,
 * which is the gate every send reads, and there is no consent record to revoke and no
 * preference page to offer. The token names no org, so the preferences page shows channels
 * only, never another client's topics.
 *
 * ADR 1256 P3 — an address can be a contact in several clients, and the send names no
 * client (until P5). The token names a contact only when exactly one holds the address;
 * with several it names none, and following it suppresses the address, which every
 * client's send reads (D6: an unsubscribe reaches every client's copy of the person).
 */
import { registerMarketingUnsubscribeMinter } from '../../host/marketingUnsubscribe.js';
import { resolveContactIdsByIdentifier } from '../crm/contactIdentityService.js';
import { resolveContactSurvivor } from '../crm/contactsService.js';
import { normalizeEmail } from '../crm/suppressionService.js';
import { postalAddressForSender } from './emailService.js';
import { emailLinkBase, mintUnsubscribeLinks } from './engagementService.js';

export function registerEmailUnsubscribeMinter(): void {
  registerMarketingUnsubscribeMinter({
    hasPublicBase: () => emailLinkBase().startsWith('https://'),
    postalAddress: ({ tenantId, from, orgId }) => postalAddressForSender(tenantId, from, orgId),
    mint: async ({ tenantId, address, sourceRef }) => {
      const email = normalizeEmail(address);
      const holders = new Set<string>();
      for (const id of await resolveContactIdsByIdentifier(tenantId, 'email', email)) {
        const contact = await resolveContactSurvivor(tenantId, id);
        if (contact) holders.add(contact.contactId);
      }
      const contactId = holders.size === 1 ? [...holders][0]! : '';
      return mintUnsubscribeLinks(emailLinkBase(), { tenantId, campaignId: sourceRef, contactId, email });
    },
  });
}
