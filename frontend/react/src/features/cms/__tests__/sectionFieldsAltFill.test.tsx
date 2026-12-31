/**
 * ADR 1100 D2 — the wiring: picking a library image in a CMS section's editor
 * fills the section's empty alt with the image's description, on the base layer
 * only.
 *
 * Red when: `SectionFields` stops wrapping `onChange` (case 1), or fills a locale
 * overlay with the base-language text (case 2).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act } from '@testing-library/react';
import { SectionFields } from '../SectionsEditor.js';
import { KeptTexts, keptTexts, tooLong } from '../TextLimits.js';
import type { MediaAssetRef, Section } from '../cmsClient.js';

const assets: MediaAssetRef[] = [
  { assetId: 'a1', name: 'bike.png', serveUrl: '/s/t1', serveToken: 't1', altText: 'A red bicycle against a brick wall', altTextSource: 'ai' },
];
const section: Section = { sectionId: 's1', type: 'image', data: { token: '', alt: '' } };

afterEach(cleanup);

/** The media-token picker: the select that offers the library's tokens. */
const tokenSelect = (c: HTMLElement): HTMLSelectElement => {
  const sel = [...c.querySelectorAll('select')].find((x) => x.querySelector('option[value="t1"]'));
  if (!sel) throw new Error('no media-token select rendered — the test would be vacuous');
  return sel;
};

// ADR 1377 item 27. Sabotage: drop the checkbox; keep it on a translation; keep the word for a new picture.
describe('SectionFields — a picture that is decoration', () => {
  it('is said on purpose, on the base layer, and about this picture only', () => {
    const onChange = vi.fn();
    const at = (data: Record<string, unknown>, baseData?: Record<string, unknown>): HTMLElement => { cleanup(); return render(<SectionFields section={{ ...section, data }} assets={assets} onChange={onChange} {...(baseData ? { baseData } : {})} />).container; };
    const box = (c: HTMLElement): HTMLInputElement | undefined => [...c.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find((x) => x.labels?.[0]?.textContent?.includes('Decorative'));
    const c = at({ token: 't0' });
    expect(box(c)!.checked).toBe(false);
    act(() => { fireEvent.click(box(c)!); });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ token: 't0', decorative: true }));
    const plain = at({ token: 't0', decorative: true });
    expect(box(plain)!.checked).toBe(true);
    expect([...plain.querySelectorAll('label')].some((l) => l.textContent === 'Alt text')).toBe(false);
    act(() => { fireEvent.change(tokenSelect(plain), { target: { value: 't1' } }); });
    expect(onChange.mock.lastCall![0]).toMatchObject({ token: 't1', alt: assets[0]!.altText });
    expect(onChange.mock.lastCall![0]).not.toHaveProperty('decorative');
    expect(box(at({}, { token: 't0', alt: 'A' }))).toBeUndefined();
  });
});

// ADR 1377 item 27. Sabotage: give the box a `maxLength`; drop the note; look past a text whose
// box is not in view; count a translation as the base.
describe('SectionFields — text past its limit', () => {
  const open = (type: Section['type'], data: Record<string, unknown>): HTMLElement =>
    render(<SectionFields section={{ sectionId: 's', type, data }} assets={[]} onChange={() => undefined} />).container;
  const boxWith = (c: HTMLElement, value: string): HTMLTextAreaElement | HTMLInputElement =>
    [...c.querySelectorAll<HTMLTextAreaElement>('textarea, input')].find((x) => x.value === value)!;

  it('counts near the limit, says by how much past it, on the field itself, and cuts nothing', () => {
    const words = 'x'.repeat(290);
    const c = open('richText', { text: 'T', lede: words });
    const box = boxWith(c, words);
    expect(box.getAttribute('maxlength')).toBeNull();
    expect(box.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(box.getAttribute('aria-describedby')!)?.textContent).toMatch(/^290 of 280 characters\. Shorten it by 10\./);
    cleanup();
    const near = open('richText', { text: 'T', lede: 'x'.repeat(280) });
    const ok = boxWith(near, 'x'.repeat(280));
    expect(ok.getAttribute('aria-invalid')).toBeNull();
    expect(document.getElementById(ok.getAttribute('aria-describedby')!)?.textContent).toBe('280 of 280 characters');
    cleanup();
    expect(open('richText', { text: 'T', lede: 'short' }).querySelector('[data-limit]')).toBeNull();
  });

  it('knows every text of a section, in lists and in each language', () => {
    const of = (data: Record<string, unknown>, localizations?: Section['localizations']): string | undefined => tooLong({ type: 'faq', data, ...(localizations ? { localizations } : {}) })?.path;
    expect(of({ items: [{ q: 'Q', a: 'A' }] })).toBeUndefined();
    expect(of({ items: [{ q: 'Q', a: 'A' }, { q: 'x'.repeat(5001), a: 'A' }] })).toBe('items/1/q');
    expect(of({ items: [] }, { es: { heading: 'x'.repeat(5001) } })).toBe('heading');
  });

  // Sabotage: compare without the field; mark a kept text as wrong; let a changed one stay.
  it('a text stored before the limit stays until it is changed, and says so', () => {
    const lede = 'x'.repeat(290);
    const stored = { type: 'richText' as const, data: { text: 'T', lede } };
    const kept = keptTexts([stored]);
    expect(tooLong(stored)?.path).toBe('lede');
    expect(tooLong(stored, kept)).toBeUndefined();
    expect(tooLong({ ...stored, data: { ...stored.data, lede: `${lede}!` } }, kept)?.path).toBe('lede');
    expect(tooLong({ ...stored, data: { text: 'T', heading: lede } }, kept)?.path).toBe('heading');
    // A translation of it may be long too; one of a short text may not.
    expect(tooLong({ ...stored, localizations: { es: { lede: 'y'.repeat(300) } } }, kept)).toBeUndefined();
    expect(tooLong({ ...stored, localizations: { es: { heading: 'y'.repeat(300) } } }, kept)?.path).toBe('heading');
    const show = (data: Record<string, unknown>): HTMLElement => {
      cleanup();
      return render(<KeptTexts.Provider value={kept}><SectionFields section={{ sectionId: 's', type: 'richText', data }} assets={[]} onChange={() => undefined} /></KeptTexts.Provider>).container;
    };
    const box = boxWith(show(stored.data), lede);
    expect(box.getAttribute('aria-invalid')).toBeNull();
    const note = document.getElementById(box.getAttribute('aria-describedby')!)!;
    expect(note.textContent).toMatch(/^290 of 280 characters\. It was saved before this limit and stays as it is/);
    expect(note.querySelector('.field-error')).toBeNull();
    expect(boxWith(show({ text: 'T', lede: `${lede}!` }), `${lede}!`).getAttribute('aria-invalid')).toBe('true');
  });
});

describe('SectionFields — alt from the library', () => {
  it('picking an image fills the empty alt', () => {
    const onChange = vi.fn();
    const { container } = render(<SectionFields section={section} assets={assets} onChange={onChange} />);
    fireEvent.change(tokenSelect(container), { target: { value: 't1' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ token: 't1', alt: 'A red bicycle against a brick wall' }));
  });

  it('a locale overlay is not filled with the base-language description', () => {
    const onChange = vi.fn();
    const { container } = render(<SectionFields section={section} assets={assets} onChange={onChange} baseData={{ token: 't0', alt: 'Base' }} />);
    fireEvent.change(tokenSelect(container), { target: { value: 't1' } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ token: 't1', alt: '' }));
  });

  // The Browse button awaits the picker, then calls the onChange it captured
  // BEFORE the pick, so the alt must come from the host's lookup at CALL time
  // (CmsPage keeps it current through a ref the pick updates). Red when the
  // wrapper resolves alts from the render-time `assets` instead: the freshly
  // uploaded asset is not in them and nothing fills. CmsPage's ref itself is
  // not covered here.
  it('a Browse pick of an asset the editor had not loaded still fills, through the host lookup', async () => {
    const onChange = vi.fn();
    const known = new Map<string, string>();
    let resolvePick: (t: string | null) => void = () => {};
    const onPickMedia = () => new Promise<string | null>((r) => { resolvePick = r; });
    const { getByRole } = render(<SectionFields section={section} assets={assets} onChange={onChange} onPickMedia={onPickMedia} libraryAlt={(tok) => known.get(tok)} />);
    fireEvent.click(getByRole('button', { name: /Browse/i }));
    known.set('t-new', 'A freshly uploaded chart'); // the host learns the asset during the pick
    await act(async () => { resolvePick('t-new'); });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ token: 't-new', alt: 'A freshly uploaded chart' }));
  });

  it('a fill is shown on screen, not only announced', () => {
    const { container } = render(<SectionFields section={section} assets={assets} onChange={vi.fn()} />);
    fireEvent.change(tokenSelect(container), { target: { value: 't1' } });
    expect(container.querySelector('[data-alt-fill-note]')?.textContent).toMatch(/media library/);
  });
});
