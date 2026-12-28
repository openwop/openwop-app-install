/**
 * ADR 1364 D3 — a rich field edited where it stands: bold, italic, links, lists,
 * subheadings and quotes, stored in the same text format as the form's. Loaded the
 * first time someone edits one. Pasting keeps the words and these marks, no styles.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Editor, Extension, Mark, Node, markInputRule, type JSONContent } from '@tiptap/core';
import { StarterKit } from '@tiptap/starter-kit';
import { Plugin } from '@tiptap/pm/state';
import { Button } from '../../ui/Button.js';
import { IconButton } from '../../ui/IconButton.js';
import { BoldIcon, ItalicIcon, LinkIcon, ListIcon, ListOrderedIcon, QuoteIcon } from '../../ui/icons/index.js';
import { isFragment, isInternal, isSafeHref } from './CtaLink.js';
import { docToProse, proseToDoc } from './proseDoc.js';

/** The stored format has no marks inside marks, so each of these replaces the others. */
const mark = (name: string, tags: string[], html: [string, Record<string, string>], key?: string, typed?: RegExp): Mark => Mark.create({
  name,
  excludes: '_',
  parseHTML: () => tags.map((tag) => ({ tag })),
  renderHTML: () => [html[0], html[1], 0],
  addKeyboardShortcuts() { return key ? { [key]: () => this.editor.commands.toggleMark(name) } : {}; },
  addInputRules() { return typed ? [markInputRule({ find: typed, type: this.type })] : []; },
});
const Link = Mark.create({
  name: 'link',
  excludes: '_',
  inclusive: false,
  addAttributes: () => ({ href: { default: null, parseHTML: (el: HTMLElement) => { const h = el.getAttribute('href') ?? ''; return isSafeHref(h) || isInternal(h) ? h : null; } } }),
  parseHTML: () => [{ tag: 'a[href]' }],
  // No href in the editor: a click places the cursor, it does not leave the page.
  renderHTML: ({ HTMLAttributes }) => ['a', { title: String(HTMLAttributes.href ?? '') }, 0],
});
/** One line per item: no lists inside items. */
const ListItem = Node.create({
  name: 'listItem',
  content: 'paragraph',
  defining: true,
  parseHTML: () => [{ tag: 'li' }],
  renderHTML: () => ['li', 0],
  addKeyboardShortcuts() { return { Enter: () => this.editor.commands.splitListItem(this.name), 'Shift-Tab': () => this.editor.commands.liftListItem(this.name) }; },
});
const extensions = [
  StarterKit.configure({ bold: false, italic: false, code: false, link: false, listItem: false, listKeymap: false, heading: { levels: [3] }, codeBlock: false, hardBreak: false, horizontalRule: false, strike: false, underline: false, trailingNode: false }),
  mark('bold', ['strong', 'b'], ['strong', {}], 'Mod-b', /(?:^|\s)(\*\*([^*]+)\*\*)$/),
  mark('italic', ['em', 'i'], ['em', {}], 'Mod-i', /(?:^|\s)(\*([^*]+)\*)$/),
  mark('code', ['code', 'cite'], ['code', { class: 'fp-code' }]),
  mark('highlight', ['mark'], ['mark', { class: 'fp-mark' }]), // `==words==`, ADR 1068 D2
  Link, ListItem,
];

export default function InlineRichEditor({ value, max, label, onLength, onFull, onClose, onText }: {
  value: string;
  max: number;
  label: string;
  /** After each change: how long the text is, and the text. */
  onLength?: (length: number, text: string) => void;
  /** Something would not fit. Nothing was typed. */
  onFull: () => void;
  /** The new text, or null to leave it as it was. `keyboard`: put focus back. */
  onClose?: (text: string | null, keyboard: boolean) => void;
  /** ADR 1367 D5 — set when this is a field of a form: every change is reported, and the
   *  box stays open until the form goes. */
  onText?: (text: string) => void;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const host = useRef<HTMLDivElement | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const editor = useRef<Editor | null>(null);
  const [linking, setLinking] = useState<string | null>(null);
  const [, redraw] = useState(0);
  const inForm = onText !== undefined;
  const calls = useRef({ onLength, onFull, onClose, onText });
  calls.current = { onLength, onFull, onClose, onText };

  // Made here rather than with `useEditor`: the box is inside the preview frame, and
  // the editor listens to the document it is created in.
  useEffect(() => {
    if (!host.current) return undefined;
    const limit = Extension.create({
      name: 'cmsLimit',
      addProseMirrorPlugins: () => [new Plugin({
        filterTransaction: (tr, state) => {
          if (!tr.docChanged) return true;
          const next = docToProse(tr.doc.toJSON() as JSONContent).length;
          if (next <= max || next <= docToProse(state.doc.toJSON() as JSONContent).length) return true;
          calls.current.onFull();
          return false;
        },
      })],
    });
    const ed = new Editor({
      element: host.current,
      extensions: [...extensions, limit],
      content: proseToDoc(value),
      injectCSS: false,
      autofocus: inForm ? false : 'end',
      editorProps: { attributes: { role: 'textbox', 'aria-multiline': 'true', 'aria-label': label, class: inForm ? 'cms-cv-rich ui-input' : 'cms-cv-rich' } },
      onTransaction: () => redraw((n) => n + 1),
      onUpdate: ({ editor: e }) => {
        const text = docToProse(e.getJSON());
        calls.current.onLength?.(text.length, text);
        calls.current.onText?.(text);
      },
    });
    editor.current = ed;
    redraw((n) => n + 1);
    return () => { editor.current = null; ed.destroy(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one editor per opening; the caller keys this by field.
  }, []);

  const finish = (save: boolean, keyboard: boolean): void => {
    const ed = editor.current;
    if (!ed) return;
    const text = docToProse(ed.getJSON());
    calls.current.onClose?.(save && text !== docToProse(proseToDoc(value)) ? text : null, keyboard);
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;
  useEffect(() => {
    const el = root.current;
    if (!el || inForm) return undefined;
    const onKey = (e: KeyboardEvent): void => {
      e.stopPropagation(); // the page's own undo and Escape stay out of it
      if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); finishRef.current(false, true); }
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); finishRef.current(true, true); }
    };
    // Looked at a moment later: focus passing between the toolbar and the text is not leaving.
    const onOut = (): void => {
      setTimeout(() => {
        const doc = el.ownerDocument;
        if (!doc.hasFocus() || !el.contains(doc.activeElement)) finishRef.current(true, false);
      }, 0);
    };
    el.addEventListener('keydown', onKey);
    el.addEventListener('focusout', onOut);
    return () => { el.removeEventListener('keydown', onKey); el.removeEventListener('focusout', onOut); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a box does not change kind while open.
  }, []);

  const ed = editor.current;
  const chain = () => editor.current?.chain().focus();
  const tools: { key: string; icon: JSX.Element; on: boolean; run: () => void }[] = [
    { key: 'Bold', icon: <BoldIcon size={14} />, on: ed?.isActive('bold') ?? false, run: () => chain()?.toggleMark('bold').run() },
    { key: 'Italic', icon: <ItalicIcon size={14} />, on: ed?.isActive('italic') ?? false, run: () => chain()?.toggleMark('italic').run() },
    { key: 'Link', icon: <LinkIcon size={14} />, on: ed?.isActive('link') ?? false, run: () => setLinking(String(ed?.getAttributes('link').href ?? '')) },
    { key: 'Bullets', icon: <ListIcon size={14} />, on: ed?.isActive('bulletList') ?? false, run: () => chain()?.toggleBulletList().run() },
    { key: 'Numbers', icon: <ListOrderedIcon size={14} />, on: ed?.isActive('orderedList') ?? false, run: () => chain()?.toggleOrderedList().run() },
    { key: 'Quote', icon: <QuoteIcon size={14} />, on: ed?.isActive('blockquote') ?? false, run: () => chain()?.toggleBlockquote().run() },
  ];
  const badLink = linking !== null && linking.trim() !== '' && !(isInternal(linking) || isFragment(linking) || isSafeHref(linking));
  const applyLink = (): void => {
    if (linking === null || badLink) return;
    const href = linking.trim();
    if (href) chain()?.extendMarkRange('link').setMark('link', { href }).run(); else chain()?.extendMarkRange('link').unsetMark('link').run();
    editor.current?.view.focus();
    setLinking(null);
  };

  return (
    <div ref={root} className="cms-cv-richbox">
      {/* Safari does not focus a button that is clicked, so a press would take focus out of the
          box and close it. The address field still takes focus. */}
      <div className="cms-cv-richbar" role="toolbar" aria-label={t('inlineFormatting')} onMouseDown={(e) => { if ((e.target as Element).tagName !== 'INPUT') e.preventDefault(); }}>
        {tools.map((b) => (
          <IconButton key={b.key} label={t(`inline${b.key}`)} icon={b.icon} className="btn-ghost btn-sm" aria-pressed={b.on} onClick={b.run} />
        ))}
        {linking !== null ? (
          // Not a <form>: this box may itself stand inside one.
          <div className="cms-cv-linkbox">
            <input
              className="ui-input"
              aria-label={t('inlineLinkAddress')}
              placeholder={t('inlineLinkPlaceholder')}
              aria-invalid={badLink || undefined}
              value={linking}
              maxLength={2048}
              autoFocus
              onChange={(e) => setLinking(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); applyLink(); } }}
            />
            <Button size="sm" variant="secondary" onClick={applyLink} disabled={badLink}>{t('inlineLinkApply')}</Button>
          </div>
        ) : null}
        {inForm ? null : <Button size="sm" variant="primary" onClick={() => finish(true, true)}>{t('canvasDone')}</Button>}
      </div>
      <div ref={host} />
    </div>
  );
}
