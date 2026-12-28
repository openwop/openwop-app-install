/**
 * UX_UPGRADE-sharing — the public share viewer (SH-G1..SH-G3).
 *
 * Two properties matter and neither is cosmetic:
 *  - a capability-token URL must be marked `noindex` while it is on screen, and
 *    must NOT leave the whole app marked noindex once you navigate on;
 *  - a share is a point-in-time SNAPSHOT, and the recipient must be told so on
 *    EVERY resource type — which is why all four render branches now go through
 *    one frame.
 *
 * Sabotage-witnessed (w7 grade-tests): not returning `applyUnlistedHead`'s
 * cleanup reds the head leg; a frame that always claims a snapshot reds every
 * living-type leg; mapping `unavailable` to `gone` reds the retry leg.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, cleanup, waitFor } from '@testing-library/react';
import type * as C from '../sharingClient.js';
import type { SharedResource } from '../sharingClient.js';
import type { FeatureSharedCanvasViewer } from '../../registry.js';

const resolveSharedPublic = vi.fn<typeof C.resolveSharedPublic>();
vi.mock('../sharingClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sharingClient.js')>()),
  resolveSharedPublic: (token: string) => resolveSharedPublic(token),
}));
// The heavy lazy viewers aren't what these cases are about.
vi.mock('../../chat/artifacts/AppBuilderInteractiveViewer.js', () => ({ AppBuilderInteractiveViewer: () => <div data-testid="app-viewer" /> }));
vi.mock('../../slides/SharedDeckViewer.js', () => ({ SharedDeckViewer: () => <div data-testid="deck-viewer" /> }));
vi.mock('../SharedQuoteView.js', () => ({ SharedQuoteView: () => <div data-testid="quote-view" /> }));
// The real module loads every feature's extension chunk.
const sharedCanvasViewers = vi.fn<() => FeatureSharedCanvasViewer[]>();
vi.mock('../../featureExtensions.js', () => ({ featureSharedCanvasViewers: () => sharedCanvasViewers() }));

const { SharedSharePage } = await import('../SharedSharePage.js');

afterEach(() => { cleanup(); vi.resetAllMocks(); document.head.querySelector('meta[name="robots"]')?.remove(); });

const SNAP = '2026-07-01T09:00:00.000Z';
const robots = () => document.head.querySelector('meta[name="robots"]')?.getAttribute('content') ?? null;

describe('shared viewer — unlisted head (SH-G3)', () => {
  it('marks the page noindex while mounted and RESTORES the head on unmount', async () => {
    resolveSharedPublic.mockResolvedValue({
      resourceType: 'conversation', resource: { title: 'Design chat', markdown: 'Hello' }, snapshotAt: SNAP,
    });
    const before = document.title;
    const view = render(<SharedSharePage token="tok" />);
    await screen.findByText('Design chat');

    // These are passive-effect side effects, so await them rather than reading
    // straight after `findByText` — the DOM can be observable a tick before the
    // effect that touches <head> has flushed.
    await waitFor(() => expect(robots()).toBe('noindex,nofollow'));
    // …and the tab gets a real name rather than the app default.
    await waitFor(() => expect(document.title).toBe('Design chat'));

    view.unmount();
    // The whole app must not be left unindexable by visiting one share link.
    await waitFor(() => expect(robots()).toBeNull());
    expect(document.title).toBe(before);
  });
});

describe('a canvas shared under its own type (ADR 1380)', () => {
  const shared: SharedResource = { resourceType: 'canvas.test-board', resource: { title: 'Living room', state: { items: ['Sofa'] } } };

  it("draws it with the owning feature's viewer", async () => {
    sharedCanvasViewers.mockReturnValue([{ canvasTypeId: 'canvas.test-board', component: ({ state }) => <p>board of {(state.items as string[]).join()}</p> }]);
    resolveSharedPublic.mockResolvedValue(shared);
    render(<SharedSharePage token="tok" />);
    expect(await screen.findByText('board of Sofa')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Living room');
    expect(screen.getByText(/live view/i)).toBeTruthy();
  });

  it('says so when this build has no viewer for it', async () => {
    sharedCanvasViewers.mockReturnValue([]);
    resolveSharedPublic.mockResolvedValue(shared);
    render(<SharedSharePage token="tok" />);
    expect(await screen.findByText(/can’t be shown here/)).toBeTruthy();
  });
});

describe('shared viewer — snapshot/live honesty on EVERY type (SH-G1/SH-G2, corrected by R2 SR-3)', () => {
  // R2 SR-3: only a CONVERSATION is actually snapshotted server-side, so only
  // it carries snapshotAt on the wire. Living types (no snapshotAt) must show
  // the LIVE disclosure instead of a false snapshot date.
  it('tells the recipient a conversation is a snapshot', async () => {
    resolveSharedPublic.mockResolvedValue({ resourceType: 'conversation', resource: { title: 'Design chat', markdown: 'Hi' }, snapshotAt: SNAP });
    render(<SharedSharePage token="tok" />);
    await screen.findByText('Design chat');
    expect(screen.getByText(/snapshot from/i)).toBeTruthy();
    expect(screen.queryByText(/live view/i)).toBeNull();
  });

  const livingCases: Array<[string, SharedResource, string]> = [
    ['app design', { resourceType: 'app_builder_canvas', resource: { title: 'My app', app: {} } }, 'My app'],
    ['slide deck', { resourceType: 'slides_canvas', resource: { title: 'Q3 deck', deck: {} } }, 'Q3 deck'],
  ];
  for (const [label, payload, heading] of livingCases) {
    it(`tells the recipient a ${label} is a LIVE view, never a snapshot`, async () => {
      resolveSharedPublic.mockResolvedValue(payload);
      render(<SharedSharePage token="tok" />);
      await screen.findByText(heading);
      expect(screen.getByText(/live view/i)).toBeTruthy();
      expect(screen.queryByText(/snapshot from/i)).toBeNull();
    });
  }

  it('covers the quote type too (it has no title row of its own) — live, not snapshot', async () => {
    resolveSharedPublic.mockResolvedValue({ resourceType: 'commerce_quote', resource: {} });
    render(<SharedSharePage token="tok" />);
    await screen.findByTestId('quote-view');
    expect(screen.getByText(/live view/i)).toBeTruthy();
    expect(screen.queryByText(/snapshot from/i)).toBeNull();
  });

  it('adds the expiry when the owner set one, and stays silent when they did not', async () => {
    resolveSharedPublic.mockResolvedValue({
      resourceType: 'conversation', resource: { title: 'Design chat', markdown: 'Hi' },
      snapshotAt: SNAP, expiresAt: '2026-08-01T00:00:00.000Z',
    });
    render(<SharedSharePage token="tok" />);
    await screen.findByText('Design chat');
    expect(screen.getByText(/link expires/i)).toBeTruthy();

    cleanup();
    resolveSharedPublic.mockResolvedValue({ resourceType: 'conversation', resource: { title: 'Design chat', markdown: 'Hi' }, snapshotAt: SNAP });
    render(<SharedSharePage token="tok" />);
    await screen.findByText('Design chat');
    expect(screen.queryByText(/link expires/i)).toBeNull();
  });

  it('claims no snapshot DATE when the server did not send one (the live line shows instead)', async () => {
    resolveSharedPublic.mockResolvedValue({ resourceType: 'conversation', resource: { title: 'Design chat', markdown: 'Hi' } });
    render(<SharedSharePage token="tok" />);
    await screen.findByText('Design chat');
    expect(screen.queryByText(/snapshot from/i)).toBeNull();
    expect(screen.getByText(/live view/i)).toBeTruthy();
  });
});

describe('shared viewer — dead and failed links (R2 SR-2/SR-10)', () => {
  it('a revoked link (kind: gone) still shows the designed gone state, with no snapshot claim', async () => {
    resolveSharedPublic.mockRejectedValue(Object.assign(new Error('not-found'), { kind: 'gone' }));
    render(<SharedSharePage token="tok" />);
    await screen.findByText(/no longer available/i);
    expect(screen.queryByText(/snapshot from/i)).toBeNull();
  });

  it('an expired link says it EXPIRED — not the generic gone copy', async () => {
    resolveSharedPublic.mockRejectedValue(Object.assign(new Error('expired'), { kind: 'expired' }));
    render(<SharedSharePage token="tok" />);
    await screen.findByText(/link has expired/i);
    expect(screen.queryByText(/no longer available/i)).toBeNull();
  });

  it('a FAILED resolve renders the retryable card, never the dead-link claim — and Retry re-resolves', async () => {
    resolveSharedPublic
      .mockRejectedValueOnce(Object.assign(new Error('boom'), { kind: 'unavailable' }))
      .mockResolvedValueOnce({ resourceType: 'conversation', resource: { title: 'Back', markdown: 'hello' }, snapshotAt: '2026-08-01T00:00:00Z' });
    render(<SharedSharePage token="tok" />);
    await screen.findByText(/couldn.t load this shared view/i);
    expect(screen.queryByText(/no longer available/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));
    await screen.findByText('Back');
  });
});

describe('R2 SR-1 — the picker default types RENDER (they used to say "Nothing to show here")', () => {
  it('a cms_page share renders its prerendered markdown', async () => {
    resolveSharedPublic.mockResolvedValue({
      resourceType: 'cms_page',
      resource: { title: 'Landing', markdown: '# Build faster\n\nShip the thing.' },
    });
    render(<SharedSharePage token="tok" />);
    await screen.findByText('Build faster');
    expect(screen.getByText('Ship the thing.')).toBeTruthy();
    expect(screen.queryByText(/nothing to show here/i)).toBeNull();
  });

  it('a kb_collection share renders name + document list from the prerendered markdown', async () => {
    resolveSharedPublic.mockResolvedValue({
      resourceType: 'kb_collection',
      resource: { name: 'Handbook', markdown: 'Everything we know.\n\n**2 document(s)**\n\n- Doc One\n- Doc Two' },
    });
    render(<SharedSharePage token="tok" />);
    await screen.findByText('Handbook');
    expect(screen.getByText('Doc One')).toBeTruthy();
    expect(screen.queryByText(/nothing to show here/i)).toBeNull();
  });
});

/** ADR 1366 D4. Sabotage: follow every link; draw "now" in both frames; keep a stopped link's address on screen. */
describe('a site release seen by link (ADR 1366 D4)', () => {
  const pages = [
    { pageId: 'home', title: 'Home', path: '/' },
    { pageId: 'price', title: 'Pricing', path: '/pricing', change: 'page', comparable: true },
    { pageId: 'old', title: 'Old offer', path: '/p/old', change: 'unpublish', comparable: false },
  ];
  const json = (body: unknown, status = 200): Response => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const serve = (answer: (method: string, url: URL) => Response): void => {
    calls.length = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://localhost');
      const method = init?.method ?? 'GET';
      calls.push({ method, path: `${url.pathname}${url.search}`, ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) as unknown } : {}) });
      return answer(method, url);
    }));
  };
  afterEach(() => { vi.unstubAllGlobals(); });

  it('shows any page of the site with the changes in, and beside it the page as it is now', async () => {
    resolveSharedPublic.mockResolvedValue({ resourceType: 'cms_release', resource: { title: 'Spring' }, snapshotAt: SNAP });
    serve((_m, url) => {
      const pageId = url.searchParams.get('page') || 'home';
      const show = url.searchParams.get('show') === 'now' ? 'now' : 'after';
      return json({ name: 'Spring', origin: 'https://site.example', state: 'draft', pages, page: { pageId, show, html: `<main>${pageId} ${show}</main>` } });
    });
    const { container } = render(<SharedSharePage token="tok" />);
    const picker = await screen.findByLabelText('Page');
    const frames = (): Array<string | null> => [...container.querySelectorAll('iframe')].map((f) => f.getAttribute('srcdoc'));
    expect(frames()).toEqual(['<main>home after</main>']);
    expect(container.querySelector('iframe')?.getAttribute('sandbox'), 'nothing in the page runs').toBe('allow-same-origin');
    expect(screen.queryByRole('button', { name: 'Compare with now' }), 'Home does not change').toBeNull();
    fireEvent.change(picker, { target: { value: 'price' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Compare with now' }));
    await waitFor(() => expect(frames()).toEqual(['<main>price now</main>', '<main>price after</main>']));
    fireEvent.change(picker, { target: { value: 'old' } });
    expect(await screen.findByText(/This page is taken down/)).toBeTruthy();
  });

  it('a link opens a page of the preview, and nothing else', async () => {
    const { pageAt } = await import('../../cms/SharedReleaseView.js');
    const at = (href: string): string | null => pageAt(href, { origin: 'https://site.example', pages } as Parameters<typeof pageAt>[1]);
    expect([at('/'), at('/pricing'), at('/pricing/?a=1#top'), at('https://site.example/pricing')]).toEqual(['home', 'price', 'price', 'price']);
    expect([at('/p/old'), at('/elsewhere'), at('https://other.example/pricing'), at('/%E0%A4%A'), at('https://[')]).toEqual([null, null, null, null, null]);
  });

  it('says when the changes are live, with no page to show', async () => {
    resolveSharedPublic.mockResolvedValue({ resourceType: 'cms_release', resource: { title: 'Spring' }, snapshotAt: SNAP });
    serve(() => json({ name: 'Spring', origin: 'https://site.example', state: 'live', pages: [], page: null }));
    render(<SharedSharePage token="tok" />);
    expect(await screen.findByText(/These changes are live now/)).toBeTruthy();
    expect(screen.queryByLabelText('Page')).toBeNull();
  });

  it('a link is made for a set time, shown once, and stopped', async () => {
    const { ReleaseLinks } = await import('../../cms/ReleaseLinks.js');
    let links: unknown[] = [{ tokenHash: 'other', resourceType: 'cms_release', resourceId: 'r2', createdAt: SNAP, revoked: false }];
    serve((method) => {
      if (method === 'POST') { const made = { tokenHash: 'h1', token: 'secret', resourceType: 'cms_release', resourceId: 'r1', createdAt: SNAP, revoked: false, viewCount: 2 }; links = [...links, made]; return json(made, 201); }
      if (method === 'DELETE') { links = links.slice(0, 1); return json(null, 204); }
      return json({ links });
    });
    render(<ReleaseLinks orgId="o1" releaseId="r1" name="Spring" />);
    fireEvent.change(await screen.findByLabelText('Works for'), { target: { value: '30' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make a link' }));
    expect(await screen.findByText(/\/shared\/secret$/)).toBeTruthy();
    expect(calls.find((c) => c.method === 'POST')?.body).toMatchObject({ resourceType: 'cms_release', resourceId: 'r1', expiresInDays: 30 });
    expect((await screen.findAllByRole('listitem')).length, 'only this release’s links').toBe(1);
    expect(screen.getByRole('listitem').textContent).toContain('opened 2 times');
    fireEvent.click(screen.getByRole('button', { name: /^Stop the link/ }));
    await waitFor(() => expect(screen.queryByText(/\/shared\/secret$/)).toBeNull());
    expect(calls.find((c) => c.method === 'DELETE')?.path).toMatch(/\/links\/h1$/);
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});
