/**
 * ADR 1370 D2 — the smaller copies of an image, made in the browser that uploads it.
 *
 * A phone then downloads a phone-sized file. Copies are never larger than the image, and
 * drawing one also drops hidden camera data such as location. WebP where the browser can
 * write it, the image's own format where it cannot. Nothing here is ever a reason for an
 * upload to fail: no copy means the page uses the image as it is.
 */
import { blobToBase64 } from '../../client/blobToBase64.js';
import { putAssetSizes, type MediaAsset } from './mediaClient.js';

/** Mirrors the server (`mediaService` IMAGE_COPY_WIDTHS). */
export const IMAGE_COPY_WIDTHS = [480, 960, 1600] as const;
const QUALITY = 0.82;
/** Not GIF: a copy would lose its animation. */
const CAN_COPY = new Set(['image/jpeg', 'image/png', 'image/webp']);

/** The widths worth making for this asset; empty when it cannot or need not have any. */
export function copyWidthsFor(asset: Pick<MediaAsset, 'contentType' | 'width'>): number[] {
  return CAN_COPY.has(asset.contentType) ? IMAGE_COPY_WIDTHS.filter((w) => w < (asset.width ?? 0)) : [];
}

const encode = (canvas: HTMLCanvasElement, type: string): Promise<Blob | null> =>
  new Promise((resolve) => { canvas.toBlob(resolve, type, QUALITY); });

/** Draw `image` at each width. A width the browser cannot draw or write is left out. */
export async function makeImageCopies(image: Blob, widths: readonly number[]): Promise<Blob[]> {
  const bitmap = await createImageBitmap(image);
  try {
    const out: Blob[] = [];
    for (const width of widths) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = Math.max(1, Math.round((width * bitmap.height) / bitmap.width));
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      // A browser that cannot write WebP hands back a PNG, which would be far larger.
      const webp = await encode(canvas, 'image/webp');
      const copy = webp?.type === 'image/webp' ? webp : await encode(canvas, image.type);
      if (copy && copy.size < image.size) out.push(copy);
    }
    return out;
  } finally {
    bitmap.close();
  }
}

/** Make and store the copies of `asset` from its own bytes. Throws when that fails. */
export async function makeSizes(orgId: string, asset: MediaAsset, image: Blob): Promise<MediaAsset> {
  const copies = await makeImageCopies(image, copyWidthsFor(asset));
  if (copies.length === 0) return asset;
  return putAssetSizes(orgId, asset.assetId, await Promise.all(copies.map(async (c) => ({ contentBase64: await blobToBase64(c), contentType: c.type }))));
}

/** After an upload: the same, where a failure leaves the uploaded image as it is. */
export async function withSizes(orgId: string, asset: MediaAsset, image: Blob): Promise<MediaAsset> {
  if (asset.sizes || copyWidthsFor(asset).length === 0) return asset;
  try { return await makeSizes(orgId, asset, image); } catch { return asset; }
}
