/**
 * Campaign Studio CMP-08 — what a launch will produce, and a floor for its AI
 * cost, before anything is generated.
 *
 * Per channel of the campaign: how many AI steps its workflow holds and the
 * static cost floor for them (`host/workflowCostEstimate.ts`, the same disclosed
 * assumption the builder's estimate uses: a fixed token count per AI step at the
 * default priced model). It reads the registered workflow definitions only. It
 * reads no run and no spend, so it carries nothing from another client.
 *
 * A floor is a lower bound, not a forecast: a real step usually costs more, and
 * a retry or a refine adds to it. The page says so.
 *
 * Unknown is never zero. A channel whose workflow is not registered, or a host
 * with no priced model, has `floorUsd: null`, and then so does the total.
 */
import type { WorkflowDefinition } from '../../executor/types.js';
import { getRegisteredWorkflowAsync } from '../../host/workflowsRegistry.js';
import { aiNodeCount, staticCostFloor, STATIC_TOKENS_PER_AI_NODE } from '../../host/workflowCostEstimate.js';
import type { CampaignChannel } from '../campaign-brief/types.js';

export interface ChannelLaunchEstimate {
  channel: CampaignChannel;
  /** AI steps in the channel's workflow; null when the workflow is not registered. */
  aiSteps: number | null;
  /** The static floor for those steps; 0 when there are none; null when unknown. */
  floorUsd: number | null;
}
export interface LaunchEstimate {
  channels: ChannelLaunchEstimate[];
  /** The sum of the channel floors; null when any channel's floor is unknown. */
  floorUsd: number | null;
  /** The priced model the floor assumes; null when no floor could be computed. */
  model: string | null;
  /** The disclosed assumption: tokens per AI step. */
  tokensPerStep: { input: number; output: number };
}

export const channelWorkflowId = (channel: CampaignChannel): string => `campaign-studio.channel.${channel.replace(/_/g, '-')}`;

export async function launchEstimate(
  channels: readonly CampaignChannel[],
  resolve: (workflowId: string) => Promise<WorkflowDefinition | null> = getRegisteredWorkflowAsync,
): Promise<LaunchEstimate> {
  let model: string | null = null;
  const rows: ChannelLaunchEstimate[] = [];
  for (const channel of channels) {
    const def = await resolve(channelWorkflowId(channel));
    if (!def) { rows.push({ channel, aiSteps: null, floorUsd: null }); continue; }
    const aiSteps = aiNodeCount(def);
    if (aiSteps === 0) { rows.push({ channel, aiSteps: 0, floorUsd: 0 }); continue; }
    const floor = staticCostFloor(def);
    if (floor) model = floor.assumptions.model;
    rows.push({ channel, aiSteps, floorUsd: floor ? floor.floorUsd : null });
  }
  const known = rows.every((r) => r.floorUsd !== null);
  return {
    channels: rows,
    floorUsd: known ? Number(rows.reduce((sum, r) => sum + (r.floorUsd ?? 0), 0).toFixed(6)) : null,
    model,
    tokensPerStep: { ...STATIC_TOKENS_PER_AI_NODE },
  };
}
