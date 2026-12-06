/**
 * ADR 1154 D10 — no two vendored agents share a label.
 *
 * The chat's agent picker and lineup show an agent by its label, so two agents
 * with one label cannot be told apart by a person. Two were both "Campaign
 * Strategist" until 2026-11-26: the orchestrator
 * (`vendor.openwop-app.campaign-orchestration.agents`) and the canvas author
 * (`vendor.openwop-app.campaign-studio.agents`, now "Campaign Planner").
 *
 * The labels are read from every pack under `packs/`, so an agent added later
 * is covered without editing this file.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const PACKS = fileURLToPath(new URL('../../../packs/', import.meta.url));

function agentLabels(): Array<{ agentId: string; label: string }> {
  const out: Array<{ agentId: string; label: string }> = [];
  for (const dir of readdirSync(PACKS)) {
    const file = join(PACKS, dir, 'pack.json');
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, 'utf8')) as { agents?: Array<{ agentId: string; label?: string }> };
    for (const agent of manifest.agents ?? []) {
      if (typeof agent.label === 'string') out.push({ agentId: agent.agentId, label: agent.label });
    }
  }
  return out;
}

describe('vendored agent labels (ADR 1154 D10)', () => {
  const agents = agentLabels();

  it('reads the agent packs (a floor, so an empty read cannot pass)', () => {
    expect(agents.length).toBeGreaterThanOrEqual(100);
  });

  it('gives every agent a label no other agent has', () => {
    const byLabel = new Map<string, string[]>();
    for (const { agentId, label } of agents) {
      const key = label.trim().toLowerCase();
      byLabel.set(key, [...(byLabel.get(key) ?? []), agentId]);
    }
    const shared = [...byLabel.entries()].filter(([, ids]) => ids.length > 1);
    expect(shared).toEqual([]);
  });

  it('keeps "Campaign Strategist" on the orchestrator and names the canvas author "Campaign Planner"', () => {
    const labelOf = (agentId: string) => agents.find((a) => a.agentId === agentId)?.label;
    expect(labelOf('vendor.openwop-app.campaign-orchestration.agents.campaign-strategist')).toBe('Campaign Strategist');
    expect(labelOf('vendor.openwop-app.campaign-studio.agents.default')).toBe('Campaign Planner');
  });
});
