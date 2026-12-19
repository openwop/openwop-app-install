/**
 * Demo-tenant feature provisioning (ADR 0292, DG-SEED-7).
 *
 * The demo seeders are toggle-gated and NEVER flip a toggle themselves — a
 * seeder that finds its feature off skips honestly (the SEEDING.md invariant).
 * That is correct product behavior, but it means a fresh tenant shows only the
 * always-on surfaces; CRM / commerce / merchandising / CDP / territories stay
 * empty until their features are enabled.
 *
 * This module is the ONE place allowed to enable those features, and only as an
 * explicit, superadmin-gated "provision this demo tenant" action — the flip
 * lives in the provisioning orchestration, above the pure seeders, not inside
 * them. It writes a PER-TENANT override (`tenantOverrides[tenantId] = 'on'`), so
 * it never changes the global default for other tenants.
 */

import { enableTenantOverride, getStoredConfig, resolveOne } from './featureToggles/service.js';
import { recordToggleChange } from './featureToggles/audit.js';
import { featureDemoToggleIds } from './featureDemoContributions.js';

/**
 * The feature toggles the 10-phase demo program's seeders gate on. Kept in sync
 * with the `resolveOne(...)` / `gate(...)` calls in the `demo*Seed.ts` modules
 * (+ the commerce/campaign/advisory showcases). Enabling this set for a tenant
 * lets every demo seeder run instead of skipping. Always-on surfaces (people,
 * media, agents, projects, brand, CMS, workflows) are deliberately absent — they
 * need no toggle.
 */
export const DEMO_FEATURE_TOGGLE_IDS: readonly string[] = [
  'app-builder',
  // Job-search vertical (ADR 0539) — seeded by `demo-job-search`
  'job-search',
  // CRM + sales org
  'crm',
  'territories',
  // Commerce + merchandising
  'commerce',
  'promotions',
  'discovery',
  'recommendations',
  // CDP + consent + data platform
  'cdp',
  'analytics',
  'consent',
  'destination-sync',
  'campaign-journeys',
  // Content + marketing
  'forms',
  'email',
  'documents',
  'campaign-brief',
  'campaign-orchestration',
  'campaign-connectors',
  'creative-briefs',
  // Agency campaign operations (ADR 0927 D2) — seeded by `demo-agency-ops`
  'campaign-ops',
  // Strategy / planning / success
  'strategy',
  'priority-matrix',
  'advisory-board',
  'csm',
  // Guided walkthroughs (`walkthroughs`) left this list in core-shrink Wave 4 (U14):
  // the feature declares it on `demo.enableToggles`, with its `demo-walkthroughs`
  // seeder, so the demo tenant still gets it on wherever the feature ships.
  // Sales channel + production (demo-dealers / -sales-commissions / -sales-maps / -production)
  'dealers',
  'sales-commissions',
  'sales-maps',
  'production',
] as const;

export interface DemoProvisionResult {
  /** Toggles newly enabled for this tenant by this call. */
  enabled: string[];
  /** Toggles already enabled for this tenant (no change). */
  alreadyOn: string[];
  /** Toggles under the kill switch (ADR 0819 §3): no override written, the
   *  feature stays off for this tenant until the operator lifts the kill. */
  killed: string[];
  /** Enabled by the toggle, but the tenant's PLAN excludes them (ADR 0819 §1):
   *  their seeders resolve them off and skip, so they will stay empty. */
  planBlocked: string[];
  /** Ids in the demo set with no registered toggle (skipped). */
  unknown: string[];
}

/**
 * Enable every demo feature for `tenantId` via a per-tenant override. Idempotent:
 * a toggle already enabled for the tenant is left untouched. Returns which
 * toggles it changed so the caller can report + audit.
 */
export async function provisionDemoFeatures(
  tenantId: string,
  actor: string,
): Promise<DemoProvisionResult> {
  const enabled: string[] = [];
  const alreadyOn: string[] = [];
  const killed: string[] = [];
  const planBlocked: string[] = [];
  const unknown: string[] = [];

  // `enableTenantOverride` is a compare-and-swap loop (SEED-RS-3): a naive
  // get→merge→save would lose updates when two tenants are provisioned against
  // the same shared toggle config concurrently. CAS makes each per-tenant
  // override land atomically without a lost write.
  // ADR 1031 — plus the toggles a feature declared on `BackendFeature.demo`
  // (none in openwop-app itself, so the loop is unchanged here).
  for (const id of [...new Set([...DEMO_FEATURE_TOGGLE_IDS, ...featureDemoToggleIds()])]) {
    const before = await getStoredConfig(id);
    const result = await enableTenantOverride(id, tenantId, actor);
    if (result === 'enabled') {
      enabled.push(id);
      // ADR 0819 §4 — a per-tenant enable is an operator flip like any other.
      await recordToggleChange({ action: 'feature-toggle.tenant-enabled', id, principalId: actor, actingTenantId: tenantId, before, after: await getStoredConfig(id) });
    } else if (result === 'already-on') alreadyOn.push(id);
    else if (result === 'killed') killed.push(id);
    else unknown.push(id);
    // Say so rather than report "enabled" for a feature every seeder will skip.
    if ((result === 'enabled' || result === 'already-on') && (await resolveOne(id, { tenantId }))?.blockedBy === 'plan') planBlocked.push(id);
  }

  return { enabled, alreadyOn, killed, planBlocked, unknown };
}
