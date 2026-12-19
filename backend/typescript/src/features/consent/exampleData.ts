/**
 * The consent example-data seeder, contributed through the feature's own
 * `demo.seeders` (ADR 1031) rather than written by `features/cdp/demoCdpSeed.ts`.
 *
 * Core-shrink Wave 2 (ADR 1241 P5, W2d1): the CDP showcase seeder (in `host/` until
 * S4 moved it into the cdp feature) used to import `consentService` to write a policy and 40 consent records, which
 * was the one static edge from host code into the consent package. Those rows
 * are this feature's own data, so the consent sub-step moved here. A
 * distribution that leaves consent out drops this seeder with the rest of the
 * package, and `features/cdp/demoCdpSeed.ts` no longer names consent at all.
 *
 * What it writes is unchanged: one policy (only when the tenant has none: a
 * tenant's real policy is never clobbered, review #1363) and 40 records keyed to
 * the CDP showcase's demo sessions, about 20% declining marketing. It runs after
 * `demo-cdp` (feature seeders follow the host's own; `dependsOn` says so too),
 * whose sessions the records describe. It requires the `consent` toggle and
 * skips honestly when it is off.
 *
 * Clear deletes the demo RECORDS only, never through `deleteSubject`. Inside
 * `clearDemoCdp` the old sub-step ran the DSAR fan-out per session AFTER the
 * analytics identity links were gone. As its own step it clears FIRST (a clear
 * walks the registry in reverse, and feature seeders come last), while those
 * links still map each demo session to a demo CRM contact. A fan-out then would
 * resolve the session to the contact and erase the contact. A record-only
 * delete writes no tombstone, so no readmit is needed and a re-seed is never
 * refused (`subject_erased`, ADR 0657 D10). The policy has no delete API and is
 * left, as before.
 */
import type { ExampleDataSeeder } from '../../host/exampleDataSeeders.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { createLogger } from '../../observability/logger.js';
import { deleteConsentRecordForErasure, getPolicy, listConsent, recordConsent, setPolicy } from './consentService.js';

const log = createLogger('seed.demoConsent');

/** The CDP showcase's actor and session keys (`features/cdp/demoCdpSeed.ts`), which these
 *  records describe. Kept literal: the host seeder exports neither. */
const DEMO_CDP_ACTOR = 'demo:cdp';
const DEMO_SESSION_PREFIX = 'demo-cdp-sess-';
const RECORD_COUNT = 40;
const sess = (n: number): string => `${DEMO_SESSION_PREFIX}${n}`;

async function demoRecordKeys(tenantId: string): Promise<string[]> {
  return (await listConsent(tenantId)).map((c) => c.subjectKey).filter((k) => k.startsWith(DEMO_SESSION_PREFIX));
}

export async function countDemoConsent(tenantId: string): Promise<number> {
  return (await demoRecordKeys(tenantId)).length;
}

export async function seedDemoConsent(tenantId: string): Promise<{ created: number; details?: Record<string, unknown> }> {
  if (!(await resolveOne('consent', { tenantId }))?.enabled) {
    log.info('demo_consent_seeded', { tenantId, created: 0, skipped: ['consent'] });
    return { created: 0, details: { skipped: ['consent'] } };
  }
  let created = 0;
  // Guard: never clobber a tenant's real consent policy (review #1363 MEDIUM).
  if (!(await getPolicy(tenantId))) await setPolicy(tenantId, { regulatedRegions: ['EU', 'CA', 'UK'], defaultMode: 'opt-in' });
  const regions = ['US', 'EU', 'CA', 'UK'];
  const existing = new Set((await listConsent(tenantId)).map((c) => c.subjectKey));
  for (let i = 0; i < RECORD_COUNT; i += 1) {
    const subjectKey = sess(i);
    if (existing.has(subjectKey)) continue;
    const optedOut = i % 5 === 0; // ~20% decline marketing
    await recordConsent({ tenantId, subjectKey, source: DEMO_CDP_ACTOR, region: regions[i % regions.length], legalBasis: 'consent', categories: { necessary: true, analytics: true, marketing: !optedOut } });
    created += 1;
  }
  log.info('demo_consent_seeded', { tenantId, created });
  return { created, details: { records: RECORD_COUNT } };
}

export async function clearDemoConsent(tenantId: string): Promise<{ cleared: number }> {
  let cleared = 0;
  for (const subjectKey of await demoRecordKeys(tenantId)) {
    if (await deleteConsentRecordForErasure(tenantId, subjectKey)) cleared += 1;
  }
  log.info('demo_consent_cleared', { tenantId, cleared });
  return { cleared };
}

export const demoConsentSeeder: ExampleDataSeeder = {
  id: 'demo-consent',
  label: 'Consent — a policy and 40 visitor records (Solstice Roasters)',
  description: 'A consent policy (only when the workspace has none) and 40 consent records keyed to the CDP showcase\'s demo sessions, about one in five declining marketing. Requires the `consent` toggle; skips honestly when off.',
  dependsOn: ['demo-cdp'],
  async count(tenantId) { return countDemoConsent(tenantId); },
  async seed(tenantId) { return seedDemoConsent(tenantId); },
  async clear(tenantId) { return clearDemoConsent(tenantId); },
};
