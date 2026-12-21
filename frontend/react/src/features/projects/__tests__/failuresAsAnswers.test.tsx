/**
 * UX_UPGRADE-projects ROUND 2 — the four places a FAILURE was still being
 * rendered as an ANSWER about the workspace, and the one place a failed action
 * destroyed the screen it failed on.
 *
 *  - PRJ2-M2: `listWorkflowSummaries` failing truncated the ASSIGN PICKER to the
 *    in-tree role templates. Round 1 (PRJ-G2) fixed how that failure reads in
 *    the portfolio list above it and left the picker below silently asserting
 *    completeness — the same read, the same failure, one component apart.
 *  - PRJ2-M3: ONE `error` state served both the load and the delete, so a delete
 *    that changed NOTHING replaced the entire project with a bare error notice.
 *  - PRJ2-M4: `listOrgs` and `getEffectiveAccess` failed into `catch {}` /
 *    `catch(false)` — an empty workspace picker and a vanished create form,
 *    both indistinguishable from a real answer about this workspace.
 *  - PRJ2-M5: the charter caps are enforced by SILENT TRUNCATION on a
 *    full-replace PATCH that answers 200, so the editor now refuses the save.
 *
 * Sabotage-witnessed (wave 13, w13g4-faa-*): the `{mineFailed ? …}` notice, `mine` in
 * `assignable`, `setActionError`→`setLoadError` on delete, the `loadError` early return,
 * `orgsFailed` wiring, both `setAccessFailed` writes, the Save `disabled` overflow rule,
 * the objective-count / goal-length overflow terms, the goal `maxLength`, and the
 * objectives split in `onSave` each turn their case below red.
 *
 * Issue 5921 (w118, `w118g4-faa-*`): creating opens a dialog from the header — no
 * name field before it opens (forcing it open reds), the empty state offers the same
 * button (dropping it reds), the create trims the name and writes to the CHOSEN org
 * (two orgs; sending the first org reds), closes and refreshes (dropping the refresh
 * reds on the card count), and a failed create shows the localized reason, never the
 * client message (re-throwing the raw error reds on the dialog text).
 *
 * No live fetch (ADR 0661): every read the rendered tree makes is mocked here,
 * including `getDeletePreview` (the delete path's first read) and the Overview
 * tab's strategy chips (another feature's read).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { DeleteProjectReceipt, Org, PortfolioRow, Project, ProjectCharter } from '../projectsClient.js';
import type { WorkflowSummaryDTO } from '../../../workflows/workflowsClient.js';
import type { EffectiveAccess } from '../../../client/accessClient.js';

// Typed against the real client signatures, so every fixture below is production-shaped.
const listWorkflowSummaries = vi.fn<() => Promise<WorkflowSummaryDTO[]>>();
const listPortfolio = vi.fn<() => Promise<PortfolioRow[]>>();
const listOrgs = vi.fn<() => Promise<Org[]>>();
const getEffectiveAccess = vi.fn<() => Promise<EffectiveAccess>>();
const getProject = vi.fn<(id: string) => Promise<Project>>();
const deleteProject = vi.fn<(id: string) => Promise<DeleteProjectReceipt>>();
const updateCharter = vi.fn<(id: string, c: ProjectCharter | null) => Promise<Project>>();
const createProject = vi.fn<(orgId: string, name: string) => Promise<Project>>();

vi.mock('../../../workflows/workflowsClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listWorkflowSummaries: () => listWorkflowSummaries(),
  getWorkflowRunInputs: vi.fn(async () => []),
}));
vi.mock('../projectsClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listPortfolio: () => listPortfolio(),
  listOrgs: () => listOrgs(),
  getProject: (id: string) => getProject(id),
  deleteProject: (id: string) => deleteProject(id),
  updateCharter: (id: string, c: ProjectCharter | null) => updateCharter(id, c),
  createProject: (orgId: string, name: string) => createProject(orgId, name),
  updateWorkflows: vi.fn(async () => ({})),
  getDeletePreview: vi.fn(async () => ({ canvases: 0, documents: 0, entities: 0, priorityLists: 0, teamLedger: 0 })),
}));
// The Overview tab's strategy chips are another feature's read; not under test here.
vi.mock('../../strategy/StrategyAlignment.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ProjectStrategyChips: () => null }));
vi.mock('../../../client/accessClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getEffectiveAccess: () => getEffectiveAccess(),
}));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
// The confirm dialog is a portal + a promise; the tests below are about what
// happens AFTER the user confirms, so it always resolves true.
vi.mock('../../../ui/confirm.js', () => ({ confirm: vi.fn(async () => true) }));

import { ProjectWorkflowsTab } from '../ProjectWorkflowsTab.js';
import { ProjectsPage } from '../ProjectsPage.js';
import { ProjectDetailPage } from '../ProjectDetailPage.js';
import { ProjectOverviewTab } from '../ProjectOverviewTab.js';

const PROJECT: Project = {
  id: 'p1', tenantId: 't', orgId: 'org-1', name: 'Atlas', workflows: [], boardId: 'b1', canWrite: true,
};

/** The same project as the list page reads it (ADR 1094 portfolio row). */
const ROW: PortfolioRow = { id: 'p1', orgId: 'org-1', name: 'Atlas', status: 'active', access: 'write', health: { manual: null }, memberCount: 0 };

const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

beforeEach(() => {
  for (const m of [listWorkflowSummaries, listPortfolio, listOrgs, getEffectiveAccess, getProject, deleteProject, updateCharter, createProject]) m.mockReset();
  createProject.mockResolvedValue(PROJECT);
  listWorkflowSummaries.mockResolvedValue([{ workflowId: 'wf-mine', kind: 'workflow', name: 'My real workflow', nodeCount: 3, createdAt: '2026-06-01T00:00:00.000Z', updatedAt: '2026-06-02T00:00:00.000Z' }]);
  listPortfolio.mockResolvedValue([]);
  listOrgs.mockResolvedValue([{ orgId: 'org-1', name: 'Acme' }]);
  getEffectiveAccess.mockResolvedValue({ roles: [], scopes: ['workspace:write'], basis: 'member' });
  getProject.mockResolvedValue(PROJECT);
  deleteProject.mockResolvedValue({ deleted: true, memoryEntriesCleared: 0, schedulesCleared: 0, conversationsDeleted: 0 });
  updateCharter.mockResolvedValue(PROJECT);
});
afterEach(cleanup);

describe('issue 5921 — creating a project opens a dialog from the header', () => {
  const view = async (): Promise<void> => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await settle();
  };
  const openDialog = async (): Promise<void> => {
    fireEvent.click((await screen.findAllByRole('button', { name: /new project/i }))[0]!);
  };

  it('keeps the list free of the form: the page shows no name field until the dialog opens', async () => {
    await view();
    expect(screen.queryByLabelText(/new project name/i)).toBeNull();
    await openDialog();
    expect(screen.getByRole('dialog', { name: /new project/i })).toBeTruthy();
    expect(screen.getByLabelText(/new project name/i)).toBeTruthy();
  });

  it('an empty list offers the same button', async () => {
    await view();
    expect(screen.getAllByRole('button', { name: /new project/i })).toHaveLength(2);
    expect(screen.queryByText(/create one above/i)).toBeNull();
  });

  it('creates in the chosen org, closes, and refreshes the list', async () => {
    // Two orgs, the SECOND chosen: a write to the default first org is a different value.
    listOrgs.mockResolvedValue([{ orgId: 'org-1', name: 'Acme' }, { orgId: 'org-2', name: 'Beta' }]);
    await view();
    await openDialog();
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'org-2' } });
    fireEvent.change(screen.getByLabelText(/new project name/i), { target: { value: '  Launch Q3 ' } });
    listPortfolio.mockResolvedValue([ROW]);
    expect(screen.queryAllByText('Atlas')).toHaveLength(0); // the list is empty before the create
    fireEvent.click(screen.getByRole('button', { name: /create project/i }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(createProject).toHaveBeenCalledTimes(1);
    expect(createProject).toHaveBeenCalledWith('org-2', 'Launch Q3');
    await settle();
    expect(screen.queryAllByText('Atlas')).toHaveLength(1); // the refreshed list, read after it settled
  });

  it('a failed create keeps the dialog open with the localized reason inside, never the client message', async () => {
    createProject.mockRejectedValue(Object.assign(new Error('createProject failed (403)'), { status: 403 }));
    await view();
    await openDialog();
    fireEvent.change(screen.getByLabelText(/new project name/i), { target: { value: 'Atlas' } });
    fireEvent.click(screen.getByRole('button', { name: /create project/i }));
    const dialog = screen.getByRole('dialog', { name: /new project/i });
    await waitFor(() => expect(createProject).toHaveBeenCalledTimes(1));
    await settle(); // the rejection has been handled; the dialog text is final
    expect(dialog.textContent).toContain('Failed to create the project.');
    expect(dialog.textContent).toContain("You don't have permission to do that here.");
    expect(dialog.textContent).not.toContain('createProject failed');
  });
});

describe('PRJ2-M2 — the assign picker stopped claiming to be complete', () => {
  const view = async (): Promise<void> => {
    render(<MemoryRouter><ProjectWorkflowsTab projectId="p1" workflows={[]} canWrite onSaved={() => {}} /></MemoryRouter>);
    await settle();
  };

  it('discloses that the list is missing the user’s own workflows when the read failed', async () => {
    listWorkflowSummaries.mockRejectedValue(new Error('boom'));
    await view();
    await waitFor(() => expect(listWorkflowSummaries).toHaveBeenCalled());
    await settle();
    // Not "no workflows" — the honest claim is that THIS LIST is short. Read after the
    // failure settled, so a missing disclosure reds on the count, not on a timeout.
    expect(screen.queryAllByText(/only the built-in templates/i)).toHaveLength(1);
  });

  it('says nothing when the read succeeded (the negative control)', async () => {
    await view();
    await waitFor(() => expect(listWorkflowSummaries).toHaveBeenCalled());
    expect(screen.queryByText(/only the built-in templates/i)).toBeNull();
    // …and the workflow it loaded is genuinely offered, so the control above is
    // asserting on a picker that WORKS rather than one that is empty anyway.
    expect(screen.getByRole('option', { name: 'My real workflow' })).toBeTruthy();
  });
});

describe('PRJ2-M3 — a failed delete no longer destroys the project it failed on', () => {
  const view = async (): Promise<void> => {
    render(<MemoryRouter><ProjectDetailPage /></MemoryRouter>);
    await settle();
  };

  it('keeps the project on screen and reports the failure inside it', async () => {
    deleteProject.mockRejectedValue(Object.assign(new Error('nope'), { status: 403 }));
    await view();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Atlas' })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    await settle();

    expect(await screen.findByText(/Failed to delete the project/i)).toBeTruthy();
    // The whole point: the project — its header, its tabs, the user's place in
    // them — survived an action that changed nothing.
    expect(screen.getByRole('heading', { name: 'Atlas' })).toBeTruthy();
    expect(screen.getByRole('tablist')).toBeTruthy();
  });

  it('a failed LOAD still replaces the page, because there is nothing to keep', async () => {
    getProject.mockRejectedValue(Object.assign(new Error('gone'), { status: 500 }));
    await view();
    // The localized `common:error_server` sentence — NOT `getProject failed (500)`.
    expect(await screen.findByText(/went wrong on our end/i)).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
  });
});

describe('PRJ2-M4 — the two reads that gate project creation', () => {
  const view = async (): Promise<void> => {
    render(<MemoryRouter><ProjectsPage /></MemoryRouter>);
    await settle();
  };

  it('a failed org read is not an empty workspace list — and replaces the picker, not decorates it', async () => {
    listOrgs.mockRejectedValue(new Error('boom'));
    await view();
    // issue 5921 — the create form now opens in a dialog from the header button.
    fireEvent.click((await screen.findAllByRole('button', { name: /new project/i }))[0]!); // the header's; the empty state offers the same
    // The shared `OrgSelectionState` (this page migrated to it — see the
    // org-selection ratchet). Its failed branch names the consequence…
    expect(await screen.findByText(/workspace list/i)).toBeTruthy();
    // …offers a retry, because the read is the only place the fetch happens…
    expect(screen.getByRole('button', { name: /retry|try again/i })).toBeTruthy();
    // …and REPLACES the form's controls. The bespoke notice this round first
    // shipped sat below a workspace `<select>` and a permanently dead Create
    // button, which is the ordering bug the shared component exists to encode.
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button', { name: /create project/i })).toBeNull();
  });

  it('a failed access read says the permission was UNCHECKED, not denied', async () => {
    getEffectiveAccess.mockRejectedValue(new Error('boom'));
    await view();
    expect(await screen.findByText(/could not check your permissions/i)).toBeTruthy();
    // Still fail-closed — the disclosure replaces the form, it does not restore it:
    // no button opens it (issue 5921) and no create button exists.
    expect(screen.queryByRole('button', { name: /new project/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /create project/i })).toBeNull();
  });

  it('says neither thing when both reads succeed (the negative control)', async () => {
    await view();
    fireEvent.click((await screen.findAllByRole('button', { name: /new project/i }))[0]!); // the header's; the empty state offers the same
    await waitFor(() => expect(screen.getByRole('button', { name: /create project/i })).toBeTruthy());
    // PRJC-8 — this used to assert absence of /Your workspaces could not be
    // loaded/, a sentence NO branch renders (the real failure copy is
    // `orgStateFailedTitle` "Could not load your organizations" + a body naming
    // the "workspace list"), so the line passed even if the failure branch
    // rendered in the success case. Match what the failure branch ACTUALLY
    // renders — the same /workspace list/i the positive test above matches.
    expect(screen.queryByText(/workspace list/i)).toBeNull();
    expect(screen.queryByText(/could not check your permissions/i)).toBeNull();
  });
});

describe('PRJ2-M5 — the charter editor refuses a save the server would silently trim', () => {
  const edit = async (charter?: ProjectCharter): Promise<void> => {
    render(<MemoryRouter><ProjectOverviewTab project={{ ...PROJECT, ...(charter ? { charter } : {}) }} canWrite onSaved={() => {}} /></MemoryRouter>);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /add a charter|^edit$/i }));
    await settle();
  };

  const saveButton = (): HTMLButtonElement => screen.getByRole('button', { name: /save charter/i }) as HTMLButtonElement;

  it('blocks the save and names the overflow when there are more objectives than the server keeps', async () => {
    await edit();
    fireEvent.change(screen.getByLabelText(/objectives/i), {
      target: { value: Array.from({ length: 23 }, (_, i) => `objective ${i}`).join('\n') },
    });
    await settle();
    expect(saveButton().disabled).toBe(true);
    expect(screen.getByText(/objective\(s\) over the limit of 20/i).textContent).toMatch(/^3 objective\(s\) over the limit of 20/);
    fireEvent.click(saveButton());
    await settle();
    // The defect: the old editor sent all 23, got a 200 back, and reported
    // success while three of them had ceased to exist.
    expect(updateCharter).not.toHaveBeenCalled();
  });

  it('caps the goal field at the length the server keeps, so it cannot be trimmed after the fact', async () => {
    await edit();
    expect(screen.getByLabelText(/goal/i).getAttribute('maxlength')).toBe('200');
  });

  it('blocks a charter that ARRIVED over the length cap — `maxLength` cannot shorten it', async () => {
    // `maxLength` restricts typing, not a value loaded from the server. A goal
    // that predates the cap (or survives one being lowered) opened over-limit
    // with Save enabled and was silently trimmed on write — the very defect
    // the caps exist to close, surviving inside the fix for it.
    await edit({ goal: 'g'.repeat(240) });
    expect(saveButton().disabled).toBe(true);
    expect(screen.getByText(/goal is longer than 200 characters/i)).toBeTruthy();
  });

  it('saves normally when everything is within the caps (the negative control)', async () => {
    await edit();
    fireEvent.change(screen.getByLabelText(/objectives/i), { target: { value: 'ship it\nreview it' } });
    await settle();
    expect(screen.queryByText(/over the limit/i)).toBeNull();
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(saveButton());
    await settle();
    expect(updateCharter).toHaveBeenCalledWith('p1', expect.objectContaining({ objectives: ['ship it', 'review it'] }));
  });
});

//
// ADR 1271 — the projects page on the portfolio read.
// - the count line and one filter chip per phase, each with its count and
// aria-pressed; a chip filters the list, and an empty phase says so;
// - with no phase provider the chips are the charter statuses;
// - with one, they are the provider's phases in `order`, plus "No phase";
// - search matches the provider's subtitle;
// - the Board puts each project in its phase's column; a stored 'grid'
// choice opens the Board;
// - `listPortfolio` follows `nextCursor` so the list is never cut at a page.
//
// Folded from projectPhases.test.tsx (test-file cap). The file-level mocks above
// (listPortfolio, listOrgs, getEffectiveAccess) are the same ones it declared.
describe('ADR 1271 — the projects page on the portfolio read', () => {

  const settle = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };
  const row = (id: string, name: string, extra: Partial<PortfolioRow> = {}): PortfolioRow => ({
    id, orgId: 'org-1', name, status: 'active', access: 'write', health: { manual: null }, memberCount: 1, ...extra,
  });
  const chip = (name: RegExp): HTMLElement => within(screen.getByRole('group', { name: 'Filter by phase' })).getByRole('button', { name });
  const chipLabels = (): string[] => within(screen.getByRole('group', { name: 'Filter by phase' })).getAllByRole('button').map((b) => b.textContent ?? '');
  const view = async (): Promise<void> => { render(<MemoryRouter><ProjectsPage /></MemoryRouter>); await settle(); };

  beforeEach(() => { localStorage.clear(); });

  describe('no phase provider — the statuses are the phases', () => {
    beforeEach(() => {
      listPortfolio.mockResolvedValue([
        row('a', 'Atlas', { status: 'planning' }),
        row('b', 'Birch', { lead: { ref: 'user:u1', name: 'Rae Lin' }, next: { text: 'Site visit', dueDate: '2027-03-01' } }),
        row('c', 'Cedar', { status: 'done' }),
      ]);
    });

    it('counts, chips with counts and aria-pressed, filtering, and the empty phase line', async () => {
      await view();
      expect(screen.getByText('3 projects · 2 open')).toBeTruthy();
      expect(chipLabels()).toEqual(['All 3', 'Planning 1', 'Active 1', 'Paused 0', 'Done 1']);
      expect(chip(/^All/).getAttribute('aria-pressed')).toBe('true');
      // The List is a table: Phase chip, lead and next step in their columns.
      const birch = screen.getByRole('rowheader', { name: /Birch/ }).closest('tr')!;
      expect(within(birch).getByText('Active')).toBeTruthy();
      expect(within(birch).getByText('Rae Lin')).toBeTruthy();
      expect(within(birch).getByText(/^Site visit · /)).toBeTruthy();

      fireEvent.click(chip(/^Planning/));
      expect(chip(/^Planning/).getAttribute('aria-pressed')).toBe('true');
      expect(chip(/^All/).getAttribute('aria-pressed')).toBe('false');
      expect(screen.getByText('Atlas')).toBeTruthy();
      expect(screen.queryByText('Birch')).toBeNull();

      fireEvent.click(chip(/^Paused/));
      expect(screen.getByText('No projects in this phase.')).toBeTruthy();
    });
  });

  describe('a phase provider answered', () => {
    beforeEach(() => {
      listPortfolio.mockResolvedValue([
        row('a', 'Atlas', { phase: { id: 'design', label: 'Design', order: 2, providerId: 'p' }, subtitle: 'Hale family' }),
        row('b', 'Birch', { phase: { id: 'concept', label: 'Concept', order: 1, providerId: 'p' }, subtitle: 'Ortiz residence' }),
        row('c', 'Cedar', { phase: { id: 'design', label: 'Design', order: 2, providerId: 'p' } }),
        row('d', 'Dune'),
      ]);
    });

    it("chips are the provider's phases in order, then No phase", async () => {
      await view();
      expect(chipLabels()).toEqual(['All 4', 'Concept 1', 'Design 2', 'No phase 1']);
      expect(screen.getByText('Hale family')).toBeTruthy();
      fireEvent.click(chip(/^Design/));
      expect(screen.getByText('Atlas')).toBeTruthy();
      expect(screen.getByText('Cedar')).toBeTruthy();
      expect(screen.queryByText('Birch')).toBeNull();
    });

    it('search matches the subtitle, and the chip counts follow it', async () => {
      await view();
      fireEvent.change(screen.getByRole('searchbox', { name: /search projects/i }), { target: { value: 'ortiz' } });
      expect(screen.getByText('Birch')).toBeTruthy();
      expect(screen.queryByText('Atlas')).toBeNull();
      expect(chipLabels()).toEqual(['All 1', 'Concept 1', 'Design 0', 'No phase 0']);
    });

    it('the Board puts each project in its phase column', async () => {
      await view();
      fireEvent.click(screen.getByRole('button', { name: 'Board' }));
      const design = screen.getByRole('region', { name: 'Design' });
      expect(within(design).getByText('Atlas')).toBeTruthy();
      expect(within(design).getByText('Cedar')).toBeTruthy();
      expect(within(design).queryByText('Birch')).toBeNull();
      expect(within(screen.getByRole('region', { name: 'Concept' })).getByText('Birch')).toBeTruthy();
      expect(within(screen.getByRole('region', { name: 'No phase' })).getByText('Dune')).toBeTruthy();
    });

    it("a stored 'grid' choice opens the Board", async () => {
      localStorage.setItem('openwop:view:projects', 'grid');
      await view();
      expect(screen.getByRole('button', { name: 'Board' }).getAttribute('aria-pressed')).toBe('true');
      expect(screen.getByRole('region', { name: 'Projects by phase' })).toBeTruthy();
    });
  });

  describe('listPortfolio pages to the end', () => {
    it('follows nextCursor', async () => {
      const { listPortfolio: realList } = await vi.importActual<typeof import('../projectsClient.js')>('../projectsClient.js');
      const pages: Record<string, unknown> = {
        '': { rows: [row('a', 'A')], total: 2, nextCursor: '1' },
        '1': { rows: [row('b', 'B')], total: 2 },
      };
      const fetchMock = vi.fn(async (url: string) => {
        const cursor = new URL(url, 'http://x').searchParams.get('cursor') ?? '';
        return new Response(JSON.stringify(pages[cursor]), { status: 200, headers: { 'content-type': 'application/json' } });
      });
      vi.stubGlobal('fetch', fetchMock);
      try {
        expect((await realList()).map((r) => r.id)).toEqual(['a', 'b']);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(String(fetchMock.mock.calls[0]![0])).toContain('/projects/portfolio?limit=100');
      } finally { vi.unstubAllGlobals(); }
    });
  });
});
