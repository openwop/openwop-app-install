/**
 * ADR 0861 D7 / CMSLWF-3 — `cms.localize-and-submit` through the REAL executor.
 *
 * `cms-chain-execution.test.ts` drove this chain with a hand-rolled
 * mini-scheduler that re-implemented edge/port semantics and `{{inputs.*}}`
 * interpolation itself — so it proved the NODES, not that the chain runs the
 * way production runs it. This file closed that gap, and since w16 it is the
 * chain's ONLY execution witness (the mini-scheduler case was cut as superseded
 * by this one). Everything is the production path:
 *
 *   - instantiation: `POST /host/openwop-app/workflows/from-chain` (the
 *     builder's "Use template" — `expandChain → registerWorkflow →
 *     recordOwnership`), params frozen at expansion;
 *   - dispatch: `POST /runs` with the owner's session → `startWorkflowRun`
 *     → the real scheduler + `executeRun`, the real node registry entries for
 *     `feature.cms.nodes.*` (the pack the app mounts), the real
 *     `ctx.features.cms` surface bound to the run's acting user;
 *   - the ONLY fake is the model: `createAiProvidersAdapter` (the factory the
 *     executor builds `ctx.callAI` from) is wrapped so `callAI` returns a canned
 *     completion. Every other adapter method is the real one.
 *
 * Asserts after the run reaches `completed`: the pt-BR overlay is persisted on
 * the page, the page is `in_review`, and exactly ONE pending `content-publish`
 * approval row exists for the page.
 *
 * `cms.translate-page` (ADR 1369 P2) runs the same way. Sabotage: drop `failed` from
 * translate-page's output, or ignore the kept states; both red its case.
 *
 * Sabotage-witnessed (w16): the update-section-draft node dropping its `locale`
 * (`w16g2-chain-store-locale-real`, packs/feature.cms.nodes) and the surface's
 * submit not queueing the approval (`w16g2-chain-surface-queue-real`).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AiCallRequest, AiCallResult } from '../src/executor/types.js';
import { bareRunId } from './support/bareRunId.js';

const ai = vi.hoisted(() => ({ calls: [] as AiCallRequest[] }));
vi.mock('../src/aiProviders/aiProvidersHost.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/aiProviders/aiProvidersHost.js')>();
  return {
    ...actual,
    createAiProvidersAdapter: ((...args: Parameters<typeof actual.createAiProvidersAdapter>) => {
      const real = actual.createAiProvidersAdapter(...args);
      return {
        ...real,
        // The model call is the only stand-in: the translation of `Welcome`,
        // plus a key `hero` does not declare (dropped by the sanitized write).
        callAI: async (req: AiCallRequest): Promise<AiCallResult> => {
          ai.calls.push(req);
          // ADR 1369 P2 — one language the model never answers usefully.
          const asked = String(req.messages?.[0]?.content ?? '');
          // ADR 1369 P3 — the edit of one page: a good answer, one after a repair, none, or no change.
          if (asked.startsWith('Instruction:')) {
            const page = JSON.parse(asked.slice(asked.indexOf('\n\nPage:\n') + 8)) as { title: string; sections: Array<{ sectionId: string }> };
            const first = { sectionId: page.sections[0]!.sectionId, data: { heading: `New ${page.title}` } };
            if (page.title === 'Garbage') return { content: '{"reason":"x","sections":[{"sectionId":"sec:other","data":{"heading":"No"}}]}' };
            if (page.title === 'Fine') return { content: '{"reason":"","sections":[]}' };
            if (page.title === 'Repair' && req.messages!.length === 1) return { content: JSON.stringify({ reason: 'x', sections: [{ ...first, data: { heading: ['a list'] } }] }) };
            return { content: JSON.stringify({ reason: `Shorter heading on ${page.title}`, sections: [first] }) };
          }
          // ADR 1369 P4 — a plan of four pages, then each page: right, after a repair, never.
          if (asked.startsWith('Brief:')) {
            const at = asked.indexOf('\n\nPlan of this page:\n');
            const planned = [{ type: 'hero', about: 'The offer' }, { type: 'faq', about: 'What people ask' }, { type: 'cta', about: 'Ask for a call' }];
            if (at < 0) {
              if (asked.includes('hopeless')) return { content: 'Here is a plan.' };
              const type = req.messages!.length === 1 ? 'testimonials' : undefined; // no such section: repaired
              return { content: JSON.stringify({ pages: ['Offer', 'Fixed', 'Broken'].map((title) => ({ title, purpose: `Why ${title}`, sections: planned.map((s) => ({ ...s, ...(type ? { type } : {}) })) })) }) };
            }
            const { title } = JSON.parse(asked.slice(at + 21)) as { title: string };
            const faq = { type: 'faq', data: { heading: 'Questions', items: [{ q: 'How long?', a: 'One week.' }] } };
            const page = { description: `About ${title}`, sections: [{ type: 'hero', data: { heading: title } }, faq, { type: 'cta', data: { heading: 'Talk to us', label: 'Book a call' } }] };
            // A link the model made up is not a field it may fill.
            if (title === 'Broken' || (title === 'Fixed' && req.messages!.length === 1)) page.sections[2]!.data = { label: 'Go', url: 'https://made-up.example' } as unknown as typeof page.sections[2]['data'];
            return { content: JSON.stringify(page) };
          }
          if (JSON.stringify(req.messages).includes('into German')) return { content: 'I cannot do that.' };
          return { content: '{"heading":"Bem-vindo","notAHeroField":"x"}' };
        },
      };
    }) as typeof actual.createAiProvidersAdapter,
  };
});

import { getSetCookies } from './headerCookies.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { listApprovals } from '../src/host/approvalService.js';
import type { Storage } from '../src/storage/storage.js';
import type { RunRecord } from '../src/types.js';
import type { Page } from '../src/features/cms/cmsService.js';

let BASE: string;
let server: http.Server;
let storage: Storage;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  storage = app.locals.storage as Storage;
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const users = getToggleDefault('users');
  if (users) await saveConfig({ ...users, status: 'on' }, 'test');
  const loc = getToggleDefault('cms-localization');
  expect(loc, 'cms-localization toggle must be registered').toBeTruthy();
  await saveConfig({ ...loc!, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Res<T> { status: number; body: T }
type PageBody = Page;
interface Client {
  get: <T = PageBody>(p: string) => Promise<Res<T>>;
  post: <T = PageBody>(p: string, b?: unknown) => Promise<Res<T>>;
  put: <T = PageBody>(p: string, b?: unknown) => Promise<Res<T>>;
}
function client(): Client {
  let cookie = '';
  const call = async <T>(method: string, path: string, body?: unknown): Promise<Res<T>> => {
    const res = await fetch(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out: unknown = res.status === 204 ? undefined : await res.json().catch(() => undefined);
    return { status: res.status, body: out as T };
  };
  return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b), put: (p, b) => call('PUT', p, b) };
}

const u = (orgId: string, s = ''): string => `/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}${s}`;
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const settled = (runId: string, extra: string[] = []): Promise<RunRecord> => vi.waitFor(async () => {
  const run = await storage.getRun(runId);
  if (!run || !(TERMINAL.has(run.status) || extra.includes(run.status))) throw new Error('still running');
  return run;
}, { timeout: 5000, interval: 25 });

/** Instantiate a chain as "Use template" does, run it, and wait for the end. */
async function runChain(owner: Client, chainId: string, params: Record<string, unknown>, stopAt: string[] = []): Promise<RunRecord> {
  const inst = await owner.post<{ workflowId: string; warnings?: unknown[] }>('/host/openwop-app/workflows/from-chain', { chainId, params });
  expect(inst.status, JSON.stringify(inst.body)).toBe(201);
  expect(inst.body.warnings ?? [], 'every feature.cms.nodes typeId must resolve on this host').toEqual([]);
  const start = await owner.post<{ runId: string }>('/runs', { workflowId: inst.body.workflowId, inputs: {} });
  expect(start.status, JSON.stringify(start.body)).toBe(201);
  // The protocol answers a tenant-bound id; storage keys the bare one (ADR 0812).
  const runId = bareRunId(start.body.runId);
  // No hook to await the run's settle — poll the REAL condition (terminal status).
  return settled(runId, stopAt);
}

describe('cms.translate-page — REAL executor (ADR 1369 P2)', () => {
  it('sends the languages that worked, names the one that did not, and keeps what a person wrote', async () => {
    const tenantId = `org:cmstp-${Date.now()}`;
    const owner = client();
    expect((await owner.post<unknown>('/host/openwop-app/test/login', { email: `cmstp-${Date.now()}@acme.test`, tenantId })).status).toBe(201);
    const { orgId } = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' })).body;
    expect((await owner.put(u(orgId, '/language-settings'), { supportedLocales: ['fr', 'es', 'de'] })).status).toBe(200);
    const page = async (title: string): Promise<string> => {
      const made = await owner.post(u(orgId, '/pages'), { title, sections: [
        { type: 'hero', data: { heading: 'Welcome' }, localizations: { fr: { heading: 'Écrit à la main' } } },
        { type: 'hero', data: { heading: 'Again' } },
      ] });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body.pageId;
    };
    const pageId = await page('Many');
    const run = await runChain(owner, 'cms.translate-page', { orgId, pageId, locales: ['fr', 'es', 'de', 'it'] });
    expect(run.status, JSON.stringify(run)).toBe('completed');
    const stored = (await owner.get(u(orgId, `/pages/${pageId}`))).body;
    expect(stored.status).toBe('in_review');
    expect(stored.sections.map((s) => s.localizations)).toEqual([
      { fr: { heading: 'Écrit à la main' }, es: { heading: 'Bem-vindo' } },
      { fr: { heading: 'Bem-vindo' }, es: { heading: 'Bem-vindo' } },
    ]);
    const events = JSON.stringify(await storage.listEvents(run.runId));
    expect(events).toContain('"reason":"invalid_model_output"');
    expect(events, 'a language the site does not have').toContain('"reason":"language_not_set_up"');

    // Nothing worked: the run fails and nobody is asked to review an unchanged page.
    const untouched = await page('None');
    expect((await runChain(owner, 'cms.translate-page', { orgId, pageId: untouched, locales: ['de'] })).status).toBe('failed');
    expect((await owner.get(u(orgId, `/pages/${untouched}`))).body.status).toBe('draft');
  });
});

/**
 * ADR 1369 P3 — one instruction on many pages, and the weekly refresh. Sabotage: publish at
 * submit; count somebody's own draft as the run's; drop `leftOut` on the way to the release;
 * skip the repair; take the condition off the refresh; let a run take over a changed page.
 */
describe('cms.bulk-edit and cms.refresh-stale-pages — REAL executor (ADR 1369 P3)', () => {
  interface Release { releaseId: string; name: string; state: string; items: Array<{ title: string }>; about?: { changes: Array<{ title: string; reason: string; toFix?: number }>; leftOut: Array<{ title: string; reason: string }> } }
  async function site(titles: string[]): Promise<{ owner: Client; tenantId: string; orgId: string; ids: Map<string, string>; heading: (title: string) => Promise<unknown>; releases: () => Promise<Release[]> }> {
    const tenantId = `org:cmsbe-${Date.now()}-${titles.length}`;
    const owner = client();
    expect((await owner.post<unknown>('/host/openwop-app/test/login', { email: `cmsbe-${Date.now()}-${titles.length}@acme.test`, tenantId })).status).toBe(201);
    await saveConfig({ ...getToggleDefault('cms-site-releases')!, status: 'on' }, 'test');
    const { orgId } = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' })).body;
    const ids = new Map<string, string>();
    for (const title of titles) {
      const made = await owner.post(u(orgId, '/pages'), { title, tags: title === 'Elsewhere' ? [] : ['offer'], sections: [{ type: 'hero', data: { heading: `Old ${title}`, subheading: 'Kept' } }] });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      ids.set(title, made.body.pageId);
      if (title !== 'Unpublished') expect((await owner.post(u(orgId, `/pages/${made.body.pageId}/publish`))).status).toBe(200);
    }
    return {
      owner, tenantId, orgId, ids,
      heading: async (title) => (await owner.get(u(orgId, `/pages/${ids.get(title)}`))).body.sections[0]!.data,
      releases: async () => (await owner.get<{ releases: Release[] }>(u(orgId, '/releases'))).body.releases,
    };
  }

  it('prepares one review of every page that could take the change, names the rest, and a rejection leaves the site as it was', async () => {
    const all = ['One', 'Repair', 'Garbage', 'Fine', 'Mine', 'Elsewhere', 'Unpublished'];
    const s = await site(all);
    expect((await s.owner.post(u(s.orgId, `/pages/${s.ids.get('Mine')}/draft`))).status).toBeLessThan(300);
    const run = await runChain(s.owner, 'cms.bulk-edit', { orgId: s.orgId, instruction: 'Shorten the headings.', tag: 'offer' });
    expect(run.status, JSON.stringify(run)).toBe('completed');
    const [release, ...more] = await s.releases();
    expect(more).toEqual([]);
    const full = (await s.owner.get<Release>(u(s.orgId, `/releases/${release!.releaseId}`))).body;
    expect([full.name, full.state, full.items.map((i) => i.title).sort()]).toEqual(['Page edits', 'in_review', ['One', 'Repair']]);
    expect(full.about?.changes.map((c) => [c.title, c.reason, typeof c.toFix]).sort()).toEqual([['One', 'Shorter heading on One', 'number'], ['Repair', 'Shorter heading on Repair', 'number']]);
    expect(full.about?.leftOut.map((c) => [c.title, c.reason]).sort()).toEqual([['Fine', 'no_change'], ['Garbage', 'invalid_model_output'], ['Mine', 'draft_open']]);
    const live = async (): Promise<unknown[]> => Promise.all(all.map((t) => s.heading(t)));
    const before = all.map((t) => ({ heading: `Old ${t}`, subheading: 'Kept' }));
    expect(await live(), 'nothing is live before the review').toEqual(before);
    expect((await s.owner.get(u(s.orgId, `/pages/${s.ids.get('One')}~draft`))).body.sections[0]!.data).toEqual({ heading: 'New One', subheading: 'Kept' });
    const review = (await listApprovals(s.tenantId)).find((a) => (a as { releaseId?: string }).releaseId === release!.releaseId);
    expect(review?.status).toBe('pending');
    const boss = client();
    const { user } = (await boss.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `boss-${Date.now()}@acme.test`, tenantId: s.tenantId })).body;
    expect((await s.owner.post<unknown>(`/host/openwop-app/test/orgs/${encodeURIComponent(s.orgId)}/members`, { displayName: 'B', subject: user.userId, roles: ['admin'] })).status).toBe(201);
    const no = await boss.post<unknown>(`/host/openwop-app/approvals/${encodeURIComponent(review!.approvalId)}/reject`, { note: 'Not now' });
    expect(no.status, JSON.stringify(no.body)).toBe(200);
    expect((await s.releases())[0]).toMatchObject({ state: 'draft', note: 'Not now' });
    expect(await live(), 'rejected: every page as it was').toEqual(before);
  });

  it('a page that changed while the run was thinking is left out', async () => {
    const s = await site(['One']);
    const { buildCmsSurface } = await import('../src/features/cms/surface.js');
    const cms = buildCmsSurface({ tenantId: s.tenantId, runId: 'run-x' }) as unknown as Record<string, (a: Record<string, unknown>) => Promise<Record<string, unknown>>>;
    const page = (await cms.getDraftPage!({ orgId: s.orgId, pageId: s.ids.get('One') })).page as { version: number; sections: Array<{ sectionId: string }> };
    const sections = [{ sectionId: page.sections[0]!.sectionId, data: { heading: 'Later' } }];
    const apply = (version: number): Promise<Record<string, unknown>> => cms.applyPageEdit!({ orgId: s.orgId, pageId: s.ids.get('One'), version, sections });
    expect(await apply(page.version - 1)).toEqual({ applied: false, reason: 'changed_since' });
    expect((await apply(page.version)).applied).toBe(true);
    expect((await apply(page.version)).applied, 'a second delivery finds its own draft').toBe(true);
  });

  it('refresh asks nobody when nothing is old, and finds pages by age or by lost visitors', async () => {
    const s = await site(['One', 'Two']);
    const fresh = await runChain(s.owner, 'cms.refresh-stale-pages', { orgId: s.orgId });
    expect(fresh.status, JSON.stringify(fresh)).toBe('completed');
    expect(await s.releases()).toEqual([]);
    // Bulk edit with no page is a mistake, and says so.
    expect((await runChain(s.owner, 'cms.bulk-edit', { orgId: s.orgId, instruction: 'x', tag: 'nothing-has-this' })).status).toBe('failed');
    const { __putRawEventForTests } = await import('../src/features/analytics/analyticsService.js');
    const day = (n: number): string => new Date(Date.now() - n * 86_400_000).toISOString();
    const visit = (path: string, n: number, days: number): Promise<unknown> => Promise.all(Array.from({ length: n }, (_, i) =>
      __putRawEventForTests({ eventId: `${path}:${days}:${i}`, tenantId: s.tenantId, orgId: s.orgId, type: 'pageview', path, sessionKey: `v${days}-${i}`, ts: day(days) } as Parameters<typeof __putRawEventForTests>[0])));
    await visit('/p/one', 120, 40); await visit('/p/one', 80, 10);   // a third fewer
    await visit('/p/two', 120, 40); await visit('/p/two', 100, 10);  // a sixth fewer
    const falling = await runChain(s.owner, 'cms.refresh-stale-pages', { orgId: s.orgId });
    expect(falling.status, JSON.stringify(falling)).toBe('completed');
    expect((await s.releases()).map((r) => [r.name, r.state, r.items.map((i) => i.title)])).toEqual([['Page refresh', 'in_review', ['One']]]);
  });
});

/**
 * ADR 1369 P4 — a brief becomes a plan, then drafts, then one review. Sabotage: take the gate's
 * edge off `write`; accept a field the guide does not list; drop the repair; let the pages
 * publish; take the button's address from the model.
 */
describe('cms.launch-from-brief — REAL executor (ADR 1369 P4)', () => {
  async function start(brief: string, stopAt: string[]): Promise<{ owner: Client; orgId: string; run: RunRecord; pages: () => Promise<Page[]>; decide: (action: string) => Promise<RunRecord> }> {
    const tenantId = `org:cmslb-${Date.now()}`;
    const owner = client();
    expect((await owner.post<unknown>('/host/openwop-app/test/login', { email: `cmslb-${Date.now()}@acme.test`, tenantId })).status).toBe(201);
    await saveConfig({ ...getToggleDefault('cms-site-releases')!, status: 'on' }, 'test');
    const { orgId } = (await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' })).body;
    const run = await runChain(owner, 'cms.launch-from-brief', { orgId, brief, maxPages: 3, buttonUrl: '/p/contact' }, stopAt);
    return {
      owner, orgId, run,
      pages: async () => (await owner.get<{ pages: Page[] }>(u(orgId, '/pages'))).body.pages.filter((p) => p.createdBy === run.runId),
      decide: async (action) => {
        const open = (await owner.get<{ interrupts: Array<{ token: string; nodeId: string }> }>(`/host/openwop-app/runs/${run.runId}/interrupts`)).body.interrupts;
        expect(open).toHaveLength(1);
        expect([200, 202, 204]).toContain((await owner.post<unknown>(`/interrupts/${open[0]!.token}`, { resumeValue: { action } })).status);
        return settled(run.runId);
      },
    };
  }
  const SUSPENDED = ['waiting-approval', 'suspended', 'waiting-input'];

  it('a rejected plan makes no page and asks the model for nothing more', async () => {
    const s = await start('Launch the winter offer.', SUSPENDED);
    expect(SUSPENDED, JSON.stringify(s.run)).toContain(s.run.status);
    expect(await s.pages(), 'nothing is stored before the plan is approved').toEqual([]);
    const asked = ai.calls.length;
    expect((await s.decide('reject')).status).toBe('failed');
    expect(await s.pages()).toEqual([]);
    expect((await s.owner.get<{ releases: unknown[] }>(u(s.orgId, '/releases'))).body.releases).toEqual([]);
    expect(ai.calls.length).toBe(asked);
  });

  it('an approved plan becomes drafts in one release that waits for review', async () => {
    const s = await start('Launch the winter offer.', SUSPENDED);
    const done = await s.decide('approve');
    expect(done.status, JSON.stringify(done)).toBe('completed');
    const pages = await s.pages();
    expect(pages.map((p) => [p.title, p.status]).sort()).toEqual([['Fixed', 'draft'], ['Offer', 'draft']]);
    const offer = (await s.owner.get(u(s.orgId, `/pages/${pages.find((p) => p.title === 'Offer')!.pageId}`))).body;
    expect(offer.sections.map((x) => x.type)).toEqual(['hero', 'faq', 'cta']);
    expect(offer.sections[2]!.data).toMatchObject({ label: 'Book a call', url: '/p/contact' });
    expect(offer.sections[1]!.data).toMatchObject({ items: [{ q: 'How long?', a: 'One week.' }] });
    const [release] = (await s.owner.get<{ releases: Array<{ releaseId: string; name: string; state: string }> }>(u(s.orgId, '/releases'))).body.releases;
    expect(release).toMatchObject({ name: 'New pages', state: 'in_review' });
    const about = (await s.owner.get<{ about: { changes: Array<{ title: string; reason: string }>; leftOut: Array<{ title: string; reason: string }> } }>(u(s.orgId, `/releases/${release!.releaseId}`))).body.about;
    expect(about.changes.map((c) => [c.title, c.reason]).sort()).toEqual([['Fixed', 'Why Fixed'], ['Offer', 'Why Offer']]);
    expect(about.leftOut.map((c) => [c.title, c.reason])).toEqual([['Broken', 'invalid_model_output']]);
  });

  it('a plan that cannot be read fails the run, and asks nobody', async () => {
    const s = await start('hopeless', []);
    expect(s.run.status).toBe('failed');
    expect(JSON.stringify(s.run)).toContain('invalid_model_output');
    expect(await s.pages()).toEqual([]);
  });
});

describe('cms.localize-and-submit — REAL executor (CMSLWF-3)', () => {
  it('from-chain → POST /runs → overlay persisted, page in_review, ONE pending content-publish row', async () => {
    const tenantId = `org:cmsrx-${Date.now()}`;
    const owner = client();
    const login = await owner.post<unknown>('/host/openwop-app/test/login', { email: `cmsrx-${Date.now()}@acme.test`, tenantId });
    expect(login.status, JSON.stringify(login.body)).toBe(201);
    const org = await owner.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Acme' });
    expect(org.status, JSON.stringify(org.body)).toBe(201);
    const orgId = org.body.orgId;

    const lang = await owner.put(u(orgId, '/language-settings'), { supportedLocales: ['pt-BR'] });
    expect(lang.status, JSON.stringify(lang.body)).toBe(200);
    const created = await owner.post(u(orgId, '/pages'), { title: 'Chain Doc', sections: [{ type: 'hero', data: { heading: 'Welcome' } }] });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const pageId = created.body.pageId;
    const sectionId = created.body.sections[0]!.sectionId;
    expect(created.body.status).toBe('draft');

    // Instantiate the chain exactly as the builder's "Use template" does.
    const inst = await owner.post<{ workflowId: string; warnings?: unknown[] }>('/host/openwop-app/workflows/from-chain', {
      chainId: 'cms.localize-and-submit',
      params: { orgId, pageId, sectionId, targetLocale: 'pt-BR' },
    });
    expect(inst.status, JSON.stringify(inst.body)).toBe(201);
    expect(inst.body.warnings ?? [], 'every feature.cms.nodes typeId must resolve on this host').toEqual([]);
    const workflowId = inst.body.workflowId;

    const callsBefore = ai.calls.length;
    // Start it through the public run-create route (real scheduler + executor).
    const start = await owner.post<{ runId: string }>('/runs', { workflowId, inputs: {} });
    expect(start.status, JSON.stringify(start.body)).toBe(201);
    // The protocol answers a tenant-bound id; storage keys the bare one (ADR 0812).
    const runId = bareRunId(start.body.runId);
    expect(runId).toBeTruthy();

    // No hook to await the run's settle — poll the REAL condition (terminal status).
    const run: RunRecord | null = await vi.waitFor(async () => {
      const r = await storage.getRun(runId);
      expect(TERMINAL.has(r?.status ?? '')).toBe(true);
      return r;
    }, { timeout: 5000, interval: 25 });
    expect(run?.status, `run did not complete: ${JSON.stringify(run)}`).toBe('completed');
    // The model was really consulted through ctx.callAI (the executor-built adapter).
    expect(ai.calls.length - callsBefore).toBe(1);
    expect(JSON.stringify(ai.calls.at(-1)?.messages)).toContain('Welcome');

    // The overlay is persisted on the page for pt-BR (sanitized: undeclared key dropped)…
    const page = await owner.get(u(orgId, `/pages/${pageId}`));
    expect(page.status, JSON.stringify(page.body)).toBe(200);
    expect(page.body.sections[0]!.localizations?.['pt-BR']).toEqual({ heading: 'Bem-vindo' });
    // …the base data is untouched…
    expect(page.body.sections[0]!.data.heading).toBe('Welcome');
    // …the page reached review…
    expect(page.body.status).toBe('in_review');
    // …and exactly ONE pending content-publish row exists for it.
    const rows = (await listApprovals(tenantId, 'pending')).filter((a) => a.kind === 'content-publish' && a.pageId === pageId);
    expect(rows.length).toBe(1);
  });
});
