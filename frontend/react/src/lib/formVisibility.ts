/**
 * ADR 0808 — which fields of a public form a visitor can see. One evaluator for
 * the SPA's form renderer (`features/forms/render/deriveFields.ts`) and for the
 * form on a workspace's custom domain (`features/site/siteForm.ts`).
 */

/** ADR 0808 — the edge-condition operators this host evaluates (it refuses
 *  `expression` / `regex` when a form is authored, so none reaches here). */
export interface FieldWhen {
  type: 'equals' | 'notEquals' | 'contains' | 'truthy' | 'falsy';
  left: string;
  right?: unknown;
}

/** The verdict for one condition. MIRRORS the server's `evaluateCondition`
 *  (`executor/scheduler.ts`) over `mapEdgeCondition` exactly — JSON equality,
 *  JS truthiness, string-includes / array-some for `contains` — so the visitor
 *  sees the same fields the server will judge. Pinned case-for-case against
 *  the server by `deriveFields.when.test.ts` and `adr0808-…test.ts`. */
function holds(when: FieldWhen, seen: Record<string, unknown>): boolean {
  const key = when.left.startsWith('fields.') ? when.left.slice('fields.'.length) : when.left;
  const v = seen[key];
  switch (when.type) {
    case 'equals': return JSON.stringify(v) === JSON.stringify(when.right);
    case 'notEquals': return JSON.stringify(v) !== JSON.stringify(when.right);
    case 'truthy': return Boolean(v);
    case 'falsy': return !v;
    case 'contains':
      if (typeof v === 'string') return v.includes(String(when.right));
      if (Array.isArray(v)) return v.some((x) => JSON.stringify(x) === JSON.stringify(when.right));
      return false;
    default: return false;
  }
}

/** ADR 0558 — the step marker of a multi-page form (mirrors the server's
 *  `PAGE_BREAK_TYPE`). A row of the field list: it collects no value, and its
 *  `when` decides whether the step it opens is shown. */
export const PAGE_BREAK = 'pageBreak';

type Row = { key: string; when?: FieldWhen | undefined; type?: string | undefined };

/** One step of a form as the visitor can see it: the break that opened it
 *  (absent for the first step when the form does not start with one) and its
 *  VISIBLE data fields. */
export interface FormStep<F> { brk?: F; fields: F[] }

/**
 * ADR 0558 — the steps a visitor can see given `values`, in authored order. A
 * step whose break's condition does not hold is SKIPPED: not returned, and its
 * fields are never visible (the server refuses a value for one). Judged exactly
 * as the server's `fieldVisibility` (`host/formFieldConditions.ts`): every
 * condition against the values of VISIBLE earlier fields. A form with no break
 * is one step. A step left with no visible field is not returned either.
 */
export function formSteps<F extends Row>(fields: readonly F[], values: Record<string, unknown>): Array<FormStep<F>> {
  const seen: Record<string, unknown> = {};
  const steps: Array<FormStep<F>> = [];
  let current: FormStep<F> | null = { fields: [] };
  for (const f of fields) {
    const shown = !f.when || holds(f.when, seen);
    if (f.type === PAGE_BREAK) {
      if (current && current.fields.length > 0) steps.push(current);
      current = shown ? { brk: f, fields: [] } : null;
      continue;
    }
    if (!current || !shown) continue;
    current.fields.push(f);
    if (values[f.key] !== undefined) seen[f.key] = values[f.key];
  }
  if (current && current.fields.length > 0) steps.push(current);
  return steps;
}

/** The DATA fields a visitor can see given `values`, in authored order. A
 *  hidden controller hides its dependents: it is judged on visible values only.
 *  A page break is never returned, and nor is a field of a skipped step
 *  (ADR 0558), so whatever submits these never sends a skipped step's value. */
export function visibleFields<F extends Row>(fields: readonly F[], values: Record<string, unknown>): F[] {
  return formSteps(fields, values).flatMap((s) => s.fields);
}
