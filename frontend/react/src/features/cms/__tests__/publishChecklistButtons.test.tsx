/**
 * Campaign Studio PAG-12 — what the pre-publish dialog says for the two new checks:
 * a button with no link is named with its section and offers "Show me"; a page whose
 * visits are not counted says so and offers no "Show me" (there is nothing on the
 * page to fix); neither stops Publish.
 *
 * Sabotage-witnessed: making either finding a `block` reds the last assertion.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { PublishChecklist } from '../PublishChecklist.js';
import { publishChecks } from '../publishChecks.js';
import type { Page } from '../cmsClient.js';

afterEach(cleanup);

const PAGE: Page = {
  pageId: 'p1', title: 'Launch', slug: 'launch', status: 'draft', version: 1, updatedAt: '2026-10-05T00:00:00Z',
  sections: [
    { sectionId: 'sec:hero', type: 'hero', data: { heading: 'Spring sale', ctaLabel: 'Buy', ctaUrl: '', ctaLabel2: 'Tour', ctaUrl2: '' } },
    { sectionId: 'sec:cta', type: 'cta', data: { heading: 'Ready?', label: 'Start', url: '' } },
  ],
};

describe('PAG-12 — the pre-publish dialog', () => {
  it('names each section with a dead button, says visits are not counted, and still lets the page publish', () => {
    const onFix = vi.fn(); const onConfirm = vi.fn();
    const checks = publishChecks(PAGE, null, { baseLocale: 'en', locales: ['en'], measured: false });
    render(<PublishChecklist page={PAGE} action="publish" checks={checks} busy={false} onConfirm={onConfirm} onFix={onFix} onClose={() => undefined} />);

    const two = screen.getByText(/has 2 buttons with no link: pressing them does nothing\.$/);
    expect(two.textContent).toContain('Spring sale');
    const one = screen.getByText(/has 1 button with no link: pressing it does nothing\.$/);
    expect(one.textContent).toContain('Ready?');
    fireEvent.click(one.closest('li')!.querySelector('button')!);
    expect(onFix).toHaveBeenCalledWith(expect.objectContaining({ id: 'deadbutton:sec:cta', sectionId: 'sec:cta', fixOn: 'section' }));

    const unmeasured = screen.getByText('Visits to this page will not be counted: Analytics is turned off for this workspace.');
    expect(unmeasured.closest('li')!.querySelector('button'), 'nothing on the page fixes it').toBeNull();

    expect(checks.filter((c) => c.level === 'block')).toEqual([]);
  });
});
