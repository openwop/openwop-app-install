/**
 * Email sent-ledger (ADR 0193) — the ONE durable record of "this (run, node)
 * already sent", shared by both send paths so there is a single source of
 * truth for send idempotency:
 *   - the transactional adapter (`emailAdapter.ts`, Phase 1 — SendGrid/Postmark), and
 *   - the provider-native `core.email.send` node (Phase 2 — Gmail/Graph as the
 *     connected human).
 *
 * A send is a non-idempotent side effect, so a REPLAY / retry / post-approval
 * re-invoke of the SAME run MUST NOT re-send. Callers `get(key)` before sending
 * and `put()` only on a genuine accept; the key is tenant-prefixed and anchored
 * on the caller's run+node (or the transactional adapter's fork-stable
 * `idempotencyKey`). Mirrors the `ads:dispatch` ledger (`adsAdapter.ts`) —
 * sequential per run, not CAS-guarded (no concurrent same-key send within one run).
 *
 * NOTE — fork dedup depends on the CALLER'S key (WF-EM-6). The `email-send` node
 * supplies a fork-stable, content-anchored `idempotencyKey` (`nodeId` + content,
 * NO runId), so a `:fork` — which mints a new runId — derives the SAME key and
 * THIS LEDGER DEDUPS the re-send (`email-send` has no approval interrupt, so this
 * ledger is the guard, not a human re-approval). Only the fallback path — a caller
 * that supplies no key, so `ledgerKey` derives a run-scoped key — is fork-fresh (a
 * new runId ⇒ a new key) and carries no cross-fork suppression by construction.
 * See `emailAdapter.ts` `ledgerKey`.
 *
 * Retention (ADR 0193 §Retention / ADR 0201 follow-up — LANDED): a ledger row
 * only needs to outlive the replay / retry / `:fork` window of its run, so
 * `sweepExpiredEmailSent` (below) deletes rows older than
 * `OPENWOP_EMAIL_LEDGER_TTL_DAYS` (default 30 — far beyond any real replay
 * window). It rides the webhook-delivery worker tick, the same cadence as
 * `sweepExpiredApprovalGates`.
 */
import { createHash } from 'node:crypto';
import { DurableCollection } from './hostExtPersistence.js';
import { declareCollection } from './dataCatalog.js';
import { createLogger } from '../observability/logger.js';
import type { RecipientSkip } from './marketingGroupSend.js';

const log = createLogger('host.emailSentLedger');

export interface EmailSentRecord {
  key: string;
  tenantId: string;
  provider: string;
  messageId: string;
  createdAt: string;
  /** A message to several people: who was left out, so a replay reports the same. */
  skipped?: RecipientSkip[];
  /** ADR 1266 D2 — the provider did not answer in time, so it is not known whether
   *  the email went out. The reservation is kept (`messageId` stays ''), and nothing
   *  resends this key until it is settled. */
  state?: 'unknown' | 'retry' | 'held';
  unknownAt?: string;
  /** ADR 1266 D5 — the reconcile sweep released this send for its one retry. A send
   *  that times out again after a retry is never retried a second time: it is held. */
  retried?: true;
  /** ADR 1266 D5 — set when the sweep held the send for a person (`state: 'held'`). */
  heldAt?: string;
  /** ADR 1266 P4 — a person dropped the held send. It stays unsendable and ages out. */
  dropped?: true;
  /** ADR 1266 D1 — the tag the provider echoes back (`owp_send`). */
  tag?: string;
  /** ADR 1266 D3 — an `unknown` row a verified provider event settled: the email
   *  went out (`sent`) or went out and bounced (`bounced`). Either way it is never
   *  sent again; the row then ages out like an accepted send. */
  settledBy?: 'provider_event';
  settledAs?: 'sent' | 'bounced';
}

/** ADR 1266 D1 — the tag sent to the provider for a ledger key. A one-way digest:
 *  no tenant id, campaign id or address reaches the provider. */
export function sendTag(key: string): string {
  return createHash('sha256').update(key).digest('hex').slice(0, 32);
}

const ledger = new DurableCollection<EmailSentRecord>('email:sent', (r) => r.key);
declareCollection('email:sent', { // ADR 1169 P2
  owner: 'host', description: 'A send idempotency record: the provider and message id of an accepted send, keyed by tenant and a caller key that can embed a contact id or a recipient address', tenantKey: 'id-prefix', pii: ['key'], erasure: 'tenant-only', retention: { kind: 'operational', days: 30 },
});

/** The recorded accepted send for `key`, or null. */
export function priorSend(key: string): Promise<EmailSentRecord | null> {
  return ledger.get(key);
}

/** The ledger key of a caller's own `idempotencyKey`: never shared between tenants. */
export const sendLedgerKey = (tenantId: string, idempotencyKey: string): string => `${tenantId}:${idempotencyKey}`;

/** Whether the email with this caller key already went out, as `emailAdapter.send` would
 *  answer a repeat of it. For a caller that must know before it spends a limit. */
export async function alreadySent(tenantId: string, idempotencyKey: string): Promise<boolean> {
  const prior = await priorSend(sendLedgerKey(tenantId, idempotencyKey));
  return prior !== null && prior.messageId !== '' && prior.state !== 'unknown' && prior.state !== 'held' && prior.settledAs !== 'bounced';
}

/** Record an accepted send (put-on-accept only — a failed send is not recorded,
 *  so a retry re-sends). */
export function recordSend(rec: EmailSentRecord): Promise<void> {
  return ledger.put(rec);
}

/**
 * DEF-3 (CODEBASE-ASSESSMENT) — atomically claim `key` before a send, via the
 * DurableCollection cross-instance CAS (insert-if-absent). Two instances
 * racing the same key (a ROUTE-driven send retried in parallel — the invite
 * path; node execution stays sequential per run) resolve to exactly one
 * 'reserved' winner. The reservation row carries `messageId: ''` until
 * `recordSend` overwrites it on provider accept.
 *
 * Trade-off (deliberate): a crash between reserve and accept leaves the
 * reservation in place, so that key becomes AT-MOST-ONCE (no resend) until
 * the TTL sweep clears it — for email, a suppressed duplicate beats a double
 * send. An ordinary failed send is NOT affected: callers release() on
 * failure, restoring retry-re-sends.
 */
export async function reserveSend(rec: EmailSentRecord): Promise<'reserved' | 'duplicate'> {
  return (await ledger.compareAndSwap(null, rec)) ? 'reserved' : 'duplicate';
}

/** ADR 1266 D2 — a send whose provider timed out keeps its reservation, marked
 *  `unknown`. Returns false when the row is no longer this send's reservation (a
 *  release, or an accepted send, got there first): nothing is overwritten. */
export async function markSendUnconfirmed(key: string, now: Date = new Date()): Promise<boolean> {
  const cur = await ledger.get(key);
  if (!cur || cur.messageId !== '' || cur.state === 'unknown') return false;
  const tag = sendTag(key);
  if (!(await ledger.compareAndSwap(cur, { ...cur, state: 'unknown', unknownAt: now.toISOString(), tag }))) return false;
  // D3 — the event names only the tag; this is how it finds the row, within the
  // tenant whose webhook secret verified it. A lost index write leaves the row to
  // the reconcile sweep (P3), never to a resend.
  await byTag.put({ id: tagId(cur.tenantId, tag), tenantId: cur.tenantId, key, unknownAt: now.toISOString() }).catch((e: unknown) => log.warn('email_unconfirmed_index_failed', { error: e instanceof Error ? e.message : String(e) }));
  return true;
}

/** ADR 1266 D3 — the `unknown` ledger row a provider tag names, in this tenant only. */
export interface UnconfirmedTagRow { id: string; tenantId: string; key: string; unknownAt: string }
const byTag = new DurableCollection<UnconfirmedTagRow>('email:unconfirmed-tag', (r) => r.id, undefined, (r) => r.tenantId);
declareCollection('email:unconfirmed-tag', {
  owner: 'host', description: 'ADR 1266 D3: from a send tag a provider echoes back to the unconfirmed send-ledger row it names, kept only while the send is unconfirmed', tenantKey: 'indexed', pii: ['key'], erasure: 'tenant-only', retention: { kind: 'operational', days: 30 },
  // ADR 1182 P5 — mirrors `UnconfirmedTagRow`.
  schema: {
    type: 'object', required: ['id', 'tenantId', 'key', 'unknownAt'], additionalProperties: false,
    properties: { id: { type: 'string', minLength: 1 }, tenantId: { type: 'string', minLength: 1 }, key: { type: 'string', minLength: 1 }, unknownAt: { type: 'string', minLength: 1 } },
  },
});
const tagId = (tenantId: string, tag: string): string => `${tenantId}:${tag}`;

/** ADR 1266 D5 — one page of the unconfirmed sends the tag index names, across every
 *  tenant: the reconcile sweep's work list, read a page at a time (ADR 1180 DOC-5). A
 *  row stays in the index only while its send is unconfirmed, so it stays small. */
export async function listUnconfirmedTagsPage(opts: { afterId?: string; limit: number }): Promise<{ items: UnconfirmedTagRow[]; lastId?: string }> {
  return byTag.listByPrefixPage('', opts);
}

/** Every page of the index: the test seam, and the sweep's loop. */
export async function listUnconfirmedTags(): Promise<UnconfirmedTagRow[]> {
  const out: UnconfirmedTagRow[] = [];
  let afterId: string | undefined;
  for (;;) {
    const page = await listUnconfirmedTagsPage({ ...(afterId !== undefined ? { afterId } : {}), limit: 200 });
    out.push(...page.items);
    if (page.lastId === undefined) return out;
    afterId = page.lastId;
  }
}

/** ADR 1266 D5 — drop a tag-index row whose send is no longer unconfirmed. */
export async function forgetUnconfirmedTag(row: UnconfirmedTagRow): Promise<void> {
  await byTag.delete(row.id);
}

/**
 * ADR 1266 D5 step 3 — release an `unknown` send for its ONE retry. The row becomes
 * `retry` (with `retried`), which the adapter releases and re-reserves on the next
 * send; a second timeout then reaches the sweep already `retried`, and is held.
 * A CAS: two sweeping instances cannot both release it. Returns false when the row
 * is no longer this unconfirmed send, or was already retried.
 */
export async function releaseUnconfirmedForRetry(key: string): Promise<boolean> {
  const cur = await ledger.get(key);
  if (!cur || cur.state !== 'unknown' || cur.retried) return false;
  return ledger.compareAndSwap(cur, { ...cur, state: 'retry', retried: true });
}

/** ADR 1266 D5 step 4 — hold an `unknown` send for a person. It is never sent again
 *  unless a person chooses Send again (P4). A CAS, like the release. */
export async function holdUnconfirmed(key: string, now: Date = new Date()): Promise<boolean> {
  const cur = await ledger.get(key);
  if (!cur || cur.state !== 'unknown') return false;
  return ledger.compareAndSwap(cur, { ...cur, state: 'held', heldAt: now.toISOString() });
}

/** ADR 1266 D5/D6 (P4) — a person chose **Send again** for a held send. It becomes
 *  `retry` like a sweep release (still `retried`), so a timeout on this send is held
 *  again, never released by the sweep. A CAS; false when it is no longer held. */
export async function releaseHeldForResend(key: string): Promise<boolean> {
  const cur = await ledger.get(key);
  if (!cur || cur.state !== 'held' || cur.dropped) return false;
  const { heldAt: _heldAt, ...rest } = cur;
  return ledger.compareAndSwap(cur, { ...rest, state: 'retry', retried: true });
}

/** ADR 1266 D5/D6 (P4) — a person chose **Drop** for a held send: the caller logs it as
 *  not sent. The row stays `held`, so nothing can send it, marked `dropped` so the TTL
 *  sweep may age it out; a late provider event no longer settles it. A CAS. */
export async function dropHeldSend(key: string): Promise<boolean> {
  const cur = await ledger.get(key);
  if (!cur || cur.state !== 'held' || cur.dropped) return false;
  if (!(await ledger.compareAndSwap(cur, { ...cur, dropped: true }))) return false;
  if (cur.tag) await byTag.delete(tagId(cur.tenantId, cur.tag)).catch(() => undefined);
  return true;
}

/** ADR 1266 D3 — settle the `unknown` send this tenant's tag names, from a verified
 *  provider event. Returns the ledger key it settled, or null when the tag names
 *  nothing unconfirmed here (another tenant's, already settled, never ours). */
export async function settleUnconfirmedByTag(tenantId: string, tag: string, as: 'sent' | 'bounced', provider: string, messageId?: string): Promise<string | null> {
  if (!/^[0-9a-f]{32}$/.test(tag)) return null;
  const idx = await byTag.get(tagId(tenantId, tag));
  if (!idx || idx.tenantId !== tenantId) return null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await ledger.get(idx.key);
    // ADR 1266 D5 — a send released for retry, or held, is still unconfirmed: a late
    // event settles it too, so the retry or the person's Send again finds it sent.
    const open = cur && (cur.state === 'unknown' || cur.state === 'retry' || cur.state === 'held');
    if (!cur || !open || cur.tenantId !== tenantId || cur.tag !== tag) { await byTag.delete(idx.id); return null; }
    const { state: _state, heldAt: _heldAt, ...rest } = cur;
    const next: EmailSentRecord = { ...rest, messageId: (messageId ?? '').slice(0, 200) || `event:${provider}`, settledBy: 'provider_event', settledAs: as };
    if (await ledger.compareAndSwap(cur, next)) { await byTag.delete(idx.id); return idx.key; }
  }
  return null;
}

/** Release a reservation after a FAILED send so a retry can re-send. */
export async function releaseSend(key: string): Promise<void> {
  await ledger.delete(key);
}

export async function __resetUnconfirmedTagsForTest(): Promise<void> { await byTag.__clear(); }

const DAY_MS = 24 * 60 * 60 * 1000;
const TTL_MS_DEFAULT = 30 * DAY_MS;
/** Bound deletes per sweep tick so one tick can't do unbounded work on a large
 *  ledger (mirrors `sweepExpiredApprovalGates`' `SWEEP_BATCH`). A backlog just
 *  drains over successive ticks. */
const SWEEP_DELETE_CAP = 500;

/** Records older than this many days are eligible for the sweep. Generous by
 *  default — a delayed replay/`:fork` re-send is a far worse failure than a
 *  slightly-larger ledger, so the TTL sits well beyond any real replay window. */
function ttlMs(): number {
  const days = Number(process.env.OPENWOP_EMAIL_LEDGER_TTL_DAYS);
  return Number.isFinite(days) && days > 0 ? days * DAY_MS : TTL_MS_DEFAULT;
}

/**
 * Delete accepted-send rows older than the retention TTL. Fail-contained (a bad
 * row can't wedge the worker tick that hosts it) and bounded (`SWEEP_DELETE_CAP`
 * per call). Rows with an unparseable `createdAt` are KEPT (never delete a row we
 * can't confidently age). Returns the number deleted. Called from the
 * webhook-delivery worker tick.
 */
export async function sweepExpiredEmailSent(now: number = Date.now()): Promise<number> {
  const cutoff = now - ttlMs();
  let all: EmailSentRecord[];
  try {
    all = await ledger.list();
  } catch (err) {
    log.warn('email ledger sweep list failed', { error: err instanceof Error ? err.message : String(err) });
    return 0;
  }
  let deleted = 0;
  for (const rec of all) {
    if (deleted >= SWEEP_DELETE_CAP) break;
    const stamped = Date.parse(rec.createdAt);
    if (!Number.isFinite(stamped) || stamped >= cutoff) continue; // keep fresh / unparseable
    // ADR 1266 D2 — an unconfirmed send is kept until it is settled: deleting it would
    // let a later pass or a `:fork` send the same email again.
    // ADR 1266 D5 — and so is one released for its retry or held for a person.
    if (rec.state === 'unknown' || rec.state === 'retry' || (rec.state === 'held' && !rec.dropped)) continue;
    try {
      if (await ledger.delete(rec.key)) deleted++;
    } catch (err) {
      log.warn('email ledger sweep delete failed', { key: rec.key, error: err instanceof Error ? err.message : String(err) });
    }
  }
  if (deleted > 0) log.info('email ledger sweep', { deleted });
  return deleted;
}
