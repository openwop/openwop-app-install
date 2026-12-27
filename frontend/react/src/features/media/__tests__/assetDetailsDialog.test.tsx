/**
 * Campaign Studio MED-01 — the tags and marketing details editor.
 *
 *   1. the dialog shows the stored tags and details;
 *   2. Save sends the trimmed, de-duplicated tags and the WHOLE marketing object: the
 *      edited fields laid over the stored one, so the linked product, shot role,
 *      personas and palette (which the dialog does not show) are not dropped;
 *   3. blanking every field of an asset with nothing else clears the object (null);
 *   4. too many tags, or one too long, blocks the save and says why;
 *   5. a failed save shows the error and keeps the dialog open;
 *   6. ADR 0352 D7: with campaign briefs and commerce on, personas, the product shown
 *      and the shot role are edited and saved; clearing the product drops the shot role;
 *   7. a stored persona or product that no longer exists is shown as such and kept;
 *   8. with both features off, neither picker shows (and case 2 keeps the stored links).
 *
 * Sabotage (AssetDetailsDialog.tsx), run one at a time: sending only the edited fields
 * (no stored object underneath) reds 2; not de-duplicating tags reds 2; `{}` in place
 * of null reds 3; no tag limit reds 4; not passing the linked fields to the merge reds
 * 6; dropping the "no longer exists" option reds 7; ignoring the toggles reds 8.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import type * as Client from '../mediaClient.js';
import type { MediaAsset } from '../mediaClient.js';

const updateAsset = vi.fn<typeof Client.updateAsset>();
const putAssetSizes = vi.fn<typeof Client.putAssetSizes>();
vi.mock('../mediaClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  updateAsset: (...a: Parameters<typeof Client.updateAsset>) => updateAsset(...a),
  putAssetSizes: (...a: Parameters<typeof Client.putAssetSizes>) => putAssetSizes(...a),
}));

const features = vi.hoisted(() => ({ byId: {} as Record<string, { enabled: boolean }> }));
vi.mock('../../../featureToggles/FeatureAccessContext.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  useAllFeatureAccess: () => ({ loading: false, byId: features.byId }),
}));
const listPersonas = vi.fn();
vi.mock('../../campaign-brief/campaignBriefClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listPersonas: (...a: unknown[]) => listPersonas(...a),
}));
const listProductsPage = vi.fn();
vi.mock('../../commerce/commerceClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listProductsPage: (...a: unknown[]) => listProductsPage(...a),
}));

import { AssetDetailsDialog, mergeMarketing, parseTags } from '../AssetDetailsDialog.js';
import { copyWidthsFor, makeImageCopies, withSizes } from '../imageSizes.js';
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

beforeEach(() => { vi.resetAllMocks(); features.byId = {}; });

const persona = (id: string, name: string): Record<string, unknown> => ({ id, name, role: 'Buyer' });
const product = (productId: string, name: string): Record<string, unknown> => ({ productId, name });
const bothOn = (): void => { features.byId = { 'campaign-brief': { enabled: true }, commerce: { enabled: true } }; };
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

  it('6. personas, the product shown and the shot role are edited and saved; no product means no shot role', async () => {
    bothOn();
    listPersonas.mockResolvedValue([persona('p1', 'Commuter'), persona('p2', 'Racer')]);
    listProductsPage.mockResolvedValue({ products: [product('prod:7', 'Trail bike'), product('prod:9', 'Road bike')] });
    updateAsset.mockResolvedValue(asset());
    mount();
    const commuter = await screen.findByRole('checkbox', { name: /Commuter/ }) as HTMLInputElement;
    expect(commuter.checked).toBe(true);
    expect(listPersonas).toHaveBeenCalledWith('org1');
    expect(listProductsPage).toHaveBeenCalledWith('org1', { state: 'active', limit: 100 });
    fireEvent.click(commuter);
    fireEvent.click(screen.getByRole('checkbox', { name: /Racer/ }));
    const productSel = await screen.findByLabelText(/^Product shown/) as HTMLSelectElement;
    await waitFor(() => expect(productSel.disabled).toBe(false));
    expect(productSel.value).toBe('prod:7');
    fireEvent.change(productSel, { target: { value: 'prod:9' } });
    fireEvent.change(screen.getByLabelText(/^Which shot/), { target: { value: 'detail' } });
    fireEvent.click(save());
    await waitFor(() => expect(updateAsset).toHaveBeenCalledTimes(1));
    expect(updateAsset.mock.calls[0]![2].marketing).toEqual({ product: 'Trail bike', angle: 'side', palette: ['#c00'], productId: 'prod:9', shotRole: 'detail', personaIds: ['p2'] });

    // Clearing the product removes the shot role with it.
    cleanup(); updateAsset.mockClear();
    mount();
    const sel = await screen.findByLabelText(/^Product shown/) as HTMLSelectElement;
    await waitFor(() => expect(sel.disabled).toBe(false));
    fireEvent.change(sel, { target: { value: '' } });
    expect(screen.queryByLabelText(/^Which shot/)).toBeNull();
    fireEvent.click(save());
    await waitFor(() => expect(updateAsset).toHaveBeenCalledTimes(1));
    const m = updateAsset.mock.calls[0]![2].marketing as Record<string, unknown>;
    expect(m.productId).toBeUndefined();
    expect(m.shotRole).toBeUndefined();
  });

  it('7. a stored persona or product that no longer exists is shown as such and kept', async () => {
    bothOn();
    listPersonas.mockResolvedValue([persona('p2', 'Racer')]);
    listProductsPage.mockResolvedValue({ products: [product('prod:9', 'Road bike')], nextCursor: 'c1' });
    updateAsset.mockResolvedValue(asset());
    mount();
    const gone = await screen.findByRole('checkbox', { name: /A persona that was deleted/ }) as HTMLInputElement;
    expect(gone.checked).toBe(true);
    const sel = await screen.findByLabelText(/^Product shown/) as HTMLSelectElement;
    await waitFor(() => expect(sel.disabled).toBe(false));
    expect(sel.value).toBe('prod:7');
    expect(sel.selectedOptions[0]!.textContent).toBe('A product that was deleted or archived');
    expect(screen.getByText('Showing the first 100 active products.')).toBeTruthy();
    fireEvent.click(save());
    await waitFor(() => expect(updateAsset).toHaveBeenCalledTimes(1));
    expect(updateAsset.mock.calls[0]![2].marketing).toMatchObject({ productId: 'prod:7', shotRole: 'hero', personaIds: ['p1'] });
  });

  it('8. with campaign briefs and commerce off, neither picker shows and nothing is fetched', () => {
    mount();
    expect(screen.queryByText('Personas this suits')).toBeNull();
    expect(screen.queryByLabelText(/^Product shown/)).toBeNull();
    expect(listPersonas).not.toHaveBeenCalled();
    expect(listProductsPage).not.toHaveBeenCalled();
  });

  it('the helpers: tags keep order and drop blanks and repeats; a merge never invents a field', () => {
    expect(parseTags('b, a,,b , c')).toEqual(['b', 'a', 'c']);
    expect(parseTags(' , ')).toEqual([]);
    const blank = { product: '', sku: '', angle: '', background: '', industry: '', useCase: '' };
    expect(mergeMarketing(undefined, blank)).toBeNull();
    expect(mergeMarketing({ palette: ['#000'] }, blank)).toEqual({ palette: ['#000'] });
    expect(mergeMarketing({ product: 'A', sku: 'S' }, { ...blank, product: 'B' })).toEqual({ product: 'B' });
    // ADR 0352 D7 — the linked fields: a shot role needs a product; personas capped at 8.
    expect(mergeMarketing(undefined, blank, { productId: '', shotRole: 'hero', personaIds: [] })).toBeNull();
    expect(mergeMarketing(undefined, blank, { productId: 'prod:1', shotRole: 'hero', personaIds: Array.from({ length: 9 }, (_, i) => `p${i}`) }))
      .toEqual({ productId: 'prod:1', shotRole: 'hero', personaIds: ['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'] });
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

// ADR 1370 D2. Sabotage: make a copy as wide as the image; keep a PNG a browser gave in
// place of WebP; let a failed copy fail the upload; offer sizes for a GIF.
describe('smaller copies of an image', () => {
  /** A canvas that writes `types` only; every file it writes is `size` bytes. */
  const browser = (types: string[], size = 10): Array<[number, number]> => {
    const drawn: Array<[number, number]> = [];
    vi.stubGlobal('createImageBitmap', async () => ({ width: 2000, height: 1000, close: () => undefined }));
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({ drawImage: () => undefined })) as never);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation(function (this: HTMLCanvasElement, cb, type) {
      drawn.push([this.width, this.height]);
      cb(new Blob(['x'.repeat(size)], { type: types.includes(type ?? '') ? type! : 'image/png' }));
    });
    return drawn;
  };
  const photo = new Blob(['y'.repeat(100)], { type: 'image/jpeg' });
  const big = (over: Partial<MediaAsset> = {}): MediaAsset => asset({ contentType: 'image/jpeg', width: 2000, height: 1000, ...over });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); putAssetSizes.mockReset(); });

  it('offers only widths below the image\'s own, and none for a file that cannot have copies', () => {
    expect(copyWidthsFor(big())).toEqual([480, 960, 1600]);
    expect(copyWidthsFor(big({ width: 960 }))).toEqual([480]);
    expect(copyWidthsFor(big({ contentType: 'image/gif' }))).toEqual([]);
    expect(copyWidthsFor(asset())).toEqual([]);
  });

  it('keeps the shape, writes WebP or the image\'s own format, and drops a copy that is no lighter', async () => {
    const drawn = browser(['image/webp', 'image/jpeg']);
    expect((await makeImageCopies(photo, [480, 960])).map((c) => c.type)).toEqual(['image/webp', 'image/webp']);
    expect(drawn).toEqual([[480, 240], [960, 480]]);
    vi.restoreAllMocks();
    browser(['image/jpeg']);
    expect((await makeImageCopies(photo, [480])).map((c) => c.type)).toEqual(['image/jpeg']);
    vi.restoreAllMocks();
    browser(['image/webp'], 100);
    expect(await makeImageCopies(photo, [480])).toEqual([]);
  });

  it('an upload keeps its image when the copies cannot be made or stored', async () => {
    browser(['image/webp']);
    putAssetSizes.mockRejectedValue(new Error('full'));
    const a = big();
    expect(await withSizes('org1', a, photo)).toBe(a);
    vi.stubGlobal('createImageBitmap', async () => { throw new Error('unreadable'); });
    expect(await withSizes('org1', a, photo)).toBe(a);
  });

  it('an image without copies can be given them here', async () => {
    browser(['image/webp']);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(photo, { status: 200 })));
    const sizes = [{ width: 480, height: 240, contentType: 'image/webp', bytes: 10 }];
    putAssetSizes.mockResolvedValue(big({ sizes }));
    mount(big());
    fireEvent.click(screen.getByRole('button', { name: 'Make sizes' }));
    await waitFor(() => expect(screen.getByText('Smaller copies: 480 pixels wide.')).toBeTruthy());
    expect(putAssetSizes.mock.calls[0]?.[2]).toHaveLength(3);
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ sizes }));
    cleanup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })));
    mount(big());
    fireEvent.click(screen.getByRole('button', { name: 'Make sizes' }));
    await waitFor(() => expect(screen.getAllByText(/could not be made. The image itself is unchanged/).length).toBeGreaterThan(0));
  });
});
