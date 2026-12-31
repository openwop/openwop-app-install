/**
 * ADR 1090 — feature-contributed project tabs. A contributed tab appears after
 * the host's own, deep-links by `?tab=`, renders with the project and write
 * access, and follows its feature's visibility; a key that repeats a host tab
 * is dropped, and a hidden tab's deep link falls back to Overview.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const getProject = vi.fn();
const visible = vi.hoisted(() => ({ ids: new Set<string>(['demo']) }));
const shape = vi.hoisted(() => ({ hidden: undefined as string[] | undefined, order: undefined as string[] | undefined }));
vi.mock('../adopterProjectTabs.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ADOPTER_PROJECT_TABS_LAYER: shape }));

vi.mock('../projectsClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getProject: (id: string) => getProject(id),
  listProjectMembers: vi.fn(async () => ({ members: [], visibility: 'org' })),
}));
vi.mock('../../../client/accessClient.js', () => ({
  listMembers: vi.fn(async () => []),
  getEffectiveAccess: vi.fn(async () => ({ scopes: ['workspace:write'] })),
}));
vi.mock('../../../agents/rosterClient.js', () => ({ listRoster: vi.fn(async () => []) }));
// The Overview tab's strategy chips read the strategy feature; not under test here.
vi.mock('../../strategy/StrategyAlignment.js', () => ({ ProjectStrategyChips: () => null }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useFeatureVisible: () => (id?: string) => !!id && visible.ids.has(id),
}));
vi.mock('../../registry.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  featureProjectTabs: () => [
    { featureId: 'demo', key: 'client-view', label: 'Client view', forRoles: ['observer'], render: () => <p>client</p> },
    { featureId: 'demo', key: 'home', label: 'Studio home', order: 1, isHome: (p: { id: string }) => p.id === 'p-home', render: (p: { project: { name: string }; canWrite: boolean }) => <p>Home for {p.project.name}, {p.canWrite ? 'writable' : 'read only'}</p> },
    { featureId: 'demo', key: 'members', label: 'Shadow members', render: () => <p>shadow</p> },
  ],
}));

import { ProjectDetailPage } from '../ProjectDetailPage.js';
import { collectAdopterProjectTabs, projectTabsProblems, shapeProjectTabs } from '../adopterProjectTabs.js';

const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
const show = (url: string) => render(<MemoryRouter initialEntries={[url]}><ProjectDetailPage /></MemoryRouter>);

beforeEach(() => {
  getProject.mockReset();
  getProject.mockResolvedValue({ id: 'p1', tenantId: 't', orgId: 'org-1', name: 'Atlas', workflows: [], boardId: 'b1', canWrite: true });
  visible.ids = new Set(['demo']);
  shape.hidden = undefined; shape.order = undefined;
});
afterEach(cleanup);

describe('ADR 1095 — role-limited tabs', () => {
  const base = { id: 'p1', tenantId: 't', orgId: 'org-1', name: 'Atlas', workflows: [], boardId: 'b1' };
  it('shows to a listed role, hides from others, and always shows to a writer', async () => {
    getProject.mockResolvedValue({ ...base, canWrite: false, myRole: 'observer' });
    show('/projects/p1'); await settle();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Client view' })).toBeTruthy());
    cleanup();
    getProject.mockResolvedValue({ ...base, canWrite: false, myRole: 'contributor' });
    show('/projects/p1?tab=client-view'); await settle();
    await waitFor(() => expect(screen.getAllByRole('tab').length).toBeGreaterThan(0));
    expect(screen.queryByRole('tab', { name: 'Client view' })).toBeNull();
    expect(screen.getByRole('tab', { selected: true }).textContent).toMatch(/overview/i);
    cleanup();
    getProject.mockResolvedValue({ ...base, canWrite: true });
    show('/projects/p1'); await settle();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Client view' })).toBeTruthy());
  });
});

describe('ADR 1090 — contributed project tabs', () => {
  it('adds the tab after the host tabs and deep-links to it', async () => {
    show('/projects/p1?tab=home');
    await settle();
    await waitFor(() => expect(screen.getByText('Home for Atlas, writable')).toBeTruthy());
    const tabs = screen.getAllByRole('tab').map((t) => t.textContent);
    expect(tabs[tabs.length - 1]).toBe('Studio home');
    expect(screen.getByRole('tab', { name: 'Studio home', selected: true })).toBeTruthy();
  });

  it('drops a key that repeats a host tab', async () => {
    show('/projects/p1?tab=members');
    await settle();
    await waitFor(() => expect(screen.getAllByRole('tab').length).toBeGreaterThan(0));
    expect(screen.queryByRole('tab', { name: 'Shadow members' })).toBeNull();
    expect(screen.queryByText('shadow')).toBeNull();
  });

  it('a hidden feature hides its tab, and its deep link falls back to Overview', async () => {
    visible.ids = new Set();
    show('/projects/p1?tab=home');
    await settle();
    await waitFor(() => expect(screen.getAllByRole('tab').length).toBeGreaterThan(0));
    expect(screen.queryByRole('tab', { name: 'Studio home' })).toBeNull();
    expect(screen.getByRole('tab', { selected: true }).textContent).toMatch(/overview/i);
  });
});

describe('ADR 1090 P2 — the tab a project opens on, and the adopter\'s tab bar (issue 5793)', () => {
  const at = (id: string) => ({ id, tenantId: 't', orgId: 'org-1', name: 'Atlas', workflows: [], boardId: 'b1', canWrite: true });
  const opened = async (url: string): Promise<string | null> => {
    show(url); await settle();
    await waitFor(() => expect(screen.getAllByRole('tab').length).toBeGreaterThan(0));
    return screen.getByRole('tab', { selected: true }).textContent;
  };
  const bar = () => screen.getAllByRole('tab').map((t) => t.textContent);

  it('opens on the tab that calls the project home; the address wins, and an unrecognised project opens on Overview', async () => {
    getProject.mockResolvedValue(at('p-home'));
    expect(await opened('/projects/p-home')).toBe('Studio home');
    cleanup();
    expect(await opened('/projects/p-home?tab=overview')).toBe('Overview');
    cleanup();
    visible.ids = new Set();
    expect(await opened('/projects/p-home'), 'a feature that is off has no home').toBe('Overview');
    cleanup();
    visible.ids = new Set(['demo']);
    getProject.mockResolvedValue(at('p1'));
    expect(await opened('/projects/p1')).toBe('Overview');
  });

  it('hides and reorders tabs; a link to a hidden tab still opens it, and hiding Overview opens the first tab', async () => {
    shape.order = ['home', 'board'];
    shape.hidden = ['members', 'overview'];
    expect(await opened('/projects/p1')).toBe('Studio home');
    expect(bar().slice(0, 2)).toEqual(['Studio home', 'Board']);
    expect(bar()).not.toContain('Members');
    expect(bar()).not.toContain('Overview');
    expect(bar()).toContain('Memory');
    cleanup();
    expect(await opened('/projects/p1?tab=members')).toBe('Members');
    expect(bar()).not.toContain('Overview');
  });

  it('shape and check: unlisted tabs keep their order, and a wrong value is named', () => {
    const keys = ['overview', 'board', 'memory', 'files'];
    expect(shapeProjectTabs(keys, {}, null)).toEqual(keys);
    expect(shapeProjectTabs(keys, { order: ['files', 'gone', 'files'], hidden: ['board'] }, null)).toEqual(['files', 'overview', 'memory']);
    expect(collectAdopterProjectTabs({})).toEqual({});
    expect(projectTabsProblems({ order: ['files'], hidden: ['memory'] }, keys)).toEqual([]);
    const typo: Record<string, string[]> = { hide: ['memory'], hidden: ['memry', 'board'], order: ['board', 'board'] };
    expect(projectTabsProblems(typo, keys)).toEqual([
      'unknown field hide', 'hidden: no project tab "memry"', 'order: "board" is listed twice',
      '"board" is both hidden and ordered', '"board" is both hidden and ordered',
    ]);
    expect(projectTabsProblems({ hidden: keys }, keys)).toEqual(['every tab is hidden']);
  });
});
