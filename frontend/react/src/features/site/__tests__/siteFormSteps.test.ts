/**
 * ADR 0558 — the visitor runtime on a server-rendered multi-page form. With no
 * script every step is a `<fieldset data-owp-step>` on one page; with the
 * runtime a step the answers skip is hidden and its questions are disabled, so
 * they are never posted (the server would refuse them). The markup is the shape
 * `backend …/features/forms/siteForm.ts` `fieldsHtml` emits (pinned there).
 *
 * Red when the runtime stops reading `[data-owp-step]` rows, or stops disabling
 * the questions of a skipped step.
 *
 * unique-kill: frontend/react/src/features/site/siteForm.ts — the runtime stops disabling the questions of a skipped step
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { enhanceSiteForms } from '../siteForm.js';

const WHEN = JSON.stringify({ type: 'equals', left: 'fields.kind', right: 'company' }).replace(/"/g, '&quot;');
const HTML = `<form data-owp-form method="post" action="?owp_form=s1#owp-form-s1">
<div data-owp-field="kind"><label for="k">Kind</label><select id="k" name="f_kind"><option value=""></option><option value="person">person</option><option value="company">company</option></select></div>
<fieldset data-owp-step="step_co" data-owp-when="${WHEN}">
<legend>Company details</legend>
<p data-owp-when-hint><small>Used only when…</small></p>
<div data-owp-field="company" data-owp-required><label for="c">Company</label><input type="text" id="c" name="f_company" required></div>
</fieldset>
<button type="submit">Submit</button></form>`;

beforeEach(() => { document.body.innerHTML = HTML; });
afterEach(() => { document.body.innerHTML = ''; });

const step = (): HTMLElement => document.querySelector('[data-owp-step="step_co"]')!;
const company = (): HTMLInputElement => document.querySelector('#c')!;
function choose(value: string): void {
  const select = document.querySelector<HTMLSelectElement>('#k')!;
  select.value = value;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('ADR 0558 — a server-rendered multi-page form with the visitor runtime', () => {
  it('hides a skipped step with its questions, and shows it when the answers reach it', () => {
    const stop = enhanceSiteForms('org-steps');
    expect(step().hidden).toBe(true);
    expect(company().disabled).toBe(true);
    company().value = 'stale';
    expect(Object.fromEntries(new FormData(document.querySelector('form')!))).not.toHaveProperty('f_company');

    choose('company');
    expect(step().hidden).toBe(false);
    expect(company().disabled).toBe(false);
    expect(company().required).toBe(true);
    expect(step().querySelector<HTMLElement>('[data-owp-when-hint]')!.hidden).toBe(true);
    stop();
  });
});
