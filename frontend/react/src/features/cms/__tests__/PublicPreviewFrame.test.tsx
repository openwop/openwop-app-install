/**
 * The CMS "Public" preview frame fills without waiting for React's `onLoad`.
 * Chromium completes a src-less iframe's about:blank document at insertion and
 * fires its `load` before React listens, so a frame that mounted only from
 * `onLoad` stayed blank on every page. jsdom delivers `load` later, so this
 * test models Chromium by keeping the frame's `load` from reaching React.
 *
 * Incident: commit 160a26cf0 (the Public preview was blank on every page in
 * Chromium). Sabotage-witnessed (/grade-tests w17): removing the mount
 * `useEffect` turns it red, and so does renaming the `cms-pv-stylesheets`
 * clone marker.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, waitFor, fireEvent } from '@testing-library/react';
import { PublicPreviewFrame } from '../PublicPreviewFrame.js';
import { SitePreview } from '../SitePreview.js';
import { sectionIdAt, sectionInFrame } from '../frameSections.js';
import { sectionAnchorId } from '../../../lib/sectionAnchorId.js';
import type { Section } from '../cmsClient.js';
import { renderEditedPage } from '../../publishing/publishingClient.js';

vi.mock('../../publishing/publishingClient.js', () => ({ renderEditedPage: vi.fn() }));

const swallowFrameLoad = (e: Event): void => {
  if (e.target instanceof HTMLIFrameElement) e.stopImmediatePropagation();
};

afterEach(() => {
  cleanup();
  document.removeEventListener('load', swallowFrameLoad, true);
});

describe('PublicPreviewFrame', () => {
  it('portals its children into the frame when no load event reaches React', async () => {
    document.addEventListener('load', swallowFrameLoad, true);
    const { container, rerender } = render(<PublicPreviewFrame title="Preview"><p>Inside the frame</p></PublicPreviewFrame>);
    await act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); });
    const doc = container.querySelector('iframe')!.contentDocument!;
    const seen = doc.body.textContent;
    const cloned = doc.getElementById('cms-pv-stylesheets') !== null;
    const search = vi.fn();
    window.addEventListener('openwop:cmdk', search);
    fireEvent.keyDown(doc.body, { key: 'k', metaKey: true });
    fireEvent.keyDown(doc.body, { key: 'k' });
    window.removeEventListener('openwop:cmdk', search);
    // jsdom discards a removed frame's document; empty the portal before
    // cleanup removes the frame, or React's teardown throws (jsdom-only).
    rerender(<PublicPreviewFrame title="Preview">{null}</PublicPreviewFrame>);
    expect(seen).toContain('Inside the frame');
    expect(cloned).toBe(true);
    expect(search, 'the app search opens from inside the frame').toHaveBeenCalledTimes(1);
  });
});

/** ADR 1362 D3 — the preview is the visitor's document when the site has an address. */
describe('SitePreview', () => {
  const show = (active = true): void => {
    render(<SitePreview active={active} orgId="o1" pageId="p1" title="T" sections={[]} locale="en"><p>App preview</p></SitePreview>);
  };
  it('shows the served document in a frame that runs no script', async () => {
    vi.mocked(renderEditedPage).mockResolvedValueOnce({ html: '<p>Visitor page</p>' });
    show();
    const frame = await screen.findByTitle('Your site');
    expect(frame.getAttribute('srcdoc')).toBe('<p>Visitor page</p>');
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(screen.queryByText('App preview')).toBeNull();
  });
  it('keeps the app preview without an address, says so when the read fails, and asks nothing while editing', async () => {
    vi.mocked(renderEditedPage).mockReset().mockResolvedValueOnce(null);
    show();
    await waitFor(() => expect(renderEditedPage).toHaveBeenCalledTimes(1));
    expect(screen.getByText('App preview')).toBeTruthy();
    expect(screen.queryByText(/could not be loaded/)).toBeNull();
    cleanup();
    vi.mocked(renderEditedPage).mockRejectedValueOnce(new Error('down'));
    show();
    expect(await screen.findByText(/could not be loaded/)).toBeTruthy();
    expect(screen.getByText('App preview')).toBeTruthy();
    cleanup();
    show(false);
    await new Promise((r) => setTimeout(r, 400));
    expect(renderEditedPage).toHaveBeenCalledTimes(2);
  });
});

/** ADR 1364 D7 — typing on the visitor's document. Sabotage: trust a mark whose value is
 *  not the editor's; redraw while a box is open; take edits in a shared section. */
describe('SitePreview, editing on the page', () => {
  const page = (heading: string, second = 'Two'): { html: string; fields: Record<string, Record<string, string>> } => ({
    html: `<html><head><title>x</title></head><body><main><header data-cms-section="s1"><h1 data-cms-field="heading">${heading}</h1><p data-cms-field="subheading">Sub</p></header><section data-cms-section="s2"><h2 data-cms-field="heading">${second}</h2></section></main></body></html>`,
    fields: { s1: { heading, subheading: 'Sub, but not ours' }, s2: { heading: second } },
  });
  const sections = (heading: string): Section[] => [
    { sectionId: 's1', type: 'hero', data: { heading, subheading: 'Sub' } },
    { sectionId: 's2', type: 'richText', data: { heading: 'Two', text: 'x' } },
  ] as unknown as Section[];
  const doc = (): Document => (screen.getByTitle('Your site') as HTMLIFrameElement).contentDocument!;
  /** jsdom may not load `srcdoc`, so the document is written the way a browser would. */
  const load = async (): Promise<void> => {
    const frame = await screen.findByTitle<HTMLIFrameElement>('Your site');
    const d = frame.contentDocument!;
    d.open(); d.write(frame.getAttribute('srcdoc')!); d.close();
    await act(async () => { fireEvent.load(frame); await new Promise((r) => setTimeout(r, 0)); });
  };
  const onField = vi.fn(() => true);
  const ui = (heading: string): JSX.Element => {
    const s = sections(heading);
    return <SitePreview active orgId="o1" pageId="p1" title="T" sections={s} locale="en" edit={{ sections: s, formOnly: new Set(['s2']), nameOf: () => 'Hero', onField }}><p>App</p></SitePreview>;
  };
  const press = (el: Element): void => { fireEvent.keyDown(el, { key: 'Enter' }); };

  // Safari runs no listener in a sandboxed document. Sabotage: skip the probe; no base target.
  it('where the browser delivers nothing from the frame, promises no typing, and links still go nowhere', async () => {
    vi.mocked(renderEditedPage).mockReset().mockResolvedValue(page('One'));
    render(ui('One'));
    const frame = await screen.findByTitle<HTMLIFrameElement>('Your site');
    const deaf = vi.spyOn(frame.contentDocument!, 'dispatchEvent').mockReturnValue(true);
    try {
      await load();
      await waitFor(() => expect(screen.queryByText(/Click a text or picture to change it/)).toBeNull());
      expect(screen.getByText(/This is how visitors see the page/)).toBeTruthy();
      expect(doc().querySelector('h1')!.tabIndex).toBe(-1);
      expect(doc().querySelector('base')?.target).toBe('_blank');
      expect(screen.getByTitle('Your site').getAttribute('sandbox'), 'a new window is refused').toBe('allow-same-origin');
      await waitFor(() => expect(vi.mocked(renderEditedPage).mock.calls.at(-1)?.[2]).not.toHaveProperty('marked'));
    } finally { deaf.mockRestore(); }
  });

  // Sabotage: drop `noteForms`; look for a section by one of its three names only.
  it('says where a form will be, once, and finds a section however the document names it', async () => {
    const s = [{ sectionId: 'sec:f', type: 'form', data: { formId: 'f1' } }, { sectionId: 's1', type: 'hero', data: { heading: 'One' } }] as unknown as Section[];
    vi.mocked(renderEditedPage).mockReset().mockResolvedValue({ html: `<main><section data-owx-section="${sectionAnchorId('sec:f')}"><h2>Write to us</h2></section><header data-cms-section="s1"><h1>One</h1></header></main>` });
    render(<SitePreview active orgId="o1" pageId="p1" title="T" sections={s} locale="en"><p>App</p></SitePreview>);
    await load();
    fireEvent.load(screen.getByTitle('Your site'));
    const said = Array.from(doc().querySelectorAll('p')).filter((p) => p.textContent === 'Your form shows here on the live page.');
    expect(said).toHaveLength(1);
    expect(sectionIdAt(said[0]!, ['s1', 'sec:f'])).toBe('sec:f');
    expect(sectionInFrame(doc(), 's1')?.tagName).toBe('HEADER');
    expect(sectionIdAt(doc().body, ['s1', 'sec:f'])).toBeUndefined();
  });

  it('takes typing where the drawn value is the editor\'s own, and redraws around an open box', async () => {
    vi.mocked(renderEditedPage).mockReset().mockResolvedValue(page('One'));
    const view = render(ui('One'));
    await load();
    expect(vi.mocked(renderEditedPage).mock.calls[0]?.[2]).toMatchObject({ marked: true });
    expect(screen.getByText(/Click a text or picture to change it/)).toBeTruthy();
    const h1 = doc().querySelector<HTMLElement>('h1')!;
    await waitFor(() => expect(h1.tabIndex).toBe(0));
    // A value that is not the editor's, and a shared section, take none.
    expect(doc().querySelector('p')!.hasAttribute('data-cms-field')).toBe(false);
    expect(doc().querySelector('h2')!.hasAttribute('data-cms-field')).toBe(false);

    press(h1);
    let box = doc().querySelector<HTMLElement>('.cms-cv-box')!;
    const search = vi.fn();
    window.addEventListener('openwop:cmdk', search);
    fireEvent.keyDown(box, { key: 'k', ctrlKey: true });
    window.removeEventListener('openwop:cmdk', search);
    expect(search, 'the app search opens while typing').toHaveBeenCalledTimes(1);
    expect(box.getAttribute('aria-label')).toMatch(/Hero/);
    box.textContent = 'New';
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onField).toHaveBeenCalledWith('s1', 'heading', 'New', 'One');
    expect(doc().querySelector('h1')!.textContent, 'at once').toBe('New');

    // The next drawing arrives while somebody types in the same document.
    vi.mocked(renderEditedPage).mockResolvedValue(page('New', 'Drawn again'));
    view.rerender(ui('New'));
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); // the first box gives its focus back
    press(doc().querySelector('h1')!);
    box = doc().querySelector<HTMLElement>('.cms-cv-box')!;
    await waitFor(() => expect(renderEditedPage).toHaveBeenCalledTimes(2));
    await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
    expect(doc().contains(box)).toBe(true);
    expect(doc().querySelector('h2')!.textContent).toBe('Two');
    fireEvent.keyDown(box, { key: 'Escape' });
    await waitFor(() => expect(doc().querySelector('h2')!.textContent).toBe('Drawn again'), { timeout: 2000 });
    expect(doc().activeElement, 'the reader keeps their place').toBe(doc().querySelector('h1'));
  });

  // An autosave renders the editor again under an open box, and may give a new section its id.
  // Sabotage: a new root object on each render; a rich box that closes without saving; the
  // section's first key dropped.
  it('keeps an open box, and what is typed in it, while the editor renders again', async () => {
    const at = (id: string): Section[] => [
      { sectionId: id, type: 'richText', data: { heading: 'One', text: 'A line.' } },
    ] as unknown as Section[];
    vi.mocked(renderEditedPage).mockReset().mockResolvedValue({
      html: '<html><head><title>x</title></head><body><main><section data-cms-section="new:a"><h2 data-cms-field="heading">One</h2><p data-cms-field="text">A line.</p></section></main></body></html>',
      fields: { 'new:a': { heading: 'One', text: 'A line.' } },
    });
    const field = vi.fn(() => true);
    const drawn = (id: string, locale = 'en'): JSX.Element => {
      const s = at(id);
      return <SitePreview active orgId="o1" pageId="p1" title="T" sections={s} locale={locale} edit={{ sections: s, formOnly: new Set(), nameOf: () => 'Text', keyOf: () => 'new:a', onField: field }}><p>App</p></SitePreview>;
    };
    const view = render(drawn('new:a'));
    await load();
    await waitFor(() => expect(doc().querySelector<HTMLElement>('h2')!.tabIndex).toBe(0));

    press(doc().querySelector('h2')!);
    const box = doc().querySelector<HTMLElement>('.cms-cv-box')!;
    box.textContent = 'One t';
    view.rerender(drawn('new:a'));
    view.rerender(drawn('sec:a'));
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(doc().contains(box)).toBe(true);
    expect(field, 'nothing is closed halfway').not.toHaveBeenCalled();
    box.textContent = 'One two';
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(field).toHaveBeenLastCalledWith('sec:a', 'heading', 'One two', 'One');

    // jsdom measures no text; the rich editor asks where the caret is.
    const none = { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}) };
    for (const view of [doc().defaultView as unknown as typeof globalThis, globalThis]) Object.assign(view.Range.prototype, { getClientRects: () => [], getBoundingClientRect: () => none });
    type Live = HTMLElement & { editor: { commands: { insertContentAt: (at: number, text: string) => boolean } } };
    const rich = async (): Promise<Live> => {
      press(doc().querySelector('p[data-cms-field="text"]')!);
      return waitFor(() => { const el = doc().querySelector<Live>('.cms-cv-box .cms-cv-rich'); expect(el?.editor).toBeTruthy(); return el!; });
    };
    let text = await rich();
    act(() => { text.editor.commands.insertContentAt(1, 'New. '); });
    view.rerender(drawn('sec:a'));
    view.rerender(drawn('sec:a'));
    expect(doc().contains(text)).toBe(true);
    act(() => { text.editor.commands.insertContentAt(1, 'More. '); });
    expect(field).toHaveBeenCalledTimes(1);
    // Another text is opened: the words are saved, once, where they were typed.
    await act(async () => { press(doc().querySelector('h2')!); await new Promise((r) => setTimeout(r, 5)); });
    expect(field).toHaveBeenCalledTimes(2);
    expect(field).toHaveBeenLastCalledWith('sec:a', 'text', 'More. New. A line.', 'A line.');
    fireEvent.keyDown(doc().querySelector('.cms-cv-box')!, { key: 'Escape' });

    // A read that fails does not take the page from under the typing.
    text = await rich();
    act(() => { text.editor.commands.insertContentAt(1, 'Last. '); });
    vi.mocked(renderEditedPage).mockRejectedValue(new Error('down'));
    view.rerender(drawn('sec:a', 'es'));
    await act(async () => { await new Promise((r) => setTimeout(r, 700)); });
    expect(doc().contains(text)).toBe(true);
    view.unmount();
    expect(field).toHaveBeenLastCalledWith('sec:a', 'text', 'Last. A line.', 'A line.');
  });
});
