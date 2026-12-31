/**
 * UX_UPGRADE-inbox ROUND 2 — XIB-1: live truth + approval-kind honesty.
 *
 *  - IB-SP-2: the bell + page finally CONSUME connectionStatus — an SSE drop
 *    is visible, never a normal-looking stale inbox.
 *  - IB-SP-3: the tab-focus backfill the emitter's docblock always promised.
 *  - IB-SP-4: NeedsYou renders kind-correct copy — only a RUN proposal earns
 *    "Approve & run"; a content-publish approval renders the server-authored
 *    proposal with a plain Approve and the published toast. (These are
 *    NeedsYouInbox's FIRST tests.)
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { listApprovals, claimApproval, rejectApproval } = vi.hoisted(() => ({
  listApprovals: vi.fn(), claimApproval: vi.fn(), rejectApproval: vi.fn(),
}));
vi.mock('../../agents/approvalsClient.js', async (orig) => ({
  ...(await orig<typeof import('../../agents/approvalsClient.js')>()),
  listApprovals, claimApproval, rejectApproval,
}));
const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }));
vi.mock('../../ui/toast.js', () => ({ toast: { success: toastSuccess, error: vi.fn(), info: vi.fn() } }));
// Issue 5911 — the inbox names a person's own workflows through GET /workflows.
vi.mock('../../workflows/workflowsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listWorkflowSummaries: vi.fn(async () => []) }));
// NeedsYouInbox's board read — unmocked, it fetched live from jsdom.
const { loadAgentViews } = vi.hoisted(() => ({ loadAgentViews: vi.fn() }));
vi.mock('../../agents/agentViewModel.js', async (orig) => ({
  ...(await orig<typeof import('../../agents/agentViewModel.js')>()),
  loadAgentViews,
}));
// IB-SP-3 drives the real connect(); its SSE subscription is mocked so no
// reconnecting stream (whose onOpen can also call refresh) runs in the case.
const { subscribeToNotifications } = vi.hoisted(() => ({ subscribeToNotifications: vi.fn() }));
vi.mock('../notificationsClient.js', async (orig) => ({
  ...(await orig<typeof import('../notificationsClient.js')>()),
  subscribeToNotifications,
}));
// ADR-1307 D6 — the client requests are read only with both features on.
const features = vi.hoisted(() => ({ on: new Set<string>() }));
vi.mock('../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: features.on.has(id) }) }));

import { makeFeatureAccess } from '../../featureToggles/__testing__/makeFeatureAccess.js';
import { NeedsYouInbox } from '../NeedsYouInbox.js';
import { NotificationBell } from '../NotificationBell.js';
import { useNotificationStore } from '../notificationStore.js';

const BASE = { rosterId: 'r1', persona: 'Ana', workflowId: 'wf.x', proposal: 'Publish "Summer launch" to the public site?', status: 'pending', createdAt: '2026-08-09T00:00:00Z' };

afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  loadAgentViews.mockResolvedValue([]);
  subscribeToNotifications.mockReturnValue(() => undefined);
});

describe('R2 IB-SP-4 — approval-kind honesty (NeedsYouInbox first tests)', () => {
  it('a content-publish approval renders the server proposal + plain Approve — never "Approve & run"', async () => {
    listApprovals.mockResolvedValue([{ ...BASE, approvalId: 'a1', kind: 'content-publish', pageId: 'p1' }]);
    claimApproval.mockResolvedValue({});
    render(<MemoryRouter><NeedsYouInbox /></MemoryRouter>);
    await screen.findByText(/Publish "Summer launch"/);
    expect(screen.queryByText(/approve & run/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^approve$/i }));
    await waitFor(() => expect(claimApproval).toHaveBeenCalledWith('a1', undefined, undefined));
    // The toast describes what approving DID: published, not "running".
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/published/i)));
  });

  it('a run-proposal still earns "Approve & run" and the running toast (the positive case)', async () => {
    listApprovals.mockResolvedValue([{ ...BASE, approvalId: 'a2', kind: 'run-proposal' }]);
    claimApproval.mockResolvedValue({ runId: 'run-9' });
    render(<MemoryRouter><NeedsYouInbox /></MemoryRouter>);
    await screen.findByRole('button', { name: /approve & run/i });
    fireEvent.click(screen.getByRole('button', { name: /approve & run/i }));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(expect.stringMatching(/running/i)));
  });

  it('an UNKNOWN kind gets the generic honest card, not run copy', async () => {
    listApprovals.mockResolvedValue([{ ...BASE, approvalId: 'a3', kind: 'warehouse-load', proposal: 'Load 3 files into the warehouse?' }]);
    render(<MemoryRouter><NeedsYouInbox /></MemoryRouter>);
    await screen.findByText(/Load 3 files/);
    expect(screen.queryByText(/approve & run/i)).toBeNull();
    expect(screen.getByText(/awaiting your approval/i)).toBeTruthy();
  });
});

describe('ADR-1307 D6 — client requests in the one inbox', () => {
  const REQUEST = { orgId: 'org a', clientName: 'Acme', requestId: 'r-1', reason: 'needs_facts', text: 'Move the webinar', updatedAt: '2026-12-20T00:00:00Z' };
  const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  beforeEach(() => { features.on = new Set(['campaign-orchestration', 'campaign-ops']); listApprovals.mockResolvedValue([{ ...BASE, approvalId: 'a1', kind: 'content-publish', pageId: 'p1' }]); });
  afterEach(() => { features.on = new Set(); vi.unstubAllGlobals(); });

  it('shows each request once in the same list, counts it, and links to it', async () => {
    vi.stubGlobal('fetch', answer(200, { attention: { clientRequests: { status: 'ok', items: [REQUEST] } } }));
    const onCountChange = vi.fn();
    render(<MemoryRouter><NeedsYouInbox onCountChange={onCountChange} /></MemoryRouter>);
    const cards = await screen.findAllByTestId('client-request-card');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.textContent).toContain('Client request');
    expect(screen.getByRole('link', { name: /Open the request/ }).getAttribute('href')).toBe('/campaign-ops?org=org+a&request=r-1');
    await screen.findByText(/Publish "Summer launch"/);
    expect(cards[0]!.parentElement).toBe(screen.getByText(/Publish "Summer launch"/).closest('article')!.parentElement);
    await waitFor(() => expect(onCountChange).toHaveBeenLastCalledWith(2));
  });

  it.each([
    ['the server failed', 500, {}],
    ['the source failed', 200, { attention: { clientRequests: { status: 'failed', error: 'timeout' } } }],
  ])('says a failed read and keeps the approvals (%s)', async (_what, status, body) => {
    vi.stubGlobal('fetch', answer(status, body));
    const onReadFailed = vi.fn();
    render(<MemoryRouter><NeedsYouInbox onReadFailed={onReadFailed} /></MemoryRouter>);
    expect((await screen.findAllByText(/Client requests couldn’t be checked/)).length).toBeGreaterThan(0);
    expect(await screen.findByText(/Publish "Summer launch"/)).toBeTruthy();
    expect(onReadFailed).toHaveBeenLastCalledWith(true);
  });

  it('reads only the client requests, and says when the list was cut', async () => {
    const fetchSpy = answer(200, { attention: { clientRequests: { status: 'ok', items: [REQUEST], truncated: true } } });
    vi.stubGlobal('fetch', fetchSpy);
    render(<MemoryRouter><NeedsYouInbox /></MemoryRouter>);
    expect(await screen.findByText(/Only the 1 newest client requests are shown/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'See the rest in Operations' }).getAttribute('href')).toBe('/campaign-ops');
    expect(String((fetchSpy.mock.calls as unknown[][])[0]?.[0])).toMatch(/\/campaign-orchestration\/attention\?source=clientRequests$/);
    cleanup();
    vi.stubGlobal('fetch', answer(200, { attention: { clientRequests: { status: 'ok', items: [REQUEST] } } }));
    render(<MemoryRouter><NeedsYouInbox /></MemoryRouter>);
    await screen.findByTestId('client-request-card');
    expect(screen.queryByText(/newest client requests are shown/)).toBeNull();
  });

  it('draws and reads nothing with campaign-ops off', async () => {
    features.on = new Set(['campaign-orchestration']);
    const fetchSpy = answer(200, {});
    vi.stubGlobal('fetch', fetchSpy);
    render(<MemoryRouter><NeedsYouInbox /></MemoryRouter>);
    await screen.findByText(/Publish "Summer launch"/);
    expect(screen.queryByTestId('client-request-card')).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('R2 IB-SP-2 — the SSE drop is visible', () => {
  beforeEach(() => { useNotificationStore.setState({ connectionStatus: 'connected', unreadCount: 0 }); });

  it('the bell shows the stale badge + label when connectionStatus is error', () => {
    useNotificationStore.setState({ connectionStatus: 'error', unreadCount: 3 });
    render(<NotificationBell />);
    // Review F12 — a blip must not erase the count: the stale label COMPOSES
    // with the unread label rather than replacing it.
    expect(screen.getByRole('button', {
      name: 'Notifications (3 unread) — Notifications — live updates interrupted, reconnecting',
    })).toBeTruthy();
  });

  it('a healthy connection shows the normal unread label (the positive case)', () => {
    useNotificationStore.setState({ connectionStatus: 'connected', unreadCount: 3 });
    render(<NotificationBell />);
    expect(screen.queryByRole('button', { name: /reconnecting/i })).toBeNull();
  });
});

describe('R2 IB-SP-3 — tab-focus backfill', () => {
  it('becoming visible triggers a refresh while connected', async () => {
    const refreshSpy = vi.fn(async () => undefined);
    const realRefresh = useNotificationStore.getState().refresh;
    const visibility = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    let state: DocumentVisibilityState = 'visible';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    // Drive the real connect() far enough to attach the listener, with the
    // REST client stubbed at the network boundary.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ notifications: [] }), { status: 200, headers: { 'content-type': 'application/json' } })));
    try {
      useNotificationStore.setState({ connectionStatus: 'disconnected', _sseCleanup: null, loading: false, error: null });
      await useNotificationStore.getState().connect();
      useNotificationStore.setState({ refresh: refreshSpy });
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      // Hidden → no refresh (the guard's other branch).
      state = 'hidden';
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      // "while connected": after disconnect the listener is gone.
      state = 'visible';
      useNotificationStore.getState().disconnect();
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    } finally {
      useNotificationStore.getState().disconnect();
      useNotificationStore.setState({ refresh: realRefresh });
      if (visibility) Object.defineProperty(document, 'visibilityState', visibility);
      else Reflect.deleteProperty(document, 'visibilityState');
      vi.unstubAllGlobals();
    }
  });
});
