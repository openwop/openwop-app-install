/**
 * ADR 1015 / ADR 0295 correction 2026-12-15 — what the visitor runtime adds to a
 * form the server rendered on a workspace's custom domain
 * (`backend …/features/forms/siteForm.ts`). The form already works without it.
 *
 *  - A conditional question shows only when it applies (ADR 0808), judged by the
 *    SPA form's own rule. A hidden one is not submitted. A step of a multi-page
 *    form (ADR 0558, a `<fieldset data-owp-step>`) that the answers skip is hidden
 *    with all its questions, which are then not submitted either.
 *  - At submit, and only when the visitor's decision allows analytics, the form
 *    carries the visitor key and the consent token. The decision is read at submit
 *    time, so a withdrawal a moment earlier counts. It also carries the campaign tags
 *    the visit arrived with, when they were on an earlier page. The server checks consent
 *    again before it links anything.
 *  - ADR 1289 D9 — under an advertising yes, it carries the consent token and the ad
 *    click the visit arrived with (`adClick.ts`), so the lead can be matched to the ad.
 *    The server checks the advertising choice again before it queues a conversion.
 */
import { formSteps, PAGE_BREAK, type FieldWhen } from '../../lib/formVisibility.js';
import { adClickFor } from './adClick.js';
import { advertisingAllowedFor, consentTokenFor, getVisitorKey } from './visitorConsent.js';
import { utmParams, visitSource } from './visitorSignal.js';

type Control = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
/** `controls` holds every input of the question: one, or a group of boxes or radios (ADR 1323 D1). */
interface Question { key: string; when?: FieldWhen; required: boolean; box: HTMLElement; controls: Control[]; multi: boolean; type?: undefined; conditional: boolean }
/** ADR 0558 — a step marker, in document order among the questions. */
interface Step { key: string; when?: FieldWhen; box: HTMLElement; type: typeof PAGE_BREAK }

function whenOf(box: HTMLElement): FieldWhen | undefined {
  // Unreadable ⇒ no condition: the question (or step) stays visible, with its hint.
  try { return box.dataset.owpWhen ? (JSON.parse(box.dataset.owpWhen) as FieldWhen) : undefined; } catch { return undefined; }
}

function rowsOf(form: HTMLFormElement): Array<Question | Step> {
  const out: Array<Question | Step> = [];
  let stepConditional = false;
  for (const box of form.querySelectorAll<HTMLElement>('[data-owp-field], [data-owp-step]')) {
    const when = whenOf(box);
    if (box.dataset.owpStep) {
      stepConditional = when !== undefined;
      out.push({ key: box.dataset.owpStep, box, type: PAGE_BREAK, ...(when ? { when } : {}) });
      continue;
    }
    const controls = [...box.querySelectorAll<Control>('input, select, textarea')];
    const key = box.dataset.owpField;
    if (controls.length === 0 || !key) continue;
    out.push({ key, box, controls, multi: box.dataset.owpMulti !== undefined, required: box.dataset.owpRequired !== undefined, conditional: when !== undefined || stepConditional, ...(when ? { when } : {}) });
  }
  return out;
}

/** The value as the server will read it: an unticked box and an empty answer are absent.
 *  ADR 1323 D1 — a box group is the list of ticked options; a radio group the ticked one. */
function valueOf(q: Pick<Question, 'controls' | 'multi'>): string | true | string[] | undefined {
  if (q.multi) {
    const picked = q.controls.filter((c) => c instanceof HTMLInputElement && c.checked).map((c) => c.value);
    return picked.length > 0 ? picked : undefined;
  }
  const first = q.controls[0]!;
  if (first instanceof HTMLInputElement && first.type === 'radio') {
    return q.controls.find((c) => c instanceof HTMLInputElement && c.checked)?.value || undefined;
  }
  if (first instanceof HTMLInputElement && first.type === 'checkbox') return first.checked ? true : undefined;
  return first.value === '' ? undefined : first.value;
}

function setHidden(form: HTMLFormElement, name: string, value: string | null | undefined): void {
  let input = form.querySelector<HTMLInputElement>(`input[type="hidden"][name="${name}"]`);
  if (!value) { input?.remove(); return; }
  if (!input) {
    input = document.createElement('input');
    input.type = 'hidden';
    input.name = name;
    form.append(input);
  }
  input.value = value;
}

/** Enhance every server-rendered form on the page. Returns a stop function. */
export function enhanceSiteForms(orgId: string, root: ParentNode = document): () => void {
  const stops: Array<() => void> = [];
  for (const form of root.querySelectorAll<HTMLFormElement>('form[data-owp-form]')) {
    const rows = rowsOf(form);
    const questions = rows.filter((r): r is Question => r.type === undefined);
    const show = (): void => {
      const values: Record<string, unknown> = {};
      for (const q of questions) values[q.key] = valueOf(q);
      const steps = formSteps(rows, values);
      const visible = new Set(steps.flatMap((st) => st.fields.map((q) => q.key)));
      const shownSteps = new Set(steps.map((st) => st.brk?.key));
      for (const r of rows) {
        if (r.type !== PAGE_BREAK || !r.when) continue;
        r.box.hidden = !shownSteps.has(r.key);
        const hint = r.box.querySelector<HTMLElement>('legend + [data-owp-when-hint]');
        if (hint) hint.hidden = true;
      }
      for (const q of questions) {
        if (!q.conditional) continue;
        const on = visible.has(q.key);
        q.box.hidden = !on;
        // A box group is never `required` box by box; one radio of a group carries it.
        q.controls.forEach((c, n) => {
          c.disabled = !on;
          c.required = on && q.required && !q.multi && n === 0;
        });
        // It is shown exactly when it applies, so the "used only when" note goes.
        const hint = q.box.querySelector<HTMLElement>('[data-owp-when-hint]');
        if (hint) hint.hidden = true;
      }
    };
    const onSubmit = (): void => {
      const key = getVisitorKey(orgId);
      setHidden(form, 'owp_session', key);
      const advertising = advertisingAllowedFor(orgId);
      setHidden(form, 'owp_consent', key || advertising ? consentTokenFor(orgId) : undefined);
      const click = advertising ? adClickFor(orgId) : undefined;
      setHidden(form, 'owp_gclid', click?.gclid);
      setHidden(form, 'owp_gbraid', click?.gbraid);
      setHidden(form, 'owp_wbraid', click?.wbraid);
      setHidden(form, 'owp_fbclid', click?.fbclid);
      setHidden(form, 'owp_fbclid_at', click?.fbclidAt === undefined ? undefined : String(click.fbclidAt));
      // The server wrote the tags of THIS address into the form. With analytics allowed,
      // a visit that arrived with tags on an earlier page still says so.
      if (key) for (const [k, v] of Object.entries(utmParams(visitSource(orgId).utm))) setHidden(form, `owp_${k}`, v);
    };
    show();
    form.addEventListener('input', show);
    form.addEventListener('change', show);
    form.addEventListener('submit', onSubmit);
    stops.push(() => {
      form.removeEventListener('input', show);
      form.removeEventListener('change', show);
      form.removeEventListener('submit', onSubmit);
    });
  }
  return () => { for (const s of stops) s(); };
}
