/**
 * ADR 1257 D4 — the minute sweep that sends scheduled email campaigns.
 *
 * - It reads only the due index (`email:scheduled`), never every campaign.
 * - Each due campaign is run by ONE instance at a time, under a lease on its schedule row
 *   (`leaseUntil`, taken by CAS and renewed before every batch). Post-merge review of
 *   #7109: this replaced a per-minute `claimOnce` slot, which a tick longer than a minute
 *   outlived, so a second instance ran the same campaign beside the first.
 * - Before the first batch it re-checks D2 (except the test-send age). A campaign
 *   that no longer passes is not sent: the schedule is cancelled and the people
 *   told why.
 * - It sends on the scheduler's brokered connection (`sendAs`). Someone who has left
 *   the client or lost write is refused (`scheduler_lost_access`), never replaced.
 * - Batches go through `sendCampaign`, up to a per-tick ceiling; the next tick goes on.
 *   The warm-up cap, a paused sender and a stopped marketing campaign hold the rest
 *   exactly as they do for the Send button.
 * - **A provider failure HOLDS it.** A batch with any failure that is not a bad
 *   address (a provider error, a timeout, an auth error) moves the schedule to `held`
 *   and the people are told. It never retries on its own (LIF-06).
 */
import { OpenwopError } from '../../types.js';
import { hostExtStorage } from '../../host/hostExtPersistence.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { appendAudit } from '../../host/auditChainService.js';
import { runUnderWorkerContract } from '../../storage/eventEraAdapter.js';
import { createLogger } from '../../observability/logger.js';
import { makeBrokeredCampaignProvider } from './brokeredProvider.js';
import { randomUUID } from 'node:crypto';
import { assertSendAllowed, getCampaign, getEmailSettings, liveApprovalPin, pendingCampaignRecipients, samePin, sendCampaign, type SendLog } from './emailService.js';
import { clientDefaultZone, dueIndex, recipientDueAt, schedules, scheduledSendsState, tellAboutSchedule, type ScheduledSend } from './scheduledSends.js';

const log = createLogger('features.email.scheduled-sweep');

/** One page of the due index per read; the sweep walks every page each tick. */
const DUE_PAGE_SIZE = 200;
const POLL_INTERVAL_MS = Math.max(10_000, Number(process.env.OPENWOP_EMAIL_SCHEDULE_SWEEP_MS ?? '') || 60_000);
/** Batches (of `sendCampaign`'s default 50) one campaign may send in one tick. */
export function batchesPerTick(): number {
  const n = Number(process.env.OPENWOP_EMAIL_SCHEDULE_BATCHES_PER_TICK ?? '');
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : 10;
}

/** How long one instance holds a schedule. Renewed before every batch, so it only has
 *  to outlast ONE batch (50 sends); released when the run ends. */
export function scheduleLeaseMs(): number {
  const n = Number(process.env.OPENWOP_EMAIL_SCHEDULE_LEASE_MS ?? '');
  return Number.isInteger(n) && n >= 30_000 && n <= 3_600_000 ? n : 5 * 60_000;
}

/** Send-log errors that are about the ADDRESS, not the provider: these are counted
 *  and the send goes on. Everything else holds the schedule. A bounce a provider event
 *  settled is final for that person (post-merge review of #7105). */
export const BAD_ADDRESS_ERRORS: ReadonlySet<string> = new Set([
  'email_recipient_invalid', 'email_recipient_erased', 'email_recipient_suppressed', 'email_recipient_no_consent', 'email_bounced',
]);

/** Another sender (an instance whose lease ran out mid-batch, or the Send button) holds
 *  this person's send right now. Not a provider failure: the next tick looks again. */
const IN_FLIGHT_ERRORS: ReadonlySet<string> = new Set(['email_send_in_flight']);

const iso = (ms: number): string => new Date(ms).toISOString();

async function audit(tenantId: string, kind: string, payload: Record<string, unknown>): Promise<void> {
  try { await appendAudit(tenantId, `email.schedule.${kind}`, payload); } catch (e) { log.warn('email_schedule_audit_failed', { kind, error: e instanceof Error ? e.message : String(e) }); }
}

/** Move a schedule by CAS and keep the index in step. `null` = someone else moved it. */
async function move(cur: ScheduledSend, next: Partial<ScheduledSend>, nowMs: number): Promise<ScheduledSend | null> {
  const row: ScheduledSend = { ...cur, ...next, updatedAt: iso(nowMs) };
  if (!(await schedules.compareAndSwap(cur, row))) return null;
  if (row.state === 'scheduled' || row.state === 'sending') await dueIndex.put({ tenantId: row.tenantId, campaignId: row.campaignId, orgId: row.orgId, at: row.at });
  else await dueIndex.delete(`${row.tenantId}::${row.campaignId}`);
  return row;
}

/** Before the first batch: not sent, cancelled, people told. After it: held. */
async function refuse(cur: ScheduledSend, reason: string, detail: string, nowMs: number): Promise<void> {
  const started = cur.state === 'sending';
  const moved = await move(cur, started
    ? { state: 'held', heldAt: iso(nowMs), heldReason: reason, heldDetail: detail }
    : { state: 'cancelled', finishedAt: iso(nowMs), heldReason: reason, heldDetail: detail }, nowMs);
  if (!moved) return;
  await audit(cur.tenantId, started ? 'held' : 'cancelled', { orgId: cur.orgId, campaignId: cur.campaignId, by: 'system', reason });
  log.info('email_schedule_refused', { tenantId: cur.tenantId, campaignId: cur.campaignId, reason, started });
  await tellAboutSchedule(moved,
    started ? 'Scheduled email stopped part-way' : 'Scheduled email not sent',
    started
      ? `Sending stopped and the rest is held: ${detail} Open it on the Email page to resume once this is fixed. Nobody already sent is sent again.`
      : `The scheduled send did not go out: ${detail} Schedule it again once this is fixed.`,
    'high');
}

/** Take (or renew) the lease on `cur` for `leaseId`. `null` when another live lease holds
 *  it or the row moved: this run must not send. The row's `updatedAt` is not touched. */
async function takeLease(cur: ScheduledSend, leaseId: string, atMs: number): Promise<ScheduledSend | null> {
  if (cur.leaseId !== leaseId && cur.leaseUntil && Date.parse(cur.leaseUntil) > atMs) return null;
  const row: ScheduledSend = { ...cur, leaseUntil: iso(atMs + scheduleLeaseMs()), leaseId };
  return (await schedules.compareAndSwap(cur, row)) ? row : null;
}

/** Give the lease back when the run ends, so the next tick need not wait it out. Best
 *  effort: a row that moved since keeps what it has (an expired lease blocks nobody). */
async function releaseLease(tenantId: string, campaignId: string, leaseId: string): Promise<void> {
  try {
    const cur = await schedules.get(`${tenantId}::${campaignId}`);
    if (!cur || cur.leaseId !== leaseId) return;
    const { leaseUntil: _u, leaseId: _i, ...rest } = cur;
    await schedules.compareAndSwap(cur, rest);
  } catch (e) { log.warn('email_schedule_lease_release_failed', { tenantId, campaignId, error: e instanceof Error ? e.message : String(e) }); }
}

/** One due schedule, up to the per-tick batch ceiling, under its lease. True when this
 *  call held the lease (it ran); false when it was not due, ended, or leased elsewhere. */
export async function runScheduledSend(tenantId: string, campaignId: string, nowMs: number): Promise<boolean> {
  const leaseId = randomUUID();
  const ran = { leased: false };
  try { await runLeased(tenantId, campaignId, nowMs, leaseId, ran); } finally { if (ran.leased) await releaseLease(tenantId, campaignId, leaseId); }
  return ran.leased;
}

async function runLeased(tenantId: string, campaignId: string, nowMs: number, leaseId: string, ran: { leased: boolean }): Promise<void> {
  const t0 = Date.now();
  const clock = (): number => nowMs + Math.max(0, Date.now() - t0);
  let cur = await schedules.get(`${tenantId}::${campaignId}`);
  if (!cur || cur.tenantId !== tenantId || (cur.state !== 'scheduled' && cur.state !== 'sending')) {
    await dueIndex.delete(`${tenantId}::${campaignId}`);
    return;
  }
  if (Date.parse(cur.at) > nowMs) return;
  const leased = await takeLease(cur, leaseId, clock());
  if (!leased) { log.info('email_schedule_leased_elsewhere', { tenantId, campaignId }); return; }
  ran.leased = true;
  cur = leased;
  const { orgId } = cur;
  // Post-merge review of #7109 — a read that FAILED is not a decision: skip this tick (the
  // next one reads again). Only a toggle that reads OFF, or access that reads lost, refuses.
  const toggle = await scheduledSendsState(tenantId);
  if (toggle === 'unreadable') return;
  if (toggle === 'off') return refuse(cur, 'schedule_off', 'Scheduled sends were turned off for this workspace.', nowMs);
  let access: Awaited<ReturnType<typeof resolveEffectiveAccess>> | null;
  try { access = await resolveEffectiveAccess(tenantId, { subject: cur.sendAs, orgId }); } catch (e) {
    log.warn('email_schedule_access_unreadable', { tenantId, campaignId, error: e instanceof Error ? e.message : String(e) });
    return;
  }
  if (!access || !access.scopes.includes('workspace:write')) {
    return refuse(cur, 'scheduler_lost_access', 'The person whose connection sends it can no longer edit this client’s email.', nowMs);
  }
  const settings = await getEmailSettings(tenantId, orgId);
  if (!settings?.senderAddress?.trim()) return refuse(cur, 'sender_missing', 'The sender address is no longer set.', nowMs);
  if (!settings.postalAddress?.trim()) return refuse(cur, 'postal_address_missing', 'The postal address is no longer set.', nowMs);

  const first = await getCampaign(tenantId, orgId, campaignId);
  if (!first) return refuse(cur, 'campaign_gone', 'The campaign was deleted.', nowMs);
  if (cur.state === 'scheduled') {
    // D2 at fire time: still approved, at the pin it was scheduled against, and that pin is live.
    const live = await liveApprovalPin(tenantId, orgId, first);
    const ok = first.status === 'approved' && first.review?.outcome === 'approved' && samePin(first.review.pin, cur.pin) && samePin(live, cur.pin);
    if (!ok) return refuse(cur, 'campaign_changed', 'The email changed after it was approved.', nowMs);
    // Claim the start BEFORE the first batch, so a cancel cannot race a batch in flight.
    const started = await move(cur, { state: 'sending', startedAt: iso(nowMs) }, nowMs);
    if (!started) return;
    cur = started;
    await audit(tenantId, 'started', { orgId, campaignId, sendAs: cur.sendAs });
  }
  if (cur.kind === 'recipient-local') return runRecipientLocal(cur, leaseId, nowMs, clock);

  // A failed row keeps the campaign `sending` so the next pass retries it. For a bad
  // address that retry can never succeed, so once a pass sends nothing new and every
  // failure in it is a bad address, the schedule MAY be finished (the failures stay
  // counted on the campaign) instead of retrying them every minute. It is finished only
  // if every person still pending has a bad-address failure (checked below).
  let onlyBadAddressesLeft = false;
  for (let i = 0; i < batchesPerTick(); i++) {
    const now = await schedules.get(`${tenantId}::${campaignId}`);
    if (!now || now.state !== 'sending') return; // stopped ("Stop the rest") or moved by someone
    // Renew the lease before every batch; lost (expired and taken) = another instance runs it now.
    const renewed = await takeLease(now, leaseId, clock());
    if (!renewed) { log.info('email_schedule_lease_lost', { tenantId, campaignId }); return; }
    cur = renewed;
    const campaign = await getCampaign(tenantId, orgId, campaignId);
    if (!campaign) return refuse(cur, 'campaign_gone', 'The campaign was deleted.', nowMs);
    if (campaign.status === 'sent') break;
    // Only THIS pass's rows: another instance's pass of the same campaign writes rows too.
    const thisBatch: SendLog[] = [];
    let status: string | undefined;
    try {
      await assertSendAllowed(tenantId, orgId, campaign, false);
      const provider = await makeBrokeredCampaignProvider({ storage: hostExtStorage(), tenantId, orgId, actingUserId: cur.sendAs, purpose: 'marketing' });
      // Post-merge review of #7109 — the pin it was scheduled against goes in, so a first
      // pass with the approval gate OFF still sends the approved version, not the live one.
      status = (await sendCampaign(tenantId, orgId, campaignId, { provider, approvedPin: cur.pin, onSendLog: (row) => { thisBatch.push(row); } }))?.status;
    } catch (err) {
      const reason = err instanceof OpenwopError ? ((err.details as { reason?: string } | undefined)?.reason ?? err.code) : 'internal_error';
      // The warm-up cap: the rest goes on a later tick, exactly as for the button.
      if (reason === 'warmup_deferred') { log.info('email_schedule_warmup_deferred', { tenantId, campaignId }); return; }
      return refuse(cur, reason, err instanceof OpenwopError ? err.message : 'Something went wrong while sending.', nowMs);
    }
    const failures = thisBatch.filter((s) => s.status === 'failed' && !BAD_ADDRESS_ERRORS.has(s.error ?? '') && !IN_FLIGHT_ERRORS.has(s.error ?? ''));
    if (failures.length > 0) {
      const codes = [...new Set(failures.map((f) => f.error ?? 'unknown'))].slice(0, 3).join(', ');
      return refuse(cur, 'provider_failure', `The email provider failed for ${failures.length} ${failures.length === 1 ? 'person' : 'people'} (${codes}). Nothing is retried automatically, so nobody gets it twice.`, nowMs);
    }
    // Someone else is sending some of these people right now: look again next tick.
    if (thisBatch.some((s) => s.status === 'failed' && IN_FLIGHT_ERRORS.has(s.error ?? ''))) return;
    if (status === 'sent') break;
    if (!thisBatch.some((s) => s.status === 'sent') && thisBatch.some((s) => s.status === 'failed')) { onlyBadAddressesLeft = true; break; }
  }
  const end = await getCampaign(tenantId, orgId, campaignId);
  const last = await schedules.get(`${tenantId}::${campaignId}`);
  if (last?.state !== 'sending') return;
  let badLeft = 0;
  if (end?.status !== 'sent') {
    if (!onlyBadAddressesLeft) return;
    // Post-merge review of #7109 — "only bad addresses left" is a claim about EVERYONE still
    // pending, not about this pass: a person with no row (an unreadable consent store, or
    // queued behind 50 bad addresses) or any other failure means the send is NOT finished.
    const pending = await pendingCampaignRecipients(tenantId, orgId, campaignId);
    if (!pending) return refuse(last, 'campaign_gone', 'The campaign was deleted.', nowMs);
    const unfinished = pending.filter((p) => !(p.latest?.status === 'failed' && BAD_ADDRESS_ERRORS.has(p.latest.error ?? '')));
    if (unfinished.length > 0) {
      return refuse(last, 'recipients_unsent', `${unfinished.length} ${unfinished.length === 1 ? 'person has' : 'people have'} not been sent to yet and could not be reached by this pass (for example, their consent could not be read). Nobody already sent is sent again.`, nowMs);
    }
    badLeft = pending.length;
  }
  const done = await move(last, { state: 'done', finishedAt: iso(nowMs) }, nowMs);
  if (done) {
    await audit(tenantId, 'done', { orgId, campaignId });
    const s = end?.stats;
    const body = badLeft > 0
      ? `The scheduled email went out: ${s?.sent ?? 0} sent, ${s?.skipped ?? 0} skipped. ${badLeft} could not be sent (a bad, bounced or opted-out address).`
      : `The scheduled email went out: ${s?.sent ?? 0} sent, ${s?.skipped ?? 0} skipped, ${s?.failed ?? 0} failed.`;
    await tellAboutSchedule(done, 'Scheduled email sent', body, badLeft > 0 ? 'high' : 'normal');
  }
}

/**
 * ADR 1257 P2 — a `recipient-local` schedule, once started. Each batch sends only the
 * people whose own local time has come (`recipientDueAt`); the basis is stamped on each
 * send-log row. The guards are P1's, unchanged: the lease is renewed before every batch,
 * a provider failure holds it, an in-flight person waits for the next tick, the warm-up
 * cap defers. Two differences, both because the send spans a day:
 *  - a person whose latest row is a bad-address failure is not tried again on every tick
 *    (P1 finishes when only they are left; here others may still be hours away);
 *  - when nobody is due, the due index is told when the next person is (`nextAt`), so
 *    the sweep does not wake for this schedule every minute until then.
 * The send is done when the campaign is `sent`, or when everyone left has a bad-address
 * failure and nobody is still waiting for their time.
 */
async function runRecipientLocal(start: ScheduledSend, leaseId: string, nowMs: number, clock: () => number): Promise<void> {
  const { tenantId, orgId, campaignId } = start;
  let cur = start;
  const sched = { localDate: cur.localDate ?? '', localTime: cur.localTime ?? '', at: cur.at };
  const zone = await clientDefaultZone(tenantId, orgId);
  const badAddress = (p: { latest?: SendLog }): boolean => p.latest?.status === 'failed' && BAD_ADDRESS_ERRORS.has(p.latest.error ?? '');
  for (let i = 0; i < batchesPerTick(); i++) {
    const now = await schedules.get(`${tenantId}::${campaignId}`);
    if (!now || now.state !== 'sending') return;
    const renewed = await takeLease(now, leaseId, clock());
    if (!renewed) { log.info('email_schedule_lease_lost', { tenantId, campaignId }); return; }
    cur = renewed;
    const campaign = await getCampaign(tenantId, orgId, campaignId);
    if (!campaign) return refuse(cur, 'campaign_gone', 'The campaign was deleted.', nowMs);
    if (campaign.status === 'sent') break;
    const pending = await pendingCampaignRecipients(tenantId, orgId, campaignId);
    if (!pending) return refuse(cur, 'campaign_gone', 'The campaign was deleted.', nowMs);
    const tried = new Set(pending.filter(badAddress).map((p) => p.contactId));
    const at = clock();
    if (!pending.some((p) => !tried.has(p.contactId) && recipientDueAt(sched, p.contact, zone).dueAt <= at)) break;
    const thisBatch: SendLog[] = [];
    let status: string | undefined;
    try {
      await assertSendAllowed(tenantId, orgId, campaign, false);
      const provider = await makeBrokeredCampaignProvider({ storage: hostExtStorage(), tenantId, orgId, actingUserId: cur.sendAs, purpose: 'marketing' });
      status = (await sendCampaign(tenantId, orgId, campaignId, {
        provider, approvedPin: cur.pin, onSendLog: (row) => { thisBatch.push(row); },
        recipientTiming: (c) => {
          const d = recipientDueAt(sched, c, zone);
          return { due: !tried.has(c.contactId) && d.dueAt <= at, localBasis: d.basis, ...(d.zone ? { localZone: d.zone } : {}) };
        },
      }))?.status;
    } catch (err) {
      const reason = err instanceof OpenwopError ? ((err.details as { reason?: string } | undefined)?.reason ?? err.code) : 'internal_error';
      if (reason === 'warmup_deferred') { log.info('email_schedule_warmup_deferred', { tenantId, campaignId }); return; }
      return refuse(cur, reason, err instanceof OpenwopError ? err.message : 'Something went wrong while sending.', nowMs);
    }
    const failures = thisBatch.filter((s) => s.status === 'failed' && !BAD_ADDRESS_ERRORS.has(s.error ?? '') && !IN_FLIGHT_ERRORS.has(s.error ?? ''));
    if (failures.length > 0) {
      const codes = [...new Set(failures.map((f) => f.error ?? 'unknown'))].slice(0, 3).join(', ');
      return refuse(cur, 'provider_failure', `The email provider failed for ${failures.length} ${failures.length === 1 ? 'person' : 'people'} (${codes}). Nothing is retried automatically, so nobody gets it twice.`, nowMs);
    }
    if (thisBatch.some((s) => s.status === 'failed' && IN_FLIGHT_ERRORS.has(s.error ?? ''))) return;
    if (status === 'sent') break;
    // No row at all: the due people could not be decided this pass (an unreadable consent
    // store); the next tick tries again, exactly as P1 does.
    if (thisBatch.length === 0) return;
  }
  const end = await getCampaign(tenantId, orgId, campaignId);
  const last = await schedules.get(`${tenantId}::${campaignId}`);
  if (last?.state !== 'sending') return;
  let badLeft = 0;
  if (end?.status !== 'sent') {
    const pending = await pendingCampaignRecipients(tenantId, orgId, campaignId);
    if (!pending) return refuse(last, 'campaign_gone', 'The campaign was deleted.', nowMs);
    const at = clock();
    const waiting = pending.filter((p) => !badAddress(p)).map((p) => recipientDueAt(sched, p.contact, zone).dueAt);
    if (waiting.length > 0) {
      // Someone is still to be sent. If nobody is due yet, sleep until the first of them.
      const next = Math.min(...waiting);
      if (next > at) await dueIndex.put({ tenantId, campaignId, orgId, at: last.at, nextAt: iso(next) });
      return;
    }
    badLeft = pending.length;
  }
  const done = await move(last, { state: 'done', finishedAt: iso(nowMs) }, nowMs);
  if (done) {
    await audit(tenantId, 'done', { orgId, campaignId });
    const s = end?.stats;
    const body = badLeft > 0
      ? `The scheduled email went out: ${s?.sent ?? 0} sent, ${s?.skipped ?? 0} skipped. ${badLeft} could not be sent (a bad, bounced or opted-out address).`
      : `The scheduled email went out: ${s?.sent ?? 0} sent, ${s?.skipped ?? 0} skipped, ${s?.failed ?? 0} failed.`;
    await tellAboutSchedule(done, 'Scheduled email sent', body, badLeft > 0 ? 'high' : 'normal');
  }
}

/** One sweep pass (the test seam): every due schedule, each under its own lease. */
export async function processScheduledSends(nowMs: number = Date.now()): Promise<number> {
  let ran = 0;
  // ADR 1180 — a system sweep over every tenant's due rows pages the index
  // (`listByPrefixPage('')`) instead of loading it whole with `list()`. The cursor is
  // the last id READ, so a row a send deletes from the index mid-walk never stalls it.
  let afterId: string | undefined;
  for (;;) {
    const page = await dueIndex.listByPrefixPage('', { ...(afterId !== undefined ? { afterId } : {}), limit: DUE_PAGE_SIZE });
    for (const due of page.items) {
      if (Date.parse(due.nextAt ?? due.at) > nowMs) continue;
      try {
        if (await runScheduledSend(due.tenantId, due.campaignId, nowMs)) ran += 1;
      } catch (err) {
        log.warn('email_schedule_run_failed', { tenantId: due.tenantId, campaignId: due.campaignId, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (page.lastId === undefined) break;
    afterId = page.lastId;
  }
  return ran;
}

interface Daemon { stop: () => void }
let started: Daemon | null = null;

/** The boot witness: tests drive `processScheduledSends` directly, so a deleted start
 *  call would otherwise stay green (the `CMSLWF-7` lesson). */
export function isScheduledSendSweepRunning(): boolean { return started !== null; }

export function startScheduledSendSweep(): Daemon {
  if (started) return started;
  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try { await processScheduledSends(); } catch (err) {
      log.warn('email scheduled-send sweep tick error', { error: err instanceof Error ? err.message : String(err) });
    } finally { running = false; }
  };
  const timer = setInterval(() => void runUnderWorkerContract(tick, { job: 'email-scheduled-send-sweep' }), POLL_INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  log.info('email scheduled-send sweep started', { pollIntervalMs: POLL_INTERVAL_MS });
  started = { stop: () => { clearInterval(timer); started = null; } };
  return started;
}
