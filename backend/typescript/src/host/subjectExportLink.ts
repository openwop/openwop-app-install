/**
 * ADR 1170 P3 — a subject access export kept in object storage behind a signed,
 * expiring link, instead of streamed as one JSON response.
 *
 * OFF BY DEFAULT. `OPENWOP_SUBJECT_EXPORT_DELIVERY`:
 *   - `stream` (the default): the P1 behaviour, unchanged. The door answers the
 *     JSON document itself.
 *   - `auto`: a link when a DURABLE blob backend is selected
 *     (`OPENWOP_SUBJECT_EXPORT_DELIVERY=auto` plus `OPENWOP_SURFACE_BLOB=gcs|s3`),
 *     otherwise `stream`. The process-local `memory` blob never counts: a link
 *     minted on one instance could not be served by another.
 *   - `link`: always a link, even on `memory`. For tests and single-node
 *     evaluation.
 * (The same three-way switch as `OPENWOP_MEDIA_BYTES`.)
 *
 * THE DOCUMENT IS UNCHANGED (ADR 1170 "the document format stays the same when
 * P3 moves it behind a link"): the zip holds one file, the exact JSON the stream
 * door would have sent, under the same file name.
 *
 * WHERE IT LIVES. The install's existing blob adapter (`subjectExportBlob()`,
 * root `SUBJECT_EXPORT_BLOB_ROOT`): no new client, no new credentials. The key is
 * `subject-export/<tenant>/<subject hash>/<expiresAtMs>.<random>.zip`:
 *   - `<tenant>` is the requester's PERSONAL tenant, and `<subject hash>` the
 *     tenant-salted hash of the authenticated subject (`dsarSubjectHash`), so the
 *     download door derives the whole prefix from the session and can only ever
 *     reach the caller's own objects. A link id is not a bearer credential.
 *   - The expiry is IN the key, so it cannot be extended by a caller, and the
 *     sweep can delete an expired object without any second store (no row keeps
 *     a subject key that could outlive the object).
 *
 * HOW LONG IT IS KEPT. `OPENWOP_SUBJECT_EXPORT_LINK_TTL_S` (default 3600, clamped
 * to 60–86,400 s). After that:
 *   - the door refuses the link (410), whether or not the object is still there;
 *   - the requester's own expired objects are deleted the next time they export;
 *   - the hourly DSAR watch (ADR 1178) deletes every expired object
 *     (`sweepExpiredSubjectExports`), so nothing waits on the person coming back,
 *     except in a tenant under legal hold, whose copies it keeps.
 * A subject erasure in the tenant deletes every stored export of that person
 * there at once (`eraseSubjectExportLinks`), and deleting the account deletes
 * every stored export under the personal tenant (`purgeTenantSubjectExports`).
 *
 * THE SIGNED URL. The door hands out a presigned URL only to the signed-in owner,
 * valid at most `SUBJECT_EXPORT_DOWNLOAD_URL_TTL_S` (60 s) and never past the
 * link's own expiry. That URL is the one bearer step, and it is short on purpose.
 */
import { randomBytes } from 'node:crypto';
import JSZip from 'jszip';
import { createLogger } from '../observability/logger.js';
import { durableBlobSelected, subjectExportBlob, type HostBlobSurface } from './inMemorySurfaces.js';
import { dsarSubjectHash } from './dsarSubjectHash.js';
import { registerSubjectEraser } from './subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from './subjectExport.js';
import { subjectKeyForms } from './subjectErasureRedaction.js';
import { getRetentionHold } from './retentionHold.js';

const log = createLogger('host.subjectExportLink');

export const SUBJECT_EXPORT_LINK_TTL_DEFAULT_S = 3600;
export const SUBJECT_EXPORT_LINK_TTL_MIN_S = 60;
export const SUBJECT_EXPORT_LINK_TTL_MAX_S = 86_400;
/** The presigned URL's own lifetime: long enough to start a download. */
export const SUBJECT_EXPORT_DOWNLOAD_URL_TTL_S = 60;

const ROOT_PREFIX = 'subject-export/';
const LINK_ID = /^(\d{13})\.([A-Za-z0-9_-]{24})$/;

export type SubjectExportDelivery = 'stream' | 'link';

/** Which delivery the self-serve door uses now (read per request). */
export function subjectExportDelivery(env: NodeJS.ProcessEnv = process.env): SubjectExportDelivery {
  const mode = (env.OPENWOP_SUBJECT_EXPORT_DELIVERY ?? 'stream').trim().toLowerCase();
  if (mode === 'link') return 'link';
  if (mode === 'auto') return durableBlobSelected() ? 'link' : 'stream';
  return 'stream';
}

/** The link lifetime in seconds, clamped. */
export function subjectExportLinkTtlS(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.OPENWOP_SUBJECT_EXPORT_LINK_TTL_S);
  if (!Number.isInteger(n) || n <= 0) return SUBJECT_EXPORT_LINK_TTL_DEFAULT_S;
  return Math.min(Math.max(n, SUBJECT_EXPORT_LINK_TTL_MIN_S), SUBJECT_EXPORT_LINK_TTL_MAX_S);
}

/** `subject-export/<tenant>/<hash>/` — one subject's objects in one tenant. */
function subjectPrefix(tenantId: string, subjectKey: string): string {
  return `${ROOT_PREFIX}${encodeURIComponent(tenantId)}/${dsarSubjectHash(tenantId, subjectKey)}/`;
}

/** ADR 1170 P3b — an admin's stored copy of ONE subject's export:
 *  `subject-export/<tenant>/<admin hash>/about/<subject hash>/`. Under the
 *  REQUESTING admin's prefix, so only that admin's session resolves it, and
 *  tagged with the exported subject's hash, so that subject's erasure in this
 *  tenant finds and deletes it. */
const ABOUT = 'about/';
function adminCopyPrefix(tenantId: string, adminSubject: string, subjectKey: string): string {
  return `${subjectPrefix(tenantId, adminSubject)}${ABOUT}${dsarSubjectHash(tenantId, subjectKey)}/`;
}
/** A key under a person's own prefix that is an admin copy about someone else. */
const isAdminCopy = (key: string): boolean => key.includes(`/${ABOUT}`);

/** The expiry a key (or a link id) carries, or null when it is not one of ours. */
function expiryOf(keyOrId: string): number | null {
  const id = keyOrId.slice(keyOrId.lastIndexOf('/') + 1).replace(/\.zip$/, '');
  const m = LINK_ID.exec(id);
  return m ? Number(m[1]) : null;
}

/** Test-only: replace the blob adapter (a fault-injecting fake), or `null` to
 *  restore the install's own. */
let blobOverride: HostBlobSurface | null = null;
export function __setSubjectExportBlobForTest(blob: HostBlobSurface | null): void { blobOverride = blob; }
const exportBlob = (): HostBlobSurface => blobOverride ?? subjectExportBlob();

async function listKeys(prefix: string): Promise<string[]> {
  const blob = exportBlob();
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const page = (await blob.list({ prefix, ...(cursor ? { cursor } : {}) })) as { entries?: Array<{ key: string }>; nextCursor?: string };
    for (const e of page.entries ?? []) keys.push(e.key);
    cursor = page.nextCursor;
  } while (cursor);
  return keys;
}

async function deleteKeys(keys: readonly string[]): Promise<{ deleted: number; failed: number }> {
  const blob = exportBlob();
  let deleted = 0;
  let failed = 0;
  for (const key of keys) {
    try { await blob.delete({ key }); deleted += 1; } catch (err) {
      failed += 1;
      log.warn('subject_export_delete_failed', { error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { deleted, failed };
}

/**
 * Zip `document` (one file, `filename`) and store it for the subject. Returns the
 * link id the download door accepts and when it expires. Deletes the subject's
 * own expired exports first. Throws when the store fails; the caller then streams
 * the document instead, so the person still gets it.
 */
export async function storeSubjectExport(input: {
  tenantId: string; subjectKey: string; document: unknown; filename: string; now?: number;
}): Promise<{ linkId: string; expiresAt: string }> {
  return storeAt(subjectPrefix(input.tenantId, input.subjectKey), input.document, input.filename, input.now ?? Date.now());
}

/** ADR 1170 P3b — the admin door's copy: stored under the requesting admin's
 *  prefix in this tenant, tagged with the exported subject (`adminCopyPrefix`). */
export async function storeAdminSubjectExport(input: {
  tenantId: string; adminSubject: string; subjectKey: string; document: unknown; filename: string; now?: number;
}): Promise<{ linkId: string; expiresAt: string }> {
  return storeAt(adminCopyPrefix(input.tenantId, input.adminSubject, input.subjectKey), input.document, input.filename, input.now ?? Date.now());
}

async function storeAt(prefix: string, document: unknown, filename: string, now: number): Promise<{ linkId: string; expiresAt: string }> {
  const stale = (await listKeys(prefix)).filter((k) => { const e = expiryOf(k); return e === null || e <= now; });
  if (stale.length) await deleteKeys(stale);
  const zip = new JSZip();
  zip.file(filename, JSON.stringify(document));
  const bytes = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const expiresAtMs = now + subjectExportLinkTtlS() * 1000;
  const linkId = `${expiresAtMs}.${randomBytes(18).toString('base64url')}`;
  await exportBlob().put({ key: `${prefix}${linkId}.zip`, contentBase64: bytes.toString('base64'), contentType: 'application/zip' });
  return { linkId, expiresAt: new Date(expiresAtMs).toISOString() };
}

export type SubjectExportLinkResult =
  | { status: 'ok'; url: string; expiresAt: string }
  | { status: 'expired' }
  | { status: 'not_found' };

/**
 * The download door's lookup. The prefix comes from the AUTHENTICATED caller's
 * personal tenant and subject, never from the request, so another person's link
 * id resolves to `not_found`. An expired id is `expired` without touching the
 * store.
 */
export async function resolveSubjectExportLink(input: {
  tenantId: string; subjectKey: string; linkId: string; now?: number;
}): Promise<SubjectExportLinkResult> {
  return resolveAt(subjectPrefix(input.tenantId, input.subjectKey), input.linkId, input.now ?? Date.now());
}

/** ADR 1170 P3b — the admin door's lookup: the prefix is the AUTHENTICATED
 *  admin's in this tenant plus the subject in the path, so another admin, or the
 *  same admin in another tenant, gets `not_found`. */
export async function resolveAdminSubjectExportLink(input: {
  tenantId: string; adminSubject: string; subjectKey: string; linkId: string; now?: number;
}): Promise<SubjectExportLinkResult> {
  return resolveAt(adminCopyPrefix(input.tenantId, input.adminSubject, input.subjectKey), input.linkId, input.now ?? Date.now());
}

async function resolveAt(prefix: string, linkId: string, now: number): Promise<SubjectExportLinkResult> {
  const expiresAtMs = LINK_ID.test(linkId) ? expiryOf(linkId) : null;
  if (expiresAtMs === null) return { status: 'not_found' };
  if (expiresAtMs <= now) return { status: 'expired' };
  const ttl = Math.max(1, Math.min(SUBJECT_EXPORT_DOWNLOAD_URL_TTL_S, Math.floor((expiresAtMs - now) / 1000)));
  const key = `${prefix}${linkId}.zip`;
  const signed = (await exportBlob().presign({ key, expiresInSeconds: ttl })) as { found?: boolean; url?: string; expiresAtMs?: number };
  if (signed.found === false || !signed.url) return { status: 'not_found' };
  return { status: 'ok', url: signed.url, expiresAt: new Date(Math.min(signed.expiresAtMs ?? now + ttl * 1000, expiresAtMs)).toISOString() };
}

/** Delete every expired stored export, in every tenant. Run by the hourly DSAR
 *  watch (ADR 1178). An object whose key is not ours is left alone. */
export async function sweepExpiredSubjectExports(now: number = Date.now()): Promise<{ deleted: number; failed: number }> {
  const candidates = (await listKeys(ROOT_PREFIX)).filter((k) => { const e = expiryOf(k); return e !== null && e <= now; });
  // ADR 0657 D8 — a tenant under legal hold keeps its copies past expiry (the
  // door still refuses an expired link). A hold read that fails throws, so the
  // tick skips the sweep rather than deleting under a hold it could not check.
  const held = new Map<string, boolean>();
  const expired: string[] = [];
  for (const k of candidates) {
    const tenantId = decodeURIComponent(k.slice(ROOT_PREFIX.length).split('/')[0] ?? '');
    if (!held.has(tenantId)) held.set(tenantId, (await getRetentionHold(tenantId)) !== null);
    if (!held.get(tenantId)) expired.push(k);
  }
  const out = expired.length ? await deleteKeys(expired) : { deleted: 0, failed: 0 };
  if (out.deleted || out.failed) log.info('subject_export_sweep', out);
  return out;
}

/** Account deletion (`DELETE …/account`): delete every stored export under the
 *  deleted person's PERSONAL tenant, whatever subject spelling minted it. That
 *  tenant is theirs alone, so the whole `subject-export/<tenant>/` prefix goes.
 *  Returns what failed so the caller can log it; never throws. */
export async function purgeTenantSubjectExports(tenantId: string): Promise<{ deleted: number; failed: number }> {
  if (!tenantId) return { deleted: 0, failed: 0 };
  try {
    return await deleteKeys(await listKeys(`${ROOT_PREFIX}${encodeURIComponent(tenantId)}/`));
  } catch (err) {
    log.warn('subject_export_tenant_purge_failed', { error: err instanceof Error ? err.message : String(err) });
    return { deleted: 0, failed: 1 };
  }
}

/**
 * Account deletion, shared workspaces (ADR 1170 P3b, review of #7145): delete
 * everything stored under THIS person's prefix in a workspace they belong to,
 * under every spelling of their key. That is the admin copies they made there
 * (`…/<their hash>/about/…`, which hold OTHER people's data) and any of their
 * own. The workspace's other members' copies are untouched.
 *
 * Legal hold: a workspace under hold is skipped, the same rule as the hourly
 * sweep (ADR 0657 D8). Its copies stay until the hold is lifted and the sweep
 * deletes them at expiry; `held` counts the copies kept. A listing or delete that
 * throws returns `failed: 1` ("at least one, unknown how many"). Never throws.
 */
export async function purgeTenantSubjectExportsOf(tenantId: string, subjectKey: string): Promise<{ deleted: number; failed: number; held: number }> {
  if (!tenantId || !subjectKey) return { deleted: 0, failed: 0, held: 0 };
  try {
    const keys = new Set<string>();
    for (const form of subjectKeyForms(subjectKey).forms) for (const k of await listKeys(subjectPrefix(tenantId, form))) keys.add(k);
    // Under hold: nothing is deleted, and `held` counts the copies kept, so the
    // caller can report the retention instead of leaving it in a server log.
    if ((await getRetentionHold(tenantId)) !== null) return { deleted: 0, failed: 0, held: keys.size };
    return { ...(keys.size ? await deleteKeys([...keys]) : { deleted: 0, failed: 0 }), held: 0 };
  } catch (err) {
    log.warn('subject_export_member_purge_failed', { error: err instanceof Error ? err.message : String(err) });
    return { deleted: 0, failed: 1, held: 0 };
  }
}

/** Subject eraser: delete every stored export of this person in this tenant,
 *  under every spelling of their key. Tenant-scoped, like every eraser. */
export async function eraseSubjectExportLinks(tenantId: string, subjectKey: string): Promise<{ rowsTouched: number }> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  let deleted = 0;
  const forms = subjectKeyForms(subjectKey).forms;
  // Admin copies ABOUT this person (ADR 1170 P3b), under any admin's prefix in
  // this tenant: `…/<admin hash>/about/<this person's hash>/`.
  const aboutHashes = new Set([...forms].map((f) => `/${ABOUT}${dsarSubjectHash(tenantId, f)}/`));
  const aboutKeys = (await listKeys(`${ROOT_PREFIX}${encodeURIComponent(tenantId)}/`)).filter((k) => [...aboutHashes].some((h) => k.includes(h)));
  if (aboutKeys.length) {
    const r = await deleteKeys(aboutKeys);
    if (r.failed) throw new Error(`subject export erasure: ${r.failed} stored admin export(s) could not be deleted`);
    deleted += r.deleted;
  }
  const done = new Set(aboutKeys);
  for (const form of forms) {
    const keys = (await listKeys(subjectPrefix(tenantId, form))).filter((k) => !done.has(k));
    if (!keys.length) continue;
    const r = await deleteKeys(keys);
    if (r.failed) throw new Error(`subject export erasure: ${r.failed} stored export(s) could not be deleted`);
    deleted += r.deleted;
  }
  return { rowsTouched: deleted };
}

/** The access-export mirror: that a stored export exists and when it expires.
 *  Never its contents (that is this same export) and never a link. */
export async function exportSubjectExportLinks(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const rows: Array<{ expiresAt: string; madeBy: 'you' | 'workspace-admin' }> = [];
  const forms = subjectKeyForms(subjectKey).forms;
  for (const form of forms) {
    for (const k of await listKeys(subjectPrefix(tenantId, form))) {
      const e = expiryOf(k);
      // An admin's copy about SOMEONE ELSE is under the admin's prefix; it is not theirs.
      if (e !== null && !isAdminCopy(k)) rows.push({ expiresAt: new Date(e).toISOString(), madeBy: 'you' });
    }
  }
  const aboutHashes = [...forms].map((f) => `/${ABOUT}${dsarSubjectHash(tenantId, f)}/`);
  for (const k of await listKeys(`${ROOT_PREFIX}${encodeURIComponent(tenantId)}/`)) {
    const e = expiryOf(k);
    if (e !== null && aboutHashes.some((h) => k.includes(h))) rows.push({ expiresAt: new Date(e).toISOString(), madeBy: 'workspace-admin' });
  }
  return rows.length ? { storedDataExports: rows } : {};
}

/** Register the stored-export eraser and its exporter (idempotent; the
 *  host-erasers boot step calls it). */
export function registerSubjectExportLinkErasure(): void {
  registerSubjectEraser(eraseSubjectExportLinks);
  registerSubjectExporter(exportSubjectExportLinks, { mirrors: ['eraseSubjectExportLinks'] });
}
