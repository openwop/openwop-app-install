/**
 * LLM-EXCHANGE-AUDIT round 2 — bounded error-fed repair on the remaining
 * single-shot generators (they previously failed on the first invalid reply):
 *  - XCH-PROD-2: production.plan-generate retries ONCE with the failure named;
 *  - XCH-CB-3: campaign-brief.generate-kernel retries ONCE the same way;
 *  - XCH-CORE-6: core.ai.extract retries ONCE before its honest confidence-0
 *    fallback (which previously shipped raw prose on the first miss);
 *  - XCH-RAG-1: rag multi-query prefers provider-native JSON (result.data),
 *    keeping the line-split as the text fallback.
 *
 * TST-BNX-1. Red when: a repair's reply is discarded, the corrected plan/kernel
 * is not what gets persisted (savePlan / setKernel arguments are captured), the
 * extract repair's data is ignored or its fallback stops being confidence 0, or
 * multi-query stops preferring `result.data`.
 */
import { describe, expect, it } from 'vitest';
import { planGenerate } from '../../../packs/feature.production.nodes/index.mjs';
import { generateKernel } from '../../../packs/feature.campaign-brief.nodes/index.mjs';
import { extract } from '../../../packs/core.openwop.ai/index.mjs';
import { retrieverMultiQuery } from '../../../packs/core.openwop.rag/index.mjs';

// The production surface acknowledges a save as { plan } (features/production/surface.ts),
// and savePlan's cleaners always return totalBudget, timeline and capabilityAssessment objects.
const saveAck = (p: Record<string, unknown>) => ({
  plan: { planId: 'plan-1', ...p, totalBudget: p.totalBudget ?? {}, timeline: p.timeline ?? { milestones: [] }, capabilityAssessment: p.capabilityAssessment ?? {} },
});

describe('production.plan-generate bounded repair (XCH-PROD-2)', () => {
  const features = {
    production: {
      buildContext: async () => ({ teamCapabilitySection: 'TEAM: x', vendorSection: 'VENDORS: y', gaps: [] }),
      savePlan: async (p: Record<string, unknown>) => saveAck(p),
    },
  };

  it('repairs once with the failure named, then persists the corrected plan', async () => {
    const saved: Array<Record<string, unknown>> = [];
    const spyFeatures = { production: { ...features.production, savePlan: async (p: Record<string, unknown>) => { saved.push(p); return saveAck(p); } } };
    const calls: Array<{ messages: Array<{ role: string; content: string }> }> = [];
    const replies = [
      { data: { nope: true } }, // invalid — no strategySummary
      { data: { strategySummary: 'Fixed.', recommendations: [] } },
    ];
    const ctx = {
      features: spyFeatures,
      inputs: { orgId: 'o1', channels: ['email'] },
      callAI: async (req: { messages: Array<{ role: string; content: string }> }) => { calls.push(req); return replies[calls.length - 1]; },
    };
    const r = await planGenerate(ctx);
    expect(r.status).toBe('success');
    expect(calls.length).toBe(2);
    // The REPAIRED plan is what reached the store.
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ orgId: 'o1', strategySummary: 'Fixed.', recommendations: [] });
    const feedback = calls[1]!.messages[calls[1]!.messages.length - 1]!.content;
    expect(feedback).toContain('INVALID');
    expect(feedback).toContain('strategySummary');
  });

  it('fails typed after the single repair attempt', async () => {
    const ctx = { features, inputs: { orgId: 'o1', channels: ['email'] }, callAI: async () => ({ data: { nope: true } }) };
    const r = await planGenerate(ctx);
    expect(r.status).toBe('failed');
    expect(r.error?.code).toBe('generation_empty');
  });
});

describe('campaign-brief.generate-kernel bounded repair (XCH-CB-3)', () => {
  const features = {
    'campaign-brief': {
      assembleContext: async () => ({ found: true, contextText: 'CTX', brief: { briefId: 'b1', groundingPolicy: 'off' } }),
      getBrief: async () => ({ brief: { briefId: 'b1' } }),
      setKernel: async () => ({ ok: true }),
    },
  };

  it('repairs once and persists the corrected kernel', async () => {
    const kernels: Array<{ briefId: string; kernel: { headline: string } }> = [];
    const spyFeatures = { 'campaign-brief': { ...features['campaign-brief'], setKernel: async (a: { briefId: string; kernel: { headline: string } }) => { kernels.push(a); return { ok: true }; } } };
    let calls = 0;
    const replies = [
      { data: { headline: 42 } }, // invalid — headline not a string
      { data: { headline: 'H', supportingStatement: 'S', proofPoints: ['P'], primaryCta: 'Go', tone: 'bold' } }, // ADR 1020: a kernel needs ≥1 proof point
    ];
    const ctx = {
      features: spyFeatures,
      inputs: { briefId: 'b1' },
      callAI: async () => replies[Math.min(calls++, 1)],
    };
    const r = await generateKernel(ctx);
    expect(r.status).toBe('success');
    expect(calls).toBe(2);
    expect((r.outputs?.kernel as { headline: string }).headline).toBe('H');
    // The REPAIRED kernel is what was persisted on the brief.
    expect(kernels).toHaveLength(1);
    expect(kernels[0]).toMatchObject({ briefId: 'b1', kernel: { headline: 'H', supportingStatement: 'S', primaryCta: 'Go', tone: 'bold' } });
  });
});

describe('core.ai.extract bounded repair (XCH-CORE-6)', () => {
  it('repairs a prose reply once before the honest confidence-0 fallback', async () => {
    let calls = 0;
    const replies = [
      { content: 'Sure! Here is the data you asked for.' },
      { data: { name: 'Ada' } },
    ];
    const ctx = {
      config: { schema: { type: 'object', properties: { name: { type: 'string' } } } },
      inputs: { text: 'Ada wrote it.' },
      callAI: async () => replies[Math.min(calls++, 1)],
    };
    const r = await extract(ctx);
    expect(calls).toBe(2);
    expect(r.outputs).toEqual({ value: { name: 'Ada' }, confidence: 1 });
  });

  it('still falls back honestly (confidence 0) when the repair also fails', async () => {
    let calls = 0;
    const ctx = {
      config: { schema: { type: 'object' } },
      inputs: { text: 'x' },
      callAI: async () => { calls += 1; return { content: 'not json, twice' }; },
    };
    const r = await extract(ctx);
    expect(calls).toBe(2); // ONE bounded repair, no more
    expect(r.outputs).toEqual({ value: 'not json, twice', confidence: 0 });
  });
});

describe('rag multi-query prefers provider-native JSON (XCH-RAG-1)', () => {
  it('reads result.data when the provider honors the array schema', async () => {
    const ctx = {
      config: { variants: 2 },
      inputs: { query: 'base' },
      callAI: async () => ({ data: ['alt one', 'alt two'] }),
      callEmbeddings: async () => ({ embedding: [0.1, 0.2] }),
      db: { vector: { query: async () => ({ hits: [] }) } },
    };
    const r = await retrieverMultiQuery(ctx);
    expect(r.outputs?.queriesUsed).toEqual(['base', 'alt one', 'alt two']);
  });
});
