/**
 * unique-kill: frontend/react/src/features/media/MediaUploadQueue.tsx — a duplicate upload reported as added, an over-limit selection silently cut, or a retried file not re-sent
 *
 * Campaign Studio MED-02 (part) — several files uploaded to the media library at
 * once, each with its own outcome.
 *
 * Sabotages (each run, each red): a duplicate reported as added reds 1; the
 * server's reason dropped reds 2; an over-limit selection cut to the limit reds 3;
 * the parent refreshed when nothing was stored reds 4; files sent together reds 1,
 * 2 and 5; a retried file not re-sent reds 2.
 *
 * ADR 0352 D7 (MED-01), case 6: the picker offers video and SVG; an SVG goes up as
 * the PNG it was converted to and never as SVG; one that cannot be converted fails
 * with the reason and no retry. Plus the size reading the conversion uses. Sabotage:
 * sending the SVG as picked reds 6; reading only width/height (no viewBox) reds the
 * size case.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import '../../../i18n/index.js';
import type * as Client from '../mediaClient.js';

const api = vi.hoisted(() => ({ uploadAssetItem: vi.fn<typeof Client.uploadAssetItem>() }));
vi.mock('../mediaClient.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...api }));

const svg = vi.hoisted(() => ({ svgToPng: vi.fn<(f: File) => Promise<File>>() }));
vi.mock('../svgToPng.js', async (orig) => ({ ...(await orig<Record<string, unknown>>()), ...svg }));

const { MediaUploadQueue, MAX_FILES_PER_BATCH, MEDIA_UPLOAD_ACCEPT } = await import('../MediaUploadQueue.js');
const { svgIntrinsicSize, scaledSize, withRootSize } = await vi.importActual<typeof import('../svgToPng.js')>('../svgToPng.js');

const file = (name: string): File => new File(['x'], name, { type: 'image/png' });
const asset = { assetId: 'a1' } as Client.MediaAsset;
const pick = (files: File[]): void => { fireEvent.change(screen.getByLabelText('Choose files to upload'), { target: { files } }); };
const onAdded = vi.fn();

beforeEach(() => { api.uploadAssetItem.mockReset(); onAdded.mockReset(); });
afterEach(cleanup);

describe('MED-02 — media upload queue', () => {
  it('1. each file ends as added or already in the library, and the list is refreshed once', async () => {
    api.uploadAssetItem.mockImplementation(async (_o, f) => (f.name === 'b.png' ? { status: 'deduplicated', asset } : { status: 'created', asset }));
    render(<MediaUploadQueue orgId="o1" collectionId="c9" onAdded={onAdded} />);
    pick([file('a.png'), file('b.png'), file('c.png')]);
    await waitFor(() => expect(screen.getAllByTestId('media-upload-added')).toHaveLength(2));
    expect(screen.getByTestId('media-upload-duplicate').textContent).toContain('Already in the library');
    expect(screen.getByTestId('media-upload-duplicate').textContent).toContain('b.png');
    expect(screen.getByTestId('media-upload-summary').textContent).toBe('2 added, 1 already in the library, 0 failed, of 3.');
    expect(api.uploadAssetItem.mock.calls.map((c) => [c[0], c[1].name, c[2]])).toEqual([['o1', 'a.png', 'c9'], ['o1', 'b.png', 'c9'], ['o1', 'c.png', 'c9']]);
    expect(onAdded).toHaveBeenCalledTimes(1);
  });

  it('2. a refused file shows the server reason and can be retried alone', async () => {
    api.uploadAssetItem.mockResolvedValueOnce({ status: 'created', asset }).mockResolvedValueOnce({ status: 'error', message: 'This workspace is out of media storage.' });
    render(<MediaUploadQueue orgId="o1" onAdded={onAdded} />);
    pick([file('ok.png'), file('big.png')]);
    const failed = await screen.findByTestId('media-upload-failed');
    expect(failed.textContent).toContain('big.png');
    expect(failed.textContent).toContain('This workspace is out of media storage.');
    api.uploadAssetItem.mockResolvedValueOnce({ status: 'created', asset });
    fireEvent.click(screen.getByRole('button', { name: 'Retry big.png' }));
    await waitFor(() => expect(screen.getAllByTestId('media-upload-added')).toHaveLength(2));
    expect(api.uploadAssetItem).toHaveBeenCalledTimes(3);
    expect(api.uploadAssetItem.mock.calls[2]![1].name).toBe('big.png');
    expect(screen.queryByTestId('media-upload-failed')).toBeNull();
  });

  it('3. a selection over the limit is refused whole', async () => {
    render(<MediaUploadQueue orgId="o1" onAdded={onAdded} />);
    pick(Array.from({ length: MAX_FILES_PER_BATCH + 1 }, (_, i) => file(`f${i}.png`)));
    expect(await screen.findByText(`You chose ${MAX_FILES_PER_BATCH + 1} files. Upload ${MAX_FILES_PER_BATCH} or fewer at a time. Nothing was uploaded.`)).toBeTruthy();
    expect(api.uploadAssetItem).not.toHaveBeenCalled();
    expect(screen.queryByTestId('media-upload-summary')).toBeNull();
  });

  it('4. when nothing was stored the parent list is not re-read', async () => {
    api.uploadAssetItem.mockResolvedValueOnce({ status: 'deduplicated', asset }).mockRejectedValueOnce(new Error('uploadAssetItem returned 500'));
    render(<MediaUploadQueue orgId="o1" onAdded={onAdded} />);
    pick([file('dup.png'), file('bad.png')]);
    expect((await screen.findByTestId('media-upload-failed')).textContent).toContain('uploadAssetItem returned 500');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Clear finished' })).toBeTruthy());
    expect(onAdded).not.toHaveBeenCalled();
  });

  it('5. files go up one at a time', async () => {
    const release: Array<() => void> = [];
    api.uploadAssetItem.mockImplementation(() => new Promise((resolve) => { release.push(() => resolve({ status: 'created', asset })); }));
    render(<MediaUploadQueue orgId="o1" onAdded={onAdded} />);
    pick([file('one.png'), file('two.png')]);
    await waitFor(() => expect(api.uploadAssetItem).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('media-upload-uploading').textContent).toContain('one.png');
    expect(screen.getByTestId('media-upload-waiting').textContent).toContain('two.png');
    release[0]!();
    await waitFor(() => expect(api.uploadAssetItem).toHaveBeenCalledTimes(2));
    release[1]!();
    await waitFor(() => expect(screen.getAllByTestId('media-upload-added')).toHaveLength(2));
  });

  it('6. ADR 0352 D7: video and SVG can be chosen; an SVG goes up as its PNG, never as SVG', async () => {
    for (const type of ['video/mp4', 'video/webm', 'image/svg+xml', '.svg']) expect(MEDIA_UPLOAD_ACCEPT.split(',')).toContain(type);
    svg.svgToPng.mockImplementation(async (f) => {
      if (f.name === 'broken.svg') throw new Error('svg_no_size');
      return new File(['png'], 'logo.png', { type: 'image/png' });
    });
    api.uploadAssetItem.mockResolvedValue({ status: 'created', asset });
    render(<MediaUploadQueue orgId="o1" onAdded={onAdded} />);
    pick([new File(['<svg/>'], 'logo.svg', { type: 'image/svg+xml' }), new File(['<svg/>'], 'broken.svg', { type: '' })]);
    await waitFor(() => expect(screen.getByTestId('media-upload-added').textContent).toContain('logo.svg (sent as logo.png)'));
    await waitFor(() => expect(screen.getByTestId('media-upload-failed').textContent).toContain('could not be turned into a picture'));
    expect(api.uploadAssetItem).toHaveBeenCalledTimes(1);
    const sent = api.uploadAssetItem.mock.calls[0]![1];
    expect([sent.name, sent.type]).toEqual(['logo.png', 'image/png']);
    expect(screen.queryByRole('button', { name: /Retry/ })).toBeNull();
  });

  it('the SVG size: width/height, else viewBox, scaled to a 2048 px long edge and written on the root', () => {
    expect(svgIntrinsicSize('<svg xmlns="http://www.w3.org/2000/svg" width="120px" height="40">')).toEqual({ w: 120, h: 40 });
    expect(svgIntrinsicSize('<svg viewBox="0 0 300 150">')).toEqual({ w: 300, h: 150 });
    expect(svgIntrinsicSize('<svg width="100%" viewBox="0,0,50,200">')).toEqual({ w: 50, h: 200 });
    expect(svgIntrinsicSize('<svg width="60" viewBox="0 0 30 15">')).toEqual({ w: 60, h: 30 });
    expect(svgIntrinsicSize('<svg>')).toBeNull();
    expect(svgIntrinsicSize('not an svg')).toBeNull();
    expect(scaledSize(300, 150)).toEqual({ w: 2048, h: 1024 });
    expect(scaledSize(50, 200)).toEqual({ w: 512, h: 2048 });
    expect(withRootSize('<svg width="1" height=\'2\' viewBox="0 0 3 4"><g width="9"/></svg>', { w: 10, h: 20 }))
      .toBe('<svg width="10" height="20" viewBox="0 0 3 4"><g width="9"/></svg>');
  });
});
