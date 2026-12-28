/**
 * ADR 0816 — the inbox's push + preferences UI tells the truth about what the
 * server now does.
 *
 *  NTFUX-1 — the quiet-hours zone survives a server round-trip and every save of
 *            an enabled window carries one (the server applies quiet hours to
 *            background push ONLY with a zone).
 *  NTFUX-2 — a typed subscribe refusal becomes a STATE (no retry that cannot
 *            work), not a generic error.
 *  NTFUX-3 — "push is on" means push reaches THIS caller here; a browser
 *            subscription bound to another account reads as `elsewhere`.
 *  NTFUX-4 — a failed durable save of a signed-in caller's prefs is surfaced;
 *            an anonymous caller's 401 is not a failure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeQuietHours } from '../preferences.js';
import { defaultPreferences } from '../types.js';

const push = vi.hoisted(() => ({
  binding: 'none' as 'none' | 'here' | 'elsewhere',
  enableError: null as Error | null,
}));
const putPreferences = vi.hoisted(() => vi.fn(async (p: unknown) => p));

vi.mock('../pushSubscription.js', () => {
  class PushSubscribeError extends Error {
    constructor(readonly status: number, readonly reason: string | undefined) { super(`subscribe returned ${status}`); }
  }
  return {
    PushSubscribeError,
    getPushConfig: vi.fn(async () => ({ enabled: true, vapidPublicKey: 'k' })),
    currentPushBinding: vi.fn(async () => push.binding),
    enablePush: vi.fn(async () => { if (push.enableError) throw push.enableError; return { subscriptionId: 's' }; }),
    disablePush: vi.fn(async () => true),
  };
});
vi.mock('../notificationsClient.js', () => ({
  listNotifications: vi.fn(async () => []),
  subscribeToNotifications: vi.fn(() => () => undefined),
  archiveNotification: vi.fn(async () => undefined),
  archiveReadNotifications: vi.fn(async () => ({ updated: 0 })),
  bulkReadNotifications: vi.fn(async () => ({ updated: 0 })),
  deleteNotification: vi.fn(async () => undefined),
  markAllNotificationsRead: vi.fn(async () => undefined),
  markNotificationRead: vi.fn(async () => undefined),
  markNotificationUnread: vi.fn(async () => undefined),
  getPreferences: vi.fn(async () => null),
  putPreferences,
}));

import { useNotificationStore } from '../notificationStore.js';
import { PushSubscribeError } from '../pushSubscription.js';

describe('ADR 0816 NTFUX-1 — the quiet-hours zone is never silently dropped', () => {
  it('a server round-trip keeps the zone', () => {
    const qh = sanitizeQuietHours({ enabled: true, start: '22:00', end: '07:00', days: [1], allowUrgent: true, timezone: 'Europe/Paris' });
    expect(qh.timezone).toBe('Europe/Paris');
  });

  it('an unrelated save (muting one type) of an enabled window still sends a zone', () => {
    const base = defaultPreferences();
    const prefs = { ...base, quietHours: { ...base.quietHours, enabled: true } };
    useNotificationStore.getState().updatePreferences({ ...prefs, globalMute: true });
    const sent = putPreferences.mock.calls.at(-1)![0] as { quietHours: { timezone?: string } };
    expect(typeof sent.quietHours.timezone).toBe('string');
    expect(sent.quietHours.timezone!.length).toBeGreaterThan(0);
  });
});

describe('ADR 1384 — muted conversations and snoozed requests follow a person across devices', () => {
  // Red when: the read drops either field (the next save here would then erase them).
  it('a read from the server keeps both', async () => {
    const { getPreferences } = await vi.importActual<typeof import('../notificationsClient.js')>('../notificationsClient.js');
    const until = new Date(Date.now() + 3_600_000).toISOString();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ preferences: { ...defaultPreferences(), mutedConversations: ['c1', 7], snoozed: { r1: until, r2: 'soon' } } }), { status: 200 })));
    try {
      expect(await getPreferences()).toMatchObject({ mutedConversations: ['c1'], snoozed: { r1: until } });
    } finally { vi.unstubAllGlobals(); }
  });

  it('snoozing keeps the other ones, drops one that is due, and takes it off the unread badge', () => {
    const later = new Date(Date.now() + 3_600_000);
    const row = { notificationId: 'r1', tenantId: 't', type: 'workflow.completed', priority: 'normal', status: 'unread', title: 't', message: 'm', createdAt: later.toISOString() } as const;
    useNotificationStore.setState({ notifications: [row], preferences: { ...defaultPreferences(), mutedConversations: ['c1'], snoozed: { old: '2020-01-01T00:00:00.000Z', r2: later.toISOString() } } });
    useNotificationStore.getState().snooze('r1', later);
    expect(useNotificationStore.getState().preferences).toMatchObject({ mutedConversations: ['c1'] });
    expect(useNotificationStore.getState().preferences.snoozed).toEqual({ r2: later.toISOString(), r1: later.toISOString() });
    expect(useNotificationStore.getState().unreadCount).toBe(0);
    useNotificationStore.getState().snooze('r1', null);
    expect(useNotificationStore.getState().preferences.snoozed).toEqual({ r2: later.toISOString() });
    expect(useNotificationStore.getState().unreadCount).toBe(1);
  });
});

describe('ADR 0816 NTFUX-2/3 — push state is the server\'s truth', () => {
  beforeEach(() => {
    push.binding = 'none';
    push.enableError = null;
    useNotificationStore.setState({ pushStatus: 'unknown', pushBusy: false, error: null });
    Object.assign(window, { PushManager: function PushManager() { /* present */ } });
    Object.defineProperty(navigator, 'serviceWorker', { value: {}, configurable: true });
  });
  afterEach(() => {
    Reflect.deleteProperty(window, 'PushManager');
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('a browser subscription bound to another account reads as elsewhere, not "on"', async () => {
    push.binding = 'elsewhere';
    await useNotificationStore.getState().syncPushStatus();
    expect(useNotificationStore.getState().pushStatus).toBe('elsewhere');
    push.binding = 'here';
    await useNotificationStore.getState().syncPushStatus();
    expect(useNotificationStore.getState().pushStatus).toBe('subscribed');
  });

  it('a refused push service is a state with no retry; a taken endpoint likewise', async () => {
    push.enableError = new PushSubscribeError(400, 'push_endpoint_refused');
    expect(await useNotificationStore.getState().enablePush()).toBe(false);
    expect(useNotificationStore.getState().pushStatus).toBe('refused');
    // A STATE, not a generic error as well.
    expect(useNotificationStore.getState().error).toBeNull();
    push.enableError = new PushSubscribeError(409, 'push_endpoint_taken');
    expect(await useNotificationStore.getState().enablePush()).toBe(false);
    expect(useNotificationStore.getState().pushStatus).toBe('taken');
    expect(useNotificationStore.getState().error).toBeNull();
  });

  it('a second click while an enable is in flight does not subscribe twice', async () => {
    const { enablePush: api } = await import('../pushSubscription.js');
    vi.mocked(api).mockClear();
    const a = useNotificationStore.getState().enablePush();
    const b = useNotificationStore.getState().enablePush();
    await Promise.all([a, b]);
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
  });
});

describe('ADR 0816 NTFUX-4 — a failed save is said, an anonymous 401 is not', () => {
  it('flags a signed-in failure and clears on the next success', async () => {
    putPreferences.mockRejectedValueOnce(new Error('/host/openwop-app/notifications/preferences → 503'));
    useNotificationStore.getState().updatePreferences({ ...defaultPreferences(), globalMute: true });
    await vi.waitFor(() => expect(useNotificationStore.getState().preferencesSaveFailed).toBe(true));
    const next = { ...defaultPreferences(), globalMute: false };
    useNotificationStore.getState().updatePreferences(next);
    await vi.waitFor(() => expect(useNotificationStore.getState().preferencesSaveFailed).toBe(false));
  });

  it('an anonymous caller\'s 401 is not reported as a failed save', async () => {
    useNotificationStore.setState({ preferencesSaveFailed: false });
    useNotificationStore.setState({ error: null });
    putPreferences.mockRejectedValueOnce(new Error('/host/openwop-app/notifications/preferences → 401'));
    useNotificationStore.getState().updatePreferences({ ...defaultPreferences(), globalMute: true });
    // The settle signal: the failure is written in the SAME `set` as the flag.
    await vi.waitFor(() => expect(useNotificationStore.getState().error).toMatch(/→ 401$/));
    expect(useNotificationStore.getState().preferencesSaveFailed).toBe(false);
  });
});

describe('ADR 0816 NTFUX-3 — the REAL binding check: a subscription another account owns is `elsewhere`', () => {
  // The cases above mock `currentPushBinding`; this one runs the module's own
  // decision (the browser endpoint matched against the caller's OWN rows).
  const ENDPOINT = 'https://push.example/e1';
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'PushManager');
    Reflect.deleteProperty(navigator, 'serviceWorker');
  });

  it('reads `elsewhere` when the caller has no row for this browser endpoint, `here` when it does', async () => {
    const actual = await vi.importActual<typeof import('../pushSubscription.js')>('../pushSubscription.js');
    Object.assign(window, { PushManager: function PushManager() { /* present */ } });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { getRegistration: async () => ({ pushManager: { getSubscription: async () => ({ endpoint: ENDPOINT }) } }) },
    });
    let rows: Array<{ subscriptionId: string; endpoint: string }> = [{ subscriptionId: 's2', endpoint: 'https://push.example/OTHER' }];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ subscriptions: rows }), { status: 200, headers: { 'content-type': 'application/json' } })));
    expect(await actual.currentPushBinding()).toBe('elsewhere');
    rows = [{ subscriptionId: 's1', endpoint: ENDPOINT }];
    expect(await actual.currentPushBinding()).toBe('here');
  });
});
