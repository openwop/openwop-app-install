/**
 * CMS page experiments (ADR 0236 — campaign gap D1) — ROUTE + service harness.
 * Covers: the extracted shared bucketing helper (sticky determinism + rough
 * distribution),
 * experiment validation (weights sum to 100, one-running-per-page, versions
 * must exist), the consent-gated public assignment seam (no vk ⇒ byte-identical
 * response; vk+consent ⇒ variant snapshot + additive stamp; holdout ⇒ published
 * content, still stamped), promote-winner via the EXISTING CMS verbs (restore →
 * publish, or restore → submit + honest `pendingApproval` under the approval
 * gate), the two-proportion results projection (incl. `insufficientSample`
 * honesty), and `cms.experiment.*` audit rows with payload.tenantId.
 *
 * Sabotage-witnessed (grade-tests wave 16, w16g4-px-*): a non-deterministic bucket reds the
 * sticky case; a skewed weight walk reds the 50/50 case; a flipped z sign reds the pure-math
 * and verdict cases; dropping the sum-to-100 / one-running rules reds validation; an
 * always-present visitor key, a bypassed consent gate, or a non-degrading consent failure red
 * the public-seam cases; ignoring the approval gate reds promote; honouring the client's
 * claimed variant, counting pre-D3 stamps, or refusing stopped experiments reds the ANLWF-3 /
 * ANL-18 cases; an unstamped tenantId reds the audit case.
 * CUT (wave 16): "is byte-identical to the toggle engine assignVariant" — `assignVariant` is a
 * one-line delegation to `assignWeightedVariant`, so the two can never differ (it stayed green
 * under w16g4-px-distribution while the 50/50 case went red).
 */

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// ADR 0849 D4 — failure injection at the consent gate the page serve imports.
let consentReadFails = false;
// RTE-08 — a consent read that answers late (ms), to prove the time limit.
let consentReadDelayMs = 0;
vi.mock('../src/features/consent/consentService.js', async (orig) => {
  const actual = await orig<typeof import('../src/features/consent/consentService.js')>();
  return {
    ...actual,
    isAllowed: async (...args: Parameters<typeof actual.isAllowed>) => {
      if (consentReadFails) throw new Error('consent store unavailable');
      if (consentReadDelayMs > 0) await new Promise((r) => setTimeout(r, consentReadDelayMs));
      return actual.isAllowed(...args);
    },
  };
});
import { createApp } from '../src/index.js';
import { experimentTimeLimitMs } from '../src/features/publishing/publishingService.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __resetCustomDomains, addDomain, invalidateHostCache, verifyDomain } from '../src/host/customDomains.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { hasPendingApprovalForPage } from '../src/host/approvalService.js';
import { assignWeightedVariant, bucketOf, type AssignmentHash } from '../src/host/variantAssignment.js';
import { twoProportionZ, findRunningExperiment, assignVariantForVisitor, createOneChangeVersion } from '../src/features/cms/pageExperimentsService.js';
import { createPage, transitionPage, updatePage, listVersionSummaries } from '../src/features/cms/cmsService.js';
import { recordEvent, listEvents, __putRawEventForTests } from '../src/features/analytics/analyticsService.js';

let BASE: string;
let server: http.Server;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'analytics']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

async function setToggle(id: string, status: 'on' | 'off'): Promise<void> {
  const d = getToggleDefault(id);
  expect(d, `${id} toggle must be declared`).toBeTruthy();
  if (d) await saveConfig({ ...d, status }, 'test');
}

// The success shapes these routes return. `res.json()` is untyped; this declares the contract
// the assertions below check (a response that does not match fails those assertions).
interface VariantRow {
  key: string; versionId: string | null; weight: number;
  sessions: number; conversions: number; conversionRate: number;
  zScore: number | null; significant: boolean | null; insufficientSample: boolean;
}
interface ExperimentBody { experimentId: string; salt: string; assignmentHash?: AssignmentHash; status: string; variants: VariantRow[] }
interface Body extends ExperimentBody {
  orgId: string; pageId: string; slug: string; title: string;
  versions: Array<{ versionId: string; snapshot: { title: string } }>;
  experiments: ExperimentBody[];
  sections: Array<{ data: Record<string, unknown> }>;
  experiment?: { experimentId: string; variant?: string; status?: string };
  pendingApproval: boolean;
  page: { pageId: string; status: string; title: string } | null;
  baselineKey: string;
  unattributed: { legacy: number; dropped: number };
  /** ADR 0949 P0 */
  health: { stopEarly: string; srm: { chiSquare: number; pValue: number; mismatch: boolean; alpha: number } | null };
  significanceWithheld?: 'srm';
  /** RTE-07 */
  serveDefaults?: { on: boolean; changedAt?: string };
  user?: { userId: string };
  changed?: boolean;
}
interface Res { status: number; body: Body }
interface Client {
  get: (p: string) => Promise<Res>;
  post: (p: string, b?: unknown) => Promise<Res>;
  patch: (p: string, b?: unknown) => Promise<Res>;
  del: (p: string) => Promise<Res>;
  put: (p: string, b?: unknown) => Promise<Res>;
}
function client(): Client {
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out = (res.status === 204 ? undefined : await res.json().catch(() => undefined)) as Body; // wire JSON (204/unparseable bodies are never read)
    return { status: res.status, body: out };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), patch: (p, b) => call('PATCH', p, b), del: (p) => call('DELETE', p), put: (p, b) => call('PUT', p, b) };
}

let n = 0;
async function ownerOrg(): Promise<{ owner: Client; orgId: string; tenantId: string }> {
  const tenantId = `org:px-${Date.now()}-${n++}`;
  const owner = client();
  const r = await owner.post('/host/openwop-app/test/login', { email: `px-${Date.now()}-${n++}@acme.test`, tenantId });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  const org = await owner.post('/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status, JSON.stringify(org.body)).toBe(201);
  return { owner, orgId: org.body.orgId, tenantId };
}

const cms = (orgId: string, s = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${s}`;
const exps = (orgId: string, pageId: string, s = ''): string => cms(orgId, `/pages/${encodeURIComponent(pageId)}/experiments${s}`);
const pub = (orgId: string, s: string): string => `/host/openwop-app/public/${encodeURIComponent(orgId)}${s}`;

/**
 * A page with TWO published snapshots: version 1 ("V1 Title") then the live
 * version 2 ("V2 Title"). Returns the OLD snapshot's versionId — the variant
 * content an experiment serves against the live published page.
 */
async function pageWithHistory(owner: Client, orgId: string): Promise<{ pageId: string; slug: string; v1: string }> {
  const created = await owner.post(cms(orgId, '/pages'), { title: 'V1 Title', sections: [{ type: 'hero', data: { heading: 'Version One Heading' } }] });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const pageId = created.body.pageId;
  expect((await owner.post(cms(orgId, `/pages/${pageId}/publish`))).status).toBe(200); // snapshot v1
  expect((await owner.post(cms(orgId, `/pages/${pageId}/unpublish`))).status).toBe(200);
  const patched = await owner.patch(cms(orgId, `/pages/${pageId}`), { title: 'V2 Title', sections: [{ type: 'hero', data: { heading: 'Version Two Heading' } }] });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  const pub2 = await owner.post(cms(orgId, `/pages/${pageId}/publish`));
  expect(pub2.status, JSON.stringify(pub2.body)).toBe(200);
  const versions = await owner.get(cms(orgId, `/pages/${pageId}/versions`));
  expect(versions.status).toBe(200);
  const v1 = versions.body.versions.find((v) => v.snapshot.title === 'V1 Title');
  expect(v1, 'the v1 snapshot must exist').toBeTruthy();
  return { pageId, slug: pub2.body.slug, v1: v1!.versionId };
}

/** 50/50 holdout-vs-snapshot experiment (control = holdout, legacy = v1). */
const fiftyFifty = (v1: string) => ({
  name: 'Hero copy test',
  variants: [
    { key: 'control', versionId: null, weight: 50 },
    { key: 'legacy', versionId: v1, weight: 50 },
  ],
});

/** A visitor key the shared bucketing maps to `wanted` for this experiment. */
function visitorFor(exp: { experimentId: string; salt: string; assignmentHash?: AssignmentHash; variants: Array<{ key: string; weight: number }> }, wanted: string): string {
  for (let i = 0; i < 500; i++) {
    const vk = `vis-${wanted}-${i}`;
    if (assignWeightedVariant(vk, exp.experimentId, exp.salt, exp.variants, exp.assignmentHash) === wanted) return vk;
  }
  throw new Error(`no visitor key found for variant ${wanted}`);
}

const storage = () => {
  const s = __hostExtStorage();
  expect(s, 'host-ext storage must be wired').toBeTruthy();
  return s!;
};

// ─── the extracted shared helper ─────────────────────────────────────────────

describe('variantAssignment — the extracted shared bucketing helper', () => {
  const variants = [{ key: 'A', weight: 50 }, { key: 'B', weight: 50 }];

  it('is sticky/deterministic for the same (unit, scope, salt, weights)', () => {
    const first = assignWeightedVariant('vis-1', 'pexp:x', 's1', variants);
    for (let i = 0; i < 25; i++) expect(assignWeightedVariant('vis-1', 'pexp:x', 's1', variants)).toBe(first);
    expect(bucketOf('vis-1', 'pexp:x', 's1')).toBe(bucketOf('vis-1', 'pexp:x', 's1'));
  });

  it('roughly honors 50/50 weights over many visitors', () => {
    let a = 0;
    const total = 2000;
    for (let i = 0; i < total; i++) if (assignWeightedVariant(`vis-${i}`, 'pexp:dist', 'salt', variants) === 'A') a++;
    expect(a / total).toBeGreaterThan(0.4);
    expect(a / total).toBeLessThan(0.6);
  });

});

describe('twoProportionZ — pure math', () => {
  it('matches the pooled two-proportion z for a known case', () => {
    // 8/40 (20%) vs 20/40 (50%): pooled 0.35 ⇒ z ≈ 2.8130
    expect(twoProportionZ(8, 40, 20, 40)!).toBeCloseTo(2.813, 2);
  });
  it('is null on empty samples and zero pooled variance', () => {
    expect(twoProportionZ(0, 0, 5, 10)).toBeNull();
    expect(twoProportionZ(0, 10, 0, 10)).toBeNull(); // both rates 0 — no variance
    expect(twoProportionZ(10, 10, 10, 10)).toBeNull(); // both rates 1
  });
});

// ─── validation + lifecycle ──────────────────────────────────────────────────

describe('experiments — validation', () => {
  it('rejects weights that do not sum to 100, <2 variants, duplicate keys, and unknown versions', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const post = (variants: unknown) => owner.post(exps(orgId, pageId), { name: 'X', variants });

    expect((await post([{ key: 'a', versionId: null, weight: 50 }, { key: 'b', versionId: v1, weight: 40 }])).status).toBe(400);
    expect((await post([{ key: 'only', versionId: null, weight: 100 }])).status).toBe(400);
    expect((await post([{ key: 'dup', versionId: null, weight: 50 }, { key: 'dup', versionId: v1, weight: 50 }])).status).toBe(400);
    expect((await post([{ key: 'a', versionId: null, weight: 50 }, { key: 'b', versionId: 'pver:nope', weight: 50 }])).status).toBe(400);
    expect((await post([{ key: 'a', versionId: null, weight: 50.5 }, { key: 'b', versionId: v1, weight: 49.5 }])).status).toBe(400);

    const ok = await post(fiftyFifty(v1).variants);
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.status).toBe('draft');
    expect(typeof ok.body.salt).toBe('string');
    expect((await owner.get(exps(orgId, pageId))).body.experiments).toHaveLength(1);
  });

  it('enforces ONE running experiment per page; running experiments are immutable', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e1 = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    const e2 = (await owner.post(exps(orgId, pageId), { ...fiftyFifty(v1), name: 'Second' })).body;

    expect((await owner.post(exps(orgId, pageId, `/${e1.experimentId}/start`))).status).toBe(200);
    expect((await owner.post(exps(orgId, pageId, `/${e2.experimentId}/start`))).status).toBe(409);
    // running ⇒ no edits, no delete
    expect((await owner.patch(exps(orgId, pageId, `/${e1.experimentId}`), { name: 'renamed' })).status).toBe(409);
    expect((await owner.del(exps(orgId, pageId, `/${e1.experimentId}`))).status).toBe(409);
    // stop the first ⇒ the second can start
    expect((await owner.post(exps(orgId, pageId, `/${e1.experimentId}/stop`))).status).toBe(200);
    expect((await owner.post(exps(orgId, pageId, `/${e2.experimentId}/start`))).status).toBe(200);
  });
});

// ─── the public assignment seam ──────────────────────────────────────────────

describe('public page read — consent-gated assignment seam', () => {
  it('no vk ⇒ byte-identical response (no experiment exposure)', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const anon = client();
    const before = await anon.get(pub(orgId, `/pages/${slug}`));
    expect(before.status).toBe(200);

    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    expect((await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`))).status).toBe(200);

    const after = await anon.get(pub(orgId, `/pages/${slug}`));
    expect(after.status).toBe(200);
    expect(after.body).toEqual(before.body); // the unchanged-shape guarantee
    expect(after.body.experiment).toBeUndefined();
  });

  it('vk + consent ⇒ sticky variant snapshot + additive stamp; holdout serves published', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const anon = client();

    const vkLegacy = visitorFor(e, 'legacy');
    const vkControl = visitorFor(e, 'control');

    // consent toggle OFF ⇒ permissive (the beacon's exact gate semantics)
    const legacy = await anon.get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkLegacy)}`));
    expect(legacy.status).toBe(200);
    expect(legacy.body.title).toBe('V1 Title'); // the snapshot's content
    expect(legacy.body.sections[0]?.data.heading).toBe('Version One Heading');
    expect(legacy.body.experiment).toEqual({ experimentId: e.experimentId, variant: 'legacy' });
    // sticky: same vk, same variant
    expect((await anon.get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkLegacy)}`))).body.experiment?.variant).toBe('legacy');

    // holdout: the LIVE published content, still stamped (tracked)
    const control = await anon.get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkControl)}`));
    expect(control.body.title).toBe('V2 Title');
    expect(control.body.sections[0]?.data.heading).toBe('Version Two Heading');
    expect(control.body.experiment).toEqual({ experimentId: e.experimentId, variant: 'control' });

    // an oversized vk is ignored (honest degradation, no exposure)
    const oversized = await anon.get(pub(orgId, `/pages/${slug}?vk=${'x'.repeat(600)}`));
    expect(oversized.body.experiment).toBeUndefined();
    expect(oversized.body.title).toBe('V2 Title');
  });

  // RTE-07 — one switch returns the client's public pages to their default version,
  // on the very next request, and gives the test back when it is switched off.
  // Sabotage (each run, each red): the page serve not reading the switch; the
  // switch read answering off when the row says on; the PUT open to a Viewer;
  // the PUT accepting extra fields; the switch leaking to another client.
  it('serve-defaults: the next request gets the published page with no stamp; off again restores the test', async () => {
    await setToggle('experiments', 'on');
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const sw = `/host/openwop-app/experiments/orgs/${encodeURIComponent(orgId)}/serve-defaults`;
    const anon = client();
    const variantUrl = pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(visitorFor(e, 'legacy'))}`);

    expect((await owner.get(sw)).body.serveDefaults).toEqual({ on: false });
    expect((await anon.get(variantUrl)).body.title).toBe('V1 Title');

    const on = await owner.put(sw, { on: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.serveDefaults?.on).toBe(true);
    expect(on.body.changed).toBe(true);
    // The very next public read: the published page, no stamp. No wait, no cache.
    const during = await anon.get(variantUrl);
    expect(during.status).toBe(200);
    expect(during.body.title).toBe('V2 Title');
    expect(during.body.experiment).toBeUndefined();
    // The test itself is untouched: still running.
    expect((await owner.get(exps(orgId, pageId))).body.experiments[0]?.status).toBe('running');
    // Saying it twice changes nothing.
    expect((await owner.put(sw, { on: true })).body.changed).toBe(false);

    // Another client of the same workspace is not affected.
    const other = await owner.post('/host/openwop-app/orgs', { name: 'Other client' });
    expect((await owner.get(`/host/openwop-app/experiments/orgs/${encodeURIComponent(other.body.orgId)}/serve-defaults`)).body.serveDefaults).toEqual({ on: false });

    // Refusals: a bad body, an extra field, and someone with no place in this client.
    expect((await owner.put(sw, { on: 'yes' })).status).toBe(400);
    expect((await owner.put(sw, { on: false, until: 'tomorrow' })).status).toBe(400);
    const stranger = client();
    await stranger.post('/host/openwop-app/test/login', { email: `px-stranger-${Date.now()}@else.test`, tenantId: `org:px-else-${Date.now()}` });
    expect([403, 404]).toContain((await stranger.put(sw, { on: false })).status);
    // A Viewer of this client may read the switch and may not change it.
    const viewer = client();
    const vLogin = await viewer.post('/host/openwop-app/test/login', { email: `px-viewer-${Date.now()}@acme.test`, tenantId });
    expect(vLogin.body.user?.userId, 'the viewer needs an id to be made a member').toBeTruthy();
    expect((await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'Vee', subject: vLogin.body.user?.userId, roles: ['viewer'] })).status).toBe(201);
    expect((await viewer.get(sw)).body.serveDefaults?.on).toBe(true);
    expect((await viewer.put(sw, { on: false })).status).toBe(403);
    // ADR 1377: nor may a Viewer take the note about a rollback off a test.
    expect((await viewer.post(`/host/openwop-app/experiments/orgs/${encodeURIComponent(orgId)}/experiments/${e.experimentId}/dismiss-rollback-note`)).status).toBe(403);
    expect((await anon.get(variantUrl)).body.title).toBe('V2 Title'); // none of those switched it off

    const off = await owner.put(sw, { on: false });
    expect(off.body.serveDefaults?.on).toBe(false);
    const after = await anon.get(variantUrl);
    expect(after.body.title).toBe('V1 Title');
    expect(after.body.experiment).toEqual({ experimentId: e.experimentId, variant: 'legacy' });
  });

  // ADR 1362 D6 — on a customer's own domain the server draws the page, so the key
  // arrives in the `owp_vk` cookie and the consent check runs on that request.
  it('a customer domain serves the arm to a consenting cookie, the published page to anyone else', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    let vk = '';
    for (let i = 0; i < 500 && !vk; i++) {
      const k = `vk-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
      if (assignWeightedVariant(k, e.experimentId, e.salt, e.variants, e.assignmentHash) === 'legacy') vk = k;
    }
    await __resetCustomDomains();
    const host = `px-${n++}.acme.test`;
    const d = await addDomain({ tenantId, orgId, createdBy: 'u', hostname: host });
    await verifyDomain(tenantId, orgId, host, async () => [[d.verificationToken]]);
    invalidateHostCache();
    await setToggle('custom-domains', 'on');
    const open = (cookie?: string): Promise<{ body: string; cache: string }> => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: `/p/${slug}`, headers: { host, ...(cookie ? { cookie } : {}) } }, (res) => {
        let body = ''; res.on('data', (c) => (body += c)); res.on('end', () => resolve({ body, cache: String(res.headers['cache-control']) }));
      });
      req.on('error', reject); req.end();
    });
    try {
      const arm = await open(`other=1; owp_vk=${vk}`);
      expect(arm.body).toContain('Version One Heading');
      expect(arm.cache).toBe('private, no-store');
      const plain = await open();
      expect(plain.body).toContain('Version Two Heading');
      expect(plain.cache).toMatch(/^public/);
      for (const bad of ['nonsense', `${vk}%7Cforged-token`, '%E0%A4%A']) expect((await open(`owp_vk=${bad}`)).body, bad).toContain('Version Two Heading');
      // The choice is judged again on the server: no recorded yes, no test.
      await setToggle('consent', 'on');
      expect((await open(`owp_vk=${vk}`)).body).toContain('Version Two Heading');
    } finally {
      await setToggle('consent', 'off');
      await setToggle('custom-domains', 'off');
      await __resetCustomDomains();
    }
  });

  it('consent regime ON: no analytics consent ⇒ plain published page; granted ⇒ variant', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const anon = client();
    const vkLegacy = visitorFor(e, 'legacy');

    await setToggle('consent', 'on');
    try {
      const denied = await anon.get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkLegacy)}`));
      expect(denied.status).toBe(200);
      expect(denied.body.experiment).toBeUndefined();
      expect(denied.body.title).toBe('V2 Title'); // plain published — no exposure

      // CONS-2 — the public capture route no longer accepts a caller-chosen
      // `subjectKey` (it was an anonymous forgery vector into the keyspace
      // shared with contactIds / userIds / emails). A visitor key granted
      // through the ONE consent service is the same write the route now makes.
      const { mergeConsentCategories } = await import('../src/features/consent/consentService.js');
      await mergeConsentCategories({ tenantId, subjectKey: vkLegacy, categories: { analytics: true }, source: 'public' });
      const granted = await anon.get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkLegacy)}`));
      expect(granted.body.experiment).toEqual({ experimentId: e.experimentId, variant: 'legacy' });
      expect(granted.body.title).toBe('V1 Title');
    } finally {
      await setToggle('consent', 'off');
    }
  });

  it('ADR 0849 D4 — an unreadable consent store serves the published page, never a 500', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const vkLegacy = visitorFor(e, 'legacy');
    consentReadFails = true;
    try {
      const r = await client().get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkLegacy)}`));
      expect(r.status).toBe(200); // RED on `b634adc76`: 500
      expect(r.body.experiment).toBeUndefined();
      expect(r.body.title).toBe('V2 Title'); // the published page — no exposure
    } finally { consentReadFails = false; }
  });

  // Campaign Studio RTE-08. Sabotages (each run, each red): no time limit reds 1
  // (the page waits out the slow read and is served the variant); a timed-out read
  // still stamped reds 1; the limit ignored below its floor reds 3.
  it('RTE-08 1. a slow assignment read falls back to the published page inside the limit', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const vkLegacy = visitorFor(e, 'legacy');
    const prior = process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS;
    process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS = '120';
    consentReadDelayMs = 1500;
    try {
      const started = Date.now();
      const r = await client().get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(vkLegacy)}`));
      const took = Date.now() - started;
      expect(r.status).toBe(200);
      expect(r.body.title).toBe('V2 Title'); // the published page, not the variant
      expect(r.body.experiment).toBeUndefined(); // and no exposure is claimed
      expect(took, `the page waited ${took} ms for a 1500 ms read`).toBeLessThan(1200);
    } finally {
      consentReadDelayMs = 0;
      if (prior === undefined) delete process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS; else process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS = prior;
    }
  });

  it('RTE-08 2. a read inside the limit still serves the assigned variant', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    consentReadDelayMs = 40;
    try {
      const r = await client().get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(visitorFor(e, 'legacy'))}`));
      expect(r.status).toBe(200);
      expect(r.body.experiment).toEqual({ experimentId: e.experimentId, variant: 'legacy' });
      expect(r.body.title).toBe('V1 Title');
    } finally { consentReadDelayMs = 0; }
  });

  it('RTE-08 3. the limit is 800 ms by default and is held to 50–5000', () => {
    const prior = process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS;
    try {
      const at = (v: string | undefined): number => {
        if (v === undefined) delete process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS; else process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS = v;
        return experimentTimeLimitMs();
      };
      expect(at(undefined)).toBe(800);
      expect(at('nonsense')).toBe(800);
      expect(at('0')).toBe(800);
      expect(at('-5')).toBe(800);
      expect(at('1')).toBe(50);
      expect(at('250.9')).toBe(250);
      expect(at('999999')).toBe(5000);
    } finally {
      if (prior === undefined) delete process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS; else process.env.OPENWOP_PAGE_EXPERIMENT_TIMEOUT_MS = prior;
    }
  });
});

// ─── promote winner ──────────────────────────────────────────────────────────

describe('promote winner — existing CMS verbs', () => {
  it('version variant: restoreVersion → publish; the experiment ends promoted', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));

    const promoted = await owner.post(exps(orgId, pageId, `/${e.experimentId}/promote`), { variantKey: 'legacy' });
    expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
    expect(promoted.body.pendingApproval).toBe(false);
    expect(promoted.body.experiment?.status).toBe('promoted');
    expect(promoted.body.page?.status).toBe('published');
    expect(promoted.body.page?.title).toBe('V1 Title');

    // the winner is now the LIVE published page
    const anon = client();
    const live = await anon.get(pub(orgId, `/pages/${slug}`));
    expect(live.body.title).toBe('V1 Title');
    expect(live.body.experiment).toBeUndefined(); // stopped — no more exposure

    // promote is a running-only verb (the experiment already ended)
    expect((await owner.post(exps(orgId, pageId, `/${e.experimentId}/promote`), { variantKey: 'legacy' })).status).toBe(409);
    // unknown variant on a fresh running experiment 400s
    const e2 = (await owner.post(exps(orgId, pageId), { ...fiftyFifty(v1), name: 'Again' })).body;
    await owner.post(exps(orgId, pageId, `/${e2.experimentId}/start`));
    expect((await owner.post(exps(orgId, pageId, `/${e2.experimentId}/promote`), { variantKey: 'nope' })).status).toBe(400);
  });

  it('holdout variant: nothing to publish — the live page already won', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));

    const promoted = await owner.post(exps(orgId, pageId, `/${e.experimentId}/promote`), { variantKey: 'control' });
    expect(promoted.status).toBe(200);
    expect(promoted.body.pendingApproval).toBe(false);
    expect(promoted.body.page).toBeNull();
    expect(promoted.body.experiment?.status).toBe('promoted');
    expect((await client().get(pub(orgId, `/pages/${slug}`))).body.title).toBe('V2 Title'); // untouched
  });

  it('approval gate ON: promote submits the winner as a draft and reports pendingApproval honestly; the live page stays', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));

    await setToggle('cms-approval-gate', 'on');
    try {
      const promoted = await owner.post(exps(orgId, pageId, `/${e.experimentId}/promote`), { variantKey: 'legacy' });
      expect(promoted.status, JSON.stringify(promoted.body)).toBe(200);
      expect(promoted.body.pendingApproval).toBe(true);
      expect(promoted.body.page?.status).toBe('in_review'); // NOT live — the inbox decides
      expect(promoted.body.experiment?.status).toBe('promoted');
      expect(await hasPendingApprovalForPage(tenantId, promoted.body.page!.pageId)).toBe(true);
      expect((await client().get(pub(orgId, `/pages/${slug}`))).body.title).toBe('V2 Title'); // readers keep it
    } finally {
      await setToggle('cms-approval-gate', 'off');
    }
  });
});

// ─── results projection ──────────────────────────────────────────────────────


// ANLWF-3 / ADR 0651 D3 — stamps are RE-DERIVED at ingest, so a fixture may no
// longer hand-pick a variant per session key (that is the forgery the fix closes).
// Mine keys the deterministic assignment actually places on each variant instead;
// every numeric assertion below is unchanged, the fixture just stopped lying.
async function keysOn(tenantId: string, orgId: string, pageId: string, variant: string, n: number, prefix: string): Promise<string[]> {
  const exp = await findRunningExperiment(tenantId, orgId, pageId);
  if (!exp) throw new Error('keysOn: experiment not running — fixture is vacuous');
  const out: string[] = [];
  for (let i = 0; out.length < n && i < n * 40; i++) {
    const k = `${prefix}-${i}`;
    if (assignVariantForVisitor(exp, k)?.key === variant) out.push(k);
  }
  if (out.length < n) throw new Error(`keysOn: only ${out.length}/${n} keys landed on ${variant}`);
  return out;
}

describe('results — read-time projection over stamped events', () => {
  // ADR 0949 P0 (E-1, E-4) — the legacy verdict carries an SRM check and the
  // fixed-horizon notice; a broken split withholds `significant`.
  async function seed(tenantId: string, orgId: string, pageId: string, experimentId: string, arm: string, sessions: number, conversions: number, prefix: string): Promise<void> {
    const keys = await keysOn(tenantId, orgId, pageId, arm, sessions, prefix);
    for (let i = 0; i < sessions; i++) {
      await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: keys[i], experiment: { id: experimentId, variant: arm } } });
      if (i < conversions) await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: keys[i], experiment: { id: experimentId, variant: arm } } });
    }
  }

  it('ADR 0949 P0: a balanced split keeps its verdict and carries the SRM check + stop-early notice', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    await seed(tenantId, orgId, pageId, e.experimentId, 'control', 100, 10, 'bc');
    await seed(tenantId, orgId, pageId, e.experimentId, 'legacy', 100, 40, 'bl');
    const r = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.health).toMatchObject({ stopEarly: 'fixed_horizon_do_not_stop_early', srm: { mismatch: false, chiSquare: 0 } });
    expect(r.body.significanceWithheld).toBeUndefined();
    expect(r.body.variants[1]).toMatchObject({ key: 'legacy', significant: true });
  });

  it('ADR 0949 P0: a broken split (300 vs 100 on 50/50) withholds every verdict', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    await seed(tenantId, orgId, pageId, e.experimentId, 'control', 300, 30, 'sc');
    await seed(tenantId, orgId, pageId, e.experimentId, 'legacy', 100, 40, 'sl');
    const r = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.health.srm).toMatchObject({ mismatch: true, chiSquare: 100 });
    expect(r.body.significanceWithheld).toBe('srm');
    expect(r.body.variants.map((v) => v.significant)).toEqual([null, null]);
  });

  it('reports insufficientSample honestly below the session floor', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));

    const stamp = (variant: string) => ({ id: e.experimentId, variant });
    const ic = await keysOn(tenantId, orgId, pageId, 'control', 3, 'ic');
    const il = await keysOn(tenantId, orgId, pageId, 'legacy', 3, 'il');
    for (let i = 0; i < 3; i++) {
      await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: ic[i], experiment: stamp('control') } });
      await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: il[i], experiment: stamp('legacy') } });
      await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: il[i], experiment: stamp('legacy') } });
    }
    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: ic[0], experiment: stamp('control') } });
    // a duplicate conversion in one session must not double-count. (Was the literal
    // 'il-0', which is not a mined key: with server-derived stamps its assignment is
    // salt-dependent, so the fixture was green by luck — ADR 0651 D3 fold, 2026-09-10.)
    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: il[0], experiment: stamp('legacy') } });

    const r = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.baselineKey).toBe('control');
    const [control, legacy] = r.body.variants;
    expect(control).toMatchObject({ key: 'control', sessions: 3, conversions: 1, zScore: null, significant: null, insufficientSample: true });
    expect(control.conversionRate).toBeCloseTo(1 / 3, 5);
    expect(legacy).toMatchObject({ key: 'legacy', sessions: 3, conversions: 3, significant: null, insufficientSample: true });
    expect(legacy.conversionRate).toBe(1);
  });

  // ANLWF-3 / ADR 0651 D3 — the ADR 0236 experiment stamp is CLIENT-FORGEABLE.
  // `recordEvent` accepted `experiment.{id,variant}` verbatim (length caps and
  // both-or-neither were the entire validation) and `experimentResults` built its
  // per-variant session/conversion sets from those fields — then ran a
  // two-proportion z-test and emitted `significant`. An unauthenticated caller
  // could POST conversions stamped with a variant no visitor was ever assigned to
  // and move a published A/B test's verdict anywhere. The render side already
  // derives the variant deterministically from (sessionKey, experimentId, salt);
  // ingest must do the same and IGNORE the client's `variant`.
  it('ANLWF-3: a conversion stamped with a variant the session was NOT assigned lands on the ASSIGNED one', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const running = await findRunningExperiment(tenantId, orgId, pageId);
    expect(running, 'the experiment must be running — otherwise this test is vacuous').toBeTruthy();

    // Find a session key the deterministic assignment puts on CONTROL, then forge
    // a conversion claiming LEGACY for that very session.
    let key = '';
    for (let i = 0; i < 200 && !key; i++) {
      const k = `forged-${i}`;
      if (assignVariantForVisitor(running!, k)?.key === 'control') key = k;
    }
    expect(key, 'must find a control-assigned key in 200 tries (50/50 split)').toBeTruthy();
    await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: key, experiment: { id: e.experimentId, variant: 'legacy' } } });
    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: key, experiment: { id: e.experimentId, variant: 'legacy' } } });

    const r = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    const byKey = Object.fromEntries(r.body.variants.map((v) => [v.key, v]));
    // The forged stamp must NOT be honoured: the session was assigned control, so
    // its pageview and conversion belong to control and legacy sees nothing.
    expect(byKey.legacy.sessions, 'forged variant must receive no session').toBe(0);
    expect(byKey.legacy.conversions, 'forged variant must receive no conversion').toBe(0);
    expect(byKey.control.sessions).toBe(1);
    expect(byKey.control.conversions).toBe(1);
  });

  // ANL-18 / ANL-21 / ANL-22 (grade-code 2026-09-10) — D3 fixed INGEST and left the
  // STORE: every pre-fix row still carried the client's claimed variant and the
  // projection read it unconditionally, so last week's forgery still decided
  // `significant`. A stamp now counts only when it is server-derived; a client-
  // claimed (legacy) stamp and an ingest-refused stamp are COUNTED as unattributed
  // on the results shape (never silently), and a stopped experiment still
  // attributes the visitors it assigned while running.
  it('ANL-18: a client-claimed (pre-D3) stamp is quarantined, a refused stamp is counted, a stopped experiment still attributes', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const running = await findRunningExperiment(tenantId, orgId, pageId);
    expect(running).toBeTruthy();
    const [ck] = await keysOn(tenantId, orgId, pageId, 'control', 1, 'q18');

    // A pre-D3 row: the client's claim verbatim, no `derived` marker — seeded the way
    // the OLD ingest wrote it, because the new ingest can no longer produce one.
    await __putRawEventForTests({ eventId: 'legacy-row-1', tenantId, orgId, type: 'conversion', ts: new Date().toISOString(), sessionKey: 'forged-legacy-session', experiment: { id: e.experimentId, variant: 'legacy' } });
    // A derived stamp for a control-assigned session.
    await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: ck, experiment: { id: e.experimentId, variant: 'legacy' } } });
    // A draft experiment's id on a beacon: KNOWN to this org, never assigned ⇒ dropped WITH id.
    const draft = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: 'd-1', experiment: { id: draft.experimentId, variant: 'control' } } });
    // An unknown id: dropped WITHOUT id — a client-fabricated string never reaches durable state.
    await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: 'u-1', experiment: { id: 'exp-fabricated', variant: 'control' } } });
    const stored = await listEvents(tenantId, orgId, 100);
    const unknownRow = stored.find((x) => x.sessionKey === 'u-1');
    expect(unknownRow?.experiment, 'a fabricated id is not a stamp').toBeUndefined();
    expect(unknownRow?.experimentDropped).toEqual({ reason: 'unknown' });
    expect(stored.find((x) => x.sessionKey === 'd-1')?.experimentDropped).toEqual({ reason: 'not_running', id: draft.experimentId });
    expect(stored.find((x) => x.sessionKey === ck)?.experiment).toEqual({ id: e.experimentId, variant: 'control', derived: true });

    const r = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    expect(r.status).toBe(200);
    const byKey = Object.fromEntries(r.body.variants.map((v) => [v.key, v]));
    expect(byKey.legacy.conversions, 'the pre-D3 forged conversion must NOT count').toBe(0);
    expect(byKey.legacy.sessions).toBe(0);
    expect(byKey.control.sessions).toBe(1);
    expect(r.body.unattributed, 'the projection SAYS what it refused').toEqual({ legacy: 1, dropped: 0 });
    const rd = await owner.get(exps(orgId, pageId, `/${draft.experimentId}/results`));
    expect(rd.status).toBe(200);
    expect(rd.body.unattributed).toEqual({ legacy: 0, dropped: 1 });

    // ANL-22 — Stop, then a conversion from the control-assigned session: attributed.
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/stop`));
    await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: ck, experiment: { id: e.experimentId, variant: 'legacy' } } });
    const r2 = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    const byKey2 = Object.fromEntries(r2.body.variants.map((v) => [v.key, v]));
    expect(byKey2.control.conversions, 'a late conversion from an assigned visitor still counts after Stop').toBe(1);
    expect(byKey2.legacy.conversions).toBe(0);
    expect(r2.body.unattributed).toEqual({ legacy: 1, dropped: 0 });
  });

  it('computes the two-proportion z and a 95% verdict once samples suffice', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));

    const stamp = (variant: string) => ({ id: e.experimentId, variant });
    // control: 40 sessions, 8 conversions (20%); legacy: 40 sessions, 20 (50%)
    const ck = await keysOn(tenantId, orgId, pageId, 'control', 40, 'c');
    const lk = await keysOn(tenantId, orgId, pageId, 'legacy', 40, 'l');
    for (let i = 0; i < 40; i++) {
      await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: ck[i], experiment: stamp('control') } });
      if (i < 8) await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: ck[i], experiment: stamp('control') } });
      await recordEvent({ tenantId, orgId, raw: { type: 'pageview', sessionKey: lk[i], experiment: stamp('legacy') } });
      if (i < 20) await recordEvent({ tenantId, orgId, raw: { type: 'conversion', sessionKey: lk[i], experiment: stamp('legacy') } });
    }

    const r = await owner.get(exps(orgId, pageId, `/${e.experimentId}/results`));
    const [control, legacy] = r.body.variants;
    expect(control).toMatchObject({ sessions: 40, conversions: 8, zScore: null, significant: null, insufficientSample: false });
    expect(legacy).toMatchObject({ sessions: 40, conversions: 20, insufficientSample: false });
    expect(legacy.conversionRate).toBeCloseTo(0.5, 5);
    expect(legacy.zScore).toBeCloseTo(2.813, 2);
    expect(legacy.significant).toBe(true);
  });

  // ANLWF-3 / ADR 0651 D3 — this used to post `{id:'pexp:abc', variant:'B'}` for an
  // experiment that did not exist and assert it was PERSISTED VERBATIM. That was the
  // forgery pinned as the contract. The honest contract: the beacon's `id` is looked
  // up, the variant is RE-DERIVED for this session, the client's claimed variant is
  // ignored, and an unknown id yields no stamp at all (the event still lands).
  it('the public beacon persists the DERIVED stamp — never the claimed variant, never an unknown id', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    const [key] = await keysOn(tenantId, orgId, pageId, 'control', 1, 'bx');
    const anon = client();
    const base = `/host/openwop-app/public-analytics/${encodeURIComponent(orgId)}/collect`;
    // Claims LEGACY for a session the assignment puts on CONTROL.
    expect((await anon.post(base, { type: 'pageview', path: '/x', sessionKey: key, experiment: { id: e.experimentId, variant: 'legacy' } })).status).toBe(201);
    // An id nothing owns → recorded, but with NO stamp.
    expect((await anon.post(base, { type: 'pageview', path: '/x', sessionKey: 'bx-unknown', experiment: { id: 'pexp:does-not-exist', variant: 'legacy' } })).status).toBe(201);
    // ANL-15 — the HTTP events response is projected to the declared client shape
    // (no stamp rides it), so the STORED row is the witness here.
    const events = await listEvents(tenantId, orgId, 100);
    expect(events.find((x) => x.sessionKey === key)?.experiment).toEqual({ id: e.experimentId, variant: 'control', derived: true });
    expect(events.find((x) => x.sessionKey === 'bx-unknown'), 'the event itself must still land').toBeTruthy();
    expect(events.find((x) => x.sessionKey === 'bx-unknown')?.experiment).toBeUndefined();
  });
});

// ─── audit rows ──────────────────────────────────────────────────────────────

describe('audit — cms.experiment.* rows carry payload.tenantId', () => {
  it('create/start/stop/promote all append tenant-stamped audit rows', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId, v1 } = await pageWithHistory(owner, orgId);
    const e = (await owner.post(exps(orgId, pageId), fiftyFifty(v1))).body;
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`));
    await owner.post(exps(orgId, pageId, `/${e.experimentId}/promote`), { variantKey: 'control' });

    // Scoped to THIS experiment's resource: every case appends to the one app's audit log.
    const rows = await storage().listAudit({ actionPrefix: 'cms.experiment.', resource: e.experimentId, limit: 100 });
    const mine = rows.filter((r) => (r.payload as { experimentId?: string })?.experimentId === e.experimentId);
    expect(mine.length).toBeGreaterThanOrEqual(3);
    const actions = mine.map((r) => r.action);
    expect(actions).toContain('cms.experiment.create');
    expect(actions).toContain('cms.experiment.start');
    expect(actions).toContain('cms.experiment.promote');
    for (const row of mine) expect((row.payload as { tenantId?: string }).tenantId).toBe(tenantId);
  });
});

// ─── ADR 1290 (EXP-02) — A/B/n with a one-change version ─────────────────────
// Sabotage (each red): the base taken from an old snapshot instead of the live page;
// a field the section lacks, or a changed kind, accepted; an unchanged version
// accepted; the route open to an Editor; a publish promoting or evicting the
// test version; the experiment gate not treating it as unreviewed.

describe('EXP-02 — a version that changes one section, in a three-way test', () => {
  const oneChange = (orgId: string, pageId: string): string => cms(orgId, `/pages/${encodeURIComponent(pageId)}/one-change-versions`);
  const liveSection = async (owner: Client, orgId: string, pageId: string): Promise<{ sectionId: string; data: Record<string, unknown> }> => {
    const page = await owner.get(cms(orgId, `/pages/${pageId}`));
    expect(page.status).toBe(200);
    return (page.body.sections as unknown as Array<{ sectionId: string; data: Record<string, unknown> }>)[0]!;
  };

  it('serves the live page with only that section changed, as the third arm', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId, slug, v1 } = await pageWithHistory(owner, orgId);
    const sec = await liveSection(owner, orgId, pageId);
    const made = await owner.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { heading: 'A Sharper Heading' } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const oneId = (made.body as unknown as { versionId: string; fields: string[] }).versionId;
    expect((made.body as unknown as { fields: string[] }).fields).toEqual(['heading']);

    const created = await owner.post(exps(orgId, pageId), { name: 'Three ways', variants: [
      { key: 'control', versionId: null, weight: 34 },
      { key: 'legacy', versionId: v1, weight: 33 },
      { key: 'sharper', versionId: oneId, weight: 33 },
    ] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const e = created.body;
    expect((await owner.post(exps(orgId, pageId, `/${e.experimentId}/start`))).status).toBe(200);

    const anon = client();
    const served = await anon.get(pub(orgId, `/pages/${slug}?vk=${encodeURIComponent(visitorFor(e, 'sharper'))}`));
    expect(served.status).toBe(200);
    expect(served.body.title).toBe('V2 Title'); // the live page, not an old snapshot
    expect(served.body.sections[0]?.data.heading).toBe('A Sharper Heading');
    expect((served.body.sections as unknown as Array<{ sectionId: string }>)[0]?.sectionId).toBe(sec.sectionId); // heat and section metrics line up
    expect(served.body.experiment).toEqual({ experimentId: e.experimentId, variant: 'sharper' });

    // A later publish neither takes the test version as its own snapshot nor evicts it.
    expect((await owner.post(cms(orgId, `/pages/${pageId}/unpublish`))).status).toBe(200);
    expect((await owner.post(cms(orgId, `/pages/${pageId}/publish`))).status).toBe(200);
    const versions = (await owner.get(cms(orgId, `/pages/${pageId}/versions?summary=1`))).body.versions as unknown as Array<{ versionId: string; origin?: string; variantOf?: { sectionId: string; fields: string[] } }>;
    const kept = versions.find((v) => v.versionId === oneId);
    expect(kept?.origin).toBe('variant');
    expect(kept?.variantOf).toMatchObject({ sectionId: sec.sectionId, fields: ['heading'] });
  });

  it('refuses what is not one honest change, with a typed field', async () => {
    const { owner, orgId } = await ownerOrg();
    const draft = await owner.post(cms(orgId, '/pages'), { title: 'Draft', sections: [{ type: 'hero', data: { heading: 'Hi' } }] });
    const draftSec = (draft.body.sections as unknown as Array<{ sectionId: string }>)[0]!.sectionId;
    const unpublished = await owner.post(oneChange(orgId, draft.body.pageId), { sectionId: draftSec, fields: { heading: 'Yo' } });
    expect([unpublished.status, (unpublished.body as unknown as { details?: { reason?: string } }).details?.reason]).toEqual([409, 'not_published']);

    const { pageId } = await pageWithHistory(owner, orgId);
    const sec = await liveSection(owner, orgId, pageId);
    const field = async (body: unknown): Promise<[number, unknown]> => {
      const r = await owner.post(oneChange(orgId, pageId), body);
      return [r.status, (r.body as unknown as { details?: { field?: string } }).details?.field];
    };
    expect(await field({ sectionId: 'sec:nope', fields: { heading: 'x' } })).toEqual([400, 'sectionId']);
    expect(await field({ sectionId: sec.sectionId, fields: { subheading_new: 'x' } })).toEqual([400, 'fields.subheading_new']);
    // Refused as a field the section lacks, not merely as a change of kind.
    const unknown = await owner.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { subheading_new: 'x' } });
    expect((unknown.body as unknown as { message?: string }).message).toMatch(/is not a field this section has/);
    expect(await field({ sectionId: sec.sectionId, fields: { heading: 7 } })).toEqual([400, 'fields.heading']);
    expect(await field({ sectionId: sec.sectionId, fields: { heading: sec.data.heading } })).toEqual([400, 'fields']);
  });

  it('keeps at most 20 per page: the oldest unused goes, one a test uses stays', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId } = await pageWithHistory(owner, orgId);
    const sec = await liveSection(owner, orgId, pageId);
    const ids: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await owner.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { heading: `Try ${i}` } });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      ids.push((r.body as unknown as { versionId: string }).versionId);
    }
    // The oldest is in a draft test, so it is kept; the next oldest goes.
    expect((await owner.post(exps(orgId, pageId), { name: 'Uses the first', variants: [
      { key: 'control', versionId: null, weight: 50 }, { key: 'b', versionId: ids[0], weight: 50 },
    ] })).status).toBe(201);
    expect((await owner.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { heading: 'Try 20' } })).status).toBe(201);
    const left = ((await owner.get(cms(orgId, `/pages/${pageId}/versions?summary=1`))).body.versions as unknown as Array<{ versionId: string; origin?: string }>);
    const tests = left.filter((v) => v.origin === 'variant').map((v) => v.versionId);
    expect(tests).toHaveLength(20);
    expect(tests).toContain(ids[0]);
    expect(tests).not.toContain(ids[1]);
    // The page's own history is untouched by any of this.
    expect(left.filter((v) => v.origin !== 'variant')).toHaveLength(2);
  });

  it('a run of publishes past the 50-version history cap never deletes a test version', async () => {
    const tenantId = `t-cap-${n++}`; const orgId = 'o-cap';
    const page = await createPage({ tenantId, orgId, title: 'Cap', createdBy: 'u', sections: [{ type: 'hero', data: { heading: 'H0' } }] });
    await transitionPage(tenantId, orgId, page.pageId, 'publish', 'u');
    const live = await import('../src/features/cms/cmsService.js').then((m) => m.getPage(tenantId, orgId, page.pageId));
    const made = await createOneChangeVersion({ tenantId, orgId, pageId: page.pageId, sectionId: live!.sections[0]!.sectionId, fields: { heading: 'Test' }, actor: 'u' });
    for (let i = 1; i <= 52; i++) {
      await transitionPage(tenantId, orgId, page.pageId, 'unpublish', 'u');
      await updatePage(tenantId, orgId, page.pageId, { sections: [{ type: 'hero', data: { heading: `H${i}` } }] }, 'u');
      await transitionPage(tenantId, orgId, page.pageId, 'publish', 'u');
    }
    const all = await listVersionSummaries(tenantId, orgId, page.pageId);
    expect(all.filter((v) => v.origin !== 'variant')).toHaveLength(50);
    expect(all.find((v) => v.versionId === made.versionId)?.origin).toBe('variant');
  }, 60_000);

  it('needs publish rights: an Editor is refused', async () => {
    const { owner, orgId, tenantId } = await ownerOrg();
    const { pageId } = await pageWithHistory(owner, orgId);
    const sec = await liveSection(owner, orgId, pageId);
    const editor = client();
    const who = await editor.post('/host/openwop-app/test/login', { email: `px-ed-${Date.now()}-${n++}@acme.test`, tenantId });
    expect(who.status).toBe(201);
    const add = await owner.post(`/host/openwop-app/test/orgs/${encodeURIComponent(orgId)}/members`, { displayName: 'E', subject: who.body.user!.userId, roles: ['editor'] });
    expect(add.status, JSON.stringify(add.body)).toBe(201);
    expect((await editor.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { heading: 'Mine' } })).status).toBe(403);
    expect((await owner.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { heading: 'Mine' } })).status).toBe(201);
  });

  it('approval gate on: the one-change version is unreviewed and cannot be an arm', async () => {
    const { owner, orgId } = await ownerOrg();
    const { pageId } = await pageWithHistory(owner, orgId);
    const sec = await liveSection(owner, orgId, pageId);
    const made = await owner.post(oneChange(orgId, pageId), { sectionId: sec.sectionId, fields: { heading: 'Gated' } });
    expect(made.status).toBe(201);
    await setToggle('cms-approval-gate', 'on');
    try {
      const r = await owner.post(exps(orgId, pageId), { name: 'Gated', variants: [
        { key: 'control', versionId: null, weight: 50 },
        { key: 'b', versionId: (made.body as unknown as { versionId: string }).versionId, weight: 50 },
      ] });
      expect([r.status, (r.body as unknown as { details?: { reason?: string } }).details?.reason]).toEqual([409, 'unreviewed_variant']);
    } finally { await setToggle('cms-approval-gate', 'off'); }
  });
});

