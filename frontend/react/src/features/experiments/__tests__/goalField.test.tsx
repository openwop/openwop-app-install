/**
 * The goal of a page test is picked from conversions the app really records, so the
 * name typed here is one the results will match. A funnel step test counts the step
 * itself, so it offers no list. Red when the list drifts from the recorded names, or
 * the edit is not handed back.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../../../i18n/index.js';
import { GoalField } from '../GoalField.js';

afterEach(cleanup);

describe('GoalField', () => {
  it('offers the recorded conversions on a page test and hands back the choice', () => {
    const onChange = vi.fn();
    const { container } = render(<GoalField label="Primary metric" value="conversion" onChange={onChange} disabled={false} surfaceKind="cms.page" />);
    const input = screen.getByLabelText(/Primary metric/);
    expect(input.getAttribute('list')).toBe(container.querySelector('datalist')?.id);
    expect([...container.querySelectorAll('option')].map((o) => o.value)).toEqual(['conversion', 'form.submitted', 'commerce.order.paid', 'cta.clicked']);
    fireEvent.change(input, { target: { value: 'form.submitted' } });
    expect(onChange).toHaveBeenCalledWith('form.submitted');
  });

  it('offers no list for a funnel step', () => {
    const { container } = render(<GoalField label="Primary metric" value="conversion" onChange={() => {}} disabled={false} surfaceKind="funnel.step" />);
    expect(container.querySelector('datalist')).toBeNull();
  });
});
