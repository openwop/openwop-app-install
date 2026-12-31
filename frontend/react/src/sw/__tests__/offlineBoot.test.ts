/**
 * ADR 0873 D3 (boot registration) and D8 (sign-out purge), page side.
 *
 * Sabotage (wave 51 probes): dropping the native-shell or empty-table guard, a scope
 * other than SW_SCOPE, an undefined build constant reading true, an unfiltered purge,
 * a purge that throws on blocked storage, or running the purge AFTER signOut's
 * Firebase-unconfigured early return each red one case.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SW_SCOPE, SW_URL } from '../swUrl.js';
import { buildHasOfflineTable, registerOfflineWorkerAtBoot } from '../bootRegistration.js';
import { OFFLINE_CACHE_PREFIX, purgeOfflineCaches } from '../offlineCaches.js';
import { signOut } from '../../auth/firebase.js';
import { clearLastKnownEntitlements, recordEntitlementAnswer } from '../../featureToggles/lastKnownEntitlement.js';
import { sweepPersonalStorage } from '../../platform/storage.js';
import { discardQueuedWrite, flushQueuedWrites, queuedWrites, retryQueuedWrite, sendOrQueue } from '../writeQueue.js';

const nativeBridge = vi.hoisted(() => ({ native: false }));
vi.mock('../../native/nativeBridge.js', () => ({ isNativeShell: () => nativeBridge.native }));

function stubServiceWorker() {
  const register = vi.fn(async () => ({}));
  Object.defineProperty(navigator, 'serviceWorker', { value: { register }, configurable: true });
  return register;
}

afterEach(() => {
  nativeBridge.native = false;
  Reflect.deleteProperty(navigator, 'serviceWorker');
  vi.unstubAllGlobals();
});

describe('ADR 0873 D3 — boot registration', () => {
  it('outside a build, the offline-table constant reads false', () => {
    expect(buildHasOfflineTable()).toBe(false);
  });

  it('an empty table registers nothing (push keeps registering on demand)', () => {
    const register = stubServiceWorker();
    registerOfflineWorkerAtBoot(false);
    expect(register).not.toHaveBeenCalled();
  });

  it('a non-empty table registers the ONE URL at the ONE scope', () => {
    const register = stubServiceWorker();
    registerOfflineWorkerAtBoot(true);
    expect(register).toHaveBeenCalledWith(SW_URL, { scope: SW_SCOPE });
  });

  it('never registers under the native shell', () => {
    nativeBridge.native = true;
    const register = stubServiceWorker();
    registerOfflineWorkerAtBoot(true);
    expect(register).not.toHaveBeenCalled();
  });
});

describe('ADR 0873 D8 — purgeOfflineCaches', () => {
  it('deletes only the offline caches', async () => {
    const names = [`${OFFLINE_CACHE_PREFIX}shell-v1`, `${OFFLINE_CACHE_PREFIX}meta`, 'other'];
    const deleted: string[] = [];
    vi.stubGlobal('caches', { keys: async () => names, delete: async (n: string) => { deleted.push(n); return true; } });
    await purgeOfflineCaches();
    expect(deleted.sort()).toEqual([`${OFFLINE_CACHE_PREFIX}meta`, `${OFFLINE_CACHE_PREFIX}shell-v1`]);
  });

  it('never throws when storage is blocked', async () => {
    vi.stubGlobal('caches', { keys: async () => { throw new Error('SecurityError'); }, delete: async () => true });
    await expect(purgeOfflineCaches()).resolves.toBeUndefined();
  });

  it('signOut() runs the purge, even when Firebase is not configured', async () => {
    const deleted: string[] = [];
    vi.stubGlobal('caches', { keys: async () => [`${OFFLINE_CACHE_PREFIX}shell-v1`], delete: async (n: string) => { deleted.push(n); return true; } });
    await signOut();
    expect(deleted).toEqual([`${OFFLINE_CACHE_PREFIX}shell-v1`]);
  });
});

/** Red when: an offline write is lost or sent under another key; a later write overtakes an
 *  earlier one; a temporary failure drops or refuses a write; a refusal blocks other work or
 *  disappears; another person's or workspace's writes are shown or sent; sign-out keeps them. */
describe('ADR 0873 D14 — writes queued offline', () => {
  const offline = { navigations: ['/dock'], entitlement: 'last-known' as const, queue: [{ method: 'POST' as const, route: '/host/openwop-app/dock/:id/counts' }] };
  const write = (id: string, n: number) => sendOrQueue(offline, { method: 'POST', path: `/host/openwop-app/dock/${id}/counts`, body: { n }, label: `Count ${n}` });
  const online = (userId = 'u1', tenantId = 't1') => recordEntitlementAnswer({ userId, tenantId }, ['dock'], []);
  type Sent = { path: string; n: number; key: string };
  let sent: Sent[] = [];
  let answer: (s: Sent) => Response = () => new Response('{}', { status: 201 });
  let network = false;

  beforeEach(() => {
    localStorage.clear(); sent = []; network = false; answer = () => new Response('{}', { status: 201 });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const s = { path: new URL(url, 'http://x').pathname, n: (JSON.parse(String(init.body)) as { n: number }).n, key: (init.headers as Record<string, string>)['idempotency-key']! };
      sent.push(s);
      if (!network) throw new TypeError('Failed to fetch');
      return answer(s);
    }));
    online();
  });
  afterEach(() => localStorage.clear());

  it('keeps a write with no network and sends it later, in order, under the key it first used', async () => {
    expect(await write('a', 1)).toEqual({ state: 'queued' });
    expect(await write('b', 2)).toEqual({ state: 'queued' });
    await flushQueuedWrites();
    const firstKey = sent[0]!.key;
    expect(firstKey).toMatch(/^q\.[0-9a-f]{16}\.[A-Za-z0-9-]{36}$/);
    sent = []; network = true;
    await flushQueuedWrites();
    expect(sent.map((s) => s.n)).toEqual([1, 2]);
    expect(sent[0]!.key).toBe(firstKey);
    expect(await queuedWrites()).toEqual([]);
    const now = await write('a', 3);
    expect(now.state === 'sent' && now.response.status).toBe(201);
  });

  it('waits on a temporary failure, and keeps a refusal without holding up other work', async () => {
    await write('a', 1); await write('a', 2); await write('b', 3);
    await flushQueuedWrites();
    network = true; sent = [];
    for (const [status, body] of [[503, {}], [429, {}], [401, {}], [409, { error: 'idempotency_in_flight', message: 'x' }], [409, { error: 'conflict', message: 'x', details: { reason: 'queued_write_owner' } }]] as const) {
      answer = () => new Response(JSON.stringify(body), { status });
      await flushQueuedWrites();
    }
    expect(sent.map((s) => s.n), 'each stops at the first').toEqual([1, 1, 1, 1, 1]);
    expect((await queuedWrites()).every((w) => w.refused === undefined)).toBe(true);

    sent = [];
    answer = (s) => (s.n === 1 ? new Response(JSON.stringify({ error: 'conflict', message: 'This delivery is closed.' }), { status: 409 }) : new Response('{}', { status: 201 }));
    await flushQueuedWrites();
    expect(sent.map((s) => s.n), 'the second count for the same delivery waits').toEqual([1, 3]);
    const left = await queuedWrites();
    expect(left.map((w) => [w.label, w.refused])).toEqual([['Count 1', 'This delivery is closed.'], ['Count 2', undefined]]);
    discardQueuedWrite(left[0]!.id);
    answer = () => new Response('{}', { status: 201 });
    await flushQueuedWrites();
    expect(await queuedWrites()).toEqual([]);
  });

  it('retries a refused write when asked', async () => {
    await write('a', 1); await flushQueuedWrites();
    network = true; answer = () => new Response(JSON.stringify({ error: 'validation_error', message: 'No.' }), { status: 400 });
    await flushQueuedWrites();
    answer = () => new Response('{}', { status: 201 });
    await flushQueuedWrites();
    const [w] = await queuedWrites();
    expect(w!.refused, 'not retried by itself').toBe('No.');
    await retryQueuedWrite(w!.id);
    expect(await queuedWrites()).toEqual([]);
  });

  it('shows and sends only the current person\'s writes in the current workspace', async () => {
    await write('a', 1); await flushQueuedWrites();
    network = true; sent = [];
    for (const [u, t] of [['u2', 't1'], ['u1', 't2']] as const) {
      online(u, t);
      await flushQueuedWrites();
      expect(await queuedWrites()).toEqual([]);
    }
    expect(sent).toEqual([]);
    online();
    await flushQueuedWrites();
    expect(sent.map((s) => s.n)).toEqual([1]);
  });

  it('a request on its way when the person signs out is not kept', async () => {
    let fail = (): void => undefined;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((_, reject) => { fail = () => reject(new TypeError('Failed to fetch')); })));
    const outcome = write('a', 1).then((o) => o.state, (e: Error) => e.message);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
    clearLastKnownEntitlements(); sweepPersonalStorage();
    fail();
    expect(await outcome).toBe('Failed to fetch');
    online();
    expect(await queuedWrites()).toEqual([]);
  });

  it('a sign-out removes them, and nobody known means the network error stands', async () => {
    await write('a', 1);
    expect(await queuedWrites()).toHaveLength(1);
    sweepPersonalStorage();
    expect(await queuedWrites()).toEqual([]);
    localStorage.clear();
    await expect(write('a', 2)).rejects.toThrow('Failed to fetch');
    await expect(sendOrQueue(offline, { method: 'POST', path: '/host/openwop-app/dock/a/other', body: {}, label: 'x' })).rejects.toThrow(/not in this feature's offline.queue/);
  });
});
