/**
 * ADR 1099 D13 (issue 7925) — what a collaborator's message is about.
 *
 * A link is `{ kind, id }` and nothing else. It says where the person started (the
 * item whose "Ask about this" they pressed), so it travels with the portal TURN and
 * reaches a tool through its scope. It is never a tool input: a model would guess it.
 *
 * The feature that owns the items registers their kind and answers, for ONE reader,
 * what the item is called and where it opens. `null` means this reader may not see
 * it (or it is gone). The host asks again when the message is approved and on every
 * read, so a deleted item or a narrowed grant takes the link away and no label is
 * ever stored. A fault, a wrong shape and an unknown kind all read as `null`.
 */
import type { ClientToolScope } from './clientProjectTools.js';
import { OpenwopError } from '../types.js';
import { createLogger } from '../observability/logger.js';

const log = createLogger('host.messageAbout');

export interface MessageAbout { kind: string; id: string }
/** The link as one reader sees it. */
export interface ResolvedAbout extends MessageAbout { label: string; href?: string }

/** Who is asking. A collaborator's scope comes from their grant. A member's project comes
 *  from the message, and the host has checked that they may read it; `userId` is always a
 *  durable user id (a key's issuer), never a key or a sign-in id. */
export type AboutReader =
  | { as: 'collaborator'; scope: ClientToolScope }
  | { as: 'member'; userId: string; tenantId: string; orgId: string; resourceKind: string; resourceId: string };

export interface MessageAboutKind {
  /** `<featureId>.<name>`, e.g. `acme.invoice`. */
  kind: string;
  featureId: string;
  /** The grant resource kind the items belong to, e.g. `project`. */
  resourceKind: string;
  /** Must check that THIS reader may see the item, and that it belongs to the
   *  reader's resource. `href` is a path in this app or an anchor on the page. */
  resolve: (reader: AboutReader, id: string) => Promise<{ label: string; href?: string } | null>;
  /** Optional: the items a MEMBER may link a message to while approving it, most useful
   *  first. Return only what `reader` AND the message's author (`sharedWith`, their
   *  grant's scope) may both see, and match `query` against the labels when it is given.
   *  At most `limit` are offered. Absent ⇒ this kind cannot be chosen. */
  list?: (reader: AboutReader & { as: 'member' }, opts: { query?: string; limit: number; sharedWith: ClientToolScope }) => Promise<ReadonlyArray<{ id: string; label: string }>>;
}

/** One item a member may choose. */
export interface AboutOption extends MessageAbout { label: string }

const KIND = /^[a-z0-9-]{1,60}\.[a-z0-9-]{1,60}$/;
/** An opaque id: no spaces, no `@`, so an address or a name cannot be stored as one. */
const ID = /^[A-Za-z0-9._:-]{1,120}$/;
const MAX_LABEL_CHARS = 160;
/** A slow answer costs the link, not the inbox or the thread it sits in. */
const RESOLVE_TIMEOUT_MS = 3_000;
const MAX_OPTIONS = 50;

async function inTime<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), RESOLVE_TIMEOUT_MS); })]);
  } finally { clearTimeout(timer); }
}
const cleanLabel = (raw: unknown): string => (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) : '');
/** One leading slash (never `//host`), or an anchor. */
const HREF = /^(?:\/(?![/\\])|#)[^\s\\]{0,500}$/;

const kinds = new Map<string, MessageAboutKind>();

export function registerMessageAboutKind(def: MessageAboutKind): void {
  if (!KIND.test(def.kind) || !def.kind.startsWith(`${def.featureId}.`)) throw new Error(`message link kind ${def.kind}: must be <featureId>.<name>`);
  const prior = kinds.get(def.kind);
  if (prior && prior.featureId !== def.featureId) throw new Error(`message link kind ${def.kind}: already registered by ${prior.featureId}`);
  kinds.set(def.kind, def);
}

/** The link a request names. Absent is fine; a wrong shape is the caller's mistake. */
export function parseMessageAbout(raw: unknown): MessageAbout | undefined {
  if (raw === undefined || raw === null) return undefined;
  const o = raw as { kind?: unknown; id?: unknown };
  if (typeof o !== 'object' || typeof o.kind !== 'string' || typeof o.id !== 'string' || !KIND.test(o.kind) || !ID.test(o.id)) {
    throw new OpenwopError('validation_error', '`about` must be { kind, id }.', 400, { field: 'about' });
  }
  return { kind: o.kind, id: o.id };
}

/** What `reader` sees for this link, or null. Never throws. */
export async function resolveMessageAbout(reader: AboutReader, about: MessageAbout): Promise<ResolvedAbout | null> {
  const def = kinds.get(about.kind);
  const resourceKind = reader.as === 'member' ? reader.resourceKind : reader.scope.resourceKind;
  if (!def || def.resourceKind !== resourceKind) return null;
  try {
    const seen = await inTime(def.resolve(reader, about.id));
    const label = cleanLabel(seen?.label);
    if (!seen || !label) return null;
    const href = typeof seen.href === 'string' && HREF.test(seen.href) ? seen.href : undefined;
    return { kind: about.kind, id: about.id, label, ...(href ? { href } : {}) };
  } catch (err) {
    log.warn('message_about_resolve_failed', { kind: about.kind, reader: reader.as, error: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

/** Can a member choose an item for a message on this kind of resource? */
export function aboutChoosable(resourceKind: string): boolean {
  return [...kinds.values()].some((k) => k.resourceKind === resourceKind && k.list);
}

/** Can a member choose items of this kind? Only a kind that lists them. */
export function aboutKindChoosable(kind: string): boolean { return kinds.get(kind)?.list !== undefined; }

/** What a member may choose from. A kind that fails is left out; the others still show. */
export async function listAboutOptions(reader: AboutReader & { as: 'member' }, sharedWith: ClientToolScope, query?: string): Promise<{ options: AboutOption[]; more: boolean }> {
  const q = (query ?? '').trim().slice(0, 100);
  let more = false;
  const lists = await Promise.all([...kinds.values()].filter((k) => k.resourceKind === reader.resourceKind && k.list).map(async (k) => {
    try {
      const found = await inTime(k.list!(reader, { limit: MAX_OPTIONS, sharedWith, ...(q ? { query: q } : {}) }));
      if (found.length >= MAX_OPTIONS) more = true;
      return found
        .map((o) => ({ kind: k.kind, id: o.id, label: cleanLabel(o.label) }))
        .filter((o) => typeof o.id === 'string' && ID.test(o.id) && o.label)
        .slice(0, MAX_OPTIONS);
    } catch (err) {
      log.warn('message_about_list_failed', { kind: k.kind, error: err instanceof Error ? err.message : String(err) });
      return [];
    }
  }));
  return { options: lists.flat(), more };
}

/** The same, once per link, for a list of messages. */
export function aboutResolver(reader: AboutReader): (about: MessageAbout | undefined) => Promise<ResolvedAbout | null> {
  const seen = new Map<string, Promise<ResolvedAbout | null>>();
  return (about) => {
    if (!about) return Promise.resolve(null);
    const key = `${about.kind}\u0000${about.id}`;
    const hit = seen.get(key) ?? resolveMessageAbout(reader, about);
    seen.set(key, hit);
    return hit;
  };
}
