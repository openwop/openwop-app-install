/**
 * ADR-1320 P1 (PAG-14) — bring in a web page a person has the right to copy.
 *
 * `proposePageImport` reads the page and returns a proposal; it stores nothing.
 * `acceptPageImport` takes what the person kept, copies the pictures they picked into the
 * media library and creates an ordinary draft. Neither fetches before the person has
 * confirmed their rights. The fetched HTML is never stored or logged.
 */
import { createHash } from 'node:crypto';
import { sniffImageType } from '../../host/allowedUploadMime.js';
import { getContentLanguageSettings } from '../../host/contentLocales.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { createLogger } from '../../observability/logger.js';
import { OpenwopError } from '../../types.js';
import { createAsset, dropHeldAsset, findAssetByContentHash, shareHeldAsset, withOrgCapacity } from '../media/mediaService.js';
import * as mediaStorage from '../media/mediaStorage.js';
import { cleanContent } from './cmsText.js';
import { CMS_FIELD_LIMITS as MAX, createPage, getPage, validateSection, validateSections, type Page, type Section } from './cmsService.js';
import { IMPORT_SECTION_TYPES, mapBlocks } from './pageImportMap.js';
import { IMPORT_PARSE_LIMITS, LeftOutTally, parseSourcePage, type LeftOut } from './pageImportParse.js';
import { checkAddress, IMPORT_READ_LIMITS, readPublicResource, readSourcePage, refuseRead, sourceAddress } from './pageImportRead.js';

const log = createLogger('feature.cms.pageImport');
const PICTURE_BYTES = 5_000_000;
const PICTURES_AT_ONCE = 4;
const PICTURES_TOTAL_MS = 90_000;

export interface ImportActor { tenantId: string; orgId: string; userId: string }

function invalid(field: string, message: string): OpenwopError {
  return new OpenwopError('validation_error', message, 400, { field });
}

/** The address, once the person has confirmed their rights. Runs before any request. */
export function confirmedAddress(body: Record<string, unknown>): URL {
  if (body.rightsConfirmed !== true) throw invalid('rightsConfirmed', 'Confirm that you own this page or have permission to copy it.');
  if (typeof body.url !== 'string' || !body.url.trim()) throw invalid('url', 'Give the address of the page.');
  return checkAddress(body.url.trim());
}

function audit(actor: ImportActor, action: string, resource: string, extra: Record<string, unknown>): void {
  const at = new Date().toISOString();
  void hostExtStorage()
    .appendAudit({ timestamp: at, principalId: actor.userId, action: `cms.${action}`, resource, outcome: 'success', payload: { tenantId: actor.tenantId, orgId: actor.orgId, actor: actor.userId, at, ...extra } })
    .catch((err: unknown) => log.warn('page_import_audit_failed', { action, error: err instanceof Error ? err.message : String(err) }));
}

export interface ProposedPicture { url: string; alt: string; /** The section it followed on the source page. */ afterSection?: string }
export interface PageImportProposal {
  source: { url: string };
  title: string;
  sections: Section[];
  pictures: ProposedPicture[];
  leftOut: LeftOut[];
  arranged: 'by_ai' | 'in_order';
  arrangedReason?: 'no_ai' | 'too_long';
}

export async function proposePageImport(actor: ImportActor, address: URL): Promise<PageImportProposal> {
  const read = await readSourcePage(address.href);
  const page = parseSourcePage(read.html, read.url);
  if (page.tooMuchText) throw refuseRead('too_large', 'The page has too much text to bring in as one page.');
  if (page.blocks.length === 0) {
    throw new OpenwopError('validation_error', 'No text was found on that page. Pages drawn only by script cannot be brought in.', 422, { field: 'url', reason: 'no_text' });
  }
  const mapped = await mapBlocks({ tenantId: actor.tenantId, userId: actor.userId, blocks: page.blocks });
  const used = new Set(mapped.sections.flatMap((s) => s.blocks));
  const unused = new LeftOutTally();
  page.blocks.forEach((b, n) => { if (!used.has(n)) unused.add('unused', b.text); });
  const pictures = page.pictures.map((p): ProposedPicture => {
    let nearest = -1;
    let after: string | undefined;
    for (const s of mapped.sections) for (const n of s.blocks) if (n < p.before && n > nearest) { nearest = n; after = s.section.sectionId; }
    return { url: p.url, alt: p.alt, ...(after ? { afterSection: after } : {}) };
  });
  audit(actor, 'page-import.read', actor.orgId, { source: sourceAddress(address) });
  return {
    source: { url: sourceAddress(address) },
    title: page.title,
    sections: mapped.sections.map((s) => s.section),
    pictures,
    leftOut: [...page.leftOut, ...unused.entries()],
    arranged: mapped.arranged,
    ...(mapped.arranged === 'in_order' ? { arrangedReason: mapped.reason } : {}),
  };
}

// ── Accept ──────────────────────────────────────────────────────────────────

interface ChosenPicture { url: URL; alt: string; afterSection?: string }
export type PictureResult = { url: string; status: 'added'; assetId: string } | { url: string; status: 'failed'; reason: string };

function readSections(raw: unknown, baseLocale: string, tenantId: string): Section[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX.sections) throw invalid('sections', `Keep 1 to ${MAX.sections} sections.`);
  const sections = validateSections(raw, baseLocale, tenantId);
  if (sections.some((s) => !IMPORT_SECTION_TYPES.has(s.type) || s.ref)) throw invalid('sections', `An imported page holds only these sections: ${[...IMPORT_SECTION_TYPES].join(', ')}.`);
  return sections;
}

function readPictures(raw: unknown): ChosenPicture[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > IMPORT_PARSE_LIMITS.pictures) throw invalid('pictures', `Pick at most ${IMPORT_PARSE_LIMITS.pictures} pictures.`);
  return raw.map((p: unknown, i) => {
    const r = (p && typeof p === 'object' ? p : {}) as Record<string, unknown>;
    if (typeof r.url !== 'string') throw invalid('pictures', 'Each picture needs its address.');
    return {
      url: checkAddress(r.url),
      alt: cleanContent(typeof r.alt === 'string' ? r.alt : '', MAX.alt, `pictures[${i}].alt`),
      ...(typeof r.afterSection === 'string' ? { afterSection: r.afterSection } : {}),
    };
  });
}

/** A raster picture by its BYTES; the name and the declared type decide nothing. */
async function fetchPicture(url: URL, overall: AbortSignal): Promise<{ bytes: Buffer; contentType: string }> {
  const signal = AbortSignal.any([overall, AbortSignal.timeout(IMPORT_READ_LIMITS.timeoutMs)]);
  const { bytes } = await readPublicResource(url, { accept: 'image/png,image/jpeg,image/webp,image/gif', maxBytes: PICTURE_BYTES, signal });
  const contentType = sniffImageType(bytes);
  if (!contentType) throw refuseRead('not_a_picture', 'That file is not a PNG, JPEG, WebP or GIF picture.');
  return { bytes, contentType };
}

function pictureName(url: URL): string {
  const last = url.pathname.split('/').pop() ?? '';
  try { return decodeURIComponent(last) || url.hostname; } catch { return last || url.hostname; }
}

interface StoredPicture { assetId: string; token: string; contentHash: string }

/** The library's picture with these bytes, or a new copy. A new copy is held until its page
 *  is saved (`shareCopies`): the library does not show it and nothing else can use it, because it is
 *  removed when the import ends without a page. `mine`: the copies this import made. */
async function storePicture(actor: ImportActor, picture: ChosenPicture, source: string, file: { bytes: Buffer; contentType: string }, mine: StoredPicture[]): Promise<StoredPicture> {
  const { tenantId, orgId, userId } = actor;
  const contentHash = createHash('sha256').update(file.bytes).digest('hex');
  const own = mine.find((c) => c.contentHash === contentHash);
  if (own) return own;
  const existing = await findAssetByContentHash(tenantId, orgId, contentHash);
  if (existing) return { assetId: existing.assetId, token: existing.serveToken, contentHash };
  const asset = await withOrgCapacity(tenantId, orgId, file.bytes.length, async () => {
    const stored = await mediaStorage.put(tenantId, { contentBase64: file.bytes.toString('base64'), contentType: file.contentType, owner: { orgId } });
    return createAsset({
      tenantId, orgId, name: pictureName(picture.url), contentType: file.contentType,
      sizeBytes: stored.sizeBytes, storageRef: stored.storageRef, serveToken: stored.serveToken,
      uploadedBy: userId, bytes: file.bytes, held: true,
      // `derivedFrom` names an asset, so the address goes in the rights note.
      lineage: { rightsNote: `Copied from ${sourceAddress(picture.url)} when ${source} was brought in; the importer confirmed the right to copy it.` },
    });
  });
  const copy = { assetId: asset.assetId, token: asset.serveToken, contentHash };
  mine.push(copy);
  return copy;
}

/** The page is saved, so its copies stay: from now on the library shows them. */
async function shareCopies({ tenantId, orgId }: ImportActor, copies: readonly StoredPicture[]): Promise<void> {
  for (const { assetId, contentHash } of copies) {
    try {
      await shareHeldAsset(tenantId, orgId, assetId, contentHash);
    } catch (e) { // the page is right; the library shows the picture when the hold passes
      log.warn('page_import_share_failed', { assetId, error: e instanceof Error ? e.message : String(e) });
    }
  }
}

/**
 * The draft's id, from who accepted what: the same request sent again names the same page.
 * Section ids are new in every proposal, so bringing the page in again makes a new draft.
 */
function draftId({ orgId, userId }: ImportActor, address: URL, body: Record<string, unknown>): string {
  const asked = JSON.stringify([orgId, userId, address.href, body.title, body.slug ?? null, body.sections, body.pictures ?? []]);
  return `page:import-${createHash('sha256').update(asked).digest('hex').slice(0, 32)}`;
}

/** Remove the copies this call made. Nothing uses one while it is held; one whose hold has passed
 *  is in the library, and stays. */
async function dropCopies({ tenantId, orgId }: ImportActor, copies: readonly { assetId: string }[]): Promise<void> {
  for (const { assetId } of copies) {
    try {
      await dropHeldAsset(tenantId, orgId, assetId);
    } catch (e) {
      log.warn('page_import_cleanup_failed', { assetId, error: e instanceof Error ? e.message : String(e) });
    }
  }
}

/** `repeated`: this request already made its draft, so nothing was fetched or created. The
 *  picture results belong to the first answer; the page has the pictures that were added. */
export async function acceptPageImport(actor: ImportActor, address: URL, body: Record<string, unknown>): Promise<{ page: Page; pictures: PictureResult[]; repeated?: true }> {
  const { tenantId, orgId, userId } = actor;
  if (typeof body.title !== 'string' || !body.title.trim()) throw invalid('title', 'Give the page a title.');
  if (body.slug !== undefined && typeof body.slug !== 'string') throw invalid('slug', 'The page address must be text.');
  const { baseLocale } = await getContentLanguageSettings(tenantId, orgId);
  const kept = readSections(body.sections, baseLocale, tenantId);
  const chosen = readPictures(body.pictures);
  if (kept.length + chosen.length > MAX.sections) throw invalid('pictures', `Each picture is its own section, and a page holds ${MAX.sections}. Pick fewer pictures or keep fewer sections.`);

  const pageId = draftId(actor, address, body);
  const before = await getPage(tenantId, orgId, pageId);
  if (before) return { page: before, pictures: [], repeated: true };

  const source = sourceAddress(address);
  const created: StoredPicture[] = [];
  const results: PictureResult[] = [];
  const placed = new Map<string, Section[]>();
  try {
    const overall = AbortSignal.timeout(PICTURES_TOTAL_MS);
    for (let i = 0; i < chosen.length; i += PICTURES_AT_ONCE) { // a few at a time bounds memory
      const batch = chosen.slice(i, i + PICTURES_AT_ONCE);
      const files = await Promise.allSettled(batch.map((p) => fetchPicture(p.url, overall)));
      for (const [n, picture] of batch.entries()) {
        const file = files[n];
        try {
          if (!file) continue;
          if (file.status === 'rejected') throw file.reason;
          const stored = await storePicture(actor, picture, source, file.value, created);
          const section = validateSection({ type: 'image', data: { token: stored.token, ...(picture.alt ? { alt: picture.alt } : {}) } }, baseLocale, tenantId);
          const key = kept.some((s) => s.sectionId === picture.afterSection) ? picture.afterSection ?? '' : '';
          placed.set(key, [...(placed.get(key) ?? []), section]);
          results.push({ url: picture.url.href, status: 'added', assetId: stored.assetId });
        } catch (err) {
          // One bad picture does not lose the page; the answer names it.
          if (!(err instanceof OpenwopError)) throw err;
          results.push({ url: picture.url.href, status: 'failed', reason: typeof err.details?.reason === 'string' ? err.details.reason : 'not_stored' });
        }
      }
    }
    const sections = [...kept.flatMap((s) => [s, ...(placed.get(s.sectionId) ?? [])]), ...(placed.get('') ?? [])];
    const importedFrom = { url: source, confirmedBy: userId, at: new Date().toISOString() };
    const page = await createPage({
      tenantId, orgId, pageId, title: body.title, ...(typeof body.slug === 'string' && body.slug.trim() ? { slug: body.slug } : {}),
      sections, createdBy: userId, baseLocale,
      importedFrom, ownPictures: created.map((c) => c.token),
    });
    if (page.importedFrom !== importedFrom) {
      // The same request, sent twice at once, made the page first, with its own copies.
      await dropCopies(actor, created);
      return { page, pictures: [], repeated: true };
    }
    await shareCopies(actor, created);
    audit(actor, 'page-import.accept', page.pageId, { pageId: page.pageId, source, rightsConfirmed: true, pictures: results.filter((r) => r.status === 'added').length });
    return { page, pictures: results };
  } catch (err) {
    // This call made no page.
    await dropCopies(actor, created);
    throw err;
  }
}
