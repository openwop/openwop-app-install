/**
 * ADR 1322 D1 (Campaign Studio BEH-06) — form analysis capture: where a form loses
 * people, from counts and timing only.
 *
 * Started by heat capture (`heatCapture.ts`, itself loaded only after the visitor's
 * analytics decision allows it and the site collects heat maps), so it inherits
 * that consent decision, its stop and its batch. Loaded on demand, so it adds
 * nothing to the page script every visitor downloads.
 *
 * It reads, per field: the field KEY (the form's own `data-owp-field` box, else the
 * control's `name`), the clock, whether an edit was a deletion (`inputType`), and
 * whether the field became invalid (`aria-invalid`). It NEVER reads `value`,
 * `checked`, `selectedOptions`, `files`, event `data` or a label, and it skips any
 * field the author marked sensitive (`data-owx-sensitivity`) and anything hidden
 * from people (the spam trap). The server drops every key that is not a countable
 * field of that form as well, so nothing a visitor typed can be stored.
 *
 * One event per form shown on the page, when the page view ends.
 */

export type FormOutcome = 'seen' | 'left' | 'submitted';
export interface FormEvent {
  t: 'form';
  formId: string;
  outcome: FormOutcome;
  lastField?: string;
  fields: Array<{ key: string; ms: number; returns: number; deletes: number; errors: number }>;
}

const FORM_SELECTOR = 'form[data-owx-form]';
const FORM_ID_RE = /^[A-Za-z0-9_:-]{1,80}$/;
const KEY_RE = /^[a-zA-Z0-9_]{1,64}$/;
/** Site forms prefix each control's name; the key is the rest (`siteForm.ts`). */
const SITE_PREFIX = 'owp_f_';
const MAX_FIELD_MS = 5 * 60_000;
const MAX_FIELDS = 100;

interface FieldState { ms: number; focusedAt: number | null; visits: number; deletes: number; errors: number; invalid: boolean }
interface FormState { formId: string; started: boolean; submitted: boolean; lastField?: string; fields: Map<string, FieldState> }

/** The countable key of a control, or null: sensitive, hidden from people, or unnamed. */
export function fieldKeyOf(el: Element): string | null {
  if (el.closest('[data-owx-sensitivity], [aria-hidden="true"]')) return null;
  const box = el.closest('[data-owp-field]')?.getAttribute('data-owp-field');
  const name = el.getAttribute('name') ?? '';
  const key = box ?? (name.startsWith(SITE_PREFIX) ? name.slice(SITE_PREFIX.length) : name);
  return key && KEY_RE.test(key) ? key : null;
}

/** Start watching every form on the page. `push` receives one event per form when
 *  `end()` runs; `stop()` detaches without sending. */
export function startFormCapture(push: (e: FormEvent) => void): { end(): void; stop(): void } {
  const forms = new Map<HTMLFormElement, FormState>();
  const now = (): number => performance.now();

  const stateOf = (form: HTMLFormElement): FormState | null => {
    const existing = forms.get(form);
    if (existing) return existing;
    const formId = form.getAttribute('data-owx-form') ?? '';
    if (!FORM_ID_RE.test(formId)) return null;
    const st: FormState = { formId, started: false, submitted: false, fields: new Map() };
    forms.set(form, st);
    return st;
  };
  const scan = (): void => { document.querySelectorAll<HTMLFormElement>(FORM_SELECTOR).forEach((f) => { stateOf(f); }); };

  /** The form and field a control belongs to, or null when it is not counted. */
  const locate = (target: EventTarget | null): { form: FormState; key: string; field: FieldState } | null => {
    if (!(target instanceof Element)) return null;
    const formEl = target.closest<HTMLFormElement>(FORM_SELECTOR);
    const form = formEl ? stateOf(formEl) : null;
    const key = form ? fieldKeyOf(target) : null;
    if (!form || !key) return null;
    let field = form.fields.get(key);
    if (!field) {
      if (form.fields.size >= MAX_FIELDS) return null;
      field = { ms: 0, focusedAt: null, visits: 0, deletes: 0, errors: 0, invalid: false };
      form.fields.set(key, field);
    }
    return { form, key, field };
  };

  const settle = (field: FieldState): void => {
    if (field.focusedAt === null) return;
    field.ms = Math.min(MAX_FIELD_MS, field.ms + (now() - field.focusedAt));
    field.focusedAt = null;
  };

  const onFocusIn = (e: FocusEvent): void => {
    const at = locate(e.target);
    if (!at) return;
    at.form.started = true;
    at.form.lastField = at.key;
    at.field.visits += 1;
    at.field.focusedAt = now();
  };
  const onFocusOut = (e: FocusEvent): void => {
    const at = locate(e.target);
    if (at) settle(at.field);
  };
  const onInput = (e: Event): void => {
    // `inputType` names the kind of edit ("deleteContentBackward"); `data` (what was
    // typed) is never read.
    const kind = (e as InputEvent).inputType;
    if (typeof kind !== 'string' || !kind.startsWith('delete')) return;
    const at = locate(e.target);
    if (at) at.field.deletes += 1;
  };
  const onSubmit = (e: Event): void => {
    const formEl = e.target instanceof HTMLFormElement && e.target.matches(FORM_SELECTOR) ? e.target : null;
    const form = formEl ? stateOf(formEl) : null;
    if (!form || !formEl) return;
    form.submitted = true;
    // A send the page refuses (a field marked invalid right after) was not a send.
    window.setTimeout(() => { if (formEl.querySelector('[aria-invalid="true"]')) form.submitted = false; }, 0);
  };
  // A field counts an error each time it BECOMES invalid, however the page marks it.
  const invalids = typeof MutationObserver === 'undefined' ? null : new MutationObserver((records) => {
    for (const r of records) {
      const at = locate(r.target);
      if (!at) continue;
      const invalid = (r.target as Element).getAttribute('aria-invalid') === 'true';
      if (invalid && !at.field.invalid) at.field.errors += 1;
      at.field.invalid = invalid;
    }
  });
  const added = typeof MutationObserver === 'undefined' ? null : new MutationObserver(scan);

  scan();
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  document.addEventListener('input', onInput, true);
  document.addEventListener('submit', onSubmit, true);
  invalids?.observe(document.body, { attributes: true, attributeFilter: ['aria-invalid'], subtree: true });
  added?.observe(document.body, { childList: true, subtree: true });

  let done = false;
  const stop = (): void => {
    if (done) return;
    done = true;
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('focusout', onFocusOut, true);
    document.removeEventListener('input', onInput, true);
    document.removeEventListener('submit', onSubmit, true);
    invalids?.disconnect();
    added?.disconnect();
  };
  const end = (): void => {
    if (done) return;
    for (const form of forms.values()) {
      const outcome: FormOutcome = form.submitted ? 'submitted' : form.started ? 'left' : 'seen';
      const fields = [...form.fields].map(([key, f]) => {
        settle(f);
        return { key, ms: Math.round(f.ms), returns: Math.min(Math.max(0, f.visits - 1), 1000), deletes: Math.min(f.deletes, 1000), errors: Math.min(f.errors, 1000) };
      });
      push({ t: 'form', formId: form.formId, outcome, ...(outcome === 'left' && form.lastField ? { lastField: form.lastField } : {}), fields });
    }
    stop();
  };
  return { end, stop };
}
