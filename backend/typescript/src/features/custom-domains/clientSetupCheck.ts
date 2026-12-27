/**
 * ADR 1278 (PLT-01) — the client setup "domain" check, owned here. Done when one of
 * the client's custom domains is serving. Live: a pending or failed domain is
 * re-verified (DNS), and a busy one has its TLS state refreshed, exactly what this
 * feature's own "check again" does. A LIVE domain is never re-verified from here:
 * that path can demote it on a clean DNS answer, and a setup screen must not be the
 * thing that takes a site down.
 */
import { registerClientSetupCheck } from '../../host/clientSetup.js';
import { domainStatus, isServingDomain, listDomains, verifyDomain, type CustomDomain } from '../../host/customDomains.js';

const LIVE_VERIFY_LIMIT = 3;

export function registerCustomDomainsClientSetupCheck(): void {
  registerClientSetupCheck('domain', {
    featureId: 'custom-domains',
    fixPath: '/domains',
    run: async ({ tenantId, orgId, live }) => {
      let domains: CustomDomain[] = await listDomains(tenantId, orgId);
      if (live && domains.length) {
        const refreshed: CustomDomain[] = [];
        let verified = 0;
        for (const d of domains) {
          let next: CustomDomain | null = d;
          if (d.status !== 'live' && verified < LIVE_VERIFY_LIMIT) { verified += 1; next = await verifyDomain(tenantId, orgId, d.hostname); }
          else if (d.status === 'live') next = await domainStatus(tenantId, orgId, d.hostname);
          refreshed.push(next ?? d);
        }
        domains = refreshed;
      }
      if (domains.length === 0) return { status: 'missing', codes: ['no_domain'] };
      const serving = domains.find((d) => isServingDomain(d));
      if (serving) return { status: 'ok', facts: { hostname: serving.hostname, domains: domains.length } };
      const failed = domains.find((d) => d.status === 'failed');
      return { status: 'warn', codes: [failed ? 'domain_failed' : 'domain_pending'], facts: { hostname: (failed ?? domains[0]!).hostname, domains: domains.length } };
    },
  });
}
