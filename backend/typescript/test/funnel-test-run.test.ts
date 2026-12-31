/**
 * Campaign Studio FUN-12 — a test run shows the path one described visitor takes.
 *  - the pure walk (`funnelTestRun.ts`): order, rules by outcome and by link tag,
 *    which rule sent the visitor on, completion, and a loop named where it closes;
 *  - it is the router's own answer: replaying each hop through `resolveNextStepIx`
 *    with the same visitor gives the same next step, over generated funnels;
 *  - over HTTP: a DRAFT funnel can be test-run; outcomes and tags change the path;
 *    a step named in both lists, or one the funnel does not have, is a 400; nothing
 *    is written (the funnel reads back unchanged and still draft);
 *  - another tenant's signed-in user gets the same 404 as for a funnel that does not
 *    exist, and no step of it.
 *
 * Sabotage witness: in `funnelTestRun`, passing no `outcome` to the router reds the
 * outcome, loop and router-agreement cases. The cross-tenant refusal is also probed in
 * `adr1185-iso10-cross-tenant-routes` (family `funnels`), which covers this route.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveNextStepIx, type StepRule } from '../src/features/funnels/funnelRouting.js';
import { funnelTestRun, type TestRunResult } from '../src/features/funnels/funnelTestRun.js';

type S = { stepId: string; kind: string; pageId: string; name?: string; routing?: StepRule[] };
const step = (stepId: string, routing?: StepRule[], name?: string): S => ({ stepId, kind: 'sales', pageId: `page-${stepId}`, ...(name ? { name } : {}), ...(routing ? { routing } : {}) });
const walk = (r: TestRunResult): string => `${r.path.map((p) => `${p.stepId}(${p.arrivedBy}${p.rule ? `#${p.rule}` : ''}${p.outcome ? `,${p.outcome}` : ''})`).join(' > ')} => ${r.end}${r.loopStepId ? `@${r.loopStepId}` : ''}`;

describe('the funnel test run', () => {
  const OFFER: S[] = [
    step('land', [{ when: { utm: { key: 'utm_source', value: 'partner' } }, goto: 'vip' }], 'Welcome'),
    step('offer', [{ when: { outcome: 'accepted' }, goto: 'thanks' }, { when: { outcome: 'declined' }, goto: 'down' }]),
    step('vip'),
    step('down'),
    step('thanks'),
  ];

  it('an empty funnel has nowhere to go', () => {
    expect(funnelTestRun([])).toEqual({ path: [], end: 'empty' });
  });

  it('with nothing said about the visitor, the steps run in order to the end', () => {
    expect(walk(funnelTestRun(OFFER))).toBe('land(start) > offer(order) > vip(order) > down(order) > thanks(order) => complete');
    expect(funnelTestRun(OFFER).path[0]).toEqual({ stepId: 'land', position: 1, kind: 'sales', name: 'Welcome', pageId: 'page-land', arrivedBy: 'start' });
  });

  it('the outcome given to a step picks its rule, and the path says which rule', () => {
    expect(walk(funnelTestRun(OFFER, { outcomes: { offer: 'accepted' } }))).toBe('land(start) > offer(order,accepted) > thanks(rule#1) => complete');
    expect(walk(funnelTestRun(OFFER, { outcomes: { offer: 'declined' } }))).toBe('land(start) > offer(order,declined) > down(rule#2) > thanks(order) => complete');
  });

  it('a link tag picks its rule, for the whole visit', () => {
    expect(walk(funnelTestRun(OFFER, { utm: { source: 'partner' } }))).toBe('land(start) > vip(rule#1) > down(order) > thanks(order) => complete');
    expect(walk(funnelTestRun(OFFER, { utm: { source: 'someone-else' } }))).toBe('land(start) > offer(order) > vip(order) > down(order) > thanks(order) => complete');
  });

  it('says where a rule by answer or device, which this run cannot try, might have led elsewhere', () => {
    const answer: StepRule = { when: { answers: [{ type: 'truthy', left: 'fields.vip' }] }, goto: 'c' };
    const flagged = (rules: StepRule[], source?: string): boolean[] => funnelTestRun([step('a', rules), step('b'), step('c')], source ? { utm: { source } } : {}).path.map((p) => p.untestedRules === true);
    expect(flagged([answer])).toEqual([true, false, false]);
    expect(flagged([{ when: { device: ['mobile'] }, goto: 'c' }])).toEqual([true, false, false]);
    // A tag rule BEFORE it matched, so no visitor with that tag ever meets it.
    expect(flagged([{ when: { utm: { key: 'source', value: 'news' } }, goto: 'b' }, answer], 'news')).toEqual([false, false, false]);
  });

  it('a visitor who would go round for ever is stopped where the loop closes', () => {
    const loop = [step('a'), step('b', [{ when: { outcome: 'declined' }, goto: 'a' }]), step('c')];
    expect(walk(funnelTestRun(loop, { outcomes: { b: 'declined' } }))).toBe('a(start) > b(order,declined) => loop@a');
    expect(walk(funnelTestRun(loop))).toBe('a(start) > b(order) > c(order) => complete');
    expect(walk(funnelTestRun([step('a', [{ goto: 'a' }])]))).toBe('a(start) => loop@a');
  });

  it('every hop is the router\'s own answer for the same visitor', () => {
    const ids = ['a', 'b', 'c', 'd'];
    const pool: StepRule[] = ids.flatMap((goto) => [{ goto }, { when: { outcome: 'accepted' as const }, goto }, { when: { outcome: 'declined' as const }, goto }, { when: { utm: { key: 'source', value: 'news' } }, goto }]);
    let seed = 20261218;
    const rand = (m: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % m; };
    let loops = 0; let completes = 0;
    for (let round = 0; round < 3000; round += 1) {
      const steps = ids.slice(0, 2 + rand(3)).map((id) => step(id, Array.from({ length: rand(3) }, () => pool[rand(pool.length)]!)));
      const outcomes = Object.fromEntries(steps.filter(() => rand(2) === 0).map((s) => [s.stepId, rand(2) === 0 ? 'accepted' as const : 'declined' as const]));
      const utm: Record<string, string> = rand(2) === 0 ? { source: 'news' } : {};
      const run = funnelTestRun(steps, { outcomes, utm });
      const shape = JSON.stringify({ steps, outcomes, utm });
      expect(run.path[0]!.stepId, shape).toBe(steps[0]!.stepId);
      expect(new Set(run.path.map((p) => p.stepId)).size, shape).toBe(run.path.length);
      run.path.forEach((stop, i) => {
        const real = resolveNextStepIx(steps, stop.stepId, { ...(outcomes[stop.stepId] ? { outcome: outcomes[stop.stepId] } : {}), utm });
        const after = run.path[i + 1];
        if (after) expect(real, shape).toEqual({ ix: after.position - 1 });
        else if (run.end === 'complete') expect(real, shape).toEqual({ complete: true });
        else expect(real, shape).toEqual({ ix: steps.findIndex((s) => s.stepId === run.loopStepId) });
      });
      if (run.end === 'loop') loops += 1; else completes += 1;
    }
    expect(loops, 'the sweep met loops').toBeGreaterThan(100);
    expect(completes, 'and completions').toBeGreaterThan(100);
  });
});

let BASE: string; let server: http.Server; let n = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'funnels']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T; text: string }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    const text = await res.text();
    // The wire is untyped: each caller names the body shape it then asserts exactly.
    let out: unknown; try { out = JSON.parse(text); } catch { out = undefined; }
    return { status: res.status, body: out as T, text };
  };
  return { get: <T = unknown>(p: string) => call<T>('GET', p), post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b) };
}
const funnelsAt = (orgId: string, suffix = ''): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/funnels${suffix}`;
interface RunBody extends TestRunResult { funnelId: string; updatedAt: string; visitor: { utm: Record<string, string>; outcomes: Record<string, string> } }
interface FunnelBody { funnel: { funnelId: string; status: string; updatedAt: string; steps: unknown[] } }

describe('a funnel test run over HTTP', () => {
  async function draftFunnel() {
    const user = client();
    expect((await user.post('/host/openwop-app/test/login', { email: `ftr-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const org = await user.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Test Run Co' });
    expect(org.status).toBe(201);
    const orgId = org.body.orgId;
    const page = await user.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title: 'SECRET-PAGE-TITLE' });
    expect(page.status).toBe(201); // left unpublished on purpose: a test run serves no page
    const created = await user.post<FunnelBody>(funnelsAt(orgId), {
      name: 'SECRET-FUNNEL-NAME', slug: `run-${n++}`,
      steps: [
        { stepId: 'st-land', kind: 'landing', pageId: page.body.pageId, name: 'SECRET-STEP-NAME', routing: [{ when: { utm: { key: 'utm_source', value: 'partner' } }, goto: 'st-thanks' }] },
        { stepId: 'st-offer', kind: 'sales', pageId: page.body.pageId, routing: [{ when: { outcome: 'declined' }, goto: 'st-land' }] },
        { stepId: 'st-thanks', kind: 'thankyou', pageId: page.body.pageId },
      ],
    });
    expect(created.status).toBe(201);
    return { user, orgId, funnelId: created.body.funnel.funnelId, pageId: page.body.pageId };
  }

  it('runs a draft, follows the visitor described, and writes nothing', async () => {
    const { user, orgId, funnelId, pageId } = await draftFunnel();
    const before = await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`));

    const plain = await user.get<RunBody>(funnelsAt(orgId, `/${funnelId}/test-run`));
    expect(plain.status).toBe(200);
    expect(walk(plain.body)).toBe('st-land(start) > st-offer(order) > st-thanks(order) => complete');
    expect(plain.body.path[0]).toEqual({ stepId: 'st-land', position: 1, kind: 'landing', name: 'SECRET-STEP-NAME', pageId, arrivedBy: 'start' });
    expect(plain.body).toMatchObject({ funnelId, updatedAt: before.body.funnel.updatedAt, visitor: { utm: {}, outcomes: {} } });

    const tagged = await user.get<RunBody>(funnelsAt(orgId, `/${funnelId}/test-run?utm_source=partner`));
    expect(walk(tagged.body)).toBe('st-land(start) > st-thanks(rule#1) => complete');
    expect(tagged.body.visitor).toEqual({ utm: { source: 'partner' }, outcomes: {} });

    const declined = await user.get<RunBody>(funnelsAt(orgId, `/${funnelId}/test-run?declined=st-offer`));
    expect(walk(declined.body)).toBe('st-land(start) > st-offer(order,declined) => loop@st-land');

    const after = await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`));
    expect(after.body.funnel).toEqual(before.body.funnel);
    expect(after.body.funnel.status).toBe('draft');
  });

  it('refuses a step named both ways, and a step the funnel does not have', async () => {
    const { user, orgId, funnelId } = await draftFunnel();
    const both = await user.get<{ details?: { field?: string } }>(funnelsAt(orgId, `/${funnelId}/test-run?accepted=st-offer&declined=st-offer`));
    expect(both.status).toBe(400);
    const unknown = await user.get<{ message: string }>(funnelsAt(orgId, `/${funnelId}/test-run?accepted=nope`));
    expect(unknown.status).toBe(400);
    expect(unknown.body.message).toContain('nope');
    expect((await user.get(funnelsAt(orgId, '/no-such-funnel/test-run'))).status).toBe(404);
  });

  it("another tenant's signed-in user gets the same 404 as for a funnel that does not exist, and no step of it", async () => {
    const { user, orgId, funnelId } = await draftFunnel();
    expect((await user.get(funnelsAt(orgId, `/${funnelId}/test-run`))).status, 'the owner can read it').toBe(200);
    const other = client();
    expect((await other.post('/host/openwop-app/test/login', { email: `ftr-other-${Date.now()}-${n++}@other.test` })).status).toBe(201);
    const theirs = await other.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Other Co' });
    expect(theirs.status).toBe(201);
    // Bravo's org in the URL, then the caller's own org with Bravo's funnel id.
    const viaTheirOrg = await other.get(funnelsAt(orgId, `/${funnelId}/test-run`));
    const viaOwnOrg = await other.get(funnelsAt(theirs.body.orgId, `/${funnelId}/test-run`));
    const missing = await other.get(funnelsAt(theirs.body.orgId, '/no-such-funnel/test-run'));
    expect(missing.status).toBe(404);
    expect(viaOwnOrg.status).toBe(404);
    expect([403, 404]).toContain(viaTheirOrg.status);
    for (const r of [viaTheirOrg, viaOwnOrg]) {
      for (const secret of ['SECRET', 'st-land', funnelId]) expect(r.text).not.toContain(secret);
    }
    expect((await client().get(funnelsAt(orgId, `/${funnelId}/test-run`))).status, 'and a signed-out caller is refused').toBe(401);
  });
});
