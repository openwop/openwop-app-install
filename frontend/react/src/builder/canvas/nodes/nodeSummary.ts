/**
 * ADR 1254 §3.1 — the one-line node card summary, rendered from the pack's
 * `x-summary` template against the node's own values.
 *
 * Grammar (the backend's `isValidSummaryTemplate` in `host/nodeCatalogBuilder.ts`
 * serves only templates that pass it): `{{config.<key>}}` or `{{inputs.<key>}}`,
 * optionally `|duration` (seconds → "3 days"), `|list` (array → "a, b and c") or
 * `|percent` (10 → "10%").
 *
 * The rule that matters: a summary that cannot be filled in is NOT shown. Any
 * unresolved placeholder, a value of the wrong shape for its filter, or a value
 * that is itself an unrendered binding (`{{params.orgId}}`, a variable ref)
 * makes the whole line `null`. The card never prints `undefined`, `[object
 * Object]` or a raw `{{…}}`.
 *
 * Numbers, units, lists and percents go through the locale-bound format layer
 * (ADR 0065), so they follow the active locale.
 */
import { formatList, formatNumber, formatPercent } from '../../../i18n/format.js';

const PLACEHOLDER = /\{\{\s*(config|inputs)\.([A-Za-z_][A-Za-z0-9_]*)\s*(?:\|\s*([a-z]+)\s*)?\}\}/g;

export interface NodeSummaryValues {
  config?: Record<string, unknown> | undefined;
  inputs?: Record<string, unknown> | undefined;
}

/** "3 days", "6 hours", "45 minutes" — the largest whole unit, else the next. */
function formatDuration(seconds: number): string | null {
  if (!Number.isFinite(seconds) || seconds < 0) return null;
  const unit = (value: number, u: 'day' | 'hour' | 'minute' | 'second'): string =>
    formatNumber(value, { style: 'unit', unit: u, unitDisplay: 'long', maximumFractionDigits: 1 });
  if (seconds >= 86_400 && seconds % 3600 === 0) return seconds % 86_400 === 0 ? unit(seconds / 86_400, 'day') : unit(seconds / 3600, 'hour');
  if (seconds >= 86_400) return unit(seconds / 86_400, 'day');
  if (seconds >= 3600) return unit(seconds / 3600, 'hour');
  if (seconds >= 60) return unit(seconds / 60, 'minute');
  return unit(seconds, 'second');
}

function scalar(v: unknown): string | null {
  if (typeof v === 'string') {
    const s = v.trim();
    // An unrendered binding is not a value the author can read.
    if (!s || s.includes('{{')) return null;
    return s;
  }
  if (typeof v === 'number') return Number.isFinite(v) ? formatNumber(v) : null;
  if (typeof v === 'boolean') return null; // no honest one-word rendering
  return null;
}

function render(value: unknown, filter: string | undefined): string | null {
  if (value === undefined || value === null) return null;
  switch (filter) {
    case undefined:
      return scalar(value);
    case 'duration': {
      const n = typeof value === 'number' ? value : NaN;
      return formatDuration(n);
    }
    case 'percent': {
      const n = typeof value === 'number' ? value : NaN;
      return Number.isFinite(n) ? formatPercent(n / 100, { maximumFractionDigits: 1 }) : null;
    }
    case 'list': {
      if (!Array.isArray(value) || value.length === 0) return null;
      const items = value.map(scalar);
      return items.every((x): x is string => x !== null) ? formatList(items) : null;
    }
    default:
      return null; // a filter outside the closed set
  }
}

/** The rendered summary, or `null` when any part of it cannot be filled in. */
export function renderNodeSummary(template: string | undefined, values: NodeSummaryValues): string | null {
  if (!template) return null;
  let unresolved = false;
  const out = template.replace(PLACEHOLDER, (_m, scope: 'config' | 'inputs', key: string, filter: string | undefined) => {
    const bag = scope === 'config' ? values.config : values.inputs;
    const r = bag && Object.prototype.hasOwnProperty.call(bag, key) ? render(bag[key], filter) : null;
    if (r === null) unresolved = true;
    return r ?? '';
  });
  if (unresolved || out.includes('{{') || out.includes('}}')) return null;
  const trimmed = out.trim();
  return trimmed ? trimmed : null;
}
