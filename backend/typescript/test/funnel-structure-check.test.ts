/**
 * Campaign Studio FUN-06 — a funnel's routing mistakes are found before launch.
 *  - the pure check (`funnelStructure.ts`): an unreachable step, a loop with no way
 *    out, a rule that is never used, and the funnels it must NOT flag;
 *  - it agrees with the real router (`resolveNextStepIx`): walking every visitor
 *    context through the router never reaches a step the check called unreachable,
 *    and never finishes from a step it called "no way out";
 *  - over HTTP: a broken funnel saves as a draft, the read names its problems, the
 *    publish refuses with `funnel_structure` and the steps at fault, and the same
 *    funnel publishes once the routing is fixed. A warning alone does not refuse.
 *
 * Sabotage witness: in `assertFunnelPublishable`, dropping the `broken.length > 0`
 * refusal reds "a publish is refused"; in `waysOn`, treating an always-matching rule
 * as conditional (`always = true` removed) reds the unit cases.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { resolveNextStepIx, type RoutingContext, type StepRule } from '../src/features/funnels/funnelRouting.js';
import { describeStructureProblem, funnelStructureProblems } from '../src/features/funnels/funnelStructure.js';

type S = { stepId: string; kind?: string; routing?: StepRule[]; whenUnavailable?: string };
const kinds = (steps: S[]): string[] => funnelStructureProblems(steps).map((p) => `${p.kind}:${p.stepId}${p.rule ? `#${p.rule}` : ''}`);
const ALWAYS = (goto: string): StepRule => ({ goto });
const DECLINED = (goto: string): StepRule => ({ when: { outcome: 'declined' }, goto });

describe('the funnel structure check', () => {
  it('finds nothing in a plain sequence, an empty funnel, or a funnel with conditional branches and loops', () => {
    expect(kinds([])).toEqual([]);
    expect(kinds([{ stepId: 'a' }, { stepId: 'b' }, { stepId: 'c' }])).toEqual([]);
    // A conditional skip: every step is still on the sequential path.
    expect(kinds([{ stepId: 'a', routing: [DECLINED('c')] }, { stepId: 'b' }, { stepId: 'c' }])).toEqual([]);
    // A conditional loop back has a way out (the rule may not match).
    expect(kinds([{ stepId: 'a' }, { stepId: 'b', routing: [DECLINED('a')] }, { stepId: 'c' }])).toEqual([]);
    // Two outcome rules do not cover "no outcome reported", so the next step stays reachable.
    expect(kinds([{ stepId: 'a', routing: [{ when: { outcome: 'accepted' }, goto: 'c' }, DECLINED('c')] }, { stepId: 'b' }, { stepId: 'c' }])).toEqual([]);
  });

  it('names a step no route leads to', () => {
    expect(kinds([{ stepId: 'a', routing: [ALWAYS('c')] }, { stepId: 'b' }, { stepId: 'c' }])).toEqual(['unreachable_step:b']);
    // Everything only reachable through an unreachable step is unreachable too.
    expect(kinds([{ stepId: 'a', routing: [ALWAYS('d')] }, { stepId: 'b' }, { stepId: 'c', routing: [ALWAYS('d')] }, { stepId: 'd' }])).toEqual(['unreachable_step:b', 'unreachable_step:c']);
  });

  it('names every step of a loop that has no way out, and what the loop cut off', () => {
    expect(kinds([{ stepId: 'a', routing: [ALWAYS('a')] }])).toEqual(['no_way_out:a']);
    expect(kinds([{ stepId: 'a' }, { stepId: 'b', routing: [ALWAYS('a')] }, { stepId: 'c' }])).toEqual(['no_way_out:a', 'no_way_out:b', 'unreachable_step:c']);
    // One conditional exit anywhere in the loop is a way out.
    expect(kinds([{ stepId: 'a', routing: [DECLINED('c')] }, { stepId: 'b', routing: [ALWAYS('a')] }, { stepId: 'c' }])).toEqual([]);
  });

  it('warns about a rule placed after one that always matches, and does not block on it', () => {
    const problems = funnelStructureProblems([{ stepId: 'a', routing: [ALWAYS('b'), DECLINED('c')] }, { stepId: 'b' }, { stepId: 'c' }]);
    expect(problems).toEqual([{ kind: 'rule_never_used', stepId: 'a', position: 1, rule: 2, blocksPublish: false }]);
    // An empty `when` always matches, exactly as the router reads it.
    expect(kinds([{ stepId: 'a', routing: [{ when: {}, goto: 'b' }, DECLINED('b')] }, { stepId: 'b' }])).toEqual(['rule_never_used:a#2']);
  });

  // ADR-1326 D1. Sabotage (run, red): reading "always" from outcome and tag alone.
  it('a rule by answer or device is a condition: the step after it stays reachable, and later rules stay used', () => {
    const answer: StepRule = { when: { answers: [{ type: 'equals', left: 'fields.size', right: 'Large' }] }, goto: 'c' };
    const device: StepRule = { when: { device: ['mobile'] }, goto: 'c' };
    for (const rule of [answer, device]) expect(kinds([{ stepId: 'a', routing: [rule, DECLINED('c')] }, { stepId: 'b' }, { stepId: 'c' }])).toEqual([]);
  });

  it('a step reached only as a fallback is reachable, and a fallback is no way out of a loop', () => {
    expect(kinds([{ stepId: 'a', routing: [ALWAYS('c')] }, { stepId: 'spare', routing: [ALWAYS('d')] }, { stepId: 'c', whenUnavailable: 'spare', routing: [ALWAYS('d')] }, { stepId: 'd' }])).toEqual([]);
    expect(kinds([{ stepId: 'a', whenUnavailable: 'b', routing: [ALWAYS('a')] }, { stepId: 'b' }])).toEqual(['no_way_out:a']);
  });

  it('refuses a rule by answer between a checkout and an offer, and allows it anywhere else', () => {
    const answer = (goto: string): StepRule[] => [{ when: { answers: [{ type: 'truthy', left: 'fields.vip' }] }, goto }];
    const path = (at: string): S[] => ['quiz', 'pay', 'survey', 'up', 'end'].map((stepId, ix) => ({
      stepId, kind: ['optin', 'checkout', 'optin', 'upsell', 'thankyou'][ix]!, ...(stepId === at ? { routing: answer('end') } : {}),
    }));
    expect(kinds(path('quiz'))).toEqual([]);
    expect(kinds(path('pay'))).toEqual(['answer_before_offer:pay']);
    expect(kinds(path('survey'))).toEqual(['answer_before_offer:survey']);
    expect(kinds(path('up')), 'no offer follows it').toEqual([]);
    expect(funnelStructureProblems(path('survey'))[0]?.blocksPublish).toBe(true);
  });

  it('skips a rule whose target is unknown, as the router does', () => {
    expect(kinds([{ stepId: 'a', routing: [ALWAYS('gone')] }, { stepId: 'b' }])).toEqual([]);
  });

  it('says each problem in a sentence that names the step as the editor shows it', () => {
    const steps = [{ stepId: 'a', kind: 'landing', name: 'Welcome', routing: [ALWAYS('c'), DECLINED('c')] }, { stepId: 'b', kind: 'sales' }, { stepId: 'c', kind: 'thankyou', routing: [ALWAYS('c')] }];
    expect(funnelStructureProblems(steps).map((p) => describeStructureProblem(p, steps))).toEqual([
      // The first step leads only into the loop, so it has no way out either.
      'Step 1 (Welcome) has no way out: its routing rules loop back and a visitor can never finish.',
      'Step 1 (Welcome): rule 2 is never used, because a rule before it always matches.',
      'Step 2 (sales) can never be reached: no route leads to it.',
      'Step 3 (thankyou) has no way out: its routing rules loop back and a visitor can never finish.',
    ]);
  });

  it('agrees with the router: what it calls unreachable is never visited, and "no way out" never finishes', () => {
    const CONTEXTS: RoutingContext[] = [];
    for (const outcome of [undefined, 'accepted', 'declined'] as const) {
      for (const source of [undefined, 'news', 'ads']) CONTEXTS.push({ ...(outcome ? { outcome } : {}), utm: { source } });
    }
    const ids = ['a', 'b', 'c', 'd'];
    const rulePool: StepRule[] = ids.flatMap((goto) => [
      { goto }, { when: { outcome: 'accepted' as const }, goto }, { when: { outcome: 'declined' as const }, goto }, { when: { utm: { key: 'utm_source', value: 'news' } }, goto },
    ]);
    // A fixed pseudo-random sweep: the same 4000 funnels every run.
    let seed = 20261217;
    const rand = (m: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % m; };
    let flagged = 0;
    for (let round = 0; round < 4000; round += 1) {
      const steps: S[] = ids.slice(0, 2 + rand(3)).map((stepId) => ({ stepId, routing: Array.from({ length: rand(3) }, () => rulePool[rand(rulePool.length)]!) }));
      const problems = funnelStructureProblems(steps);
      const unreachable = new Set(problems.filter((p) => p.kind === 'unreachable_step').map((p) => p.stepId));
      const stuck = new Set(problems.filter((p) => p.kind === 'no_way_out').map((p) => p.stepId));
      flagged += unreachable.size + stuck.size;
      // Every walk a visitor can make, where the context may change at each step.
      const visited = new Set<string>([steps[0]!.stepId]);
      const finishesFrom = new Set<string>();
      for (let grew = true; grew;) {
        grew = false;
        for (const from of [...visited]) {
          for (const ctx of CONTEXTS) {
            const r = resolveNextStepIx(steps, from, ctx);
            if ('ix' in r && !visited.has(steps[r.ix]!.stepId)) { visited.add(steps[r.ix]!.stepId); grew = true; }
          }
        }
      }
      for (let grew = true; grew;) {
        grew = false;
        for (const s of steps) {
          if (finishesFrom.has(s.stepId)) continue;
          for (const ctx of CONTEXTS) {
            const r = resolveNextStepIx(steps, s.stepId, ctx);
            if ('complete' in r || ('ix' in r && finishesFrom.has(steps[r.ix]!.stepId))) { finishesFrom.add(s.stepId); grew = true; break; }
          }
        }
      }
      const shape = JSON.stringify(steps);
      // Exact, both ways: the check reports all of them and nothing else.
      expect([...unreachable].sort(), shape).toEqual(steps.map((s) => s.stepId).filter((id) => !visited.has(id)).sort());
      expect([...stuck].sort(), shape).toEqual(steps.map((s) => s.stepId).filter((id) => visited.has(id) && !finishesFrom.has(id)).sort());
    }
    expect(flagged, 'the sweep met real problems, so the comparison is not vacuous').toBeGreaterThan(500);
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

interface Res<T> { status: number; body: T }
function client() {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const c of getSetCookies(res.headers)) { const m = /(__session=[^;]+)/.exec(c); if (m) cookie = m[1]!; }
    // The wire is untyped: each caller names the body shape it then asserts exactly.
    const out = (await res.json().catch(() => undefined)) as T;
    return { status: res.status, body: out };
  };
  return {
    get: <T = unknown>(p: string) => call<T>('GET', p),
    post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T = unknown>(p: string, b?: unknown) => call<T>('PATCH', p, b),
  };
}
const funnelsAt = (orgId: string, suffix = ''): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/funnels${suffix}`;

interface FunnelBody { funnel: { funnelId: string; status: string; updatedAt: string }; structureProblems?: Array<{ kind: string; stepId: string; position: number; rule?: number; blocksPublish: boolean }> }
interface Refusal { error: string; message: string; details?: { reason?: string; field?: string; problems?: Array<{ kind: string; stepId: string }> } }

describe('a funnel with a routing mistake, over HTTP', () => {
  async function draft(routing: { landing?: StepRule[]; offer?: StepRule[] }) {
    const user = client();
    expect((await user.post('/host/openwop-app/test/login', { email: `fsc-${Date.now()}-${n++}@acme.test` })).status).toBe(201);
    const org = await user.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Structure Co' });
    expect(org.status).toBe(201);
    const orgId = org.body.orgId;
    const pages: string[] = [];
    for (const title of ['Landing', 'Offer', 'Thanks']) {
      const page = await user.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title });
      expect(page.status).toBe(201);
      expect((await user.post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${page.body.pageId}/publish`)).status).toBe(200);
      pages.push(page.body.pageId);
    }
    const steps = (r: typeof routing) => [
      { stepId: 'st-landing', kind: 'landing', pageId: pages[0], name: 'Welcome', ...(r.landing ? { routing: r.landing } : {}) },
      { stepId: 'st-offer', kind: 'sales', pageId: pages[1], ...(r.offer ? { routing: r.offer } : {}) },
      { stepId: 'st-thanks', kind: 'thankyou', pageId: pages[2] },
    ];
    const created = await user.post<FunnelBody>(funnelsAt(orgId), { name: 'Path', slug: `path-${n++}`, steps: steps(routing) });
    expect(created.status, 'a draft may hold a mistake: it is the publish that refuses').toBe(201);
    return { user, orgId, funnelId: created.body.funnel.funnelId, steps };
  }

  it('a publish is refused and names the steps; the read shows the same problems; fixing the routing publishes', async () => {
    const { user, orgId, funnelId, steps } = await draft({ landing: [ALWAYS('st-thanks')] });

    const read = await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`));
    expect(read.status).toBe(200);
    expect(read.body.structureProblems).toEqual([{ kind: 'unreachable_step', stepId: 'st-offer', position: 2, blocksPublish: true }]);

    const refused = await user.post<Refusal>(funnelsAt(orgId, `/${funnelId}/publish`));
    expect(refused.status).toBe(400);
    expect(refused.body.details).toMatchObject({ reason: 'funnel_structure', field: 'steps', problems: [{ kind: 'unreachable_step', stepId: 'st-offer' }] });
    expect(refused.body.message).toContain('Step 2 (sales) can never be reached');
    expect((await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`))).body.funnel.status).toBe('draft');

    const fixed = await user.patch<FunnelBody>(funnelsAt(orgId, `/${funnelId}`), { steps: steps({ landing: [DECLINED('st-thanks')] }) });
    expect(fixed.status).toBe(200);
    expect((await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`))).body.structureProblems).toEqual([]);
    const published = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/publish`));
    expect(published.status).toBe(200);
    expect(published.body.funnel.status).toBe('published');
  });

  it('a loop with no way out is refused too', async () => {
    const { user, orgId, funnelId } = await draft({ offer: [ALWAYS('st-landing')] });
    const refused = await user.post<Refusal>(funnelsAt(orgId, `/${funnelId}/publish`));
    expect(refused.status).toBe(400);
    expect(refused.body.details?.reason).toBe('funnel_structure');
    expect(refused.body.details?.problems?.map((p) => `${p.kind}:${p.stepId}`)).toEqual(['no_way_out:st-landing', 'no_way_out:st-offer', 'unreachable_step:st-thanks']);
    expect(refused.body.message).toContain('Step 1 (Welcome) has no way out');
  });

  it('a rule that is never used is shown and does not stop the publish', async () => {
    const { user, orgId, funnelId } = await draft({ landing: [ALWAYS('st-offer'), DECLINED('st-thanks')] });
    expect((await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`))).body.structureProblems).toEqual([{ kind: 'rule_never_used', stepId: 'st-landing', position: 1, rule: 2, blocksPublish: false }]);
    expect((await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/publish`))).status).toBe(200);
  });
});
