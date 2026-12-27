/**
 * ADR 1310 D8 — the ad groups and images of a manual upload file, and the zip.
 *
 * Groups and images come from the campaign's APPROVED variant set (ADR 0946): one
 * group per concept, in the set's order, at most 5; a group's images are the
 * concept's image members whose channel belongs to the platform (`meta.feed` is
 * Meta). The copy still comes from the approved ad copy (`adUploadFiles.ts`), the
 * same bar as before.
 *
 * No path approves a variant set yet (ADR 0947's `variant_set` review waits on ADR
 * 0946), so until one does, a campaign has no approved set. Then the person
 * downloading PICKS which of the campaign's attached images go in (`campaignImages`
 * lists them): one group, the images they chose. Choosing them is that person's act,
 * for a file they upload themselves; nothing reaches a platform from here. Once a
 * campaign has an approved set, the set decides and a pick is refused.
 *
 * An image is named only when the person downloading may read it (a project-owned
 * asset follows the project's access, ADR 1211) and its bytes are an image type the
 * platforms take. At most 50 images and 200 MB in one file. The zip holds the sheet
 * and exactly the images it names; each image's bytes are read when the zip reaches
 * it, never all at once.
 */
import { Readable } from 'node:stream';
import JSZip from 'jszip';
import { readMediaAssetHead } from '../../host/inMemorySurfaces.js';
import { OpenwopError } from '../../types.js';
import { readAssetAs, readTokenAs } from '../media/mediaService.js';
import { listVariantSets } from './variants/variantSetService.js';
import type { MarketingCampaign } from './types.js';
import { MAX_IMAGE_BYTES, MAX_IMAGES, imageExtension, type UploadFile, type UploadGroupInput, type UploadPlatform, type UploadWarning } from './adUploadFiles.js';

const LABEL_MAX = 60;
const ID_RE = /^[\w.:-]{1,128}$/;

export interface CampaignImage { assetId: string; name: string; contentType: string; sizeBytes: number }

/** The newest approved variant set of the campaign, if any. */
async function approvedSet(tenantId: string, campaign: MarketingCampaign) {
  return (await listVariantSets(tenantId, campaign.id)).find((s) => s.status === 'approved' && s.orgId === campaign.orgId && s.tenantId === tenantId);
}

/** Where the images come from, and (for `campaign`) the attached images this person may pick: readable, an image type the platforms take, at most MAX_IMAGES. */
export async function campaignImages(tenantId: string, campaign: MarketingCampaign, subject: string | undefined): Promise<{ source: 'variant-set' | 'campaign'; images: CampaignImage[] }> {
  if (await approvedSet(tenantId, campaign)) return { source: 'variant-set', images: [] };
  const out: CampaignImage[] = [];
  for (const id of campaign.assetIds ?? []) {
    if (out.length >= MAX_IMAGES) break;
    const a = await readAssetAs(tenantId, campaign.orgId, id, subject);
    if (a && imageExtension(a.contentType)) out.push({ assetId: a.assetId, name: a.name, contentType: a.contentType, sizeBytes: a.sizeBytes });
  }
  return { source: 'campaign', images: out };
}

/** `?images=a,b,c`: the asset ids a person picked, or undefined when absent. */
export function parseImagePick(raw: unknown): string[] | undefined {
  if (raw === undefined || raw === '') return undefined;
  const ids = typeof raw === 'string' ? raw.split(',').map((x) => x.trim()).filter(Boolean) : null;
  if (!ids || ids.length > MAX_IMAGES || ids.some((id) => !ID_RE.test(id)) || new Set(ids).size !== ids.length) {
    throw new OpenwopError('validation_error', `images must be up to ${MAX_IMAGES} different media asset ids, separated by commas.`, 400, { field: 'images' });
  }
  return ids;
}

export async function uploadGroupsFor(tenantId: string, campaign: MarketingCampaign, platform: UploadPlatform, subject: string | undefined, picked?: string[]):
  Promise<{ groups?: UploadGroupInput[]; warnings: UploadWarning[]; setRef?: { setId: string; version: number } }> {
  const set = await approvedSet(tenantId, campaign);
  const warnings: UploadWarning[] = [];
  const taken = new Map<string, { contentType: string; sizeBytes: number }>();
  let bytes = 0; let unavailable = 0; let leftOut = 0;
  /** An image the person may read, of a type the platforms take, within the caps. */
  const admit = async (id: string): Promise<{ contentType: string; sizeBytes: number } | null> => {
    const seen = taken.get(id);
    if (seen) return seen;
    const asset = await readAssetAs(tenantId, campaign.orgId, id, subject);
    if (!asset || !imageExtension(asset.contentType)) { unavailable += 1; return null; }
    if (taken.size >= MAX_IMAGES || bytes + asset.sizeBytes > MAX_IMAGE_BYTES) { leftOut += 1; return null; }
    bytes += asset.sizeBytes;
    const meta = { contentType: asset.contentType, sizeBytes: asset.sizeBytes };
    taken.set(id, meta);
    return meta;
  };
  const tail = (): UploadWarning[] => [
    ...(unavailable > 0 ? [{ code: 'image_unavailable' as const, detail: String(unavailable) }] : []),
    ...(leftOut > 0 ? [{ code: 'images_left_out' as const, detail: String(leftOut) }] : []),
  ];
  if (!set) {
    // A search ad shows no image, so Google takes no pick.
    if (!picked || platform === 'google') return { warnings };
    const attached = new Set(campaign.assetIds ?? []);
    const stranger = picked.find((id) => !attached.has(id));
    if (stranger) throw new OpenwopError('validation_error', 'Pick images attached to this campaign.', 400, { field: 'images', reason: 'image_not_in_campaign' });
    const images: UploadGroupInput['images'] = [];
    for (const id of picked) { const meta = await admit(id); if (meta) images.push({ assetId: id, ...meta }); }
    return { groups: [{ label: 'ad set 1', images }], warnings: tail() };
  }
  if (picked) throw new OpenwopError('conflict', 'This campaign has an approved variant set; its images are used.', 409, { reason: 'variant_set_decides_images' });
  const groups: UploadGroupInput[] = [];
  // Every concept becomes a group; the builder keeps the first MAX_GROUPS and says how many it left out.
  for (const concept of set.concepts) {
    const images: UploadGroupInput['images'] = [];
    // A search ad shows no image.
    const members = platform === 'google' ? [] : set.members.filter((m) => m.conceptId === concept.conceptId && m.kind === 'image' && m.channel.split('.')[0] === platform);
    for (const m of members) {
      if (!('mediaAssetId' in m.ref)) continue;
      const meta = await admit(m.ref.mediaAssetId);
      if (meta) images.push({ assetId: m.ref.mediaAssetId, ...meta });
    }
    groups.push({ label: concept.axes.angle.trim().slice(0, LABEL_MAX), images });
  }
  return { groups, warnings: tail(), setRef: { setId: set.setId, version: set.version } };
}

/**
 * The sheet and the images it names, as a zip stream. Every image is checked
 * before the first byte is sent (so a missing one is a clean 409, not a broken
 * download); the bytes themselves are read one image at a time as the zip is written.
 */
export async function uploadZip(tenantId: string, orgId: string, file: UploadFile, subject: string | undefined): Promise<NodeJS.ReadableStream> {
  if (file.images.length === 0) throw new OpenwopError('conflict', 'This file names no images.', 409, { reason: 'no_images' });
  const tokens = new Map<string, string>();
  for (const img of file.images) {
    const asset = await readAssetAs(tenantId, orgId, img.assetId, subject);
    const head = asset ? await readMediaAssetHead(tenantId, asset.serveToken, 1) : null;
    if (!asset || !head) throw new OpenwopError('conflict', 'An image named in the file is no longer available. Download the file again.', 409, { reason: 'image_gone' });
    tokens.set(img.assetId, asset.serveToken);
  }
  const zip = new JSZip();
  zip.file(file.filename, file.csv);
  for (const img of file.images) {
    const token = tokens.get(img.assetId)!;
    zip.file(`images/${img.filename}`, Readable.from((async function* () {
      const entry = await readTokenAs(tenantId, orgId, token, subject);
      if (!entry) throw new OpenwopError('conflict', 'An image named in the file is no longer available.', 409, { reason: 'image_gone' });
      yield Buffer.from(entry.contentBase64, 'base64');
    })()));
  }
  // Images are already compressed; STORE them and spend no CPU on it.
  return zip.generateNodeStream({ type: 'nodebuffer', streamFiles: true, compression: 'STORE' });
}
