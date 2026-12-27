/**
 * ADR 1278 (PLT-01) — the client setup "sender" check, owned here. Done when the
 * client has a sender address and the postal address marketing email requires
 * (a marketing send is refused without it). Live: the sender's domain is asked for
 * SPF and DMARC (`checkSenderDomain`, the send-time guard's own read); a missing
 * record is a warning, and a DNS outage says it could not be checked rather than
 * passing. DKIM (ADR 0955 D12): a live check by someone who may read the Email page asks
 * the provider the marketing lane would use, through `readDomainAuth`, the Email page
 * panel's own read, so the two cannot disagree. `failed` adds `dkim_failed`, `pending`
 * `dkim_pending`, and `unknown` `dkim_unknown` (never a pass).
 */
import { registerClientSetupCheck } from '../../host/clientSetup.js';
import { resolveEmailProvider } from '../../host/emailAdapter.js';
import { authorizeOrgScope } from '../featureRoute.js';
import { getEmailSettings } from './emailService.js';
import { checkSenderDomain } from './senderAuth.js';
import { readDomainAuth } from './domainAuth.js';

const EMAIL_FEATURE = { toggleId: 'email', label: 'Email Marketing' };

export function registerEmailClientSetupCheck(): void {
  registerClientSetupCheck('sender', {
    featureId: 'email',
    fixPath: '/email',
    run: async ({ tenantId, orgId, live, request }) => {
      const settings = await getEmailSettings(tenantId, orgId);
      const sender = settings?.senderAddress?.trim() ?? '';
      if (!sender) return { status: 'missing', codes: ['no_sender'] };
      const domain = sender.split('@')[1] ?? '';
      const codes: string[] = [];
      if (!settings?.postalAddress?.trim()) codes.push('no_postal_address');
      if (live && domain) {
        const v = await checkSenderDomain(domain);
        if (v.unverifiable) codes.push('dns_unverifiable');
        for (const m of v.missing) codes.push(`no_${m}`);
        const who = request ? await authorizeOrgScope(request, EMAIL_FEATURE, 'workspace:read').catch(() => null) : null;
        if (who) {
          const provider = await resolveEmailProvider({ tenantId, actingUserId: who.user.userId, orgId, purpose: 'marketing' });
          const d = provider ? await readDomainAuth({ tenantId, orgId, actingUserId: who.user.userId }, provider, domain) : null;
          if (d && d.status !== 'verified') codes.push(`dkim_${d.status}`);
        }
      }
      return { status: codes.length ? 'warn' : 'ok', ...(codes.length ? { codes } : {}), facts: { sender } };
    },
  });
}
