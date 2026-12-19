/**
 * ADR 1148 correction: the REAL Firebase publisher and config token/event/header
 * owner, with SDK promises controlled. No new token store or fake publication
 * algorithm. Source only: these causal cases have not been executed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
type SdkUser = { uid: string; getIdToken(force?: boolean): Promise<string> };
const sdk = vi.hoisted(() => ({
  auth: { currentUser: null as SdkUser | null },
  listener: null as ((user: SdkUser | null) => Promise<void>) | null,
}));
vi.mock('@firebase/app', () => ({ initializeApp: () => ({}) }));
vi.mock('@firebase/auth', () => ({
  getAuth: () => sdk.auth,
  onIdTokenChanged: (_auth: unknown, listener: (user: SdkUser | null) => Promise<void>) => {
    sdk.listener = listener; return () => {};
  },
}));
vi.mock('../../client/entitlementRefresh.js', () => ({ noteRequestStatus: vi.fn() }));
vi.mock('../../client/sessionRefusal.js', () => ({ noteSessionRefusal: vi.fn() }));
let config: typeof import('../../client/config.js');
const held: Array<() => void> = [];
const publications: Promise<unknown>[] = [];
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function user(uid: string, token: string) {
  return { uid, getIdToken: vi.fn<(force?: boolean) => Promise<string>>().mockResolvedValue(token) };
}
function emit(value: SdkUser | null): Promise<void> {
  sdk.auth.currentUser = value;
  if (!sdk.listener) throw new Error('Actual Firebase publisher was not registered');
  const publication = sdk.listener(value);
  publications.push(publication.catch(() => undefined));
  return publication;
}
const expired = () => `e30.${btoa(JSON.stringify({ exp: 1 }))}.signature`;
beforeEach(async () => {
  vi.resetModules(); held.length = 0; publications.length = 0;
  sdk.auth = { currentUser: null }; sdk.listener = null;
  vi.stubEnv('VITE_FIREBASE_API_KEY', 'test-key');
  vi.stubEnv('VITE_FIREBASE_AUTH_DOMAIN', 'example.test');
  vi.stubEnv('VITE_FIREBASE_PROJECT_ID', 'test-project');
  config = await import('../../client/config.js');
  const firebase = await import('../firebase.js');
  expect(await firebase.getCurrentIdToken()).toBeNull(); // Actual existing init path with null SDK user; no network.
  await vi.waitFor(() => expect(sdk.listener).not.toBeNull());
});
afterEach(async () => {
  for (const release of held.splice(0)) release();
  await Promise.all(publications);
  await Promise.resolve();
  vi.restoreAllMocks(); vi.unstubAllEnvs();
});
describe('Firebase existing-owner token continuation generations', () => {
  it.each(['resolve', 'reject'] as const)('held A %s cannot publish A or clear current B; a genuine B token still lands', async (settle) => {
    const a = user('A', 'A-initial'); await emit(a);
    expect(config.authedHeaders().authorization).toBe('Bearer A-initial');
    const old = deferred<string>(); a.getIdToken.mockReturnValueOnce(old.promise);
    held.push(() => old.resolve('cleanup-A'));
    const pendingA = emit(a);
    const b = user('B', 'B-current'); const pendingBToken = deferred<string>();
    b.getIdToken.mockReturnValueOnce(pendingBToken.promise);
    held.push(() => pendingBToken.resolve('cleanup-B'));
    const pendingB = emit(b);
    expect(config.authedHeaders().authorization).not.toBe('Bearer A-initial'); // No A credential while B awaits.
    pendingBToken.resolve('B-current'); await pendingB;
    const eventB = config.getCurrentAuthChangeEvent();
    if (settle === 'resolve') old.resolve('A-late'); else old.reject(new Error('old token failure'));
    await pendingA;
    expect(config.authedHeaders().authorization).toBe('Bearer B-current');
    expect(config.getCurrentAuthChangeEvent()).toBe(eventB);
    expect(a.getIdToken).toHaveBeenCalledTimes(2); expect(b.getIdToken).toHaveBeenCalledTimes(1);
  });
  it('a delayed obsolete SDK delivery cannot replace cached user or retire current B publication', async () => {
    const a = user('A', 'A'); await emit(a);
    const b = user('B', 'B'); const heldB = deferred<string>();
    held.push(() => heldB.resolve('cleanup-B'));
    b.getIdToken.mockReturnValueOnce(heldB.promise);
    const pendingB = emit(b);
    if (!sdk.listener) throw new Error('Missing real publisher');
    await sdk.listener(a); // SDK currentUser remains B: delayed obsolete delivery.
    heldB.resolve('B-current'); await pendingB;
    expect(config.authedHeaders().authorization).toBe('Bearer B-current');
    expect(a.getIdToken).toHaveBeenCalledTimes(1); expect(b.getIdToken).toHaveBeenCalledTimes(1);
  });
  it('SDK sign-out remains current when an old signed-in token resolves', async () => {
    const a = user('A', 'A-initial'); await emit(a);
    const old = deferred<string>(); a.getIdToken.mockReturnValueOnce(old.promise);
    held.push(() => old.resolve('cleanup'));
    const pending = emit(a); await emit(null);
    const signedOut = config.getCurrentAuthChangeEvent();
    old.resolve('A-after-signout'); await pending;
    expect(config.authedHeaders().authorization).not.toBe('Bearer A-after-signout');
    expect(config.getCurrentAuthChangeEvent()).toBe(signedOut);
  });
  it('A to B to the exact same SDK A object does not revive A first generation; fresh A succeeds', async () => {
    const a = user('A', 'A-first'); await emit(a);
    const old = deferred<string>(); a.getIdToken.mockReturnValueOnce(old.promise);
    held.push(() => old.resolve('cleanup'));
    const pending = emit(a); await emit(user('B', 'B'));
    a.getIdToken.mockResolvedValueOnce('A-returned'); await emit(a);
    const returned = config.getCurrentAuthChangeEvent();
    old.resolve('A-old'); await pending;
    expect(config.authedHeaders().authorization).toBe('Bearer A-returned');
    expect(config.getCurrentAuthChangeEvent()).toBe(returned);
    expect(a.getIdToken).toHaveBeenCalledTimes(3);
  });
  it.each(['resolve', 'reject'] as const)('new forced refresh supersedes held SDK emission %s, without a second credential owner', async (settle) => {
    const a = user('A', expired()); await emit(a);
    const emission = deferred<string>(); const refresh = deferred<string>();
    held.push(() => emission.resolve('cleanup-emission'), () => refresh.resolve('cleanup-refresh'));
    a.getIdToken.mockReturnValueOnce(emission.promise).mockReturnValueOnce(refresh.promise);
    const pendingEmission = emit(a);
    // The real sync header path requests refresh from the actual registered SDK owner.
    config.authedHeaders();
    expect(a.getIdToken.mock.calls).toEqual([[], [], [true]]);
    refresh.resolve('A-current-refresh');
    await vi.waitFor(() => expect(config.authedHeaders().authorization).toBe('Bearer A-current-refresh'));
    const current = config.getCurrentAuthChangeEvent();
    if (settle === 'resolve') emission.resolve('A-stale-emission'); else emission.reject(new Error('stale emission failed'));
    await pendingEmission;
    expect(config.authedHeaders().authorization).toBe('Bearer A-current-refresh');
    expect(config.getCurrentAuthChangeEvent()).toBe(current);
  });
  it.each(['resolve', 'reject'] as const)('new demand refresh supersedes held old refresh %s, while current refresh can still publish', async (settle) => {
    let now = 2_000_000; vi.spyOn(Date, 'now').mockImplementation(() => now);
    const a = user('A', expired()); await emit(a);
    const first = deferred<string>(); const second = deferred<string>();
    held.push(() => first.resolve('cleanup-1'), () => second.resolve('cleanup-2'));
    a.getIdToken.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    config.authedHeaders(); now += 16_000; config.authedHeaders();
    expect(a.getIdToken.mock.calls).toEqual([[], [true], [true]]);
    second.resolve('A-latest-refresh');
    await vi.waitFor(() => expect(config.authedHeaders().authorization).toBe('Bearer A-latest-refresh'));
    const latest = config.getCurrentAuthChangeEvent();
    if (settle === 'resolve') first.resolve('A-retired-refresh'); else first.reject(new Error('retired refresh failed'));
    await Promise.resolve(); await Promise.resolve();
    expect(config.authedHeaders().authorization).toBe('Bearer A-latest-refresh');
    expect(config.getCurrentAuthChangeEvent()).toBe(latest);
  });
  it('current token failure clears its own credential; stale-current guards are not constant false', async () => {
    const a = user('A', 'A-good'); await emit(a);
    expect(config.authedHeaders().authorization).toBe('Bearer A-good');
    a.getIdToken.mockRejectedValueOnce(new Error('current token failure'));
    const prior = config.getCurrentAuthChangeEvent(); await emit(a);
    expect(config.authedHeaders().authorization).not.toBe('Bearer A-good');
    expect(config.getCurrentAuthChangeEvent()).not.toBe(prior);
    a.getIdToken.mockResolvedValueOnce('A-recovered'); await emit(a);
    expect(config.authedHeaders().authorization).toBe('Bearer A-recovered');
  });
  it('a current fan-out failure does not erase the token that was actually published', async () => {
    const a = user('A', 'A-published');
    const off = config.onAuthChange(() => { throw new Error('notification'); });
    try {
      // #6214 — a listener failure is contained and logged (never rethrown into the SDK
      // callback), and it must not erase the token that was actually published.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try { await emit(a); } finally { warn.mockRestore(); }
      expect(config.authedHeaders().authorization).toBe('Bearer A-published');
    } finally { off(); }
  });
  it('nested SDK/config reentry retains the real latest publication and event', async () => {
    const a = user('A', 'A'), b = user('B', 'B'); let nested: Promise<void> | undefined;
    let armed = true;
    const off = config.onAuthChange(() => { if (armed) { armed = false; nested = emit(b); } });
    try {
      await emit(a); await nested;
      expect(config.authedHeaders().authorization).toBe('Bearer B');
      const current = config.getCurrentAuthChangeEvent();
      expect(current.reason).toBe('token');
      await Promise.resolve();
      expect(config.getCurrentAuthChangeEvent()).toBe(current);
    } finally { off(); }
  });
});
