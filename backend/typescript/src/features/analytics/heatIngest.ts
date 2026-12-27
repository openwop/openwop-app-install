/**
 * ADR 0951 P1 — the heat beacon's input contract. Closed-world: a batch is at most
 * 50 events of three kinds, every number is range-checked, and the only strings
 * that can reach a stored key are a normalized page key and author-given element
 * or section ids in a markup-safe alphabet (no free text, no URLs with queries).
 * Anything else is a typed 400 naming the field — never a silent partial record.
 */
import { OpenwopError } from '../../types.js';
import { heatSourceOf, type HeatSource } from './heatSource.js';
import { resolveOne } from '../../host/featureToggles/service.js';
import { DEVICE_CLASSES, gridCell, sectionKey, selectorCell, type DeviceClass, type HeatEvent } from './heatStore.js';
import { HEATMAPS_TOGGLE } from './replayStore.js';
import { FORM_OUTCOMES, MAX_FIELD_MS, MAX_FIELDS_PER_ROW, type FormEvent, type FormOutcome } from './formBehavior.js';

export const HEAT_BATCH_MAX = 50;

/** Whether the tenant collects heat data (the parent `analytics` toggle is checked
 *  by the caller's route gate). Fail-closed on a read error. */
export async function heatmapsEnabled(tenantId: string): Promise<boolean> {
  return Boolean((await resolveOne(HEATMAPS_TOGGLE, { tenantId }).catch(() => null))?.enabled);
}

/** A page key: the page's path or slug, query and fragment stripped, ≤ 200 chars,
 *  no whitespace or control characters. `null` when unusable. */
export function normalizePageKey(raw: string): string | null {
  const cut = raw.search(/[?#]/);
  const s = (cut === -1 ? raw : raw.slice(0, cut)).trim();
  if (!s || s.length > 200 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

/** `version` (ADR 1279, BEH-09) — the page version whose layout the visitor saw, as
 *  the page told the visitor. The server keeps it only when the page has stored it. */
export interface HeatBatch { pageKey: string; device: DeviceClass; experimentId?: string; version?: number; automation: boolean; events: HeatEvent[]; source?: HeatSource; forms: FormEvent[] }

/** ADR 1322 D1 — a form id and a field key, in the alphabets forms mint them in. */
const FORM_ID_RE = /^[A-Za-z0-9_:-]{1,80}$/;
const FIELD_KEY_RE = /^[a-zA-Z0-9_]{1,64}$/;
const FORM_KEYS = new Set(['t', 'formId', 'outcome', 'lastField', 'fields']);
const FIELD_KEYS = new Set(['key', 'ms', 'returns', 'deletes', 'errors']);
/** A count a visitor could plausibly make in one page view; anything larger is refused. */
const MAX_FIELD_COUNT = 1000;

/** The largest page version a batch may name (a page's version counts its edits). */
export const MAX_HEAT_VERSION = 1_000_000;

const bad = (field: string, message: string): never => {
  throw new OpenwopError('validation_error', message, 400, { field });
};
const fraction = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const count = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;

/** ADR 1322 D1 — one form's page view: keys, counts and timing, and nothing else. A
 *  key outside the closed set (a `value`, a label, any text) is a typed 400, so a
 *  page that tried to send what someone typed is refused, not trimmed. */
function parseFormEvent(e: Record<string, unknown>, at: string): FormEvent {
  for (const k of Object.keys(e)) if (!FORM_KEYS.has(k)) bad(`${at}.${k}`, `A form event holds only: ${[...FORM_KEYS].join(', ')}.`);
  if (typeof e.formId !== 'string' || !FORM_ID_RE.test(e.formId)) bad(`${at}.formId`, 'Field `formId` must be a form id (letters, digits, `-`, `_` or `:`; ≤ 80).');
  if (typeof e.outcome !== 'string' || !(FORM_OUTCOMES as readonly string[]).includes(e.outcome)) bad(`${at}.outcome`, `Field \`outcome\` must be one of: ${FORM_OUTCOMES.join(', ')}.`);
  if (e.lastField !== undefined && (e.outcome !== 'left' || typeof e.lastField !== 'string' || !FIELD_KEY_RE.test(e.lastField))) {
    bad(`${at}.lastField`, 'Field `lastField` is a field key, sent only when the outcome is `left`.');
  }
  if (!Array.isArray(e.fields) || e.fields.length > MAX_FIELDS_PER_ROW) bad(`${at}.fields`, `Field \`fields\` must be an array of at most ${MAX_FIELDS_PER_ROW} fields.`);
  const seen = new Set<string>();
  const fields = (e.fields as unknown[]).map((raw, j) => {
    const f = (raw ?? {}) as Record<string, unknown>;
    const fat = `${at}.fields[${j}]`;
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) bad(fat, 'A field must be an object.');
    for (const k of Object.keys(f)) if (!FIELD_KEYS.has(k)) bad(`${fat}.${k}`, `A field holds only: ${[...FIELD_KEYS].join(', ')}.`);
    if (typeof f.key !== 'string' || !FIELD_KEY_RE.test(f.key) || seen.has(f.key)) bad(`${fat}.key`, 'Field `key` must be a field key ([a-zA-Z0-9_], ≤ 64), once per form.');
    seen.add(f.key as string);
    if (typeof f.ms !== 'number' || !Number.isFinite(f.ms) || f.ms < 0) bad(`${fat}.ms`, 'Field `ms` must be a non-negative number of milliseconds.');
    for (const k of ['returns', 'deletes', 'errors'] as const) if (!count(f[k], MAX_FIELD_COUNT)) bad(`${fat}.${k}`, `Field \`${k}\` must be a whole number, 0–${MAX_FIELD_COUNT}.`);
    return { key: f.key as string, ms: Math.min(f.ms as number, MAX_FIELD_MS), returns: f.returns as number, deletes: f.deletes as number, errors: f.errors as number };
  });
  return { t: 'form', formId: e.formId as string, outcome: e.outcome as FormOutcome, ...(e.lastField !== undefined ? { lastField: e.lastField as string } : {}), fields };
}

export function parseHeatBatch(body: Record<string, unknown>): HeatBatch {
  const pageKey = typeof body.page === 'string' ? normalizePageKey(body.page) : null;
  if (!pageKey) return bad('page', 'Field `page` must be the page path or slug (≤ 200 characters, no query or fragment).');
  const device = body.device;
  if (typeof device !== 'string' || !(DEVICE_CLASSES as readonly string[]).includes(device)) {
    return bad('device', `Field \`device\` must be one of: ${DEVICE_CLASSES.join(', ')}.`);
  }
  if (!Array.isArray(body.events) || body.events.length === 0 || body.events.length > HEAT_BATCH_MAX) {
    return bad('events', `Field \`events\` must be an array of 1–${HEAT_BATCH_MAX} heat events.`);
  }
  const events: HeatEvent[] = [];
  const forms: FormEvent[] = [];
  body.events.forEach((raw, i) => {
    const e = (raw ?? {}) as Record<string, unknown>;
    if (e.t === 'form') {
      forms.push(parseFormEvent(e, `events[${i}]`));
    } else if (e.t === 'click') {
      // Always the 2% grid square, so every click can be drawn on the map; plus
      // the element or section id when the click landed on one.
      const sel = e.sel === undefined ? null : selectorCell(e.sel);
      if (e.sel !== undefined && !sel) bad(`events[${i}].sel`, 'Field `sel` must be an element or section id (a letter, then letters, digits, `-`, `_`, `.` or `:`; ≤ 160).');
      // A tab opened before 2026-12-15 sends an element id INSTEAD of a position. That
      // click cannot be drawn, so it is left out; the rest of its batch still counts.
      if (sel && e.x === undefined && e.y === undefined) return;
      if (!fraction(e.x) || !fraction(e.y)) bad(`events[${i}]`, 'A click needs `x` and `y` as fractions of the page (0–1).');
      events.push({ t: 'click', cell: gridCell(e.x as number, e.y as number), ...(sel ? { sel } : {}) });
    } else if (e.t === 'scroll') {
      if (!fraction(e.depth)) bad(`events[${i}].depth`, 'Field `depth` must be the deepest fraction of the page reached (0–1).');
      // The first screen as a share of the page. A tab opened before 2026-12-18 sends none.
      if (e.fold !== undefined && !fraction(e.fold)) bad(`events[${i}].fold`, 'Field `fold` must be the first screen as a fraction of the page (0–1).');
      events.push({ t: 'scroll', depth: e.depth as number, ...(e.fold !== undefined ? { fold: e.fold as number } : {}) });
    } else if (e.t === 'attn') {
      const section = sectionKey(e.section);
      if (!section) bad(`events[${i}].section`, 'Field `section` must be a section id (a letter, then letters, digits, `-`, `_`, `.` or `:`; ≤ 160).');
      if (typeof e.ms !== 'number' || !Number.isFinite(e.ms) || e.ms < 0) bad(`events[${i}].ms`, 'Field `ms` must be a non-negative number of milliseconds.');
      events.push({ t: 'attn', section: section as string, ms: e.ms as number });
    } else {
      bad(`events[${i}].t`, 'Field `t` must be one of: click, scroll, attn, form.');
    }
  });
  const exp = body.experiment;
  const experimentId = exp && typeof exp === 'object' && typeof (exp as Record<string, unknown>).id === 'string'
    ? ((exp as Record<string, unknown>).id as string).slice(0, 128) || undefined
    : undefined;
  // ADR 1279 — optional: a tab opened before 2026-12-21, or a page with no published
  // version, sends none; anything else must be a page version number.
  const version = body.version;
  if (version !== undefined && (typeof version !== 'number' || !Number.isInteger(version) || version < 1 || version > MAX_HEAT_VERSION)) {
    bad('version', `Field \`version\` must be the page version shown (a whole number, 1–${MAX_HEAT_VERSION}).`);
  }
  // BEH-01 (ADR 1288) — where the visit came from: the campaign source and medium and
  // the referrer's host, classified here into one closed word; none of the three is
  // kept. A batch from a tab opened before this field sends none and gets no source.
  let source: HeatSource | undefined;
  if (body.source !== undefined) {
    const src = body.source;
    if (!src || typeof src !== 'object' || Array.isArray(src)) return bad('source', 'Field `source` must be an object: `utmSource`, `utmMedium` and `referrerHost`, each optional.');
    const s = src as Record<string, unknown>;
    for (const k of ['utmSource', 'utmMedium', 'referrerHost'] as const) {
      if (s[k] !== undefined && (typeof s[k] !== 'string' || (s[k] as string).length > 253)) bad(`source.${k}`, `Field \`source.${k}\` must be text of at most 253 characters.`);
    }
    source = heatSourceOf(s);
  }
  return { pageKey, device: device as DeviceClass, ...(experimentId ? { experimentId } : {}), ...(version !== undefined ? { version: version as number } : {}), automation: body.automation === true, events, ...(source ? { source } : {}), forms };
}
