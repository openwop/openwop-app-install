/**
 * What may be attached to a host-sent email: one small calendar file, nothing else.
 * One check, shared by the transactional seam (`transactionalEmail.ts`) and the email
 * adapter (`emailAdapter.ts`), so a file refused at one door is refused at the other.
 *
 * The limits are closed on purpose. An attachment travels under the workspace's own
 * sender address, so a free list would let any caller mail any file as the workspace.
 *
 * Core: imports nothing.
 */

export interface EmailAttachment {
  /** A plain file name: letters, digits, dot, dash and underscore. It lands in a header. */
  filename: string;
  /** The file as text. Each transport encodes it (UTF-8). */
  content: string;
  contentType: 'text/calendar';
}

export const EMAIL_ATTACHMENT_MAX_BYTES = 64 * 1024;
const FILENAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/** The MIME type with the calendar's own METHOD, which mail clients read to know that an
 *  invite is a cancellation. For SMTP only: SendGrid refuses a `;` in an attachment type,
 *  and Postmark documents bare types. There the METHOD is only inside the file. */
export function calendarMimeType(a: EmailAttachment): string {
  const method = /^METHOD:([A-Z]+)\r?$/m.exec(a.content)?.[1];
  return method ? `${a.contentType}; method=${method}` : a.contentType;
}

/** Why `attachments` cannot be sent, or null when it is absent or acceptable. Takes
 *  `unknown`: a pack node reaches the adapter with values no compiler has checked. */
export function emailAttachmentProblem(attachments: unknown): string | null {
  if (attachments === undefined) return null;
  if (!Array.isArray(attachments)) return 'not_a_list';
  if (attachments.length > 1) return 'too_many';
  for (const raw of attachments as unknown[]) {
    if (!raw || typeof raw !== 'object') return 'malformed';
    const a = raw as Record<string, unknown>;
    if (a.contentType !== 'text/calendar') return 'type_not_allowed';
    if (typeof a.filename !== 'string' || !FILENAME.test(a.filename)) return 'filename_invalid';
    if (typeof a.content !== 'string' || a.content === '') return 'malformed';
    if (Buffer.byteLength(a.content, 'utf8') > EMAIL_ATTACHMENT_MAX_BYTES) return 'too_large';
  }
  return null;
}
