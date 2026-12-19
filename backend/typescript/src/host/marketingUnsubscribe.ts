/**
 * ADR 0848 D7, extended 2026-12-15: every MARKETING email carries a working
 * opt-out, and the host puts it there, so no chain author can forget it.
 *
 * Broadcasts (`features/email/emailService.ts`) instrument their own body and pass
 * `listUnsubscribe`. Everything else that reaches `makeEmailAdapter` as marketing
 * (journeys, every other chain's `email-send`, the campaign test send) passes
 * neither, and used to go out with no way to leave the list. This module adds the
 * broadcast footer and the RFC 8058 header URL to those messages.
 *
 * The email feature owns the token, the public route and the suppression store. It
 * registers the minter at boot (host <- features, the `recipientEgressGuard` shape).
 * No minter, no https public base, or a failed mint is a REFUSAL, never a send
 * without a link.
 *
 * One message, one person: a token belongs to one address, and a body is shared by
 * every to/cc/bcc recipient. So a marketing message to several people is sent as one
 * message each (`marketingGroupSend.ts`).
 */
import { createHash } from 'node:crypto';
import { createLogger } from '../observability/logger.js';
import { isBareAddress } from './emailHeaderFields.js';
import type { EmailSendArgs } from './emailAdapter.js';

const log = createLogger('host.marketingUnsubscribe');

export interface UnsubscribeLinks { unsubscribeUrl: string; preferencesUrl?: string }

export interface UnsubscribeMinter {
  /** Does this deployment have an https public address for the links? Asked before anything is
   *  metered, reserved or stored. */
  hasPublicBase(): boolean;
  /** The links for one address. Writes a row that holds the address, so it is called last. */
  /** ADR 1249 — the postal address for a message sent as `from`, or null when none is set. */
  postalAddress(input: { tenantId: string; from: string; orgId?: string }): Promise<string | null>;
  mint(input: { tenantId: string; address: string; sourceRef: string }): Promise<UnsubscribeLinks>;
}

let minter: UnsubscribeMinter | null = null;

/** Called once from the email feature's boot path. Last registration wins. */
export function registerMarketingUnsubscribeMinter(m: UnsubscribeMinter | null): void { minter = m; }

export type UnsubscribeRefusal = 'email_unsubscribe_base_missing' | 'email_unsubscribe_unavailable' | 'email_postal_address_missing';

/** Why no marketing message could carry a link right now, or null. Reads no store. */
export function unsubscribeRefusal(): UnsubscribeRefusal | null {
  if (!minter) return 'email_unsubscribe_unavailable';
  return minter.hasPublicBase() ? null : 'email_unsubscribe_base_missing';
}

/** ADR 1249 — the footer's address line. One labelled line, so a "#200" in it can never read as
 *  a Markdown heading. */
export const postalAddressLine = (address: string): string => `Mailing address: ${address}`;

/** The postal address this marketing message must carry, or why it cannot be sent. An unreadable
 *  settings store is retryable; a missing address is not. */
export async function marketingPostalAddress(input: { tenantId: string; from: string; orgId?: string }): Promise<{ address: string } | { refusal: UnsubscribeRefusal }> {
  if (!minter) return { refusal: 'email_unsubscribe_unavailable' };
  try {
    const address = await minter.postalAddress(input);
    return address ? { address } : { refusal: 'email_postal_address_missing' };
  } catch (e) {
    log.warn('marketing_postal_address_unreadable', { tenantId: input.tenantId, error: e instanceof Error ? e.message : String(e) });
    return { refusal: 'email_unsubscribe_unavailable' };
  }
}

/** A link that could not be made, thrown from inside the send (the mint is its last step). */
export class UnsubscribeLinkError extends Error {
  constructor(readonly code: UnsubscribeRefusal) { super(code); this.name = 'UnsubscribeLinkError'; }
}

/** Longer than any real "Name" <address>. Checked before any pattern runs. */
const MAX_ENTRY = 400;
const QUOTED_NAME = /^"(?:[^"\\]|\\.)*"$/;
/** An unquoted name, with any `(note)` in it closed. */
const PLAIN_NAME = /^[^"<>,;:@()\\]*(?:\([^"<>,;:@()\\]*\)[^"<>,;:@()\\]*)*$/;

/** The address in one entry of an address list: a bare address, or a display name and
 *  `<address>`. Null for anything else. An unquoted name that holds an `@` is refused, since it
 *  may be a second person, unless it is this same address again (mail clients write that).
 *  `to` can come from a webhook payload, so this must stay linear in the input: native
 *  `trim`/`lastIndexOf` and a length cap, no pattern whose adjacent parts match the same text. */
function entryAddress(part: string): string | null {
  const entry = part.trim();
  if (entry.length > MAX_ENTRY) return null;
  if (!entry.endsWith('>')) return isBareAddress(entry) ? entry : null;
  const open = entry.lastIndexOf('<');
  if (open === -1) return null;
  const address = entry.slice(open + 1, -1).trim();
  if (!isBareAddress(address)) return null;
  const name = entry.slice(0, open).trim();
  const named = QUOTED_NAME.test(name) || PLAIN_NAME.test(name) || name.toLowerCase() === address.toLowerCase();
  return named ? address : null;
}

/** Split on commas and semicolons outside a quoted name. Null when a quote never closes. */
function splitAddressList(raw: string): string[] | null {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (quoted && ch === '\\') { cur += ch + (raw[i + 1] ?? ''); i += 1; continue; }
    if (ch === '"') quoted = !quoted;
    if (!quoted && (ch === ',' || ch === ';')) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (quoted) return null;
  out.push(cur);
  return out;
}

/** Every person a message reaches, once each, as a bare address. A `"a@x, b@y"` string is two
 *  people and `Name <a@x>` is `a@x`, so suppression and the link see the address the provider
 *  will. NULL when any entry is not exactly one plain address: a transport might read it as
 *  somebody we never checked, so the message is refused, not guessed at. */
export function marketingRecipients(args: Pick<EmailSendArgs, 'to' | 'cc' | 'bcc'>): string[] | null {
  const seen = new Map<string, string>();
  for (const field of [args.to, args.cc, args.bcc]) {
    for (const raw of Array.isArray(field) ? field : field ? [field] : []) {
      const parts = splitAddressList(raw);
      if (!parts) return null;
      for (const part of parts) {
        if (part.trim() === '') continue; // a trailing comma
        const address = entryAddress(part);
        if (!address) return null;
        if (!seen.has(address.toLowerCase())) seen.set(address.toLowerCase(), address);
      }
    }
  }
  return seen.size > 0 ? [...seen.values()] : null;
}

/** The per-person ledger key of a split message: stable across a retry, a replay and a fork,
 *  so a retry after a partial failure sends only to the people who have not had it. */
export function recipientSendKey(baseKey: string, address: string): string {
  return `${baseKey}:r:${createHash('sha256').update(address.toLowerCase()).digest('hex').slice(0, 24)}`;
}

/** The base is bounded: unbounded, a body of repeated `http://` is scanned to its end from each. */
const TOKEN_URL = (kind: 'u' | 'p'): RegExp => new RegExp(`https?://[^\\s<>()"']{0,300}?/public-email/${kind}/[\\w%:~-]+`, 'g');
const escapeHtml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** One body part with exactly one opt-out for THIS recipient. A host opt-out link already in
 *  the part (copied from another mailing, so possibly someone else's token) is re-pointed at
 *  this recipient, and the footer then carries the postal address alone. */
function withFooter(part: string, links: UnsubscribeLinks, footer: (withLinks: boolean) => string, insert: (body: string, footer: string) => string): string {
  const own = part
    .replace(TOKEN_URL('p'), () => links.preferencesUrl ?? links.unsubscribeUrl)
    .replace(TOKEN_URL('u'), () => links.unsubscribeUrl);
  return insert(own, footer(!own.includes(links.unsubscribeUrl)));
}

function textPart(text: string, links: UnsubscribeLinks, address: string): string {
  const footer = (withLinks: boolean): string => `\n\n--\n${postalAddressLine(address)}${withLinks ? `\nUnsubscribe: ${links.unsubscribeUrl}${links.preferencesUrl ? `\nPreferences: ${links.preferencesUrl}` : ''}` : ''}`;
  return withFooter(text, links, footer, (b, f) => b + f);
}

function htmlPart(html: string, links: UnsubscribeLinks, address: string): string {
  const a = (url: string): string => `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
  const footer = (withLinks: boolean): string => `<p>--<br>${escapeHtml(postalAddressLine(address))}${withLinks ? `<br>Unsubscribe: ${a(links.unsubscribeUrl)}${links.preferencesUrl ? `<br>Preferences: ${a(links.preferencesUrl)}` : ''}` : ''}</p>`;
  return withFooter(html, links, footer, (b, f) => {
    const at = b.toLowerCase().lastIndexOf('</body>');
    return at === -1 ? b + f : b.slice(0, at) + f + b.slice(at);
  });
}

/** `args`, addressed to `address` alone, with that person's opt-out and the sender's postal
 *  address in every body part, and the opt-out in
 *  `listUnsubscribe` (the adapter turns it into the `List-Unsubscribe` header pair). Throws
 *  `UnsubscribeLinkError`; the caller has already asked `unsubscribeRefusal`. */
export async function withUnsubscribe(ctx: { tenantId: string; runId: string }, args: EmailSendArgs, address: string, postalAddress: string): Promise<EmailSendArgs> {
  const refusal = unsubscribeRefusal();
  if (refusal || !minter) throw new UnsubscribeLinkError(refusal ?? 'email_unsubscribe_unavailable');
  let links: UnsubscribeLinks;
  try { links = await minter.mint({ tenantId: ctx.tenantId, address, sourceRef: `run:${ctx.runId}` }); }
  catch (e) {
    log.warn('marketing_unsubscribe_unavailable', { tenantId: ctx.tenantId, error: e instanceof Error ? e.message : String(e) });
    throw new UnsubscribeLinkError('email_unsubscribe_unavailable');
  }
  const { cc: _cc, bcc: _bcc, ...rest } = args;
  return {
    ...rest,
    to: address,
    ...(args.html === undefined || args.text !== undefined ? { text: textPart(args.text ?? '', links, postalAddress) } : {}),
    ...(args.html !== undefined ? { html: htmlPart(args.html, links, postalAddress) } : {}),
    listUnsubscribe: { url: links.unsubscribeUrl },
  };
}
