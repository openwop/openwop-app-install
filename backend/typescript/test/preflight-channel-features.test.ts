/**
 * ISS-060 (setup leg, CasaVoga acceptance) — the campaign preflight names each
 * enabled channel whose post-approval feature is off, BEFORE any run drafts it.
 *
 * Before this, `runPreflight` checked no channel feature: a campaign with the
 * landing page on and CMS off (or creative briefs on and Creative Briefs off)
 * passed, each channel drafted at the person's AI spend, raised an approval
 * card, and was refused or skipped only after the approval.
 *
 *   - a REQUIRED feature that is off blocks the launch (`missing`, blocking);
 *   - an OPTIONAL one (the channel would skip) is a warning, never a blocker;
 *   - a disabled channel is not asked about; ad variants' Documents fallback is
 *     not asked (the ad-account item covers it);
 *   - the channel → post-approval node table is the chain pack's own
 *     `approve → <node>` edge, and the features come from the one per-node
 *     table (NODE_FEATURE_REQUIREMENTS), not a copy.
 *
 * Real app (memory storage, cookie sessions), real HTTP.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { signSession, COOKIE_TTL_SECONDS } from '../src/middleware/cookieSession.js';
import { createMember, createOrg, createWorkspace } from '../src/host/accessControlService.js';
import { upsertFromPrincipal } from '../src/features/users/usersService.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { CAMPAIGN_CHANNELS, type CampaignChannel } from '../src/features/campaign-brief/types.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import { CHANNEL_POST_APPROVAL_NODE, channelFeatureNeeds } from '../src/features/campaign-orchestration/preflight.js';

let BASE: string;
let server: http.Server;
let TENANT: string;
let cookie: string;
let adminUser: string;
let orgA: string;
let n = 0;

interface Item { id: string; status: string; blocking: boolean; missing?: string[] }

async function setToggle(id: string, on: boolean): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`no toggle ${id}`);
  await saveConfig({ ...d, status: on ? 'on' : 'off' }, 'test');
}

async function withOff<T>(ids: string[], fn: () => Promise<T>): Promise<T> {
  for (const id of ids) await setToggle(id, false);
  try { return await fn(); } finally { for (const id of ids) await setToggle(id, true); }
}

async function campaignWith(channels: Array<{ type: CampaignChannel; enabled: boolean }>): Promise<string> {
  const brief = await createBrief(TENANT, orgA, adminUser, {
    name: `Channels ${n++}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: channels.map((c) => ({ ...c, config: {} })),
  });
  return (await ensureDraftCampaign(TENANT, brief, adminUser)).campaign.id;
}

async function preflight(campaignId: string): Promise<{ ready: boolean; items: Item[] }> {
  const res = await fetch(`${BASE}/host/openwop-app/campaign-orchestration/campaigns/${campaignId}/preflight`, { headers: { cookie } });
  const body = await res.json() as { preflight: { ready: boolean; items: Item[] } };
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.preflight;
}

const channelItem = (p: { items: Item[] }): Item | undefined => p.items.find((i) => i.id === 'channel-features');

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['campaign-orchestration', 'campaign-brief', 'email', 'documents', 'creative-briefs']) await setToggle(id, true);
  const ws = await createWorkspace({ name: 'Channel Features Agency', ownerSubject: 'oidc:cf-owner' });
  TENANT = ws.tenantId;
  const admin = await upsertFromPrincipal({ tenantId: TENANT, principalId: 'oidc:cf-admin', source: 'oidc' });
  adminUser = admin.userId;
  await createMember({ tenantId: TENANT, orgId: TENANT, subject: admin.userId, displayName: 'Admin', roles: ['admin'] });
  orgA = (await createOrg({ tenantId: TENANT, createdBy: 'seed', name: 'Client A' })).orgId;
  await createMember({ tenantId: TENANT, orgId: orgA, subject: admin.userId, displayName: 'Admin', roles: ['editor'] });
  const now = Math.floor(Date.now() / 1000);
  cookie = `__session=${signSession({ sid: randomBytes(12).toString('hex'), tenantId: TENANT, tier: 'user', userId: admin.userId, personalTenant: 'ws:home-cf-admin', iat: now, exp: now + COOKIE_TTL_SECONDS })}`;
});

afterAll(async () => {
  await new Promise<void>((res) => server.close(() => res()));
});

describe('ISS-060 — the preflight names a channel whose feature is off', () => {
  it('a required feature off blocks the launch and names the channel', async () => {
    const id = await campaignWith([{ type: 'landing_page', enabled: true }, { type: 'email_sequence', enabled: true }]);
    expect(channelItem(await preflight(id))).toEqual({ id: 'channel-features', source: 'create',status: 'ok', blocking: true });
    const off = await withOff(['email'], () => preflight(id));
    expect(channelItem(off)).toEqual({ id: 'channel-features', source: 'create',status: 'missing', blocking: true, missing: ['email_sequence:email'] });
    expect(off.ready).toBe(false);
  });

  it('each channel names its own feature: email, documents', async () => {
    const id = await campaignWith([{ type: 'email_sequence', enabled: true }, { type: 'social_posts', enabled: true }]);
    const off = await withOff(['email', 'documents'], () => preflight(id));
    expect(channelItem(off)?.missing).toEqual(['email_sequence:email', 'social_posts:documents']);
    expect(off.ready).toBe(false);
  });

  it('ADR 1347 D9 — the texts channel needs Email, and says so before anything is drafted', async () => {
    const id = await campaignWith([{ type: 'sms', enabled: true }, { type: 'social_posts', enabled: true }]);
    expect(channelItem(await preflight(id))).toEqual({ id: 'channel-features', source: 'create',status: 'ok', blocking: true });
    const off = await withOff(['email'], () => preflight(id));
    expect(channelItem(off)).toEqual({ id: 'channel-features', source: 'create',status: 'missing', blocking: true, missing: ['sms:email'] });
    expect(off.ready).toBe(false);
  });

  it('a feature with no toggle is always on (CMS, ADR 0027), as at run admission', async () => {
    expect(getToggleDefault('cms')).toBeNull();
    const id = await campaignWith([{ type: 'landing_page', enabled: true }]);
    expect(channelItem(await preflight(id))).toEqual({ id: 'channel-features', source: 'create',status: 'ok', blocking: true });
  });

  it('an optional feature off (the channel would skip) is a warning, not a blocker', async () => {
    const id = await campaignWith([{ type: 'creative_briefs', enabled: true }]);
    const off = await withOff(['creative-briefs'], () => preflight(id));
    expect(channelItem(off)).toEqual({ id: 'channel-features', source: 'create',status: 'warn', blocking: false, missing: ['creative_briefs:creative-briefs'] });
    expect(off.ready).toBe(true);
  });

  it('a required miss lists the optional ones beside it', async () => {
    const id = await campaignWith([{ type: 'creative_briefs', enabled: true }, { type: 'social_posts', enabled: true }]);
    const off = await withOff(['creative-briefs', 'documents'], () => preflight(id));
    expect(channelItem(off)).toEqual({ id: 'channel-features', source: 'create',status: 'missing', blocking: true, missing: ['social_posts:documents', 'creative_briefs:creative-briefs'] });
  });

  it('a disabled channel is not asked about', async () => {
    const id = await campaignWith([{ type: 'social_posts', enabled: false }, { type: 'email_sequence', enabled: true }]);
    const off = await withOff(['documents'], () => preflight(id));
    expect(channelItem(off)).toEqual({ id: 'channel-features', source: 'create',status: 'ok', blocking: true });
  });

  it("ad variants' Documents fallback is not asked (the ad-account item covers it)", async () => {
    expect(channelFeatureNeeds('ad_variants')).toEqual({ required: [], optional: [] });
    const id = await campaignWith([{ type: 'ad_variants', enabled: true }]);
    const off = await withOff(['documents'], () => preflight(id));
    expect(channelItem(off)).toBeUndefined();
  });
});

describe('ISS-060 — the channel table is the chain pack, the features are the node table', () => {
  it("each channel's post-approval node is its chain's approve → node edge", () => {
    const pack = JSON.parse(readFileSync(resolve(__dirname, '../../../examples/workflow-chain-packs/campaign-channels/pack.json'), 'utf8')) as {
      chains: Array<{ dag: { nodes: Array<{ id: string; typeId: string; inputs?: Record<string, unknown> }>; edges: Array<{ from: string; to: string }> } }>;
    };
    const seen: Partial<Record<CampaignChannel, string>> = {};
    for (const c of pack.chains) {
      const channel = c.dag.nodes.find((x) => x.id === 'generate')?.inputs?.channel as CampaignChannel;
      const after = c.dag.edges.filter((e) => e.from === 'approve').map((e) => e.to);
      expect(after, channel).toHaveLength(1);
      seen[channel] = c.dag.nodes.find((x) => x.id === after[0])!.typeId.replace(/@.*$/, '');
    }
    expect(Object.keys(seen).sort()).toEqual([...CAMPAIGN_CHANNELS].sort());
    expect(seen).toEqual(CHANNEL_POST_APPROVAL_NODE);
  });

  it('the needs are read from NODE_FEATURE_REQUIREMENTS', () => {
    expect(channelFeatureNeeds('landing_page')).toEqual({ required: ['cms'], optional: [] });
    expect(channelFeatureNeeds('email_sequence')).toEqual({ required: ['email'], optional: [] });
    expect(channelFeatureNeeds('social_posts')).toEqual({ required: ['documents'], optional: [] });
    expect(channelFeatureNeeds('creative_briefs')).toEqual({ required: [], optional: ['creative-briefs'] });
    expect(channelFeatureNeeds('sms')).toEqual({ required: ['email'], optional: [] });
  });
});
