/**
 * ADR 0488 D7 — the contextual "Teach me this" affordance.
 *
 * The rules worth pinning are the RESTRAINT rules, not "it renders". Contextual
 * guidance earns its place by being ignorable: it must never auto-launch, must
 * stay dismissed once waved off, and must not appear where it is circular.
 *
 * w52 (four probes came back vacuous in round 1):
 *  - "never circular" was unreachable — no shipped tutorial declares a
 *    `/tutorials` surface — so the case now adds one for its duration;
 *  - the CTA href is asserted EXACTLY (a `/start` launch route passed `toContain`);
 *  - "never auto-launches" and the COMPLETED / PARTIAL cases now wait for the
 *    progress read to SETTLE before asserting (they asserted while it was in
 *    flight, so a late launch / a wrong completion rule was invisible).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
type Client = typeof import('../tutorialsClient.js');
const client = vi.hoisted(() => ({
  fetchTutorialProgress: vi.fn<Client['fetchTutorialProgress']>(), saveTutorialProgress: vi.fn<Client['saveTutorialProgress']>(),
  fetchTutorials: vi.fn<Client['fetchTutorials']>(), fetchTutorial: vi.fn<Client['fetchTutorial']>(),
}));
vi.mock('../tutorialsClient.js', () => client);
// ADR 1378 D1 — the adopter seam. Null (the stock install, and every case that
// does not set it) leaves the hint on the stock registry.
type Seam = typeof import('../adopterTutorials.js');
const seam = vi.hoisted(() => ({ config: null as import('../adopterTutorials.js').AdopterTutorialsConfig | null }));
vi.mock('../adopterTutorials.js', async (importOriginal) => {
  const real = await importOriginal<Seam>();
  return { ...real, get ADOPTER_TUTORIALS_CONFIG() { return seam.config; } };
});

const { TutorialHint } = await import('../TutorialHint.js');
const { TUTORIALS } = await import('../registry.js');
const { collectAdopterTutorialsConfig } = await vi.importActual<Seam>('../adopterTutorials.js');
const { entriesFromDeclared, entriesFromTutorials, matchEntries } = await import('../placement.js');

/** A tutorial that actually declares surfaces — the fixture must be real, or
 *  every assertion below is unreachable (the incomplete-fixture trap). */
const WITH_SURFACE = TUTORIALS.find((t) => (t.surfaces ?? []).length > 0);

/** Let the (mocked) progress read resolve and its state land. */
async function settleProgress(): Promise<void> {
  await waitFor(() => expect(client.fetchTutorialProgress).toHaveBeenCalled());
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });
}

function renderAt(path: string) {
  return render(<MemoryRouter initialEntries={[path]}><TutorialHint /></MemoryRouter>);
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  seam.config = null;
  client.fetchTutorialProgress.mockResolvedValue({ ok: true, persisted: false, rows: [] });
});

describe('ADR 0488 D7 — contextual placement', () => {
  it('the fixture is real (non-vacuous — no surfaces would make every case unreachable)', () => {
    expect(WITH_SURFACE, 'no tutorial declares surfaces').toBeTruthy();
    expect(WITH_SURFACE!.surfaces!.length).toBeGreaterThan(0);
  });

  it('offers the tutorial on a route it teaches', () => {
    renderAt(WITH_SURFACE!.surfaces![0]!);
    expect(screen.getByText('Teach me this')).toBeTruthy();
  });

  it('offers it on a CHILD of that route too', () => {
    renderAt(`${WITH_SURFACE!.surfaces![0]!}/some-record`);
    expect(screen.getByText('Teach me this')).toBeTruthy();
  });

  it('offers the tutorial for the page, campaign step or tab the learner is on', () => {
    // Each Campaign Studio page, each step of a campaign and each URL-bound tab has
    // its own tutorial. The most specific surface wins: a named step beats the
    // campaign overview, and a `?tab=` / `?view=` surface beats the bare page.
    const href = (path: string): string | null | undefined => {
      const { unmount } = renderAt(path);
      const got = screen.queryByText('Teach me this')?.closest('a')?.getAttribute('href');
      unmount();
      return got;
    };
    const offered: Array<[string, string]> = [
      ['/campaign-studio', 'campaign-studio-home'],
      ['/campaigns', 'campaign-studio-home'],
      ['/brand', 'campaign-studio-brand'],
      ['/campaign-brief', 'campaign-studio-first-brief'],
      ['/campaign-brief?tab=briefs', 'campaign-studio-briefs'],
      ['/campaign-brief?tab=personas', 'campaign-studio-personas-and-research'],
      ['/campaign-brief?brief=b1&tab=personas', 'campaign-studio-personas-and-research'],
      ['/campaign-studio/campaigns/c1', 'campaign-studio-review-to-results'],
      ['/campaign-studio/campaigns/c1/brief', 'campaign-studio-briefs'],
      ['/campaign-studio/campaigns/c1/plan', 'campaign-studio-campaign-plan'],
      ['/campaign-studio/campaigns/c1/create', 'campaign-studio-campaign-create'],
      ['/campaign-studio/campaigns/c1/review', 'campaign-studio-campaign-review'],
      ['/campaign-studio/campaigns/c1/launch', 'campaign-studio-campaign-launch'],
      ['/campaign-studio/campaigns/c1/measure', 'campaign-studio-campaign-measure'],
      ['/campaign-studio/plans/canvas-1', 'campaign-studio-plan-editor'],
      ['/campaign-ops', 'campaign-studio-operations'],
      ['/campaign-performance', 'campaign-studio-performance'],
      ['/campaign-intelligence', 'campaign-studio-intelligence'],
      ['/campaign-intelligence?view=links', 'campaign-studio-tagged-links'],
      ['/campaign-playbooks', 'campaign-studio-playbooks'],
    ];
    for (const [path, id] of offered) expect(href(path), path).toBe(`/tutorials/${id}`);
  });

  it('every tutorial is offered somewhere, and every surface names a real route', async () => {
    const { FEATURES } = await import('../../../chrome/features.js');
    const routes = FEATURES.map((f) => f.path.split('/').filter(Boolean));
    // `*` in a surface and `:param` in a route each stand for one segment.
    const real = (surface: string): boolean => {
      const want = (surface.split('?')[0] ?? '').split('/').filter(Boolean);
      return routes.some((have) => have.length >= want.length
        && want.every((seg, i) => seg === '*' || have[i]!.startsWith(':') || have[i] === seg));
    };
    for (const tut of TUTORIALS) {
      expect(tut.surfaces?.length ?? 0, `${tut.id} is offered on no page`).toBeGreaterThan(0);
      for (const s of tut.surfaces ?? []) expect(real(s), `${tut.id}: no route matches ${s}`).toBe(true);
    }
  });

  it('does NOT prefix-match a different feature (/commerce must not claim /commerce-connect)', () => {
    renderAt('/commerce-connect');
    expect(screen.queryByText('Teach me this')).toBeNull();
  });

  it('shows nothing on an unrelated route', () => {
    renderAt('/definitely-not-a-taught-route');
    expect(screen.queryByText('Teach me this')).toBeNull();
  });

  it('is never circular — silent on /tutorials and its detail pages', () => {
    // No shipped tutorial teaches /tutorials, so without this fixture the guard
    // was unreachable (w52 th-circular was vacuous). Add one for this case only.
    const circ = { ...WITH_SURFACE!, id: 'circular-fixture', surfaces: ['/tutorials'] };
    TUTORIALS.push(circ);
    try {
      renderAt('/tutorials');
      expect(screen.queryByText('Teach me this')).toBeNull();
      renderAt('/tutorials/connect-your-ai');
      expect(screen.queryByText('Teach me this')).toBeNull();
    } finally {
      TUTORIALS.splice(TUTORIALS.indexOf(circ), 1);
    }
  });

  it('NEVER auto-launches a walkthrough — it links, it does not seize the wheel', async () => {
    const bus = await import('../../../walkthroughs/walkthroughBus.js');
    const spy = vi.spyOn(bus, 'requestWalkthroughLaunch');
    try {
      renderAt(WITH_SURFACE!.surfaces![0]!);
      // Settle first: a launch fired from an effect or a resolved read lands AFTER render.
      await settleProgress();
      expect(screen.getByText('Teach me this')).toBeTruthy(); // the hint is up (positive control)
      expect(spy).not.toHaveBeenCalled();
      // …and the CTA is a link to the tutorial itself, not a run/launch route.
      expect(screen.getByText('Teach me this').closest('a')?.getAttribute('href'))
        .toBe(`/tutorials/${WITH_SURFACE!.id}`);
    } finally {
      spy.mockRestore();
    }
  });

  it('STAYS dismissed — a hint waved off is noise on every later visit', () => {
    const { unmount } = renderAt(WITH_SURFACE!.surfaces![0]!);
    fireEvent.click(screen.getByText('Dismiss'));
    expect(screen.queryByText('Teach me this')).toBeNull();
    unmount();
    renderAt(WITH_SURFACE!.surfaces![0]!);
    expect(screen.queryByText('Teach me this'), 'the hint came back after dismissal').toBeNull();
  });

  it('dismissing one tutorial does not suppress the others', () => {
    const other = TUTORIALS.find((t) => t.id !== WITH_SURFACE!.id && (t.surfaces ?? []).length > 0);
    expect(other, 'need a second surfaced tutorial for this case').toBeTruthy();
    localStorage.setItem('openwop-app.tutorials.hintsDismissed', JSON.stringify([WITH_SURFACE!.id]));
    renderAt(other!.surfaces![0]!);
    expect(screen.getByText('Teach me this')).toBeTruthy();
  });

  it('does NOT offer a tutorial the learner has already COMPLETED', async () => {
    // The whole-program grade pass found D7 shipping without consulting D4's
    // progress: the hint kept nagging on a screen whose tutorial was finished.
    const total = WITH_SURFACE!.phases.reduce((n, p) => n + p.steps.length, 0);
    const allSteps = WITH_SURFACE!.phases.flatMap((p) => p.steps.map((s) => s.id));
    expect(total, 'fixture must have steps or this case is unreachable').toBeGreaterThan(0);
    client.fetchTutorialProgress.mockResolvedValue({
      ok: true, persisted: true,
      rows: [{ tutorialId: WITH_SURFACE!.id, completedStepIds: allSteps, updatedAt: '2026-10-01T00:00:00.000Z' }],
    });
    renderAt(WITH_SURFACE!.surfaces![0]!);
    await settleProgress();
    expect(screen.queryByText('Teach me this')).toBeNull();
  });

  it('still offers a PARTIALLY-completed tutorial (only finished ones are suppressed)', async () => {
    client.fetchTutorialProgress.mockResolvedValue({
      ok: true, persisted: true,
      rows: [{ tutorialId: WITH_SURFACE!.id, completedStepIds: [WITH_SURFACE!.phases[0]!.steps[0]!.id], updatedAt: '2026-10-01T00:00:00.000Z' }],
    });
    renderAt(WITH_SURFACE!.surfaces![0]!);
    // AFTER the progress read lands — the hint is up on first paint anyway, so
    // asserting earlier could not see a rule that wrongly calls this "finished".
    await settleProgress();
    expect(screen.getByText('Teach me this')).toBeTruthy();
  });
});

/**
 * ADR 1378 D2 — placement beyond a route prefix: a route pattern with params, a
 * tab (a query match), one PHASE of a tutorial, several per page, and an
 * adopter's declared surfaces. Sabotage-witnessed: the precedence scores
 * swapped, the query check dropped, the phase left off the link, a placement
 * dismissed by tutorial id, `<details open>`, and the declared surfaces ignored.
 */
const DISMISS_KEY = 'openwop-app.tutorials.hintsDismissed';
const PHASE_1 = WITH_SURFACE!.phases[0]!;
const PHASE_2 = WITH_SURFACE!.phases[1]!;
type Tut = (typeof TUTORIALS)[number];
type Placement = import('../tutorialTypes.js').TutorialPlacement;
const { surfaces: _stockSurfaces, ...NO_SURFACES } = WITH_SURFACE!;

/** A stock-library tutorial placed only by `placements`, for one case (the circular case's device). */
function withTutorials(extra: { placements: Placement[] }[], run: () => void | Promise<void>): Promise<void> {
  const added = extra.map((over, i): Tut => ({ ...NO_SURFACES, id: `placed-${i}`, title: `Placed ${i}`, ...over }));
  TUTORIALS.push(...added);
  return Promise.resolve(run()).finally(() => { for (const tut of added) TUTORIALS.splice(TUTORIALS.indexOf(tut), 1); });
}

const cta = (): string | null | undefined => screen.getByText('Teach me this').closest('a')?.getAttribute('href');

describe('ADR 1378 D2 — the most specific place wins', () => {
  const declared = entriesFromDeclared([
    { path: '/things', children: true, tutorialId: 'under', title: 'Under' },
    { path: '/things/:id', tutorialId: 'pattern', title: 'Pattern' },
    { path: '/things/:id', query: { tab: 'money' }, tutorialId: 'tab', title: 'Tab' },
    { path: '/things/new', tutorialId: 'exact', title: 'Exact' },
  ]);
  const ids = (pathname: string, search = ''): string[] => matchEntries(declared, pathname, search).map((e) => e.tutorialId);

  it('exact path > pattern with a query > pattern > a page under a path', () => {
    expect(ids('/things/new', '?tab=money')).toEqual(['exact', 'tab', 'pattern', 'under']);
    expect(ids('/things/7', '?tab=money&x=1')).toEqual(['tab', 'pattern', 'under']);
    expect(ids('/things/7')).toEqual(['pattern', 'under']);
    expect(ids('/things/7/deep')).toEqual(['under']);
    expect(ids('/things')).toEqual(['under']); // `children` ALSO matches pages under the path; the path itself is an exact match
  });

  it('a query entry does not match another tab, or no tab', () => {
    expect(ids('/things/7', '?tab=schedule')).toEqual(['pattern', 'under']);
    expect(ids('/things/7', '?money=tab')).toEqual(['pattern', 'under']);
  });

  it('a section a page opens by its fragment outranks the page, and only for that fragment (ADR 1378 D2, 2026-12-28)', () => {
    const sections = entriesFromDeclared([
      { path: '/settings/:orgId', tutorialId: 'page', title: 'Settings' },
      { path: '/settings/:orgId', hash: 'billing', tutorialId: 'billing', title: 'Billing' },
      { path: '/settings/:orgId', hash: 'tax rates', tutorialId: 'tax', title: 'Tax rates' },
      { path: '/settings/:orgId', query: { tab: 'firm' }, hash: 'billing', tutorialId: 'both', title: 'Both' },
      { path: '/settings/new', tutorialId: 'exact', title: 'Exact' },
    ]);
    const at = (pathname: string, search = '', hash = ''): string[] => matchEntries(sections, pathname, search, hash).map((e) => e.tutorialId);
    expect(at('/settings/7', '', '#billing')).toEqual(['billing', 'page']);
    expect(at('/settings/7', '', '#tax%20rates')).toEqual(['tax', 'page']); // decoded before comparing
    expect(at('/settings/7', '', '#other')).toEqual(['page']);
    expect(at('/settings/7')).toEqual(['page']);
    expect(at('/settings/7', '?tab=firm', '#billing')).toEqual(['both', 'billing', 'page']);
    // A query and a fragment together still rank below an exact path.
    expect(at('/settings/new', '?tab=firm', '#billing')).toEqual(['exact', 'both', 'billing', 'page']);
    expect(at('/settings/7', '', '#%E0%A4%A')).toEqual(['page']); // a malformed escape matches nothing, and does not throw
  });

  it('a pattern never claims a sibling feature, and the same phase is offered once', () => {
    expect(ids('/things-archive/7')).toEqual([]);
    const twice = entriesFromDeclared([
      { path: '/a/:id', tutorialId: 't', phase: 2, title: 'P2' },
      { path: '/a', children: true, tutorialId: 't', phase: 2, title: 'P2' },
      { path: '/a', children: true, tutorialId: 't', phase: 3, title: 'P3' },
    ]);
    expect(matchEntries(twice, '/a/1').map((e) => e.phase)).toEqual([2, 3]);
  });

  it('every stock surface still resolves to the tutorial the surfaces rule picked (ADR 0488 D7, ADR 0490 2026-12-26)', () => {
    const entries = entriesFromTutorials(TUTORIALS);
    // The rule on main before placements: segment by segment, `*` for one segment
    // (scores 9, a named segment 10), each matching `?key=value` +5; the highest
    // score wins and registry order breaks a tie.
    const score = (surface: string, pathname: string, search: string): number => {
      const [path = '', query = ''] = surface.split('?');
      const want = path.split('/').filter(Boolean);
      const have = pathname.split('/').filter(Boolean);
      if (want.length === 0 || want.length > have.length) return 0;
      let n = 0;
      for (let i = 0; i < want.length; i++) {
        if (want[i] === '*') n += 9; else if (want[i] === have[i]) n += 10; else return 0;
      }
      const params = new URLSearchParams(search);
      for (const [k, v] of new URLSearchParams(query)) { if (params.get(k) !== v) return 0; n += 5; }
      return n;
    };
    const before = (pathname: string, search: string): string | undefined => {
      let best: string | undefined; let bestScore = 0;
      for (const tut of TUTORIALS) {
        const sc = Math.max(0, ...(tut.surfaces ?? []).map((s) => score(s, pathname, search)));
        if (sc > bestScore) { best = tut.id; bestScore = sc; }
      }
      return best;
    };
    const surfaces = TUTORIALS.flatMap((tut) => tut.surfaces ?? []);
    expect(surfaces.length).toBeGreaterThan(5);
    expect(surfaces.some((s) => s.includes('*'))).toBe(true);
    expect(surfaces.some((s) => s.includes('?'))).toBe(true);
    for (const s of surfaces) {
      const [path = '', query = ''] = s.split('?');
      const page = path.replace(/\*/g, 'c-1');
      const search = query ? `?${query}` : '';
      for (const pathname of [page, `${page}/some-record`]) {
        expect(matchEntries(entries, pathname, search)[0]?.tutorialId, `${pathname}${search}`).toBe(before(pathname, search));
      }
    }
  });
});

describe('ADR 1378 D2 — placements in the hint', () => {
  it('a route pattern with params offers the PHASE that teaches the page, and links to it', async () => {
    await withTutorials([{ placements: [{ path: '/things/:id/budget', phase: PHASE_2.number }] }], () => {
      renderAt('/things/42/budget');
      expect(screen.getByText(`New here? There is a tutorial for this: ${PHASE_2.title}.`)).toBeTruthy();
      expect(cta()).toBe(`/tutorials/placed-0#phase-${PHASE_2.number}`);
    });
  });

  it('a tab (query match) gets its own phase; the page without the tab gets the other', async () => {
    const placements: Placement[] = [{ path: '/things/:id', phase: PHASE_1.number }, { path: '/things/:id', query: { tab: 'money' }, phase: PHASE_2.number }];
    await withTutorials([{ placements }], () => {
      const tab = renderAt('/things/42?tab=money');
      expect(cta()).toBe(`/tutorials/placed-0#phase-${PHASE_2.number}`);
      tab.unmount();
      renderAt('/things/42');
      expect(cta()).toBe(`/tutorials/placed-0#phase-${PHASE_1.number}`);
    });
  });

  it('a second tutorial for the page sits behind a CLOSED "More for this page"', async () => {
    await withTutorials([
      { placements: [{ path: '/things/:id', children: true }] },
      { placements: [{ path: '/things/:id/budget', phase: PHASE_2.number }] },
    ], () => {
      const { container } = renderAt('/things/42/budget');
      expect(cta()).toBe(`/tutorials/placed-1#phase-${PHASE_2.number}`); // the more specific one is the primary
      const more = container.querySelector('details');
      expect(more?.open, 'the list never opens by itself').toBe(false);
      expect(more?.querySelector('summary')?.textContent).toBe('More for this page');
      const links = [...more!.querySelectorAll('a')];
      expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([['Placed 0', '/tutorials/placed-0']]);
      // One region, still labelled, with one primary action.
      expect(screen.getByRole('complementary', { name: 'Tutorial suggestion' })).toBeTruthy();
      expect(screen.getAllByText('Teach me this')).toHaveLength(1);
    });
  });

  it('two STOCK tutorials on one route keep the D7 behaviour: no "more" list', () => {
    const shared = TUTORIALS.flatMap((tut) => tut.surfaces ?? []).find((s, i, all) => all.indexOf(s) !== i);
    expect(shared, 'need a route two stock tutorials both teach').toBeTruthy();
    const { container } = renderAt(shared!);
    expect(screen.getByText('Teach me this')).toBeTruthy();
    expect(container.querySelector('details')).toBeNull();
  });

  it('a placement is dismissed by ITSELF: the same tutorial is still offered on its other page', async () => {
    const placements: Placement[] = [{ path: '/things/:id/budget', phase: PHASE_1.number }, { path: '/things/:id/schedule', phase: PHASE_2.number }];
    await withTutorials([{ placements }], () => {
      const first = renderAt('/things/42/budget');
      fireEvent.click(screen.getByText('Dismiss'));
      expect(screen.queryByText('Teach me this')).toBeNull();
      first.unmount();
      // Remembered per entry (and not as the bare tutorial id, which is the stock surfaces' rule).
      const stored = JSON.parse(localStorage.getItem(DISMISS_KEY) ?? '[]') as string[];
      expect(stored).toEqual([`p:placed-0#${PHASE_1.number}@/things/:id/budget`]);
      const again = renderAt('/things/7/budget');
      expect(screen.queryByText('Teach me this'), 'came back on the same page').toBeNull();
      again.unmount();
      renderAt('/things/42/schedule');
      expect(cta()).toBe(`/tutorials/placed-0#phase-${PHASE_2.number}`);
    });
  });

  it('dismissing dismisses everything shown, the "more" entries included', async () => {
    await withTutorials([
      { placements: [{ path: '/things/:id', children: true }] },
      { placements: [{ path: '/things/:id/budget' }] },
    ], () => {
      renderAt('/things/42/budget');
      fireEvent.click(screen.getByText('Dismiss'));
      expect(screen.queryByText('Teach me this'), 'the next entry took its place').toBeNull();
    });
  });

  it('a phase whose steps are all done is not offered; the tutorial\'s other phase still is', async () => {
    client.fetchTutorialProgress.mockResolvedValue({
      ok: true, persisted: true,
      rows: [{ tutorialId: 'placed-0', completedStepIds: PHASE_1.steps.map((s) => s.id), updatedAt: '2026-10-01T00:00:00.000Z' }],
    });
    const placements: Placement[] = [{ path: '/things/:id/budget', phase: PHASE_1.number }, { path: '/things/:id/schedule', phase: PHASE_2.number }];
    await withTutorials([{ placements }], async () => {
      const done = renderAt('/things/42/budget');
      await settleProgress();
      expect(screen.queryByText('Teach me this')).toBeNull();
      done.unmount();
      renderAt('/things/42/schedule');
      await settleProgress();
      expect(screen.getByText('Teach me this')).toBeTruthy();
    });
  });
});

describe('ADR 1378 D1 — an adopter\'s declared surfaces', () => {
  const CONFIG = {
    indexPath: '/help',
    readerPath: '/help/tutorials',
    surfaces: [{ path: '/things/:id', query: { tab: 'money' }, tutorialId: 'not-in-the-stock-registry', phase: 2, title: 'Budgets', key: 'things.money', stepIds: ['2.1', '2.2'] }],
  };

  it('with no declaration the seam is empty (the stock install)', () => {
    expect(collectAdopterTutorialsConfig({})).toBeNull();
    expect(collectAdopterTutorialsConfig({ '/src/adopter/features/a/tutorialsConfig.ts': { ADOPTER_TUTORIALS_CONFIG: null } })).toBeNull();
    expect(collectAdopterTutorialsConfig({
      '/src/adopter/features/b/tutorialsConfig.ts': { ADOPTER_TUTORIALS_CONFIG: { indexPath: '/b' } },
      '/src/adopter/features/a/tutorialsConfig.ts': { ADOPTER_TUTORIALS_CONFIG: CONFIG },
    })).toBe(CONFIG);
  });

  it('places from the declaration alone, and links into the adopter\'s reader at the phase', () => {
    seam.config = CONFIG;
    // The tutorial is not in the stock registry: the title and the link come from the declaration.
    expect(TUTORIALS.some((tut) => tut.id === 'not-in-the-stock-registry')).toBe(false);
    renderAt('/things/42?tab=money');
    expect(screen.getByText('New here? There is a tutorial for this: Budgets.')).toBeTruthy();
    expect(cta()).toBe('/help/tutorials/not-in-the-stock-registry#phase-2');
    fireEvent.click(screen.getByText('Dismiss'));
    expect(JSON.parse(localStorage.getItem(DISMISS_KEY) ?? '[]')).toEqual(['p:things.money']);
  });

  it('offers a section by the fragment in the address, and the page itself for any other fragment', () => {
    seam.config = { ...CONFIG, surfaces: [
      { path: '/settings', tutorialId: 'not-in-the-stock-registry', title: 'Settings' },
      { path: '/settings', hash: 'billing', tutorialId: 'not-in-the-stock-registry', phase: 2, title: 'Billing' },
    ] };
    const view = renderAt('/settings#billing');
    expect(screen.getByText('New here? There is a tutorial for this: Billing.')).toBeTruthy();
    expect(cta()).toBe('/help/tutorials/not-in-the-stock-registry#phase-2');
    view.unmount();
    renderAt('/settings#other');
    expect(screen.getByText('New here? There is a tutorial for this: Settings.')).toBeTruthy();
  });

  it('the stock tutorials it replaced are no longer offered on their routes', () => {
    seam.config = CONFIG;
    renderAt(WITH_SURFACE!.surfaces![0]!);
    expect(screen.queryByText('Teach me this')).toBeNull();
  });

  it('is silent on the adopter\'s own index and reader pages too', () => {
    seam.config = { ...CONFIG, surfaces: [{ path: '/help', children: true, tutorialId: 't', title: 'T' }, { path: '/help', tutorialId: 't', title: 'T' }] };
    for (const path of ['/help', '/help/tutorials/t', '/tutorials']) {
      const view = renderAt(path);
      expect(screen.queryByText('Teach me this'), path).toBeNull();
      view.unmount();
    }
  });

  it('declared step ids all done: not offered', async () => {
    seam.config = CONFIG;
    client.fetchTutorialProgress.mockResolvedValue({
      ok: true, persisted: true,
      rows: [{ tutorialId: 'not-in-the-stock-registry', completedStepIds: ['2.2', '2.1', '1.1'], updatedAt: '2026-10-01T00:00:00.000Z' }],
    });
    renderAt('/things/42?tab=money');
    await settleProgress();
    expect(screen.queryByText('Teach me this')).toBeNull();
  });
});
