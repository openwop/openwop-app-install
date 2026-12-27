/** Private approval records, with an explicit current-source-authorized audience projection. */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Request } from 'express';
import type { RouteDeps } from '../../routes/registerAllRoutes.js';
import { OpenwopError } from '../../types.js';
import { createDocument, getDocument, getVersion, addVersion, listDocuments } from '../documents/documentsService.js';
import { readAssetAs, viewAsset } from '../media/mediaService.js';
import { audienceFilm } from '../../../../../contracts/films.js';
import { filmTimingHash, validateFilmPerformance, type FilmPerformance } from '../../../../../contracts/filmPerformance.js';
import { filmPlaybackHash, validFilmAppearance, type FilmAppearance } from '../../../../../contracts/filmPlayback.js';
import type { PerformanceSource } from './performances.js';

interface Content {
  version: 1; sourceId: string; revision: string; approvedBy: string; takeId: string;
  performance: FilmPerformance; appearance: FilmAppearance | null;
}
type Load = (req: Request, revision: string, need: 'read' | 'write') => Promise<PerformanceSource>;
type ReadTake = (source: PerformanceSource, id: string, hash: string) => Promise<{ performance: FilmPerformance } | null>;
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const kindFor = (s: PerformanceSource) => 'film-playback-' + digest(JSON.stringify([s.sourceId, s.revision])).slice(0, 40);
const missing = () => new OpenwopError('not_found', 'Approved playback not found.', 404);
function revision(req: Request): string {
  const value = req.query.revision;
  if (typeof value !== 'string' || !value || value.length > 200) throw new OpenwopError('validation_error', 'An exact saved film revision is required.', 400);
  return value;
}
async function read(s: PerformanceSource, id: string) {
  const doc = await getDocument(s.tenantId, s.orgId, id);
  if (!doc || doc.kind !== kindFor(s) || doc.ownerSubject?.kind !== 'user') return null;
  const v = await getVersion(s.tenantId, s.orgId, id, `${id}:1`);
  if (!v) return null;
  let c: Content;
  try { c = JSON.parse(v.content) as Content; } catch { return null; }
  if (!c || c.version !== 1 || c.sourceId !== s.sourceId || c.revision !== s.revision || c.approvedBy !== doc.ownerSubject.id ||
    !validFilmAppearance(c.appearance) ||
    validateFilmPerformance(s.film, c.performance, await filmTimingHash(s.film)).length) return null;
  // No take identity, recorder, private name or approval metadata reaches the audience.
  return { id, revision: c.revision, createdAt: doc.createdAt, film: audienceFilm(s.film), performance: c.performance, appearance: c.appearance };
}
export function registerFilmPlaybackRoutes({ app }: Pick<RouteDeps, 'app'>, base: string, load: Load, readTake: ReadTake): void {
  app.get(`${base}/playbacks`, async (req, res, next) => { try {
    const s = await load(req, revision(req), 'read');
    // Discovery is private to the approving editor; an explicit link grants no extra authority.
    const docs = (await listDocuments(s.tenantId, s.orgId, { kind: kindFor(s), ownerSubject: { kind: 'user', id: s.userId } }))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.documentId.localeCompare(b.documentId));
    const after = req.query.after;
    if (after !== undefined && (typeof after !== 'string' || after.length > 200)) throw new OpenwopError('validation_error', 'Invalid playback cursor.', 400);
    let i = after ? docs.findIndex(d => d.documentId === after) + 1 : 0;
    if (after && !i) throw new OpenwopError('conflict', 'The playback list changed. Refresh it.', 409);
    const playbacks = [];
    for (; i < docs.length && playbacks.length < 20; i++) {
      const p = await read(s, docs[i]!.documentId);
      if (p) playbacks.push({ id: p.id, createdAt: p.createdAt, durationMs: p.performance.durationMs });
    }
    res.setHeader('Cache-Control', 'no-store'); res.json({ playbacks, next: i < docs.length ? docs[i - 1]!.documentId : null });
  } catch (e) { next(e); } });
  app.post(`${base}/playbacks`, async (req, res, next) => { try {
    const s = await load(req, revision(req), 'write');
    const b = req.body as Record<string, unknown> | undefined;
    if (!b || Object.keys(b).some(k => !['requestId', 'takeId', 'reviewed', 'reviewHash'].includes(k)) || b.reviewed !== true ||
      typeof b.requestId !== 'string' || !/^[a-zA-Z0-9-]{16,80}$/.test(b.requestId) || typeof b.takeId !== 'string' || !/^film-take:[a-f0-9]{64}$/.test(b.takeId))
      throw new OpenwopError('validation_error', 'Select a saved take and explicitly review its timing before approval.', 400);
    const appearance = s.appearance ?? null;
    if (b.reviewHash !== await filmPlaybackHash(s.film, appearance)) throw new OpenwopError('conflict', 'The visuals or appearance changed. Reload and review before approving.', 409);
    const take = await readTake(s, b.takeId, await filmTimingHash(s.film));
    if (!take) throw missing();
    const id = 'film-playback:' + digest(JSON.stringify([s.tenantId, s.orgId, s.sourceId, s.revision, s.userId, b.requestId]));
    // Do not duplicate source copy/notes/Media IDs into a separately owned Document:
    // its generic owner ACL must not become a way around revoked source access.
    const content: Content = { version: 1, sourceId: s.sourceId, revision: s.revision, approvedBy: s.userId, takeId: b.takeId, performance: take.performance, appearance };
    const existing = await getDocument(s.tenantId, s.orgId, id);
    if (existing && (existing.kind !== kindFor(s) || existing.ownerSubject?.kind !== 'user' || existing.ownerSubject.id !== s.userId)) throw missing();
    await createDocument({ tenantId: s.tenantId, orgId: s.orgId, documentId: id, title: 'Approved film playback', kind: kindFor(s), format: 'markdown', ownerSubject: { kind: 'user', id: s.userId }, createdBy: s.userId, provenance: { producedBy: { kind: 'user', id: s.userId } } });
    const v = await addVersion(s.tenantId, s.orgId, id, { content: JSON.stringify(content), baseVersionId: null, idempotencyKey: 'first', producedBy: { kind: 'user', id: s.userId } });
    if (!isDeepStrictEqual(JSON.parse(v.content), content)) throw new OpenwopError('conflict', 'This approval request already belongs to another playback.', 409);
    const saved = await read(s, id);
    if (!saved) throw new OpenwopError('conflict', 'Approval save is incomplete. Retry the same request.', 409);
    res.setHeader('Cache-Control', 'no-store'); res.status(existing ? 200 : 201).json({ id: saved.id, createdAt: saved.createdAt, durationMs: saved.performance.durationMs });
  } catch (e) { next(e); } });
  app.get(`${base}/playbacks/:playbackId`, async (req, res, next) => { try {
    const s = await load(req, revision(req), 'read');
    const p = await read(s, req.params.playbackId);
    if (!p) throw missing();
    const assetUrls: Record<string, string> = {}; let missingMedia = 0;
    const ids = new Set(p.film.scenes.flatMap(scene => scene.elements.filter(e => e.kind === 'image').map(e => e.assetId!)));
    for (const id of ids) {
      const asset = await readAssetAs(s.tenantId, s.orgId, id, s.userId); // ADR 1211 D5.1
      if (asset && ['image/jpeg', 'image/png', 'image/webp'].includes(asset.contentType)) assetUrls[id] = viewAsset(asset).serveUrl;
      else missingMedia++;
    }
    res.setHeader('Cache-Control', 'no-store'); res.json({ ...p, assetUrls, missingMedia });
  } catch (e) { next(e); } });
}
