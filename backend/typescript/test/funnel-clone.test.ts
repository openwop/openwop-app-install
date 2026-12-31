/**
 * Campaign Studio FUN-10 — cloning a funnel makes a DRAFT copy in the same workspace:
 *  - the copy carries the steps in order, their names, pages and routing, and the
 *    complete-state CTA; every step has a NEW id and each rule points at the copy's
 *    own steps, never back at the original's;
 *  - the original is not changed, and a live original stays live;
 *  - the copy's address is the original's with `-copy`, then `-copy-2`; a name can be
 *    given, otherwise it is the original's with "(copy)";
 *  - a Viewer cannot clone; an unknown funnel is a 404; another tenant's user gets a
 *    404 and no copy is made anywhere.
 *
 * Sabotage witness (src/features/funnels/funnelsService.ts `cloneFunnel`): keeping the
 * original's step ids reds the first case ("every step has a new id").
 *
 * Campaign Studio FUN-05 (ADR 1277) — the template gallery, which needs no AI: seven
 * templates; creating from one makes its step pages as drafts in the chosen language
 * and a draft funnel bound to them; an opt-in template needs one of this org's forms;
 * a refused create leaves no pages behind; a Viewer cannot create.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { FUNNEL_TEMPLATE_IDS, TEMPLATE_STEPS } from '../src/features/funnels/templates.js';
import { TEMPLATE_COPY, TEMPLATE_LOCALES } from '../src/features/funnels/templateCopy.js';

let BASE: string; let server: http.Server; let n = 0;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  for (const id of ['users', 'funnels', 'forms']) { const d = getToggleDefault(id); if (d) await saveConfig({ ...d, status: 'on' }, 'test'); }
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
  return {
    get: <T = unknown>(p: string) => call<T>('GET', p),
    post: <T = unknown>(p: string, b?: unknown) => call<T>('POST', p, b),
    patch: <T = unknown>(p: string, b?: unknown) => call<T>('PATCH', p, b),
  };
}
const funnelsAt = (orgId: string, suffix = ''): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/funnels${suffix}`;

interface Rule { when?: { outcome?: string; utm?: { key: string; value: string } }; goto: string }
interface Step { stepId: string; kind: string; pageId: string; name?: string; whenUnavailable?: string; routing?: Rule[]; experiment?: unknown }
interface FunnelRow { funnelId: string; name: string; slug: string; status: string; steps: Step[]; createdBy: string; updatedAt: string; publishedAt?: string; completionCta?: { label: string; url: string }; primaryHostname?: string }
interface FunnelBody { funnel: FunnelRow }
interface ListBody { funnels: FunnelRow[] }

async function owner() {
  const user = client();
  const login = await user.post<{ user: { userId: string } }>('/host/openwop-app/test/login', { email: `fcl-${Date.now()}-${n++}@acme.test` });
  expect(login.status).toBe(201);
  const org = await user.post<{ orgId: string }>('/host/openwop-app/orgs', { name: 'Clone Co' });
  expect(org.status).toBe(201);
  const orgId = org.body.orgId;
  const pages: string[] = [];
  for (const title of ['Landing', 'Offer', 'Thanks']) {
    const page = await user.post<{ pageId: string }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`, { title });
    expect(page.status).toBe(201);
    expect((await user.post(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${page.body.pageId}/publish`)).status).toBe(200);
    pages.push(page.body.pageId);
  }
  const created = await user.post<FunnelBody>(funnelsAt(orgId), {
    name: 'Spring launch', slug: 'spring',
    steps: [
      { stepId: 'st-land', kind: 'landing', pageId: pages[0], name: 'Welcome', routing: [{ when: { utm: { key: 'utm_source', value: 'partner' } }, goto: 'st-thanks' }] },
      { stepId: 'st-offer', kind: 'sales', pageId: pages[1], routing: [{ when: { outcome: 'declined' }, goto: 'st-land' }, { when: { outcome: 'accepted' }, goto: 'st-thanks' }], whenUnavailable: 'st-thanks' },
      { stepId: 'st-thanks', kind: 'thankyou', pageId: pages[2], name: 'Thanks' },
    ],
  });
  expect(created.status).toBe(201);
  const cta = await user.patch<FunnelBody>(funnelsAt(orgId, `/${created.body.funnel.funnelId}`), { completionCta: { label: 'Book a call', url: 'https://cal.example/acme' } });
  expect(cta.status).toBe(200);
  return { user, userId: login.body.user.userId, orgId, funnelId: created.body.funnel.funnelId, pages };
}
const read = async (user: ReturnType<typeof client>, orgId: string, funnelId: string): Promise<FunnelRow> => (await user.get<FunnelBody>(funnelsAt(orgId, `/${funnelId}`))).body.funnel;

describe('cloning a funnel', () => {
  it('makes a draft copy with the same steps, names, pages, routing and CTA; every step has a new id', async () => {
    const { user, userId, orgId, funnelId, pages } = await owner();
    const original = await read(user, orgId, funnelId);

    const cloned = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`));
    expect(cloned.status).toBe(201);
    const copy = cloned.body.funnel;
    expect(copy).toMatchObject({ name: 'Spring launch (copy)', slug: 'spring-copy', status: 'draft', createdBy: userId, completionCta: { label: 'Book a call', url: 'https://cal.example/acme' } });
    expect(copy.funnelId).not.toBe(funnelId);
    expect(copy).not.toHaveProperty('publishedAt');
    expect(copy).not.toHaveProperty('primaryHostname');

    expect(copy.steps.map((s) => [s.kind, s.pageId, s.name])).toEqual([['landing', pages[0], 'Welcome'], ['sales', pages[1], undefined], ['thankyou', pages[2], 'Thanks']]);
    const copyIds = copy.steps.map((s) => s.stepId);
    expect(new Set(copyIds).size).toBe(3);
    for (const id of copyIds) expect(['st-land', 'st-offer', 'st-thanks'], 'every step has a new id').not.toContain(id);
    // Each rule keeps its condition and points at the copy's own step in the same place.
    expect(copy.steps[0]!.routing).toEqual([{ when: { utm: { key: 'utm_source', value: 'partner' } }, goto: copyIds[2] }]);
    expect(copy.steps[1]!.routing).toEqual([{ when: { outcome: 'declined' }, goto: copyIds[0] }, { when: { outcome: 'accepted' }, goto: copyIds[2] }]);
    expect(copy.steps[1]!.whenUnavailable).toBe(copyIds[2]);

    // It is stored, and the original is exactly as it was.
    expect(await read(user, orgId, copy.funnelId)).toEqual(copy);
    expect(await read(user, orgId, funnelId)).toEqual(original);
  });

  it('a live original stays live and its copy is a draft; a second copy gets the next address; a name can be given', async () => {
    const { user, orgId, funnelId } = await owner();
    expect((await user.post(funnelsAt(orgId, `/${funnelId}/publish`))).status).toBe(200);
    const first = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`));
    const second = await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`), { name: '  Autumn relaunch  ' });
    expect([first.status, second.status]).toEqual([201, 201]);
    expect([first.body.funnel.slug, second.body.funnel.slug]).toEqual(['spring-copy', 'spring-copy-2']);
    expect([first.body.funnel.status, second.body.funnel.status]).toEqual(['draft', 'draft']);
    expect(second.body.funnel.name).toBe('Autumn relaunch');
    expect((await read(user, orgId, funnelId)).status).toBe('published');
    const list = await user.get<ListBody>(funnelsAt(orgId));
    expect(list.body.funnels.map((f) => f.slug).sort()).toEqual(['spring', 'spring-copy', 'spring-copy-2']);
  });

  it('a long name and a long address still fit their limits', async () => {
    const { user, orgId, pages } = await owner();
    // Words, not one repeated letter: a long unbroken run is redacted as secret-shaped.
    const NAME = `${'word '.repeat(40).slice(0, 199)}x`;
    expect(NAME).toHaveLength(200);
    const long = await user.post<FunnelBody>(funnelsAt(orgId), { name: NAME, slug: 's'.repeat(80), steps: [{ kind: 'landing', pageId: pages[0] }] });
    expect(long.body.funnel.name).toBe(NAME);
    expect(long.status).toBe(201);
    const cloned = await user.post<FunnelBody>(funnelsAt(orgId, `/${long.body.funnel.funnelId}/clone`));
    expect(cloned.status).toBe(201);
    expect(cloned.body.funnel.name).toBe(`${NAME.slice(0, 193)} (copy)`);
    expect(cloned.body.funnel.name).toHaveLength(200);
    expect(cloned.body.funnel.slug).toBe(`${'s'.repeat(75)}-copy`);
  });

  it('an unknown funnel is a 404; a signed-out caller is refused; another tenant gets a 404 and nothing is copied', async () => {
    const { user, orgId, funnelId } = await owner();
    expect((await user.post(funnelsAt(orgId, '/no-such-funnel/clone'))).status).toBe(404);
    expect((await client().post(funnelsAt(orgId, `/${funnelId}/clone`))).status).toBe(401);

    const other = await owner();
    const viaOwnOrg = await other.user.post(funnelsAt(other.orgId, `/${funnelId}/clone`));
    const viaTheirOrg = await other.user.post(funnelsAt(orgId, `/${funnelId}/clone`));
    expect(viaOwnOrg.status).toBe(404);
    expect([403, 404]).toContain(viaTheirOrg.status);
    for (const r of [viaOwnOrg, viaTheirOrg]) expect(r.text).not.toContain('Book a call');
    expect((await user.get<ListBody>(funnelsAt(orgId))).body.funnels.map((f) => f.slug)).toEqual(['spring']);
    expect((await other.user.get<ListBody>(funnelsAt(other.orgId))).body.funnels.map((f) => f.slug)).toEqual(['spring']);
  });
});

interface Gallery { templates: Array<{ templateId: string; steps: Array<{ kind: string; name: string }>; needs: Record<string, boolean> }> }
interface PageRow { pageId: string; title: string; status: string; sections: Array<{ type: string; data: Record<string, unknown> }> }
const tplAt = (orgId: string): string => `/host/openwop-app/funnels/orgs/${encodeURIComponent(orgId)}/templates`;
const pagesOf = async (user: ReturnType<typeof client>, orgId: string): Promise<string[]> =>
  ((await user.get<{ pages: PageRow[] }>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages`)).body.pages ?? []).map((p) => p.pageId).sort();
const pageOf = async (user: ReturnType<typeof client>, orgId: string, pageId: string): Promise<PageRow> =>
  (await user.get<PageRow>(`/host/openwop-app/cms/orgs/${encodeURIComponent(orgId)}/pages/${pageId}`)).body;
async function formIn(user: ReturnType<typeof client>, orgId: string): Promise<string> {
  const f = await user.post<{ formId?: string; form?: { formId: string } }>(`/host/openwop-app/forms/orgs/${encodeURIComponent(orgId)}/forms`,
    { title: 'Signup', fields: [{ key: 'email', label: 'Email', type: 'email', required: true }] });
  expect(f.status, f.text).toBe(201);
  return (f.body.form?.formId ?? f.body.formId)!;
}

describe('FUN-05 — the funnel template gallery (ADR 1277)', () => {
  it('every language has starter copy for every step of every template, with a headline', () => {
    for (const locale of TEMPLATE_LOCALES) {
      for (const id of FUNNEL_TEMPLATE_IDS) {
        const copy = TEMPLATE_COPY[locale][id];
        expect(copy.length, `${locale} ${id}`).toBe(TEMPLATE_STEPS[id].length);
        for (const c of copy) { expect(c.name.trim(), `${locale} ${id}`).not.toBe(''); expect(c.headline.trim(), `${locale} ${id}`).not.toBe(''); }
        // An opt-in step without a form heading would show a bare form.
        TEMPLATE_STEPS[id].forEach((kind, i) => { if (kind === 'optin') expect(copy[i]!.formHeading, `${locale} ${id} ${i}`).toBeTruthy(); });
      }
    }
  });

  it('lists the seven templates with their steps and what each needs, named in the reader\'s language', async () => {
    const { user, orgId } = await owner();
    const en = await user.get<Gallery>(tplAt(orgId));
    expect(en.status).toBe(200);
    expect(en.body.templates.map((t) => t.templateId)).toEqual(['lead-magnet', 'webinar', 'launch', 'consultation', 'tripwire', 'b2b-demo', 'account-campaign']);
    const by = Object.fromEntries(en.body.templates.map((t) => [t.templateId, t]));
    expect(by.webinar!.steps).toEqual([{ kind: 'webinar', name: 'Registration' }, { kind: 'thankyou', name: 'Confirmation' }]);
    expect(by.tripwire!.steps.map((s) => s.kind)).toEqual(['sales', 'checkout', 'upsell', 'downsell', 'thankyou']);
    expect(by['lead-magnet']!.needs).toEqual({ form: true, webinar: false, applicationForm: false, products: false });
    expect(by.launch!.needs).toEqual({ form: true, webinar: false, applicationForm: false, products: true });
    expect(by['b2b-demo']!.needs).toEqual({ form: false, webinar: false, applicationForm: true, products: false });
    const fr = await user.get<Gallery>(`${tplAt(orgId)}?locale=fr`);
    expect(fr.body.templates.find((t) => t.templateId === 'webinar')!.steps.map((s) => s.name)).toEqual(['Inscription', 'Confirmation']);
    // An unknown language reads as English, never as an error or an empty gallery.
    expect((await user.get<Gallery>(`${tplAt(orgId)}?locale=xx`)).body).toEqual(en.body);
    expect((await client().get(tplAt(orgId))).status).toBe(401);
  });

  it('creates the step pages as drafts in the chosen language and a draft funnel bound to them in order', async () => {
    const { user, userId, orgId } = await owner();
    const before = await pagesOf(user, orgId);
    const made = await user.post<FunnelBody>(funnelsAt(orgId, '/from-template'), { templateId: 'consultation', name: 'Free audit', locale: 'es' });
    expect(made.status, made.text).toBe(201);
    const f = made.body.funnel;
    expect(f).toMatchObject({ name: 'Free audit', status: 'draft', createdBy: userId });
    expect(f.steps.map((s) => [s.kind, s.name])).toEqual([['landing', 'Página de inicio'], ['application', 'Solicitud'], ['thankyou', 'Gracias']]);
    expect(new Set(f.steps.map((s) => s.pageId)).size).toBe(3);
    expect((await pagesOf(user, orgId)).filter((id) => !before.includes(id)).sort()).toEqual(f.steps.map((s) => s.pageId).sort());
    const landing = await pageOf(user, orgId, f.steps[0]!.pageId);
    expect(landing.title).toBe('Free audit — Página de inicio');
    expect(landing.status).toBe('draft');
    expect(landing.sections[0]).toMatchObject({ type: 'hero', data: { heading: '[El resultado] con una consulta gratuita de [duración]' } });
    expect(landing.sections[1]).toMatchObject({ type: 'richText', data: { heading: 'En la llamada vamos a' } });
    expect(String(landing.sections[1]!.data.text)).toContain('- [Encontrar el mayor obstáculo]');
    expect(await read(user, orgId, f.funnelId)).toEqual(f);
  });

  // Sabotage: join the two names whole (`stepTitle` in funnels/templates.ts).
  it('a long funnel name is shortened in its page titles, and the step stays whole', async () => {
    const { user, orgId } = await owner();
    const name = 'Summer offer '.repeat(12).trim(); // 155 characters
    const made = await user.post<FunnelBody>(funnelsAt(orgId, '/from-template'), { templateId: 'consultation', name });
    expect(made.status, made.text).toBe(201);
    expect(made.body.funnel.name).toBe(name);
    for (const s of made.body.funnel.steps) {
      const { title } = await pageOf(user, orgId, s.pageId);
      const [start, step] = title.split('… — ');
      expect([step, name.startsWith(start!), title.length <= 160, start!.length > 120]).toEqual([s.name, true, true, true]);
    }
  });

  it('an opt-in template needs one of this org\'s forms, and its opt-in page captures with it', async () => {
    const { user, orgId } = await owner();
    const other = await owner();
    const theirForm = await formIn(other.user, other.orgId);
    const before = await pagesOf(user, orgId);
    const none = await user.post<{ details?: { code?: string } }>(funnelsAt(orgId, '/from-template'), { templateId: 'lead-magnet', name: 'Guide' });
    expect(none.status).toBe(400);
    expect(none.body.details?.code).toBe('form_required');
    const foreign = await user.post<{ details?: { code?: string } }>(funnelsAt(orgId, '/from-template'), { templateId: 'lead-magnet', name: 'Guide', formId: theirForm });
    expect(foreign.status).toBe(400);
    expect(foreign.body.details?.code).toBe('form_not_found');
    expect(await pagesOf(user, orgId), 'a refused create makes no pages').toEqual(before);

    const formId = await formIn(user, orgId);
    const made = await user.post<FunnelBody>(funnelsAt(orgId, '/from-template'), { templateId: 'lead-magnet', name: 'Guide', formId });
    expect(made.status, made.text).toBe(201);
    const optin = await pageOf(user, orgId, made.body.funnel.steps[0]!.pageId);
    expect(optin.sections.at(-1)).toMatchObject({ type: 'form', data: { formId, heading: 'Where should we send it?' } });
    // The thank-you page has no form.
    expect((await pageOf(user, orgId, made.body.funnel.steps[1]!.pageId)).sections.map((x) => x.type)).toEqual(['hero', 'richText']);
  });

  it('when the funnel itself is refused, the pages already made are deleted again', async () => {
    const { user, orgId } = await owner();
    const before = await pagesOf(user, orgId);
    const bad = await user.post(funnelsAt(orgId, '/from-template'), { templateId: 'b2b-demo', name: 'Demo', applicationFormId: 'no-such-form' });
    expect(bad.status).toBe(400);
    expect(bad.text).toContain('Form not found in this organization.');
    expect(await pagesOf(user, orgId)).toEqual(before);
    expect((await user.get<ListBody>(funnelsAt(orgId))).body.funnels.map((f) => f.name)).toEqual(['Spring launch']);
  });

  it('refuses an unknown template or a missing name, and a signed-out caller', async () => {
    const { user, orgId } = await owner();
    const before = await pagesOf(user, orgId);
    expect((await user.post(funnelsAt(orgId, '/from-template'), { templateId: 'mystery', name: 'X' })).status).toBe(400);
    expect((await user.post(funnelsAt(orgId, '/from-template'), { templateId: 'webinar', name: '   ' })).status).toBe(400);
    expect((await client().post(funnelsAt(orgId, '/from-template'), { templateId: 'webinar', name: 'X' })).status).toBe(401);
    expect(await pagesOf(user, orgId)).toEqual(before);
  });
});

// ADR 1281 (FUN-01) — where the flow editor drew each step.
describe('step positions (the flow editor layout)', () => {
  type Pos = { position?: { x: number; y: number } };
  const steps = (f: FunnelRow): Array<Step & Pos> => f.steps as Array<Step & Pos>;

  it('are stored rounded, kept when a writer leaves them out, cleared by null, and copied by a clone', async () => {
    const { user, orgId, funnelId, pages } = await owner();
    const at = funnelsAt(orgId, `/${funnelId}`);
    const base = (await read(user, orgId, funnelId)).steps.map(({ stepId, kind, pageId, name, routing }) => ({ stepId, kind, pageId, ...(name ? { name } : {}), ...(routing ? { routing } : {}) }));
    const placed = await user.patch<FunnelBody>(at, { steps: base.map((s, i) => ({ ...s, position: { x: 100.4 * i, y: -40.6 } })) });
    expect(placed.status, JSON.stringify(placed.body)).toBe(200);
    expect(steps(placed.body.funnel).map((s) => s.position)).toEqual([{ x: 0, y: -41 }, { x: 100, y: -41 }, { x: 201, y: -41 }]);
    // An editor that does not know positions (the agent's tools, an older tab) keeps the layout.
    const renamed = await user.patch<FunnelBody>(at, { steps: base.map((s, i) => (i === 0 ? { ...s, name: 'Hello' } : s)) });
    expect(steps(renamed.body.funnel).map((s) => s.position)).toEqual([{ x: 0, y: -41 }, { x: 100, y: -41 }, { x: 201, y: -41 }]);
    // A changed kind keeps its place too; null clears one; a new step has none.
    const next = await user.patch<FunnelBody>(at, { steps: [{ ...base[0]!, kind: 'optin' }, { ...base[1]!, position: null }, base[2]!, { stepId: 'st-new', kind: 'landing', pageId: pages[0] }] });
    expect(next.status, JSON.stringify(next.body)).toBe(200);
    expect(steps(next.body.funnel).map((s) => s.position ?? null)).toEqual([{ x: 0, y: -41 }, null, { x: 201, y: -41 }, null]);
    const copy = (await user.post<FunnelBody>(funnelsAt(orgId, `/${funnelId}/clone`))).body.funnel;
    expect(steps(copy).map((s) => s.position ?? null)).toEqual([{ x: 0, y: -41 }, null, { x: 201, y: -41 }, null]);
  });

  it('refuse a position that is not two numbers in range, and a step id over 100 characters; nothing is written', async () => {
    const { user, orgId, funnelId, pages } = await owner();
    const at = funnelsAt(orgId, `/${funnelId}`);
    const before = await read(user, orgId, funnelId);
    for (const position of [{ x: 1 }, { x: 1, y: '2' }, { x: 100_001, y: 0 }, { x: 0, y: Number.MAX_VALUE }, [1, 2], { x: 1, y: 2, z: 3 }, 'top-left']) {
      const r = await user.patch(at, { steps: [{ kind: 'landing', pageId: pages[0], position }] });
      expect(r.status, JSON.stringify(position)).toBe(400);
    }
    expect((await user.patch(at, { steps: [{ stepId: 'x'.repeat(101), kind: 'landing', pageId: pages[0] }] })).status).toBe(400);
    expect(await read(user, orgId, funnelId)).toEqual(before);
    // The limits themselves are accepted.
    const edge = await user.patch<FunnelBody>(at, { steps: [{ stepId: 'x'.repeat(100), kind: 'landing', pageId: pages[0], position: { x: -100_000, y: 100_000 } }] });
    expect(edge.status).toBe(200);
    expect(steps(edge.body.funnel)[0]).toMatchObject({ stepId: 'x'.repeat(100), position: { x: -100_000, y: 100_000 } });
  });
});
