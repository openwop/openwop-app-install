/**
 * KB-R2-5 / KB-BULK follow-up — the RENDERED board must refresh after a
 * mutation, not just the boards list.
 *
 * Found by browser-testing the live deploy (2026-08-02), NOT by the unit
 * suites: `wipLimit.test.tsx` and `boardBulkActions.test.tsx` exercise
 * `KanbanBoardView` in ISOLATION with props, so the page's refresh wiring was
 * never covered. On the live app the WIP limit persisted server-side (the
 * board API returned `todo:1`) while the column readout kept showing the bare
 * count until a manual reload — because `refreshBoards()` repopulates the
 * boards LIST (`setBoards`) and the view renders from `activeBoard`, which
 * only `openBoard()` (→ `getBoard`) refreshes.
 *
 * The house pattern every sibling mutation already followed is
 * `openBoard(id)` THEN `refreshBoards()` (see `onEditCard`). These tests pin
 * it for the two handlers that skipped it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const api = vi.hoisted(() => ({
  listBoardsWithCards: vi.fn(), getPersonalBoard: vi.fn(), listAssignedToMe: vi.fn(),
  subscribeBoardEvents: vi.fn(), getBoard: vi.fn(), setColumnLimit: vi.fn(), deleteCard: vi.fn(),
}));
vi.mock('../kanbanClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const roster = vi.hoisted(() => ({ listRoster: vi.fn() }));
vi.mock('../../agents/rosterClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listRoster: roster.listRoster };
});
vi.mock('../../ui/confirm.js', () => ({ confirm: vi.fn(async () => true) }));
// Every network seam the page touches is mocked (ADR 0661 live-fetch guard):
// the workflow inventory read and the reviews lane are not what this pins.
vi.mock('../../workflows/workflowsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, listWorkflowSummaries: vi.fn(async () => []) };
});
vi.mock('../BoardReviewsSection.js', () => ({ BoardReviewsSection: () => null }));

import { KanbanPage } from '../KanbanPage.js';
import type { KanbanBoard, KanbanCard } from '../kanbanClient.js';

const BOARD: KanbanBoard = {
  id: 'b1', tenantId: 't1', name: 'Board',
  columns: [{ id: 'todo', name: 'To do' }],
  createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-01T00:00:00Z',
};
const CARDS: KanbanCard[] = [{
  id: 'c1', boardId: 'b1', columnId: 'todo', title: 'Alpha', priority: 'normal', order: 0,
  createdAt: '2026-08-01T00:00:00Z', updatedAt: '2026-08-01T00:00:00Z',
}];
const LIMITED: KanbanBoard = { ...BOARD, columns: [{ id: 'todo', name: 'To do', wipLimit: 1 }] };

beforeEach(() => {
  vi.clearAllMocks();
  api.listBoardsWithCards.mockResolvedValue([{ ...BOARD, cards: CARDS }]); // FLAT board + cards
  api.getPersonalBoard.mockResolvedValue(null);
  api.listAssignedToMe.mockResolvedValue([]);
  api.subscribeBoardEvents.mockReturnValue(() => {});
  api.getBoard.mockResolvedValue({ board: BOARD, cards: CARDS });
  api.setColumnLimit.mockResolvedValue(LIMITED);
  api.deleteCard.mockResolvedValue(undefined);
  roster.listRoster.mockResolvedValue([]);
});
afterEach(cleanup);

const view = (at = '/boards/b1'): void => {
  // A real <Routes> wrapper — the page reads :boardId via useParams, which
  // `initialEntries` alone does NOT populate.
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes><Route path="/boards/:boardId" element={<KanbanPage />} /></Routes>
    </MemoryRouter>,
  );
};

describe('mutations refresh the RENDERED board', () => {
  it('setting a WIP limit re-reads the active board (not only the list)', async () => {
    view();
    await screen.findByRole('button', { name: /work-in-progress limit for To do/i });
    const before = api.getBoard.mock.calls.length;
    // The server now holds the limit: the NEXT board read returns it.
    api.getBoard.mockResolvedValue({ board: LIMITED, cards: CARDS });

    fireEvent.click(screen.getByRole('button', { name: /work-in-progress limit for To do/i }));
    fireEvent.change(screen.getByLabelText(/Limit/), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Set' }));

    await waitFor(() => expect(api.setColumnLimit).toHaveBeenCalledWith('b1', 'todo', 1));
    // The pin: getBoard (openBoard) runs AGAIN after the write. Without it the
    // limit persists server-side but the column readout is stale until reload.
    await waitFor(() => expect(api.getBoard.mock.calls.length).toBeGreaterThan(before));
    // …and the RENDERED readout shows it (the claim, not just the mechanism).
    expect(await screen.findByText((_, el) => el?.classList.contains('kb-col-count') === true && el.textContent === '1/1')).toBeTruthy();
  });

  it('bulk delete re-reads the active board so removed cards leave the screen', async () => {
    view();
    const grip = await screen.findByLabelText('Drag Alpha to another lane');
    const before = api.getBoard.mock.calls.length;
    // The server no longer has the card: the NEXT board read omits it.
    api.getBoard.mockResolvedValue({ board: BOARD, cards: [] });

    fireEvent.keyDown(grip, { key: 'x' });
    fireEvent.click(await screen.findByRole('button', { name: 'Delete 1' }));

    await waitFor(() => expect(api.deleteCard).toHaveBeenCalledWith('c1'));
    await waitFor(() => expect(api.getBoard.mock.calls.length).toBeGreaterThan(before));
    // …and the deleted card has LEFT THE SCREEN.
    await waitFor(() => expect(screen.queryByLabelText('Drag Alpha to another lane')).toBeNull());
  });
});

describe('#7224 — the due-date range', () => {
  const LATER: KanbanCard = { ...CARDS[0]!, id: 'c2', title: 'Beta', dueAt: '2027-01-10T00:00:00.000Z' };
  // The host's rule: a range filters a paged read; a read without one returns every card.
  const host = (page?: { dueFrom?: string; dueTo?: string }) => {
    const cards = page?.dueFrom || page?.dueTo ? [LATER] : [...CARDS, LATER];
    return { board: BOARD, cards, workItems: [], total: cards.length };
  };

  it('choosing a date filters the board and says so; clearing brings every card back', async () => {
    api.getBoard.mockImplementation(async (_id: string, page?: { dueFrom?: string }) => host(page));
    view();
    await screen.findByLabelText('Drag Alpha to another lane');
    fireEvent.change(screen.getByLabelText('Due from'), { target: { value: '2027-01-01' } });
    await waitFor(() => expect(screen.queryByLabelText('Drag Alpha to another lane')).toBeNull());
    expect(screen.getByLabelText('Drag Beta to another lane')).toBeTruthy();
    expect(screen.getByText(/Showing only cards due in these dates/)).toBeTruthy();
    expect(api.getBoard).toHaveBeenCalledWith('b1', expect.objectContaining({ dueFrom: '2027-01-01', column: 'todo' }));

    fireEvent.click(screen.getByRole('button', { name: 'Clear dates' }));
    expect(await screen.findByLabelText('Drag Alpha to another lane')).toBeTruthy();
    expect(screen.queryByText(/Showing only cards due in these dates/)).toBeNull();
  });

  it('a late answer for an earlier range does not replace the current one', async () => {
    let releaseOld: () => void = () => undefined;
    const old = new Promise<void>((resolve) => { releaseOld = resolve; });
    let oldAnswered = 0;
    api.getBoard.mockImplementation(async (_id: string, page?: { dueFrom?: string; column?: string }) => {
      if (page?.dueFrom !== '2026-01-01') return host(page);
      await old; oldAnswered += 1;
      return { board: BOARD, cards: [{ ...LATER, id: 'c3', title: 'Stale' }], workItems: [], total: 1 };
    });
    view();
    await screen.findByLabelText('Drag Alpha to another lane');
    fireEvent.change(screen.getByLabelText('Due from'), { target: { value: '2026-01-01' } });
    await waitFor(() => expect(api.getBoard).toHaveBeenCalledWith('b1', expect.objectContaining({ dueFrom: '2026-01-01' })));
    fireEvent.change(screen.getByLabelText('Due from'), { target: { value: '2027-01-01' } });
    await waitFor(() => expect(screen.queryByLabelText('Drag Alpha to another lane')).toBeNull());
    await act(async () => { releaseOld(); await new Promise((r) => setTimeout(r, 50)); });
    expect(oldAnswered).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Drag Stale to another lane')).toBeNull();
    expect(screen.getByLabelText('Drag Beta to another lane')).toBeTruthy();
  });

  it('a link value that is not a date is ignored', async () => {
    api.getBoard.mockImplementation(async (_id: string, page?: { dueFrom?: string }) => host(page));
    view('/boards/b1?dueFrom=soon');
    expect(await screen.findByLabelText('Drag Alpha to another lane')).toBeTruthy();
    expect(api.getBoard.mock.calls.some(([, page]) => page?.dueFrom)).toBe(false);
  });
});
