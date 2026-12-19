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
 */
import { registerMarketingUnsubscribeMinter } from '../../host/marketingUnsubscribe.js';
import { resolveContactIdByIdentifier } from '../crm/contactIdentityService.js';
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
      const id = await resolveContactIdByIdentifier(tenantId, 'email', email);
      const contact = id ? await resolveContactSurvivor(tenantId, id) : null;
      return mintUnsubscribeLinks(emailLinkBase(), { tenantId, campaignId: sourceRef, contactId: contact?.contactId ?? '', email });
    },
  });
}
