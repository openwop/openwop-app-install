/**
 * Core-shrink Wave 1 (ADR 1241; ADR 1106 addendum 2026-12-11) — agent-deployments
 * leaves core for the `governance` bundle. The boot-free half; the routes and the
 * executor lanes are driven through a real boot in
 * `core-shrink-w1-agent-deployments-toggle.test.ts`.
 *
 * Breaks if:
 *  - the catalog puts agent-deployments back in core, or out of `governance`;
 *  - its toggle stops being registered default ON (the stock distribution would
 *    change), or loses the Governance category;
 *  - the boot check stops refusing `OPENWOP_AGENT_VERSIONS=on` when no feature
 *    registered the serving resolver, or fires when one did or the flag is off;
 *  - `createApp` stops running that check after the features register;
 *  - a toggle-store or entitlement fault stops reading as `fault` (each executor
 *    lane fails closed on it), or a plan/toggle refusal stops reading as `off`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertAgentServingBacked, registerAgentServingResolver, unbackedAgentServing } from '../src/host/agentServing.js';
import { agentDeploymentsFeature, deploymentsAccessFor } from '../src/features/agent-deployments/feature.js';
import type { ResolvedAssignment } from '../src/host/featureToggles/types.js';

const ID = 'agent-deployments';
const BUNDLES = join(import.meta.dirname, '../../../distributions/bundles.json');

describe('core-shrink W1 — the catalog and the toggle', () => {
  const catalog = JSON.parse(readFileSync(BUNDLES, 'utf8')) as { core: string[]; bundles: Record<string, { features: string[] }> };

  it('is not core, and is sold in governance', () => {
    expect(catalog.core).not.toContain(ID);
    expect(catalog.bundles.governance?.features).toContain(ID);
    expect(Object.entries(catalog.bundles).filter(([, b]) => b.features.includes(ID)).map(([k]) => k)).toEqual(['governance']);
  });

  it('registers a default-ON Governance toggle under its own id', () => {
    expect(agentDeploymentsFeature.id).toBe(ID);
    expect(agentDeploymentsFeature.toggleDefault).toMatchObject({ id: ID, status: 'on', category: 'Governance', bucketUnit: 'tenant' });
  });
});

describe('core-shrink W1 — the OPENWOP_AGENT_VERSIONS boot check', () => {
  let saved: string | undefined;
  beforeEach(() => { saved = process.env.OPENWOP_AGENT_VERSIONS; delete process.env.OPENWOP_AGENT_VERSIONS; });
  afterEach(() => {
    if (saved === undefined) delete process.env.OPENWOP_AGENT_VERSIONS; else process.env.OPENWOP_AGENT_VERSIONS = saved;
    registerAgentServingResolver(undefined);
  });

  it('flag on, no feature registered the resolver: names the flag and the feature, and refuses', () => {
    process.env.OPENWOP_AGENT_VERSIONS = 'on';
    registerAgentServingResolver(undefined);
    expect(unbackedAgentServing()).toMatch(/OPENWOP_AGENT_VERSIONS=on.*"agent-deployments"/);
    expect(() => assertAgentServingBacked()).toThrow(/ADR 1241 W1/);
  });

  it('passes when the flag is off, and when a resolver is registered', () => {
    expect(unbackedAgentServing()).toBeNull();
    expect(() => assertAgentServingBacked()).not.toThrow();
    process.env.OPENWOP_AGENT_VERSIONS = 'on';
    registerAgentServingResolver(async () => undefined);
    expect(unbackedAgentServing()).toBeNull();
    expect(() => assertAgentServingBacked()).not.toThrow();
  });

  it('createApp runs it after feature registration', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'index.ts'), 'utf8');
    const reg = src.indexOf('registerAllRoutes({');
    const check = src.indexOf('assertAgentServingBacked();');
    expect(reg).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(reg);
  });
});

describe('core-shrink W1 — the executor lanes read the workspace switch', () => {
  const assignment = (over: Partial<ResolvedAssignment>): ResolvedAssignment => ({ id: ID, status: 'on', enabled: true, variant: null, ...over });

  it('on → on; toggle off or plan refusal → off; an unreadable entitlement or a throw → fault', async () => {
    expect(await deploymentsAccessFor('t', async () => assignment({}))).toBe('on');
    expect(await deploymentsAccessFor('t', async () => assignment({ status: 'off', enabled: false }))).toBe('off');
    expect(await deploymentsAccessFor('t', async () => null)).toBe('off');
    expect(await deploymentsAccessFor('t', async () => assignment({ enabled: false, blockedBy: 'plan' }))).toBe('off');
    expect(await deploymentsAccessFor('t', async () => assignment({ enabled: false, blockedBy: 'unresolved' }))).toBe('fault');
    expect(await deploymentsAccessFor('t', async () => { throw new Error('toggle store down'); })).toBe('fault');
  });
});
