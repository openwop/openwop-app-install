/**
 * ADR 1257 P1 — scheduled email broadcasts (Campaign Studio LIF-02, user decision
 * 2026-12-19: "yes, with guards").
 *
 * An APPROVED campaign may be scheduled to send at a set UTC time. The minute
 * sweep (`scheduledSendSweep.ts`) then sends it in batches through the SAME path
 * as the Send button (`assertSendAllowed` → the scheduler's brokered connection →
 * `sendCampaign`); there is no second egress.
 *
 * The guards (ADR 1257 D2–D4):
 *  1. the `email.scheduled-sends` sub-toggle, off by default;
 *  2. an approved pin that is still the live pin (review is required to schedule
 *     even where the approval gate is off);
 *  3. a test send of THIS pin by the scheduler in the last 24 hours;
 *  4. 10 minutes to 30 days ahead; a sender and the ADR 1249 postal address set;
 *  5. cancel until the first batch, "Stop the rest" after it;
 *  6. any provider failure that is not a bad address HOLDS the schedule — it never
 *     retries on its own (no supported provider can drop a duplicate, LIF-06).
 *
 * CORRECTION to ADR 1257 D1 (recorded there): the schedule is its own row
 * (`email:schedule`), not a field on the campaign, because a send rewrites the
 * campaign row on every batch and a field there could be lost to a concurrent write.
 */
import { createHash } from 'node:crypto';
import { OpenwopError } from '../../types.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { zonedWallTimeToInstant, zonesFor } from '../../host/localClock.js';
import { clientDefaultZoneOf } from '../../host/clientDefaultZone.js';
import { resolveEffectiveAccess } from '../../host/accessControlService.js';
import { appendAudit } from '../../host/auditChainService.js';
import { getNotificationEmitter } from '../../notifications/emitter.js';
import { createLogger } from '../../observability/logger.js';
import {
  getCampaign, getEmailSettings, liveApprovalPin, pendingCampaignRecipients, samePin, registerDraftReturnHook,
  type Campaign, type CampaignApprovalPin, type LocalSendBasis,
} from './emailService.js';
import type { Contact } from '../crm/contactsService.js';

const log = createLogger('features.email.scheduled');

export const SCHEDULED_SENDS_TOGGLE = 'email.scheduled-sends';
export const SCHEDULE_MIN_LEAD_MS = 10 * 60_000;
export const SCHEDULE_MAX_LEAD_MS = 30 * 24 * 3_600_000;
export const TEST_SEND_MAX_AGE_MS = 24 * 3_600_000;

export type ScheduleState = 'scheduled' | 'sending' | 'held' | 'done' | 'cancelled';

export interface ScheduledSend {
  tenantId: string;
  orgId: string;
  campaignId: string;
  /** `at`: everyone at one UTC instant. `recipient-local` (P2): each recipient at
   *  `localDate localTime` on their own wall clock. */
  kind: 'at' | 'recipient-local';
  /** UTC ISO instant the first batch may go. For `recipient-local`, the earliest moment
   *  any recipient's local time came round when it was scheduled, and the time a
   *  recipient with no known zone is sent at. */
  at: string;
  /** ADR 1257 P2 — `recipient-local` only: the wall-clock date and time. */
  localDate?: string;
  localTime?: string;
  /** The member whose brokered connection sends it (the scheduler, or whoever resumed it). */
  sendAs: string;
  scheduledBy: string;
  scheduledAt: string;
  /** The approved pin the schedule was made against. Any move cancels it. */
  pin: CampaignApprovalPin;
  testSendAt: string;
  state: ScheduleState;
  startedAt?: string;
  heldAt?: string;
  /** A short code: `provider_failure`, `sending_paused`, `campaign_paused`, `scheduler_lost_access`, `stopped`, … */
  heldReason?: string;
  heldDetail?: string;
  finishedAt?: string;
  /** Post-merge review of #7109 — the sweep's lease: one instance runs this schedule until
   *  `leaseUntil`, renewed before every batch. Another instance skips it meanwhile. */
  leaseUntil?: string;
  leaseId?: string;
  updatedAt: string;
}

const scheduleKey = (tenantId: string, campaignId: string): string => `${tenantId}::${campaignId}`;
export const schedules = new DurableCollection<ScheduledSend>('email:schedule', (s) => scheduleKey(s.tenantId, s.campaignId), undefined, (s) => s.tenantId);
declareCollection('email:schedule', { // ADR 1257 D1 (corrected)
  owner: 'email', description: 'The schedule of one approved email campaign: when it sends, the approved pin, who scheduled it and whose connection sends it, and its state', tenantKey: 'indexed', pii: ['scheduledBy', 'sendAs'], erasure: 'eraser', eraser: 'eraseScheduleSubject', retention: { kind: 'permanent', reason: 'kept with the campaign it schedules' },
  // ADR 1182 P5 — mirrors `ScheduledSend`.
  schema: {
    type: 'object', required: ['tenantId', 'orgId', 'campaignId', 'kind', 'at', 'sendAs', 'scheduledBy', 'scheduledAt', 'pin', 'testSendAt', 'state', 'updatedAt'], additionalProperties: false,
    properties: {
      tenantId: { type: 'string', minLength: 1 }, orgId: { type: 'string', minLength: 1 }, campaignId: { type: 'string', minLength: 1 }, kind: { enum: ['at', 'recipient-local'] }, at: { type: 'string', minLength: 1 }, localDate: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }, localTime: { type: 'string', pattern: '^\\d{2}:\\d{2}$' }, sendAs: { type: 'string', minLength: 1 }, scheduledBy: { type: 'string', minLength: 1 }, scheduledAt: { type: 'string', minLength: 1 },
      pin: {
        type: 'object', required: ['templateId', 'templateVersion', 'contentHash', 'senderAddress', 'audienceHash'],
        properties: { templateId: { type: 'string' }, templateVersion: { type: 'number' }, contentHash: { type: 'string' }, senderAddress: { type: 'string' }, audienceHash: { type: 'string' } },
      },
      testSendAt: { type: 'string', minLength: 1 }, state: { enum: ['scheduled', 'sending', 'held', 'done', 'cancelled'] },
      startedAt: { type: 'string' }, heldAt: { type: 'string' }, heldReason: { type: 'string' }, heldDetail: { type: 'string' }, finishedAt: { type: 'string' }, leaseUntil: { type: 'string' }, leaseId: { type: 'string' }, updatedAt: { type: 'string', minLength: 1 },
    },
  },
});
declarePiiFields('email:schedule', ['scheduledBy', 'sendAs'], { maskGloballyByFieldName: false });

/** The due index the sweep reads (D4: never a scan of every campaign). One row per
 *  ACTIVE schedule (scheduled, sending); removed when it ends or is held. */
interface DueRow { tenantId: string; campaignId: string; orgId: string; at: string;
  /** ADR 1257 P2 — a recipient-local send part-way: when the next person's local time comes.
   *  The sweep skips the row until then instead of waking for it every minute. */
  nextAt?: string }
const dueKey = (tenantId: string, campaignId: string): string => `${tenantId}::${campaignId}`;
export const dueIndex = new DurableCollection<DueRow>('email:scheduled', (r) => dueKey(r.tenantId, r.campaignId), undefined, (r) => r.tenantId);
declareCollection('email:scheduled', { // ADR 1257 D4
  owner: 'email', description: 'The index of active email schedules the minute sweep reads: tenant, org, campaign and due time', tenantKey: 'indexed', pii: [], erasure: 'not-subject-keyed', retention: { kind: 'permanent', reason: 'removed when its schedule ends' },
  // ADR 1182 P5 — mirrors `DueRow`.
  schema: {
    type: 'object', required: ['tenantId', 'campaignId', 'orgId', 'at'], additionalProperties: false,
    properties: { tenantId: { type: 'string', minLength: 1 }, campaignId: { type: 'string', minLength: 1 }, orgId: { type: 'string', minLength: 1 }, at: { type: 'string', minLength: 1 }, nextAt: { type: 'string', minLength: 1 } },
  },
});

/** D2 guard 3 — a test send of one pin by one member. */
interface TestSendRecord { tenantId: string; orgId: string; campaignId: string; by: string; at: string; pinHash: string }
const testSendKey = (tenantId: string, campaignId: string, by: string): string => `${tenantId}::${campaignId}::${by}`;
const testSends = new DurableCollection<TestSendRecord>('email:test-send', (r) => testSendKey(r.tenantId, r.campaignId, r.by), undefined, (r) => r.tenantId);
declareCollection('email:test-send', { // ADR 1257 D2
  owner: 'email', description: 'The last test send of a campaign by one member: who, when, and the hash of the approval pin it showed', tenantKey: 'indexed', pii: ['by'], erasure: 'eraser', eraser: 'eraseScheduleSubject', retention: { kind: 'permanent', reason: 'one row per member and campaign, overwritten; deleted on the member’s erasure' },
  // ADR 1182 P5 — mirrors `TestSendRecord`.
  schema: {
    type: 'object', required: ['tenantId', 'orgId', 'campaignId', 'by', 'at', 'pinHash'], additionalProperties: false,
    properties: { tenantId: { type: 'string', minLength: 1 }, orgId: { type: 'string', minLength: 1 }, campaignId: { type: 'string', minLength: 1 }, by: { type: 'string', minLength: 1 }, at: { type: 'string', minLength: 1 }, pinHash: { type: 'string', minLength: 1 } },
  },
});
declarePiiFields('email:test-send', ['by'], { maskGloballyByFieldName: false });

export function pinHash(pin: CampaignApprovalPin): string {
  return createHash('sha256').update(JSON.stringify([pin.templateId, pin.templateVersion, pin.contentHash, pin.senderAddress, pin.audienceHash])).digest('hex');
}

/** D2 guard 1 — the capability sub-toggle, AND-ed with `email`. An unreadable store
 *  is OFF: this toggle ENABLES an unattended send, so it fails closed. */
export async function scheduledSendsOn(tenantId: string): Promise<boolean> {
  return (await scheduledSendsState(tenantId)) === 'on';
}

/** Post-merge review of #7109 — the same read, telling an unreadable store apart from OFF.
 *  The sweep must not CANCEL a schedule because one read failed: it skips the tick. */
export async function scheduledSendsState(tenantId: string): Promise<'on' | 'off' | 'unreadable'> {
  try {
    const [parent, sub] = await Promise.all([resolveOne('email', { tenantId }), resolveOne(SCHEDULED_SENDS_TOGGLE, { tenantId })]);
    return parent?.enabled === true && sub?.enabled === true ? 'on' : 'off';
  } catch (e) {
    log.warn('email_scheduled_sends_toggle_unreadable', { tenantId, error: e instanceof Error ? e.message : String(e) });
    return 'unreadable';
  }
}

/** Called by the test-send route after the provider accepted the test. Records the
 *  pin the tester saw; never touches the campaign, its ledger or its stats. */
export async function recordTestSend(tenantId: string, orgId: string, campaignId: string, by: string, nowMs = Date.now()): Promise<void> {
  const campaign = await getCampaign(tenantId, orgId, campaignId);
  if (!campaign) return;
  const pin = await liveApprovalPin(tenantId, orgId, campaign);
  if (!pin) return;
  await testSends.put({ tenantId, orgId, campaignId, by, at: new Date(nowMs).toISOString(), pinHash: pinHash(pin) });
}

export async function getSchedule(tenantId: string, orgId: string, campaignId: string): Promise<ScheduledSend | null> {
  const s = await schedules.get(scheduleKey(tenantId, campaignId));
  return s && s.tenantId === tenantId && s.orgId === orgId ? s : null;
}

/** What the Email page shows of a schedule (D5): never the pin or the member ids. */
export interface ScheduleSummary { state: ScheduleState; kind: ScheduledSend['kind']; at: string; localDate?: string; localTime?: string; clientZone?: string; scheduledAt: string; startedAt?: string; heldReason?: string; heldDetail?: string; finishedAt?: string }
export const summarize = (s: ScheduledSend, clientZone?: string): ScheduleSummary => ({
  state: s.state, kind: s.kind, at: s.at, scheduledAt: s.scheduledAt,
  ...(s.localDate ? { localDate: s.localDate } : {}), ...(s.localTime ? { localTime: s.localTime } : {}),
  ...(s.kind === 'recipient-local' && clientZone ? { clientZone } : {}),
  ...(s.startedAt ? { startedAt: s.startedAt } : {}), ...(s.heldReason ? { heldReason: s.heldReason } : {}),
  ...(s.heldDetail ? { heldDetail: s.heldDetail } : {}), ...(s.finishedAt ? { finishedAt: s.finishedAt } : {}),
});

/** One client's schedules, for the campaign list. */
export async function schedulesForOrg(tenantId: string, orgId: string): Promise<Map<string, ScheduleSummary>> {
  const out = new Map<string, ScheduleSummary>();
  const rows = (await schedules.listForTenantIndexed(tenantId)).filter((s) => s.tenantId === tenantId && s.orgId === orgId);
  // The client's zone is shown beside a recipient-local schedule (D5); read once, best effort.
  const zone = rows.some((s) => s.kind === 'recipient-local') ? await clientDefaultZone(tenantId, orgId).catch(() => undefined) : undefined;
  for (const s of rows) out.set(s.campaignId, summarize(s, zone));
  return out;
}

/** What scheduling still needs, for the dialog (D5) and the refusal (D2). Ordered;
 *  the first unmet one is the refusal reason. */
export interface ScheduleReadiness {
  toggle: boolean;
  approved: boolean;
  testSend: boolean;
  sender: boolean;
  postalAddress: boolean;
}

async function approvedPinOf(tenantId: string, orgId: string, campaign: Campaign): Promise<CampaignApprovalPin | null> {
  if (campaign.status !== 'approved' || campaign.review?.outcome !== 'approved') return null;
  // A review opened on a SENT campaign authorises a resend; a schedule is for a first send only.
  if (campaign.review.fromStatus === 'sent') return null;
  const live = await liveApprovalPin(tenantId, orgId, campaign);
  return samePin(live, campaign.review.pin) ? campaign.review.pin : null;
}

export async function scheduleReadiness(tenantId: string, orgId: string, campaign: Campaign, member: string, nowMs = Date.now()): Promise<ScheduleReadiness> {
  const pin = await approvedPinOf(tenantId, orgId, campaign);
  const test = await testSends.get(testSendKey(tenantId, campaign.campaignId, member));
  const settings = await getEmailSettings(tenantId, orgId);
  return {
    toggle: await scheduledSendsOn(tenantId),
    approved: pin !== null,
    testSend: !!pin && !!test && test.tenantId === tenantId && test.pinHash === pinHash(pin) && nowMs - Date.parse(test.at) <= TEST_SEND_MAX_AGE_MS && Date.parse(test.at) <= nowMs,
    sender: !!settings?.senderAddress?.trim(),
    postalAddress: !!settings?.postalAddress?.trim(),
  };
}

const REFUSAL: Array<[keyof ScheduleReadiness, string, string]> = [
  ['toggle', 'schedule_off', 'Scheduled sends are off for this workspace.'],
  ['approved', 'not_approved', 'Only an approved campaign, unchanged since it was approved, can be scheduled. Submit it for review.'],
  ['testSend', 'test_send_required', 'Send yourself a test of this approved version first (within the last 24 hours).'],
  ['sender', 'sender_missing', 'Set the sender address in Email settings first.'],
  ['postalAddress', 'postal_address_missing', 'Add the postal address in Email settings first. Marketing email must carry it.'],
];

function firstRefusal(r: ScheduleReadiness, campaignId: string): OpenwopError | null {
  for (const [k, reason, message] of REFUSAL) if (!r[k]) return new OpenwopError('conflict', message, 409, { reason, campaignId });
  return null;
}

async function audit(tenantId: string, kind: string, payload: Record<string, unknown>): Promise<void> {
  try { await appendAudit(tenantId, `email.schedule.${kind}`, payload); } catch (e) { log.warn('email_schedule_audit_failed', { kind, error: e instanceof Error ? e.message : String(e) }); }
}

/** ADR 1257 P2 — the client's default zone (ADR 0955 D4 send policy), if it has one,
 *  through the host seam the journeys feature fills (`host/clientDefaultZone.ts`). */
export async function clientDefaultZone(tenantId: string, orgId: string): Promise<string | undefined> {
  return clientDefaultZoneOf(tenantId, orgId);
}

/** ADR 1257 P2 — when one recipient of a `recipient-local` schedule is due, and why.
 *
 * The zone is ADR 0955's `zonesFor` order: the contact's own zone, else the client's
 * default, else the phone country. A phone country names ONE zone only when it has one
 * (+44, +81, …); one with several (+1, +61, …) is not a known zone. With no known zone
 * the recipient is sent at the schedule's own `at`, as D4 says. Pure. */
export function recipientDueAt(
  sched: { localDate: string; localTime: string; at: string },
  contact: Pick<Contact, 'customFields' | 'phone'>,
  defaultTimezone?: string,
): { dueAt: number; basis: LocalSendBasis; zone?: string } {
  const res = zonesFor({ contactTimezone: contact.customFields?.timezone, ...(defaultTimezone ? { defaultTimezone } : {}), ...(contact.phone ? { phone: contact.phone } : {}) });
  const zone = res.zones.length === 1 && res.basis !== 'unknown' ? res.zones[0]! : null;
  const t = zone ? zonedWallTimeToInstant(sched.localDate, sched.localTime, zone) : null;
  if (!zone || t === null || res.basis === 'unknown') return { dueAt: Date.parse(sched.at), basis: 'schedule_at' };
  return { dueAt: t, basis: res.basis, zone };
}

type ParsedRequest = { kind: 'at'; atMs: number } | { kind: 'recipient-local'; localDate: string; localTime: string };

/** The shape of a schedule request, checked before anything is read. */
function parseScheduleRequest(req: ScheduleRequest): ParsedRequest {
  const kind = req.kind ?? 'at';
  if (kind === 'at') {
    const atRaw = req.at;
    if (req.localDate !== undefined || req.localTime !== undefined) throw new OpenwopError('validation_error', '`localDate` and `localTime` go with `kind: "recipient-local"`.', 400, { field: 'kind' });
    if (typeof atRaw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(atRaw) || !Number.isFinite(Date.parse(atRaw))) {
      throw new OpenwopError('validation_error', '`at` must be a UTC time like 2027-01-05T14:00:00Z.', 400, { field: 'at' });
    }
    return { kind, atMs: Date.parse(atRaw) };
  }
  if (kind !== 'recipient-local') throw new OpenwopError('validation_error', '`kind` must be "at" or "recipient-local".', 400, { field: 'kind' });
  if (req.at !== undefined) throw new OpenwopError('validation_error', 'A recipient-local schedule takes `localDate` and `localTime`, not `at`.', 400, { field: 'at' });
  const { localDate, localTime } = req;
  if (typeof localDate !== 'string' || typeof localTime !== 'string' || zonedWallTimeToInstant(localDate, localTime, 'UTC') === null) {
    throw new OpenwopError('validation_error', '`localDate` must be like 2027-01-05 and `localTime` like 09:00.', 400, { field: typeof localDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(localDate) ? 'localTime' : 'localDate' });
  }
  return { kind, localDate, localTime };
}

/** The send time a schedule asks for: `at` as given, or (P2) the earliest moment any
 *  current recipient's local time comes round. */
async function requestedTime(tenantId: string, orgId: string, campaignId: string, req: ParsedRequest): Promise<{ kind: ScheduledSend['kind']; atMs: number; localDate?: string; localTime?: string }> {
  if (req.kind === 'at') return req;
  const { kind, localDate, localTime } = req;
  const zone = await clientDefaultZone(tenantId, orgId);
  const candidates: number[] = [];
  if (zone) { const t = zonedWallTimeToInstant(localDate, localTime, zone); if (t !== null) candidates.push(t); }
  for (const p of (await pendingCampaignRecipients(tenantId, orgId, campaignId)) ?? []) {
    const d = recipientDueAt({ localDate, localTime, at: new Date(0).toISOString() }, p.contact, zone);
    if (d.basis !== 'schedule_at') candidates.push(d.dueAt);
  }
  // No recipient's zone is known and the client has no default zone: there is no local
  // time to send at. Refused rather than guessed (a set time says the same thing honestly).
  if (candidates.length === 0) throw new OpenwopError('conflict', 'No recipient’s time zone is known and this client has no default time zone. Set the client’s time zone, or schedule it at a set time.', 409, { reason: 'timezone_unknown', campaignId });
  return { kind, atMs: Math.min(...candidates), localDate, localTime };
}

/** The body of POST …/schedule. */
export interface ScheduleRequest { kind?: unknown; at?: unknown; localDate?: unknown; localTime?: unknown }

/** POST …/schedule — D1/D2. One schedule per campaign; a second is refused. */
export async function scheduleCampaign(tenantId: string, orgId: string, campaignId: string, member: string, request: ScheduleRequest, nowMs = Date.now()): Promise<ScheduledSend> {
  const campaign = await getCampaign(tenantId, orgId, campaignId);
  if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId });
  const parsed = parseScheduleRequest(request);
  const refusal = firstRefusal(await scheduleReadiness(tenantId, orgId, campaign, member, nowMs), campaignId);
  if (refusal) throw refusal;
  const when = await requestedTime(tenantId, orgId, campaignId, parsed);
  const atMs = when.atMs;
  if (atMs - nowMs < SCHEDULE_MIN_LEAD_MS) throw new OpenwopError('conflict', 'Pick a time at least 10 minutes from now.', 409, { reason: 'schedule_too_soon', campaignId });
  if (atMs - nowMs > SCHEDULE_MAX_LEAD_MS) throw new OpenwopError('conflict', 'Pick a time within the next 30 days.', 409, { reason: 'schedule_too_far', campaignId });
  const existing = await getSchedule(tenantId, orgId, campaignId);
  if (existing && (existing.state === 'scheduled' || existing.state === 'sending' || existing.state === 'held')) {
    throw new OpenwopError('conflict', 'This campaign already has a schedule. Cancel it first.', 409, { reason: 'already_scheduled', campaignId, state: existing.state });
  }
  const pin = campaign.review!.pin;
  const test = (await testSends.get(testSendKey(tenantId, campaignId, member)))!;
  const now = new Date(nowMs).toISOString();
  const at = new Date(atMs).toISOString();
  const row: ScheduledSend = {
    tenantId, orgId, campaignId, kind: when.kind, at, ...(when.localDate ? { localDate: when.localDate, localTime: when.localTime } : {}), sendAs: member, scheduledBy: member, scheduledAt: now,
    pin, testSendAt: test.at, state: 'scheduled', updatedAt: now,
  };
  if (existing) {
    if (!(await schedules.compareAndSwap(existing, row))) throw new OpenwopError('conflict', 'The schedule changed; reload it.', 409, { reason: 'schedule_changed', campaignId });
  } else if (!(await schedules.putIfAbsent(row))) {
    throw new OpenwopError('conflict', 'This campaign already has a schedule. Cancel it first.', 409, { reason: 'already_scheduled', campaignId });
  }
  await dueIndex.put({ tenantId, campaignId, orgId, at });
  await audit(tenantId, 'created', { orgId, campaignId, kind: when.kind, at, ...(when.localDate ? { localDate: when.localDate, localTime: when.localTime } : {}), by: member, pinHash: pinHash(pin) });
  return row;
}

async function moveSchedule(cur: ScheduledSend, next: Partial<ScheduledSend>, nowMs: number): Promise<ScheduledSend | null> {
  const row: ScheduledSend = { ...cur, ...next, updatedAt: new Date(nowMs).toISOString() };
  if (!(await schedules.compareAndSwap(cur, row))) return null;
  if (row.state === 'scheduled' || row.state === 'sending') await dueIndex.put({ tenantId: row.tenantId, campaignId: row.campaignId, orgId: row.orgId, at: row.at });
  else await dueIndex.delete(dueKey(row.tenantId, row.campaignId));
  return row;
}

/** DELETE …/schedule — D3: only before the first batch claimed its slot. */
export async function cancelSchedule(tenantId: string, orgId: string, campaignId: string, member: string, nowMs = Date.now()): Promise<ScheduledSend> {
  const cur = await getSchedule(tenantId, orgId, campaignId);
  if (cur && (cur.state === 'sending' || (cur.state === 'held' && cur.startedAt))) {
    throw new OpenwopError('conflict', 'Sending has started, so this schedule cannot be cancelled. Use “Stop the rest”; people already sent stay sent.', 409, { reason: 'schedule_started', campaignId, state: cur.state });
  }
  if (!cur || (cur.state !== 'scheduled' && cur.state !== 'held')) throw new OpenwopError('not_found', 'This campaign has no schedule to cancel.', 404, { campaignId });
  const moved = await moveSchedule(cur, { state: 'cancelled', finishedAt: new Date(nowMs).toISOString() }, nowMs);
  if (!moved) throw new OpenwopError('conflict', 'The schedule changed; reload it.', 409, { reason: 'schedule_changed', campaignId });
  await audit(tenantId, 'cancelled', { orgId, campaignId, by: member });
  return moved;
}

/** POST …/schedule/hold — D3 "Stop the rest": no further batch; those sent stay sent. */
export async function holdSchedule(tenantId: string, orgId: string, campaignId: string, member: string, nowMs = Date.now()): Promise<ScheduledSend> {
  const cur = await getSchedule(tenantId, orgId, campaignId);
  if (!cur || cur.state !== 'sending') throw new OpenwopError('conflict', 'Only a schedule that is sending can be stopped.', 409, { reason: 'not_sending', campaignId, state: cur?.state ?? null });
  const moved = await moveSchedule(cur, { state: 'held', heldAt: new Date(nowMs).toISOString(), heldReason: 'stopped' }, nowMs);
  if (!moved) throw new OpenwopError('conflict', 'The schedule changed; reload it.', 409, { reason: 'schedule_changed', campaignId });
  await audit(tenantId, 'stopped', { orgId, campaignId, by: member });
  return moved;
}

/** POST …/schedule/resume — D4: a person resumes a held schedule. It re-checks the
 *  toggle, the sender and the postal address, and, for one that never started, the
 *  approval and a fresh test send by the person resuming. The person resuming
 *  becomes the one whose connection sends the rest. */
export async function resumeSchedule(tenantId: string, orgId: string, campaignId: string, member: string, nowMs = Date.now()): Promise<ScheduledSend> {
  const cur = await getSchedule(tenantId, orgId, campaignId);
  if (!cur || cur.state !== 'held') throw new OpenwopError('conflict', 'Only a stopped schedule can be resumed.', 409, { reason: 'not_held', campaignId, state: cur?.state ?? null });
  const campaign = await getCampaign(tenantId, orgId, campaignId);
  if (!campaign) throw new OpenwopError('not_found', 'Campaign not found.', 404, { campaignId });
  const r = await scheduleReadiness(tenantId, orgId, campaign, member, nowMs);
  const started = !!cur.startedAt && campaign.status === 'sending';
  // Part-way through, the campaign is `sending` on its frozen send pin: approval and
  // test send were proven for the first batch and cannot be re-proven now.
  const need: ScheduleReadiness = started ? { ...r, approved: true, testSend: true } : r;
  const refusal = firstRefusal(need, campaignId);
  if (refusal) throw refusal;
  if (!started && !samePin(cur.pin, campaign.review?.pin)) throw new OpenwopError('conflict', 'The campaign changed since it was scheduled. Schedule it again.', 409, { reason: 'not_approved', campaignId });
  const at = started ? cur.at : new Date(Math.max(Date.parse(cur.at), nowMs)).toISOString();
  const moved = await moveSchedule(cur, { state: started ? 'sending' : 'scheduled', at, sendAs: member, heldAt: undefined, heldReason: undefined, heldDetail: undefined }, nowMs);
  if (!moved) throw new OpenwopError('conflict', 'The schedule changed; reload it.', 409, { reason: 'schedule_changed', campaignId });
  await audit(tenantId, 'resumed', { orgId, campaignId, by: member });
  return moved;
}

/** Tell the scheduler (and whoever sends it now) and the client's admins. Never throws. */
export async function tellAboutSchedule(row: ScheduledSend, title: string, message: string, priority: 'normal' | 'high'): Promise<void> {
  const told = new Set<string>();
  const people = [row.scheduledBy, row.sendAs];
  try {
    const { listMembers } = await import('../../host/accessControlService.js');
    for (const m of await listMembers(row.tenantId, row.orgId)) if (m.roles.includes('admin') || m.roles.includes('owner')) { if (m.subject) people.push(m.subject); }
  } catch { /* the admins are a courtesy; the scheduler is still told */ }
  for (const person of people) {
    if (!person || person === ERASED_USER_REF || told.has(person)) continue;
    told.add(person);
    try {
      const access = await resolveEffectiveAccess(row.tenantId, { subject: person, orgId: row.orgId });
      if (!access.scopes.includes('workspace:read')) continue;
      await getNotificationEmitter().emit({
        tenantId: row.tenantId, recipientUserId: person, type: 'email.schedule', priority, title, message,
        actionUrl: `/email?org=${encodeURIComponent(row.orgId)}`, metadata: { campaignId: row.campaignId, state: row.state, ...(row.heldReason ? { reason: row.heldReason } : {}) },
      });
    } catch (e) {
      log.warn('email_schedule_notify_failed', { tenantId: row.tenantId, campaignId: row.campaignId, error: e instanceof Error ? e.message : String(e) });
    }
  }
}

/** D2 — an edit that moves the pin returns the campaign to draft; a schedule that
 *  has not started is cancelled with it, and the scheduler is told. Re-approval
 *  does not restore it. */
registerDraftReturnHook(async (tenantId, orgId, campaignId, why) => {
  const cur = await getSchedule(tenantId, orgId, campaignId);
  if (!cur || (cur.state !== 'scheduled' && !(cur.state === 'held' && !cur.startedAt))) return;
  const now = Date.now();
  const moved = await moveSchedule(cur, { state: 'cancelled', finishedAt: new Date(now).toISOString(), heldReason: 'campaign_changed', heldDetail: why }, now);
  if (!moved) return;
  await audit(tenantId, 'cancelled', { orgId, campaignId, by: 'system', reason: 'campaign_changed' });
  await tellAboutSchedule(moved, 'Schedule cancelled: the email changed', `The scheduled send was cancelled because the email changed after it was approved (${why}). Approve it again, then schedule it again.`, 'high');
});

/** Census — the scheduler's and sender's ids on schedules become the erased-user
 *  tombstone; the row stays (a schedule is the org's, and an erased sender is refused
 *  at fire time, `scheduler_lost_access`). The member's test-send records are deleted. */
export async function eraseScheduleSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 };
  const { forms } = subjectKeyForms(subjectKey);
  const a = await tombstoneSubjectFields(schedules, (r) => scheduleKey(r.tenantId, r.campaignId), tenantId, forms, ['scheduledBy', 'sendAs']);
  // A test-send record is keyed by its member and only matters for 24 hours, so it is
  // deleted, not rewritten (a rewritten `by` would no longer match its own key).
  let b = 0;
  for (const r of await testSends.listForTenantIndexed(tenantId)) {
    if (r.tenantId === tenantId && forms.has(r.by) && await testSends.delete(testSendKey(r.tenantId, r.campaignId, r.by))) b += 1;
  }
  return { rowsTouched: a + b };
}
registerSubjectEraser(eraseScheduleSubject);

async function exportScheduleSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const scheduled = (await schedules.listForTenantIndexed(tenantId))
    .filter((s) => s.tenantId === tenantId && (forms.has(s.scheduledBy) || forms.has(s.sendAs)))
    .map((s) => ({ orgId: s.orgId, campaignId: s.campaignId, kind: s.kind, at: s.at, ...(s.localDate ? { localDate: s.localDate, localTime: s.localTime } : {}), state: s.state, scheduledAt: s.scheduledAt }));
  const tests = (await testSends.listForTenantIndexed(tenantId))
    .filter((t) => t.tenantId === tenantId && forms.has(t.by))
    .map((t) => ({ orgId: t.orgId, campaignId: t.campaignId, at: t.at }));
  return { ...(scheduled.length ? { emailSchedules: scheduled } : {}), ...(tests.length ? { emailTestSends: tests } : {}) };
}
registerSubjectExporter(exportScheduleSubject, { mirrors: ['eraseScheduleSubject'] });

/** ADR 1227 P5 (PRV-7) — the schedule of each approved campaign. Through the tenant index, tenant re-checked on
 *  every row. Read only. */
export async function exportEmailSchedules(tenantId: string): Promise<ScheduledSend[]> {
  if (!tenantId) return [];
  return (await schedules.listForTenantIndexed(tenantId)).filter((r) => r.tenantId === tenantId);
}
