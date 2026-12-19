/**
 * ADR 1148 R1: existing notification-store lifetime, real store/config/root,
 * controlled REST/SSE and native-exit/desktop leaves. Root teardown is not browser unload or whole voice/chat disposal.
 */
import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Notification, NotificationPreferences } from '../types.js';
import type { NotificationStreamHandlers } from '../notificationsClient.js';

const net = vi.hoisted(() => ({
  list: vi.fn<typeof import('../notificationsClient.js')['listNotifications']>(),
  subscribe: vi.fn<(handlers: NotificationStreamHandlers) => () => void>(),
  prefsRead: vi.fn<() => Promise<NotificationPreferences>>(),
  prefsWrite: vi.fn<(prefs: NotificationPreferences) => Promise<NotificationPreferences>>(),
  desktop: vi.fn<(details: unknown) => Promise<void>>(),
  badge: vi.fn<(count: number) => void>(),
  exit: vi.fn<typeof import('../../auth/reloadIntoSession.js')['reloadIntoSession']>(),
}));
vi.mock('../notificationsClient.js', () => ({
  listNotifications: net.list, subscribeToNotifications: net.subscribe,
  getPreferences: net.prefsRead, putPreferences: net.prefsWrite,
  archiveNotification: vi.fn(), deleteNotification: vi.fn(),
  markAllNotificationsRead: vi.fn(), markNotificationRead: vi.fn(),
  markNotificationUnread: vi.fn(), archiveReadNotifications: vi.fn(), bulkReadNotifications: vi.fn(),
}));
vi.mock('../../native/nativeBridge.js', () => ({
  isNativeShell: () => true, nativeNotify: net.desktop,
  setNativeBadgeCount: net.badge, onNativeNotificationActivated: () => () => {},
}));
vi.mock('../../auth/reloadIntoSession.js', () => ({ reloadIntoSession: net.exit }));
vi.mock('../../client/entitlementRefresh.js', () => ({ noteRequestStatus: vi.fn() }));
vi.mock('../../client/sessionRefusal.js', () => ({ noteSessionRefusal: vi.fn() }));
vi.unmock('../notificationStore.js');
vi.unmock('../../client/workspaceClient.js');
vi.unmock('../../client/config.js');
vi.unmock('../../ui/announce.js');

type Stream = { handlers: NotificationStreamHandlers; cleanup: Mock<() => void>; live: boolean };
let store: typeof import('../notificationStore.js')['useNotificationStore'];
let announcer: typeof import('../../ui/announce.js');
let signals: typeof import('../signalBus.js');
let streams: Stream[];
let subscriptionHook: ((entry: Stream) => void) | null;
let cleanupHook: ((entry: Stream) => void) | null;
let operations: Promise<unknown>[];
let releases: Array<() => void>;
let disposers: Array<() => void>;
const state = () => store.getState();
const row = (id: string, type = 'system.alert'): Notification => ({
  notificationId: id, type, priority: 'high', status: 'unread',
  title: id, message: 'lifetime fixture', createdAt: '2026-11-20T00:00:00.000Z',
});
function tracked<T>(promise: Promise<T>): Promise<T> {
  operations.push(promise.catch(() => undefined)); return promise;
}
function heldList() {
  let resolve!: (value: readonly Notification[]) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<readonly Notification[]>((yes, no) => { resolve = yes; reject = no; });
  releases.push(() => resolve([]));
  net.list.mockReturnValueOnce(promise);
  return { resolve, reject };
}
function stream(index = 0): Stream {
  const entry = streams[index];
  if (!entry) throw new Error('Actual notification subscription was not entered');
  return entry;
}
function liveCount(): number { return streams.filter((entry) => entry.live).length; }
async function connected(id = 'initial'): Promise<Stream> {
  net.list.mockResolvedValueOnce([row(id)]);
  await tracked(state().connect());
  expect(state()).toMatchObject({ connectionStatus: 'connected', loading: false });
  expect(state().notifications.map((n) => n.notificationId)).toEqual([id]);
  expect(net.list).toHaveBeenLastCalledWith({ limit: 100, includeArchived: true });
  expect(liveCount()).toBe(1);
  return stream(streams.length - 1);
}
beforeEach(async () => {
  cleanup(); vi.resetModules();
  streams = []; operations = []; releases = []; disposers = [];
  subscriptionHook = null; cleanupHook = null;
  // Own only this fixture's preference bootstrap keys, not other app storage.
  localStorage.removeItem('openwop:notification-prefs:v1');
  localStorage.removeItem('openwop:notification-prefs-dirty:v1');
  net.list.mockReset().mockImplementation(async () => { throw new Error('Unadmitted notification list request'); });
  net.subscribe.mockReset().mockImplementation((handlers) => {
    const entry: Stream = {
      handlers, live: true,
      cleanup: vi.fn(() => { entry.live = false; cleanupHook?.(entry); }),
    };
    streams.push(entry); subscriptionHook?.(entry);
    return entry.cleanup;
  });
  const { defaultPreferences } = await import('../types.js');
  net.prefsRead.mockReset().mockResolvedValue(defaultPreferences());
  net.prefsWrite.mockReset().mockImplementation(async (prefs) => prefs);
  net.desktop.mockReset().mockResolvedValue(undefined); net.badge.mockReset();
  net.exit.mockReset();
  ({ useNotificationStore: store } = await import('../notificationStore.js'));
  announcer = await import('../../ui/announce.js');
  signals = await import('../signalBus.js');
});
afterEach(async () => {
  cleanup();
  for (const off of disposers.splice(0)) off();
  cleanupHook = null; subscriptionHook = null;
  state().disconnect();
  for (const release of releases) release();
  await Promise.all(operations);
  // Only task-owned mocked handles; prevent a failing probe leaking its fixture.
  for (const entry of streams) if (entry.live) entry.cleanup();
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('notification lifetime across workspace document recovery', () => {
  // The workspace-document-recovery case (Codex 945913dba6) needed WorkspaceRecoveryBoundary,
  // which did not land: main's D2a reloads after a server-completed switch instead (ADR 1148 §7.1).
  it.each(['resolve', 'reject'] as const)('held refresh %s cannot overwrite a new connection or its cleanup handle', async (result) => {
    const first = await connected('A');
    const held = heldList(); const refresh = tracked(state().refresh());
    state().disconnect();
    const second = await connected('B');
    expect(first.cleanup).toHaveBeenCalledTimes(1);
    const current = state();
    if (result === 'resolve') held.resolve([row('old-A')]); else held.reject(new Error('old-A-error'));
    await refresh;
    expect(state()).toBe(current);
    expect(state()._sseCleanup).toBe(current._sseCleanup);
    expect(net.list).toHaveBeenCalledTimes(3); expect(net.subscribe).toHaveBeenCalledTimes(2);
    expect(liveCount()).toBe(1); expect(second.cleanup).not.toHaveBeenCalled();
    second.handlers.onNotification(row('B-live'));
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['B-live', 'B']);
    state().disconnect();
    expect(second.cleanup).toHaveBeenCalledTimes(1); expect(liveCount()).toBe(0);
  });

  it('current stream callbacks work, while callbacks from the disconnected stream cannot publish or refresh', async () => {
    const first = await connected('seed');
    const hint = vi.fn(); disposers.push(signals.subscribeReviewSignal(hint));
    const beforeAnnouncement = { ...announcer.currentAnnouncements() };
    first.handlers.onNotification(row('current-row'));
    expect(state().unreadCount).toBe(2); expect(net.desktop).toHaveBeenCalledTimes(1);
    expect(announcer.currentAnnouncements()).not.toEqual(beforeAnnouncement);
    first.handlers.onNotification(row('current-hint', 'review.updated'));
    expect(hint).toHaveBeenCalledTimes(1);
    first.handlers.onError?.(); expect(state().connectionStatus).toBe('error');
    first.handlers.onOpen?.(); expect(state().connectionStatus).toBe('connected'); // first open skips backfill
    net.list.mockResolvedValueOnce([row('backfill')]);
    first.handlers.onOpen?.(); // actual second open backfills the gap
    await waitFor(() => expect(state().notifications.map((n) => n.notificationId)).toEqual(['backfill']));
    expect(net.list).toHaveBeenCalledTimes(2);
    state().disconnect();
    const disconnected = state(); const announcement = { ...announcer.currentAnnouncements() };
    first.handlers.onNotification(row('stale-row'));
    first.handlers.onNotification(row('stale-hint', 'review.updated'));
    first.handlers.onError?.(); first.handlers.onOpen?.();
    document.dispatchEvent(new Event('visibilitychange'));
    expect(state()).toBe(disconnected); expect(announcer.currentAnnouncements()).toEqual(announcement);
    expect(net.desktop).toHaveBeenCalledTimes(1); expect(hint).toHaveBeenCalledTimes(1);
    expect(net.list).toHaveBeenCalledTimes(2); expect(net.subscribe).toHaveBeenCalledTimes(1);
    expect(liveCount()).toBe(0);
  });

  it('a successful current refresh after failed initial hydrate still retries connection', async () => {
    net.list.mockRejectedValueOnce(new Error('initial hydrate failed'));
    await tracked(state().connect());
    expect(state()).toMatchObject({ connectionStatus: 'error', error: 'initial hydrate failed', _sseCleanup: null });
    expect(net.subscribe).not.toHaveBeenCalled();
    const retry = heldList(); const reconnect = heldList();
    const refresh = tracked(state().refresh());
    retry.resolve([row('retry-visible')]); await refresh;
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['retry-visible']);
    expect(state()).toMatchObject({ connectionStatus: 'connecting', loading: true });
    expect(net.list).toHaveBeenCalledTimes(3);
    reconnect.resolve([row('connected-now')]);
    await waitFor(() => expect(net.subscribe).toHaveBeenCalledTimes(1));
    expect(state()).toMatchObject({ connectionStatus: 'connected', error: null, loading: false });
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['connected-now']);
    expect(liveCount()).toBe(1);
  });

  it('a replacement hydrate failure releases the retired stream and still admits current refresh recovery', async () => {
    const old = await connected('A'); old.handlers.onError?.();
    expect(state().connectionStatus).toBe('error'); expect(liveCount()).toBe(1);
    net.list.mockRejectedValueOnce(new Error('replacement hydrate failed'));
    await tracked(state().connect());
    expect(old.cleanup).toHaveBeenCalledTimes(1); expect(liveCount()).toBe(0);
    expect(state()).toMatchObject({ connectionStatus: 'error', error: 'replacement hydrate failed', _sseCleanup: null, loading: false });
    const retry = heldList(); const hydrate = heldList();
    const refresh = tracked(state().refresh()); retry.resolve([row('retry')]); await refresh;
    expect(net.list).toHaveBeenCalledTimes(4);
    hydrate.resolve([row('B')]); await waitFor(() => expect(net.subscribe).toHaveBeenCalledTimes(2));
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['B']);
    expect(liveCount()).toBe(1); expect(stream(1).cleanup).not.toHaveBeenCalled();
  });

  it('a fresh standalone refresh after disconnect reads data without requesting another stream', async () => {
    state().disconnect();
    const read = heldList();
    const refresh = tracked(state().refresh());
    expect(net.list).toHaveBeenCalledTimes(1);
    read.resolve([row('standalone')]); await refresh;
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['standalone']);
    expect(state()).toMatchObject({ connectionStatus: 'disconnected', loading: false, _sseCleanup: null, error: null });
    expect(net.list).toHaveBeenCalledTimes(1); expect(net.subscribe).not.toHaveBeenCalled();
    expect(liveCount()).toBe(0);
  });

  it('current refresh failures still publish an error and a current retry still updates the feed', async () => {
    await connected();
    net.list.mockRejectedValueOnce(new Error('current refresh failed'));
    await tracked(state().refresh());
    expect(state().error).toBe('current refresh failed');
    expect(state().connectionStatus).toBe('connected'); expect(liveCount()).toBe(1);
    net.list.mockResolvedValueOnce([row('recovered')]); await tracked(state().refresh());
    expect(state().error).toBeNull();
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['recovered']);
    expect(net.list).toHaveBeenCalledTimes(3); expect(net.subscribe).toHaveBeenCalledTimes(1);
  });

  it('disconnect reentered from refresh publication prevents the subsequent reconnect', async () => {
    net.list.mockRejectedValueOnce(new Error('initial')); await tracked(state().connect());
    let armed = true; let retired: ReturnType<typeof state> | undefined;
    disposers.push(store.subscribe((next) => {
      if (armed && next.notifications.some((n) => n.notificationId === 'retire-here')) {
        armed = false; state().disconnect(); retired = state();
      }
    }));
    net.list.mockResolvedValueOnce([row('retire-here')]); await tracked(state().refresh());
    expect(armed).toBe(false); expect(state()).toBe(retired);
    expect(state().connectionStatus).toBe('disconnected');
    expect(net.list).toHaveBeenCalledTimes(2); expect(net.subscribe).not.toHaveBeenCalled();
  });

  it('disconnect reentered from connecting publication prevents the first REST dispatch', async () => {
    const admitted = vi.fn(); let armed = true;
    disposers.push(store.subscribe((next) => {
      if (armed && next.connectionStatus === 'connecting') { armed = false; admitted(); state().disconnect(); }
    }));
    await tracked(state().connect());
    expect(admitted).toHaveBeenCalledTimes(1);
    expect(net.list).not.toHaveBeenCalled(); expect(net.subscribe).not.toHaveBeenCalled();
    expect(state()).toMatchObject({ connectionStatus: 'disconnected', loading: false, _sseCleanup: null });
  });

  it('disconnect reentered from hydrate publication prevents later preferences and SSE dispatch', async () => {
    let armed = true;
    disposers.push(store.subscribe((next) => {
      if (armed && next.notifications.some((n) => n.notificationId === 'retire-hydrate')) {
        armed = false; state().disconnect();
      }
    }));
    net.list.mockResolvedValueOnce([row('retire-hydrate')]); await tracked(state().connect());
    expect(armed).toBe(false);
    expect(net.list).toHaveBeenCalledTimes(1); expect(net.prefsRead).not.toHaveBeenCalled();
    expect(net.subscribe).not.toHaveBeenCalled(); expect(liveCount()).toBe(0);
    expect(state()).toMatchObject({ connectionStatus: 'disconnected', loading: false, _sseCleanup: null });
  });

  it('synchronous stream-open teardown releases the handle that arrives after disconnect', async () => {
    let insideSubscribe = false; let armed = true;
    disposers.push(store.subscribe((next) => {
      if (insideSubscribe && armed && next.connectionStatus === 'connected') { armed = false; state().disconnect(); }
    }));
    subscriptionHook = (entry) => { insideSubscribe = true; entry.handlers.onOpen?.(); insideSubscribe = false; };
    net.list.mockResolvedValueOnce([]); await tracked(state().connect());
    expect(armed).toBe(false); expect(net.subscribe).toHaveBeenCalledTimes(1);
    expect(stream().cleanup).toHaveBeenCalledTimes(1); expect(liveCount()).toBe(0);
    expect(state()).toMatchObject({ connectionStatus: 'disconnected', loading: false, _sseCleanup: null });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(net.list).toHaveBeenCalledTimes(1);
  });

  it('teardown from cleanup-handle publication releases that exact acquired stream', async () => {
    let armed = true;
    disposers.push(store.subscribe((next) => {
      if (armed && next._sseCleanup) { armed = false; state().disconnect(); }
    }));
    net.list.mockResolvedValueOnce([]); await tracked(state().connect());
    expect(armed).toBe(false); expect(net.subscribe).toHaveBeenCalledTimes(1);
    expect(stream().cleanup).toHaveBeenCalledTimes(1); expect(liveCount()).toBe(0);
    expect(state()).toMatchObject({ connectionStatus: 'disconnected', loading: false, _sseCleanup: null });
  });

  it('a newer connect during subscription acquisition retains its state and cleanup', async () => {
    net.list.mockResolvedValueOnce([row('A')]); const nextHydrate = heldList();
    let newer: Promise<void> | undefined;
    subscriptionHook = (entry) => {
      if (entry === stream(0)) { state().disconnect(); newer = tracked(state().connect()); }
    };
    await tracked(state().connect());
    expect(newer).toBeDefined(); expect(stream(0).cleanup).toHaveBeenCalledTimes(1);
    expect(state()).toMatchObject({ connectionStatus: 'connecting', loading: true, _sseCleanup: null });
    nextHydrate.resolve([row('B')]); await newer;
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['B']);
    expect(net.list).toHaveBeenCalledTimes(2); expect(net.subscribe).toHaveBeenCalledTimes(2);
    expect(state().connectionStatus).toBe('connected'); expect(liveCount()).toBe(1);
    const latest = state(); stream(0).handlers.onNotification(row('stale-A'));
    expect(state()).toBe(latest); expect(stream(1).cleanup).not.toHaveBeenCalled();
  });

  it('a queued visibility callback from a retired connection cannot start a refresh', async () => {
    const add = vi.spyOn(document, 'addEventListener');
    await connected();
    const registration = add.mock.calls.find(([kind]) => kind === 'visibilitychange');
    const listener = registration?.[1];
    if (typeof listener !== 'function') throw new Error('Actual visibility callback was not registered');
    state().disconnect(); const retired = state();
    listener.call(document, new Event('visibilitychange'));
    expect(state()).toBe(retired); expect(net.list).toHaveBeenCalledTimes(1);
    expect(net.subscribe).toHaveBeenCalledTimes(1); expect(liveCount()).toBe(0);
  });

  it('disconnect cleanup may start a new connection without the old final write erasing it', async () => {
    const old = await connected('A');
    const newHydrate = heldList(); let newer: Promise<void> | undefined;
    cleanupHook = (entry) => { if (entry === old && !newer) newer = tracked(state().connect()); };
    state().disconnect();
    expect(newer).toBeDefined(); expect(net.list).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ connectionStatus: 'connecting', loading: true, _sseCleanup: null });
    newHydrate.resolve([row('B')]); await newer;
    expect(state().notifications.map((n) => n.notificationId)).toEqual(['B']);
    expect(state().connectionStatus).toBe('connected'); expect(liveCount()).toBe(1);
    expect(net.subscribe).toHaveBeenCalledTimes(2); expect(stream(1).cleanup).not.toHaveBeenCalled();
    const latest = state(); old.handlers.onError?.(); old.handlers.onOpen?.();
    expect(state()).toBe(latest);
  });

  it('review-signal reentry cannot restore connected status after the listener disconnects', async () => {
    const current = await connected(); current.handlers.onError?.();
    expect(state().connectionStatus).toBe('error');
    const hint = vi.fn(() => state().disconnect()); disposers.push(signals.subscribeReviewSignal(hint));
    current.handlers.onNotification(row('hint', 'review.updated'));
    expect(hint).toHaveBeenCalledTimes(1);
    expect(state().connectionStatus).toBe('disconnected'); expect(liveCount()).toBe(0);
    expect(state().notifications.some((n) => n.type === 'review.updated')).toBe(false);
    expect(net.list).toHaveBeenCalledTimes(1); expect(net.desktop).not.toHaveBeenCalled();
  });

  it('row-publication teardown suppresses the later desktop/announcement/status effects', async () => {
    const current = await connected(); let armed = true;
    const announcement = { ...announcer.currentAnnouncements() };
    disposers.push(store.subscribe((next) => {
      if (armed && next.notifications.some((n) => n.notificationId === 'retire-after-row')) {
        armed = false; state().disconnect();
      }
    }));
    current.handlers.onNotification(row('retire-after-row'));
    expect(armed).toBe(false); expect(state().notifications[0]?.notificationId).toBe('retire-after-row');
    expect(state().connectionStatus).toBe('disconnected'); expect(liveCount()).toBe(0);
    expect(net.desktop).not.toHaveBeenCalled(); expect(announcer.currentAnnouncements()).toEqual(announcement);
    expect(net.list).toHaveBeenCalledTimes(1);
  });
});
