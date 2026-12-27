/**
 * unique-kill: backend/typescript/src/features/campaign-orchestration/launchEstimate.ts — an unregistered channel workflow counted as zero cost, or the launch total summed over the known channels only
 *
 * Campaign Studio CMP-08 — the launch estimate.
 *
 * Sabotages (each run, each red): an unregistered workflow counted as $0 reds 2;
 * the total summed over the known channels only reds 2; a workflow with no AI
 * steps reported as unknown reds 3; the wrong workflow id per channel reds 1 and 4.
 */
import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '../src/executor/types.js';
import { channelWorkflowId, launchEstimate } from '../src/features/campaign-orchestration/launchEstimate.js';
import { staticCostFloor, STATIC_TOKENS_PER_AI_NODE } from '../src/host/workflowCostEstimate.js';
import { CHANNEL_WORKFLOW_IDS } from '../src/features/campaign-channels/channelWorkflows.js';
import { buildChainBackedDefinition } from '../src/host/chainBackedWorkflows.js';
import { loadWorkflowChainPacks, defaultWorkflowChainPackRoots, _resetChainRegistryForTest } from '../src/host/workflowChainPackLoader.js';

const def = (workflowId: string, aiNodes: number, plainNodes = 1): WorkflowDefinition => ({
  workflowId, name: workflowId, version: '1.0.0',
  nodes: [
    ...Array.from({ length: aiNodes }, (_, i) => ({ nodeId: `ai${i}`, typeId: 'x.ai', config: { model: 'some-model' } })),
    ...Array.from({ length: plainNodes }, (_, i) => ({ nodeId: `p${i}`, typeId: 'x.plain', config: {} })),
  ],
  edges: [],
} as unknown as WorkflowDefinition);

describe('CMP-08 — launchEstimate', () => {
  it('1. each channel reads its own workflow: steps and floor per channel, and the total is their sum', async () => {
    const asked: string[] = [];
    const defs: Record<string, WorkflowDefinition> = {
      'campaign-studio.channel.landing-page': def('campaign-studio.channel.landing-page', 1),
      'campaign-studio.channel.ad-variants': def('campaign-studio.channel.ad-variants', 3),
    };
    const out = await launchEstimate(['landing_page', 'ad_variants'], async (id) => { asked.push(id); return defs[id] ?? null; });
    expect(asked).toEqual(['campaign-studio.channel.landing-page', 'campaign-studio.channel.ad-variants']);
    const one = staticCostFloor(defs['campaign-studio.channel.landing-page']!);
    const three = staticCostFloor(defs['campaign-studio.channel.ad-variants']!);
    expect(one, 'the test host has a priced model').not.toBeNull();
    expect(out.channels).toEqual([
      { channel: 'landing_page', aiSteps: 1, floorUsd: one!.floorUsd },
      { channel: 'ad_variants', aiSteps: 3, floorUsd: three!.floorUsd },
    ]);
    expect(three!.floorUsd).toBeGreaterThan(one!.floorUsd);
    expect(out.floorUsd).toBeCloseTo(one!.floorUsd + three!.floorUsd, 6);
    expect(out.model).toBe(one!.assumptions.model);
    expect(out.tokensPerStep).toEqual({ ...STATIC_TOKENS_PER_AI_NODE });
  });

  it('2. a channel whose workflow is not registered is unknown, and then so is the total (never a partial sum, never 0)', async () => {
    const out = await launchEstimate(['landing_page', 'social_posts'], async (id) => (id.endsWith('landing-page') ? def(id, 2) : null));
    expect(out.channels[1]).toEqual({ channel: 'social_posts', aiSteps: null, floorUsd: null });
    expect(out.channels[0]!.floorUsd).toBeGreaterThan(0);
    expect(out.floorUsd).toBeNull();
  });

  it('3. a workflow with no AI steps costs nothing, which is a known 0', async () => {
    const out = await launchEstimate(['creative_briefs'], async (id) => def(id, 0, 3));
    expect(out).toEqual({ channels: [{ channel: 'creative_briefs', aiSteps: 0, floorUsd: 0 }], floorUsd: 0, model: null, tokensPerStep: { ...STATIC_TOKENS_PER_AI_NODE } });
    expect(await launchEstimate([], async () => null)).toMatchObject({ channels: [], floorUsd: 0 });
  });

  it('4. the six real channel chains: the ids match the registered ones and each holds at least one AI step', async () => {
    _resetChainRegistryForTest();
    loadWorkflowChainPacks({ roots: defaultWorkflowChainPackRoots() }); // the real chain pack
    const all = ['landing_page', 'ad_variants', 'email_sequence', 'creative_briefs', 'social_posts', 'sms'] as const;
    expect(all.map(channelWorkflowId)).toEqual([...CHANNEL_WORKFLOW_IDS]);
    const out = await launchEstimate(all, async (id) => (CHANNEL_WORKFLOW_IDS.includes(id) ? buildChainBackedDefinition(id) : null));
    for (const row of out.channels) {
      expect(row.aiSteps, row.channel).toBeGreaterThanOrEqual(1);
      expect(row.floorUsd, row.channel).toBeGreaterThan(0);
    }
    expect(out.floorUsd).toBeGreaterThan(0);
  });
});
