/**
 * CFP-1 repair (CHAT-FIRST-PORT-AUDIT #1, E6) — the Funnel Architect's real
 * chat tools. The pack allowlisted five NODE typeIds nothing projected, so the
 * persona could call nothing (theater). These tools make the exchange real,
 * sharing the routes' authority: reads FAIL EMPTY without an acting user, the
 * write is DRAFT-ONLY, and no publish/experiment tool is ever registered.
 * Boots the REAL app (the `registerFeatureAgentTool` seam dispatch uses).
 *
 * TST-DEB-3 — red when: a read stops failing empty for a turn with no acting
 * user or with the toggle off, the draft write stops failing typed
 * (`acting_user_required` / `feature_disabled`), a non-draft funnel becomes
 * revisable, or the pack allowlist gains a tool. The empty-read cases SEED a real
 * funnel first, so an empty answer is the gate and not an empty store.
 */
import http from 'node:http';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createAgentToolProvider, builtinAgentToolIds } from '../src/host/agentToolProvider.js';
import {
  FUNNELS_LIST_TOOL_ID,
  FUNNELS_GET_TOOL_ID,
  FUNNELS_STEP_STATS_TOOL_ID,
  FUNNELS_DRAFT_TOOL_ID,
  FUNNELS_BLUEPRINTS_TOOL_ID,
  FUNNELS_GENERATE_TOOL_ID,
} from '../src/features/funnels/agentTools.js';
import { archiveFunnel, __resetFunnels } from '../src/features/funnels/funnelsService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createOrg, listOrgs } from '../src/host/accessControlService.js';
import { createPage } from '../src/features/cms/cmsService.js';

const TENANT = 'default';
const ALL_IDS = [FUNNELS_LIST_TOOL_ID, FUNNELS_GET_TOOL_ID, FUNNELS_STEP_STATS_TOOL_ID, FUNNELS_DRAFT_TOOL_ID, FUNNELS_BLUEPRINTS_TOOL_ID, FUNNELS_GENERATE_TOOL_ID];
/** ADR 0948 D5 — the architect reads the brief and the pages before it writes. */
const READ_BEFORE_WRITE = ['openwop:campaign-brief.get-brief', 'openwop:cms.get-page'];

let server: http.Server;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_AUTH_DISABLE_COOKIES = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { void (server.address() as AddressInfo); res(); }); });
  // The org RBAC gate mirrors the HTTP route path — the sole org auto-resolves
  // and its owner (`u-1`) holds workspace:write (the app-builder test precedent).
  await createOrg({ tenantId: TENANT, createdBy: 'u-1', name: 'Acme', ownerSubject: 'u-1' });
  await __resetFunnels();
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

const setFunnels = async (status: 'on' | 'off'): Promise<void> => {
  const d = getToggleDefault('funnels');
  if (d) await saveConfig({ ...d, status }, 'test');
};

function provider(scope: { actingUserId?: string; runId?: string } = {}) {
  return createAgentToolProvider({ tenantId: TENANT, ...scope });
}
const parse = (content: string): Record<string, unknown> => JSON.parse(content) as Record<string, unknown>;

/** Draft a real funnel through the human-initiated path (toggle must be on). */
async function seedDraft(name: string): Promise<string> {
  const created = parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { name } })).content);
  expect(created).toMatchObject({ status: 'draft' });
  return created.funnelId as string;
}

describe('CFP-1 — the funnels agent tools register + the allowlist matches', () => {
  it('all six tools register into the builtin surface (so dispatch can offer them)', () => {
    const ids = builtinAgentToolIds();
    for (const id of ALL_IDS) expect(ids).toContain(id);
  });

  it('the pack allowlist is EXACTLY the funnels tools plus the two read-before-write reads (no dropped node typeIds)', () => {
    const packDir = new URL('../../../packs/vendor.openwop-app.funnels.agents/', import.meta.url);
    const manifest = JSON.parse(readFileSync(new URL('pack.json', packDir), 'utf8')) as {
      agents: { toolAllowlist: string[] }[];
    };
    expect([...manifest.agents[0]!.toolAllowlist].sort()).toEqual([...ALL_IDS, ...READ_BEFORE_WRITE].sort());
  });

  it('registers NO publish / unpublish / archive / experiment agent tool (draft-only firewall)', () => {
    const funnelToolIds = builtinAgentToolIds().filter((id) => id.startsWith('openwop:funnels.'));
    expect(funnelToolIds.sort()).toEqual([...ALL_IDS].sort());
    for (const id of funnelToolIds) {
      expect(id).not.toMatch(/publish|unpublish|archive|experiment/);
    }
  });
});

describe('CFP-1 — authority parity: reads FAIL EMPTY without an acting user', () => {
  it('list/get/step-stats return empty payloads for a turn with no human principal', async () => {
    await setFunnels('on');
    const funnelId = await seedDraft('No-Actor Seed');
    // Positive control: the human-initiated turn DOES see the seeded funnel.
    const seen = parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: FUNNELS_LIST_TOOL_ID, input: {} })).content);
    expect((seen.funnels as { funnelId: string }[]).map((f) => f.funnelId)).toContain(funnelId);
    const p = provider(); // no actingUserId — a scheduled/system turn
    expect(parse((await p.executeTool({ name: FUNNELS_LIST_TOOL_ID, input: {} })).content)).toEqual({ funnels: [] });
    expect(parse((await p.executeTool({ name: FUNNELS_GET_TOOL_ID, input: { funnelId } })).content)).toEqual({ funnel: null });
    expect(parse((await p.executeTool({ name: FUNNELS_STEP_STATS_TOOL_ID, input: { funnelId } })).content)).toEqual({ steps: {}, days: 0 });
  });

  it('the draft write FAILS TYPED without an acting user (never a silent no-op)', async () => {
    const out = await provider().executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { name: 'X' } });
    expect(out.isError).toBe(true);
    expect(parse(out.content)).toMatchObject({ error: 'acting_user_required' });
  });
});

describe('CFP-1 — org authority: a person without access to the org is refused', () => {
  it('a non-member of the org can neither read nor draft its funnels through the agent', async () => {
    await setFunnels('on');
    const funnelId = await seedDraft('Members Only');
    const outsider = provider({ actingUserId: 'u-not-a-member' });
    for (const [name, input] of [
      [FUNNELS_LIST_TOOL_ID, {}], [FUNNELS_GET_TOOL_ID, { funnelId }], [FUNNELS_DRAFT_TOOL_ID, { funnelId, name: 'Taken over' }],
    ] as const) {
      const out = await outsider.executeTool({ name, input });
      expect(out.isError, name).toBe(true);
      expect(parse(out.content), name).toMatchObject({ error: 'forbidden_scope' });
    }
    const kept = parse((await provider({ actingUserId: 'u-1' }).executeTool({ name: FUNNELS_GET_TOOL_ID, input: { funnelId } })).content);
    expect((kept.funnel as { name: string }).name).toBe('Members Only');
  });
});

describe('CFP-1 — toggle honesty: every tool fails closed when funnels is off', () => {
  it('reads fail EMPTY and only the write stays typed when the toggle is off', async () => {
    await setFunnels('on');
    const funnelId = await seedDraft('Toggle Seed');
    await setFunnels('off');
    try {
      const p = provider({ actingUserId: 'u-1' });
      // reads: empty (not typed) — the model just sees nothing; the loop is not derailed.
      const list = await p.executeTool({ name: FUNNELS_LIST_TOOL_ID, input: {} });
      expect(list.isError).toBeUndefined();
      expect(parse(list.content)).toEqual({ funnels: [] });
      const get = await p.executeTool({ name: FUNNELS_GET_TOOL_ID, input: { funnelId } });
      expect(get.isError).toBeUndefined();
      expect(parse(get.content)).toEqual({ funnel: null });
      const stats = await p.executeTool({ name: FUNNELS_STEP_STATS_TOOL_ID, input: { funnelId } });
      expect(stats.isError).toBeUndefined();
      expect(parse(stats.content)).toEqual({ steps: {}, days: 0 });
      // write: typed feature_disabled.
      const draft = await p.executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { funnelId, name: 'X' } });
      expect(draft.isError).toBe(true);
      expect(parse(draft.content)).toMatchObject({ error: 'feature_disabled' });
    } finally {
      await setFunnels('on');
    }
  });
});

describe('CFP-1 — happy path: draft → list → get → step-stats (draft-only)', () => {
  it('drafts a new funnel as status:draft, then reads it back', async () => {
    await setFunnels('on');
    const p = provider({ actingUserId: 'u-1' });

    const created = parse((await p.executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { name: 'Launch Funnel' } })).content);
    expect(created).toMatchObject({ status: 'draft', proposed: true });
    const funnelId = created.funnelId as string;
    expect(funnelId).toBeTruthy();

    const list = parse((await p.executeTool({ name: FUNNELS_LIST_TOOL_ID, input: {} })).content);
    expect((list.funnels as { funnelId: string }[]).some((f) => f.funnelId === funnelId)).toBe(true);

    const got = parse((await p.executeTool({ name: FUNNELS_GET_TOOL_ID, input: { funnelId } })).content);
    expect((got.funnel as { name: string; status: string }).name).toBe('Launch Funnel');
    expect((got.funnel as { status: string }).status).toBe('draft');

    const stats = parse((await p.executeTool({ name: FUNNELS_STEP_STATS_TOOL_ID, input: { funnelId } })).content);
    expect(stats).toMatchObject({ funnelId, steps: {}, days: 0 });
  });

  it('a fallback on the first step is refused, and the agent is told why (ADR-1326 D1)', async () => {
    await setFunnels('on');
    const [org] = await listOrgs(TENANT);
    const { pageId } = await createPage({ tenantId: TENANT, orgId: org!.orgId, title: 'Entry', createdBy: 'u-1' });
    const draft = (first: Record<string, unknown>) => provider({ actingUserId: 'u-1' }).executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { name: 'Entry Funnel', orgId: org!.orgId, steps: [{ stepId: 'a', kind: 'landing', pageId, ...first }, { stepId: 'b', kind: 'thankyou', pageId }] } });
    const refused = await draft({ whenUnavailable: 'b' });
    expect([refused.isError, refused.content.includes('The first step cannot name a step to use')]).toEqual([true, true]);
    expect((await draft({})).isError, 'the same funnel without it').toBeFalsy();
  });

  it('revising a NON-draft funnel is refused (the public surface stays human-owned)', async () => {
    await setFunnels('on');
    const p = provider({ actingUserId: 'u-1' });
    const created = parse((await p.executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { name: 'To Archive' } })).content);
    const funnelId = created.funnelId as string;
    // Take it out of draft the way an operator would; the agent must then refuse.
    const [org] = await listOrgs(TENANT);
    await archiveFunnel(TENANT, org!.orgId, funnelId);
    const refused = await p.executeTool({ name: FUNNELS_DRAFT_TOOL_ID, input: { funnelId, steps: [] } });
    expect(refused.isError).toBe(true);
    expect(parse(refused.content)).toMatchObject({ error: 'not_draft' });
  });

  it('a get for a missing funnel is a typed not_found (no existence leak)', async () => {
    await setFunnels('on');
    const out = await provider({ actingUserId: 'u-1' }).executeTool({ name: FUNNELS_GET_TOOL_ID, input: { funnelId: 'nope' } });
    expect(out.isError).toBe(true);
    expect(parse(out.content)).toMatchObject({ error: 'not_found' });
  });
});
