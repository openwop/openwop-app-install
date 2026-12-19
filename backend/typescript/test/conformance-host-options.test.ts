/**
 * Two operator options that advertise LESS than this host implements, so the
 * conformance suite can observe the refusal of an unadvertised feature:
 *   - `OPENWOP_EVAL_SUITE_WITHHOLD=trials,fixtureErrors` drops those members
 *     from `agents.evalSuite` (RFC 0244 §G / RFC 0245 §C; createEvalRun reads
 *     the same capability, so a suite using them is refused);
 *   - `OPENWOP_AGENT_DEPLOYMENT_STATES` advertises a subset of the seven
 *     deployment states (RFC 0254 §B; planTransition refuses the rest).
 * Unset, both advertise everything, as before. A bad value fails closed.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { advertisedDeploymentStates, agentDeploymentFacet } from '../src/features/agent-deployments/capability.js';
import { evalSuiteCapability, resetRfc0244WireCache, resetRfc0245WireCache, withheldEvalFeatures } from '../src/host/evals/evalCapability.js';

const KEYS = ['OPENWOP_EVAL_SUITE_WITHHOLD', 'OPENWOP_AGENT_DEPLOYMENT_STATES', 'OPENWOP_AGENT_DEPLOYMENT'] as const;
const prior = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of KEYS) if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k];
  resetRfc0244WireCache();
  resetRfc0245WireCache();
});

describe('OPENWOP_EVAL_SUITE_WITHHOLD', () => {
  it('unset advertises trials and fixtureErrors', () => {
    resetRfc0244WireCache(true); resetRfc0245WireCache(true);
    delete process.env.OPENWOP_EVAL_SUITE_WITHHOLD;
    const cap = evalSuiteCapability();
    expect(cap.trials).toBeDefined();
    expect(cap.fixtureErrors).toBe(true);
  });

  it('withholds only the named members', () => {
    resetRfc0244WireCache(true); resetRfc0245WireCache(true);
    process.env.OPENWOP_EVAL_SUITE_WITHHOLD = 'trials';
    expect(evalSuiteCapability().trials).toBeUndefined();
    expect(evalSuiteCapability().fixtureErrors).toBe(true);
    process.env.OPENWOP_EVAL_SUITE_WITHHOLD = ' fixtureErrors , trials ';
    const cap = evalSuiteCapability();
    expect(cap.trials).toBeUndefined();
    expect(cap.fixtureErrors).toBeUndefined();
    expect(cap.fixtureMatching).toBe(true);
  });

  it('refuses an unknown member', () => {
    process.env.OPENWOP_EVAL_SUITE_WITHHOLD = 'trials,trajectory';
    expect(() => withheldEvalFeatures()).toThrow(/OPENWOP_EVAL_SUITE_WITHHOLD/);
  });
});

describe('OPENWOP_AGENT_DEPLOYMENT_STATES', () => {
  it('unset advertises all seven', () => {
    delete process.env.OPENWOP_AGENT_DEPLOYMENT_STATES;
    expect(advertisedDeploymentStates()).toHaveLength(7);
  });

  it('advertises the subset in lifecycle order', () => {
    process.env.OPENWOP_AGENT_DEPLOYMENT = 'on';
    process.env.OPENWOP_AGENT_DEPLOYMENT_STATES = 'rolled-back,active,staged,test,draft,deprecated';
    expect(agentDeploymentFacet()?.states).toEqual(['draft', 'test', 'staged', 'active', 'deprecated', 'rolled-back']);
  });

  it('refuses an unknown state or a subset without the promotion chain', () => {
    process.env.OPENWOP_AGENT_DEPLOYMENT_STATES = 'draft,test,staged,active,retired';
    expect(() => advertisedDeploymentStates()).toThrow(/not a deployment state/);
    process.env.OPENWOP_AGENT_DEPLOYMENT_STATES = 'draft,staged,active';
    expect(() => advertisedDeploymentStates()).toThrow(/must keep test/);
  });
});

describe('a malformed value refuses the boot, not discovery', () => {
  // Both registration hooks validate first, before they touch their deps, so a typo stops
  // the server at start instead of throwing inside every discovery read.
  it('OPENWOP_AGENT_DEPLOYMENT_STATES: the feature registration throws', async () => {
    const { agentDeploymentsFeature } = await import('../src/features/agent-deployments/feature.js');
    process.env.OPENWOP_AGENT_DEPLOYMENT_STATES = 'draft,actve';
    expect(() => agentDeploymentsFeature.registerRoutes!({} as never)).toThrow(/OPENWOP_AGENT_DEPLOYMENT_STATES/);
  });

  it('OPENWOP_EVAL_SUITE_WITHHOLD: the eval route registration throws', async () => {
    const { registerAgentEvalRoutes } = await import('../src/routes/agentEvals.js');
    process.env.OPENWOP_EVAL_SUITE_WITHHOLD = 'trails';
    expect(() => registerAgentEvalRoutes({} as never, {} as never)).toThrow(/OPENWOP_EVAL_SUITE_WITHHOLD/);
  });
});
