/**
 * ADR 1246 D5 / P2 — the campaign launch checklist's advisory check registry.
 *
 *   Advice.   Registered checks (pixel, spend cap, tracking tags) arrive in
 *             `checks`, never in `items`, and never change `ready` (which gates
 *             the launch run).
 *   Applies.  A check whose feature is off is left out; spend-cap and pixel advice
 *             apply only to a campaign that runs ads (pixel: or a landing page).
 *   Owners.   A client spend cap and the client's own UTM policy turn their checks
 *             `ok`.
 *   Failure.  A check that throws is a `warn` with `read_failed`, never passed.
 *   Steps.    Every built-in item names the step it is set in.
 *
 * ADR 1278 (Campaign Studio PLT-01) — the client guided setup, the same seam keyed by
 * client: five areas in a fixed order, each checked by its owner; nothing set up is
 * five `missing` with `next: 'domain'`; set up is five `ok`; partial setups are
 * named warnings; a feature that is off reads `off` and is not counted; a check that
 * throws or hangs is a `read_failed` warning, never passed.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { createBrief } from '../src/features/campaign-brief/briefService.js';
import { ensureDraftCampaign } from '../src/features/campaign-orchestration/campaignService.js';
import type { MarketingCampaign } from '../src/features/campaign-orchestration/types.js';
import { runPreflight } from '../src/features/campaign-orchestration/preflight.js';
import { createCap } from '../src/features/campaign-intel/spendCaps.js';
import { getUtmPolicy, setUtmPolicy } from '../src/features/campaign-intel/utmGovernance.js';
import { campaignPreflightCheckIds, registerCampaignPreflightCheck } from '../src/host/campaignPreflight.js';
import { CLIENT_SETUP_AREAS, clientSetupCheckAreas, registerClientSetupCheck, runClientSetup } from '../src/host/clientSetup.js';
import { addDomain, verifyDomain } from '../src/host/customDomains.js';
import { createBrand } from '../src/features/brand/brandService.js';
import { recordEvent } from '../src/features/analytics/analyticsService.js';
import { setEmailSender } from '../src/features/email/emailService.js';
import { __setConnectionStatusForTests, createSecretConnection } from '../src/features/connections/connectionsService.js';
import { registerBrandClientSetupCheck } from '../src/features/brand/clientSetupCheck.js';
import { registerAnalyticsClientSetupCheck } from '../src/features/analytics/clientSetupCheck.js';
import { probedStatus } from '../src/features/connections/clientSetupCheck.js';

let n = 0;
const T = (): string => `tenant-1246p2-${++n}`;
const allOn = async (): Promise<boolean> => true;
const allOff = async (): Promise<boolean> => false;

async function campaign(t: string, channels: MarketingCampaign['channels']): Promise<MarketingCampaign> {
  const brief = await createBrief(t, t, 'u1', {
    name: `Launch ${n}`, productName: 'Widget', personaIds: ['p-1'], messaging: { primaryValueProp: 'Faster' },
    channels: [{ type: 'email_sequence', enabled: true, config: {} }],
  });
  const c = (await ensureDraftCampaign(t, brief, 'u1')).campaign;
  return { ...c, channels };
}

beforeAll(async () => {
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
}, 120_000);

describe('ADR 1246 D5 — advisory launch checks', () => {
  it('registers the three checks', () => {
    expect(campaignPreflightCheckIds()).toEqual(expect.arrayContaining(['pixel', 'spend-cap', 'tracking-tag']));
  });

  it('an ads campaign with nothing set up gets three warnings, and ready is decided by the built-in items alone', async () => {
    const t = T();
    const c = await campaign(t, ['ad_variants']);
    const withChecks = await runPreflight(t, c, allOn);
    const ids = (withChecks.checks ?? []).map((x) => [x.id, x.status, x.missing, x.blocking]);
    expect(ids).toEqual(expect.arrayContaining([
      ['pixel', 'warn', ['no_pixel'], false],
      ['spend-cap', 'warn', ['no_spend_cap'], false],
      ['tracking-tag', 'warn', ['default_utm_policy'], false],
    ]));
    expect(withChecks.items.some((i) => ['pixel', 'spend-cap', 'tracking-tag'].includes(i.id)), 'advice never joins the gating items').toBe(false);
    const ready = withChecks.items.every((i) => !i.blocking || i.status === 'ok');
    expect(withChecks.ready, 'ready comes from the built-in items only').toBe(ready);
    expect(withChecks.checks!.find((x) => x.id === 'spend-cap')!.fixPath).toBe('/campaign-intelligence');
  });

  it('features off: the checks are left out, never shown as passed', async () => {
    const t = T();
    const out = await runPreflight(t, await campaign(t, ['ad_variants']), allOff);
    expect(out.checks).toBeUndefined();
  });

  it('an email-only campaign gets no spend-cap or pixel advice', async () => {
    const t = T();
    const out = await runPreflight(t, await campaign(t, ['email_sequence']), allOn);
    const ids = (out.checks ?? []).map((x) => x.id);
    expect(ids).not.toContain('spend-cap');
    expect(ids).not.toContain('pixel');
    expect(ids).toContain('tracking-tag');
  });

  it('a client spend cap and the client\'s own UTM policy turn their checks ok', async () => {
    const t = T();
    const c = await campaign(t, ['ad_variants']);
    await createCap(t, c.orgId, { scope: { kind: 'client' }, limitMinor: 50_000, currency: 'USD', period: 'calendar-month' }, 'u1');
    const { policy } = await getUtmPolicy(t, c.orgId);
    await setUtmPolicy(t, c.orgId, policy, 0, 'u1');
    const out = await runPreflight(t, c, allOn);
    expect(out.checks!.find((x) => x.id === 'spend-cap')!.status).toBe('ok');
    expect(out.checks!.find((x) => x.id === 'tracking-tag')!.status).toBe('ok');
  });

  it('every built-in item names the step it is set in', async () => {
    const t = T();
    const out = await runPreflight(t, await campaign(t, ['ad_variants']), allOn);
    for (const i of out.items) expect(i.source, i.id).toBeDefined();
    expect(out.items.find((i) => i.id === 'goal')!.source).toBe('plan');
    expect(out.items.find((i) => i.id === 'brief')!.source).toBe('brief');
  });

  it('a check that throws is a warning with read_failed, never passed (last: it registers a test check)', async () => {
    const t = T();
    registerCampaignPreflightCheck('test-boom', { featureId: 'campaign-intel', source: 'launch', run: async () => { throw new Error('down'); } });
    const out = await runPreflight(t, await campaign(t, ['email_sequence']), allOn);
    expect(out.checks!.find((x) => x.id === 'test-boom')).toMatchObject({ status: 'warn', missing: ['read_failed'], blocking: false });
  });
});

describe('ADR 1278 (PLT-01) — the client guided setup', () => {
  const read = (t: string, orgId: string, isEnabled: (featureId: string) => Promise<boolean> = allOn) => runClientSetup({ tenantId: t, orgId, live: false }, isEnabled);
  const byArea = (r: Awaited<ReturnType<typeof read>>) => Object.fromEntries(r.items.map((i) => [i.area, i]));

  it('every area has its owner registered, in the fixed order', () => {
    expect(clientSetupCheckAreas()).toEqual([...CLIENT_SETUP_AREAS]);
    expect(CLIENT_SETUP_AREAS).toEqual(['domain', 'brand', 'tracking', 'sender', 'integrations']);
  });

  it('a client with nothing set up: five missing, nothing done, the first step is the domain', async () => {
    const t = T();
    const out = await read(t, `org-${t}`);
    expect(out.items.map((i) => [i.area, i.status, i.codes])).toEqual([
      ['domain', 'missing', ['no_domain']],
      ['brand', 'missing', ['no_brand']],
      ['tracking', 'missing', ['no_pageview']],
      ['sender', 'missing', ['no_sender']],
      ['integrations', 'missing', ['no_connection']],
    ]);
    expect([out.done, out.total, out.next, out.live]).toEqual([0, 5, 'domain', false]);
    expect(byArea(out).domain!.fixPath).toBe('/domains');
  });

  it('a client set up in all five areas is done, with the facts the screen shows', async () => {
    const t = T(); const orgId = `org-${t}`;
    const d = await addDomain({ tenantId: t, orgId, createdBy: 'u1', hostname: `www.${t}.example` });
    await verifyDomain(t, orgId, d.hostname, async () => [[d.verificationToken]], null);
    await createBrand(t, orgId, 'u1', { name: 'Acme', voiceProfile: { voice: 'warm and plain' }, positioning: { tagline: 'Fix it once' } });
    await recordEvent({ tenantId: t, orgId, raw: { type: 'pageview', path: '/' } });
    await setEmailSender(t, orgId, { senderAddress: 'hello@acme.example', postalAddress: 'Acme Ltd, 1 Test Street, Testville, TS 00001' }, 'u1');
    await createSecretConnection({ tenantId: t, provider: 'zoom', kind: 'bearer', secret: 'zoom-token-1278', scope: 'org', orgId });
    const out = await read(t, orgId);
    expect(out.items.map((i) => [i.area, i.status])).toEqual(CLIENT_SETUP_AREAS.map((a) => [a, 'ok']));
    expect([out.done, out.total, out.next]).toEqual([5, 5, null]);
    const a = byArea(out);
    expect(a.domain!.facts).toEqual({ hostname: `www.${t}.example`, domains: 1 });
    expect(a.brand!.facts).toEqual({ brand: 'Acme' });
    expect(a.sender!.facts).toEqual({ sender: 'hello@acme.example' });
    expect(a.integrations!.facts).toEqual({ connections: 1, active: 1 });
    expect(typeof a.tracking!.facts!.lastPageviewAt).toBe('string');
    expect(JSON.stringify(out), 'no secret ever reaches the result').not.toContain('zoom-token-1278');
    // Another client of the same tenant sees none of it.
    expect((await read(t, `other-${t}`)).done).toBe(0);
  });

  it('partial setups are named: a pending domain, a brand with no voice, no postal address, a connection needing attention', async () => {
    const t = T(); const orgId = `org-${t}`;
    await addDomain({ tenantId: t, orgId, createdBy: 'u1', hostname: `go.${t}.example` });
    await createBrand(t, orgId, 'u1', { name: 'Acme', positioning: { elevatorPitch: 'We fix it.' } });
    await setEmailSender(t, orgId, { senderAddress: 'hello@acme.example' }, 'u1');
    const ok = await createSecretConnection({ tenantId: t, provider: 'zoom', kind: 'bearer', secret: 'tok-a', scope: 'org', orgId });
    const bad = await createSecretConnection({ tenantId: t, provider: 'zoom', kind: 'bearer', secret: 'tok-b', scope: 'org', orgId });
    await __setConnectionStatusForTests(bad.connectionId, 'needs-reconsent');
    // A person's own connection is not the client's.
    await createSecretConnection({ tenantId: t, provider: 'zoom', kind: 'bearer', secret: 'tok-c', scope: 'user', userId: 'u1' });
    // Nor is another client's.
    await createSecretConnection({ tenantId: t, provider: 'zoom', kind: 'bearer', secret: 'tok-d', scope: 'org', orgId: `${orgId}-other` });
    const first = await read(t, orgId);
    // The next step is the first area not done, a warning included (domain), not the first missing one (tracking).
    expect(first.next).toBe('domain');
    let a = byArea(first);
    expect([a.domain!.status, a.domain!.codes]).toEqual(['warn', ['domain_pending']]);
    expect([a.brand!.status, a.brand!.codes]).toEqual(['warn', ['no_voice']]);
    expect([a.sender!.status, a.sender!.codes]).toEqual(['warn', ['no_postal_address']]);
    expect([a.integrations!.status, a.integrations!.codes, a.integrations!.facts]).toEqual(['warn', ['attention:zoom'], { connections: 2, active: 1 }]);
    await __setConnectionStatusForTests(ok.connectionId, 'expired');
    a = byArea(await read(t, orgId));
    expect([a.integrations!.status, a.integrations!.codes]).toEqual(['missing', ['no_active_connection', 'attention:zoom', 'attention:zoom']]);
  });

  it('a live probe that finds no usable credential is never read as active', () => {
    expect(probedStatus('active', { ok: true, status: 'active' })).toBe('active');
    expect(probedStatus('active', { ok: false, status: 'active' })).toBe('no_credential');
    expect(probedStatus('active', { ok: false, status: 'needs-reconsent' })).toBe('needs-reconsent');
    expect(probedStatus('active', { ok: false, status: 'active', providerUnavailable: true })).toBe('unreachable');
    expect(probedStatus('expired', null)).toBe('expired');
  });

  it('tracking seen more than 7 days ago is a warning, not done', async () => {
    const t = T(); const orgId = `org-${t}`;
    await recordEvent({ tenantId: t, orgId, raw: { type: 'pageview', path: '/' } });
    registerAnalyticsClientSetupCheck(() => Date.now() + 8 * 86_400_000);
    try {
      const a = byArea(await read(t, orgId));
      expect([a.tracking!.status, a.tracking!.codes]).toEqual(['warn', ['pageview_stale']]);
    } finally { registerAnalyticsClientSetupCheck(); }
  });

  it('a feature that is off reads off and is not counted; all off is nothing to do', async () => {
    const t = T();
    const someOff = await read(t, `org-${t}`, async (f: string) => f !== 'custom-domains' && f !== 'connections');
    expect(byArea(someOff).domain!.status).toBe('off');
    expect(byArea(someOff).domain).not.toHaveProperty('fixPath');
    expect([someOff.done, someOff.total, someOff.next]).toEqual([0, 3, 'brand']);
    const none = await read(t, `org-${t}`, allOff);
    expect(none.items.every((i) => i.status === 'off')).toBe(true);
    expect([none.done, none.total, none.next]).toEqual([0, 0, null]);
  });

  it('a check that throws or hangs is a read_failed warning, never passed', async () => {
    const t = T();
    registerClientSetupCheck('brand', { featureId: 'brand', run: async () => { throw new Error('down'); } });
    try {
      expect(byArea(await read(t, `org-${t}`)).brand).toMatchObject({ status: 'warn', codes: ['read_failed'] });
      registerClientSetupCheck('brand', { featureId: 'brand', run: () => new Promise(() => undefined) });
      const slow = await runClientSetup({ tenantId: t, orgId: `org-${t}`, live: false }, allOn, { timeoutMs: 20 });
      expect(byArea(slow).brand).toMatchObject({ status: 'warn', codes: ['read_failed'] });
      expect(slow.next).toBe('domain');
      const failingToggle = await runClientSetup({ tenantId: t, orgId: `org-${t}`, live: false }, async () => { throw new Error('toggles down'); });
      expect(failingToggle.items.every((i) => i.status === 'warn' && i.codes?.[0] === 'read_failed')).toBe(true);
    } finally { registerBrandClientSetupCheck(); }
  });
});
