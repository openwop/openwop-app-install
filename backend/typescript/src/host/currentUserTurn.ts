/**
 * ADR 1195 D1 — the acting person's current chat turn, as a chat tool may read
 * it: its text, its attachments, and the text of one attachment through the
 * host's extraction seam (D3).
 *
 * Files come ONLY from the stored turn's own parts: inline bytes, or a media URL
 * resolved tenant-checked (the `resolveAttachmentBytes` rule). A tool never
 * names a token or URL, so a model cannot point it at another person's or
 * conversation's upload. Built by the chat tool loop and handed only to tools
 * whose results are untrusted (D2).
 */
import type { ContentPart } from '../providers/dispatch.js';
import { assetTokenFromUrl } from './assetServePath.js';
import { resolveMediaAsset } from './inMemorySurfaces.js';
import { extractFileText, FileTextError, type FileTextResult } from './fileTextExtraction.js';

export interface TurnAttachmentRef { id: string; mimeType: string; name?: string; bytes?: number }

export interface CurrentUserTurn {
  /** The turn's text, as stored (secrets redacted). */
  readonly text: string;
  /** One entry per image or file part; `id` is `att-<part index>`. */
  readonly attachments: readonly TurnAttachmentRef[];
  /** The text of one of this turn's attachments. Throws `FileTextError` (an
   *  unknown id or unreadable bytes are `attachment_unavailable`). */
  readAttachmentText(id: string, opts?: { maxChars?: number }): Promise<FileTextResult>;
  /** Issue 7221 — copy one of this turn's attachments into an org's Media library, as a
   *  normal upload by the acting person: their write access to the org, and Media's type
   *  and size limits and quota, all apply. Present only on the scope of a tool whose
   *  `effect` is `write`. `orgId` may be left out when the workspace has one org;
   *  `folderId` is a Media collection. Keeping the same file in the same place again
   *  returns the asset it made the first time. */
  keepAttachment?(id: string, opts?: KeepAttachmentOptions): Promise<{ assetId: string }>;
}

export interface KeepAttachmentOptions { name?: string; folderId?: string; orgId?: string }

/** What Media is handed to keep: bytes the host resolved from the turn, never a token. */
export interface AttachmentToKeep {
  tenantId: string;
  /** The acting person; the upload is theirs and is checked against their access. */
  userId: string;
  contentBase64: string;
  contentType: string;
  name: string;
  orgId?: string;
  folderId?: string;
  /** The org a linked upload's bytes are stamped for, when it is not the workspace's
   *  own: they may be kept only there. */
  sourceOrgId?: string;
  /** The host recorded that AI made these bytes; the library copy keeps saying so. */
  aiGenerated?: true;
}
type AttachmentKeeper = (input: AttachmentToKeep) => Promise<{ assetId: string }>;
let attachmentKeeper: AttachmentKeeper | undefined;
/** Media registers itself at boot; the host never imports the feature. */
export function registerAttachmentKeeper(fn: AttachmentKeeper): void { attachmentKeeper = fn; }

type FilePart = Extract<ContentPart, { type: 'image' } | { type: 'file' }>;

const approxBytes = (b64: string): number => Math.floor((b64.length * 3) / 4);

export function buildCurrentUserTurn(tenantId: string, content: string | readonly ContentPart[], userId?: string): CurrentUserTurn {
  const parts: readonly ContentPart[] = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const text = parts.filter((p): p is Extract<ContentPart, { type: 'text' }> => p.type === 'text').map((p) => p.text).join('\n');
  const files = new Map<string, FilePart>();
  const attachments: TurnAttachmentRef[] = [];
  parts.forEach((p, i) => {
    if (p.type !== 'image' && p.type !== 'file') return;
    const id = `att-${i}`;
    files.set(id, p);
    attachments.push({
      id, mimeType: p.mimeType,
      ...(p.type === 'file' && p.name ? { name: p.name } : {}),
      ...(p.dataBase64 ? { bytes: approxBytes(p.dataBase64) } : {}),
    });
  });
  const bytesOf = async (id: string): Promise<{ part: FilePart; b64: string; contentType: string; orgId?: string; projectOwned: boolean; ai?: true }> => {
    const part = files.get(id);
    if (!part) throw new FileTextError('attachment_unavailable', `No attachment ${id} on this turn.`);
    if (part.dataBase64) return { part, b64: part.dataBase64, contentType: part.mimeType, projectOwned: false };
    if (!part.url) throw new FileTextError('attachment_unavailable', 'The attachment has no content.');
    const token = assetTokenFromUrl(part.url);
    const entry = token ? await resolveMediaAsset(token) : null;
    // Tenant-checked (CTI-1): another tenant's or an expired token is absent.
    if (!entry || entry.tenantId !== tenantId) throw new FileTextError('attachment_unavailable', 'The attachment is unavailable or has expired.');
    if (!entry.contentBase64) throw new FileTextError('attachment_unavailable', 'The attachment has no content.');
    return {
      part, b64: entry.contentBase64, contentType: part.mimeType || entry.contentType,
      ...(entry.orgId ? { orgId: entry.orgId } : {}), projectOwned: entry.ownerSubject !== undefined,
      ...(entry.aiOrigin ? { ai: true as const } : {}),
    };
  };
  return {
    text,
    attachments,
    async readAttachmentText(id, opts) {
      const { b64, contentType } = await bytesOf(id);
      return extractFileText(tenantId, { bytes: Buffer.from(b64, 'base64'), contentType }, opts);
    },
    ...(userId ? {
      async keepAttachment(id: string, opts: KeepAttachmentOptions = {}) {
        const { part, b64, contentType, orgId: sourceOrgId, projectOwned, ai } = await bytesOf(id);
        // ADR 1211 D5.3 — a copy never widens who reads a project's own file.
        if (projectOwned) throw new FileTextError('attachment_unavailable', 'This file belongs to a project, so it cannot be copied from the chat.');
        if (!attachmentKeeper) throw new FileTextError('host_capability_missing', 'This workspace has no media library to keep files in.');
        return attachmentKeeper({
          tenantId, userId, contentBase64: b64, contentType,
          name: opts.name?.trim() || (part.type === 'file' && part.name) || 'Chat attachment',
          ...(opts.orgId ? { orgId: opts.orgId } : {}),
          ...(opts.folderId ? { folderId: opts.folderId } : {}),
          ...(sourceOrgId && sourceOrgId !== tenantId ? { sourceOrgId } : {}),
          ...(ai ? { aiGenerated: true as const } : {}),
        });
      },
    } : {}),
  };
}
