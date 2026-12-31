/**
 * ADR 0808 — conditional field visibility, `form-content-packs.md`
 * §"Conditional visibility" (RFC 0177 §E.4).
 *
 * A field MAY carry `when`, and its grammar IS the workflow edge condition
 * `{ type, left, right }`. "No second expression language": a form that hides
 * a field and an edge that skips a node answer the same question, so this
 * module answers it with the SAME two functions the chain loader and the
 * executor use — `mapEdgeCondition` (shape + supported operators) and
 * `evaluateCondition` (the verdict). It adds only what is form-specific:
 *
 * - **What `left` names.** `fields.<key>` of an EARLIER field. Earlier, so
 *   visibility resolves in one pass in authored order and a cycle cannot be
 *   written; another field, because a condition on nothing is dead.
 * - **What hidden means at submit.** A hidden field is not required and its
 *   value is DROPPED, so a value the visitor could not see never persists. A
 *   field hidden because its controller is hidden is hidden too: the
 *   controller's value is dropped before the dependent is judged.
 *
 * `expression` and `regex` are refused at authoring time with the same code
 * the chain loader uses (`chain_edge_condition_unsupported`) — one host, one
 * set of supported operators, never a field that silently always shows.
 *
 * A HOST module, not a forms one, because the form-content pack loader must
 * refuse at load what `createForm` would refuse at instantiation, and the
 * loader may not import a feature.
 */
import { OpenwopError } from '../types.js';
import { mapEdgeCondition, type WireEdgeCondition } from './edgeConditionMapping.js';
import { evaluateCondition } from '../executor/scheduler.js';

export type FieldWhen = Pick<WireEdgeCondition, 'type' | 'left' | 'right'>;

const LEFT = /^fields\.([a-zA-Z0-9_]{1,64})$/;

/** Validate an authored `when`; `earlierKeys` are the keys of the fields before
 *  this one. Returns the stored wire shape (`right` dropped where meaningless). */
export function sanitizeWhen(raw: unknown, index: number, key: string, earlierKeys: ReadonlySet<string>): FieldWhen {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpenwopError('validation_error', `fields[${index}].when MUST be an edge condition object { type, left, right }.`, 400, { field: key });
  }
  const c = raw as WireEdgeCondition & Record<string, unknown>;
  // The grammar and the supported-operator set are the chain loader's own.
  const host = mapEdgeCondition(c, `fields[${index}].when`);
  const m = LEFT.exec(host.path);
  if (!m) {
    throw new OpenwopError('validation_error', `fields[${index}].when.left MUST be "fields.<key>" of an earlier field.`, 400, { field: key });
  }
  if (!earlierKeys.has(m[1]!)) {
    throw new OpenwopError('validation_error', `fields[${index}].when.left names "${m[1]}", which is not an earlier field of this form.`, 400, { field: key });
  }
  return { type: c.type, left: host.path, ...('value' in host ? { right: host.value } : {}) };
}

/** ADR 0558 — the step marker of a multi-page form. A row of the field list,
 *  not a separate `pages[]` model, so every walker of `fields` keeps working.
 *  It collects no value; its `when` decides whether the step it opens is shown. */
export const PAGE_BREAK_TYPE = 'pageBreak';

type ConditionRow = { key: string; when?: FieldWhen; type?: string };

/**
 * ADR 0558 — the visibility of every row given `values`, in authored order.
 *
 * - `visible`: the DATA fields a visitor can see (a page break is never in it).
 * - `skipped`: data field key → the key of the page break whose step the
 *   visitor's answers skip. A field in a skipped step is not shown, not
 *   required, and a value posted for it is REFUSED by the submit path (user
 *   decision 2026-12-19), unlike a field hidden by its own `when`, whose value
 *   is dropped (ADR 0808).
 *
 * A step's condition is judged like a field's: against the values of VISIBLE
 * earlier fields, so a field in a skipped step cannot reveal anything later.
 */
export function fieldVisibility(fields: ReadonlyArray<ConditionRow>, values: Record<string, unknown>): { visible: Set<string>; skipped: Map<string, string> } {
  const visible = new Set<string>();
  const skipped = new Map<string, string>();
  const seen: Record<string, unknown> = {};
  let skippedBy: string | null = null;
  for (const f of fields) {
    const holds = f.when === undefined
      || evaluateCondition(mapEdgeCondition(f.when, `field ${f.key}`), { fields: seen });
    if (f.type === PAGE_BREAK_TYPE) {
      skippedBy = holds ? null : f.key;
      continue;
    }
    if (skippedBy !== null) { skipped.set(f.key, skippedBy); continue; }
    if (holds) {
      visible.add(f.key);
      if (values[f.key] !== undefined) seen[f.key] = values[f.key];
    }
  }
  return { visible, skipped };
}

/**
 * The keys a visitor can see given `values`, in authored order. Judged
 * against the values of VISIBLE earlier fields only, so a hidden controller
 * hides its dependents. A field in a step skipped by its page break (ADR 0558)
 * is not visible either, and a page break itself never is.
 */
export function visibleFieldKeys(fields: ReadonlyArray<ConditionRow>, values: Record<string, unknown>): Set<string> {
  return fieldVisibility(fields, values).visible;
}

/**
 * Campaign Studio FRM-03 — a condition judged once every answer is in (a form's
 * ending). Same grammar and operators as `when`; `left` may name ANY field of the
 * form, because nothing is rendered in order after the submit. `path` names the
 * authored location in the refusal.
 */
export function sanitizeAnswerCondition(raw: unknown, path: string, keys: ReadonlySet<string>): FieldWhen {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OpenwopError('validation_error', `${path} MUST be an edge condition object { type, left, right }.`, 400, { field: path });
  }
  const c = raw as WireEdgeCondition & Record<string, unknown>;
  const host = mapEdgeCondition(c, path);
  const m = LEFT.exec(host.path);
  if (!m) throw new OpenwopError('validation_error', `${path}.left MUST be "fields.<key>" of a field of this form.`, 400, { field: path });
  if (!keys.has(m[1]!)) {
    throw new OpenwopError('validation_error', `${path}.left names "${m[1]}", which is not a field of this form.`, 400, { field: path, reason: 'field_missing' });
  }
  return { type: c.type, left: host.path, ...('value' in host ? { right: host.value } : {}) };
}

/** A number field may be kept as a number or as the text that was typed, and an author
 *  types text: compare both as text. */
const asText = (v: unknown): unknown => (typeof v === 'number' ? String(v) : v);

/** ADR-1326 D1 — whether the kept answers meet EVERY condition (a funnel rule). */
export function answersMeet(conditions: ReadonlyArray<FieldWhen>, values: Readonly<Record<string, unknown>>): boolean {
  const fields = Object.fromEntries(Object.entries(values).map(([k, v]) => [k, asText(v)]));
  return conditions.every((c) => evaluateCondition(mapEdgeCondition('right' in c ? { ...c, right: asText(c.right) } : c, 'answer'), { fields }));
}

/** The first rule whose condition the kept answers meet, in authored order. */
export function firstMatchingRule<T extends { when: FieldWhen }>(rules: ReadonlyArray<T>, values: Record<string, unknown>): T | undefined {
  return rules.find((r) => evaluateCondition(mapEdgeCondition(r.when, 'ending'), { fields: values }));
}

