/**
 * ADR 1362 D3 — the preview drawn by the SERVER: the document a visitor gets at the
 * organisation's own address, for the page as it is being edited. The app's preview
 * (`children`) is a second renderer, and an author who approved that one was approving
 * a page nobody would see.
 *
 * `children` stay when the organisation has no address of its own, while the editor is
 * in use (`active` false), and when the read fails; a failure says so.
 *
 * ADR 1364 D7 — with `edit`, the words and pictures in it can be changed where they
 * stand. The page is then redrawn in place after a pause, never while a text box is open.
 */
import { Suspense, lazy, useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Notice } from '../../ui/Notice.js';
import { renderEditedPage, type EditedPageHtml } from '../publishing/publishingClient.js';
import type { Section } from './cmsClient.js';
import { relaySearchKey, sectionInFrame } from './frameSections.js';
import { fieldAt, getField } from './cmsSectionFields.js';
import type { CommitField, PickImage } from './InlineFields.js';

const InlineFields = lazy(async () => ({ default: (await import('./InlineFields.js')).InlineFields }));

/** Wait for a pause in the changes before asking again. */
const SETTLE_MS = 300;

export interface SiteEditing {
  /** The sections as the page shows them, in the language shown. */
  sections: Section[];
  /** Sections kept somewhere else (a shared section), which only their form changes. */
  formOnly: ReadonlySet<string>;
  nameOf: (section: Section) => string;
  /** The id a section came with, which stays when its first save gives it another. */
  keyOf?: ((sectionId: string) => string) | undefined;
  onField: CommitField;
  onImage?: PickImage | undefined;
  /** The frame's document, so the page's undo keys work inside it too. */
  onDocument?: ((doc: Document) => void) | undefined;
}

/** The frame shows one page, so a link or a form in it goes nowhere. */
function holdStill(doc: Document): void {
  // Safari runs no listener in a sandboxed document. There every link asks for a new
  // window instead, which the sandbox refuses (it has no `allow-popups`).
  const base = doc.createElement('base');
  base.target = '_blank';
  doc.head.prepend(base);
  doc.addEventListener('click', (e) => { if (e.target instanceof Node && (e.target as Element).closest?.('a, button[type="submit"], button:not([type])')) e.preventDefault(); });
  doc.addEventListener('submit', (e) => e.preventDefault());
  relaySearchKey(doc);
}

/** Whether the editor hears what happens in the frame. Safari does not without `allow-scripts`,
 *  which would let the page itself run scripts as the app; there, text is changed under Edit. */
function hears(doc: Document): boolean {
  let heard = false;
  const on = (): void => { heard = true; };
  doc.addEventListener('cms-probe', on);
  doc.dispatchEvent(new Event('cms-probe'));
  doc.removeEventListener('cms-probe', on);
  return heard;
}

const sectionIn = (doc: Document, id: string): HTMLElement | null =>
  Array.from(doc.querySelectorAll<HTMLElement>('[data-cms-section]')).find((x) => x.dataset.cmsSection === id) ?? null;
/** The server draws no form here, since a live one takes real answers: say where it goes. */
function noteForms(doc: Document, sections: readonly Section[], text: string): void {
  for (const s of sections) {
    if (s.type !== 'form' && !(s.type === 'hero' && s.data.visual === 'form')) continue;
    const root = sectionInFrame(doc, s.sectionId);
    if (!root || root.querySelector('[data-cms-form-note]')) continue;
    const note = doc.createElement('p');
    note.setAttribute('data-cms-form-note', '');
    note.textContent = text;
    root.append(note);
  }
}

const looksOf = (doc: Document): string => Array.from(doc.head.querySelectorAll('style:not([data-cms-editing]), link[rel="stylesheet"]')).map((x) => x.outerHTML).join('');

/** The editor's own rules for a text being edited, which the visitor's sheet has not got. */
function addEditingStyles(doc: Document): void {
  if (doc.head.querySelector('style[data-cms-editing]')) return;
  const rules: string[] = [];
  for (const sheet of Array.from(document.styleSheets)) {
    let list: CSSRule[] = [];
    try { list = Array.from(sheet.cssRules); } catch { continue; } // another origin's sheet
    for (const r of list) if (/cms-cv-|data-cms-field|(^|[\s,])\.(btn|icon-btn|ui-input|primary|secondary)|(^|[\s,(])button(?![\w-])/.test((r as CSSStyleRule).selectorText ?? '')) rules.push(r.cssText);
  }
  const style = doc.createElement('style');
  style.setAttribute('data-cms-editing', '');
  style.textContent = rules.join('\n');
  doc.head.append(style);
}

export function SitePreview({ active, orgId, pageId, title, sections, locale, look, edit: offered, children }: {
  active: boolean;
  orgId: string;
  pageId: string;
  title: string;
  sections: Section[];
  locale: string;
  /** ADR 1363 D3 — a look being chosen, not live yet. */
  look?: object;
  edit?: SiteEditing | undefined;
  children: ReactNode;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const frame = useRef<HTMLIFrameElement>(null);
  /** What the frame loaded. A later drawing goes into the same document while editing. */
  const [html, setHtml] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [drawn, setDrawn] = useState<{ count: number; roots: Record<string, RefObject<HTMLElement>> }>({ count: 0, roots: {} });
  const latest = useRef<EditedPageHtml | null>(null);
  const [deaf, setDeaf] = useState(false);
  const edit = deaf ? undefined : offered;
  const editing = edit !== undefined;
  const now = useRef(edit);
  now.current = edit;

  const shown = useRef(sections);
  shown.current = sections;
  /** Find what can be edited in the document as it stands. */
  const connect = useCallback((doc: Document): void => {
    noteForms(doc, shown.current, t('sitePreviewForm'));
    const roots: Record<string, RefObject<HTMLElement>> = {};
    const e = now.current;
    const fields = latest.current?.fields ?? {};
    for (const s of e?.sections ?? []) {
      const key = e!.keyOf?.(s.sectionId) ?? s.sectionId;
      const root = sectionIn(doc, s.sectionId) ?? sectionIn(doc, key);
      if (!root) continue;
      const drawnFields = fields[s.sectionId] ?? fields[key];
      root.querySelectorAll<HTMLElement>('[data-cms-field]').forEach((el) => {
        const path = el.getAttribute('data-cms-field') ?? '';
        // The server may leave out an unfinished item, so its places can differ from ours.
        if (e!.formOnly.has(s.sectionId) || drawnFields?.[path] !== getField(s.data, path)) el.removeAttribute('data-cms-field');
      });
      roots[key] = { current: root };
    }
    if (e) addEditingStyles(doc);
    setDrawn((d) => ({ count: d.count + 1, roots }));
  }, [t]);

  /** Put a new drawing in the open document, keeping the reader's place. False when the
   *  document has to be loaded anew. */
  const redraw = useCallback((next: EditedPageHtml): boolean => {
    const doc = frame.current?.contentDocument;
    if (!doc?.querySelector('[data-cms-section]')) return false;
    const to = new DOMParser().parseFromString(next.html, 'text/html');
    if (looksOf(to) !== looksOf(doc)) return false;
    const at = (doc.activeElement?.closest('[data-cms-field]') ?? null) as HTMLElement | null;
    const section = at?.closest<HTMLElement>('[data-cms-section]')?.dataset.cmsSection;
    const path = at?.getAttribute('data-cms-field');
    doc.body.replaceChildren(...Array.from(to.body.childNodes).map((x) => doc.importNode(x, true)));
    connect(doc);
    const back = section && path ? Array.from(sectionIn(doc, section)?.querySelectorAll<HTMLElement>('[data-cms-field]') ?? []).find((x) => x.getAttribute('data-cms-field') === path) : undefined;
    if (back) {
      if (back.tabIndex < 0) back.tabIndex = 0;
      back.focus({ preventScroll: true });
    }
    return true;
  }, [connect]);

  useEffect(() => {
    if (!active) { setHtml(null); setFailed(false); latest.current = null; return; }
    const abort = new AbortController();
    let timer = setTimeout(() => {
      void (async () => {
        try {
          const next = await renderEditedPage(orgId, pageId, { title, sections, locale, ...(look ? { look } : {}), ...(editing ? { marked: true as const } : {}) }, abort.signal);
          if (abort.signal.aborted) return;
          setFailed(false);
          const show = (): void => {
            if (abort.signal.aborted) return;
            // Never while somebody is typing: a redraw would take the box away.
            if (editing && frame.current?.contentDocument?.querySelector('.cms-cv-box')) { timer = setTimeout(show, SETTLE_MS); return; }
            latest.current = next;
            if (!next || !editing || !redraw(next)) setHtml(next?.html ?? null);
          };
          show();
        } catch {
          // Nor is the page taken away from somebody typing on it.
          const fail = (): void => {
            if (abort.signal.aborted) return;
            if (editing && frame.current?.contentDocument?.querySelector('.cms-cv-box')) { timer = setTimeout(fail, SETTLE_MS); return; }
            setHtml(null); setFailed(true);
          };
          fail();
        }
      })();
    }, SETTLE_MS);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [active, orgId, pageId, title, sections, locale, look, editing, redraw]);

  if (html === null) {
    return (
      <>
        {failed ? <Notice variant="warning" announce={t('sitePreviewFailed')}>{t('sitePreviewFailed')}</Notice> : null}
        {children}
      </>
    );
  }
  const commit = (root: HTMLElement, type: string): CommitField => (sectionId, path, value, expected) => {
    if (!edit?.onField(sectionId, path, value, expected)) return false;
    // The words change at once; the section is drawn again after the pause.
    if (typeof value === 'string' && fieldAt(type, path)?.kind === 'text') {
      const el = Array.from(root.querySelectorAll<HTMLElement>('[data-cms-field]')).find((x) => x.getAttribute('data-cms-field') === path);
      if (el) el.textContent = value;
    }
    return true;
  };
  return (
    <>
      <p className="u-label-sm">{t(edit ? 'sitePreviewEditHint' : 'sitePreviewHint')}</p>
      {/* No `allow-scripts`: nothing in the page may run here. Same-origin only so the
          editor can hold its links still. onLoad is the document-ready signal. */}
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions */}
      <iframe ref={frame} title={t('sitePreviewTitle')} className="cms-public-frame" sandbox="allow-same-origin" srcDoc={html} onLoad={() => { const doc = frame.current?.contentDocument; if (doc) { holdStill(doc); if (edit && !hears(doc)) { setDeaf(true); return; } connect(doc); edit?.onDocument?.(doc); } }} />
      {edit?.sections.map((s) => {
        const key = edit.keyOf?.(s.sectionId) ?? s.sectionId;
        const root = drawn.roots[key];
        if (!root?.current || edit.formOnly.has(s.sectionId)) return null;
        return (
          <Suspense key={`${drawn.count}:${key}`} fallback={null}>
            <InlineFields root={root} section={s} name={edit.nameOf(s)} onCommit={commit(root.current, s.type)} onImage={edit.onImage} bar={false} />
          </Suspense>
        );
      })}
    </>
  );
}
