/**
 * Core-shrink W2d2 (ADR 1241 P5 Wave 2, user decision U3): `billing` and
 * `portability` leave core for the `monetization` grouping, which is
 * `sellable: false` (ADR 1241 U7).
 *
 * What this pins:
 *  - the catalog: both ids are out of `core` and in exactly the `monetization`
 *    grouping, which is non-sellable, so billing can never paywall itself or the
 *    lapsed-data door (a narrowed plan that does not list them still entitles them);
 *  - build scope: a distribution that leaves `monetization` out drops both from the
 *    backend registry and billing from the frontend registry; one that selects it
 *    keeps them; the default distribution generates nothing (stock build unchanged);
 *    `no-sales` selects it, because commerce's Stripe events arrive on billing's
 *    webhook;
 *  - the toggle: billing keeps its toggle and its default (OFF, today's state);
 *    portability stays toggle-less (U1 build-only exclusion: it serves the RFC 0098
 *    seam, which a per-tenant switch must not hide);
 *  - an EXCLUDED build (the two removed from the backend registry before boot, as the
 *    generated registry does): every billing and portability route answers 404, the
 *    billing toggle is unknown, and the paywall FAILS OPEN exactly as it does with
 *    billing OFF (ADR 0176 "toggle OFF ⇒ zero behavior change", entitlementSeam): a
 *    narrowed plan locks nothing, plan caps are unset, the prepaid balance reads 0.
 *    The contrast case (same env, stock build, billing ON) locks the same feature,
 *    so the excluded answer is not vacuous;
 *  - through a real stock boot, the two money invariants the move must not touch:
 *    the webhook ROUTING ORDER (Connect, `ccOrderId` and dispute events reach the
 *    Connect hook before billing's `event.id` claim, so they are never stranded) and
 *    MONEY TRUTH on a toggle-off tenant (a plan subscription event applies while the
 *    tenant's billing toggle is OFF, the default).
 *
 * The excluded build boots FIRST: the entitlement, plan-limit and balance seams are
 * module state that a stock boot fills and nothing clears, so a later excluded boot
 * in the same file would read the stock boot's registrations.
 *
 *  - the two guards that replace "do not drop it" prose: generation REFUSES a manifest
 *    that keeps a billing consumer without billing (commerce and commerce-connect
 *    declare `buildRequires: ['billing']`, the W2d1 build-closure field; a scan pins
 *    that the declarers are exactly the backend importers of billing); and boot
 *    REFUSES (fail-closed) a host that sells or caps (any of PRICING_ENV_VARS set:
 *    plan features, plan limits, plan, bundle and credit-pack prices, standalone
 *    bundles; the list is pinned against a grep of every OPENWOP_BILLING_* the
 *    backend reads) whose build has no billing, while the stock
 *    build boots with the same env.
 *
 * Sabotage witnesses (each reds named cases): drop `buildRequires: ['billing']` from
 * commerce-connect (the generation-refusal and declared-equals-importers cases); drop `assertPricingHasBilling` from
 * `registerBackendFeatures` (the priced-boot-refused case); move `billing` back into `core` (the
 * catalog case and gen-distribution); make `monetization` sellable (the never-paywalled
 * case); make `checkTenantEntitlement` refuse when no check is registered (the
 * excluded-build entitlement case); skip the dispute/`ccOrderId` branch of the webhook
 * (the routing-order case); drop webhook events for a tenant whose billing toggle is
 * off (the money-truth case).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHmac } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog, featureBuildDeps } from '../../../scripts/gen-distribution.mjs';
import { assertPricingHasBilling, configuredPricingEnv, PRICING_ENV_VARS, UNGUARDED_BILLING_ENV_VARS } from '../src/host/pricingRequiresBilling.js';
import { createApp } from '../src/index.js';
import { BACKEND_FEATURES } from '../src/features/index.js';
import { bundleOfFeature, isSellableBundleFeature, knownBundleIds, readBundleCatalog } from '../src/host/featureBundles.js';
import { featureBundleCatalog } from '../src/features/marketplace/bundleCatalog.js';
import { __resetBilling, getSubscription, resolveEntitlements } from '../src/features/billing/billingService.js';
import { setConnectEventHook, type ConnectStripeEvent } from '../src/features/billing/connectEventHook.js';
import { __resetToggleDefaults, getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveOne, resolveToggle, saveConfig } from '../src/host/featureToggles/service.js';
import { PLAN_LIMIT_WORKFLOW_RUNS, resolvePlanLimit } from '../src/host/planLimitsSeam.js';
import { managedBalanceAvailable } from '../src/host/managedBalanceHook.js';
import { setSecret } from '../src/byok/secretResolver.js';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const GROUPING = 'monetization';
const IDS = ['billing', 'portability'] as const;
const OPERATOR = { authorization: 'Bearer dev-token' };
const WEBHOOK_SECRET = 'whsec_w2d2';
const B = '/host/openwop-app/billing';

/** Every route the two features register that a test can address without ids. */
const ROUTES: Array<[string, string]> = [
  ['GET', '/host/openwop-app/public/pricing'],
  ['GET', '/host/openwop-app/public/bundle-pricing'],
  ['GET', `${B}/subscription`],
  ['GET', `${B}/entitlements`],
  ['GET', `${B}/bundles`],
  ['POST', `${B}/checkout`],
  ['POST', `${B}/webhook`],
  ['GET', `${B}/invoices`],
  ['GET', '/host/openwop-app/export'],
  ['GET', '/host/openwop-app/export/features'],
  ['POST', '/host/openwop-app/import'],
];

interface RawFile { core: string[]; bundles: Record<string, { features: string[]; sellable?: unknown }> }
const file = (): RawFile => JSON.parse(readFileSync(join(REPO, 'distributions/bundles.json'), 'utf8')) as RawFile;
function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === '__tests__' || e === 'node_modules') continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx|mts|mjs)$/.test(e) && !/\.test\.(ts|tsx)$/.test(e)) out.push(p);
  }
  return out;
}
const varOf = (id: string): string => `${id.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())}Feature`;

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2d2-monetization-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KEYS = [
  'OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_SUPERADMIN_TENANTS',
  ...PRICING_ENV_VARS, 'OPENWOP_STRIPE_API_BASE',
] as const;
const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
let server: http.Server | undefined;
let ORIGIN = '';

async function boot(): Promise<void> {
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { ORIGIN = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
}
async function stop(): Promise<void> {
  await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  server = undefined;
}
async function call(method: string, path: string, headers: Record<string, string> = {}): Promise<number> {
  const res = await fetch(`${ORIGIN}${path}`, { method, headers: { ...headers, 'content-type': 'application/json' }, ...(method === 'GET' ? {} : { body: '{}' }) });
  await res.text();
  return res.status;
}
async function setStatus(id: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  if (!d) throw new Error(`${id} registered no toggle default`);
  await saveConfig({ ...d, status }, 'test');
}
/** A narrowed free plan that lists none of crm's bundle, and a plan cap. */
function narrowPlan(): void {
  process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'documents', 'evals', 'model-router'] });
  process.env.OPENWOP_BILLING_PLAN_LIMITS = JSON.stringify({ free: { [PLAN_LIMIT_WORKFLOW_RUNS]: 2 } });
}
/** One representative value per selling or capping variable. */
const PRICED: Record<(typeof PRICING_ENV_VARS)[number], string> = {
  OPENWOP_BILLING_PLAN_FEATURES: JSON.stringify({ free: ['docs'] }),
  OPENWOP_BILLING_PLAN_LIMITS: JSON.stringify({ free: { [PLAN_LIMIT_WORKFLOW_RUNS]: 2 } }),
  OPENWOP_BILLING_PLAN_PRICES: JSON.stringify({ price_pro: 'pro' }),
  OPENWOP_BILLING_BUNDLE_PRICES: JSON.stringify({ price_crm: 'crm' }),
  OPENWOP_BILLING_TOKEN_PACK_PRICES: JSON.stringify({ price_pack: 100000 }),
  OPENWOP_BILLING_STANDALONE_BUNDLES: JSON.stringify(['job-search']),
};
/** Unset every selling or capping variable: a truly unpriced host. */
function clearPricing(): void {
  for (const k of PRICING_ENV_VARS) delete process.env[k];
}
function widenPlan(): void {
  delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
  delete process.env.OPENWOP_BILLING_PLAN_LIMITS;
}

beforeAll(() => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  clearPricing();
  // Keyless: the webhook applies the payload and never calls Stripe. A base that
  // refuses connections makes any accidental call fail loudly instead of leaving.
  process.env.OPENWOP_STRIPE_API_BASE = 'http://127.0.0.1:9';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  delete process.env.OPENWOP_SUPERADMIN_TENANTS;
});
afterAll(async () => {
  await stop();
  for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
});

describe('core-shrink W2d2 — monetization: catalog and build scope', () => {
  it('both are out of core and in exactly the non-sellable monetization grouping', () => {
    const f = file();
    expect(f.bundles[GROUPING]?.sellable).toBe(false);
    expect([...(f.bundles[GROUPING]?.features ?? [])].sort()).toEqual([...IDS]);
    for (const id of IDS) {
      expect(f.core, id).not.toContain(id);
      const homes = Object.entries(f.bundles).filter(([, d]) => d.features.includes(id)).map(([b]) => b);
      expect(homes, id).toEqual([GROUPING]);
    }
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('the default distribution generates nothing: the stock build keeps both', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });

  it('an include manifest without monetization drops both from the backend and billing from the frontend', () => {
    // consent: crm requires it in the build since W2d1 (#6861), chained before this.
    const r = generateInclude({ bundles: ['crm'], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend, id).toContain(id);
      expect(r.backendSource, id).not.toMatch(new RegExp(`\\b${varOf(id)}\\b`));
    }
    // portability has no frontend feature: its only UI is billing's "Your data" panel.
    expect(r.excludedFrontend).toContain('billing');
    expect(r.frontendSource).not.toMatch(/\bbillingFeature\b/);
  });

  it('an include manifest that selects monetization keeps both', () => {
    const r = generateInclude({ bundles: ['crm', GROUPING], features: ['consent'] });
    expect(r.generated).toBe(true);
    for (const id of IDS) {
      expect(r.excludedBackend, id).not.toContain(id);
      expect(r.backendSource, id).toContain(`from './${id}/feature.js'`);
    }
    expect(r.frontendSource).toContain(`from './billing/routes.js'`);
  });

  it('no-sales keeps billing: commerce\'s Stripe events arrive on billing\'s one webhook', () => {
    const noSales = JSON.parse(readFileSync(join(REPO, 'distributions/no-sales.json'), 'utf8')) as { bundles: string[] };
    expect(noSales.bundles).toContain(GROUPING);
    const r = generate('no-sales', { write: false });
    for (const id of IDS) expect(r.excludedBackend, id).not.toContain(id);
    expect(r.excludedBackend, 'non-vacuity: no-sales still excludes other groupings').toContain('heartbeat-admin');
  });

  it('every backend package that imports billing declares buildRequires billing, and no other does (the list matches the importers)', () => {
    const featuresDir = join(REPO, 'backend/typescript/src/features');
    const dirs = readdirSync(featuresDir).filter((d) => d !== 'billing' && existsSync(join(featuresDir, d, 'feature.ts')));
    const importers = dirs
      .filter((d) => sources(join(featuresDir, d)).some((f) => /(?:from\s+|import\s*\(\s*)['"]\.\.\/billing\//.test(readFileSync(f, 'utf8').replace(/^import type .*$/gm, ''))))
      .sort();
    const declared = dirs.filter((d) => featureBuildDeps(readFileSync(join(featuresDir, d, 'feature.ts'), 'utf8')).includes('billing')).sort();
    expect(declared).toEqual(importers);
    expect(importers, 'non-vacuity: today commerce and commerce-connect').toEqual(['commerce', 'commerce-connect']);
    // Build scope only: neither may lock billing's toggle at runtime.
    for (const id of importers) expect(BACKEND_FEATURES.find((f) => f.id === id)?.dependsOn ?? [], id).not.toContain('billing');
  });

  it('generation REFUSES a manifest that keeps a Stripe consumer without billing, naming the consumer and the fix', () => {
    const refused: Array<[Record<string, unknown>, string]> = [
      // consent is selected so billing is the only requirement left (crm needs consent, W2d1).
      [{ bundles: ['commerce', 'crm'], features: ['consent'] }, 'commerce'],
      [{ bundles: ['crm'], features: ['consent', 'commerce-connect'] }, 'commerce-connect'],
      [{ exclude: ['billing', 'portability', 'manual-tests'] }, 'commerce'],
    ];
    for (const [manifest, consumer] of refused) {
      let err: unknown;
      try { generateInclude(manifest); } catch (e) { err = e; }
      expect(err, JSON.stringify(manifest)).toBeInstanceOf(Error);
      expect((err as Error).message, JSON.stringify(manifest)).toContain(`'${consumer}' (included) hard-depends on 'billing' (excluded): select the '${GROUPING}' grouping`);
    }
    // The same builds with monetization selected generate; a build with no consumer may drop billing.
    expect(generateInclude({ bundles: ['commerce', 'crm', GROUPING], features: ['consent'] }).excludedBackend).not.toContain('billing');
    expect(generateInclude({ bundles: ['crm'], features: ['consent'] }).excludedBackend).toContain('billing');
  });
});

describe('core-shrink W2d2 — billing never paywalls the grouping', () => {
  it('the host catalog keeps it out of the sellable bundles and the store', () => {
    const cat = readBundleCatalog();
    expect(cat).not.toBeNull();
    expect(Object.keys(cat!.groupings)).toContain(GROUPING);
    expect(cat!.bundles[GROUPING]).toBeUndefined();
    expect(knownBundleIds()).not.toContain(GROUPING);
    expect(knownBundleIds().length, 'non-vacuity: the sellable bundles are still read').toBeGreaterThan(10);
    for (const id of IDS) {
      expect(isSellableBundleFeature(id), id).toBe(false);
      expect(bundleOfFeature(id), id).toBeUndefined();
    }
    expect(isSellableBundleFeature('crm'), 'positive control').toBe(true);
    expect(featureBundleCatalog().bundles.map((b) => b.id)).not.toContain(GROUPING);
  });

  it('the boot guard covers every OPENWOP_BILLING_* variable that sells or caps (pinned against a grep of the backend)', () => {
    const read = new Set<string>();
    for (const f of sources(join(REPO, 'backend/typescript/src'))) {
      for (const m of readFileSync(f, 'utf8').matchAll(/OPENWOP_BILLING_[A-Z0-9_]+/g)) read.add(m[0]);
    }
    const guarded = new Set<string>(PRICING_ENV_VARS);
    const unguarded = new Set(Object.keys(UNGUARDED_BILLING_ENV_VARS));
    expect([...guarded].filter((k) => unguarded.has(k)), 'no variable is in both lists').toEqual([]);
    expect([...new Set([...guarded, ...unguarded])].sort(), 'every OPENWOP_BILLING_* the backend reads is classified, and nothing else').toEqual([...read].sort());
    for (const k of ['OPENWOP_BILLING_PLAN_FEATURES', 'OPENWOP_BILLING_PLAN_LIMITS', 'OPENWOP_BILLING_PLAN_PRICES', 'OPENWOP_BILLING_BUNDLE_PRICES', 'OPENWOP_BILLING_TOKEN_PACK_PRICES']) {
      expect(guarded.has(k), `${k} sells or caps, so it is guarded`).toBe(true);
    }
  });

  it('billing keeps its toggle and its default (OFF, today\'s state); portability stays toggle-less', () => {
    const billing = BACKEND_FEATURES.find((x) => x.id === 'billing');
    expect(billing?.toggleDefault?.id).toBe('billing');
    expect(billing?.toggleDefault?.status).toBe('off');
    const portability = BACKEND_FEATURES.find((x) => x.id === 'portability');
    expect(portability, 'portability is registered').toBeDefined();
    expect(portability?.toggleDefault).toBeUndefined();
  });
});

describe('core-shrink W2d2 — an EXCLUDED build (no monetization)', () => {
  const cut = () => IDS.map((id) => {
    const i = BACKEND_FEATURES.findIndex((f) => f.id === id);
    expect(i, `${id} is in the registry before the cut`).toBeGreaterThanOrEqual(0);
    return BACKEND_FEATURES.splice(i, 1)[0]!;
  });

  it('a PRICED host refuses to boot without billing (fail-closed: priced ⟹ gated)', async () => {
    const removed = cut();
    __resetToggleDefaults();
    try {
      clearPricing();
      for (const [k, v] of Object.entries(PRICED)) {
        process.env[k] = v;
        try {
          await expect(boot(), k).rejects.toThrow(new RegExp(`boot refused: ${k} is set, so this host sells or caps features.*select.*'monetization' grouping`, 's'));
          expect(server, `${k}: no server came up`).toBeUndefined();
        } finally {
          delete process.env[k];
        }
      }
      expect(() => assertPricingHasBilling(BACKEND_FEATURES.map((f) => f.id), {}), 'an unpriced host may drop billing').not.toThrow();
    } finally {
      BACKEND_FEATURES.push(...removed);
    }
  }, 60_000);

  it('an unpriced host boots: every route answers 404, the billing toggle is unknown, and nothing is paywalled (as with billing OFF)', async () => {
    const removed = cut();
    __resetToggleDefaults();
    clearPricing();
    try {
      expect(configuredPricingEnv(), 'the host really is unpriced').toEqual([]);
      await boot();
      expect(getToggleDefault('billing')).toBeNull();
      expect(await resolveToggle('billing', { tenantId: 't-w2d2-x' }), 'billing resolves as an unknown feature').toBeNull();
      for (const [method, path] of ROUTES) {
        expect(await call(method, path, OPERATOR), `${method} ${path} in a build without ${GROUPING}`).toBe(404);
      }
      expect(await call('GET', '/host/openwop-app/feature-toggles/admin/configs', OPERATOR), 'positive control: core admin routes still serve').toBe(200);

      // The seams are empty: nothing locks and nothing is capped, exactly as billing
      // OFF answers '*'. (A host that set any pricing variable never got here.)
      await setStatus('crm', 'on');
      const crm = await resolveOne('crm', { tenantId: 't-w2d2-x' });
      expect(crm?.enabled, 'crm is served: an excluded billing paywalls nothing').toBe(true);
      expect(crm?.blockedBy).toBeUndefined();
      expect(await resolvePlanLimit('t-w2d2-x', PLAN_LIMIT_WORKFLOW_RUNS), 'no plan cap without billing').toBeNull();
      expect(await managedBalanceAvailable('t-w2d2-x'), 'no prepaid balance without billing').toBe(0);
    } finally {
      await stop();
      BACKEND_FEATURES.push(...removed);
    }
  }, 60_000);
});

describe('core-shrink W2d2 — the stock build (monetization composed)', () => {
  const hookSeen: ConnectStripeEvent[] = [];
  const sign = (body: string): string => {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex')}`;
  };
  async function deliver(event: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const raw = JSON.stringify(event);
    const res = await fetch(`${ORIGIN}${B}/webhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': sign(raw) }, body: raw });
    return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  }
  const planEvent = (id: string, tenantId: string) => ({
    id, type: 'customer.subscription.updated',
    data: { object: { id: `sub_${id}`, customer: `cus_${id}`, status: 'active', metadata: { tenantId, kind: 'plan' }, items: { data: [{ price: { id: 'price_pro' } }] } } },
  });

  let pricedBootOk = false;
  beforeAll(async () => {
    __resetToggleDefaults();
    // The stock build boots with pricing configured (production's shape): the
    // boot guard refuses only a build WITHOUT billing.
    for (const [k, v] of Object.entries(PRICED)) process.env[k] = v;
    try {
      await boot();
      pricedBootOk = server !== undefined;
    } finally {
      clearPricing();
      // The money-truth case maps price_pro to the pro plan (read per event).
      process.env.OPENWOP_BILLING_PLAN_PRICES = PRICED.OPENWOP_BILLING_PLAN_PRICES;
    }
    await setSecret('billing:webhook-secret', WEBHOOK_SECRET);
    await setSecret('billing:stripe-key', '');
    await __resetBilling();
    // A spy in commerce-connect's place: the routing question is WHO sees the event first.
    setConnectEventHook(async ({ event }) => { hookSeen.push(event); return { handled: true }; });
  }, 60_000);
  afterAll(async () => {
    setConnectEventHook(null);
    await stop();
  });

  it('the stock build boots with pricing configured (the boot guard changes nothing where billing ships)', () => {
    expect(pricedBootOk).toBe(true);
    expect(() => assertPricingHasBilling(BACKEND_FEATURES.map((f) => f.id), { ...PRICED })).not.toThrow();
  });

  it('a narrowed plan with billing ON locks crm (the contrast for the excluded build)', async () => {
    narrowPlan();
    try {
      await setStatus('crm', 'on');
      await setStatus('billing', 'on');
      const crm = await resolveOne('crm', { tenantId: 't-w2d2-x' });
      expect(crm?.enabled).toBe(false);
      expect(crm?.blockedBy).toBe('plan');
      expect(await resolvePlanLimit('t-w2d2-x', PLAN_LIMIT_WORKFLOW_RUNS)).toBe(2);
    } finally {
      await setStatus('billing', 'off');
      widenPlan();
    }
  });

  it('a narrowed plan that does not list them still entitles both (billing never locks itself)', async () => {
    narrowPlan();
    try {
      await __resetBilling();
      const allowed = (await resolveEntitlements('t-w2d2-narrow', true)).allowedFeatures;
      expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
      expect(allowed, 'billing has a toggle, so it is on the allowlist').toContain('billing');
      expect(allowed, 'positive control: an unlisted SELLABLE feature is excluded').not.toContain('crm');
    } finally {
      widenPlan();
      await __resetBilling();
    }
  });

  it('routing order: Connect, ccOrderId and dispute events reach the Connect hook BEFORE billing claims their event id', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['evt_w2d2_acct', { type: 'account.updated', account: 'acct_w2d2', data: { object: { id: 'acct_w2d2' } } }],
      ['evt_w2d2_cc', { type: 'checkout.session.completed', data: { object: { id: 'cs_w2d2', metadata: { ccOrderId: 'cco_w2d2', tenantId: 't-w2d2-route', kind: 'plan' } } } }],
      ['evt_w2d2_dispute', { type: 'charge.dispute.created', data: { object: { id: 'dp_w2d2', metadata: { tenantId: 't-w2d2-route', kind: 'plan' } } } }],
    ];
    for (const [id, rest] of cases) {
      hookSeen.length = 0;
      const r = await deliver({ id, ...rest });
      expect(r.status, id).toBe(202);
      expect(hookSeen.map((e) => e.id), `${id} reached the Connect hook`).toEqual([id]);
      // Billing never claimed the id: a billing event that reuses it still APPLIES
      // (a claimed id would answer `duplicate`, the stranding the order prevents).
      const replay = await deliver(planEvent(id, `t-w2d2-${id}`));
      expect(replay.status, id).toBe(202);
      expect(replay.body.status, `${id} was not claimed by billing first`).toBe('applied');
    }
  });

  it('money truth: a plan event applies while the tenant\'s billing toggle is OFF (the default)', async () => {
    const tenantId = 't-w2d2-money';
    expect((await resolveToggle('billing', { tenantId }))?.enabled, 'the toggle really is off for this tenant').toBe(false);
    const r = await deliver(planEvent('evt_w2d2_money', tenantId));
    expect(r.status).toBe(202);
    expect(r.body.status).toBe('applied');
    const sub = await getSubscription(tenantId);
    expect(sub.status).toBe('active');
    expect(sub.planTier).toBe('pro');
  });
});
