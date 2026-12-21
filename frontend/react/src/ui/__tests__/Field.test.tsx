import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { TextField, TextareaField, SelectField, Field, CheckboxField } from '../Field.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

afterEach(cleanup);

/** The text of every element `aria-describedby` points at, in order. */
const describedTexts = (el: HTMLElement): string[] =>
  (el.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? `<missing #${id}>`);

/**
 * Proves the Field primitive's accessibility contract — the wiring every
 * hand-rolled label/input in the app was missing
 * (jsx-a11y/label-has-associated-control): label↔control association,
 * aria-describedby for help+error, and aria-invalid on error.
 */
describe('Field primitive accessibility wiring', () => {
  it('associates the label with the input (getByLabelText resolves)', () => {
    render(<TextField label="Display name" value="x" onChange={() => {}} />);
    expect(screen.getByLabelText('Display name')).toBeTruthy();
  });

  it('wires help text via aria-describedby', () => {
    render(<TextField label="Email" help="We never share it" value="" onChange={() => {}} />);
    const input = screen.getByLabelText('Email');
    expect(describedTexts(input)).toEqual(['We never share it']);
  });

  it('sets aria-invalid and an alert when error is present, and describes the control by help + error', () => {
    render(<TextField label="Token" help="From your dashboard" error="Required" value="" onChange={() => {}} />);
    const input = screen.getByLabelText('Token');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Required');
    // The error is wired into aria-describedby too (after the help), so a screen
    // reader reads it when the control takes focus — not only once as an alert.
    expect(describedTexts(input)).toEqual(['From your dashboard', 'Required']);
  });

  it('marks required fields with aria-required', () => {
    render(<TextField label="Name" required value="" onChange={() => {}} />);
    expect(screen.getByLabelText(/Name/).getAttribute('aria-required')).toBe('true');
  });

  it('works for textarea and select too', () => {
    render(<TextareaField label="Notes" value="" onChange={() => {}} />);
    expect(screen.getByLabelText('Notes').tagName).toBe('TEXTAREA');
    cleanup();
    render(
      <SelectField label="Kind" value="a" onChange={() => {}}>
        <option value="a">A</option>
      </SelectField>,
    );
    expect(screen.getByLabelText('Kind').tagName).toBe('SELECT');
  });

  it('supports a render-prop control with full wiring', () => {
    render(
      <Field label="Custom" error="bad">
        {(w) => <input {...w} data-testid="c" />}
      </Field>,
    );
    const input = screen.getByTestId('c');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText('Custom')).toBe(input);
  });
});

describe('CheckboxField label register (RFCW-UX-7)', () => {
  it('the option text rides .field-check-label — content in sans, not the mono caption register', () => {
    render(<CheckboxField label="Auto-translate on submit" />);
    const label = screen.getByText('Auto-translate on submit').closest('label');
    expect(label?.classList.contains('field-check-label')).toBe(true);
  });
});

// ── Folded from FieldNotch.test.tsx (test-file cap) ──
describe('FieldNotch', () => {
/**
 * ADR 1267, D5 reversal (2026-12-20) — the notched label contract.
 *
 * The label of a text field sits in a gap in the outline's top border. CSS does
 * the placing (styles/primitives/material3.css "1b. Notched labels"); it can do
 * so only while the markup keeps one shape, and the shape is what an adopter's
 * form kit mirrors. This file pins both halves:
 *
 *  1. Markup: `<Field>` and its typed wrappers render `.field > label.field-label`
 *     as the FIRST child with the control (or the Combobox wrap) IMMEDIATELY
 *     after it; the label is a real <label> associated by `htmlFor`, never a
 *     placeholder; a long label stays whole in the DOM (the accessible name is
 *     the full text) and a plain-text label carries it as `title` too;
 *     `labelPlacement="above"` is the opt-out class; a checkbox is untouched.
 *  2. Stylesheet: the notch rules key on exactly that shape, exclude the
 *     selection controls, truncate with an ellipsis inside the side insets, use
 *     logical (RTL-safe) insets only, paint the notch from `--field-notch-bg`
 *     over `--field-notch-fill`, and colour the label for focus, error and
 *     disabled.
 *
 * Ceiling: jsdom neither lays out nor evaluates the `:has(+ …)` chains (nwsapi
 * rejects them), so placement itself is checked by screenshot in a real browser
 * (the PR's light/dark × 1280/390 set), not here.
 *
 * Sabotage that turns it red (witnessed 2026-12-20): rendering the help text
 * between the label and the control in `Field` (case 1), dropping `title`
 * (long-label case), swapping `margin-inline-start` for `margin-left` in the
 * notch rule (RTL case), and removing `[type="checkbox"]` from the control list.
 */

afterEach(cleanup);

const LONG = 'The trades and engineers decide late by';

/** The label must be the wrapper's first child and the control its very next sibling. */
function expectNotchShape(control: HTMLElement): HTMLLabelElement {
  const wrapper = control.closest('.field');
  expect(wrapper, 'control sits in a .field').not.toBeNull();
  const label = wrapper!.firstElementChild as HTMLLabelElement;
  expect(label.tagName).toBe('LABEL');
  expect(label.classList.contains('field-label')).toBe(true);
  expect(label.nextElementSibling).toBe(control);
  expect(label.htmlFor).toBe(control.id);
  return label;
}

describe('notched label markup (ui/Field)', () => {
  it('TextField, SelectField and TextareaField put the label first and the control right after it', () => {
    render(
      <>
        <TextField label="Project name" help="Shown to the client" error="Required" value="" onChange={() => {}} />
        <SelectField label="Project type" value="a" onChange={() => {}}><option value="a">A</option></SelectField>
        <TextareaField label="Notes" value="" onChange={() => {}} />
      </>,
    );
    for (const name of ['Project name', 'Project type', 'Notes']) expectNotchShape(screen.getByLabelText(name));
    // Help and error hang AFTER the control, so they never sit between label and field.
    const input = screen.getByLabelText('Project name');
    expect(input.nextElementSibling?.className).toBe('field-help');
    expect(input.nextElementSibling?.nextElementSibling?.className).toBe('field-error');
  });

  it('the label is the accessible name, not a placeholder, so a placeholder still shows under it', () => {
    render(<TextField label="Site address" placeholder="e.g. 14 Bellhaven Lane" value="" onChange={() => {}} />);
    const input = screen.getByLabelText('Site address');
    expect(input.getAttribute('placeholder')).toBe('e.g. 14 Bellhaven Lane');
    expect(screen.getByText('Site address').tagName).toBe('LABEL');
  });

  it('a long label stays whole for assistive tech and carries its full text as a title', () => {
    render(<TextField label={LONG} value="" onChange={() => {}} required />);
    const input = screen.getByLabelText(new RegExp(`^${LONG}`));
    const label = expectNotchShape(input);
    expect(label.textContent).toBe(`${LONG}*`);
    expect(label.title).toBe(LONG);
  });

  it('a label that is a node gets no title (there is no plain text to repeat)', () => {
    render(<TextField label={<span>Budget <em>cap</em></span>} value="" onChange={() => {}} />);
    expect(screen.getByLabelText('Budget cap').closest('.field')!.querySelector('label')!.hasAttribute('title')).toBe(false);
  });

  it('labelPlacement="above" is the opt-out class; the default adds nothing', () => {
    render(
      <>
        <TextField label="Stacked" labelPlacement="above" className="extra" value="" onChange={() => {}} />
        <TextField label="Notched" value="" onChange={() => {}} />
      </>,
    );
    expect(screen.getByLabelText('Stacked').closest('.field')!.className).toBe('field field--label-above extra');
    expect(screen.getByLabelText('Notched').closest('.field')!.className).toBe('field');
  });

  it('a render-prop Field keeps the shape, and a checkbox keeps its label after the box', () => {
    render(
      <>
        <Field label="Custom">{(w) => <input {...w} />}</Field>
        <CheckboxField label="Send me updates" />
      </>,
    );
    expectNotchShape(screen.getByLabelText('Custom'));
    const box = screen.getByLabelText('Send me updates');
    expect(box.closest('.field')).toBeNull();
    expect(box.parentElement!.tagName).toBe('LABEL');
  });
});

describe('notched label stylesheet (material3.css 1b)', () => {
  const css = readFileSync(join(process.cwd(), 'src', 'styles', 'primitives', 'material3.css'), 'utf8');
  const start = css.indexOf('1b. Notched labels');
  const end = css.indexOf('/* Combobox menu');
  const notch = css.slice(start, end);
  const mainRule = notch.slice(notch.indexOf(':where(body:has(.app-shell, .app-gate)) :is('), notch.indexOf('/* The wrapper'));

  it('exists, is app-scoped, and keys on the Field shape, the lone wrapper, and the wrapping label', () => {
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    expect(mainRule).toContain('.field > label:first-child');
    expect(mainRule).toContain('label:first-child');
    expect(mainRule).toContain('> span:first-child');
    expect(mainRule).toContain('.ui-combobox__wrap');
    expect(mainRule).toContain('.field--label-above');
    expect(mainRule).toMatch(/\.sr-only, \.visually-hidden/);
  });

  it('leaves the selection controls, file inputs and search pills alone', () => {
    for (const type of ['checkbox', 'radio', 'range', 'color', 'file', 'search', 'hidden', 'submit', 'button']) {
      expect(mainRule, type).toContain(`[type="${type}"]`);
    }
    expect(mainRule).toContain('input:not(');
  });

  it('truncates long labels inside the side insets with an ellipsis', () => {
    expect(mainRule).toContain('max-inline-size: calc(100% - 2 * var(--space-3));');
    expect(mainRule).toContain('text-overflow: ellipsis;');
    expect(mainRule).toContain('white-space: nowrap;');
    expect(mainRule).toContain('overflow: hidden;');
  });

  it('uses logical insets only, so RTL mirrors it', () => {
    expect(mainRule).toContain('margin-inline-start: var(--space-3);');
    expect(mainRule).not.toMatch(/\b(margin|padding)-(left|right)\b|\b(left|right):/);
  });

  it('paints the notch from the surface above and the field fill below, and sits half over the outline', () => {
    expect(mainRule).toContain('background: linear-gradient(to bottom, var(--field-notch-bg) 50%, var(--field-notch-fill) 50%);');
    expect(mainRule).toContain('margin: 0 0 calc(var(--field-notch-line) / -2);');
    expect(mainRule).toContain('position: relative;');
    expect(css).toMatch(/--field-notch-bg: var\(--paper\);/);
    expect(notch).toMatch(/\.surface-inset \{ --field-notch-bg: var\(--paper-2\); \}/);
    expect(notch).toMatch(/details:where\([\s\S]*\{ --field-notch-bg: var\(--surface-low\); \}/);
  });

  it('colours the label for focus, error and disabled', () => {
    expect(notch).toMatch(/:has\(\+ :focus-within\) \{ color: var\(--focus-ring-color, var\(--clay-text\)\); \}/);
    expect(notch).toMatch(/:has\(\+ \[aria-invalid="true"\]\),[\s\S]*:has\(\+ \* \[aria-invalid="true"\]\) \{ color: var\(--color-danger-text\); \}/);
    expect(notch).toMatch(/:has\(\+ :disabled\) \{ color: var\(--ink-3\); --field-notch-fill: var\(--surface-low\); \}/);
  });
});
});
