/**
 * ADR 1383 — compose a scene from library images and store it in the library, with the
 * ADR 0945 D4 provenance record. Reads and owns files by the media service's own rules
 * (org, then project), so a private project's picture stays in its project.
 */
import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { isRasterisable } from '../../host/creativeFidelity/index.js';
import * as mediaStorage from '../media/mediaStorage.js';
import {
  createAsset, findAssetByContentHash, ownerOfDerived, readAssetAs, readTokenAs, stampGroundingIfAbsent, withOrgCapacity, type MediaAsset, type MediaOwnerSubject,
} from '../media/mediaService.js';
import { composeScene, cutoutBounds, PLACES, type Picture, type Place, type PlacedBox } from './compose.js';

export const SCENE_COMPOSER_TOGGLE = 'scene-composer';
export const MAX_PIECES = 8;
const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
/** Enters every provenance record: bump when the same input would draw differently. */
const RENDERER = 'scene@1.0.0+resvg-2.6.2';

export interface PieceInput { assetId: string; place: Place; scale?: number; x?: number }

const bad = (message: string, details: Record<string, unknown>, status = 400): OpenwopError => new OpenwopError('validation_error', message, status, details);

/** Closed-world: an unknown key or a value out of range is refused, never dropped. */
export function parsePieces(raw: unknown): PieceInput[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_PIECES) throw bad(`\`items\` must be a list of 1 to ${MAX_PIECES} images.`, { field: 'items', max: MAX_PIECES });
  return raw.map((r: unknown, i) => {
    const at = `items[${i}]`;
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad(`\`${at}\` must be an object.`, { field: at });
    const o = r as Record<string, unknown>;
    const extra = Object.keys(o).filter((k) => !['assetId', 'place', 'scale', 'x'].includes(k));
    if (extra.length > 0) throw bad(`\`${at}\` has unknown properties: ${extra.join(', ')}.`, { field: at });
    if (typeof o.assetId !== 'string' || !o.assetId.trim()) throw bad(`\`${at}.assetId\` is required.`, { field: `${at}.assetId` });
    const place = o.place ?? 'floor';
    if (!(PLACES as readonly unknown[]).includes(place)) throw bad(`\`${at}.place\` must be one of: ${PLACES.join(', ')}.`, { field: `${at}.place` });
    const share = (key: 'scale' | 'x', min: number): number | undefined => {
      const v = o[key];
      if (v === undefined) return undefined;
      if (typeof v !== 'number' || !(v >= min && v <= 1)) throw bad(`\`${at}.${key}\` must be a number from ${min} to 1.`, { field: `${at}.${key}` });
      return v;
    };
    const scale = share('scale', 0.03); const x = share('x', 0);
    return { assetId: o.assetId.trim(), place: place as Place, ...(scale !== undefined ? { scale } : {}), ...(x !== undefined ? { x } : {}) };
  });
}

interface Loaded { asset: MediaAsset; picture: Picture; sha256: string }
export interface Who { tenantId: string; orgId: string; /** Who reads the images; undefined: a run with no person. */ subject: string | undefined; /** They approved the run but did not write: no write check runs on them (ADR 1211 D5.1). */ causedOnly?: boolean | undefined }

const writerOf = (who: Who): string | undefined => (who.causedOnly ? undefined : who.subject);

async function load(who: Who, assetId: string): Promise<Loaded> {
  const asset = await readAssetAs(who.tenantId, who.orgId, assetId, who.subject);
  const entry = asset ? await readTokenAs(who.tenantId, who.orgId, asset.serveToken, who.subject) : null;
  if (!asset || !entry) throw new OpenwopError('not_found', 'Image not found.', 404, { assetId });
  if (!isRasterisable(asset.contentType)) throw bad('Use a PNG, JPEG or GIF image.', { assetId, contentType: asset.contentType }, 415);
  if (entry.bytes > MAX_IMAGE_BYTES) throw bad(`Each image may be at most ${MAX_IMAGE_BYTES / 1048576} MB.`, { assetId }, 413);
  return { asset, picture: { mime: asset.contentType, base64: entry.contentBase64 }, sha256: createHash('sha256').update(Buffer.from(entry.contentBase64, 'base64')).digest('hex') };
}

export interface ReadyPieces { inputs: PieceInput[]; loaded: Loaded[]; bounds: PlacedBox[]; ownerSubject: MediaOwnerSubject | undefined }

/** Everything that can be refused about the pieces, before anything is paid for. */
export async function readyPieces(who: Who, inputs: PieceInput[]): Promise<ReadyPieces> {
  const loaded: Loaded[] = [];
  for (const p of inputs) loaded.push(await load(who, p.assetId));
  const bounds = loaded.map((l) => cutoutBounds(l.picture));
  // Positions, not ids: an error's details have ids redacted.
  const solid = inputs.flatMap((_, i) => (bounds[i] === null ? [i] : []));
  if (solid.length > 0) throw bad(`Remove the background from these images first: ${solid.map((i) => `items[${i}]`).join(', ')}.`, { reason: 'background_not_removed', items: solid }, 422);
  return { inputs, loaded, bounds: bounds as PlacedBox[], ownerSubject: await ownerOfDerived(who.tenantId, who.orgId, loaded.map((l) => l.asset), writerOf(who)) };
}

export interface SceneResult { asset: MediaAsset; placed: Array<PlacedBox & { assetId: string }> }

export async function composeAndStore(who: Who, ready: ReadyPieces, args: { sceneAssetId: string; name?: string; uploadedBy: string; runId?: string }): Promise<SceneResult> {
  const { tenantId, orgId } = who;
  const scene = await load(who, args.sceneAssetId);
  // The room may belong to a project too; the result keeps the owner of everything in it.
  const ownerSubject = scene.asset.ownerSubject
    ? await ownerOfDerived(tenantId, orgId, [scene.asset, ...ready.loaded.map((l) => l.asset)], writerOf(who))
    : ready.ownerSubject;
  const out = composeScene(scene.picture, ready.loaded.map((l, i) => ({ ...l.picture, ...ready.inputs[i]! })), ready.bounds);
  if (!out) throw bad('One of the images could not be read.', { sceneAssetId: args.sceneAssetId }, 422);
  const contentHash = createHash('sha256').update(out.png).digest('hex');
  // A picture with an AI layer is AI output (ADR 0945 D4).
  const ai = [scene, ...ready.loaded].some((l) => l.asset.lineage?.generatedBy === 'ai');
  const grounding = {
    mode: 'composite',
    sources: [scene, ...ready.loaded].map((l) => ({ assetId: l.asset.assetId, sha256: l.sha256 })),
    provider: 'openwop', model: RENDERER, op: 'compose-scene',
    ...(args.runId ? { runId: args.runId } : {}),
  };
  const existing = await findAssetByContentHash(tenantId, orgId, contentHash, undefined, ownerSubject);
  const asset = existing
    ? await stampGroundingIfAbsent(existing, grounding, { ai })
    : await withOrgCapacity(tenantId, orgId, out.png.length, async () => {
      const stored = await mediaStorage.put(tenantId, { contentBase64: out.png.toString('base64'), contentType: 'image/png', owner: { orgId, ...(ownerSubject ? { ownerSubject } : {}) } });
      return createAsset({
        tenantId, orgId, ...(ownerSubject ? { ownerSubject } : {}),
        name: args.name ?? 'Room concept.png', contentType: 'image/png',
        sizeBytes: stored.sizeBytes, storageRef: stored.storageRef, serveToken: stored.serveToken,
        tags: ['scene-composite', ...(ai ? ['ai-generated'] : [])], uploadedBy: args.uploadedBy,
        lineage: { derivedFrom: scene.asset.assetId, ...(ai ? { generatedBy: 'ai' } : {}) }, grounding,
        contentHash, bytes: out.png,
      });
    });
  return { asset, placed: out.placed.map((b, i) => ({ assetId: ready.inputs[i]!.assetId, ...b })) };
}

/** The empty-room prompt. The brief is the person's; the rest keeps the model from adding
 *  furniture that would read as a product. */
export function roomPrompt(brief: string): string {
  return `Photograph of an empty room. ${brief}\n\nThe room is completely unfurnished: no furniture, lamps, rugs, art, plants, people or text. Straight-on view at eye level, a plain wall across the back, and clear floor across the whole lower third of the picture.`;
}
