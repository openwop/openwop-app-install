/**
 * ADR 0873 D14 — writes made with no signal wait on this device and go out in order later.
 *
 * A feature calls {@link sendOrQueue} with its own `offline` declaration. Online it is an
 * ordinary request. When the network cannot be reached, the write is kept in this browser
 * with its idempotency key and sent again when the connection returns; the server runs a
 * key once (`host/replaySafe.ts`), so a request whose answer was lost is not done twice.
 *
 * - **Whose.** Each write is stamped with the person and workspace of the last online
 *   answer. Only theirs are shown or sent, and the server checks the stamp again.
 * - **Order.** One at a time, oldest first. A write the server refuses is kept for the
 *   person to retry or discard, and later writes to the SAME path wait behind it.
 * - **Where.** `localStorage` through the storage registry, one key per write, so a
 *   sign-out removes them with the rest of the person's data and another tab sees them.
 *   It is not encrypted. JSON bodies only: a photo needs an upload, which needs a network.
 */
import { authedHeaders, config, fetchOpts, isOfflineError } from '../client/config.js';
import { readErrorCode, readErrorDetail, readErrorMessage } from '../client/errorEnvelope.js';
import { lastKnownIdentity } from '../featureToggles/lastKnownEntitlement.js';
import { listPrefixed, prefixedSpec, readJson, removeRaw, STORAGE_PREFIXES, writeJson } from '../platform/storage.js';
import type { FeatureOffline } from './offlineTypes.js';

export interface QueuedWrite {
  /** Its storage suffix; sorts in the order the writes were made. */
  id: string;
  key: string;
  owner: string;
  method: string;
  path: string;
  body: unknown;
  /** What the person did, in their language ("Count for PO 1043"). */
  label: string;
  /** Set when the server refused it. */
  refused?: string;
}

export const MAX_QUEUED = 200;
const RETRY_MS = 30_000;
const PREFIX = STORAGE_PREFIXES.queuedWrites;
const listeners = new Set<() => void>();
const changed = (): void => { for (const fn of listeners) fn(); };

const isWrite = (v: unknown): v is QueuedWrite => {
  const w = v as Partial<QueuedWrite> | null;
  return !!w && [w.id, w.key, w.owner, w.method, w.path, w.label].every((s) => typeof s === 'string');
};
const save = (w: QueuedWrite): boolean => { const ok = writeJson(prefixedSpec(PREFIX, w.id), w); changed(); return ok; };
const load = (): QueuedWrite[] => listPrefixed(PREFIX).flatMap((id) => {
  const w = readJson<QueuedWrite | null>(prefixedSpec(PREFIX, id), isWrite, null);
  return w ? [w] : [];
});

/** Matches the server's `queuedWriteOwner`. */
async function currentOwner(who = lastKnownIdentity()): Promise<string | null> {
  if (!who || !globalThis.crypto?.subtle) return null;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${who.userId}\n${who.tenantId}`));
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/** The current person's waiting writes, oldest first. */
export async function queuedWrites(): Promise<QueuedWrite[]> {
  const owner = await currentOwner();
  return owner ? load().filter((w) => w.owner === owner) : [];
}

export function subscribeQueuedWrites(fn: () => void): () => void {
  const other = (e: StorageEvent): void => { if (e.key === null || e.key.startsWith(PREFIX.prefix)) fn(); };
  listeners.add(fn);
  window.addEventListener('storage', other);
  return () => { listeners.delete(fn); window.removeEventListener('storage', other); };
}

let last = 0;
/** Sorts by time, and stays in order for two writes in one millisecond. */
function nextId(): string {
  last = Math.max(Date.now(), last + 1);
  return `${String(last).padStart(15, '0')}-${crypto.randomUUID()}`;
}

const send = (w: Pick<QueuedWrite, 'method' | 'path' | 'body' | 'key'>): Promise<Response> =>
  fetch(`${config.baseUrl}${w.path}`, fetchOpts({
    method: w.method, headers: authedHeaders({ 'content-type': 'application/json', 'idempotency-key': w.key }), body: JSON.stringify(w.body ?? {}),
  }));

export type SendOutcome =
  /** The server answered; read `response` as after any request, refusals included. */
  | { state: 'sent'; response: Response }
  /** Kept on this device; it goes out by itself. */
  | { state: 'queued' };

/**
 * Send a declared write, or keep it. Throws the network error, as a plain request would,
 * when it cannot be kept: nobody known to stamp it with, the queue full, or storage blocked.
 */
export async function sendOrQueue(offline: FeatureOffline, write: { method: 'POST' | 'PUT' | 'PATCH'; path: string; body: unknown; label: string }): Promise<SendOutcome> {
  const matches = (route: string): boolean => {
    const want = route.split('/'); const got = write.path.split('/');
    return want.length === got.length && want.every((s, i) => (s.startsWith(':') ? got[i] !== '' : s === got[i]));
  };
  if (!offline.queue?.some((q) => q.method === write.method && matches(q.route))) throw new Error(`${write.method} ${write.path} is not in this feature's offline.queue`);
  const who = lastKnownIdentity();
  const owner = await currentOwner(who);
  const id = nextId();
  const entry = { ...write, id, owner: owner ?? '', key: `q.${owner ?? 'none'}.${crypto.randomUUID()}` };
  const keep = (): boolean => {
    // A sign-out clears who is known, then sweeps the queue. A request that was on its way
    // must not put a write back after that.
    const now = lastKnownIdentity();
    if (now?.userId !== who?.userId || now?.tenantId !== who?.tenantId) return false;
    const mine = load().filter((w) => w.owner === owner);
    return owner !== null && mine.length < MAX_QUEUED && save(entry);
  };
  // Behind anything already waiting, so a later write never overtakes an earlier one.
  if (owner !== null && load().some((w) => w.owner === owner && !(w.refused !== undefined && w.path !== write.path)) && keep()) {
    void flushQueuedWrites();
    return { state: 'queued' };
  }
  try {
    const headers = owner === null ? { ...entry, key: crypto.randomUUID() } : entry;
    return { state: 'sent', response: await send(headers) };
  } catch (err) {
    if (isOfflineError(err) && keep()) return { state: 'queued' };
    throw err;
  }
}

/** Not the write's fault: leave it and try again later. */
function isTemporary(status: number, body: unknown): boolean {
  if (status === 409) {
    // `queued_write_owner`: the server is already in another workspace and this page has not
    // heard yet. Once it has, this write waits for its own workspace.
    return readErrorCode(body) === 'idempotency_in_flight' || readErrorDetail(body, 'reason') === 'queued_write_owner';
  }
  return status === 401 || status === 408 || status === 425 || status === 429 || status >= 500;
}

async function flushOnce(): Promise<void> {
  const blocked = new Set<string>();
  for (const { id } of await queuedWrites()) {
    // Read again: another tab, a sign-out or the person may have removed it.
    const w = (await queuedWrites()).find((x) => x.id === id);
    if (!w) continue;
    if (w.refused !== undefined || blocked.has(w.path)) { blocked.add(w.path); continue; }
    let res: Response;
    try { res = await send(w); } catch { return; }
    if (res.ok) { discardQueuedWrite(w.id); continue; }
    const body: unknown = await res.json().catch(() => ({}));
    if (isTemporary(res.status, body)) return;
    blocked.add(w.path);
    // Not if it went while the answer was on its way: saving would bring it back.
    if (load().some((x) => x.id === w.id)) save({ ...w, refused: readErrorMessage(body) ?? String(res.status) });
  }
}

let running: Promise<void> | null = null;
/** Send what is waiting. One at a time, across this browser's tabs where it can tell. */
export function flushQueuedWrites(): Promise<void> {
  running ??= (async () => {
    // The lock is a saving, not the guarantee: the server runs a key once either way.
    if (navigator.locks) await navigator.locks.request('openwop-queued-writes', flushOnce);
    else await flushOnce();
  })().catch(() => undefined).finally(() => { running = null; });
  return running;
}

export function discardQueuedWrite(id: string): void {
  removeRaw(prefixedSpec(PREFIX, id));
  changed();
}

/** Try a refused write again, with the same key: a refusal records nothing. */
export async function retryQueuedWrite(id: string): Promise<void> {
  const w = load().find((x) => x.id === id);
  if (!w) return;
  const { refused: _refused, ...again } = w;
  save(again);
  await flushQueuedWrites();
}

/** Send now, when the connection returns, and every 30 seconds while something waits. */
export function startWriteQueue(): () => void {
  const go = (): void => { void flushQueuedWrites(); };
  const timer = setInterval(() => { if (listPrefixed(PREFIX).length > 0) go(); }, RETRY_MS);
  window.addEventListener('online', go);
  go();
  return () => { clearInterval(timer); window.removeEventListener('online', go); };
}

/** The shell's notice. Imported from here so a feature that queues carries its chunk into
 *  the offline download: the notice must open with no network. */
export const loadWriteQueueNotice = (): Promise<typeof import('../chrome/WriteQueueNotice.js')> => import('../chrome/WriteQueueNotice.js');
