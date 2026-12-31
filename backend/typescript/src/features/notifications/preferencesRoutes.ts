/**
 * Notification preferences — durable, server-backed, per-(tenant, user) store
 * (ADR 0010 Phase 2). The frontend previously kept these in `localStorage`
 * (per-device, lost on clear, invisible to the server); this promotes them to a
 * durable store so preferences are cross-device and authoritative.
 *
 *   GET  /v1/host/openwop-app/notifications/preferences  — the caller's prefs (or defaults)
 *   PUT  /v1/host/openwop-app/notifications/preferences  — replace the caller's prefs
 *
 * Both are signed-in gated (anonymous demo sessions have no durable identity to
 * key on) and mounted UNDER the feature's toggle-gate middleware, so a tenant
 * with the feature off gets the surface-wide 404 before reaching here.
 *
 * The wire shape mirrors the frontend `NotificationPreferences` blob so the
 * client can read/write it without translation. Every field is validated +
 * bounded on write — the store is plain JSON, so an unbounded/garbage blob would
 * otherwise persist and re-serve.
 *
 * @see docs/adr/0010-notifications.md
 */

import { localClock } from '../../host/localClock.js';
import type { Express } from 'express';
import type { NotificationPriority } from '../../types.js';
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { OpenwopError } from '../../types.js';
import { resolveCallerUser } from '../users/usersGuards.js';
import { getUser } from '../users/usersService.js';
import { setDevicePushSuppressionResolver, setNotificationMuteResolver } from '../../host/notificationPolicy.js';
import { registerSubjectEraser, type SubjectEraseReport } from '../../host/subjectErasure.js';
import { registerSubjectExporter, type SubjectExportSections } from '../../host/subjectExport.js';
import { subjectKeyForms } from '../../host/subjectErasureRedaction.js';

/** Well-known types the prefs UI surfaces; unknown emitted types fall back to
 *  defaults (not muted, desktop on). The canonical source is the
 *  `NotificationType` union in `backend/.../src/types.ts` (it's a compile-time
 *  type, not a runtime array, hence this list); it is MIRRORED in the frontend
 *  `KNOWN_TYPES` (frontend/.../notifications/types.ts). Keep all three in sync —
 *  adding a type to one without the others leaves the new type unsurfaced in the
 *  prefs UI even though the backend seeds a default for it. */
const KNOWN_TYPES = [
  'openwop-app.workflow.approval-needed',
  'workflow.input_needed',
  'workflow.failed',
  'workflow.completed',
  'system.alert',
  // NOTIF-1 / ADR 0214 — channel-activity (agent posts) as a FIRST-CLASS per-type
  // control: one toggle silences all agent-post pushes, so the opt-out isn't only
  // per-channel. Mirrored in the FE KNOWN_TYPES.
  'chat.channel_post',
  'chat.reply_waiting', // ADR 1390 — a person in a shared chat waits on an answer
  // ADR 0859 D3 — the CMS editorial review notices, mutable like any other type.
  'approval.content-review-requested',
  'approval.content-review-decided',
  'cms.release-failed', // ADR 1366 — a timed launch that was stopped
  // ADR 0330 addition A1 (FRM-11) — a form's new-response alert, mutable like any type.
  'form.submitted',
] as const;

const MAX = {
  /** A defensive cap on per-type rows so a caller can't store an unbounded
   *  list (open type vocabulary — KNOWN_TYPES is just the seeded UI set). */
  typeRows: 100,
  /** Max length of a type string (dotted namespace). */
  typeLen: 200,
  /** Quiet-hours days array is bounded to the 7 days of the week. */
  days: 7,
} as const;

interface TypePreference {
  type: string;
  muted: boolean;
  desktop: boolean;
}

interface QuietHours {
  enabled: boolean;
  start: string; // HH:MM (24h)
  end: string;   // HH:MM (24h)
  days: number[]; // 0–6, Sunday = 0
  allowUrgent: boolean;
  /** NOTIF-2 — the IANA zone the start/end window is evaluated in (the FE sends the
   *  browser tz). Absent ⇒ quiet-hours is NOT enforced server-side (honest — the
   *  window is meaningless without a zone). */
  timezone?: string;
}

interface NotificationPreferences {
  tenantId: string;
  userId: string;
  globalMute: boolean;
  types: TypePreference[];
  quietHours: QuietHours;
  /** ADR 0192 D7 — conversation ids (channels/groups) the user muted: the rail
   *  dims them + suppresses counters, and the emitter drops addressed
   *  notifications keyed `metadata.conversationId` (dormant until a producer
   *  emits conversation-addressed notifications — ADR 0196 OQ-1). */
  mutedConversations?: string[];
  /** Requests this person put off: notification id → when it comes back (ISO). Only their
   *  own inbox reads it; the request stays open for everyone, and its deadline runs on. */
  snoozed?: Record<string, string>;
  version: 1;
  updatedAt: string;
}

const prefs = new DurableCollection<NotificationPreferences>(
  'notifications:prefs',
  // Composite key — preferences are per-(tenant, user). The tenant prefix keeps
  // two tenants' same-named users from colliding (CTI-1).
  (p) => `${p.tenantId}:${p.userId}`,
);
declareCollection('notifications:prefs', { // ADR 1169 P2
  owner: 'notifications', description: 'The notification preferences of one user: global mute, per-type settings, quiet hours with time zone, muted conversations and snoozed requests', tenantKey: 'id-prefix', pii: ['userId', 'quietHours.timezone', 'mutedConversations'], erasure: 'eraser', eraser: 'eraseNotificationPreferencesSubject', retention: { kind: 'permanent', reason: 'one row per user, overwritten on save and deleted on subject erasure' },
});

/** The seeded defaults, returned when a user has never saved prefs. Matches the
 *  frontend `defaultPreferences()` so a first GET is identical to the FE default. */
function defaultPreferences(tenantId: string, userId: string, now: string): NotificationPreferences {
  return {
    tenantId,
    userId,
    globalMute: false,
    types: KNOWN_TYPES.map((type) => ({
      type,
      muted: false,
      desktop: type !== 'workflow.completed', // completed rows are noisy by default
    })),
    quietHours: {
      enabled: false,
      start: '22:00',
      end: '08:00',
      days: [0, 1, 2, 3, 4, 5, 6],
      allowUrgent: true,
    },
    version: 1,
    updatedAt: now,
  };
}

/** NOTIF-2 — is `now` inside the user's quiet-hours window, for a notification of this
 *  priority? Evaluated in the stored IANA timezone; without a timezone (or on a bad
 *  zone) it does NOT enforce (the window is meaningless without a zone). `allowUrgent`
 *  lets urgent/high through. Handles an overnight window (start > end) wrapping midnight.
 *  Note: the day gate uses NOW's weekday, so an overnight window's post-midnight tail
 *  falls on the next day (a `22:00–08:00` window on `[Sat]` doesn't mute Sun 00:00–08:00).
 *  This fails toward DELIVERING (never over-mutes) — acceptable. */
function isWithinQuietHours(qh: QuietHours, priority: NotificationPriority): boolean {
  if (!qh.enabled || !qh.timezone) return false;
  if (qh.allowUrgent && (priority === 'urgent' || priority === 'high')) return false;
  // ADR 0955 P2 — the shared clock reading (`host/localClock.ts`); a bad zone does not enforce.
  const clock = localClock(new Date(), qh.timezone);
  if (!clock) return false;
  const wd = clock.weekday;
  if (!qh.days.includes(wd)) return false;
  const nowMin = clock.minuteOfDay;
  const [sh, sm] = qh.start.split(':').map(Number); const startMin = sh! * 60 + sm!;
  const [eh, em] = qh.end.split(':').map(Number); const endMin = eh! * 60 + em!;
  return startMin <= endMin ? (nowMin >= startMin && nowMin < endMin) : (nowMin >= startMin || nowMin < endMin);
}

/** ADR 0214 D2 — register the mute policy the host-level notifiers consult. Reads
 *  the SAME prefs store the routes write, so a user's mute takes effect immediately.
 *  Honors globalMute + per-conversation mute (ADR 0192 D7) + per-type mute + quiet-hours
 *  (NOTIF-2, when a timezone is set). Idempotent. */
/**
 * The preferences that govern `userId` for a notice in `tenantId`. The routes key
 * a signed-in person's prefs on their HOME tenant (`resolveCallerUser`), so a
 * notice in a shared `ws:` workspace finds no `${ws}:${user}` row; it falls back to
 * the person's home row (ADR 0816 D5 — without the fallback a member's mute had
 * no effect in any shared workspace, on this lane or the channel-activity one).
 */
async function preferencesFor(tenantId: string, userId: string): Promise<NotificationPreferences | null> {
  const direct = await prefs.get(`${tenantId}:${userId}`);
  if (direct) return direct;
  const user = await getUser(userId).catch(() => null);
  if (!user || user.tenantId === tenantId) return null;
  return prefs.get(`${user.tenantId}:${user.userId}`);
}

export function registerNotificationMutePolicy(): void {
  setNotificationMuteResolver(async (tenantId, userId, ctx) => {
    const p = await preferencesFor(tenantId, userId);
    if (!p) return false;
    if (p.globalMute) return true;
    if (ctx.conversationId && (p.mutedConversations ?? []).includes(ctx.conversationId)) return true;
    if (p.types.some((t) => t.type === ctx.type && t.muted)) return true;
    return isWithinQuietHours(p.quietHours, ctx.priority);
  });
  // ADR 0816 D5 — the device-toast rule, identical to the in-tab toast's
  // (`frontend/.../preferences.ts` shouldShowDesktop): everything the mute policy
  // suppresses, plus a type whose `desktop` channel is off.
  setDevicePushSuppressionResolver(async (tenantId, userId, ctx) => {
    const p = await preferencesFor(tenantId, userId);
    if (!p) return false;
    if (p.globalMute) return true;
    const t = p.types.find((x) => x.type === ctx.type);
    if (t && (t.muted || !t.desktop)) return true;
    // The in-tab toast lets ONLY `urgent` through quiet hours (the mute policy
    // above also admits `high`); the device toast follows the toast rule.
    return isWithinQuietHours(p.quietHours, ctx.priority === 'urgent' ? 'urgent' : 'normal');
  });
}

export function registerNotificationPreferenceRoutes(app: Express): void {
  const BASE = '/host/openwop-app/notifications/preferences';

  app.get(BASE, async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      const stored = await prefs.get(`${user.tenantId}:${user.userId}`);
      res.json({ preferences: stored ?? defaultPreferences(user.tenantId, user.userId, new Date().toISOString()) });
    } catch (err) {
      next(err);
    }
  });

  app.put(BASE, async (req, res, next) => {
    try {
      const user = await resolveCallerUser(req);
      // ADR 0192 D7 — MERGE-ON-ABSENT for `mutedConversations`: the PUT is a
      // whole-blob replace, so a client built before the field existed (an older
      // SPA tab, the chat widget) would otherwise silently wipe every mute.
      const stored = await prefs.get(`${user.tenantId}:${user.userId}`);
      // `snoozed` merges the same way, for the same reason.
      const next_ = validatePreferences(req.body, user.tenantId, user.userId, new Date().toISOString(), stored ?? undefined);
      await prefs.put(next_);
      res.json({ preferences: next_ });
    } catch (err) {
      next(err);
    }
  });
}

// ─── validation (every field bounded on write) ─────────────────────────────

function validatePreferences(raw: unknown, tenantId: string, userId: string, now: string, stored?: Pick<NotificationPreferences, 'mutedConversations' | 'snoozed'>): NotificationPreferences {
  if (raw === null || typeof raw !== 'object') {
    throw new OpenwopError('validation_error', 'Request body MUST be a preferences object.', 400, {});
  }
  const body = raw as Record<string, unknown>;
  const mutedConversations = body.mutedConversations !== undefined
    ? validateMutedConversations(body.mutedConversations)
    : stored?.mutedConversations; // merge-on-absent (ADR 0192 D7)
  const snoozed = body.snoozed !== undefined ? validateSnoozed(body.snoozed, now) : stored?.snoozed;
  return {
    tenantId,
    userId,
    globalMute: bool(body.globalMute, 'globalMute'),
    types: validateTypes(body.types),
    quietHours: validateQuietHours(body.quietHours),
    ...(mutedConversations !== undefined ? { mutedConversations } : {}),
    ...(snoozed !== undefined ? { snoozed } : {}),
    version: 1,
    updatedAt: now,
  };
}

/** ADR 0192 D7 — bounded like every other field on this blob. */
function validateMutedConversations(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    throw new OpenwopError('validation_error', 'Field `mutedConversations` MUST be an array of conversation ids.', 400, { field: 'mutedConversations' });
  }
  if (raw.length > 500) {
    throw new OpenwopError('validation_error', 'Field `mutedConversations` MUST have at most 500 entries.', 400, { field: 'mutedConversations' });
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of raw) {
    if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
      throw new OpenwopError('validation_error', 'Each `mutedConversations` entry MUST be a string of 1-128 chars.', 400, { field: 'mutedConversations' });
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** At most 500 requests, each for at most 90 days. One that is already due is dropped, so
 *  the row does not grow with every request a person ever put off. */
function validateSnoozed(raw: unknown, now: string): Record<string, string> {
  const bad = (message: string): OpenwopError => new OpenwopError('validation_error', message, 400, { field: 'snoozed' });
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw bad('Field `snoozed` MUST map notification ids to times.');
  const entries = Object.entries(raw);
  if (entries.length > 500) throw bad('Field `snoozed` MUST have at most 500 entries.');
  const at = Date.parse(now);
  const out: Array<[string, string]> = [];
  for (const [id, until] of entries) {
    const due = typeof until === 'string' ? Date.parse(until) : NaN;
    if (id.length === 0 || id.length > 128 || Number.isNaN(due) || due > at + 90 * 86_400_000) {
      throw bad('Each `snoozed` entry MUST map an id of 1-128 chars to a time within 90 days.');
    }
    if (due > at) out.push([id, new Date(due).toISOString()]);
  }
  return Object.fromEntries(out);
}

function validateTypes(raw: unknown): TypePreference[] {
  if (!Array.isArray(raw)) {
    throw new OpenwopError('validation_error', 'Field `types` MUST be an array.', 400, { field: 'types' });
  }
  if (raw.length > MAX.typeRows) {
    throw new OpenwopError('validation_error', `Field \`types\` MUST have at most ${MAX.typeRows} rows.`, 400, { field: 'types' });
  }
  const seen = new Set<string>();
  const out: TypePreference[] = [];
  for (const row of raw) {
    if (row === null || typeof row !== 'object') {
      throw new OpenwopError('validation_error', 'Each `types` row MUST be an object.', 400, { field: 'types' });
    }
    const r = row as Record<string, unknown>;
    if (typeof r.type !== 'string' || r.type.trim().length === 0) {
      throw new OpenwopError('validation_error', 'Each `types` row MUST have a non-empty `type` string.', 400, { field: 'types.type' });
    }
    if (r.type.length > MAX.typeLen) {
      throw new OpenwopError('validation_error', `\`types.type\` MUST be at most ${MAX.typeLen} chars.`, 400, { field: 'types.type' });
    }
    // De-dup by type so the predicate's `.find(t => t.type === …)` is unambiguous.
    if (seen.has(r.type)) continue;
    seen.add(r.type);
    out.push({
      type: r.type,
      muted: bool(r.muted, 'types.muted'),
      desktop: bool(r.desktop, 'types.desktop'),
    });
  }
  return out;
}

function validateQuietHours(raw: unknown): QuietHours {
  if (raw === null || typeof raw !== 'object') {
    throw new OpenwopError('validation_error', 'Field `quietHours` MUST be an object.', 400, { field: 'quietHours' });
  }
  const q = raw as Record<string, unknown>;
  // NOTIF-2 — an optional IANA timezone (bounded; validated as a real zone).
  let timezone: string | undefined;
  if (q.timezone !== undefined) {
    if (typeof q.timezone !== 'string' || q.timezone.length === 0 || q.timezone.length > 64) {
      throw new OpenwopError('validation_error', 'Field `quietHours.timezone` MUST be a string of 1-64 chars.', 400, { field: 'quietHours.timezone' });
    }
    try { new Intl.DateTimeFormat('en-US', { timeZone: q.timezone }); } catch {
      throw new OpenwopError('validation_error', 'Field `quietHours.timezone` MUST be a valid IANA timezone.', 400, { field: 'quietHours.timezone' });
    }
    timezone = q.timezone;
  }
  return {
    enabled: bool(q.enabled, 'quietHours.enabled'),
    start: hhmm(q.start, 'quietHours.start'),
    end: hhmm(q.end, 'quietHours.end'),
    days: validateDays(q.days),
    allowUrgent: bool(q.allowUrgent, 'quietHours.allowUrgent'),
    ...(timezone ? { timezone } : {}),
  };
}

function validateDays(raw: unknown): number[] {
  if (!Array.isArray(raw)) {
    throw new OpenwopError('validation_error', 'Field `quietHours.days` MUST be an array.', 400, { field: 'quietHours.days' });
  }
  if (raw.length > MAX.days) {
    throw new OpenwopError('validation_error', 'Field `quietHours.days` MUST have at most 7 entries.', 400, { field: 'quietHours.days' });
  }
  const seen = new Set<number>();
  for (const d of raw) {
    if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6) {
      throw new OpenwopError('validation_error', 'Each `quietHours.days` entry MUST be an integer 0–6.', 400, { field: 'quietHours.days' });
    }
    seen.add(d);
  }
  // Normalize to a sorted, de-duplicated set so the stored shape is canonical.
  return [...seen].sort((a, b) => a - b);
}

function bool(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new OpenwopError('validation_error', `Field \`${field}\` MUST be a boolean.`, 400, { field });
  }
  return value;
}

function hhmm(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new OpenwopError('validation_error', `Field \`${field}\` MUST be a HH:MM (24h) time.`, 400, { field });
  }
  return value;
}

// ── CAT-11 (ADR 1169/1170) — subject erasure and access export ──────────────
// The row IS the person's own preferences (mutes, quiet hours and their time
// zone, muted conversations), with no other reader, so erasure DELETES it for
// every spelling of the key. Point deletes, no scan; idempotent.
export async function eraseNotificationPreferencesSubject(tenantId: string, subjectKey: string): Promise<SubjectEraseReport> {
  if (!tenantId || !subjectKey) return { rowsTouched: 0 };
  let touched = 0;
  for (const form of subjectKeyForms(subjectKey).forms) {
    if (await prefs.delete(`${tenantId}:${form}`)) touched += 1;
  }
  return { rowsTouched: touched };
}
registerSubjectEraser(eraseNotificationPreferencesSubject);

/** ADR 1170 — the mirror of `eraseNotificationPreferencesSubject`: the person's
 *  stored notification preferences, read the same way. Read only. */
export async function exportNotificationPreferencesSubject(tenantId: string, subjectKey: string): Promise<SubjectExportSections> {
  if (!tenantId || !subjectKey) return {};
  const out: NotificationPreferences[] = [];
  for (const form of subjectKeyForms(subjectKey).forms) {
    const row = await prefs.get(`${tenantId}:${form}`);
    if (row && row.tenantId === tenantId && row.userId === form) out.push(row);
  }
  return out.length ? { notificationPreferences: out } : {};
}
registerSubjectExporter(exportNotificationPreferencesSubject, { mirrors: ['eraseNotificationPreferencesSubject'] });
