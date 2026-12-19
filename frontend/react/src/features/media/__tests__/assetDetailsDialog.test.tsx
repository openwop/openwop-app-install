/**
 * Campaign Studio MED-01 — the tags and marketing details editor.
 *
 *   1. the dialog shows the stored tags and details;
 *   2. Save sends the trimmed, de-duplicated tags and the WHOLE marketing object: the
 *      edited fields laid over the stored one, so the linked product, shot role,
 *      personas and palette (which the dialog does not show) are not dropped;
 *   3. blanking every field of an asset with nothing else clears the object (null);
 *   4. too many tags, or one too long, blocks the save and says why;
 *   5. a failed save shows the error and keeps the dialog open.
 *
 * Sabotage (AssetDetailsDialog.tsx), run one at a time: sending only the edited fields
 * (no stored object underneath) reds 2; not de-duplicating tags reds 2; `{}` in place
 * of null reds 3; no tag limit reds 4.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type * as Client from '../mediaClient.js';
import type { MediaAsset } from '../mediaClient.js';

const updateAsset = vi.fn<typeof Client.updateAsset>();
vi.mock('../mediaClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  updateAsset: (...a: Parameters<typeof Client.updateAsset>) => updateAsset(...a),
}));

import { AssetDetailsDialog, mergeMarketing, parseTags } from '../AssetDetailsDialog.js';
import { MediaAssetCard, MediaAssetRow } from '../MediaViews.js';

const asset = (over: Partial<MediaAsset> = {}): MediaAsset => ({
  assetId: 'asset-1', orgId: 'org1', name: 'bike.png', contentType: 'image/png',
  sizeBytes: 1024, tags: ['bike', 'red'], usageCount: 0, serveUrl: '/asset-1',
  createdAt: '2026-09-01T00:00:00Z', updatedAt: '2026-09-01T00:00:00Z',
  marketing: { product: 'Trail bike', productId: 'prod:7', shotRole: 'hero', angle: 'side', personaIds: ['p1'], palette: ['#c00'] },
  ...over,
});
const onClose = vi.fn();
const onSaved = vi.fn();
const mount = (a: MediaAsset = asset()): void => { render(<AssetDetailsDialog orgId="org1" asset={a} onClose={onClose} onSaved={onSaved} />); };
const field = (name: RegExp): HTMLInputElement => screen.getByLabelText(name) as HTMLInputElement;
const save = (): HTMLButtonElement => screen.getByRole('button', { name: /Save/ }) as HTMLButtonElement;

beforeEach(() => { vi.resetAllMocks(); });
afterEach(cleanup);

describe('MED-01 — edit tags and marketing details', () => {
  it('1. shows the stored tags and details', () => {
    mount();
    expect(field(/^Tags/).value).toBe('bike, red');
    expect(field(/^Product/).value).toBe('Trail bike');
    expect(field(/^Angle/).value).toBe('side');
    expect(field(/^Industry/).value).toBe('');
  });

  it('2. Save sends clean tags and the whole marketing object, keeping the fields it does not show', async () => {
    updateAsset.mockResolvedValue(asset({ tags: ['bike', 'trail'] }));
    mount();
    fireEvent.change(field(/^Tags/), { target: { value: ' bike , trail,, bike ' } });
    fireEvent.change(field(/^Industry/), { target: { value: '  Cycling  ' } });
    fireEvent.change(field(/^Angle/), { target: { value: '' } });
    fireEvent.click(save());
    await waitFor(() => expect(updateAsset).toHaveBeenCalledTimes(1));
    expect(updateAsset).toHaveBeenCalledWith('org1', 'asset-1', {
      tags: ['bike', 'trail'],
      marketing: { product: 'Trail bike', productId: 'prod:7', shotRole: 'hero', personaIds: ['p1'], palette: ['#c00'], industry: 'Cycling' },
    });
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('3. blanking the only detail clears the object', async () => {
    updateAsset.mockResolvedValue(asset());
    mount(asset({ marketing: { product: 'Trail bike' } }));
    fireEvent.change(field(/^Product/), { target: { value: '   ' } });
    fireEvent.click(save());
    await waitFor(() => expect(updateAsset).toHaveBeenCalledWith('org1', 'asset-1', { tags: ['bike', 'red'], marketing: null }));
  });

  it('4. too many tags, or one too long, blocks the save and says why', () => {
    mount();
    fireEvent.change(field(/^Tags/), { target: { value: Array.from({ length: 25 }, (_, i) => `t${i}`).join(',') } });
    expect(screen.getByText('Use at most 24 tags.')).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(field(/^Tags/), { target: { value: 'x'.repeat(49) } });
    expect(screen.getByText('Keep each tag to 48 characters or fewer.')).toBeTruthy();
    expect(save().disabled).toBe(true);
    fireEvent.change(field(/^Tags/), { target: { value: 'x'.repeat(48) } });
    expect(save().disabled).toBe(false);
    expect(updateAsset).not.toHaveBeenCalled();
  });

  it('5. a failed save shows the error and keeps the dialog open', async () => {
    updateAsset.mockRejectedValue(new Error('Asset not found.'));
    mount();
    fireEvent.click(save());
    expect(await screen.findByText('Asset not found.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    expect(save().disabled).toBe(false);
  });

  it('the helpers: tags keep order and drop blanks and repeats; a merge never invents a field', () => {
    expect(parseTags('b, a,,b , c')).toEqual(['b', 'a', 'c']);
    expect(parseTags(' , ')).toEqual([]);
    const blank = { product: '', sku: '', angle: '', background: '', industry: '', useCase: '' };
    expect(mergeMarketing(undefined, blank)).toBeNull();
    expect(mergeMarketing({ palette: ['#000'] }, blank)).toEqual({ palette: ['#000'] });
    expect(mergeMarketing({ product: 'A', sku: 'S' }, { ...blank, product: 'B' })).toEqual({ product: 'B' });
  });

  it('the card and the list row offer the editor for any asset, image or not, only when wired', () => {
    const open = vi.fn();
    const pdf = asset({ contentType: 'application/pdf', name: 'spec.pdf' });
    render(<MediaAssetCard asset={pdf} onDelete={() => {}} onEditDetails={open} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit tags and details' }));
    expect(open).toHaveBeenCalledTimes(1);
    cleanup();
    render(<MediaAssetRow asset={pdf} onDelete={() => {}} onEditDetails={open} />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit tags and details' }));
    expect(open).toHaveBeenCalledTimes(2);
    cleanup();
    render(<MediaAssetCard asset={pdf} onDelete={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Edit tags and details' })).toBeNull();
  });
});
