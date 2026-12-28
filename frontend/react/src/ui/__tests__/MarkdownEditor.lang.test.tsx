/**
 * ADR 0914 (Book AI P9) — MarkdownEditor `lang`: the content language reaches
 * the textarea and the rendered preview, and NOT the toolbar (UI language).
 * Red under: dropping the prop, tagging the whole editor, or tagging the empty
 * "nothing to preview" message (UI text), or tagging the preview when no `lang` is
 * given. Sabotage-witnessed: w55g1-ml-* (round 1), w55g1-ml-*-r2 (round 2).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MarkdownEditor, dropDraft } from '../MarkdownEditor.js';

afterEach(() => cleanup());

const mount = (props: { value: string; lang?: string }) =>
  render(createElement(MarkdownEditor, { value: props.value, onChange: () => {}, ...(props.lang ? { lang: props.lang } : {}) }));

const openPreview = () => fireEvent.click(screen.getByRole('button', { name: 'Preview' }));

describe('MarkdownEditor lang (ADR 0914)', () => {
  it('tags the textarea with the content language', () => {
    const { container } = mount({ value: 'Bonjour', lang: 'fr' });
    expect(container.querySelector('textarea')?.getAttribute('lang')).toBe('fr');
  });

  it('tags the rendered preview, but not the toolbar or the editor root', () => {
    const { container } = mount({ value: 'Bonjour *monde*', lang: 'fr' });
    openPreview();
    const tagged = container.querySelector('.mdeditor-preview [lang="fr"]');
    expect(tagged?.textContent).toContain('Bonjour');
    expect(container.firstElementChild?.getAttribute('lang')).toBeNull();
    for (const b of container.querySelectorAll('button')) expect(b.closest('[lang="fr"]')).toBeNull();
  });

  it('without lang nothing is tagged (unchanged DOM)', () => {
    const { container } = mount({ value: 'Hello' });
    // Write mode: the textarea is mounted, untagged. (Queries stay inside the editor; the test document's <html lang> is outside.)
    expect(container.querySelector('textarea')).toBeTruthy();
    expect(container.querySelector('[lang]')).toBeNull();
    // Preview mode: the rendered text is there, and still nothing is tagged.
    openPreview();
    expect(container.querySelector('.mdeditor-preview')?.textContent).toContain('Hello');
    expect(container.querySelector('[lang]')).toBeNull();
  });

  it('does not tag the empty "nothing to preview" message (UI text, not content)', () => {
    const { container } = mount({ value: '', lang: 'fr' });
    expect(container.querySelector('textarea')?.getAttribute('lang')).toBe('fr');
    openPreview();
    const empty = screen.getByText('Nothing to preview yet.');
    expect(empty.closest('.mdeditor-preview')).toBeTruthy();
    // No tagged ancestor inside the editor (`closest` would reach the test document's <html lang>).
    expect(empty.hasAttribute('lang')).toBe(false);
    expect(container.querySelector('[lang]')).toBeNull();
  });
});

/** Red when: the last typing before leaving is lost, or kept under another key; or an
 *  offered draft is replaced by the text the editor opened with; or a saved text's draft comes back. */
describe('MarkdownEditor draft autosave', () => {
  afterEach(() => { vi.useRealTimers(); localStorage.clear(); });
  function Host({ draftKey, initial = 'Saved text' }: { draftKey: string; initial?: string }): JSX.Element {
    const [value, setValue] = useState(initial);
    return <MarkdownEditor value={value} onChange={setValue} autosaveKey={draftKey} ariaLabel="Text" />;
  }
  const type = (value: string): void => { fireEvent.change(screen.getByLabelText('Text'), { target: { value } }); };

  it('leaving right after typing keeps the text, and leaving untouched writes nothing', () => {
    vi.useFakeTimers();
    render(<Host draftKey="draft.a" />).unmount();
    expect(localStorage.length).toBe(0);
    const view = render(<Host draftKey="draft.a" />);
    type('Typed for A');
    expect(localStorage.getItem('draft.a')).toBeNull();
    view.unmount();
    expect(localStorage.getItem('draft.a')).toBe('Typed for A');
  });

  it('closing or reloading the tab right after typing keeps the text, and untouched writes nothing', () => {
    vi.useFakeTimers();
    render(<Host draftKey="draft.a" />);
    fireEvent(window, new Event('pagehide'));
    expect(localStorage.length).toBe(0);
    type('Typed for A');
    fireEvent(window, new Event('pagehide'));
    expect(localStorage.getItem('draft.a')).toBe('Typed for A');
  });

  it('keeps the text under the key it was typed for when the key changes first', () => {
    vi.useFakeTimers();
    const view = render(<Host draftKey="draft.a" />);
    type('Typed for A');
    view.rerender(<Host draftKey="draft.b" />);
    expect(localStorage.getItem('draft.a')).toBe('Typed for A');
    expect(localStorage.getItem('draft.b')).toBeNull();
  });

  it('dropDraft removes the draft and the write still waiting, until something else is typed', () => {
    vi.useFakeTimers();
    localStorage.setItem('draft.a', 'Saved text');
    const view = render(<Host draftKey="draft.a" />);
    type('Typed and saved');
    dropDraft('draft.a');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(localStorage.getItem('draft.a')).toBeNull();
    type('Typed after');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(localStorage.getItem('draft.a')).toBe('Typed after');
    type('Saved again');
    dropDraft('draft.a');
    view.unmount();
    expect(localStorage.getItem('draft.a')).toBeNull();
  });

  it('an offered draft is still there after looking at it and leaving', () => {
    vi.useFakeTimers();
    localStorage.setItem('draft.a', 'Older typing');
    const view = render(<Host draftKey="draft.a" />);
    expect(screen.getByText('An unsaved draft was found.')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2000); });
    view.unmount();
    expect(localStorage.getItem('draft.a')).toBe('Older typing');
  });

  /** Red when either draft write (the delayed one, or the one on leaving) skips
   *  `mayWriteDraft`, or asks the value it had when the write was scheduled. */
  it('writes no draft while mayWriteDraft says no, and asks again at each write', () => {
    vi.useFakeTimers();
    const allowed = { now: false };
    const mayWriteDraft = (): boolean => allowed.now;
    function Gated(): JSX.Element {
      const [value, setValue] = useState('Saved text');
      return <MarkdownEditor value={value} onChange={setValue} autosaveKey="draft.a" mayWriteDraft={mayWriteDraft} ariaLabel="Text" />;
    }
    const view = render(<Gated />);
    type('Typed while not allowed');
    act(() => { vi.advanceTimersByTime(2000); });
    expect(localStorage.getItem('draft.a')).toBeNull();
    type('Typed again');
    allowed.now = true;
    act(() => { vi.advanceTimersByTime(2000); });
    expect(localStorage.getItem('draft.a')).toBe('Typed again');
    type('Typed last');
    allowed.now = false;
    view.unmount();
    expect(localStorage.getItem('draft.a')).toBe('Typed again');
  });
});
