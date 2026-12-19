/**
 * unique-kill: backend/typescript/src/features/campaign-brief/briefService.ts — saveBriefDraft writing through updateBrief, so an autosave of a confirmed brief demotes it, bumps its version and unpins its approved core message
 *
 * ADR 1246 D7 / P6 — the brief editor's autosave writes a DRAFT REVISION only.
 *
 * Proves, through the real routes:
 *  - PUT …/briefs/:id/draft on a CONFIRMED brief with an approved kernel leaves
 *    the brief exactly as it was: status, version, kernel, kernelStale, the
 *    pinned revisions and the audit trail. It never unpins the core message.
 *  - the draft holds the cleaned fields and the version it was written against;
 *  - confirming stays one explicit act: only the PATCH (Save) changes the brief,
 *    and a PATCH with `draft: null` clears the draft in the same write;
 *  - DELETE …/draft drops the draft and nothing else; Duplicate does not copy it;
 *  - the draft routes carry the update's bar: a viewer without write is refused.
 *
 * Sabotage-witnessed: routing `saveBriefDraft` through `updateBrief` (the
 * shortcut autosave would take) demotes the confirmed brief and turns case 1 red.
 *
 * unique-kill: backend/typescript/src/features/campaign-brief/briefService.ts — saveBriefDraft routed through updateBrief demotes a confirmed brief
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { getSetCookies } from './headerCookies.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { __hostExtStorage } from '../src/host/hostExtPersistence.js';
import { setKernel } from '../src/features/campaign-brief/briefService.js';

const KERNEL = {
  headline: 'H', supportingStatement: 'S', proofPoints: ['p'], primaryCta: 'go', secondaryCta: 'see',
  tone: 'warm', channelTones: {}, sourceDocIds: [], generatedAt: '2026-07-01T00:00:00Z',
};

let BASE: string;
let server: http.Server;
let n = 0;

beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'test-session-secret-at-least-32-characters-long';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  delete process.env.OPENWOP_AUTH_DISABLE_COOKIES;
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>((res) => { server = app.listen(0, '127.0.0.1', () => { BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; res(); }); });
  const d = getToggleDefault('campaign-brief');
  if (d) await saveConfig({ ...d, status: 'on' }, 'test');
});
afterAll(async () => { await new Promise<void>((res) => server.close(() => res())); });

interface Draft { fields: Record<string, unknown>; baseVersion: number; savedAt: string }
interface Brief {
  id: string; name: string; status: string; version: number; objective: string; kernelStale: boolean;
  kernel?: { headline: string }; messaging: { primaryValueProp: string; proofPoints: string[] }; draft?: Draft;
}
interface Body { orgId: string; brief: Brief; versions: Array<{ version: number }>; error?: { code: string } }
interface Res { status: number; body: Body }
type Call = (method: string, path: string, body?: unknown) => Promise<Res>;

function client(): Call {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(`${BASE}${path}`, { method, headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    for (const ck of getSetCookies(res.headers) as string[]) { const m = /(__session=[^;]+)/.exec(ck); if (m) cookie = m[1]; }
    const out = (await res.json().catch(() => undefined)) as Body; // JSON boundary
    return { status: res.status, body: out };
  };
}

const BRIEF = '/host/openwop-app/campaign-brief/briefs';

async function confirmedBrief(): Promise<{ call: Call; id: string; tenantId: string; orgId: string }> {
  const call = client();
  const tenantId = `user:p6-${Date.now()}-${n++}`;
  expect((await call('POST', '/host/openwop-app/test/login', { email: `p6-${Date.now()}-${n++}@acme.test`, tenantId })).status).toBe(201);
  const org = await call('POST', '/host/openwop-app/orgs', { name: 'Acme' });
  expect(org.status).toBe(201);
  const created = await call('POST', BRIEF, {
    orgId: org.body.orgId, name: 'Solstice Launch', productName: 'Solstice', objective: 'Grow subs',
    personaIds: ['p1'], messaging: { primaryValueProp: 'Fresher coffee', proofPoints: ['Roasted weekly'] },
    channels: [{ type: 'landing_page', enabled: true, config: {} }],
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.brief.id;
  await setKernel(tenantId, id, KERNEL);
  const confirmed = await call('PATCH', `${BRIEF}/${id}`, { status: 'confirmed' });
  expect(confirmed.status).toBe(200);
  expect(confirmed.body.brief.status).toBe('confirmed');
  return { call, id, tenantId, orgId: org.body.orgId };
}

async function auditActions(id: string): Promise<string[]> {
  const s = __hostExtStorage();
  if (!s) throw new Error('host-ext storage not initialized');
  return (await s.listAudit({ actionPrefix: 'campaign.brief.', limit: 500 })).filter((r) => r.resource === id).map((r) => r.action).sort();
}

describe('ADR 1246 D7 — autosave writes a draft revision only', () => {
  it('a draft of a confirmed brief leaves the brief, its core message and its revisions untouched', async () => {
    const { call, id } = await confirmedBrief();
    const before = (await call('GET', `${BRIEF}/${id}`)).body.brief;
    const versionsBefore = (await call('GET', `${BRIEF}/${id}/versions`)).body.versions;
    const auditBefore = await auditActions(id);

    const saved = await call('PUT', `${BRIEF}/${id}/draft`, {
      objective: 'Bigger goal', messaging: { primaryValueProp: 'Fresher coffee, faster', proofPoints: ['Roasted weekly', 'Ships in a day'] },
    });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);

    const after = (await call('GET', `${BRIEF}/${id}`)).body.brief;
    // The brief itself: exactly as confirmed.
    expect(after.status).toBe('confirmed');
    expect(after.version).toBe(before.version);
    expect(after.objective).toBe('Grow subs');
    expect(after.messaging.primaryValueProp).toBe('Fresher coffee');
    expect(after.kernel?.headline).toBe('H');
    expect(after.kernelStale).toBe(false);
    const { draft, ...rest } = after;
    const { draft: _none, ...restBefore } = before;
    expect(rest).toEqual(restBefore);
    // No revision pinned, no re-approval recorded.
    expect((await call('GET', `${BRIEF}/${id}/versions`)).body.versions).toEqual(versionsBefore);
    expect(await auditActions(id)).toEqual(auditBefore);
    // The draft: the cleaned fields, against the confirmed version.
    expect(draft?.baseVersion).toBe(before.version);
    expect(draft?.fields.objective).toBe('Bigger goal');
    expect((draft?.fields.messaging as { proofPoints: string[] }).proofPoints).toEqual(['Roasted weekly', 'Ships in a day']);
    expect(typeof draft?.savedAt).toBe('string');
    // Every content field is held; one the brief does not set is null (so laying
    // the draft over the brief clears it rather than keeping an old value).
    expect(draft?.fields.budget).toBeNull();
    expect(draft?.fields.productName).toBe('Solstice');
  });

  it('Save is the explicit act: the PATCH applies the edit (and re-approval) and clears the draft in the same write', async () => {
    const { call, id } = await confirmedBrief();
    expect((await call('PUT', `${BRIEF}/${id}/draft`, { objective: 'Bigger goal' })).status).toBe(200);
    const applied = await call('PATCH', `${BRIEF}/${id}`, { objective: 'Bigger goal', draft: null });
    expect(applied.status, JSON.stringify(applied.body)).toBe(200);
    expect(applied.body.brief.objective).toBe('Bigger goal');
    expect(applied.body.brief.status).toBe('draft'); // the existing re-approval rule, on the explicit save
    expect(applied.body.brief.draft).toBeUndefined();
    expect((await call('GET', `${BRIEF}/${id}`)).body.brief.draft).toBeUndefined();
  });

  it('a PATCH without draft:null (e.g. confirming) keeps the draft', async () => {
    const { call, id } = await confirmedBrief();
    expect((await call('PUT', `${BRIEF}/${id}/draft`, { objective: 'Bigger goal' })).status).toBe(200);
    const renamed = await call('PATCH', `${BRIEF}/${id}`, { status: 'confirmed' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.brief.draft?.fields.objective).toBe('Bigger goal');
  });

  it('DELETE …/draft drops only the draft; Duplicate never copies it', async () => {
    const { call, id } = await confirmedBrief();
    expect((await call('PUT', `${BRIEF}/${id}/draft`, { objective: 'Bigger goal' })).status).toBe(200);
    const copy = await call('POST', `${BRIEF}/${id}/duplicate`, {});
    expect(copy.status).toBe(201);
    expect(copy.body.brief.draft).toBeUndefined();
    const dropped = await call('DELETE', `${BRIEF}/${id}/draft`);
    expect(dropped.status).toBe(200);
    expect(dropped.body.brief.draft).toBeUndefined();
    expect(dropped.body.brief.status).toBe('confirmed');
    expect(dropped.body.brief.objective).toBe('Grow subs');
  });

  it('the draft route refuses what the update refuses: an unknown buying stage, a missing brief', async () => {
    const { call, id } = await confirmedBrief();
    expect((await call('PUT', `${BRIEF}/${id}/draft`, { buyerStage: 'nonsense' })).status).toBe(400);
    expect((await call('PUT', `${BRIEF}/no-such-brief/draft`, { objective: 'x' })).status).toBe(404);
    expect((await call('DELETE', `${BRIEF}/no-such-brief/draft`)).status).toBe(404);
    // The refused write left no draft behind.
    expect((await call('GET', `${BRIEF}/${id}`)).body.brief.draft).toBeUndefined();
  });

  it('a viewer without write can read the brief but not write or drop its draft', async () => {
    const { call, id, tenantId, orgId } = await confirmedBrief();
    expect((await call('PUT', `${BRIEF}/${id}/draft`, { objective: 'Mine' })).status).toBe(200);
    const viewer = client();
    const login = await viewer('POST', '/host/openwop-app/test/login', { email: `p6-v-${Date.now()}-${n++}@acme.test`, tenantId });
    expect(login.status).toBe(201);
    const userId = (login.body as unknown as { user: { userId: string } }).user.userId;
    expect((await call('POST', `/host/openwop-app/test/orgs/${orgId}/members`, { displayName: 'Viewer', subject: userId, roles: ['viewer'] })).status).toBe(201);
    expect((await viewer('GET', `${BRIEF}/${id}`)).status).toBe(200);
    expect((await viewer('PUT', `${BRIEF}/${id}/draft`, { objective: 'Theirs' })).status).toBe(403);
    expect((await viewer('DELETE', `${BRIEF}/${id}/draft`)).status).toBe(403);
    expect((await call('GET', `${BRIEF}/${id}`)).body.brief.draft?.fields.objective).toBe('Mine');
  });

  it("another tenant cannot write or drop a brief's draft", async () => {
    const { call, id } = await confirmedBrief();
    expect((await call('PUT', `${BRIEF}/${id}/draft`, { objective: 'Mine' })).status).toBe(200);
    const other = client();
    expect((await other('POST', '/host/openwop-app/test/login', { email: `p6-x-${Date.now()}-${n++}@acme.test`, tenantId: `user:p6-x-${Date.now()}-${n++}` })).status).toBe(201);
    expect((await other('PUT', `${BRIEF}/${id}/draft`, { objective: 'Theirs' })).status).toBe(404);
    expect((await other('DELETE', `${BRIEF}/${id}/draft`)).status).toBe(404);
    expect((await call('GET', `${BRIEF}/${id}`)).body.brief.draft?.fields.objective).toBe('Mine');
  });
});
