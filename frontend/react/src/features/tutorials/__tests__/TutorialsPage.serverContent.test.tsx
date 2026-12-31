/**
 * ADR 0488 D1/D3 — tutorial CONTENT is server-first with the in-tree floor.
 *
 * Found by the whole-program grade pass: P1 moved the narrative into the kernel
 * and P6's Tutor agent read it, but this page still rendered the in-tree
 * registry — so a workspace that EDITED a tutorial saw the edit from the Tutor
 * and the shipped text from the page. Two user-visible sources of truth for one
 * artifact.
 *
 * The behaviours worth pinning are the failure modes, not the happy path: a
 * failed read must floor to the shipped library, never to an empty catalog.
 *
 * DOUBLE GUARD (w52, probe tsc-failed came back vacuous by design): a FAILED
 * catalog read is floored twice — `!res.ok` returns before `server` is set (so
 * the in-tree TUTORIALS render), and even an EMPTY server map would show every
 * tutorial through the floor loop (`for (const t of TUTORIALS) if
 * (!server.has(t.id)) merged.push(t)`). Removing either alone changes nothing on
 * a failed read; the floor loop is witnessed on its own by 'a tutorial the server
 * does not know about…' (probe tsc-floor). Case 1 pins the user-visible outcome.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

type Client = typeof import('../tutorialsClient.js');
const client = vi.hoisted(() => ({
  fetchTutorialProgress: vi.fn<Client['fetchTutorialProgress']>(), saveTutorialProgress: vi.fn<Client['saveTutorialProgress']>(),
  fetchTutorials: vi.fn<Client['fetchTutorials']>(), fetchTutorial: vi.fn<Client['fetchTutorial']>(),
}));
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';
vi.mock('../tutorialsClient.js', () => client);
// Walkthroughs OFF; tutorials ON (its own toggle since core-shrink W1d).
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({ useFeatureAccess: (id: string) => makeFeatureAccess({ enabled: id === 'tutorials' }) }));

// ADR 1378 D1 — the adopter seam. Unset (the stock install, and every case that
// does not set it) leaves the reader on the stock registry and its own addresses.
type Seam = typeof import('../adopterTutorials.js');
type Library = typeof import('../adopterLibrary.js');
const seam = vi.hoisted(() => ({
  config: null as import('../adopterTutorials.js').AdopterTutorialsConfig | null,
  library: null as readonly import('../tutorialTypes.js').TutorialData[] | null,
}));
vi.mock('../adopterTutorials.js', async (importOriginal) => {
  const real = await importOriginal<Seam>();
  return { ...real, get ADOPTER_TUTORIALS_CONFIG() { return seam.config; } };
});
vi.mock('../adopterLibrary.js', async (importOriginal) => {
  const real = await importOriginal<Library>();
  return { ...real, get READER_LIBRARY() { return real.resolveLibrary(seam.config, seam.library ? { lib: { ADOPTER_TUTORIALS: seam.library } } : {}, real.READER_LIBRARY.tutorials); } };
});

const { TutorialsPage } = await import('../TutorialsPage.js');
const { TUTORIALS } = await import('../registry.js');
const { adopterTutorialsProblems, resolveLibrary } = await vi.importActual<Library>('../adopterLibrary.js');
const FIRST = TUTORIALS[0]!;

const renderList = () => render(
  <MemoryRouter initialEntries={['/tutorials']}>
    <Routes><Route path="/tutorials" element={<TutorialsPage />} /></Routes>
  </MemoryRouter>);

const renderDetail = (id = FIRST.id) => render(
  <MemoryRouter initialEntries={[`/tutorials/${id}`]}>
    <Routes><Route path="/tutorials/:tutorialId" element={<TutorialsPage />} /></Routes>
  </MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  seam.config = null;
  seam.library = null;
  client.fetchTutorialProgress.mockResolvedValue({ ok: true, persisted: false, rows: [] });
  client.saveTutorialProgress.mockResolvedValue({ ok: true });
  client.fetchTutorials.mockResolvedValue({ ok: true, degraded: false, tutorials: [] });
  client.fetchTutorial.mockResolvedValue({ ok: true, tutorial: null });
});

describe('ADR 0488 — server-first content with the in-tree floor', () => {
  it('a FAILED catalog read floors to the shipped library — never an empty catalog', async () => {
    client.fetchTutorials.mockResolvedValue({ ok: false, degraded: false, tutorials: [] });
    renderList();
    await waitFor(() => expect(client.fetchTutorials).toHaveBeenCalled());
    // Let the FAILED answer land before looking (the floor is also the pre-read state).
    await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });
    // Every shipped tutorial is still reachable.
    for (const t of TUTORIALS) expect(screen.getByText(t.title)).toBeTruthy();
  });

  it("a workspace's EDITED title wins over the shipped one (the whole point of the kernel lane)", async () => {
    client.fetchTutorials.mockResolvedValue({
      ok: true, degraded: false,
      tutorials: [{ ...FIRST, title: 'Our own renamed tutorial', source: 'kernel', customized: true }],
    });
    renderList();
    expect(await screen.findByText('Our own renamed tutorial')).toBeTruthy();
    expect(screen.queryByText(FIRST.title)).toBeNull();
  });

  it('a tutorial the server does not know about is still shown from the floor', async () => {
    // Dropping it would hide content the reader can legitimately open.
    client.fetchTutorials.mockResolvedValue({
      ok: true, degraded: false,
      tutorials: [{ ...FIRST, source: 'seed' }],
    });
    renderList();
    await waitFor(() => expect(client.fetchTutorials).toHaveBeenCalled());
    for (const t of TUTORIALS) expect(screen.getByText(t.title)).toBeTruthy();
  });

  it('the DETAIL page prefers the server copy', async () => {
    client.fetchTutorial.mockResolvedValue({
      ok: true, tutorial: { ...FIRST, hero: { ...FIRST.hero, title: 'Server hero' } },
    });
    renderDetail();
    expect(await screen.findByText('Server hero')).toBeTruthy();
  });

  it('a FAILED detail read floors to the in-tree copy rather than a not-found', async () => {
    client.fetchTutorial.mockResolvedValue({ ok: false, tutorial: null });
    renderDetail();
    await waitFor(() => expect(client.fetchTutorial).toHaveBeenCalled());
    expect(screen.getByText(FIRST.hero.title)).toBeTruthy();
  });

  it('an unknown slug is still not-found (the floor does not invent a tutorial)', async () => {
    renderDetail('no-such-tutorial');
    await waitFor(() => expect(client.fetchTutorial).toHaveBeenCalled());
    // The not-found state itself — a blank page would also have no hero.
    expect(await screen.findByText('Tutorial not found')).toBeTruthy();
    expect(screen.queryByText(FIRST.hero.title)).toBeNull();
  });
});

/** Let queued timers and resolved reads land. */
const settle = (): Promise<void> => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });

/**
 * ADR 1378 D3 — `#phase-N` opens the tutorial AT that phase. Sabotage-witnessed:
 * the focus call removed, and the "already honoured" guard removed (the server
 * copy's arrival then takes focus back from the step the learner moved to).
 */
describe('ADR 1378 D3 — a phase deep link', () => {
  const PHASE = FIRST.phases[1]!;
  const renderAtPhase = (hash: string) => render(
    <MemoryRouter initialEntries={[`/tutorials/${FIRST.id}${hash}`]}>
      <Routes><Route path="/tutorials/:tutorialId" element={<TutorialsPage />} /></Routes>
    </MemoryRouter>);

  it('moves focus to the phase heading named in the address', async () => {
    renderAtPhase(`#phase-${PHASE.number}`);
    await waitFor(() => expect(document.activeElement?.id).toBe(`phase-${PHASE.number}`));
    expect(document.activeElement?.tagName).toBe('H2');
    expect(document.activeElement?.textContent).toContain(PHASE.title);
  });

  it('does not take focus back when the page re-renders later (the server copy arriving)', async () => {
    let arrive: (v: Awaited<ReturnType<Client['fetchTutorial']>>) => void = () => {};
    client.fetchTutorial.mockReturnValue(new Promise((resolve) => { arrive = resolve; }));
    renderAtPhase(`#phase-${PHASE.number}`);
    await waitFor(() => expect(document.activeElement?.id).toBe(`phase-${PHASE.number}`));
    // The learner moves on to a step; then the server's copy lands and the detail re-renders.
    const step = screen.getAllByRole('button', { pressed: false })[0]!;
    step.focus();
    await act(async () => { arrive({ ok: true, tutorial: { ...FIRST, hero: { ...FIRST.hero, title: 'Server hero' } } }); });
    expect(await screen.findByText('Server hero')).toBeTruthy();
    await settle();
    expect(document.activeElement).toBe(step);
  });

  it('an address with no phase, or a phase the tutorial lacks, moves nothing', async () => {
    for (const hash of ['', '#phase-999', '#not-a-phase']) {
      const view = renderAtPhase(hash);
      await settle();
      expect(document.activeElement, hash || '(no hash)').toBe(document.body);
      view.unmount();
    }
  });
});

/**
 * ADR 1378 D1 — an adopter's library in the stock reader. Sabotage-witnessed:
 * the adopter library ignored, the server read left on for an adopter library,
 * the redirect removed, the redirect's "not at the index" guard removed (an
 * endless redirect), and the hard-coded `/tutorials` links restored.
 */
describe("ADR 1378 D1 — an adopter's library replaces the stock one", () => {
  const OURS = { ...FIRST, id: 'our-tutorial', title: 'Our own tutorial', hero: { title: 'Our hero', subtitle: 'Ours' } };
  const CONFIG = { indexPath: '/help', readerPath: '/help/tutorials' };
  const app = (at: string) => render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/tutorials" element={<TutorialsPage />} />
        <Route path="/tutorials/:tutorialId" element={<TutorialsPage />} />
        <Route path="/help" element={<p>the adopter index</p>} />
        <Route path="/library" element={<TutorialsPage />} />
        <Route path="/help/tutorials/:tutorialId" element={<TutorialsPage />} />
      </Routes>
    </MemoryRouter>);

  it('a library is used only with a declared config, and replaces the stock list whole', () => {
    const modules = { '/src/adopter/features/x/tutorialsLibrary.ts': { ADOPTER_TUTORIALS: [OURS] } };
    expect(resolveLibrary(null, modules, TUTORIALS)).toEqual({ tutorials: TUTORIALS, adopterOwned: false });
    expect(resolveLibrary({}, {}, TUTORIALS)).toEqual({ tutorials: TUTORIALS, adopterOwned: false });
    expect(resolveLibrary({}, modules, TUTORIALS)).toEqual({ tutorials: [OURS], adopterOwned: true });
  });

  it("the adopter's check names a surface its library cannot open", () => {
    const sound = { ...CONFIG, surfaces: [{ path: '/things/:id', tutorialId: OURS.id, phase: OURS.phases[0]!.number, title: 'T', stepIds: [OURS.phases[0]!.steps[0]!.id] }] };
    expect(adopterTutorialsProblems(sound, [OURS])).toEqual([]);
    const broken = { indexPath: 'help/', surfaces: [
      { path: '/a', tutorialId: 'missing', title: 'T' },
      { path: '/b', tutorialId: OURS.id, phase: 999, title: ' ', stepIds: ['no-such-step'] },
      { path: '/c', tutorialId: OURS.id, title: 'T', hash: '#billing' },
    ] };
    expect(adopterTutorialsProblems(broken, [OURS, OURS])).toEqual([
      "duplicate tutorial id 'our-tutorial'",
      "indexPath 'help/' must start with '/' and not end with one",
      "surface '/a': no tutorial 'missing'",
      "surface '/b': empty title",
      "surface '/b': tutorial 'our-tutorial' has no phase 999",
      "surface '/b': tutorial 'our-tutorial' has no step 'no-such-step'",
      "surface '/c': hash must be the fragment without its '#'",
    ]);
  });

  it('opens an adopter tutorial at the adopter\'s reader address, and "All tutorials" leads to its index', async () => {
    seam.config = CONFIG; seam.library = [OURS];
    app('/help/tutorials/our-tutorial');
    expect(screen.getByText('Our hero')).toBeTruthy();
    expect(screen.getByText('← All tutorials').getAttribute('href')).toBe('/help');
    await settle();
    // The backend does not know an adopter's tutorials: no content read, progress still read.
    expect(client.fetchTutorial).not.toHaveBeenCalled();
    expect(client.fetchTutorialProgress).toHaveBeenCalled();
  });

  it('a stock tutorial is gone: not found, even though the server would still serve it', async () => {
    seam.config = CONFIG; seam.library = [OURS];
    client.fetchTutorial.mockResolvedValue({ ok: true, tutorial: FIRST });
    app(`/tutorials/${FIRST.id}`);
    await settle();
    expect(screen.getByText('Tutorial not found')).toBeTruthy();
    expect(screen.queryByText(FIRST.hero.title)).toBeNull();
    expect(screen.getByText('← All tutorials').getAttribute('href')).toBe('/help');
  });

  it('the stock list route leads to the adopter\'s index', async () => {
    seam.config = CONFIG; seam.library = [OURS];
    app('/tutorials');
    expect(await screen.findByText('the adopter index')).toBeTruthy();
  });

  it('mounted AS the index, the list shows the adopter library and links into its reader', async () => {
    seam.config = { indexPath: '/library', readerPath: '/help/tutorials' }; seam.library = [OURS];
    app('/library');
    await settle();
    expect(screen.getByText('Our own tutorial').closest('a')?.getAttribute('href')).toBe('/help/tutorials/our-tutorial');
    expect(screen.queryByText(FIRST.title)).toBeNull();
    expect(client.fetchTutorials).not.toHaveBeenCalled();
  });

  it('with an empty seam the stock list, links and server reads are unchanged', async () => {
    renderList();
    await waitFor(() => expect(client.fetchTutorials).toHaveBeenCalled());
    expect(screen.getByText(FIRST.title).closest('a')?.getAttribute('href')).toBe(`/tutorials/${FIRST.id}`);
    renderDetail();
    await waitFor(() => expect(client.fetchTutorial).toHaveBeenCalledWith(FIRST.id));
    expect(screen.getByText('← All tutorials').getAttribute('href')).toBe('/tutorials');
  });
});
