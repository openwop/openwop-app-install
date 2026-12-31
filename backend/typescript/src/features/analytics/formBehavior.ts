/**
 * ADR 1322 D1 (Campaign Studio BEH-06) — form analysis: where a form loses people,
 * from counts and timing only. Never what anyone typed.
 *
 * The heat beacon carries one `form` event per form on the page, sent when the page
 * view ends (`site/formCapture.ts`). Each holds the form id, how the view ended and,
 * per field, focused time, later returns, deletions and times it became invalid.
 * This module folds those into one row per tenant, org, form, device and UTC day.
 *
 * What the server trusts: nothing it can check. The form is loaded with `getForm`;
 * a field key that is not a field of that form is dropped, and so is every field
 * the author marked sensitive, so a caller cannot store a string it chose. The row
 * names no visitor (no session key, hash, IP or user agent), so it is not subject
 * data: `erasure: 'not-subject-keyed'`. It ages out at 396 days, goes with the org
 * through tenant teardown, and is deleted with its form (`onFormDeleted`).
 *
 * Why a store of its own (ADR 1322 D1): a form appears on many pages and is read
 * across them, while `analytics:heat` is keyed by page; and the `forms:*` stores
 * hold personal answers with their own eraser, which an anonymous count must not join.
 */
import { DurableCollection } from '../../host/hostExtPersistence.js';
import { declareCollection } from '../../host/dataCatalog.js';
import { createLogger } from '../../observability/logger.js';
import type { DeviceClass } from './heatStore.js';

const log = createLogger('feature.analytics.form-behavior');

/** Upper bounds, in seconds, of the focused-time slots; the last slot is everything
 *  longer. The same edges as funnel step timing (ANL-04), kept here because a
 *  distribution may leave funnels out. */
export const FORM_TIME_BUCKETS_S = [10, 30, 60, 120, 300, 900, 3600] as const;
export const FORM_BEHAVIOR_RETENTION_DAYS = 396;
/** Fewer starts than this and the per-field figures are withheld (ADR 1322 D1). */
export const MIN_FORM_STARTS = 30;
/** Focused time per field is capped here, so one tab left open is not an hour. */
export const MAX_FIELD_MS = 5 * 60_000;
/** A form has at most this many fields counted per row; the rest are not stored. */
export const MAX_FIELDS_PER_ROW = 100;

/** How a form's page view ended. `seen`: shown, never touched. `left`: started and
 *  not sent. `submitted`: sent. A start is `left` + `submitted`. */
export type FormOutcome = 'seen' | 'left' | 'submitted';
export const FORM_OUTCOMES: readonly FormOutcome[] = ['seen', 'left', 'submitted'];

/** One form's page view, as the beacon reports it (already shape-checked). */
export interface FormEvent {
  t: 'form';
  formId: string;
  outcome: FormOutcome;
  /** The field focused last, sent only with `left`. */
  lastField?: string;
  fields: Array<{ key: string; ms: number; returns: number; deletes: number; errors: number }>;
}

/** Per-field counts in a row. `time` counts reaches by focused time, one slot per
 *  `FORM_TIME_BUCKETS_S` edge plus one for longer. */
export interface FieldCounts { reached: number; time: number[]; returns: number; deletes: number; errors: number; leftAt: number }

/** A row. EVERY field is listed in `FORM_DAILY_ROW_FIELDS`; the schema test fails on
 *  any field that could identify a visitor. */
export interface FormDailyRow {
  tenantId: string;
  orgId: string;
  formId: string;
  device: DeviceClass;
  /** UTC day `YYYY-MM-DD`. */
  day: string;
  /** Start of `day` as ISO — the age-out timestamp. */
  dayStart: string;
  /** Page views where the form was shown (every outcome). */
  views: number;
  /** Views where a field was focused (`left` + `submitted`). */
  started: number;
  /** Views the browser saw end in a send. The server's own count is read separately. */
  submitted: number;
  fields: Record<string, FieldCounts>;
  updatedAt: string;
}
export const FORM_DAILY_ROW_FIELDS: readonly (keyof FormDailyRow)[] = [
  'tenantId', 'orgId', 'formId', 'device', 'day', 'dayStart', 'views', 'started', 'submitted', 'fields', 'updatedAt',
];

const rowId = (r: Pick<FormDailyRow, 'tenantId' | 'orgId' | 'formId' | 'day' | 'device'>): string =>
  `${r.tenantId}:${r.orgId}:${r.formId}:${r.day}:${r.device}`;

const COUNT = { type: 'integer', minimum: 0 } as const;
// A row is written only on its own day, so the class window (last write + 396 days)
// is the age-out (ADR 1221 D7: a retention class, no separate kvAgeOut).
// `new DurableCollection` + `declareCollection`, like every other feature store, so the
// source-walking erasure and teardown censuses see it.
const rows = new DurableCollection<FormDailyRow>('analytics:form-daily', rowId, undefined, (r) => r.tenantId);
declareCollection('analytics:form-daily', {
  owner: 'analytics',
  description: 'A daily form-analysis aggregate for one form and device: views, starts, browser-seen sends, and per field the reaches, focused-time buckets, returns, deletions, errors and leaves, with no visitor field and no typed value',
  tenantKey: 'indexed',
  pii: [],
  erasure: 'not-subject-keyed',
  retention: { kind: 'operational', days: FORM_BEHAVIOR_RETENTION_DAYS },
  schema: {
    type: 'object',
    required: ['tenantId', 'orgId', 'formId', 'device', 'day', 'dayStart', 'views', 'started', 'submitted', 'fields', 'updatedAt'],
    additionalProperties: false,
    properties: {
      tenantId: { type: 'string', minLength: 1 },
      orgId: { type: 'string', minLength: 1 },
      formId: { type: 'string', minLength: 1 },
      device: { type: 'string', enum: ['mobile', 'tablet', 'desktop'] },
      day: { type: 'string', minLength: 10 },
      dayStart: { type: 'string', minLength: 10 },
      views: COUNT,
      started: COUNT,
      submitted: COUNT,
      fields: {
        type: 'object',
        additionalProperties: {
          type: 'object',
          required: ['reached', 'time', 'returns', 'deletes', 'errors', 'leftAt'],
          additionalProperties: false,
          properties: { reached: COUNT, time: { type: 'array', items: COUNT }, returns: COUNT, deletes: COUNT, errors: COUNT, leftAt: COUNT },
        },
      },
      updatedAt: { type: 'string' },
    },
  },
});

/** The time slot for a focused duration: index of the first edge it is under, else the last slot. */
export function timeSlot(ms: number): number {
  const s = ms / 1000;
  const i = FORM_TIME_BUCKETS_S.findIndex((edge) => s < edge);
  return i === -1 ? FORM_TIME_BUCKETS_S.length : i;
}
const emptyField = (): FieldCounts => ({ reached: 0, time: Array<number>(FORM_TIME_BUCKETS_S.length + 1).fill(0), returns: 0, deletes: 0, errors: 0, leftAt: 0 });

/** What a form allows to be counted: its non-sensitive field keys. */
export interface CountableForm { formId: string; fieldKeys: ReadonlySet<string> }

/** Drop every field key the form does not allow; `lastField` too. Exported for the test. */
export function keepCountable(e: FormEvent, form: CountableForm): FormEvent {
  const fields = e.fields.filter((f) => form.fieldKeys.has(f.key));
  const lastField = e.lastField !== undefined && form.fieldKeys.has(e.lastField) ? e.lastField : undefined;
  return { t: 'form', formId: e.formId, outcome: e.outcome, ...(lastField !== undefined ? { lastField } : {}), fields };
}

function apply(row: FormDailyRow, e: FormEvent): FormDailyRow {
  const fields = { ...row.fields };
  for (const f of e.fields) {
    if (!(f.key in fields) && Object.keys(fields).length >= MAX_FIELDS_PER_ROW) continue;
    const cur = fields[f.key] ?? emptyField();
    const time = [...cur.time];
    time[timeSlot(Math.min(f.ms, MAX_FIELD_MS))] += 1;
    fields[f.key] = { reached: cur.reached + 1, time, returns: cur.returns + f.returns, deletes: cur.deletes + f.deletes, errors: cur.errors + f.errors, leftAt: cur.leftAt };
  }
  if (e.outcome === 'left' && e.lastField !== undefined && fields[e.lastField]) {
    fields[e.lastField] = { ...fields[e.lastField]!, leftAt: fields[e.lastField]!.leftAt + 1 };
  }
  // A start needs a field that was focused; a `left` with none counted is only a view.
  const started = e.outcome === 'submitted' || (e.outcome === 'left' && e.fields.length > 0);
  return {
    ...row,
    views: row.views + 1,
    started: row.started + (started ? 1 : 0),
    submitted: row.submitted + (e.outcome === 'submitted' ? 1 : 0),
    fields,
  };
}

export interface FormRecordInput { tenantId: string; orgId: string; device: DeviceClass; now: Date }

/** Fold one consented, non-bot batch's form events. `loadForm` returns the form's
 *  countable keys, or null when the form is not this org's (its events are dropped). */
export async function recordFormBehavior(
  input: FormRecordInput,
  events: readonly FormEvent[],
  loadForm: (formId: string) => Promise<CountableForm | null>,
): Promise<void> {
  const day = input.now.toISOString().slice(0, 10);
  const forms = new Map<string, CountableForm | null>();
  for (const raw of events) {
    if (!forms.has(raw.formId)) forms.set(raw.formId, await loadForm(raw.formId));
    const form = forms.get(raw.formId);
    if (!form) continue;
    const e = keepCountable(raw, form);
    const id = rowId({ ...input, formId: e.formId, day });
    let landed = false;
    for (let attempt = 0; attempt < 8 && !landed; attempt++) {
      const cur = await rows.get(id);
      const base: FormDailyRow = cur ?? { tenantId: input.tenantId, orgId: input.orgId, formId: e.formId, device: input.device, day, dayStart: `${day}T00:00:00.000Z`, views: 0, started: 0, submitted: 0, fields: {}, updatedAt: '' };
      landed = await rows.compareAndSwap(cur, { ...apply(base, e), updatedAt: input.now.toISOString() });
    }
    if (!landed) log.warn('form_behavior_increment_contended', { tenantId: input.tenantId, orgId: input.orgId });
  }
}

/** Delete one form's rows (its form was deleted). Bounded to that form's prefix. */
export async function deleteFormBehavior(tenantId: string, orgId: string, formId: string): Promise<number> {
  const mine = (await rows.listByPrefix(`${tenantId}:${orgId}:${formId}:`)).filter((r) => r.tenantId === tenantId && r.orgId === orgId && r.formId === formId);
  let n = 0;
  for (const r of mine) if (await rows.delete(rowId(r))) n += 1;
  return n;
}

export interface FieldBehavior {
  key: string;
  /** Share of starts that reached the field (0–1). */
  reachedShare: number;
  /** The slot holding the median reach (an index into `timeEdgesS`, the last meaning longer). */
  typicalSlot: number | null;
  returns: number;
  deletes: number;
  errors: number;
  /** Share of starts that left the form at this field (0–1). */
  leftShare: number;
}
export interface FormBehaviorView {
  formId: string;
  days: number;
  device: DeviceClass | 'all';
  views: number;
  started: number;
  /** Sends the browser saw. */
  submitted: number;
  /** Starts still needed before the fields are shown; 0 when they are shown. */
  shortfall: number;
  /** Empty while `shortfall > 0`. Ordered as the caller's `order`. */
  fields: FieldBehavior[];
  timeEdgesS: readonly number[];
}

/** The median slot of a reach histogram, or null for none. */
export function medianSlot(time: readonly number[]): number | null {
  const total = time.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  let run = 0;
  for (let i = 0; i < time.length; i++) { run += time[i]!; if (run * 2 >= total) return i; }
  return time.length - 1;
}

export async function readFormBehavior(input: {
  tenantId: string; orgId: string; formId: string; days: number; device: DeviceClass | 'all'; order: readonly string[]; now?: Date;
}): Promise<FormBehaviorView> {
  const now = input.now ?? new Date();
  const since = new Date(now.getTime() - (input.days - 1) * 86_400_000).toISOString().slice(0, 10);
  const mine = (await rows.listByPrefix(`${input.tenantId}:${input.orgId}:${input.formId}:`))
    .filter((r) => r.tenantId === input.tenantId && r.orgId === input.orgId && r.formId === input.formId && r.day >= since)
    .filter((r) => input.device === 'all' || r.device === input.device);
  let views = 0; let started = 0; let submitted = 0;
  const sum = new Map<string, FieldCounts>();
  for (const r of mine) {
    views += r.views; started += r.started; submitted += r.submitted;
    for (const [key, c] of Object.entries(r.fields)) {
      const cur = sum.get(key) ?? emptyField();
      sum.set(key, { reached: cur.reached + c.reached, time: cur.time.map((n, i) => n + (c.time[i] ?? 0)), returns: cur.returns + c.returns, deletes: cur.deletes + c.deletes, errors: cur.errors + c.errors, leftAt: cur.leftAt + c.leftAt });
    }
  }
  const shortfall = Math.max(0, MIN_FORM_STARTS - started);
  const share = (n: number): number => (started > 0 ? Math.min(1, n / started) : 0);
  // Only keys the form still has, in its order: a field removed since is not shown.
  const fields = shortfall > 0 ? [] : input.order.filter((k) => sum.has(k)).map((key) => {
    const c = sum.get(key)!;
    return { key, reachedShare: share(c.reached), typicalSlot: medianSlot(c.time), returns: c.returns, deletes: c.deletes, errors: c.errors, leftShare: share(c.leftAt) };
  });
  return { formId: input.formId, days: input.days, device: input.device, views, started, submitted, shortfall, fields, timeEdgesS: FORM_TIME_BUCKETS_S };
}

/** Test-only. A bounded page, not `list()`: no caller in `src` may scan every tenant (ADR 1180). */
export async function __listFormDailyRowsForTests(): Promise<FormDailyRow[]> { return (await rows.listByPrefixPage('', { limit: 100 })).items; }
export async function __resetFormBehaviorForTests(): Promise<void> { await rows.__clear(); }

/** ADR 1227 P5 (PRV-7) — one export page of the daily form-behavior aggregates, through the tenant index with
 *  the tenant re-checked on every row. Read only. */
export async function exportFormDailyPage(tenantId: string, after: string | undefined, limit: number): Promise<{ items: FormDailyRow[]; lastId?: string }> {
  const got = await rows.listForTenantIndexedPage(tenantId, { limit, ...(after !== undefined ? { afterId: after } : {}) });
  return { items: got.items.filter((r) => r.tenantId === tenantId), ...(got.lastId ? { lastId: got.lastId } : {}) };
}
