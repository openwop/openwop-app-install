import { randomUUID } from 'node:crypto';
import { filmTimingHash, performanceEvent, type FilmPerformance } from '../../../contracts/filmPerformance.js';
import type { FilmSpec } from '../../../contracts/films.js';
import { addVersion, getVersion, getDocument } from '../src/features/documents/documentsService.js';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createMember } from '../src/host/accessControlService.js';
import { createAsset } from '../src/features/media/mediaService.js';
import { addProjectMember, createProject, setProjectVisibility } from '../src/features/projects/projectsService.js';
import { invalidatePrivateProjects } from '../src/host/runProjectAccess.js';
import { blankFilm } from '../../../contracts/films.js';
import { getSetCookies } from './headerCookies.js';
import { createCanvasForTenant } from '../src/host/canvasSurface.js';

let server: http.Server, base: string;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'films-test-session-secret-at-least-32-characters';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'films-test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; resolve(); }); });
  for (const id of ['films', 'slides']) { const config = getToggleDefault(id)!; await saveConfig({ ...config, status: 'on' }, 'test'); }
}, 60_000);
afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); });

interface Reply { canvasId?: string; orgId?: string; version?: number; ownerSubject?: { kind: string; id: string }; user?: { userId: string }; film?: FilmSpec; id?: string; performance?: FilmPerformance; takes?: { id: string }[] }
async function login(tenantId: string, name: string) {
  let cookie = '';
  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const set of getSetCookies(response.headers)) { const match = /(__session=[^;]+)/.exec(set); if (match) cookie = match[1]!; }
    return { status: response.status, body: await response.json() as Reply, cache: response.headers.get('cache-control') };
  }
  const user = await call('POST', '/host/openwop-app/test/login', { email: `${name}@films.test`, tenantId });
  expect(user.status).toBe(201);
  return { call, userId: user.body.user!.userId };
}
describe('film canvas authority and lifecycle', () => {
  it('reports malformed stored films through the canonical error envelope on both projections', async () => {
    await saveConfig({ ...getToggleDefault('films')!, status: 'on' }, 'test');
    const tenant = 'org:films-invalid'; const owner = await login(tenant, 'invalid-owner');
    const org = await owner.call('POST', '/host/openwop-app/orgs', { name: 'Invalid film fixture' });
    expect(org.status).toBe(201);
    const canvas = await createCanvasForTenant(tenant, {
      canvasTypeId: 'canvas.film', ownerSubject: { kind: 'user', id: owner.userId }, initialState: { malformed: true },
    });
    for (const projection of ['presenter', 'audience']) {
      const reply = await owner.call('GET', `/host/openwop-app/films/orgs/${org.body.orgId!}/canvases/${canvas.canvasId}/${projection}`);
      expect(reply.status).toBe(422);
      expect(reply.body).toMatchObject({ error: 'validation_error', message: 'Film is invalid.', details: { errors: expect.any(Array) } });
      expect(reply.body).not.toHaveProperty('errors');
    }
  });

  it('creates private films, refuses another org member, strips audience notes, and preserves CAS', async () => {
    const tenant = 'org:films-access'; const owner = await login(tenant, 'owner');
    const org = await owner.call('POST', '/host/openwop-app/orgs', { name: 'Films' });
    const orgId = org.body.orgId!; expect(org.status).toBe(201);
    const root = `/host/openwop-app/films/orgs/${orgId}/canvases`;
    const created = await owner.call('POST', root, { name: 'Live story', idempotencyKey: 'same-request-key' }); expect(created.status).toBe(201);
    const id = created.body.canvasId!;
    expect(created.body.ownerSubject).toEqual({ kind: 'user', id: owner.userId });
    const film = blankFilm('Live story'); film.scenes[0]!.notes = 'PRIVATE-CANARY';
    expect((await owner.call('PATCH', `${root}/${id}`, { state: film, expectedVersion: 1 })).status).toBe(200);
    expect((await owner.call('PATCH', `${root}/${id}`, { state: film, expectedVersion: 1 })).status).toBe(409);
    const presenter = await owner.call('GET', `${root}/${id}/presenter`); expect(presenter.status).toBe(200);
    expect(JSON.stringify(presenter.body.film)).toContain('PRIVATE-CANARY'); expect(presenter.cache).toBe('no-store');
    const audience = await owner.call('GET', `${root}/${id}/audience`); expect(audience.status).toBe(200);
    expect(JSON.stringify(audience.body)).not.toContain('PRIVATE-CANARY');
    const other = await login(tenant, 'other');
    await createMember({ tenantId: tenant, orgId, subject: other.userId, displayName: 'Other', roles: ['editor'] });
    const retry = await owner.call('POST', root, { name: 'Live story', idempotencyKey: 'same-request-key' });
    expect(retry.body.canvasId).toBe(id);
    const separate = await other.call('POST', root, { name: 'Other story', idempotencyKey: 'same-request-key' });
    expect(separate.status).toBe(201); expect(separate.body.canvasId).not.toBe(id);
    expect(separate.body.ownerSubject).toEqual({ kind: 'user', id: other.userId });
    for (const suffix of ['', '/presenter', '/audience']) expect((await other.call('GET', `${root}/${id}${suffix}`)).status).toBe(404);
    expect((await other.call('PATCH', `${root}/${id}`, { state: film, expectedVersion: 2 })).status).toBe(404);
    const invalid = structuredClone(film); invalid.scenes[0]!.cues[0]!.changes[0]!.elementId = 'missing';
    expect((await owner.call('PATCH', `${root}/${id}`, { state: invalid, expectedVersion: 2 })).status).toBe(422);
    // Opt-in privacy leaves the established default of existing types intact.
    const slides = await owner.call('POST', `/host/openwop-app/slides/orgs/${orgId}/canvases`, { name: 'Existing type' });
    expect(slides.status).toBe(201); expect(slides.body.ownerSubject).toBeUndefined();
    const config = getToggleDefault('films')!; await saveConfig({ ...config, status: 'off' }, 'test');
    expect((await owner.call('GET', `${root}/${id}/presenter`)).status).toBe(404); // disabled features conceal their resources
  }, 60_000);
});


describe('revision-bound private rehearsal takes', () => {
  it('saves a new private first-version take, retries idempotently, and refuses stale sources or another recorder', async () => {
    await saveConfig({ ...getToggleDefault('films')!, status: 'on' }, 'test');
    const tenant = 'org:film-timing'; const owner = await login(tenant, 'timing-owner');
    const org = await owner.call('POST', '/host/openwop-app/orgs', { name: 'Rehearsal' }); const orgId = org.body.orgId!;
    const root = `/host/openwop-app/films/orgs/${orgId}/canvases`;
    const created = await owner.call('POST', root, { name: 'Rehearsal story' }); const canvasId = created.body.canvasId!;
    const projected = await owner.call('GET', `${root}/${canvasId}/presenter`); expect(projected.status).toBe(200);
    const film = projected.body.film!, revision = String(projected.body.version);
    const performance: FilmPerformance = { version: 1, filmHash: await filmTimingHash(film), durationMs: 1000, events: [performanceEvent(film, { step: 0, progress: 1, blank: false }, 0), performanceEvent(film, { step: 1, progress: 0, blank: false }, 500)] };
    const endpoint = `${root}/${canvasId}/performances?revision=${revision}`;
    const body = { requestId: randomUUID(), name: 'First rehearsal', performance };
    // Documents is a storage primitive, not a new runtime lock on live films.
    await saveConfig({ ...getToggleDefault('documents')!, status: 'off' }, 'test');
    const saved = await owner.call('POST', endpoint, body); expect(saved.status).toBe(201);
    await saveConfig({ ...getToggleDefault('documents')!, status: 'on' }, 'test');
    expect((await owner.call('POST', endpoint, body)).body.id).toBe(saved.body.id);
    expect((await owner.call('GET', endpoint)).body.takes).toEqual([expect.objectContaining({ id: saved.body.id })]);
    const sameIdDifferentTake = await owner.call('POST', endpoint, { ...body, performance: { ...performance, durationMs: 2000 } }); expect(sameIdDifferentTake.status).toBe(409);
    const second = await owner.call('POST', endpoint, { ...body, requestId: randomUUID(), name: 'Second rehearsal' }); expect(second.body.id).not.toBe(saved.body.id);
    expect((await owner.call('GET', endpoint)).body.takes).toHaveLength(2);
    const id = saved.body.id!;
    const original = await getVersion(tenant, orgId, id, `${id}:1`); expect(original).not.toBeNull();
    await addVersion(tenant, orgId, id, { content: '{}', baseVersionId: original!.versionId, producedBy: { kind: 'user', id: owner.userId } });
    expect((await owner.call('GET', `${root}/${canvasId}/performances/${id}?revision=${revision}`)).body.performance).toEqual(performance);
    const other = await login(tenant, 'timing-other'); await createMember({ tenantId: tenant, orgId, subject: other.userId, displayName: 'Editor', roles: ['editor'] });
    expect((await other.call('GET', endpoint)).status).toBe(404);
    expect((await other.call('POST', endpoint, { ...body, requestId: randomUUID() })).status).toBe(404);
    const changed = structuredClone(film); changed.title = 'New visual revision';
    expect((await owner.call('PATCH', `${root}/${canvasId}`, { state: changed, expectedVersion: Number(revision) })).status).toBe(200);
    expect((await owner.call('GET', endpoint)).status).toBe(409);
    expect((await owner.call('GET', `${root}/${canvasId}/performances?revision=${Number(revision) + 1}`)).body.takes).toEqual([]);
  }, 60_000);
});

describe('reviewed automatic film playback', () => {
  // ADR 1211 D5.1 — a film everyone in the organization may open can hold a private project's image.
  it('the presenter and an approved playback give an image address only to someone who can open the image', async () => {
    const { filmPlaybackHash } = await import('../../../contracts/filmPlayback.js');
    for (const id of ['films', 'documents', 'projects']) await saveConfig({ ...getToggleDefault(id)!, status: 'on' }, 'test');
    const tenant = 'org:film-images'; const owner = await login(tenant, 'image-owner');
    const orgId = (await owner.call('POST', '/host/openwop-app/orgs', { name: 'Image client' })).body.orgId!;
    const seat = async (name: string) => { const who = await login(tenant, name); await createMember({ tenantId: tenant, orgId, subject: who.userId, displayName: name, roles: ['viewer'] }); return who; };
    const inside = await seat('image-inside'), outside = await seat('image-outside');
    const shared = (await createProject(tenant, orgId, { name: 'Open' }, owner.userId)).id, hidden = (await createProject(tenant, orgId, { name: 'Private' }, owner.userId)).id;
    await addProjectMember(tenant, hidden, `user:${inside.userId}`, 'observer');
    await setProjectVisibility(tenant, hidden, 'private'); invalidatePrivateProjects(tenant);
    const image = async (name: string, projectId?: string) => (await createAsset({ tenantId: tenant, orgId, name, contentType: 'image/png', sizeBytes: 10, storageRef: 'mem://x', serveToken: `tok-${name}`, uploadedBy: owner.userId, ...(projectId ? { ownerSubject: { kind: 'project' as const, id: projectId } } : {}) })).assetId;
    const open = await image('open'), secret = await image('secret', hidden);
    const film = blankFilm('Pictures');
    for (const [id, assetId] of [['picture-open', open], ['picture-secret', secret]] as const) film.scenes[0]!.elements.push({ id, kind: 'image', assetId, alt: 'A picture', width: 0.2, height: 0.2, initial: { x: 0.1, y: 0.1, opacity: 1, scale: 1 } });
    const canvas = await createCanvasForTenant(tenant, { canvasTypeId: 'canvas.film', ownerSubject: { kind: 'project', id: shared }, initialState: film as unknown as Record<string, unknown> });
    const root = `/host/openwop-app/films/orgs/${orgId}/canvases/${canvas.canvasId}`;
    const performance: FilmPerformance = { version: 1, filmHash: await filmTimingHash(film), durationMs: 1000, events: [performanceEvent(film, { step: 0, progress: 1, blank: false }, 0)] };
    const take = await owner.call('POST', `${root}/performances?revision=1`, { requestId: randomUUID(), name: 'Take', performance }); expect(take.status, JSON.stringify(take.body)).toBe(201);
    const made = await owner.call('POST', `${root}/performances/playbacks?revision=1`, { requestId: randomUUID(), takeId: take.body.id!, reviewed: true, reviewHash: await filmPlaybackHash(film, null) }); expect(made.status, JSON.stringify(made.body)).toBe(201);
    const images = async (who: typeof owner, path: string) => { const r = await who.call('GET', path); expect(r.status, JSON.stringify(r.body)).toBe(200); const b = r.body as unknown as { assetUrls: Record<string, string>; missingMedia?: number }; return { ids: Object.keys(b.assetUrls).sort(), missing: b.missingMedia }; };
    const both = [open, secret].sort();
    expect(await images(outside, `${root}/presenter`)).toEqual({ ids: [open], missing: undefined });
    expect(await images(inside, `${root}/presenter`)).toEqual({ ids: both, missing: undefined });
    const playback = `${root}/performances/playbacks/${made.body.id!}?revision=1`;
    expect(await images(outside, playback)).toEqual({ ids: [open], missing: 1 });
    expect(await images(inside, playback)).toEqual({ ids: both, missing: 0 });
  }, 60_000);

  it('copies only a caller-owned saved take, preserves its source and grants no extra source authority', async () => {
    const { filmPlaybackHash } = await import('../../../contracts/filmPlayback.js');
    const { getCanvasForTenant } = await import('../src/host/canvasSurface.js');
    for (const id of ['films', 'documents', 'projects']) await saveConfig({ ...getToggleDefault(id)!, status: 'on' }, 'test');
    const tenant = 'org:film-playbacks'; const owner = await login(tenant, 'playback-owner');
    const org = await owner.call('POST', '/host/openwop-app/orgs', { name: 'Playback client' }); const orgId = org.body.orgId!;
    const project = await owner.call('POST', '/host/openwop-app/projects', { orgId, name: 'Open client project' }); expect(project.status).toBe(201);
    const film = blankFilm('Reviewed story'); film.scenes[0]!.notes = 'PRIVATE-APPROVAL-NOTES';
    const canvas = await createCanvasForTenant(tenant, { canvasTypeId: 'canvas.film', ownerSubject: { kind: 'project', id: project.body.id! }, initialState: film as unknown as Record<string, unknown> });
    const root = `/host/openwop-app/films/orgs/${orgId}/canvases/${canvas.canvasId}`;
    const endpoint = `${root}/performances?revision=1`, approvals = `${root}/performances/playbacks?revision=1`;
    const performance: FilmPerformance = { version: 1, filmHash: await filmTimingHash(film), durationMs: 4000, events: [
      performanceEvent(film, { step: 0, progress: 1, blank: false }, 0), performanceEvent(film, { step: 1, progress: 0, blank: false }, 2000),
      performanceEvent(film, { step: 1, progress: .5, blank: true }, 2250), performanceEvent(film, { step: 0, progress: 1, blank: false }, 3000),
    ] };
    const take = await owner.call('POST', endpoint, { requestId: randomUUID(), name: 'PRIVATE-APPROVAL-TAKE', performance }); expect(take.status).toBe(201);
    const body = { requestId: randomUUID(), takeId: take.body.id!, reviewed: true, reviewHash: await filmPlaybackHash(film, null) };
    expect((await owner.call('POST', approvals, { ...body, reviewed: false })).status).toBe(400);
    expect((await owner.call('POST', approvals, { ...body, reviewHash: 'a'.repeat(64) })).status).toBe(409);
    expect((await owner.call('POST', approvals, { ...body, performance })).status).toBe(400);
    const made = await owner.call('POST', approvals, body); expect(made.status).toBe(201); expect(made.cache).toBe('no-store');
    const id = made.body.id!, playback = `${root}/performances/playbacks/${id}?revision=1`;
    expect((await owner.call('POST', approvals, body)).body.id).toBe(id);
    const secondTake = await owner.call('POST', endpoint, { requestId: randomUUID(), name: 'Other private timing', performance });
    expect((await owner.call('POST', approvals, { ...body, takeId: secondTake.body.id })).status).toBe(409);
    expect((await getCanvasForTenant(tenant, canvas.canvasId))!.version).toBe(1);
    expect((await owner.call('GET', `${root}/performances/${take.body.id}?revision=1`)).body.performance).toEqual(performance);
    const original = await getVersion(tenant, orgId, id, `${id}:1`); expect(original).not.toBeNull();
    expect((await getDocument(tenant, orgId, id))!.title).toBe('Approved film playback');
    expect(JSON.parse(original!.content)).not.toHaveProperty('film');
    expect(original!.content).not.toContain('Reviewed story');
    expect(original!.content).not.toContain('PRIVATE-APPROVAL-NOTES');
    await addVersion(tenant, orgId, id, { content: '{}', baseVersionId: original!.versionId, producedBy: { kind: 'user', id: owner.userId } });
    const reader = await login(tenant, 'playback-reader'); await createMember({ tenantId: tenant, orgId, subject: reader.userId, displayName: 'Reader', roles: ['viewer'] });
    const audience = await reader.call('GET', playback); expect(audience.status).toBe(200); expect(audience.cache).toBe('no-store');
    expect(audience.body.performance).toEqual(performance);
    expect(Object.keys(audience.body).sort()).toEqual(['appearance', 'assetUrls', 'createdAt', 'film', 'id', 'missingMedia', 'performance', 'revision']);
    expect(JSON.stringify(audience.body)).not.toContain('PRIVATE-APPROVAL'); expect(JSON.stringify(audience.body)).not.toContain(take.body.id);
    expect((await reader.call('GET', `${root}/performances/${take.body.id}?revision=1`)).status).toBe(404);
    expect((await reader.call('GET', approvals)).body).toEqual({ playbacks: [], next: null });
    expect((await reader.call('POST', approvals, body)).status).toBe(403);
    const editor = await login(tenant, 'playback-editor'); await createMember({ tenantId: tenant, orgId, subject: editor.userId, displayName: 'Editor', roles: ['editor'] });
    expect((await editor.call('POST', approvals, { ...body, requestId: randomUUID() })).status).toBe(404);
    const foreign = await login('org:foreign-playback', 'foreign-playback-reader'); expect((await foreign.call('GET', playback)).status).toBe(404);
    expect((await fetch(base + playback)).status).toBe(401);
    expect((await owner.call('GET', approvals)).body).toMatchObject({ playbacks: [{ id }] });
    // Current private project membership, not an old approval link, is authority.
    expect((await owner.call('PATCH', `/host/openwop-app/projects/${project.body.id}/visibility`, { visibility: 'private' })).status).toBe(200);
    expect((await reader.call('GET', playback)).status).toBe(404);
    expect((await owner.call('GET', playback)).status).toBe(200);
    const changed = structuredClone(film); changed.title = 'New source revision';
    expect((await owner.call('PATCH', root, { state: changed, expectedVersion: 1 })).status).toBe(200);
    expect((await owner.call('GET', playback)).status).toBe(409);
  }, 60_000);
});
