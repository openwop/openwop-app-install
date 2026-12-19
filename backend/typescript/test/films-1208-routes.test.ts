import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FilmSpec } from '../../../contracts/films.js';
import { createApp } from '../src/index.js';
import { saveConfig } from '../src/host/featureToggles/service.js';
import { getToggleDefault } from '../src/host/featureToggles/registry.js';
import { createCanvasForTenant } from '../src/host/canvasSurface.js';
import { getSetCookies } from './headerCookies.js';
import { LADDER, ladderFilm } from './support/filmSceneTestRegistry.js';

/**
 * ADR 1208 P1 (review M5): the HTTP routes, not just the function, are strict on
 * write and tolerant on read. The install registry is replaced by one test renderer,
 * so a route that forgot the registry would refuse the KNOWN renderer too, and a
 * route that read strictly would refuse the UNKNOWN one.
 */
vi.mock('../src/features/filmSceneRegistry.js', async (importOriginal) => {
  const fixture = await import('./support/filmSceneTestRegistry.js');
  return { ...await importOriginal<typeof import('../src/features/filmSceneRegistry.js')>(), installFilmRegistry: () => fixture.TEST_REGISTRY };
});

let server: http.Server, base: string;
beforeAll(async () => {
  process.env.OPENWOP_STORAGE_DSN = 'memory://';
  process.env.OPENWOP_SESSION_SECRET = 'films-1208-test-session-secret-at-least-32-chars';
  process.env.OPENWOP_TEST_AUTH_ENABLED = 'true';
  const app = await createApp({ port: 0, storageDsn: 'memory://', serviceName: 'films-1208-test', serviceVersion: '0.0.1', enableConsoleTracer: false });
  await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; resolve(); }); });
  await saveConfig({ ...getToggleDefault('films')!, status: 'on' }, 'test');
}, 60_000);
afterAll(async () => { if (server) await new Promise<void>(resolve => server.close(() => resolve())); });

interface Reply { canvasId?: string; orgId?: string; version?: number; user?: { userId: string }; film?: FilmSpec; error?: string; details?: { errors?: { path: string; message: string }[] } }
async function login(tenantId: string, name: string) {
  let cookie = '';
  async function call(method: string, path: string, body?: unknown) {
    const response = await fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    for (const set of getSetCookies(response.headers)) { const match = /(__session=[^;]+)/.exec(set); if (match) cookie = match[1]!; }
    return { status: response.status, body: await response.json() as Reply };
  }
  const user = await call('POST', '/host/openwop-app/test/login', { email: `${name}@films1208.test`, tenantId });
  expect(user.status).toBe(201);
  return { call, userId: user.body.user!.userId };
}

describe('ADR 1208 P1: strict writes, tolerant reads, over HTTP', () => {
  it('save is strict against the install registry', async () => {
    const tenant = 'org:films-1208-save'; const owner = await login(tenant, 'save-owner');
    const orgId = (await owner.call('POST', '/host/openwop-app/orgs', { name: 'Scenes' })).body.orgId!;
    const root = `/host/openwop-app/films/orgs/${orgId}/canvases`;
    const id = (await owner.call('POST', root, { name: 'Ladder' })).body.canvasId!;
    const unknown = await owner.call('PATCH', `${root}/${id}`, { state: ladderFilm('test.removed@1'), expectedVersion: 1 });
    expect(unknown.status).toBe(422);
    expect(JSON.stringify(unknown.body)).toContain('Unknown scene renderer.');
    const badParams = await owner.call('PATCH', `${root}/${id}`, { state: ladderFilm(LADDER.id, { rungs: 0 }), expectedVersion: 1 });
    expect(badParams.status).toBe(422);
    expect(JSON.stringify(badParams.body)).toContain('ladder.params.rungs');
    const known = await owner.call('PATCH', `${root}/${id}`, { state: ladderFilm(), expectedVersion: 1 });
    expect(known.status).toBe(200);
  }, 60_000);

  it('presenter and audience tolerate only an unknown renderer id', async () => {
    const tenant = 'org:films-1208-read'; const owner = await login(tenant, 'read-owner');
    const orgId = (await owner.call('POST', '/host/openwop-app/orgs', { name: 'Scenes' })).body.orgId!;
    const root = `/host/openwop-app/films/orgs/${orgId}/canvases`;
    const store = async (film: FilmSpec) => (await createCanvasForTenant(tenant, { orgId, canvasTypeId: 'canvas.film', ownerSubject: { kind: 'user', id: owner.userId }, initialState: film as unknown as Record<string, unknown> })).canvasId;
    const removed = await store(ladderFilm('test.removed@1'));
    for (const projection of ['presenter', 'audience']) {
      const reply = await owner.call('GET', `${root}/${removed}/${projection}`);
      expect(reply.status, projection).toBe(200);
      expect(reply.body.film!.scenes[1]!.elements[1]).toMatchObject({ kind: 'scene', renderer: 'test.removed@1', alt: 'A ladder that climbs three rungs' });
    }
    const invalid = await store(ladderFilm(LADDER.id, { rungs: 0 }));
    for (const projection of ['presenter', 'audience']) {
      const reply = await owner.call('GET', `${root}/${invalid}/${projection}`);
      expect(reply.status, projection).toBe(422);
      expect(reply.body.details!.errors).toEqual([{ path: 'ladder.params.rungs', message: 'Number is outside its limits.' }]);
    }
  }, 60_000);
});
