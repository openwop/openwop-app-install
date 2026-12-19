/**
 * Core-shrink S6 (ADR 1241 Wave 0, SYNTHESIS D-viii) — advertisement requires
 * registration.
 *
 * Breaks if:
 *  - discovery emits a seam facet nobody registered (a slim build with the env
 *    flag set would advertise a capability it does not serve);
 *  - a registered facet stops being exactly its feature's ONE builder (parity);
 *  - the boot check stops naming an env flag whose feature is absent, or fires
 *    when every flagged feature is composed;
 *  - `createApp` stops running the boot check;
 *  - `routes/discovery.ts` imports one of the four features again.
 * Byte-identity of the served document is pinned by
 * `core-shrink-s6-well-known-snapshot.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  __resetDiscoveryFacets,
  assertDiscoveryFacetsBacked,
  discoveryFacet,
  GATED_DISCOVERY_FACETS,
  isDiscoveryFacetRegistered,
  registerDiscoveryFacet,
  unbackedDiscoveryFacets,
} from '../src/host/discoveryFacets.js';
import { agentsCapability } from '../src/routes/discovery.js';
import { agentDeploymentFacet } from '../src/features/agent-deployments/capability.js';
import { proposalsFacet } from '../src/features/proposals/capability.js';
import { goalsFacet } from '../src/features/goals/capability.js';
import { dataResidencyFacet } from '../src/features/cdp/dataResidency.js';

const FLAGS: Record<string, string> = {
  OPENWOP_AGENT_DEPLOYMENT: 'on',
  OPENWOP_PROPOSALS_ENABLED: 'true',
  OPENWOP_GOALS_ENABLED: 'true',
  OPENWOP_DATA_RESIDENCY_ENABLED: 'true',
  OPENWOP_DATA_RESIDENCY_REGIONS: 'eu,us',
};
const saved: Record<string, string | undefined> = {};
const flagsOn = () => { for (const [k, v] of Object.entries(FLAGS)) process.env[k] = v; };

function registerAll(): void {
  registerDiscoveryFacet('agents.deployment', 'agent-deployments', agentDeploymentFacet);
  registerDiscoveryFacet('agents.proposals', 'proposals', proposalsFacet);
  registerDiscoveryFacet('agents.goals', 'goals', goalsFacet);
  registerDiscoveryFacet('dataResidency', 'cdp', dataResidencyFacet);
}

beforeEach(() => {
  for (const k of Object.keys(FLAGS)) { saved[k] = process.env[k]; delete process.env[k]; }
  __resetDiscoveryFacets();
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  __resetDiscoveryFacets();
});

describe('core-shrink S6 — unregistered facets are never emitted', () => {
  it('env ON, nothing registered: every seam facet is null and agents carries none of them', () => {
    flagsOn();
    for (const g of GATED_DISCOVERY_FACETS) expect(discoveryFacet(g.facet), g.facet).toBeNull();
    const agents = agentsCapability();
    expect(agents['deployment']).toBeUndefined();
    expect(agents['proposals']).toBeUndefined();
    expect(agents['goals']).toBeUndefined();
  });
});

describe('core-shrink S6 — registered facets are their feature builders (parity)', () => {
  it.each([false, true])('flags %s: discoveryFacet equals the builder, and agents carries what the builder says', (on) => {
    if (on) flagsOn();
    registerAll();
    expect(discoveryFacet('agents.deployment')).toEqual(agentDeploymentFacet());
    expect(discoveryFacet('agents.proposals')).toEqual(proposalsFacet());
    expect(discoveryFacet('agents.goals')).toEqual(goalsFacet());
    expect(discoveryFacet('dataResidency')).toEqual(dataResidencyFacet());
    const agents = agentsCapability();
    expect(agents['deployment']).toEqual(agentDeploymentFacet() ?? undefined);
    expect(agents['goals']).toEqual(goalsFacet() ?? undefined);
    expect(agents['proposals']).toEqual(proposalsFacet() ?? undefined);
    if (on) {
      // Not vacuous: the lit arm really lights (proposals depends on the pinned
      // schemas registering an installer, so it is not asserted lit here).
      expect(agents['deployment']).toBeDefined();
      expect(agents['goals']).toEqual({ judge: 'verifier', continuation: ['schedule', 'manual'], requiresBounds: true });
      expect(discoveryFacet('dataResidency')).toEqual({ regions: ['eu', 'us'] });
    }
  });
});

describe('core-shrink S6 — boot check', () => {
  it('names each env flag whose feature is absent, and refuses', () => {
    flagsOn();
    registerDiscoveryFacet('agents.proposals', 'proposals', proposalsFacet);
    const errors = unbackedDiscoveryFacets();
    expect(errors).toHaveLength(3);
    expect(errors.join('\n')).toMatch(/OPENWOP_AGENT_DEPLOYMENT.*agent-deployments/);
    expect(errors.join('\n')).toMatch(/OPENWOP_GOALS_ENABLED.*goals/);
    expect(errors.join('\n')).toMatch(/OPENWOP_DATA_RESIDENCY_ENABLED.*cdp/);
    expect(() => assertDiscoveryFacetsBacked()).toThrow(/ADR 1241 S6/);
  });

  it('passes when every flagged facet is registered, and when no flag is on', () => {
    expect(() => assertDiscoveryFacetsBacked()).not.toThrow();
    flagsOn();
    registerAll();
    expect(unbackedDiscoveryFacets()).toEqual([]);
    expect(() => assertDiscoveryFacetsBacked()).not.toThrow();
    expect(GATED_DISCOVERY_FACETS.every((g) => isDiscoveryFacetRegistered(g.facet))).toBe(true);
  });

  it('createApp runs it after feature registration', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
    const reg = src.indexOf('registerAllRoutes({');
    const check = src.indexOf('assertDiscoveryFacetsBacked();');
    expect(reg).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(reg);
  });
});

describe('core-shrink S6 — discovery is closed over these features', () => {
  it('routes/discovery.ts imports none of goals, proposals, agent-deployments, cdp', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'routes', 'discovery.ts'), 'utf8');
    expect(src).not.toMatch(/from\s+['"][^'"]*features\/(goals|proposals|agent-deployments|cdp)\//);
  });
});
