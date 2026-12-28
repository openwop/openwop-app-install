import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { RenderSection } from '../SectionRenderer.js';
import { SectionFields } from '../SectionsEditor.js';
import type { Section } from '../cmsClient.js';
import i18n from '../../../i18n/index.js';
vi.mock('../../forms/render/PublicFormRenderer.js', () => ({ PublicFormRenderer: ({ formId }: { formId: string }) => <form aria-label={`Existing ${formId}`}><label>Email<input type="email" /></label></form> }));
afterEach(cleanup);
const view = (type: Section['type'], data: Record<string, unknown>) => render(<MemoryRouter><RenderSection section={{ sectionId: 'editorial', type, data }} mode="public" /></MemoryRouter>);
describe('CMS editorial layouts', () => {
  it('keeps quotes, emphasis and source labels readable and escapes markup', () => {
    const { container } = view('richText', { heading: 'Tuesday', quote: '<script>Small teams', lede: 'It worked in the demo.', text: '**Inspect** the result.', sources: ['Fortune, 2024'] });
    expect(container.querySelector('.fp-prose__body strong')?.textContent).toBe('Inspect');
    expect(container.querySelector('blockquote')?.textContent).toBe('<script>Small teams');
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByText('Fortune, 2024')).toBeTruthy();
  });
  it('uses the merged columns incidents renderer beside editorial sections', () => {
    const { container } = view('columns', { heading: 'Tuesday', layout: 'incidents', columns: [{ title: '', eyebrow: '09:12 — Follow-up', text: '**Stopped** before sending.', icon: 'clock' }] });
    expect(screen.getByText('09:12 — Follow-up')).toBeTruthy();
    expect(container.querySelector('.fp-incidents__list')?.tagName).toBe('OL');
    expect(container.querySelector('.fp-incident strong')?.textContent).toBe('Stopped');
    expect(container.querySelector('.fp-editorial')).toBeNull();
  });
  it('preserves the screenshot and inline citations with editorial labels', () => {
    const { container } = view('richText', {
      visual: 'image', imageToken: 'existing-shot', alt: 'Product screenshot',
      text: 'Read `the guide`.', sources: true, sourceLabels: ['Named source'],
    });
    expect(screen.getByRole('img', { name: 'Product screenshot' })).toBeTruthy();
    expect(container.querySelector('cite')?.textContent?.trim()).toBe('the guide');
    expect(screen.getByText('Named source')).toBeTruthy();
  });
  it('loads the existing public form beside the hero with the original form anchor', async () => {
    const { container } = view('hero', { heading: 'Talk to us', visual: 'form', formHeading: 'Tell us about your business', formId: 'form:existing' });
    expect(await screen.findByRole('form', { name: 'Existing form:existing' })).toBeTruthy();
    expect(container.querySelector('#tell-us-about-your-business')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Talk to us');
  });
  it('offers a keyboard-operable pause/play toggle only for an authored loop', () => {
    const { container } = view('hero', { heading: 'An event log', visual: 'run', loop: true });
    const pause = screen.getByRole('button', { name: i18n.t('cms:runLogPause') });
    fireEvent.click(pause);
    expect(container.querySelector('.fp-run-loop.is-paused')).toBeTruthy();
    // The label carries the state, as the film buttons do: no aria-pressed as well, which would say it twice.
    expect(screen.getByRole('button', { name: i18n.t('cms:runLogPlay') }).hasAttribute('aria-pressed')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('cms:runLogPlay') }));
    expect(container.querySelector('.fp-run-loop.is-paused')).toBeNull();
  });
  it('edits a quote without dropping the section’s existing text or source labels', () => {
    const onChange = vi.fn();
    const data = { text: 'Keep this prose.', sources: ['Original source'], quote: 'Original quote' };
    render(<MemoryRouter><SectionFields section={{ sectionId: 'edit', type: 'richText', data }} assets={[]} onChange={onChange} /></MemoryRouter>);
    fireEvent.change(screen.getByRole('textbox', { name: i18n.t('cms:editorialQuote') }), { target: { value: 'New quote' } });
    expect(onChange).toHaveBeenLastCalledWith({ ...data, quote: 'New quote' });
  });
  it('puts CTA fine print after the button', () => {
    const { container } = view('cta', { label: 'Talk', url: '/talk', note: 'No obligation.' });
    expect(container.querySelector('.fp-cta__actions .fp-btn')?.nextElementSibling?.textContent).toBe('No obligation.');
  });
});
