/**
 * unique-kill: frontend/react/src/features/cms/PageTemplatePicker.tsx — the template picker handing over the wrong template, or a failed read shown as no template matches
 *
 * Campaign Studio PAG-06 — the page template picker.
 *
 * Sabotages (each run, each red): the industry filter ignored reds 2; a failed read
 * shown as "no template matches" reds 3; "Use" handing over the wrong template reds 1;
 * the preview dropping section order reds 1.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type * as CC from '../cmsClient.js';

const listPageTemplates = vi.fn<typeof CC.listPageTemplates>();
vi.mock('../cmsClient.js', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  listPageTemplates: (...a: Parameters<typeof CC.listPageTemplates>) => listPageTemplates(...a),
}));
const { PageTemplatePicker } = await import('../PageTemplatePicker.js');

const tpl = (templateId: string, goal: string, industry: string): CC.PageTemplate => ({
  templateId, name: `T ${templateId}`, description: `about ${templateId}`, goal, industry,
  sections: [{ type: 'hero', data: { heading: `[${templateId} headline]` } }, { type: 'faq', data: { heading: 'Questions', items: [] } }, { type: 'cta', data: { label: 'Go' } }],
});
const LIB: CC.PageTemplateLibrary = { goals: ['lead', 'sale'], industries: ['general', 'saas'], templates: [tpl('a', 'lead', 'general'), tpl('b', 'lead', 'saas'), tpl('c', 'sale', 'saas')] };
const ids = (): Array<string | null> => screen.queryAllByTestId('template-card').map((c) => c.getAttribute('data-template'));
afterEach(() => { cleanup(); listPageTemplates.mockClear(); });

describe('PAG-06 — PageTemplatePicker', () => {
  it('1. each template shows its sections in order, and "Use" hands over that template', async () => {
    listPageTemplates.mockImplementation(async () => LIB);
    const onUse = vi.fn();
    render(<PageTemplatePicker orgId="org:1" busy={false} onUse={onUse} onClose={() => undefined} />);
    await screen.findAllByTestId('template-card');
    expect(listPageTemplates).toHaveBeenCalledWith('org:1');
    const list = screen.getByRole('list', { name: 'Sections in T b' });
    expect(within(list).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Hero: [b headline]', 'FAQ: Questions', 'Call to action']);
    // The card draws the page: one picture a section, in order, and nothing for a screen reader.
    expect(screen.getAllByTestId('template-card')[1]!.querySelectorAll('.cms-tpl-strip[aria-hidden="true"] > .cms-sk')).toHaveLength(3);
    fireEvent.click(screen.getByRole('button', { name: 'Use the T b template' }));
    expect(onUse.mock.calls).toEqual([[LIB.templates[1]]]);
  });

  it('2. goal and industry narrow the list together; no match says so', async () => {
    listPageTemplates.mockImplementation(async () => LIB);
    render(<PageTemplatePicker orgId="org:1" busy={false} onUse={() => undefined} onClose={() => undefined} />);
    await screen.findAllByTestId('template-card');
    expect(ids()).toEqual(['a', 'b', 'c']);
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'lead' } });
    expect(ids()).toEqual(['a', 'b']);
    fireEvent.change(screen.getByLabelText('Industry'), { target: { value: 'saas' } });
    expect(ids()).toEqual(['b']);
    fireEvent.change(screen.getByLabelText('Goal'), { target: { value: 'sale' } });
    fireEvent.change(screen.getByLabelText('Industry'), { target: { value: 'general' } });
    expect(ids()).toEqual([]);
    expect(screen.getByTestId('templates-none')).toBeTruthy();
  });

  it('3. a failed read is said, and is not shown as "no template matches"', async () => {
    listPageTemplates.mockImplementation(async () => { throw new Error('down'); });
    render(<PageTemplatePicker orgId="org:1" busy={false} onUse={() => undefined} onClose={() => undefined} />);
    expect((await screen.findAllByText(/Could not read the templates/)).length).toBeGreaterThan(0);
    expect(screen.queryByTestId('templates-none')).toBeNull();
    listPageTemplates.mockImplementation(async () => LIB);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect((await screen.findAllByTestId('template-card')).length).toBe(3);
  });

  it('4. while a page is being created, "Use" is disabled', async () => {
    listPageTemplates.mockImplementation(async () => LIB);
    render(<PageTemplatePicker orgId="org:1" busy onUse={() => undefined} onClose={() => undefined} />);
    await screen.findAllByTestId('template-card');
    expect((screen.getByRole('button', { name: 'Use the T a template' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
