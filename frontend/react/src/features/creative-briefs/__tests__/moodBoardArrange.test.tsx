/**
 * unique-kill: frontend/react/src/features/creative-briefs/CreativeBriefsPage.tsx — a mood board image moved the wrong way, moved past either end, or losing its note on the move
 *
 * Campaign Studio CRV-03 (part) — arrange the mood board.
 *
 * Sabotages (each run, each red): the move going the wrong way reds 1, 2 and 3; a
 * move past either end writing anyway reds 2; an item's note dropped by the move
 * reds 3; the first image's "earlier" button left enabled reds 3.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import '../../../i18n/index.js';
import type { CreativeBrief } from '../creativeBriefsClient.js';

const { listBriefs, getBrief, updateBrief } = vi.hoisted(() => ({ listBriefs: vi.fn(), getBrief: vi.fn(), updateBrief: vi.fn() }));
vi.mock('../creativeBriefsClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getGroundingSettings: vi.fn(async () => ({ editModeEnabled: false })),
  listOrgs: vi.fn(async () => [{ orgId: 'org-1', name: 'Acme' }]),
  listBriefs: (...a: unknown[]) => listBriefs(...a),
  getBrief: (...a: unknown[]) => getBrief(...a),
  updateBrief: (...a: unknown[]) => updateBrief(...a),
  listVersions: vi.fn(async () => []),
  listRenderTemplates: vi.fn(async () => []),
  listRenders: vi.fn(async () => []),
}));
vi.mock('../../media/mediaClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listAssets: vi.fn(async () => ['a', 'b', 'c'].map((id) => ({ assetId: id, name: `Image ${id.toUpperCase()}`, contentType: 'image/png', serveUrl: `/m/${id}` }))),
  absoluteServeUrl: (s: string) => s,
}));
vi.mock('../../../chat/lib/agentMentions.js', () => ({ useAgentMentions: () => ({ entries: [], isLoading: false, error: null }) }));
vi.mock('../../../ui/toast.js', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', () => ({
  useFeatureAccess: () => ({ enabled: true, locked: false, loading: false, status: 'on' as const, isBeta: false, variant: null, entitled: true, resolutionFailed: false }),
}));

import { CreativeBriefsPage, moveMoodItem } from '../CreativeBriefsPage.js';

const BOARD = [{ mediaAssetId: 'a', note: 'warm light' }, { mediaAssetId: 'b' }, { mediaAssetId: 'c', note: 'close crop' }];
const brief = (moodBoard = BOARD): CreativeBrief => ({
  briefId: 'cb-1', orgId: 'org-1', title: 'Spring hero', assetType: 'still', sceneDescription: 'A field at dawn',
  directions: [], moodBoard, status: 'draft', version: 3, updatedAt: '2026-01-01T00:00:00.000Z',
});
async function open(b: CreativeBrief): Promise<void> {
  listBriefs.mockResolvedValue([b]); getBrief.mockResolvedValue(b);
  render(<MemoryRouter initialEntries={['/creative-briefs/cb-1']}><Routes><Route path="/creative-briefs/:briefId" element={<CreativeBriefsPage />} /></Routes></MemoryRouter>);
  await act(async () => {});
  await screen.findByDisplayValue('Spring hero');
  await screen.findByAltText('Image A');
}
const ids = (b: ReadonlyArray<{ mediaAssetId: string }>): string => b.map((m) => m.mediaAssetId).join('');

beforeEach(() => { listBriefs.mockReset(); getBrief.mockReset(); updateBrief.mockReset(); updateBrief.mockResolvedValue(brief()); });
afterEach(cleanup);

describe('CRV-03 — arrange the mood board', () => {
  it('1. moves one image one place and keeps every note', () => {
    expect(ids(moveMoodItem(BOARD, 'a', 1)!)).toBe('bac');
    expect(ids(moveMoodItem(BOARD, 'c', -1)!)).toBe('acb');
    expect(moveMoodItem(BOARD, 'c', -1)).toEqual([BOARD[0], BOARD[2], BOARD[1]]);
    expect(ids(BOARD)).toBe('abc'); // the input is not changed
  });

  it('2. a move past either end, or of an image not on the board, changes nothing', () => {
    expect(moveMoodItem(BOARD, 'a', -1)).toBeNull();
    expect(moveMoodItem(BOARD, 'c', 1)).toBeNull();
    expect(moveMoodItem(BOARD, 'zzz', 1)).toBeNull();
  });

  it('3. the buttons save the new order; the ends cannot move further; one image has no move buttons', async () => {
    await open(brief());
    expect((screen.getByRole('button', { name: 'Move Image A earlier' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Move Image C later' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Move Image B earlier' }));
    await waitFor(() => expect(updateBrief).toHaveBeenCalledTimes(1));
    expect(updateBrief.mock.calls[0]).toEqual(['org-1', 'cb-1', { moodBoard: [BOARD[1], BOARD[0], BOARD[2]] }]);
    cleanup();
    await open(brief([BOARD[0]!]));
    expect(screen.queryByRole('button', { name: /Move Image A/ })).toBeNull();
  });
});
