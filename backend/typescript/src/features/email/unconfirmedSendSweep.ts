/**
 * ADR 1266 D4/D5 (Campaign Studio LIF-06, P3) — the reconcile sweep for email whose
 * provider did not answer in time.
 *
 * Every minute it walks the unconfirmed-send index (`email:unconfirmed-tag`), and for
 * each send still `unknown`:
 *
 * 1. **Under 15 minutes old: wait.** An accepted email shows up in the provider's
 *    events within seconds to a few minutes (D3 settles it then).
 * 2. **Postmark: ask** (D4). `GET /messages/outbound?metadata_owp_send=<tag>` on the
 *    campaign org's Postmark connection. A hit settles the send as sent. An answer
 *    with no hit means Postmark can answer, and did not see it.
 * 3. **The provider can answer, nothing seen, not yet retried: release it for ONE
 *    retry** (`releaseUnconfirmedForRetry`). "Can answer" is a Postmark search that
 *    answered, or a verified webhook from this provider for this workspace in the last
 *    7 days. Missing events are strong evidence the email was not accepted, not proof:
 *    a rare duplicate stays possible, which the user accepted (2026-12-19).
 * 4. **Otherwise hold it for a person** (`holdUnconfirmed`): plain SMTP, a provider with
 *    no live webhook, a Postmark connection the sweep cannot use, or a send that already
 *    had its retry. P4 gives the person Send again and Drop.
 *
 * Each transition is a CAS on the ledger row, so two instances sweeping the same row
 * cannot both act on it, and the campaign log is written only by the winner. A send
 * that is not a campaign's (a chain-lane send) is released or held the same way; it
 * just has no campaign log to update.
 */
import { createLogger } from '../../observability/logger.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';
import { brokeredFetch } from '../../host/brokeredEgress.js';
import {
  forgetUnconfirmedTag, holdUnconfirmed, listUnconfirmedTags, priorSend, releaseUnconfirmedForRetry, settleUnconfirmedByTag,
  type UnconfirmedTagRow,
} from '../../host/emailSentLedger.js';
import { webhookLastEventAt, type BounceProvider } from './bounceWebhooks.js';
import { tellFirstHold } from './unconfirmedSends.js';
import { campaignOrgOfLedgerKey, markCampaignSendHeld, reopenCampaignSendForRetry, settleCampaignSendFromProvider } from './emailService.js';

const log = createLogger('email.unconfirmedSweep');

/** D5 step 1 — how long an unconfirmed send waits for the provider's own events. */
export const UNCONFIRMED_WAIT_MS = 15 * 60_000;
/** D5 step 3 — how recent a verified webhook event must be for missing events to count. */
export const WEBHOOK_LIVE_MS = 7 * 86_400_000;
const POLL_INTERVAL_MS = 60_000;

export type UnconfirmedOutcome = 'waiting' | 'settled' | 'retry' | 'held' | 'skipped';

function postmarkBase(): string {
  return (process.env.OPENWOP_POSTMARK_API_BASE ?? 'https://api.postmarkapp.com').replace(/\/+$/, '');
}

/**
 * D4 — ask Postmark whether it accepted the message tagged `tag`. `found` settles it;
 * `not_found` means Postmark answered and has no such message; `unavailable` means the
 * sweep could not ask (no org- or workspace-scoped connection, or the call failed).
 */
export type PostmarkAnswer = { result: 'found'; messageId?: string } | { result: 'not_found' } | { result: 'unavailable' };

export async function askPostmark(tenantId: string, orgId: string | undefined, tag: string, fetcher: typeof brokeredFetch = brokeredFetch): Promise<PostmarkAnswer> {
  try {
    const r = await fetcher({ tenantId, ...(orgId ? { orgId } : {}) }, {
      provider: 'postmark',
      url: `${postmarkBase()}/messages/outbound?count=1&offset=0&metadata_owp_send=${encodeURIComponent(tag)}`,
      method: 'GET',
      authScheme: 'raw',
      authHeaderName: 'X-Postmark-Server-Token',
      extraHeaders: { accept: 'application/json' },
    });
    if (r.outcome !== 'sent' || r.res.status !== 200) return { result: 'unavailable' };
    const j = (await r.res.json().catch(() => null)) as { TotalCount?: unknown; Messages?: Array<{ MessageID?: unknown }> } | null;
    if (!j || typeof j.TotalCount !== 'number') return { result: 'unavailable' };
    if (j.TotalCount < 1) return { result: 'not_found' };
    const id = j.Messages?.[0]?.MessageID;
    return { result: 'found', ...(typeof id === 'string' ? { messageId: id } : {}) };
  } catch (err) {
    log.warn('email_unconfirmed_postmark_search_failed', { tenantId, error: err instanceof Error ? err.message : String(err) });
    return { result: 'unavailable' };
  }
}

const isBounceProvider = (p: string): p is BounceProvider => p === 'sendgrid' || p === 'postmark' || p === 'ses';

/** One unconfirmed send, decided once (the test seam). */
/** The sweep's one outside call, injectable: the broker pins Postmark to its real host. */
export interface SweepDeps { askPostmark?: typeof askPostmark }

export async function reconcileUnconfirmed(row: UnconfirmedTagRow, nowMs: number, deps: SweepDeps = {}): Promise<UnconfirmedOutcome> {
  const cur = await priorSend(row.key);
  if (!cur || cur.tenantId !== row.tenantId || cur.state === undefined) {
    // Accepted, settled or gone: the index row is stale.
    await forgetUnconfirmedTag(row);
    return 'skipped';
  }
  if (cur.state !== 'unknown') return 'skipped'; // released for retry, or held: not the sweep's now
  const since = Date.parse(cur.unknownAt ?? row.unknownAt);
  if (Number.isFinite(since) && nowMs - since < UNCONFIRMED_WAIT_MS) return 'waiting';
  const tag = cur.tag ?? '';

  let canAnswer = false;
  if (cur.provider === 'postmark' && tag) {
    const orgId = await campaignOrgOfLedgerKey(row.tenantId, row.key);
    const asked = await (deps.askPostmark ?? askPostmark)(row.tenantId, orgId, tag);
    if (asked.result === 'found') {
      const key = await settleUnconfirmedByTag(row.tenantId, tag, 'sent', 'postmark', asked.messageId);
      if (key) await settleCampaignSendFromProvider(row.tenantId, key, 'sent');
      return 'settled';
    }
    if (asked.result === 'not_found') canAnswer = true;
  }
  if (!canAnswer && isBounceProvider(cur.provider)) {
    const last = await webhookLastEventAt(row.tenantId, cur.provider);
    const lastMs = last ? Date.parse(last) : NaN;
    canAnswer = Number.isFinite(lastMs) && nowMs - lastMs <= WEBHOOK_LIVE_MS;
  }

  if (canAnswer && !cur.retried) {
    if (!(await releaseUnconfirmedForRetry(row.key))) return 'skipped';
    await reopenCampaignSendForRetry(row.tenantId, row.key);
    log.info('email_unconfirmed_released_for_retry', { tenantId: row.tenantId, provider: cur.provider });
    return 'retry';
  }
  if (!(await holdUnconfirmed(row.key, new Date(nowMs)))) return 'skipped';
  const held = await markCampaignSendHeld(row.tenantId, row.key);
  if (held?.firstHeld) await tellFirstHold(row.tenantId, held.orgId, held.campaignId, held.createdBy); // P4
  log.info('email_unconfirmed_held', { tenantId: row.tenantId, provider: cur.provider, retried: cur.retried === true });
  return 'held';
}

/** One sweep pass over every unconfirmed send. */
export async function processUnconfirmedSends(nowMs: number = Date.now(), deps: SweepDeps = {}): Promise<Record<UnconfirmedOutcome, number>> {
  const counts: Record<UnconfirmedOutcome, number> = { waiting: 0, settled: 0, retry: 0, held: 0, skipped: 0 };
  for (const row of await listUnconfirmedTags()) {
    try { counts[await reconcileUnconfirmed(row, nowMs, deps)] += 1; } catch (err) {
      log.warn('email_unconfirmed_reconcile_failed', { tenantId: row.tenantId, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return counts;
}

interface Daemon { stop: () => void }
let started: Daemon | null = null;

/** The boot witness: tests drive `processUnconfirmedSends` directly, so a deleted start
 *  call would otherwise stay green (the `CMSLWF-7` lesson). */
export function isUnconfirmedSendSweepRunning(): boolean { return started !== null; }

export function startUnconfirmedSendSweep(): Daemon {
  if (started) return started;
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try { await processUnconfirmedSends(); } catch (err) {
      log.warn('email unconfirmed-send sweep tick error', { error: err instanceof Error ? err.message : String(err) });
    } finally { running = false; }
  };
  const timer = setInterval(() => void runUnderWorkerContract(tick, { job: 'email-unconfirmed-send-sweep' }), POLL_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info('email unconfirmed-send sweep started', { pollIntervalMs: POLL_INTERVAL_MS });
  started = { stop: () => { clearInterval(timer); started = null; } };
  return started;
}
