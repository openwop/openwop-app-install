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
}

type FilePart = Extract<ContentPart, { type: 'image' } | { type: 'file' }>;

const approxBytes = (b64: string): number => Math.floor((b64.length * 3) / 4);

export function buildCurrentUserTurn(tenantId: string, content: string | readonly ContentPart[]): CurrentUserTurn {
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
  return {
    text,
    attachments,
    async readAttachmentText(id, opts) {
      const part = files.get(id);
      if (!part) throw new FileTextError('attachment_unavailable', `No attachment ${id} on this turn.`);
      let b64 = part.dataBase64;
      let contentType = part.mimeType;
      if (!b64 && part.url) {
        const token = assetTokenFromUrl(part.url);
        const entry = token ? await resolveMediaAsset(token) : null;
        // Tenant-checked (CTI-1): another tenant's or an expired token is absent.
        if (!entry || entry.tenantId !== tenantId) throw new FileTextError('attachment_unavailable', 'The attachment is unavailable or has expired.');
        b64 = entry.contentBase64;
        contentType = part.mimeType || entry.contentType;
      }
      if (!b64) throw new FileTextError('attachment_unavailable', 'The attachment has no content.');
      return extractFileText(tenantId, { bytes: Buffer.from(b64, 'base64'), contentType }, opts);
    },
  };
}
