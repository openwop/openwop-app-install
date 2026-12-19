/**
 * ADR 1005 D1 — the ONE reading of the `agents.deployment` advertisement, shared
 * by discovery, the routes and the channel resolver so they cannot disagree.
 * Presence is the claim: the v2 facet is closed and has no `supported` member.
 */

import { agentDeploymentEnabled } from '../../host/agentDeploymentFlag.js';
import { DEPLOYMENT_STATES, type DeploymentState } from './types.js';

export interface AgentDeploymentFacet {
  channels: string[];
  canary: true;
  rollback: true;
  states: DeploymentState[];
}

/** Channels a promote may bind. `latest` is resolved, never bound. */
export const BINDABLE_CHANNELS = ['stable', 'canary'] as const;
export const LATEST_CHANNEL = 'latest';

/** The promotion chain this host walks; an advertised subset keeps all of it. */
const PROMOTION_CHAIN: readonly DeploymentState[] = ['draft', 'test', 'staged', 'active'];

/**
 * RFC 0254 §B — `OPENWOP_AGENT_DEPLOYMENT_STATES` advertises a subset of the
 * seven states (comma-separated). A transition into a state outside it is
 * refused `400 validation_error` (service.ts planTransition), which is what
 * makes that refusal observable. The subset MUST keep the promotion chain; an
 * unknown or missing state fails closed rather than advertising all seven.
 */
export function advertisedDeploymentStates(): DeploymentState[] {
  const raw = process.env.OPENWOP_AGENT_DEPLOYMENT_STATES?.trim();
  if (!raw) return [...DEPLOYMENT_STATES];
  const want = new Set(raw.split(',').map((x) => x.trim()).filter(Boolean));
  for (const v of want) if (!(DEPLOYMENT_STATES as readonly string[]).includes(v)) throw new Error(`OPENWOP_AGENT_DEPLOYMENT_STATES: ${JSON.stringify(v)} is not a deployment state`);
  const missing = PROMOTION_CHAIN.filter((s) => !want.has(s));
  if (missing.length > 0) throw new Error(`OPENWOP_AGENT_DEPLOYMENT_STATES must keep ${missing.join(', ')}`);
  return DEPLOYMENT_STATES.filter((s) => want.has(s));
}

export function agentDeploymentFacet(): AgentDeploymentFacet | null {
  if (!agentDeploymentEnabled()) return null;
  return { channels: [...BINDABLE_CHANNELS, LATEST_CHANNEL], canary: true, rollback: true, states: advertisedDeploymentStates() };
}
