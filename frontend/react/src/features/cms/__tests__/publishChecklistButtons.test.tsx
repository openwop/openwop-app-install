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

  // ADR 0836 D9, corrected: the dialog reads what readers get. Sabotage: read the page's own
  // sections, or their base text only; leave the language or the shared section out of the name.
  it('names a note in a translation and in a shared section, and leads to the right one', () => {
    const onFix = vi.fn();
    const page: Page = { ...PAGE, sections: [
      { sectionId: 'own', type: 'hero', data: { heading: 'Spring sale' }, localizations: { es: { heading: '[TODO: título]' }, fr: { heading: 'Soldes' } } },
      { sectionId: 'ref', type: 'form', data: {}, ref: { sharedSectionId: 'sh1' } },
    ] };
    const resolvedSections = [page.sections[0]!, { sectionId: 'ref', type: 'form' as const, data: { formId: 'form:1', note: '[TODO: when you will answer]' } }];
    const checks = publishChecks(page, null, { baseLocale: 'en', locales: ['en', 'es', 'fr'], resolvedSections, livePictures: new Set<string>() });
    // Before it is known what readers see already, a note in a translation is a suggestion.
    expect(publishChecks(page, null, { baseLocale: 'en', locales: ['en', 'es', 'fr'], resolvedSections }).find((c) => c.id === 'todo:own:es')?.level).toBe('warn');
    expect(checks.filter((c) => c.level === 'block').map((c) => c.id)).toEqual(['todo:own:es', 'todo:ref']);
    render(<PublishChecklist page={page} sharedName={(id) => (id === 'sh1' ? 'Sign up' : undefined)} action="publish" checks={checks} busy={false} onConfirm={() => undefined} onFix={onFix} onClose={() => undefined} />);
    const inSpanish = screen.getByText(/Spring sale · español/);
    fireEvent.click(inSpanish.closest('li')!.querySelector('button')!);
    expect(onFix).toHaveBeenLastCalledWith(expect.objectContaining({ sectionId: 'own', locale: 'es' }));
    const shared = screen.getByText(/Sign up \(shared section\)/);
    fireEvent.click(shared.closest('li')!.querySelector('button')!);
    expect(onFix).toHaveBeenLastCalledWith(expect.objectContaining({ sharedSectionId: 'sh1' }));
    expect(screen.getByRole('button', { name: /Fix 2/ }).hasAttribute('disabled')).toBe(true);
  });
});
