/**
 * One uploaded file into the Media library: validate, dedup, check capacity, store,
 * create. Shared by the upload route and by a file kept from a chat message (issue
 * 7221), so the two cannot differ on type, size or quota. The caller has already
 * decided the person may write to the org.
 */
import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { createLogger } from '../../observability/logger.js';
import { isAllowedUploadMime, allowedUploadMimeList, storableContentType } from '../../host/allowedUploadMime.js';
import { assertRunOrgScope, listOrgs } from '../../host/accessControlService.js';
import type { AttachmentToKeep } from '../../host/currentUserTurn.js';
import * as mediaStorage from './mediaStorage.js';
import { createAsset, findAssetByContentHash, getCollection, mergeAssetMetadataOnDedup, withOrgCapacity, type MediaAsset, type MediaOwnerSubject } from './mediaService.js';

const log = createLogger('features.media.routes');

// Decoded-bytes cap for an inline upload. Default 32 MiB (was 8 MiB) so
// NotebookLM-style audio/video transcription sources (ADR 0085) fit — a short
// recording or a compressed podcast clip routinely exceeds 8 MiB. Overridable via
// OPENWOP_MAX_UPLOAD_DECODED_BYTES for operators with larger media; very long
// recordings should still ride the URL-served path / be segmented (ADR 0085 OQ-3).
const MAX_DECODED_BYTES = process.env.OPENWOP_MAX_UPLOAD_DECODED_BYTES
  ? Math.max(1024 * 1024, Number(process.env.OPENWOP_MAX_UPLOAD_DECODED_BYTES) || 0)
  : 32 * 1024 * 1024;
const MAX_DECODED_MIB = Math.round(MAX_DECODED_BYTES / (1024 * 1024));
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** Validate an upload's bytes + type; return the decoded size and the type to
 *  STORE. Rejects non-base64 input, oversize content (on DECODED bytes), any MIME
 *  outside the shared allowlist, and bytes that are not the type they claim
 *  (ADR 0818 §2 — a mislabelled image is relabelled, HTML labelled as one is
 *  refused). The serve route's headers are the other half (ADR 0818 §1). */
export function validateUpload(contentBase64: string, declaredType: string): { decodedBytes: number; contentType: string } {
  if (!BASE64_RE.test(contentBase64) || contentBase64.length % 4 !== 0) {
    throw new OpenwopError('validation_error', 'Field `contentBase64` must be valid base64.', 400, { field: 'contentBase64' });
  }
  const decodedBytes = Buffer.byteLength(contentBase64, 'base64');
  if (decodedBytes > MAX_DECODED_BYTES) {
    // `validation_error` is the closest canonical code; the 413 status carries the size semantics.
    throw new OpenwopError('validation_error', `Asset exceeds the maximum size (${MAX_DECODED_MIB} MiB).`, 413, { maxBytes: MAX_DECODED_BYTES });
  }
  if (!isAllowedUploadMime(declaredType)) {
    throw new OpenwopError('validation_error', `contentType must be one of: ${allowedUploadMimeList()}`, 415, { contentType: declaredType });
  }
  const contentType = storableContentType(declaredType, Buffer.from(contentBase64, 'base64'));
  if (!contentType) {
    log.warn('media_upload_type_mismatch', { declaredType });
    throw new OpenwopError('validation_error', `The file's contents are not a valid ${declaredType}.`, 415, { contentType: declaredType, reason: 'type_mismatch' });
  }
  if (contentType !== declaredType) log.info('media_upload_relabelled', { declaredType, storedType: contentType });
  return { decodedBytes, contentType };
}

export interface UploadInput {
  tenantId: string;
  orgId: string;
  userId: string;
  contentBase64: string;
  /** The type the caller declares; the STORED type is what the bytes are. */
  contentType: string;
  name: string;
  collectionId?: string;
  /** Already validated by `resolveAssetOwnerSubject`. */
  ownerSubject?: MediaOwnerSubject;
  tags?: unknown;
  lineage?: unknown;
  marketing?: unknown;
}

export async function storeUpload(input: UploadInput): Promise<{ asset: MediaAsset; deduplicated: boolean }> {
  const { tenantId, orgId, contentBase64, collectionId, ownerSubject } = input;
  // Validate bytes + MIME, then check the org has capacity — BOTH before
  // storing, so a rejected upload never orphans bytes.
  const { decodedBytes, contentType } = validateUpload(contentBase64, input.contentType);
  // ADR 0352 P2 — SHA-256 dedup BEFORE storing: identical bytes return the
  // existing asset instead of a copy. Hash the decoded bytes so re-encoding
  // differences can't defeat it.
  const bytes = Buffer.from(contentBase64, 'base64');
  const contentHash = createHash('sha256').update(bytes).digest('hex');
  const hit = async (): Promise<MediaAsset | null> => {
    const existing = await findAssetByContentHash(tenantId, orgId, contentHash, collectionId, ownerSubject);
    // MEDIA-CODE-5 / CS-DATA-8 — a dedup hit merges the caller's NEW tags +
    // missing marketing-facet fields into the existing row (existing values
    // and name win) instead of silently discarding them.
    return existing ? mergeAssetMetadataOnDedup(existing, { tags: input.tags, marketing: input.marketing }) : null;
  };
  const existing = await hit();
  if (existing) return { asset: existing, deduplicated: true };
  return withOrgCapacity(tenantId, orgId, decodedBytes, async () => {
    // Looked up again now that this write is alone: two sends of one file at the same
    // moment both missed above.
    const raced = await hit();
    if (raced) return { asset: raced, deduplicated: true };
    const stored = await mediaStorage.put(tenantId, { contentBase64, contentType, owner: { orgId, ...(ownerSubject ? { ownerSubject } : {}) } }); // ADR 1211 D4/D5.1
    const asset = await createAsset({
      tenantId, orgId,
      ...(collectionId ? { collectionId } : {}),
      ...(ownerSubject ? { ownerSubject } : {}),
      name: input.name,
      contentType,
      sizeBytes: stored.sizeBytes, storageRef: stored.storageRef, serveToken: stored.serveToken,
      tags: input.tags,
      uploadedBy: input.userId,
      contentHash,
      bytes, // #5928 ask 4 — width/height from the header
      ...(input.lineage !== undefined ? { lineage: input.lineage } : {}),
      ...(input.marketing !== undefined ? { marketing: input.marketing } : {}),
    });
    return { asset, deduplicated: false };
  });
}

/** Issue 7221 — `userTurn.keepAttachment`: a file from the person's own chat message,
 *  uploaded as them. The bytes came from the turn, so nothing here takes a token or URL. */
export async function keepChatAttachment(input: AttachmentToKeep): Promise<{ assetId: string }> {
  const { tenantId, userId } = input;
  let orgId = input.orgId;
  if (!orgId) {
    const orgs = await listOrgs(tenantId);
    if (orgs.length !== 1) {
      throw new OpenwopError('validation_error', `This workspace has ${orgs.length} organizations, so \`orgId\` is required.`, 400, { field: 'orgId' });
    }
    orgId = orgs[0]!.orgId;
  }
  await assertRunOrgScope(tenantId, userId, orgId, 'workspace:write');
  // An upload stamped for one org stays in it (ADR 1211 D5.3); told as a missing file.
  if (input.sourceOrgId && input.sourceOrgId !== orgId) {
    throw new OpenwopError('not_found', 'That file is not available in this organization.', 404, {});
  }
  // Checked before any byte is stored, so a wrong folder leaves nothing behind.
  if (input.folderId && !(await getCollection(tenantId, orgId, input.folderId))) {
    throw new OpenwopError('not_found', 'Collection not found in this org.', 404, { collectionId: input.folderId });
  }
  const { asset } = await storeUpload({
    tenantId, orgId, userId, contentBase64: input.contentBase64, contentType: input.contentType, name: input.name,
    ...(input.folderId ? { collectionId: input.folderId } : {}),
    ...(input.aiGenerated ? { lineage: { generatedBy: 'ai' } } : {}),
  });
  return { assetId: asset.assetId };
}
