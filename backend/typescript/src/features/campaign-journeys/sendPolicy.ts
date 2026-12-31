/**
 * ADR 0955 D4 — per-client send windows (quiet hours for marketing), and the pure function
 * that finds the next instant a journey may send.
 *
 * A window is evaluated in the RECIPIENT's time zone. The zone comes from, in order: the
 * contact's `timezone` custom field (an IANA zone), the client's `defaultTimezone`, then the
 * phone number's country. When the source is a country with several zones (+1 is six US
 * zones), the window is the INTERSECTION across them — the conservative choice: a send lands
 * inside the window wherever in that country the person is. No usable source is
 * `timezone_unknown`, a typed refusal the operator fixes by setting a default; it is never a
 * guess.
 *
 * Defaults are conservative and operator-editable (ADR 0955 Q2): SMS 09:00–20:00 local
 * (inside TCPA's 08:00–21:00), email unrestricted. This is configuration, not legal advice.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { isValidTimeZone, localClock, parseClockTime } from '../../host/localClock.js';
import { registerClientDefaultZoneReader } from '../../host/clientDefaultZone.js';
import { isWorkspaceRootPair } from '../../host/accessControlService.js';
import { declarePiiFields } from '../../host/dataClassification.js';
import { tombstoneSubjectFields } from '../../host/subjectFieldTombstone.js';
import { subjectKeyForms, ERASED_USER_REF } from '../../host/subjectErasureRedaction.js';
import type { SubjectEraseReport } from '../../host/subjectErasure.js';
import type { SubjectExportSections } from '../../host/subjectExport.js';

export type WindowChannel = 'email' | 'sms';
export interface SendWindow { start: string; end: string }

export interface ChannelSendPolicy {
  /** `${tenantId}::${orgId}` (`''` = the workspace itself). */
  key: string;
  tenantId: string;
  orgId: string;
  defaultTimezone?: string;
  windows: Partial<Record<WindowChannel, SendWindow>>;
  updatedBy: string;
  updatedAt: string;
}

export const DEFAULT_WINDOWS: Readonly<Partial<Record<WindowChannel, SendWindow>>> = Object.freeze({ sms: { start: '09:00', end: '20:00' } });

const policies = new DurableCollection<ChannelSendPolicy>('campaign-journeys:send-policy', (p) => p.key, undefined, (p) => p.tenantId);
declareCollection('campaign-journeys:send-policy', { // ADR 1169 P2
  owner: 'campaign-journeys', description: 'The send windows of a client org per channel, with a default time zone and the last editor', tenantKey: 'indexed', pii: ['updatedBy'], erasure: 'eraser', eraser: 'eraseJourneySendPolicySubject', retention: { kind: 'permanent', reason: 'one row per org, overwritten in place and never deleted' },
});
const keyOf = (tenantId: string, orgId: string): string => `${tenantId}::${orgId}`;
// Census wave F — `updatedBy` is the member who last saved the policy.
declarePiiFields('campaign-journeys:send-policy', ['updatedBy'], { maskGloballyByFieldName: false });

/**
 * Census wave F (user decision 2026-11-27) — the DSAR eraser for send policies. A
 * policy keeps protecting a client's recipients (quiet hours) after its editor
 * leaves, so the row is KEPT and `updatedBy` becomes the erased-user tombstone.
 * Separate from `eraseJourneyEnrollmentSubject`, which answers only CRM contact
 * keys: this one answers member keys. Tenant-scoped; a fresh-read CAS, retried,
 * and a row that keeps losing throws rather than keeping the id.
 */
export async function eraseJourneySendPolicySubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey || subjectKey === ERASED_USER_REF) return { rowsTouched: 0 }; // never an unscoped sweep
  const { forms } = subjectKeyForms(subjectKey);
  return { rowsTouched: await tombstoneSubjectFields(policies, (p) => p.key, tenantId, forms, ['updatedBy']) };
}

/** ADR 1170 — the access-export mirror of `eraseJourneySendPolicySubject`: the send
 *  policies this member last saved (which org, when). Read only. */
export async function exportJourneySendPolicySubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const { forms } = subjectKeyForms(subjectKey);
  const rows = (await policies.listForTenantIndexed(tenantId))
    .filter((p) => p.tenantId === tenantId && forms.has(p.updatedBy))
    .map((p) => ({ orgId: p.orgId, updatedAt: p.updatedAt }));
  return rows.length ? { journeySendPoliciesSaved: rows } : {};
}

/** The stored policy, or the conservative default (never null: every send has a window). */
export async function getSendPolicy(tenantId: string, orgId: string): Promise<Omit<ChannelSendPolicy, 'key' | 'updatedBy' | 'updatedAt'> & { stored: boolean }> {
  const row = await policies.get(keyOf(tenantId, orgId));
  if (row && row.tenantId === tenantId && row.orgId === orgId) {
    return { tenantId, orgId, ...(row.defaultTimezone ? { defaultTimezone: row.defaultTimezone } : {}), windows: row.windows, stored: true };
  }
  return { tenantId, orgId, windows: { ...DEFAULT_WINDOWS }, stored: false };
}

function validWindow(w: unknown, field: string): SendWindow {
  const o = (w ?? {}) as Record<string, unknown>;
  const start = parseClockTime(o.start);
  const end = parseClockTime(o.end);
  if (start === null || end === null || start >= end || start % 5 !== 0 || end % 5 !== 0) {
    throw new OpenwopError('validation_error', `\`${field}\` needs start < end, "HH:MM" on a 5-minute boundary, within one day.`, 400, { field });
  }
  return { start: o.start as string, end: o.end as string };
}

export async function setSendPolicy(input: { tenantId: string; orgId: string; defaultTimezone?: unknown; windows?: unknown; updatedBy: string }): Promise<ChannelSendPolicy> {
  if (input.defaultTimezone !== undefined && input.defaultTimezone !== null && input.defaultTimezone !== '' && !isValidTimeZone(input.defaultTimezone)) {
    throw new OpenwopError('validation_error', '`defaultTimezone` must be an IANA zone, e.g. "America/Chicago".', 400, { field: 'defaultTimezone' });
  }
  const w = (input.windows ?? {}) as Record<string, unknown>;
  const windows: Partial<Record<WindowChannel, SendWindow>> = {};
  for (const ch of ['sms', 'email'] as const) if (w[ch] !== undefined && w[ch] !== null) windows[ch] = validWindow(w[ch], `windows.${ch}`);
  // SMS always has a window: dropping it would mean "any hour", which the policy must not allow.
  if (!windows.sms) windows.sms = { ...DEFAULT_WINDOWS.sms! };
  const row: ChannelSendPolicy = {
    key: keyOf(input.tenantId, input.orgId), tenantId: input.tenantId, orgId: input.orgId,
    ...(isValidTimeZone(input.defaultTimezone) ? { defaultTimezone: input.defaultTimezone } : {}),
    windows, updatedBy: input.updatedBy, updatedAt: new Date().toISOString(),
  };
  await policies.put(row);
  return row;
}

// ADR 1257 P2 — `zonesFor` and its country table moved to `host/localClock.ts`, so the
// email feature's recipient-local sends read the SAME order without importing this
// (excludable) feature. Re-exported here for the journey callers.
export { zonesFor, type ZoneResolution } from '../../host/localClock.js';

const STEP_MS = 5 * 60_000;
const HORIZON_MS = 72 * 3_600_000;

function inWindowEverywhere(at: Date, zones: readonly string[], startMin: number, endMin: number): boolean {
  for (const z of zones) {
    const c = localClock(at, z);
    if (!c || c.minuteOfDay < startMin || c.minuteOfDay >= endMin) return false;
  }
  return true;
}

/**
 * The earliest instant ≥ `now` inside `window` in EVERY zone, scanning a 5-minute grid for up
 * to 72 h (windows are on 5-minute boundaries, and zone offsets are multiples of 15 minutes).
 * Pure: the same inputs give the same answer. `null` when no instant in 72 h fits all zones.
 */
export function nextSendWindow(input: { now: Date; window?: SendWindow; zones: readonly string[] }): Date | null {
  if (!input.window) return input.now;
  const startMin = parseClockTime(input.window.start);
  const endMin = parseClockTime(input.window.end);
  if (startMin === null || endMin === null || input.zones.length === 0) return null;
  if (inWindowEverywhere(input.now, input.zones, startMin, endMin)) return input.now;
  const first = Math.ceil(input.now.getTime() / STEP_MS) * STEP_MS;
  for (let t = first; t - input.now.getTime() <= HORIZON_MS; t += STEP_MS) {
    const at = new Date(t);
    if (inWindowEverywhere(at, input.zones, startMin, endMin)) return at;
  }
  return null;
}

/** ADR 1170 P2 — the read half of `eraseSendPolicyEditors`: the policies whose
 *  `updatedBy` is one of the forms (org, editor and when; the windows are org
 *  configuration and stay out). */
export async function sendPolicyEditsBy(tenantId: string, forms: ReadonlySet<string>): Promise<Array<{ orgId: string; updatedBy: string; updatedAt: string }>> {
  return (await policies.listForTenantIndexed(tenantId))
    .filter((p) => p.tenantId === tenantId && forms.has(p.updatedBy))
    .sort((a, b) => a.key.localeCompare(b.key))
    .map((p) => ({ orgId: p.orgId, updatedBy: p.updatedBy, updatedAt: p.updatedAt }));
}

/** Data A+ assessment (catalog batch 5 gaps) — redact an erased member's id; rows stay. */
export async function eraseSendPolicyEditors(tenantId: string, forms: ReadonlySet<string>, tombstone: string): Promise<number> {
  let n = 0;
  for (const p of await policies.listForTenantIndexed(tenantId)) {
    if (forms.has(p.updatedBy)) { await policies.put({ ...p, updatedBy: tombstone }); n += 1; }
  }
  return n;
}

/** ADR 1257 P2 — the client's default zone, for the email feature's recipient-local sends,
 *  through a host seam (email must not import this excludable feature). The workspace
 *  root's policy is stored under the empty org, as the journeys read it. */
registerClientDefaultZoneReader(async (tenantId, orgId) => {
  const own = await getSendPolicy(tenantId, orgId);
  if (own.stored || !isWorkspaceRootPair(orgId, tenantId)) return own.defaultTimezone;
  return (await getSendPolicy(tenantId, '')).defaultTimezone;
});

/** ADR 1227 P5 (PRV-7) — the workspace's per-org send windows, through the tenant
 *  index with the tenant re-checked on every row. Read only. */
export async function exportSendPolicies(tenantId: string): Promise<ChannelSendPolicy[]> {
  if (!tenantId) return [];
  return (await policies.listForTenantIndexed(tenantId)).filter((p) => p.tenantId === tenantId);
}
