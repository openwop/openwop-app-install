/**
 * Core-shrink Wave 1 (ADR 1241 P5, W1d) — tutorials left core with its own
 * `tutorials` toggle, default ON. The frontend half of "every lane degrades when
 * it is off" (ADR 1106 D3.2/D3.3):
 *  - the nav entry carries `featureId: 'tutorials'`, so the rail hides it;
 *  - the page renders a "turned off" state instead of the shipped library;
 *  - the "Teach me this" hint renders nothing and reads no progress.
 * And the stock case is unchanged: while access is still loading (the default
 * context) the page and hint render as before, so a default-ON workspace never
 * flashes an off state.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { makeFeatureAccess } from '../../../featureToggles/__testing__/makeFeatureAccess.js';

type Client = typeof import('../tutorialsClient.js');
const client = vi.hoisted(() => ({
  fetchTutorialProgress: vi.fn<Client['fetchTutorialProgress']>(), saveTutorialProgress: vi.fn<Client['saveTutorialProgress']>(),
  fetchTutorials: vi.fn<Client['fetchTutorials']>(), fetchTutorial: vi.fn<Client['fetchTutorial']>(),
}));
vi.mock('../tutorialsClient.js', () => client);

const access = vi.hoisted(() => ({ tutorials: 'on' as 'on' | 'off' | 'loading' }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: (id: string) => id === 'tutorials'
    ? makeFeatureAccess({ enabled: access.tutorials === 'on', loading: access.tutorials === 'loading' })
    : makeFeatureAccess({ enabled: false }),
}));

const { TutorialsPage } = await import('../TutorialsPage.js');
const { TutorialHint } = await import('../TutorialHint.js');
const { tutorialsFeature } = await import('../routes.js');
const { TUTORIALS } = await import('../registry.js');

const WITH_SURFACE = TUTORIALS.find((t) => (t.surfaces ?? []).length > 0)!;

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/tutorials']}>
      <Routes><Route path="/tutorials" element={<TutorialsPage />} /></Routes>
    </MemoryRouter>,
  );
}

async function settle(): Promise<void> {
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); });
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  access.tutorials = 'on';
  client.fetchTutorialProgress.mockResolvedValue({ ok: true, persisted: false, rows: [] });
  client.fetchTutorials.mockResolvedValue({ ok: true, degraded: false, tutorials: [] });
});

describe('core-shrink W1d — the tutorials toggle on the frontend', () => {
  it('the nav entry is gated on the tutorials toggle', () => {
    const index = tutorialsFeature.routes.find((r) => r.path === '/tutorials');
    expect(index?.nav?.featureId).toBe('tutorials');
  });

  it('ON: the page lists the shipped tutorials', async () => {
    renderPage();
    await settle();
    expect(screen.queryByText('Tutorials are turned off')).toBeNull();
    expect(screen.getByText(TUTORIALS[0]!.title)).toBeTruthy();
  });

  it('OFF: the page says tutorials are turned off and lists none', async () => {
    access.tutorials = 'off';
    renderPage();
    await settle();
    expect(screen.getByText('Tutorials are turned off')).toBeTruthy();
    expect(screen.queryByText(TUTORIALS[0]!.title)).toBeNull();
    expect(client.fetchTutorials).not.toHaveBeenCalled();
  });

  it('LOADING: the page renders as before (no off flash for a default-ON workspace)', async () => {
    access.tutorials = 'loading';
    renderPage();
    await settle();
    expect(screen.queryByText('Tutorials are turned off')).toBeNull();
    expect(screen.getByText(TUTORIALS[0]!.title)).toBeTruthy();
  });

  it('ON: the hint is offered on a route a tutorial teaches (the positive control)', async () => {
    render(<MemoryRouter initialEntries={[WITH_SURFACE.surfaces![0]!]}><TutorialHint /></MemoryRouter>);
    await settle();
    expect(screen.getByText('Teach me this')).toBeTruthy();
  });

  it('OFF: the hint renders nothing and reads no progress', async () => {
    access.tutorials = 'off';
    const { container } = render(<MemoryRouter initialEntries={[WITH_SURFACE.surfaces![0]!]}><TutorialHint /></MemoryRouter>);
    await settle();
    expect(screen.queryByText('Teach me this')).toBeNull();
    expect(container.innerHTML).toBe('');
    expect(client.fetchTutorialProgress).not.toHaveBeenCalled();
  });
});
