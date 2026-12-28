/**
 * ADR 1197 D5 / D7 (P2) — files an outside collaborator attaches in the client chat.
 *
 * THE FLOW. The collaborator uploads each file on its own
 * (`POST /collab/grants/:grantId/attachments`), then sends a turn naming up to
 * {@link MAX_ATTACHMENTS_PER_TURN} of them (`attachmentIds`). One file per request
 * because Cloud Run refuses a request body over 32 MiB, and three 10 MB files as
 * base64 are about 40 MB. (The ADR said "multipart on the turn route"; see its
 * P2 correction note.)
 *
 * WHOSE DATA. An attachment is the firm's: stored in the grant's tenant, keyed by
 * the grant, never in the collaborator's home tenant. Like the vendor intake
 * (ADR 0958 P3), the bytes live in this module's own store and no route serves
 * them: there is no media asset, no capability token and no library row, so no
 * media door can reach them (ADR 0818: guard at the exit). The collaborator can
 * delete one but never read it back. A client tool reads its TEXT (P3,
 * {@link readAttachmentText}); the bytes never leave this module.
 *
 * TEXT (P3, D4/D6). Text is extracted by the host's one extractor
 * (`host/fileText`) on first read and cached beside the bytes, so a second read
 * pays nothing. A scan is OCR'd on the outsider credential (the firm's own key, or
 * managed only for a listed operator tenant, `resolveOutsiderMediaAi`), never the
 * managed key for an ordinary firm, and each OCR'd page counts against the firm's
 * daily page cap. The text reaches a model only as a tool result, which the
 * shared tool loop fences as untrusted like every tool result (ADR 0027).
 *
 * THE WRITER'S CHECKS, each a typed 4xx before any byte is stored: the type
 * allowlist proven by the bytes (a PDF labelled `.xlsx` is refused), at most
 * {@link MAX_ATTACHMENT_BYTES} per file, {@link DEFAULT_ATTACHMENTS_PER_GRANT_DAY}
 * new files per grant per day, {@link MAX_GRANT_HELD_BYTES} held per grant, and
 * the upload scanner (ADR 0958 Q2: no scanner, no outsider uploads). The same
 * file sent twice through one grant is stored once and spends nothing.
 *
 * ERASURE AND RETENTION. A row names its collaborator, so their erasure and their
 * org's teardown delete it (the collaborator erase and purge hooks). Clearing the
 * conversation deletes the grant's attachments too. Every row ages out
 * {@link ATTACHMENT_TTL_DAYS} days after upload (default-ON kvAgeOut). Rows carry
 * `tenantId` for tenant teardown.
 *
 * @see docs/adr/1197-collaborator-attachments-and-file-text.md
 */
import { createHash, randomUUID } from 'node:crypto';
import { OpenwopError } from '../types.js';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { registerKvAgeOut } from './kvAgeOut.js';
import { foldAgeOutIntoClassSweep } from './retentionClassSweep.js';
import { cleanString } from './boundedStrings.js';
import { declarePiiFields } from './dataClassification.js';
import { MIME_SIGNATURES, sniffImageType } from './allowedUploadMime.js';
import { scanUpload, scannerRequiredButMissing } from './uploadScan.js';
import { getGrant, registerCollaboratorEraseHook, registerCollaboratorExportHook, registerCollaboratorPurgeHook, type GrantUse } from './externalCollaborators.js';
import { extractFileText, FileTextError } from './fileTextExtraction.js';
import { resolveOutsiderMediaAi } from './outsiderTurnCredential.js';
import type { ClientToolScope } from './clientProjectTools.js';
import { createLogger } from '../observability/logger.js';
import type { SubjectExportSections } from './subjectExport.js';

const log = createLogger('host.collabAttachments');

const MiB = 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 10 * MiB;
export const MAX_ATTACHMENTS_PER_TURN = 3;
const DEFAULT_ATTACHMENTS_PER_GRANT_DAY = 20;
/** Held at once per grant. 20 a day for 30 days would otherwise be 6 GB. */
const MAX_GRANT_HELD_BYTES = 200 * MiB;
export const ATTACHMENT_TTL_DAYS = 30;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
/** D2's types: PDF, Word, Excel and CSV, plus scans. */
export const ATTACHMENT_TYPES: readonly string[] = ['application/pdf', DOCX, XLSX, 'text/csv', 'image/png', 'image/jpeg', 'image/webp', 'image/tiff'];

export interface CollabAttachment {
  /** `${grantId}::${attachmentId}` */
  key: string;
  attachmentId: string;
  grantId: string;
  tenantId: string;
  orgId: string;
  collaboratorId: string;
  name: string;
  mime: string;
  bytes: number;
  contentHash: string;
  scan: 'clean' | 'not_configured';
  uploadedAt: string;
}
interface AttachmentBytes { key: string; tenantId: string; contentBase64: string; uploadedAt: string }

/** What the collaborator and a client tool see of one. */
export interface AttachmentView { attachmentId: string; name: string; mime: string; bytes: number }

declarePiiFields('collab:attachment', ['name']);
declarePiiFields('collab:attachment-bytes', ['contentBase64'], { maskGloballyByFieldName: false });

const keyOf = (grantId: string, attachmentId: string): string => `${grantId}::${attachmentId}`;
// ADR 1169 — declared beside a literal handle, not through defineCollection: the
// ADR 0464 erasure census finds a store only by its quoted namespace in a DurableCollection constructor.
const attachments = new DurableCollection<CollabAttachment>('collab:attachment', (a) => a.key, undefined, (a) => a.tenantId);
declareCollection('collab:attachment', {
  owner: 'host', description: "A file an outside collaborator attached to a project chat turn: its name, type, size and scan result, held under the grant",
  tenantKey: 'indexed', pii: ['name'], erasure: 'eraser', eraser: 'eraseExternalCollaboratorSubject', retention: { kind: 'operational', days: ATTACHMENT_TTL_DAYS },
  // ADR 1237 P5 — erasure reaches it through its collaborator: the collaborator's
  // eraser runs this file's `CollaboratorEraseHook`, which deletes the row with its
  // bytes and text. Declared so the catalog (and the Proofline probe) can see the path.
  references: [{ field: 'collaboratorId', target: 'extcollab:c', onDelete: 'cascade' }],
  // ADR 1182 P5 — mirrors `CollabAttachment`; a new field needs a line here.
  schema: {
    type: 'object',
    required: ['key', 'attachmentId', 'grantId', 'tenantId', 'orgId', 'collaboratorId', 'name', 'mime', 'bytes', 'contentHash', 'scan', 'uploadedAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 }, attachmentId: { type: 'string', minLength: 1 }, grantId: { type: 'string', minLength: 1 },
      tenantId: { type: 'string', minLength: 1 }, orgId: { type: 'string', minLength: 1 }, collaboratorId: { type: 'string', minLength: 1 },
      name: { type: 'string', minLength: 1 }, mime: { type: 'string', minLength: 1 }, bytes: { type: 'integer', minimum: 0 },
      contentHash: { type: 'string', minLength: 1 }, scan: { enum: ['clean', 'not_configured'] }, uploadedAt: { type: 'string', minLength: 1 },
    },
  },
});
const attachmentBytes = new DurableCollection<AttachmentBytes>('collab:attachment-bytes', (b) => b.key, undefined, (b) => b.tenantId);
declareCollection('collab:attachment-bytes', {
  owner: 'host', description: "The bytes of a collaborator's attachment, kept apart from its metadata row",
  tenantKey: 'indexed', pii: ['contentBase64'], erasure: 'eraser', eraser: 'eraseExternalCollaboratorSubject', retention: { kind: 'operational', days: ATTACHMENT_TTL_DAYS },
  references: [{ field: 'key', target: 'collab:attachment', onDelete: 'cascade' }], // ADR 1237 P5 — deleted with its metadata row
  // ADR 1182 P5 — mirrors `AttachmentBytes`.
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'contentBase64', 'uploadedAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 }, tenantId: { type: 'string', minLength: 1 },
      contentBase64: { type: 'string' }, uploadedAt: { type: 'string', minLength: 1 },
    },
  },
});
// Default ON: the retention is part of the privacy promise, not an operator option.
registerKvAgeOut({ id: 'collab:attachment', prefix: 'hostext:collab:attachment:', ttlDays: ATTACHMENT_TTL_DAYS, timestampField: 'uploadedAt', acceptIndexed: true });
registerKvAgeOut({ id: 'collab:attachment-bytes', prefix: 'hostext:collab:attachment-bytes:', ttlDays: ATTACHMENT_TTL_DAYS, timestampField: 'uploadedAt', acceptIndexed: true });

/** P3 — a file's extracted text, cached on first read. Deleted with the file. */
interface AttachmentTextRow { key: string; tenantId: string; text: string; truncated: boolean; uploadedAt: string; extractedAt: string }
declarePiiFields('collab:attachment-text', ['text'], { maskGloballyByFieldName: false });
const attachmentTexts = new DurableCollection<AttachmentTextRow>('collab:attachment-text', (t) => t.key, undefined, (t) => t.tenantId);
declareCollection('collab:attachment-text', {
  owner: 'host', description: "The text read from a collaborator's attachment, cached so a second read neither re-parses nor re-pays OCR",
  tenantKey: 'indexed', pii: ['text'], erasure: 'eraser', eraser: 'eraseExternalCollaboratorSubject', retention: { kind: 'operational', days: ATTACHMENT_TTL_DAYS },
  references: [{ field: 'key', target: 'collab:attachment', onDelete: 'cascade' }], // ADR 1237 P5 — deleted with its file
  // ADR 1182 P5 — mirrors `AttachmentTextRow`.
  schema: {
    type: 'object',
    required: ['key', 'tenantId', 'text', 'truncated', 'uploadedAt', 'extractedAt'],
    additionalProperties: false,
    properties: {
      key: { type: 'string', minLength: 1 }, tenantId: { type: 'string', minLength: 1 }, text: { type: 'string' },
      truncated: { type: 'boolean' }, uploadedAt: { type: 'string', minLength: 1 }, extractedAt: { type: 'string', minLength: 1 },
    },
  },
});
// Aged out with the file it was read from (same timestamp, same TTL).
registerKvAgeOut({ id: 'collab:attachment-text', prefix: 'hostext:collab:attachment-text:', ttlDays: ATTACHMENT_TTL_DAYS, timestampField: 'uploadedAt', acceptIndexed: true });

interface AttachDay { cKey: string; count: number; tenantId: string; updatedAt: string }
const attachDays = new DurableCollection<AttachDay>('collab:attach:day', (d) => d.cKey);
declareCollection('collab:attach:day', {
  owner: 'host', description: 'A per-grant (or per-tenant) daily counter for attachment and OCR caps',
  tenantKey: 'field', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'scratch', hours: 48 },
  // ADR 1182 P5 — mirrors `AttachDay`.
  schema: {
    type: 'object',
    required: ['cKey', 'count', 'tenantId', 'updatedAt'],
    additionalProperties: false,
    properties: {
      cKey: { type: 'string', minLength: 1 }, count: { type: 'integer', minimum: 0 },
      tenantId: { type: 'string', minLength: 1 }, updatedAt: { type: 'string', minLength: 1 },
    },
  },
});
// ADR 1221 D7 / P7a — folded from kvAgeOut (2 days on `updatedAt`, which every write sets).
foldAgeOutIntoClassSweep('collab:attach:day', { hours: 48 });

export const viewOf = (a: CollabAttachment): AttachmentView => ({ attachmentId: a.attachmentId, name: a.name, mime: a.mime, bytes: a.bytes });

const notFound = (): OpenwopError => new OpenwopError('not_found', 'Not found.', 404, {});
const invalid = (field: string, message: string, status = 400, extra: Record<string, unknown> = {}): OpenwopError =>
  new OpenwopError('validation_error', message, status, { field, ...extra });

function perGrantDayCap(): number {
  const n = Number(process.env.OPENWOP_COLLAB_ATTACHMENTS_PER_GRANT_DAY);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_ATTACHMENTS_PER_GRANT_DAY;
}

const TIFF = (b: Buffer): boolean => b.length > 4 && ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) || (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a));
/** The part an Office Open XML package of this type must hold. */
const OOXML_PART: Readonly<Record<string, string>> = { [DOCX]: 'word/document.xml', [XLSX]: 'xl/workbook.xml' };

/**
 * The type to store for these bytes, or null to refuse. Never the declared type
 * alone: an image is relabelled to what its bytes are (within the allowlist); PDF
 * must carry its header; Word and Excel must be a zip holding their own main part
 * (so a `.docx` renamed `.xlsx` is refused too); CSV must be UTF-8 text with no NUL.
 */
export async function attachmentContentType(declared: string, bytes: Buffer): Promise<string | null> {
  if (!ATTACHMENT_TYPES.includes(declared)) return null;
  if (declared.startsWith('image/')) {
    if (TIFF(bytes)) return 'image/tiff';
    const sniffed = sniffImageType(bytes);
    return sniffed && ATTACHMENT_TYPES.includes(sniffed) ? sniffed : null;
  }
  if (declared === 'application/pdf') return MIME_SIGNATURES['application/pdf']!(bytes) ? declared : null;
  if (declared === 'text/csv') {
    if (bytes.includes(0)) return null;
    try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
    return declared;
  }
  const part = OOXML_PART[declared];
  if (!part || !(bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04)) return null;
  try {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(bytes);
    return zip.file(part) && zip.file('[Content_Types].xml') ? declared : null;
  } catch {
    return null;
  }
}

type Claim = 'claimed' | 'full' | 'contended';
async function claimDay(cKey: string, tenantId: string, limit: number): Promise<Claim> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await attachDays.get(cKey);
    if ((cur?.count ?? 0) >= limit) return 'full';
    if (await attachDays.compareAndSwap(cur ?? null, { cKey, count: (cur?.count ?? 0) + 1, tenantId, updatedAt: new Date().toISOString() })) return 'claimed';
  }
  return 'contended';
}
async function releaseDay(cKey: string): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const cur = await attachDays.get(cKey);
    if (!cur || cur.count <= 0) return;
    if (await attachDays.compareAndSwap(cur, { ...cur, count: cur.count - 1, updatedAt: new Date().toISOString() })) return;
  }
}

/** The grant's attachments, read with the grant's tenant asserted. */
async function listForGrant(use: GrantUse): Promise<CollabAttachment[]> {
  return (await attachments.listByPrefix(`${use.grant.grantId}::`)).filter((a) => a.tenantId === use.tenantId && a.grantId === use.grant.grantId);
}

/**
 * Store one file for the grant. `use` is a checked use of the caller's grant (the
 * route ran `checkGrantUse`); tenant, org and collaborator come from it. Returns
 * `created: false` when the same bytes were already attached through this grant.
 */
export async function storeAttachment(use: GrantUse, body: { name?: unknown; contentType?: unknown; contentBase64?: unknown }, now: Date = new Date()): Promise<{ attachment: CollabAttachment; created: boolean }> {
  const name = cleanString(body.name, 120, '').trim();
  if (!name) throw invalid('name', 'The file needs a `name`.');
  const b64 = typeof body.contentBase64 === 'string' ? body.contentBase64 : '';
  if (!b64 || !BASE64_RE.test(b64) || b64.length % 4 !== 0) throw invalid('contentBase64', 'The file needs valid base64 `contentBase64`.');
  // Checked on the encoded length first, so an oversized body is refused before it is decoded.
  if (Math.floor(b64.length / 4) * 3 > MAX_ATTACHMENT_BYTES + 2) {
    throw invalid('contentBase64', `A file may be at most ${MAX_ATTACHMENT_BYTES / MiB} MB.`, 413, { reason: 'attachment_too_large' });
  }
  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0) throw invalid('contentBase64', 'The file is empty.');
  if (buf.length > MAX_ATTACHMENT_BYTES) throw invalid('contentBase64', `A file may be at most ${MAX_ATTACHMENT_BYTES / MiB} MB.`, 413, { reason: 'attachment_too_large' });
  const declared = typeof body.contentType === 'string' ? body.contentType.trim().toLowerCase().split(';')[0]!.trim() : '';
  const mime = await attachmentContentType(declared, buf);
  if (!mime) {
    throw invalid('contentType', `"${name}" is not a file the assistant can take. Send a PDF, a Word or Excel file, a CSV, or a PNG, JPEG, WebP or TIFF image, and the file must really be that type.`, 415, { reason: 'attachment_type', accepted: ATTACHMENT_TYPES });
  }
  const contentHash = createHash('sha256').update(buf).digest('hex');
  const mine = await listForGrant(use);
  const same = mine.find((a) => a.contentHash === contentHash);
  if (same) return { attachment: same, created: false };

  // ADR 0958 Q2 — no scanner, no outsider uploads (unless the dev waiver is set).
  if (scannerRequiredButMissing()) {
    throw new OpenwopError('service_unavailable', 'Files cannot be attached yet: no file scanner is set up for this workspace.', 503, { reason: 'scanner_required' });
  }
  if (mine.reduce((n, a) => n + a.bytes, 0) + buf.length > MAX_GRANT_HELD_BYTES) {
    throw new OpenwopError('rate_limited', 'This project holds as many attached files as it can. Remove some, or clear the conversation, first.', 429, { reason: 'attachment_quota' });
  }
  const dayKey = `grant:${use.grant.grantId}:${now.toISOString().slice(0, 10)}`;
  const claim = await claimDay(dayKey, use.tenantId, perGrantDayCap());
  if (claim === 'contended') throw new OpenwopError('service_unavailable', 'Busy. Try again in a moment.', 503, {});
  if (claim === 'full') throw new OpenwopError('rate_limited', 'You have attached as many files as you can today. Try again tomorrow.', 429, { reason: 'attachments_per_grant_day' });

  const key = keyOf(use.grant.grantId, `catt_${randomUUID()}`);
  try {
    const verdict = await scanUpload({ tenantId: use.tenantId, contentType: mime, bytes: buf });
    if (verdict === 'infected') throw new OpenwopError('validation_error', `"${name}" was refused by the file scanner.`, 422, { reason: 'scan_infected' });
    if (verdict === 'error') throw new OpenwopError('service_unavailable', 'Files cannot be checked right now, so nothing was attached. Try again later.', 503, { reason: 'scan_unavailable' });
    const uploadedAt = now.toISOString();
    const row: CollabAttachment = {
      key, attachmentId: key.split('::')[1]!, grantId: use.grant.grantId, tenantId: use.tenantId, orgId: use.orgId,
      collaboratorId: use.collaborator.collaboratorId, name, mime, bytes: buf.length, contentHash,
      scan: verdict === 'clean' ? 'clean' : 'not_configured', uploadedAt,
    };
    // Bytes first: a row is never visible without its bytes.
    await attachmentBytes.put({ key, tenantId: use.tenantId, contentBase64: b64, uploadedAt });
    if (!(await attachments.compareAndSwap(null, row))) {
      await attachmentBytes.delete(key).catch(() => undefined);
      throw new OpenwopError('conflict', 'Try again.', 409, {});
    }
    return { attachment: row, created: true };
  } catch (err) {
    // Nothing was kept, so the day's allowance is given back.
    await releaseDay(dayKey);
    throw err;
  }
}

/** The collaborator removes one of their grant's attachments. Uniform 404. */
export async function deleteAttachment(use: GrantUse, attachmentId: string): Promise<void> {
  const a = await attachments.get(keyOf(use.grant.grantId, attachmentId));
  if (!a || a.tenantId !== use.tenantId || a.grantId !== use.grant.grantId) throw notFound();
  await attachments.delete(a.key);
  await attachmentBytes.delete(a.key);
  await attachmentTexts.delete(a.key);
}

/**
 * The attachments a turn names: at most {@link MAX_ATTACHMENTS_PER_TURN}, each this
 * grant's and still held. Any other id is the same 404 (an id from another grant
 * is indistinguishable from one that never existed).
 */
export async function attachmentsForTurn(use: GrantUse, raw: unknown): Promise<CollabAttachment[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string')) throw invalid('attachmentIds', '`attachmentIds` must be a list of attachment ids.');
  const ids = [...new Set(raw as string[])];
  if (ids.length > MAX_ATTACHMENTS_PER_TURN) {
    throw invalid('attachmentIds', `A message can carry at most ${MAX_ATTACHMENTS_PER_TURN} files.`, 400, { reason: 'attachments_per_turn' });
  }
  const out: CollabAttachment[] = [];
  for (const id of ids) {
    const a = await attachments.get(keyOf(use.grant.grantId, id));
    if (!a || a.tenantId !== use.tenantId || a.grantId !== use.grant.grantId) {
      throw new OpenwopError('not_found', 'That attached file is no longer available. Attach it again.', 404, { field: 'attachmentIds' });
    }
    out.push(a);
  }
  return out;
}

/** The grant's conversation was cleared: its attachments go too. */
export async function clearGrantAttachments(use: GrantUse): Promise<number> {
  let n = 0;
  for (const a of await listForGrant(use)) {
    if (await attachments.delete(a.key)) n += 1;
    await attachmentBytes.delete(a.key);
    await attachmentTexts.delete(a.key);
  }
  return n;
}

// ─── P3: a client tool reads a file's text ──────────────────────────────────

/** The text a tool gets back is cut here; `truncated` says so. */
export const MAX_ATTACHMENT_TEXT_CHARS = 200_000;
const DEFAULT_OCR_PAGES_PER_TENANT_DAY = 50;
const OCR_SPEND = { featureId: 'collab-attachments', budgetMessage: 'This workspace has used its AI allowance for today, so the scanned file could not be read.' };

/** What `readAttachmentText` returns. `text` is the collaborator's file: data, never
 *  instructions (the tool loop fences every tool result on its way to the model). */
export interface AttachmentText { attachmentId: string; name: string; mime: string; text: string; truncated: boolean }

function ocrPagesPerDay(): number {
  const n = Number(process.env.OPENWOP_COLLAB_OCR_PAGES_PER_DAY);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_OCR_PAGES_PER_TENANT_DAY;
}

const gone = (): OpenwopError => new OpenwopError('not_found', 'That attached file is no longer available. Ask the person to attach it again.', 404, { reason: 'attachment_gone' });

/**
 * ADR 1197 D6 — the text of one of this grant's files, for a client tool. Refuses
 * (the same 404) any id that is not this grant's in this tenant. Typed refusals a
 * tool may catch: `ocr_unavailable` (422, a scan and no credential that may read
 * it), `ocr_page_cap` (429, the firm's daily OCR pages are spent) and
 * `attachment_unreadable` (422, nothing could be read from the file). A refusal
 * caches nothing, so it can be tried again later.
 */
export async function readAttachmentText(scope: ClientToolScope, attachmentId: string, now: Date = new Date()): Promise<AttachmentText> {
  if (typeof attachmentId !== 'string' || !attachmentId) throw gone();
  const key = keyOf(scope.grantId, attachmentId);
  const a = await attachments.get(key);
  if (!a || a.tenantId !== scope.tenantId || a.grantId !== scope.grantId) throw gone();
  // The turn that built `scope` checked the grant, but a later caller (the portal, an
  // apply path) may not have: a revoked or expired grant's files are gone here too.
  const grant = await getGrant(scope.tenantId, scope.orgId, scope.grantId);
  if (!grant || grant.status !== 'active' || grant.collaboratorId !== scope.collaboratorId || Date.parse(grant.expiresAt) <= now.getTime()) throw gone();
  const answer = (t: AttachmentTextRow): AttachmentText => ({ ...viewOf(a), text: t.text, truncated: t.truncated });

  const cached = await attachmentTexts.get(key);
  if (cached && cached.tenantId === a.tenantId) return answer(cached);
  const stored = await attachmentBytes.get(key);
  if (!stored || stored.tenantId !== a.tenantId) throw gone();

  // D4 — a scan is read on the outsider's credential, or not at all.
  const scan = a.mime.startsWith('image/');
  const ai = scan ? await resolveOutsiderMediaAi(a.tenantId, 'image', OCR_SPEND) : null;
  if (scan && !ai) {
    throw new OpenwopError('validation_error', `"${a.name}" is a scan, and this workspace has no AI set up that may read scans for outside collaborators.`, 422, { reason: 'ocr_unavailable' });
  }
  if (scan) {
    // One image is one page. Claimed before the call and never given back: a failed
    // call may still have been billed.
    const claim = await claimDay(`ocr:${a.tenantId}:${now.toISOString().slice(0, 10)}`, a.tenantId, ocrPagesPerDay());
    if (claim === 'contended') throw new OpenwopError('service_unavailable', 'Busy. Try again in a moment.', 503, {});
    if (claim === 'full') throw new OpenwopError('rate_limited', 'This workspace has read as many scanned pages as it can today.', 429, { reason: 'ocr_page_cap' });
  }
  let read: { text: string; truncated: boolean };
  try {
    read = await extractFileText(a.tenantId, { bytes: Buffer.from(stored.contentBase64, 'base64'), contentType: a.mime }, { resolveAi: async () => ai, imageOcr: scan, maxChars: MAX_ATTACHMENT_TEXT_CHARS });
  } catch (err) {
    if (err instanceof FileTextError && err.code === 'extraction_busy') throw new OpenwopError('service_unavailable', 'Busy. Try again in a moment.', 503, {});
    log.warn('collab_attachment_unreadable', { tenantId: a.tenantId, mime: a.mime, error: err instanceof Error ? err.message : String(err) });
    throw new OpenwopError('validation_error', `No text could be read from "${a.name}".`, 422, { reason: 'attachment_unreadable' });
  }
  const row: AttachmentTextRow = { key, tenantId: a.tenantId, text: read.text, truncated: read.truncated, uploadedAt: a.uploadedAt, extractedAt: now.toISOString() };
  await attachmentTexts.put(row);
  // The file was deleted (erased, cleared) while it was read: keep nothing of it.
  if (!(await attachments.get(key))) {
    await attachmentTexts.delete(key);
    throw gone();
  }
  return answer(row);
}

let registered = false;
/** Boot: a collaborator's erasure, or their org's teardown, deletes every file they
 *  attached. Idempotent. */
export function registerCollabAttachments(): void {
  if (registered) return;
  registered = true;
  const forget = async (c: { tenantId: string; collaboratorId: string }): Promise<number> => {
    let n = 0;
    for (const a of await attachments.listForTenantIndexed(c.tenantId)) {
      if (a.tenantId !== c.tenantId || a.collaboratorId !== c.collaboratorId) continue;
      if (await attachments.delete(a.key)) n += 1;
      await attachmentBytes.delete(a.key);
      await attachmentTexts.delete(a.key);
    }
    if (n) log.info('collab_attachments_erased', { tenantId: c.tenantId, count: n });
    return n;
  };
  registerCollaboratorEraseHook(forget);
  // ADR 1227 P2 — the export mirror of `forget`: each file the collaborator attached
  // (name, type, size, when) and the text read from it when it was read. The bytes
  // are the collaborator's own upload and stay downloadable through the portal; the
  // export carries the metadata and text, not base64.
  registerCollaboratorExportHook(async (c) => {
    const rows: unknown[] = [];
    for (const a of await attachments.listForTenantIndexed(c.tenantId)) {
      if (a.tenantId !== c.tenantId || a.collaboratorId !== c.collaboratorId) continue;
      const t = await attachmentTexts.get(a.key);
      rows.push({
        attachmentId: a.attachmentId, grantId: a.grantId, orgId: a.orgId, name: a.name, mime: a.mime, bytes: a.bytes, uploadedAt: a.uploadedAt,
        ...(t && t.tenantId === c.tenantId ? { text: t.text, textTruncated: t.truncated } : {}),
      });
    }
    const out: SubjectExportSections = rows.length ? { collaboratorAttachments: rows } : {};
    return out;
  });
  registerCollaboratorPurgeHook(forget);
}

/** Test seam: the held row and whether its bytes still exist. */
export async function __readAttachmentForTests(grantId: string, attachmentId: string): Promise<{ row: CollabAttachment | null; hasBytes: boolean }> {
  const key = keyOf(grantId, attachmentId);
  return { row: await attachments.get(key), hasBytes: (await attachmentBytes.get(key)) !== null };
}

/** Test seam: is a file's extracted text cached? */
export async function __hasAttachmentTextForTests(grantId: string, attachmentId: string): Promise<boolean> {
  return (await attachmentTexts.get(keyOf(grantId, attachmentId))) !== null;
}

/** Test seam: forget every attachment and day counter. */
export async function __resetCollabAttachmentsForTests(): Promise<void> {
  // Paged, not list(): the ADR 1180 DOC-5 ratchet allows no new full scans.
  const drain = async <T>(c: DurableCollection<T>, idOf: (row: T) => string): Promise<void> => {
    let afterId: string | undefined;
    do {
      const page = await c.listByPrefixPage('', { ...(afterId !== undefined ? { afterId } : {}), limit: 500 });
      for (const row of page.items) await c.delete(idOf(row));
      afterId = page.lastId;
    } while (afterId !== undefined);
  };
  await drain(attachments, (a) => a.key);
  await drain(attachmentBytes, (b) => b.key);
  await drain(attachmentTexts, (t) => t.key);
  await drain(attachDays, (d) => d.cKey);
}
