/**
 * Core-shrink Wave 2 W2d1 (ADR 1241 P5; SYNTHESIS §5 "consent → standalone ← S9,
 * S10 consentSeam"; user decision Q15): `consent` (store, routes, UI, DSAR console,
 * erasers, node pack) leaves core as a STANDALONE feature. Its toggle keeps its
 * default (OFF).
 *
 * What this pins:
 *  - the catalog: out of `core`, in no bundle (standalone, never sold), no longer
 *    audited by the import-closure list, recorded as a transitive core-closure
 *    package;
 *  - build scope: no host or frontend module imports the package; the importing
 *    features are EXACTLY the nine Q15 names, measured from source; each declares
 *    `buildRequires: ['consent']`, so gen-distribution refuses any distribution
 *    that ships one of them without consent (witness 3), and a distribution with
 *    none of them drops consent from both registries;
 *  - a build WITHOUT the feature (the store modules still load: analytics' consent
 *    gate imports them, and forms imports that gate): the host seam stays empty,
 *    so it denies analytics and verifies no token (witness 1), and the consent
 *    erasers are live anyway, so a DSAR erases consent rows and is not failed for
 *    a missing consent eraser (witness 2);
 *  - the default build: the toggle is unchanged (OFF, tenant), never plan-gated,
 *    `buildRequires` adds no disable-lock and no bundle pull-in, and the regime
 *    routes 404 while off and serve once on (the DSAR lane stays ungated, CONS-5).
 *
 *  - the forms public-submit gate in that build keeps no visitor key and verifies
 *    no token, because forms asks the seam, not analytics' re-export of consent's
 *    own decision (witness 4).
 *
 * Sabotage witnesses (each reds a case here): point forms/publicSubmit.ts back at
 * `analytics/consentGate` (witness 4), or commerce/orderSource.ts (witness 5); put the module-scope
 * `registerConsentPort(...)` back in `visitorConsent.ts` (witness 1); drop the
 * load-time `registerSubjectEraser(consentSubjectEraser)` from `consentService.ts`
 * (witness 2); drop `buildRequires` from `featureBuildDeps` in gen-distribution, or
 * from crm's `feature.ts` (witness 3); put `consent` back in `core` (catalog).
 */// proofline-kit: the witnesses drive a DSAR over real consent rows and the forms and checkout routes; the eraser registry read is one check beside them.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { generate, checkBundleCatalog, featureBuildDeps } from '../../../scripts/gen-distribution.mjs';
import { CATALOG_WALK_TIMEOUT_MS } from './helpers/catalogWalkTimeout.js';

const REPO = join(import.meta.dirname, '../../..');
const ID = 'consent';
/** User decision Q15's list, checked against the code below rather than trusted. */
const CONSUMERS = ['analytics', 'campaign-connectors', 'campaign-journeys', 'cdp', 'crm', 'destination-sync', 'email', 'funnels', 'whatsapp'];
/** Each consumer's other hard deps, so a manifest fails ONLY on consent. */
const RUNTIME_DEPS: Record<string, string[]> = { email: ['crm'], 'destination-sync': ['cdp'] };

interface RawFile { core: string[]; bundles: Record<string, { features: string[] }> }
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

function generateInclude(manifest: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'w2d1-consent-'));
  try {
    writeFileSync(join(dir, 'm.json'), JSON.stringify(manifest), 'utf8');
    return generate(relative(join(REPO, 'distributions'), join(dir, 'm')), { write: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('core-shrink W2d1 — consent: catalog', () => {
  it('is out of core and in no bundle (standalone); the catalog checks clean', () => {
    const f = file();
    expect(f.core).not.toContain(ID);
    expect(Object.entries(f.bundles).filter(([, d]) => d.features.includes(ID)).map(([b]) => b)).toEqual([]);
    expect(checkBundleCatalog()).toEqual([]);
  }, CATALOG_WALK_TIMEOUT_MS);

  it('the import-closure list no longer audits it or lists a site for it; the core closure records it as transitive', () => {
    const a = JSON.parse(readFileSync(join(REPO, 'scripts/distribution-import-closure.allowlist.json'), 'utf8')) as {
      auditCore: Record<string, string>; features: Record<string, { sites: unknown[] }>;
    };
    expect(a.auditCore[ID]).toBeUndefined();
    expect(a.features[ID]).toBeUndefined();
    expect(Object.keys(a.features).length, 'non-vacuity: the allowlist was read').toBeGreaterThan(20);
    const l = JSON.parse(readFileSync(join(REPO, 'scripts/core-reachability.ledger.json'), 'utf8')) as {
      coreClosure: { features: Record<string, { via: Record<string, string> }> };
    };
    expect(l.coreClosure.features[ID]?.via).toEqual({ backend: 'transitive' });
  });
});

describe('core-shrink W2d1 — consent: build scope', () => {
  const own = [join(REPO, 'backend/typescript/src/features/consent') + '/', join(REPO, 'frontend/react/src/features/consent') + '/'];
  const registries = [join(REPO, 'backend/typescript/src/features/index.ts'), join(REPO, 'frontend/react/src/features/registry.ts')];
  const IMPORT = /(?:from\s+|import\s*\(\s*)['"][^'"]*\/consent\/[^'"]*['"]/;

  it('the packages that import it are exactly the nine Q15 consumers; no host or frontend module does', () => {
    const featureImporters = new Set<string>();
    const other: string[] = [];
    let scanned = 0;
    for (const root of [join(REPO, 'backend/typescript/src'), join(REPO, 'frontend/react/src')]) {
      for (const p of sources(root)) {
        scanned += 1;
        if (own.some((o) => p.startsWith(o)) || registries.includes(p)) continue;
        if (!IMPORT.test(readFileSync(p, 'utf8'))) continue;
        const m = /^backend\/typescript\/src\/features\/([^/]+)\//.exec(relative(REPO, p));
        if (m) featureImporters.add(m[1]!);
        else other.push(relative(REPO, p));
      }
    }
    expect(scanned, 'non-vacuity: the scan read both source trees').toBeGreaterThan(1000);
    expect(other, 'a host or frontend import pins consent into every build').toEqual([]);
    expect([...featureImporters].sort()).toEqual(CONSUMERS);
    // …and nobody outside them reaches consent's own decision through analytics' gate,
    // which re-exports it (forms and commerce did; they ask host/consentSeam.ts now).
    const gateImporters = new Set<string>();
    for (const p of sources(join(REPO, 'backend/typescript/src'))) {
      if (/(?:from\s+|import\s*\(\s*)['"][^'"]*analytics\/consentGate(?:\.js)?['"]/.test(readFileSync(p, 'utf8'))) {
        gateImporters.add(/features\/([^/]+)\//.exec(relative(REPO, p))?.[1] ?? relative(REPO, p));
      }
    }
    expect([...gateImporters].filter((d) => !CONSUMERS.includes(d)), 'only a consent consumer may use the gate').toEqual([]);
    expect(readFileSync(registries[0]!, 'utf8')).toContain("from './consent/feature.js'");
    expect(readFileSync(registries[1]!, 'utf8')).toContain("from './consent/routes.js'");
  });

  it('consent declares no build edge on itself: a comment that quotes the key is not an edge', () => {
    const src = readFileSync(join(REPO, 'backend/typescript/src/features/consent/feature.ts'), 'utf8');
    expect(src, 'premise: the doc comment quotes the key').toContain("`buildRequires: ['consent']`");
    expect(featureBuildDeps(src)).toEqual([]);
    expect(featureBuildDeps("/**\n * buildRequires: ['x']\n */\n  // dependsOn: ['y']\n  buildRequires: ['z'],\n")).toEqual(['z']);
  });

  it('each consumer declares buildRequires consent, and gen-distribution reads it', () => {
    for (const id of CONSUMERS) {
      const src = readFileSync(join(REPO, `backend/typescript/src/features/${id}/feature.ts`), 'utf8');
      expect(src, id).toMatch(/\n {2}buildRequires: \['consent'\],\n/);
      expect(featureBuildDeps(src), id).toContain(ID);
      expect(featureBuildDeps(src), `${id}: buildRequires is build scope, not a dependsOn`).toEqual([...(RUNTIME_DEPS[id] ?? []), ID]);
    }
    expect(featureBuildDeps("  dependsOn: ['a'],\n  buildRequires: ['b', 'a'],\n")).toEqual(['a', 'b']);
  });

  it.each(CONSUMERS)('witness 3: a distribution that ships %s without consent is refused', (id) => {
    const features = [id, ...(RUNTIME_DEPS[id] ?? [])];
    expect(() => generateInclude({ features })).toThrow(new RegExp(`'${id}' \\(included\\) hard-depends on 'consent' \\(excluded\\)`));
    const ok = generateInclude({ features: [...features, ID] });
    expect(ok.generated).toBe(true);
    expect(ok.excludedBackend).not.toContain(ID);
  });

  it('the crm bundle alone is refused; with consent named it keeps consent in both registries', () => {
    expect(() => generateInclude({ bundles: ['crm'] })).toThrow(/hard-depends on 'consent' \(excluded\)/);
    const r = generateInclude({ bundles: ['crm'], features: [ID] });
    expect(r.backendSource).toContain("from './consent/feature.js'");
    expect(r.excludedFrontend).not.toContain(ID);
  });

  it('a distribution with no consumer drops consent from both registries', () => {
    const r = generateInclude({ bundles: ['agents'] });
    expect(r.generated).toBe(true);
    expect(r.excludedBackend).toContain(ID);
    expect(r.excludedFrontend).toContain(ID);
    expect(r.backendSource).not.toContain("/consent/feature.js'");
    expect(r.frontendSource).not.toMatch(/\/consent\//);
  });

  it('the default distribution generates nothing: the stock build keeps it', () => {
    expect(generate('default', { write: false }).generated).toBe(false);
  });
});

/**
 * What a distribution without consent runs: its generated registry never imports
 * `consent/feature.ts`, but the store modules still load, because analytics' consent
 * gate imports them and forms (in every build) imports that gate. A fresh module graph
 * that loads exactly that is the slim build's view.
 */
describe('core-shrink W2d1 — a build without the consent feature', () => {
  type Seam = typeof import('../src/host/consentSeam.js');
  type Erasure = typeof import('../src/host/subjectErasure.js');
  type Store = typeof import('../src/features/consent/consentService.js');
  type FormsSubmit = typeof import('../src/features/forms/publicSubmit.js');
  type OrderSourceMod = typeof import('../src/features/commerce/orderSource.js');
  let seam: Seam;
  let erasure: Erasure;
  let store: Store;
  let forms: FormsSubmit;
  let orderSource: OrderSourceMod;

  beforeAll(async () => {
    vi.resetModules();
    const persistence = await import('../src/host/hostExtPersistence.js');
    const { openStorage } = await import('../src/storage/index.js');
    persistence.initHostExtPersistence(await openStorage('memory://'));
    seam = await import('../src/host/consentSeam.js');
    erasure = await import('../src/host/subjectErasure.js');
    await import('../src/features/analytics/consentGate.js'); // what forms pulls in
    store = await import('../src/features/consent/consentService.js');
    forms = await import('../src/features/forms/publicSubmit.js');
    orderSource = await import('../src/features/commerce/orderSource.js');
    // analytics ON, so the order-source gate reaches its consent question (it returns
    // early with analytics off, which would make witness 5 vacuous).
    const toggles = await import('../src/host/featureToggles/registry.js');
    toggles.registerToggleDefault({ id: 'analytics', status: 'on', bucketUnit: 'tenant', salt: 'analytics' });
  });
  afterAll(() => { vi.resetModules(); });

  const req = (token?: string): Request => ({ headers: token ? { 'x-openwop-consent-token': token } : {} } as unknown as Request);

  it('witness 1: the seam stays empty, so it denies analytics and verifies no token', async () => {
    expect(seam.consentPortRegistered(), 'loading the store modules registers no port').toBe(false);
    expect(await seam.isAllowed('t-w2d1', 'sess-1', 'analytics')).toBe(false);
    expect(await seam.isAllowed('t-w2d1', 'sess-1', 'marketing')).toBe(false);
    expect(await seam.isAllowed('t-w2d1', 'sess-1', seam.ESSENTIAL_CONSENT_PURPOSE), 'positive control: necessary passes').toBe(true);
    expect(await seam.visitorAnalyticsAllowed('t-w2d1', 'sess-1', { tokenSubject: undefined, region: null })).toBe(false);
    expect(seam.visitorConsentContextOf(req('forged'), 't-w2d1', 'forged')).toEqual({ tokenSubject: undefined, region: null });
  });

  it('witness 2: a DSAR still erases consent rows, and no consent eraser is missing', async () => {
    const live = erasure.registeredSubjectEraserIds();
    for (const id of ['consentSubjectEraser', 'eraseTopicOptOuts', 'eraseClientChannelGrants']) expect(live, id).toContain(id);
    const tenantId = 't-w2d1-dsar';
    const subjectKey = 'alice@w2d1.test';
    await store.recordConsent({ tenantId, subjectKey, source: 'test', legalBasis: 'consent', categories: { necessary: true, analytics: true, marketing: true } });
    expect(await store.getConsent(tenantId, subjectKey), 'premise: a record exists').not.toBeNull();
    const r = await erasure.eraseSubject(tenantId, subjectKey);
    const consentIds = ['consentSubjectEraser', 'eraseTopicOptOuts', 'eraseClientChannelGrants'];
    expect(r.missing.filter((id) => consentIds.includes(id))).toEqual([]);
    expect(r.failedFeatures.filter((id) => consentIds.includes(id))).toEqual([]);
    expect(await store.getConsent(tenantId, subjectKey), 'the record is erased').toBeNull();
    expect(await store.isErasureTombstoned(tenantId, subjectKey), 'and the write barrier is in place').toBe(true);
  });

  it('witness 4: the FORMS public-submit gate keeps no visitor key and verifies no token', async () => {
    const plain = await forms.visitorSessionDecision(req(), 't-w2d1-forms', 'sess-forms-1', undefined);
    expect(plain).toMatchObject({ sessionKey: undefined, refusal: 'consent' });
    const forged = await forms.visitorSessionDecision(req('forged'), 't-w2d1-forms', 'sess-forms-1', 'forged');
    expect(forged.refusal, 'the token is never verified, so it cannot be refused as invalid').toBe('consent');
    expect(forged.sessionKey).toBeUndefined();
    expect(forged.visitorConsent).toEqual({ tokenSubject: undefined, region: null });
  });

  it('witness 5: the COMMERCE checkout keeps no visit source', async () => {
    const body = { visitorKey: 'sess-order-1', utm: { source: 'google' }, referrer: 'https://example.test/x' };
    expect(await orderSource.checkoutSourceOf(req(), 't-w2d1-order', body)).toBeUndefined();
  });

  it('positive control: composing the feature registers the port, and forms then gets its answers', async () => {
    await import('../src/features/consent/feature.js');
    expect(seam.consentPortRegistered()).toBe(true);
    const forged = await forms.visitorSessionDecision(req('forged'), 't-w2d1-forms', 'sess-forms-1', 'forged');
    expect(forged.refusal, 'the feature verifies the token and refuses it').toBe('validation_error');
    // The consent toggle is unregistered here, so the feature's own answer is permissive:
    // exactly what forms and commerce got before they asked the seam.
    expect(await orderSource.checkoutSourceOf(req(), 't-w2d1-order', { visitorKey: 'sess-order-1' })).toMatchObject({ visitorKey: 'sess-order-1' });
  });
});

describe('core-shrink W2d1 — consent: the default build', () => {
  const KEYS = ['OPENWOP_STORAGE_DSN', 'OPENWOP_SESSION_SECRET', 'OPENWOP_TEST_AUTH_ENABLED', 'OPENWOP_AUTH_DISABLE_COOKIES', 'OPENWOP_DEMO_MODE', 'OPENWOP_BILLING_PLAN_FEATURES'] as const;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  let server: http.Server | undefined;
  let BASE = '';
  let m: {
    registry: typeof import('../src/host/featureToggles/registry.js');
    toggles: typeof import('../src/host/featureToggles/service.js');
    bundles: typeof import('../src/host/featureBundles.js');
    activation: typeof import('../src/host/featureBundleActivation.js');
    billing: typeof import('../src/features/billing/billingService.js');
    seam: typeof import('../src/host/consentSeam.js');
  };

  beforeAll(async () => {
    vi.resetModules();
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    delete process.env.OPENWOP_DEMO_MODE;
    delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
    const { createApp } = await import('../src/index.js');
    m = {
      registry: await import('../src/host/featureToggles/registry.js'),
      toggles: await import('../src/host/featureToggles/service.js'),
      bundles: await import('../src/host/featureBundles.js'),
      activation: await import('../src/host/featureBundleActivation.js'),
      billing: await import('../src/features/billing/billingService.js'),
      seam: await import('../src/host/consentSeam.js'),
    };
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`; res(); }); });
  });
  afterAll(async () => {
    for (const [k, v] of saved) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await new Promise<void>((res) => (server ? server.close(() => res()) : res()));
  });

  it('the toggle is unchanged: `consent`, default OFF, tenant bucket; the feature answers the seam', () => {
    expect(m.registry.getToggleDefault(ID)).toMatchObject({ id: ID, status: 'off', bucketUnit: 'tenant', category: 'Customer Data Platform' });
    expect(m.seam.consentPortRegistered()).toBe(true);
  });

  it('is never plan-gated: not sellable, and a narrowed free plan without it still entitles it', async () => {
    expect(m.bundles.isSellableBundleFeature(ID)).toBe(false);
    expect(m.bundles.bundleOfFeature(ID)).toBeUndefined();
    process.env.OPENWOP_BILLING_PLAN_FEATURES = JSON.stringify({ free: ['comments', 'docs', 'documents', 'evals', 'model-router'] });
    try {
      await m.billing.__resetBilling();
      const allowed = (await m.billing.resolveEntitlements('t-w2d1-plan', true)).allowedFeatures;
      expect(Array.isArray(allowed), 'the plan is narrowed, not "*"').toBe(true);
      expect(allowed).toContain(ID);
      expect(allowed, 'positive control: an unlisted SELLABLE feature is excluded').not.toContain('crm');
    } finally {
      delete process.env.OPENWOP_BILLING_PLAN_FEATURES;
      await m.billing.__resetBilling();
    }
  });

  it('buildRequires has no runtime effect: no disable-lock, no bundle pull-in', async () => {
    for (const id of CONSUMERS) expect(m.registry.getFeatureDependencies(id), id).not.toContain(ID);
    expect(m.registry.getFeatureDependents(ID)).toEqual([]);
    for (const b of ['crm', 'marketing', 'customer-data-platform', 'integrations']) {
      expect(m.activation.bundleClosure(b), `enabling ${b} never switches consent on`).not.toContain(ID);
    }
    // analytics defaults ON and consent OFF: a dependsOn would make every save that
    // leaves consent off a 409. buildRequires does not.
    expect(m.registry.getToggleDefault('analytics')?.status).toBe('on');
    expect(await m.toggles.computeDisableBlockers({ ...m.registry.getToggleDefault(ID)!, status: 'off' })).toEqual([]);
  });

  async function ownerWithOrg(): Promise<{ call: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>; orgId: string; tenantId: string }> {
    let cookie = '';
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${BASE}${path}`, {
        method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const h = res.headers as { getSetCookie?: () => string[] };
      for (const c of (typeof h.getSetCookie === 'function' ? h.getSetCookie() : [])) { const mm = /(__session=[^;]+)/.exec(c); if (mm) cookie = mm[1]!; }
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    };
    const su = await call('POST', '/host/openwop-app/test/login', { email: `w2d1-${Date.now()}-${Math.random()}@acme.test` });
    expect(su.status, JSON.stringify(su.body)).toBe(201);
    const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const user = su.body.user as { tenantId?: string } | undefined;
    const tenantId = user?.tenantId ?? (su.body.tenantId as string | undefined) ?? '';
    expect(tenantId).toBeTruthy();
    return { call, orgId: org.body.orgId as string, tenantId };
  }

  it('OFF (the default): the regime routes 404 while the DSAR lane serves; ON for the workspace: the regime serves', async () => {
    const { call, orgId, tenantId } = await ownerWithOrg();
    const ORG = `/host/openwop-app/consent/orgs/${orgId}`;
    expect((await call('GET', `${ORG}/policy`)).status).toBe(404);
    expect((await call('GET', `${ORG}/records`)).status).toBe(404);
    const del = await call('DELETE', `${ORG}/subjects/w2d1-subject`);
    expect(del.status, JSON.stringify(del.body)).toBe(200);
    expect((del.body.erasure as { failed: number }).failed).toBe(0);
    const d = m.registry.getToggleDefault(ID)!;
    await m.toggles.saveConfig({ ...d, tenantOverrides: { [tenantId]: { status: 'on' } } }, 'test');
    try {
      expect((await call('GET', `${ORG}/policy`)).status).toBe(200);
    } finally {
      await m.toggles.saveConfig(d, 'test');
    }
  });
});
