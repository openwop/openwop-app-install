/**
 * Funnels Phase 4 (ADR 0294 / Funnel A) — step experiments on the SHARED
 * assignment + z-test primitives:
 *  - manage: variant validation (2–4, unique keys, integer weights summing 100,
 *    pages must resolve), replace-on-set (fresh id + salt), stop;
 *  - serving: a consented (vk) visitor gets a sticky variant + stamp; the
 *    assigned variant's PAGE is served; anonymous visitors get the holdout
 *    with NO stamp; an unpublished variant page degrades to holdout unstamped;
 *  - results: distinct-visitor sessions/conversions per variant from the
 *    stamped events, honest insufficientSample below the shared floor;
 *  - edits preserve a step's experiment (carry-over by stepId).
 *
 * TST-DEB-6 — red when: a variant validator (count, unique keys, sum 100,
 * resolving page) is dropped, a re-set reuses the prior experimentId, the
 * assigned variant's page is not served, a completion stops counting, or an
 * anonymous visitor gets assigned. "Anonymous → holdout, unstamped" is a TRIPLE
 * guard: the route's `consentedVisitor` returns '' without a `vk` (OUTER, probed),
 * then `publicFunnelStep` skips resolution for '' and `assignStepVariant` returns
 * null for '' — so a single service-side sabotage stays green by design.
 * The results fixture is made ASYMMETRIC (arm counts differ) so a control↔b
 * swap in the rollup cannot pass.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { stepFromEngine, stepToEngine } from '../src/features/funnels/stepExperimentsEngine.js';
import type { StepExperiment } from '../src/features/funnels/funnelsService.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';

let BASE: string; let server: http.Server; let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'funnels', 'cdp']) {
    const d = getToggleDefault(id);
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
  }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T }
interface Exp { experimentId: string; status: string }
interface FunnelBody { funnel: { funnelId: string; steps: Array<{ experiment?: Exp }> } }
interface PublicStep { step: { pageSlug: string; experiment?: { experimentId: string; variant: string } } }
interface Results {
  variants: Array<{ key: string; sessions: number; conversions: number; insufficientSample: boolean; significant: boolean | null }>;
  minSessionsPerVariant: number;
  health: { stopEarly: string; srm: { alpha: number; mismatch: boolean } };
}
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = res.status === 204 ? '' : await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
  };
  return {
    get: <T>(p: string) => call<T>('GET', p),
    post: <T>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T>(p: string, b?: unknown) => call<T>('PATCH', p, b),
    del: <T>(p: string) => call<T>('DELETE', p),
    put: <T>(p: string, b?: unknown) => call<T>('PUT', p, b),
  };
}
function refused(r: Res<unknown>, status: number, error: string, message: string): void {
  expect(r.status).toBe(status);
  expect(r.body).toMatchObject({ error, message });
}

async function marketer(): Promise<{ user: ReturnType<typeof client>; orgId: string }> {
  const user = client();
  await user.post('/host/openwop-app/test/login', { email: `fp4-${Date.now()}-${n++}@acme.test` });
  const org = await user.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Funnel Co' });
  return { user, orgId: org.body.orgId };
}

const authed = (orgId: string, suffix = ''): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/funnels${suffix}`;
const pub = (orgId: string, suffix = ''): string => `/host/openwop-app/public/${encodeURIComponent(orgId)}/funnels${suffix}`;

async function publishedPage(user: ReturnType<typeof client>, orgId: string, title: string): Promise<{ pageId: string; slug: string }> {
  const created = await user.post<{ pageId: string; slug: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title });
  await user.post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${created.body.pageId}/publish`);
  return { pageId: created.body.pageId, slug: created.body.slug };
}

async function experimentFunnel() {
  const { user, orgId } = await marketer();
  const holdout = await publishedPage(user, orgId, 'P4 Holdout');
  const challenger = await publishedPage(user, orgId, 'P4 Challenger');
  const created = await user.post<FunnelBody>(authed(orgId), {
    name: 'Split Path', slug: 'split-path',
    steps: [{ stepId: 'sp-landing', kind: 'landing', pageId: holdout.pageId }],
  });
  const funnelId = created.body.funnel.funnelId;
  await user.post(authed(orgId, `/${funnelId}/publish`));
  return { user, orgId, funnelId, holdout, challenger };
}

describe('funnels Phase 4 — step experiments', () => {
  it('validates variants and replaces on set (fresh experimentId + salt)', async () => {
    const { user, orgId, funnelId, challenger } = await experimentFunnel();
    const exp = (v: unknown) => user.post<FunnelBody>(authed(orgId, `/${funnelId}/steps/sp-landing/experiment`), { variants: v });

    refused(await exp([{ key: 'a', pageId: null, weight: 100 }]), 400, 'validation_error', 'An experiment needs 2–4 variants.');
    refused(await exp([{ key: 'a', pageId: null, weight: 50 }, { key: 'a', pageId: challenger.pageId, weight: 50 }]), 400, 'validation_error', 'Variant keys must be unique.');
    refused(await exp([{ key: 'a', pageId: null, weight: 50 }, { key: 'b', pageId: challenger.pageId, weight: 40 }]), 400, 'validation_error', 'Variant weights must sum to exactly 100.');
    refused(await exp([{ key: 'a', pageId: null, weight: 50 }, { key: 'b', pageId: 'nope', weight: 50 }]), 400, 'validation_error', 'Variant page not found in this workspace: nope');
    refused(await user.post(authed(orgId, `/${funnelId}/steps/missing/experiment`), { variants: [{ key: 'a', pageId: null, weight: 50 }, { key: 'b', pageId: challenger.pageId, weight: 50 }] }), 404, 'not_found', 'Step not found.');

    const first = await exp([{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: challenger.pageId, weight: 50 }]);
    expect(first.status).toBe(201);
    const id1 = first.body.funnel.steps[0]!.experiment!.experimentId;
    expect(typeof id1).toBe('string');
    const second = await exp([{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: challenger.pageId, weight: 50 }]);
    expect(second.status).toBe(201);
    expect(second.body.funnel.steps[0]!.experiment!.experimentId).not.toBe(id1); // replace = fresh id/salt
  });

  it('serves sticky variants to consented visitors, holdout unstamped to anonymous; edits carry the experiment', async () => {
    const { user, orgId, funnelId, holdout, challenger } = await experimentFunnel();
    await user.post(authed(orgId, `/${funnelId}/steps/sp-landing/experiment`), {
      variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: challenger.pageId, weight: 50 }],
    });
    const v = client();

    // anonymous: holdout page, no stamp
    const anonRead = await v.get<PublicStep>(pub(orgId, '/split-path'));
    expect(anonRead.body.step.pageSlug).toBe(holdout.slug);
    expect(anonRead.body.step.experiment).toBeUndefined();

    // find a vk assigned to the challenger (bounded scan — assignment is deterministic)
    let bVk = '';
    for (let i = 0; i < 40 && !bVk; i++) {
      const probe = await v.get<PublicStep>(pub(orgId, `/split-path?vk=probe-${i}`));
      if (probe.body.step.experiment?.variant === 'b') bVk = `probe-${i}`;
    }
    expect(bVk).not.toBe('');

    // the challenger visitor is served the VARIANT page, stamped, stickily
    const read1 = await v.get<PublicStep>(pub(orgId, `/split-path?vk=${bVk}`));
    expect(read1.body.step.pageSlug).toBe(challenger.slug);
    const read2 = await v.get<PublicStep>(pub(orgId, `/split-path?vk=${bVk}`));
    expect(read2.body.step.experiment?.variant).toBe('b');
    expect(read2.body.step.pageSlug).toBe(challenger.slug);

    // RTE-07 — the client's serve-defaults switch: the next read is the step's own
    // page with no stamp; off again and the same visitor is back on the variant.
    // Sabotage (run, red): publicFunnelStep not reading the switch.
    const d = getToggleDefault('experiments');
    if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    const sw = `/host/openwop-app/experiments/orgs/${encodeURIComponent(orgId)}/serve-defaults`;
    expect((await user.put<{ changed: boolean }>(sw, { on: true })).body.changed).toBe(true);
    const plain = await v.get<PublicStep>(pub(orgId, `/split-path?vk=${bVk}`));
    expect(plain.body.step.pageSlug).toBe(holdout.slug);
    expect(plain.body.step.experiment).toBeUndefined();
    expect((await user.put<{ changed: boolean }>(sw, { on: false })).body.changed).toBe(true);
    const back = await v.get<PublicStep>(pub(orgId, `/split-path?vk=${bVk}`));
    expect(back.body.step.pageSlug).toBe(challenger.slug);
    expect(back.body.step.experiment?.variant).toBe('b');

    // an edit to the funnel's steps preserves the running experiment
    await user.post(authed(orgId, `/${funnelId}/unpublish`));
    const running = (await user.get<FunnelBody>(authed(orgId, `/${funnelId}`))).body.funnel.steps[0]!.experiment!.experimentId;
    const upd = await user.patch<FunnelBody>(authed(orgId, `/${funnelId}`), {
      steps: [{ stepId: 'sp-landing', kind: 'landing', pageId: holdout.pageId, name: 'renamed' }],
    });
    expect(upd.body.funnel.steps[0]!.experiment?.experimentId).toBe(running);

    // stop → serving reverts to holdout, unstamped
    await user.post(authed(orgId, `/${funnelId}/publish`));
    await user.del(authed(orgId, `/${funnelId}/steps/sp-landing/experiment`));
    const after = await v.get<PublicStep>(pub(orgId, `/split-path?vk=${bVk}`));
    expect(after.body.step.pageSlug).toBe(holdout.slug);
    expect(after.body.step.experiment).toBeUndefined();
  });

  it('results: distinct-visitor sessions/conversions per variant with the honest sample floor', async () => {
    const { user, orgId, funnelId, challenger } = await experimentFunnel();
    await user.post(authed(orgId, `/${funnelId}/steps/sp-landing/experiment`), {
      variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: challenger.pageId, weight: 50 }],
    });
    const v = client();

    // ≥ 6 visitors view (each twice — same session), grown until the two arms
    // hold DIFFERENT counts (deterministic assignment ⇒ a fixed visitor set), so a
    // control↔b swap in the rollup would change the per-arm numbers.
    const stamps = new Map<string, string>();
    const count = (key: string): number => [...stamps.values()].filter((s) => s === key).length;
    for (let i = 0; i < 30 && (stamps.size < 6 || count('control') === count('b')); i++) {
      const vk = `res-${i}`;
      const read = await v.get<PublicStep>(pub(orgId, `/split-path?vk=${vk}`));
      const variant = read.body.step.experiment?.variant;
      expect(variant, `${vk} was not stamped`).toBeDefined();
      stamps.set(vk, variant!);
      await v.get(pub(orgId, `/split-path?vk=${vk}`)); // repeat view — same session
    }
    expect(count('control')).not.toBe(count('b'));
    await v.get(pub(orgId, `/split-path/next?from=sp-landing&vk=res-0`));
    await v.get(pub(orgId, `/split-path/next?from=sp-landing&vk=res-1`));
    const converted = ['res-0', 'res-1'];

    const results = await user.get<Results>(authed(orgId, `/${funnelId}/steps/sp-landing/experiment/results`));
    expect(results.status).toBe(200);
    const byKey = new Map(results.body.variants.map((r) => [r.key, r]));
    for (const arm of ['control', 'b']) {
      expect(byKey.get(arm)!.sessions, `${arm} sessions`).toBe(count(arm)); // distinct visitors, repeats deduped
      expect(byKey.get(arm)!.conversions, `${arm} conversions`).toBe(converted.filter((vk) => stamps.get(vk) === arm).length);
    }
    // 6 visitors << the shared 30/variant floor — verdicts stay honest
    expect(byKey.get('b')!.insufficientSample).toBe(true);
    expect(byKey.get('b')!.significant).toBeNull();
    expect(results.body.minSessionsPerVariant).toBe(30);
    // ADR 0949 P0 — the split check rides the funnel result too (over the same event window).
    expect(results.body.health.stopEarly).toBe('fixed_horizon_do_not_stop_early');
    expect(results.body.health.srm).toMatchObject({ alpha: 0.001, mismatch: false });
  });
});

/**
 * Campaign Studio EXP-04 — one visitor, one group, across the steps of a funnel.
 *
 * A step split may be started with `sameVisitorsAs: <stepId>`: it then hashes each
 * visitor on that step's scope and salt, so a visitor in `b` there is in `b` here.
 * Driven through the real app (routes, engine rows, public serving).
 *
 * Red when: the second split mints its own salt or hashes on its own step; the
 * shared groups are lost when the step stores only a pointer, or when the first
 * split is stopped or replaced; a third step sharing with the second does not
 * follow through to the first; groups are shared with a split whose keys, order
 * or weights differ, that is stopped, absent, in another funnel's step id, or the
 * step itself; a plain split starts sharing unasked.
 */
describe('EXP-04 — a step split can share another step\'s visitor groups', () => {
  let BASE: string; let server: http.Server; let n = 0;

  beforeAll(async () => {
    process.env.OPENWOP_STORAGE_DSN = 'memory://';
    process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
    process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
    delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
    const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
    await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
    for (const id of ['users', 'funnels', 'cdp']) {
      const d = getToggleDefault(id);
      if (d) await saveConfig({ ...d, status: 'on' }, 'test');
    }
  });
  afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

  interface Res<T> { status: number; body: T }
  interface Exp { experimentId: string; status: string; sameVisitorsAsStepId?: string }
  interface FunnelBody { funnel: { funnelId: string; steps: Array<{ stepId: string; experiment?: Exp }> } }
  interface PublicStep { step: { pageSlug: string; experiment?: { experimentId: string; variant: string } } }
  interface Refusal { error: string; message: string; details?: { reason?: string; field?: string } }
  type Client = ReturnType<typeof client>;
  function client() {
    let cookie = '';
    const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
      const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
      const text = res.status === 204 ? '' : await res.text();
      return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
    };
    return {
      get: <T>(p: string) => call<T>('GET', p),
      post: <T>(p: string, b?: unknown) => call<T>('POST', p, b),
      del: <T>(p: string) => call<T>('DELETE', p),
    };
  }
  const authed = (orgId: string, suffix = ''): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/funnels${suffix}`;
  const pub = (orgId: string, suffix = ''): string => `/host/openwop-app/public/${encodeURIComponent(orgId)}/funnels${suffix}`;

  async function page(user: Client, orgId: string, title: string): Promise<string> {
    const created = await user.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title });
    await user.post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${created.body.pageId}/publish`);
    return created.body.pageId;
  }

  const STEPS = ['one', 'two', 'three'] as const;
  async function funnel() {
    const user = client();
    await user.post('/host/openwop-app/test/login', { email: `exp04-${Date.now()}-${n++}@acme.test` });
    const orgId = (await user.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Split Co' })).body.orgId;
    const challenger = await page(user, orgId, 'Challenger');
    const steps = [];
    for (const stepId of STEPS) steps.push({ stepId, kind: 'landing', pageId: await page(user, orgId, `Step ${stepId}`) });
    const slug = `groups-${n++}`;
    const funnelId = (await user.post<FunnelBody>(authed(orgId), { name: 'Groups', slug, steps })).body.funnel.funnelId;
    await user.post(authed(orgId, `/${funnelId}/publish`));
    const AB = [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: challenger, weight: 50 }];
    const start = (stepId: string, body: Record<string, unknown>) => user.post<FunnelBody & Refusal>(authed(orgId, `/${funnelId}/steps/${stepId}/experiment`), body);
    const visitor = client();
    /** The arm each of `count` visitors gets at step `ix`. */
    const arms = async (ix: number, count = 60): Promise<string[]> => {
      const out: string[] = [];
      for (let i = 0; i < count; i++) {
        const r = await visitor.get<PublicStep>(pub(orgId, `/${slug}/steps/${ix}?vk=visitor-${i}`));
        out.push(r.body.step.experiment?.variant ?? 'none');
      }
      return out;
    };
    const stepExp = async (ix: number): Promise<Exp | undefined> => (await user.get<FunnelBody>(authed(orgId, `/${funnelId}`))).body.funnel.steps[ix]!.experiment;
    return { user, orgId, funnelId, challenger, AB, start, arms, stepExp };
  }

  describe('a step split that shares another step\'s visitor groups', () => {
    it('puts every visitor in the same arm at both steps, and says which step it shares with', async () => {
      const f = await funnel();
      expect((await f.start('one', { variants: f.AB })).status).toBe(201);
      const second = await f.start('two', { variants: f.AB, sameVisitorsAs: 'one' });
      expect(second.status).toBe(201);
      expect(second.body.funnel.steps[1]!.experiment!.sameVisitorsAsStepId).toBe('one');
      expect(second.body.funnel.steps[0]!.experiment!.sameVisitorsAsStepId).toBeUndefined();
      // Read back (the step may hold only a pointer; the engine row carries it).
      expect((await f.stepExp(1))!.sameVisitorsAsStepId).toBe('one');
      // Two experiments, one grouping.
      expect((await f.stepExp(1))!.experimentId).not.toBe((await f.stepExp(0))!.experimentId);

      const first = await f.arms(0);
      expect(new Set(first)).toEqual(new Set(['control', 'b']));
      expect(await f.arms(1)).toEqual(first);
    });

    it('a split started without it groups visitors on its own', async () => {
      const f = await funnel();
      await f.start('one', { variants: f.AB });
      const plain = await f.start('two', { variants: f.AB });
      expect(plain.body.funnel.steps[1]!.experiment!.sameVisitorsAsStepId).toBeUndefined();
      // 60 visitors agreeing by chance on two independent 50/50 splits: 1 in 2^60.
      expect(await f.arms(1)).not.toEqual(await f.arms(0));
    });

    it('keeps its groups when the first split is stopped, then replaced', async () => {
      const f = await funnel();
      await f.start('one', { variants: f.AB });
      await f.start('two', { variants: f.AB, sameVisitorsAs: 'one' });
      const before = await f.arms(1);
      await f.user.del(authed(f.orgId, `/${f.funnelId}/steps/one/experiment`));
      expect(await f.arms(1)).toEqual(before);
      expect(new Set(await f.arms(0, 10))).toEqual(new Set(['none']));
      // A new split on the first step is a new grouping: the second keeps the old one.
      await f.start('one', { variants: f.AB });
      expect(await f.arms(1)).toEqual(before);
      expect(await f.arms(0)).not.toEqual(before);
      expect((await f.stepExp(1))!.sameVisitorsAsStepId).toBe('one');
    });

    it('a third step sharing with the second follows through to the first', async () => {
      const f = await funnel();
      await f.start('one', { variants: f.AB });
      await f.start('two', { variants: f.AB, sameVisitorsAs: 'one' });
      const third = await f.start('three', { variants: f.AB, sameVisitorsAs: 'two' });
      expect(third.body.funnel.steps[2]!.experiment!.sameVisitorsAsStepId).toBe('one');
      const first = await f.arms(0);
      expect(await f.arms(2)).toEqual(first);
      // Replacing the second with its own grouping leaves the third with the first.
      await f.start('two', { variants: f.AB });
      expect(await f.arms(2)).toEqual(first);
    });

    it('refuses to share with a split whose arms do not line up, or that is not there to share', async () => {
      const f = await funnel();
      const refused = async (stepId: string, body: Record<string, unknown>, reason: string, message: string): Promise<void> => {
        const r = await f.start(stepId, body);
        expect([r.status, r.body.error, r.body.details?.reason, r.body.details?.field, r.body.message]).toEqual([400, 'validation_error', reason, 'sameVisitorsAs', message]);
      };
      const NOT_RUNNING = 'That step has no running split to share visitor groups with.';
      await refused('two', { variants: f.AB, sameVisitorsAs: 'one' }, 'same_visitors_not_running', NOT_RUNNING);
      await f.start('one', { variants: f.AB });
      await refused('one', { variants: f.AB, sameVisitorsAs: 'one' }, 'same_visitors_self', 'A step cannot share visitor groups with itself.');
      await refused('two', { variants: f.AB, sameVisitorsAs: 'nope' }, 'same_visitors_step_missing', 'The step to share visitor groups with is not in this funnel.');
      await refused('two', { variants: f.AB, sameVisitorsAs: 7 }, 'same_visitors_invalid', 'Name the step to share visitor groups with by its id.');
      const DIFFER = 'Both splits need the same variant keys, in the same order, at the same weights.';
      await refused('two', { variants: [{ ...f.AB[0]!, weight: 60 }, { ...f.AB[1]!, weight: 40 }], sameVisitorsAs: 'one' }, 'same_visitors_arms_differ', DIFFER);
      await refused('two', { variants: [f.AB[1]!, f.AB[0]!], sameVisitorsAs: 'one' }, 'same_visitors_arms_differ', DIFFER);
      await refused('two', { variants: [f.AB[0]!, { ...f.AB[1]!, key: 'c' }], sameVisitorsAs: 'one' }, 'same_visitors_arms_differ', DIFFER);
      await refused('two', { variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: f.challenger, weight: 25 }, { key: 'c', pageId: f.challenger, weight: 25 }], sameVisitorsAs: 'one' }, 'same_visitors_arms_differ', DIFFER);
      // Fewer arms than the split it would share with: refused, never a crash.
      const THREE = [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: f.challenger, weight: 25 }, { key: 'c', pageId: f.challenger, weight: 25 }];
      expect((await f.start('three', { variants: THREE })).status).toBe(201);
      await refused('two', { variants: f.AB, sameVisitorsAs: 'three' }, 'same_visitors_arms_differ', DIFFER);
      await f.user.del(authed(f.orgId, `/${f.funnelId}/steps/three/experiment`));
      // A refusal started nothing on the step.
      expect(await f.stepExp(1)).toBeUndefined();
      // Another variant PAGE is fine: the arms line up by key and weight, not by content.
      const otherPage = await page(f.user, f.orgId, 'Another challenger');
      expect((await f.start('two', { variants: [f.AB[0]!, { ...f.AB[1]!, pageId: otherPage }], sameVisitorsAs: 'one' })).status).toBe(201);
      // Blank means "not asked".
      for (const blank of ['', null]) {
        const r = await f.start('three', { variants: f.AB, sameVisitorsAs: blank });
        expect(r.status).toBe(201);
        expect(r.body.funnel.steps[2]!.experiment!.sameVisitorsAsStepId).toBeUndefined();
      }
      await f.user.del(authed(f.orgId, `/${f.funnelId}/steps/one/experiment`));
      await refused('three', { variants: f.AB, sameVisitorsAs: 'one' }, 'same_visitors_not_running', NOT_RUNNING);
    });
  });

  describe('the engine row of a sharing split', () => {
    const exp = (extra: Partial<StepExperiment> = {}): StepExperiment => ({
      experimentId: 'e1', status: 'running', salt: 'salt1234', assignmentHash: 'sha256-v1',
      variants: [{ key: 'control', pageId: null, weight: 50 }, { key: 'b', pageId: 'p2', weight: 50 }], createdAt: '2026-12-19T00:00:00.000Z', ...extra,
    });
    it('hashes on the shared step and reads back which one, colons in ids included', () => {
      expect(stepToEngine('t', 'o', 'fun', 'two', exp()).assignmentScope).toBe('funnel:fun:step:two');
      expect(stepFromEngine(stepToEngine('t', 'o', 'fun', 'two', exp()))!.sameVisitorsAsStepId).toBeUndefined();
      const row = stepToEngine('t', 'o', 'fun', 'two', exp({ sameVisitorsAsStepId: 'one' }));
      expect(row.assignmentScope).toBe('funnel:fun:step:one');
      expect(row.surface.ref).toBe('fun:two');
      expect(stepFromEngine(row)!.sameVisitorsAsStepId).toBe('one');
      const colons = stepToEngine('t', 'o', 'fun:x', 's:2', exp({ sameVisitorsAsStepId: 's:1' }));
      expect(stepFromEngine(colons)!.sameVisitorsAsStepId).toBe('s:1');
      expect(stepFromEngine(stepToEngine('t', 'o', 'fun:x', 's:2', exp()))!.sameVisitorsAsStepId).toBeUndefined();
      // A managed (non-legacy) experiment has its own scope and never reads as sharing.
      expect(stepFromEngine({ ...row, legacy: false } as unknown as typeof row)!.sameVisitorsAsStepId).toBeUndefined();
    });
  });
});
