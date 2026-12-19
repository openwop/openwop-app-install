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
