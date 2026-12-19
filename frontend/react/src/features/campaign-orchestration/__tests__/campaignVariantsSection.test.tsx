/**
 * ADR 0946 P5 — the campaign's Variants section.
 *
 *   - off for the workspace → renders nothing (no empty card for a feature
 *     the workspace does not have);
 *   - a failed read is said with a retry, never shown as "no sets";
 *   - a set opens as a concept board, with the version history, and an older
 *     version reads "Superseded";
 *   - diversity and pre-flight that have not run are labelled, not hidden.
 *
 *   - CRV-11: variants the score found too alike are named, per channel, and
 *     marked on the board; what was compared is said. Sabotage (each run, each
 *     red): the group list not rendered; the board chip keyed on the wrong id;
 *     a member the set no longer has dropped from its group; the "not
 *     compared" line hidden; "none too alike" shown beside a group.
 *
 * Sabotage: mapping a failed read to an empty list reds the failed case;
 * rendering the card when off reds the off case; showing the head instead of
 * the chosen version reds the history case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, within } from '@testing-library/react';

const h = vi.hoisted(() => ({ listVariantSets: vi.fn(), listVariantSetVersions: vi.fn() }));
vi.mock('../variantsClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), listVariantSets: h.listVariantSets, listVariantSetVersions: h.listVariantSetVersions }));

import { CampaignVariantsSection } from '../CampaignVariantsSection.js';
import { FeatureDisabledError } from '../campaignStudioClient.js';
import type { VariantSet } from '../variantsClient.js';

const set = (version: number, headline: string, status: VariantSet['status']): VariantSet => ({
  setId: 'vs_1', campaignId: 'c1', version, headVersion: 2, hash: `${version}`.repeat(64), status,
  concepts: [{ conceptId: 'k1', axes: { angle: 'Saves an hour', hook: 'benefit', visual: 'product_hero', format: 'static' }, rationale: 'Time is the objection.' }],
  members: [{ memberId: 'm1', conceptId: 'k1', channel: 'meta.feed', kind: 'copy', ref: { copy: { headline } }, contentHash: 'x' }],
  createdAt: '2026-10-20T10:00:00.000Z',
});

beforeEach(() => { h.listVariantSets.mockReset(); h.listVariantSetVersions.mockReset(); });
afterEach(cleanup);

describe('CampaignVariantsSection', () => {
  it('renders nothing when the variant factory is off', async () => {
    h.listVariantSets.mockRejectedValue(new FeatureDisabledError('Creative variant factory is not enabled for this tenant.'));
    const { container } = render(<CampaignVariantsSection campaignId="c1" />);
    await waitFor(() => expect(container.innerHTML).toBe(''));
    expect(h.listVariantSets).toHaveBeenCalledWith('c1');
  });

  it('a failed read is said, with a retry', async () => {
    h.listVariantSets.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce([]);
    render(<CampaignVariantsSection campaignId="c1" />);
    expect(await screen.findByText('Variant sets could not be loaded. Nothing has changed.')).toBeTruthy();
    expect(screen.queryByText(/No variant sets yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(/No variant sets yet/)).toBeTruthy();
  });

  it('opens a set as a concept board, with history; an older version reads Superseded', async () => {
    h.listVariantSets.mockResolvedValue([set(2, 'Get an hour back', 'draft')]);
    h.listVariantSetVersions.mockResolvedValue([set(2, 'Get an hour back', 'draft'), set(1, 'Save an hour', 'superseded')]);
    render(<CampaignVariantsSection campaignId="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: '1 concept, 1 member' }));
    expect(await screen.findByRole('article', { name: 'Concept: Saves an hour' })).toBeTruthy();
    expect(screen.getByText('Benefit')).toBeTruthy();
    expect(screen.getByText('Get an hour back')).toBeTruthy();
    expect(screen.getByText('Diversity has not been scored for this version yet.')).toBeTruthy();
    expect(screen.getByText('Pre-flight has not run on this version yet.')).toBeTruthy();
    const history = await screen.findByRole('list', { name: 'Version history' });
    expect(history.textContent).toContain('Superseded');
    fireEvent.click(screen.getByRole('button', { name: 'Version 1' }));
    expect(await screen.findByText('Save an hour')).toBeTruthy();
    expect(screen.queryByText('Get an hour back')).toBeNull();
  });

  it('names the variants that are too alike, marks them on the board, and says what was compared', async () => {
    const base = set(2, 'Save an hour every day', 'draft');
    const alike: VariantSet = {
      ...base,
      members: [
        base.members[0]!,
        { memberId: 'm2', conceptId: 'k1', channel: 'meta.feed', kind: 'copy', ref: { copy: { headline: 'Save an hour every day now' } }, contentHash: 'y' },
        { memberId: 'm3', conceptId: 'k1', channel: 'google.rsa', kind: 'copy', ref: { copy: { headline: 'Onboard in an afternoon' } }, contentHash: 'z' },
      ],
      diversity: {
        conceptDistance: { mean: 0, min: 0, axisCoverage: {} },
        // `gone` is not a member of this version: it is still listed, by id.
        clusters: [{ memberIds: ['m1', 'm2', 'gone'], distance: 0, adSet: 'meta.feed' }],
        copyMeasure: 'jaccard', imageMeasure: 'not_measured', scoredAt: '2026-12-18T10:00:00.000Z',
      },
    };
    h.listVariantSets.mockResolvedValue([alike]);
    h.listVariantSetVersions.mockResolvedValue([alike]);
    render(<CampaignVariantsSection campaignId="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: '1 concept, 3 members' }));
    const box = await screen.findByTestId('variants-alike');
    expect(within(box).getByText('1 group of variants is too alike')).toBeTruthy();
    expect(within(box).getByText('meta.feed: Save an hour every day · Save an hour every day now · gone')).toBeTruthy();
    expect(within(box).getByText(/Wording was compared by the words it shares\./)).toBeTruthy();
    expect(within(box).getByText(/Images were not compared/)).toBeTruthy();
    expect(within(box).queryByText('No variants are too alike.')).toBeNull();
    // On the board: the two alike members carry the chip, the third does not.
    const board = screen.getByRole('article', { name: 'Concept: Saves an hour' });
    const rows = within(board).getAllByRole('listitem');
    // Channels are listed in name order, so the other channel's member comes first.
    expect(rows.map((r) => [r.textContent?.includes('Onboard') ?? false, r.textContent?.includes('Too alike') ?? false])).toEqual([[true, false], [false, true], [false, true]]);
  });

  it('a scored set with no group says none are too alike, and shows no warning', async () => {
    const clean: VariantSet = { ...set(2, 'Get an hour back', 'draft'), diversity: { conceptDistance: { mean: 0, min: 0, axisCoverage: {} }, clusters: [], copyMeasure: 'jaccard', imageMeasure: 'not_measured', scoredAt: '2026-12-18T10:00:00.000Z' } };
    h.listVariantSets.mockResolvedValue([clean]);
    h.listVariantSetVersions.mockResolvedValue([clean]);
    render(<CampaignVariantsSection campaignId="c1" />);
    fireEvent.click(await screen.findByRole('button', { name: '1 concept, 1 member' }));
    const box = await screen.findByTestId('variants-alike');
    expect(within(box).getByText('No variants are too alike.')).toBeTruthy();
    expect(within(box).queryByText(/too alike$/)).toBeNull();
    expect(screen.queryByText('Too alike')).toBeNull();
  });
});
