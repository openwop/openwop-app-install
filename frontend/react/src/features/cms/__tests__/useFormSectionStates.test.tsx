/**
 * Campaign Studio PAG-12 — reading whether each form section's form is published:
 *  - the references: `form` sections and form heroes, the section's own org or the
 *    page's, and nothing for a section with no form chosen;
 *  - one forms list per org; `published` / `draft` from the list, `missing` when the
 *    list was read and lacks the form, `unknown` when the list could not be read;
 *  - nothing is read until the checklist is open, and no answer while loading;
 *  - an answer for an earlier set of references is never returned for a new one.
 *
 * Sabotage-witnessed: reporting an unreadable org as `missing`, and dropping the
 * `key` comparison on return, each turn a case red.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, cleanup, waitFor } from '@testing-library/react';
import type * as FC from '../../forms/formsClient.js';
import type { FormDef } from '../../forms/formsClient.js';
import type { Section } from '../cmsClient.js';

const api = vi.hoisted(() => ({ listForms: vi.fn<typeof FC.listForms>() }));
vi.mock('../../forms/formsClient.js', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>();
  return { ...orig, ...api };
});
const { formSectionRefs, useFormSectionStates } = await import('../useFormSectionStates.js');

const form = (formId: string, status: FormDef['status']): FormDef => ({ formId, orgId: 'o1', title: formId, status, fields: [], createToContact: false } as unknown as FormDef);
const SECTIONS: Section[] = [
  { sectionId: 's1', type: 'form', data: { formId: 'live' } },
  { sectionId: 's2', type: 'form', data: { formId: 'wip' } },
  { sectionId: 's3', type: 'form', data: { formId: 'gone' } },
  { sectionId: 's4', type: 'hero', data: { heading: 'Hi', visual: 'form', formId: 'elsewhere', orgId: 'o2' } },
  { sectionId: 's5', type: 'form', data: {} },
  { sectionId: 's6', type: 'hero', data: { heading: 'Hi', formId: 'ignored' } },
  { sectionId: 's7', type: 'richText', data: { text: 'x', formId: 'ignored' } },
];

beforeEach(() => {
  vi.clearAllMocks();
  api.listForms.mockImplementation(async (orgId) => {
    if (orgId === 'o1') return [form('live', 'published'), form('wip', 'draft')];
    throw new Error('403');
  });
});
afterEach(cleanup);

describe('PAG-12 — form section states', () => {
  it('finds the form references and whose org each belongs to', () => {
    expect(formSectionRefs(SECTIONS, 'o1')).toEqual([
      { sectionId: 's1', orgId: 'o1', formId: 'live' },
      { sectionId: 's2', orgId: 'o1', formId: 'wip' },
      { sectionId: 's3', orgId: 'o1', formId: 'gone' },
      { sectionId: 's4', orgId: 'o2', formId: 'elsewhere' },
    ]);
  });

  it('reads nothing until the checklist is open', () => {
    const { result } = renderHook(() => useFormSectionStates('o1', SECTIONS, false));
    expect(result.current).toBeUndefined();
    expect(api.listForms).not.toHaveBeenCalled();
  });

  it('answers per section, one list per org, and never calls an unreadable org missing', async () => {
    const { result } = renderHook(() => useFormSectionStates('o1', SECTIONS, true));
    expect(result.current, 'no claim while loading').toBeUndefined();
    await waitFor(() => expect(result.current).toBeDefined());
    expect([...result.current!]).toEqual([['s1', 'published'], ['s2', 'draft'], ['s3', 'missing'], ['s4', 'unknown']]);
    expect(api.listForms.mock.calls.map((c) => c[0]).sort()).toEqual(['o1', 'o2']);
  });

  it('a page with no form sections is known at once, with no read', async () => {
    const none: Section[] = [{ sectionId: 's7', type: 'richText', data: { text: 'x' } }];
    const { result } = renderHook(() => useFormSectionStates('o1', none, true));
    await waitFor(() => expect(result.current).toBeDefined());
    expect(result.current!.size).toBe(0);
    expect(api.listForms).not.toHaveBeenCalled();
  });

  it('an answer for the old references is not returned for new ones', async () => {
    const first: Section[] = [{ sectionId: 's1', type: 'form', data: { formId: 'live' } }];
    const second: Section[] = [{ sectionId: 's1', type: 'form', data: { formId: 'wip' } }];
    const { result, rerender } = renderHook(({ sections }) => useFormSectionStates('o1', sections, true), { initialProps: { sections: first } });
    await waitFor(() => expect(result.current?.get('s1')).toBe('published'));
    let release: (v: FormDef[]) => void = () => undefined;
    api.listForms.mockImplementationOnce(() => new Promise<FormDef[]>((r) => { release = r; }));
    rerender({ sections: second });
    expect(result.current, 'the published answer was for another form').toBeUndefined();
    release([form('live', 'published'), form('wip', 'draft')]);
    await waitFor(() => expect(result.current?.get('s1')).toBe('draft'));
  });
});
