/**
 * Core-shrink S6 (ADR 1241 Wave 0, SYNTHESIS D-viii) — advertisement requires
 * registration.
 *
 * Four discovery facets used to be decided by an env flag read inside
 * `routes/discovery.ts`, which imported the serving feature to build them:
 * `agents.deployment` (agent-deployments), `agents.proposals` (proposals),
 * `agents.goals` (goals) and `dataResidency` (cdp). A slim build that left the
 * feature out but kept the env flag would have advertised a capability nothing
 * serves: a dishonest wire claim.
 *
 * Now the serving feature registers a reader for each facet it serves (from its
 * `feature.ts`), and discovery emits a facet only when a reader is registered
 * AND that reader returns a value. The readers are the features' existing ONE
 * builders, so with every feature composed (the default distribution) the
 * advertisement is byte-identical.
 *
 * The boot check (`assertDiscoveryFacetsBacked`, called by `createApp` after the
 * features register) refuses to start a host whose env flag enables a facet whose
 * feature is not composed. It names the flag and the missing feature. This is the
 * same posture as the ADR 0621 session-authority assertion: a silent withhold
 * would leave the operator believing a capability is on.
 *
 * Host-internal; no wire change (the facets' shapes are untouched).
 */
import { createLogger } from '../observability/logger.js';
import { agentDeploymentEnabled } from './agentDeploymentFlag.js';

const log = createLogger('host.discoveryFacets');

/** The facets discovery reads through this seam. */
export type DiscoveryFacetId = 'agents.deployment' | 'agents.proposals' | 'agents.goals' | 'dataResidency';

/** The facet's value (its feature's ONE builder), or null when the feature says off. */
export type DiscoveryFacetReader = () => object | null;

interface GatedFacetSpec {
  facet: DiscoveryFacetId;
  /** The feature that serves it, and so must register its reader. */
  featureId: string;
  /** The env flag that turns the facet on. */
  envFlag: string;
  envEnabled: () => boolean;
}

/**
 * The env flags that light a seam facet, and the feature each one needs. Kept in
 * core because the check exists for builds where the feature, and so anything it
 * could declare, is absent. Each predicate mirrors the feature's own gate
 * (`agentDeploymentEnabled`, `proposalsFacet`, the goals gate, `dataResidencyEnabled`).
 */
export const GATED_DISCOVERY_FACETS: readonly GatedFacetSpec[] = [
  { facet: 'agents.deployment', featureId: 'agent-deployments', envFlag: 'OPENWOP_AGENT_DEPLOYMENT', envEnabled: agentDeploymentEnabled },
  { facet: 'agents.proposals', featureId: 'proposals', envFlag: 'OPENWOP_PROPOSALS_ENABLED', envEnabled: () => process.env.OPENWOP_PROPOSALS_ENABLED === 'true' },
  { facet: 'agents.goals', featureId: 'goals', envFlag: 'OPENWOP_GOALS_ENABLED', envEnabled: () => process.env.OPENWOP_GOALS_ENABLED === 'true' },
  { facet: 'dataResidency', featureId: 'cdp', envFlag: 'OPENWOP_DATA_RESIDENCY_ENABLED', envEnabled: () => process.env.OPENWOP_DATA_RESIDENCY_ENABLED === 'true' },
];

const readers = new Map<DiscoveryFacetId, { featureId: string; read: DiscoveryFacetReader }>();

/** Feature registration seam — called at boot by the feature that serves `facet`. */
export function registerDiscoveryFacet(facet: DiscoveryFacetId, featureId: string, read: DiscoveryFacetReader): void {
  readers.set(facet, { featureId, read });
}

/** True when a feature registered a reader for `facet`. */
export function isDiscoveryFacetRegistered(facet: DiscoveryFacetId): boolean {
  return readers.has(facet);
}

/** Test-only: forget every registration. */
export function __resetDiscoveryFacets(): void {
  readers.clear();
}

/** The facet's advertised value, or null (not registered, or its reader says off). */
export function discoveryFacet(facet: DiscoveryFacetId): object | null {
  const entry = readers.get(facet);
  return entry ? entry.read() : null;
}

/** One message per env flag that enables a facet no composed feature serves. */
export function unbackedDiscoveryFacets(): string[] {
  return GATED_DISCOVERY_FACETS
    .filter((g) => g.envEnabled() && !readers.has(g.facet))
    .map((g) => `${g.envFlag} enables the "${g.facet}" discovery facet, but the "${g.featureId}" feature that serves it is not in this build. Remove the flag or compose the feature.`);
}

/** Boot check (createApp, after feature registration): refuse an unbacked flag. */
export function assertDiscoveryFacetsBacked(): void {
  const errors = unbackedDiscoveryFacets();
  if (errors.length === 0) return;
  for (const error of errors) log.error('discovery_facet_unbacked', { error });
  throw new Error(`ADR 1241 S6: ${errors.join(' ')}`);
}
