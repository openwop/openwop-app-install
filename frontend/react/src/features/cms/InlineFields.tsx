/**
 * ADR 1364 D3 — edit a section's words where they stand on the page.
 *
 * It reads only the marks (`fieldMarks.ts`), so it does not care what drew the
 * section. Click a marked text, or press Enter on it, and a text box takes its place
 * with the text as stored. Enter or leaving saves one undo step; Escape puts it back.
 * At the limit typing stops and says so: text is never cut silently.
 *
 * D4 — a marked picture opens the media library, or takes a dropped or pasted file. A
 * list item shows a small bar to add, move or remove it, with a key for each.
 */
import { Suspense, lazy, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../i18n/format.js';
import { announce } from '../../ui/announce.js';
import { IconButton } from '../../ui/IconButton.js';
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, TrashIcon } from '../../ui/icons/index.js';
import type { Section } from './cmsClient.js';
import { fieldAt, getField, isTranslatable, type SectionField } from './cmsSectionFields.js';
import { fieldName, lastKey } from '../cms-fields/fieldNames.js';
import { itemOf, movedItem, newItem } from './listItems.js';
import { proseRoundTrips } from './proseDoc.js';

const InlineRichEditor = lazy(() => import('./InlineRichEditor.js'));

/** Store one field; `expected` is what its author saw. False when it did not happen. */
export type CommitField = (sectionId: string, path: string, value: unknown, expected: unknown) => boolean;
/** Put a picture at `path`: `file` when one was dropped or pasted, else the author picks. */
export type PickImage = (sectionId: string, path: string, file?: File) => void;

interface Rich { path: string; value: string; max: number; label: string; host: HTMLElement; typing: (length: number, text: string) => void; full: () => void; save: (text: string) => void; close: (keyboard: boolean) => void }

type Change = 'add' | 'up' | 'down' | 'remove';
const KEYS: Readonly<Record<string, Change>> = { ArrowUp: 'up', ArrowDown: 'down', Enter: 'add', Backspace: 'remove', Delete: 'remove' };

/** The list item being worked on, and where its bar goes. */
interface Picked { list: string; index: number; top: number; left: number }

/** Elements that act on a click or a key of their own cannot hold a text box. */
const ACTS = new Set(['A', 'BUTTON', 'SUMMARY']);
const marked = (target: EventTarget | null): HTMLElement | null => (target as Element | null)?.closest?.('[data-cms-field]') as HTMLElement | null;

export function InlineFields({ root, section, name, onCommit, onImage, bar = true }: {
  /** One object for as long as the section stands: a new one closes the open box. */
  root: RefObject<HTMLElement | null>;
  section: Section;
  /** The section's name, for the box's label. */
  name: string;
  onCommit: CommitField;
  /** Absent on a translation: pictures and lists belong to the base language. */
  onImage?: PickImage | undefined;
  /** False where this is not drawn inside the page itself, so a bar has no place. The
   *  keys for list items work all the same. */
  bar?: boolean;
}): JSX.Element | null {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const [rich, setRich] = useState<Rich | null>(null);
  const [item, setItem] = useState<Picked | null>(null);
  const now = useRef({ section, name, onCommit, onImage, t });
  now.current = { section, name, onCommit, onImage, t };

  const listAt = (path: string): { field: SectionField & { kind: 'list' }; items: unknown[] } | null => {
    const field = fieldAt(section.type, path);
    const items = getField(section.data, path);
    return field?.kind === 'list' && Array.isArray(items) ? { field, items } : null;
  };
  // False when nothing here can change, so the key keeps its usual meaning.
  const change = useRef<(list: string, index: number, act: Change) => boolean>(() => false);
  change.current = (list, index, act) => {
    const l = onImage ? listAt(list) : null;
    if (!l) return false;
    const listName = fieldName(t, lastKey(list));
    let next: unknown[] | null;
    let to = index;
    if (act === 'add') {
      if (l.items.length >= l.field.cap) { announce(t('cms-fields:listFull', { count: l.field.cap }), { assertive: true }); return true; }
      // The same fields as the item beside it, each showing its own name to type over.
      const beside = l.items[index] as Record<string, unknown>;
      const made = newItem(l.field.item, l.items);
      for (const [k, f] of Object.entries(l.field.item as Record<string, SectionField>)) {
        if (k === 'alt') continue; // it describes a picture, and there is none yet
        if (isTranslatable(f) && (f.needed || (typeof beside[k] === 'string' && beside[k]))) made[k] = fieldName(t, k).slice(0, f.max);
        else if (f.needed && beside[k] !== undefined) made[k] = beside[k];
      }
      next = [...l.items.slice(0, index + 1), made, ...l.items.slice(index + 1)];
      to = index + 1;
    } else if (act === 'remove') {
      next = l.items.filter((_, i) => i !== index);
      to = Math.min(index, next.length - 1);
    } else {
      next = movedItem(l.items, index, act === 'up' ? -1 : 1);
      to = index + (act === 'up' ? -1 : 1);
    }
    if (!next || !onCommit(section.sectionId, list, next.length > 0 ? next : undefined, l.items)) return true;
    announce(t(`inlineItem_${act}`, { list: listName, n: formatNumber(to + 1), count: next.length }));
    setItem(null);
    // Follow the item to its new place.
    setTimeout(() => (root.current?.querySelector<HTMLElement>(`[data-cms-field^="${list}/${to}/"]`) ?? root.current?.querySelector<HTMLElement>('[data-cms-field]'))?.focus(), 0);
    return true;
  };

  // Every marked text can be reached with Tab. Links and FAQ questions already can.
  useEffect(() => {
    root.current?.querySelectorAll<HTMLElement>('[data-cms-field]:not([data-cms-ready]), img[data-cms-field]').forEach((el) => {
      el.setAttribute('data-cms-ready', '');
      if (el.tagName === 'IMG') {
        if (!onImage) return;
        el.setAttribute('role', 'button');
        el.setAttribute('aria-label', t('inlineImageLabel', { alt: el.getAttribute('alt') || t('inlineImageNoName') }));
        el.setAttribute('aria-description', t('inlineImageHint'));
        el.tabIndex = 0;
        return;
      }
      if (!ACTS.has(el.tagName)) el.tabIndex = 0;
      const inList = onImage && itemOf(el.getAttribute('data-cms-field') ?? '');
      el.setAttribute('aria-description', inList ? `${t('inlineHint')} ${t('inlineListHint')}` : t('inlineHint'));
    });
  });

  useEffect(() => {
    const el = root.current;
    if (!el) return undefined;
    let closeOpen: (() => void) | null = null;

    const open = (shown: HTMLElement): boolean => {
      const { section: s, name: sectionName, t: tr } = now.current;
      const path = shown.getAttribute('data-cms-field') ?? '';
      const field = fieldAt(s.type, path);
      if (field?.kind === 'image' && now.current.onImage) {
        closeOpen?.();
        now.current.onImage(s.sectionId, path);
        return true;
      }
      if (field?.kind !== 'text' && field?.kind !== 'rich') return false;
      closeOpen?.();
      const stored = getField(s.data, path);
      const before = typeof stored === 'string' ? stored : '';
      const doc = shown.ownerDocument;
      const label = tr('inlineBoxLabel', { field: fieldName(tr, lastKey(path)), section: sectionName });

      const box = doc.createElement(ACTS.has(shown.tagName) || field.kind === 'rich' ? 'div' : shown.tagName);
      box.className = `${shown.className} cms-cv-box`;
      const counter = doc.createElement('span');
      counter.className = 'cms-cv-count';
      counter.setAttribute('aria-hidden', 'true');
      const count = (n: number): void => {
        const near = n >= field.max * 0.9;
        counter.hidden = !near;
        if (near) counter.textContent = tr('inlineCount', { count: n, max: field.max });
      };
      let told = false;
      const full = (): void => {
        count(field.max);
        if (!told) announce(tr('inlineFull', { max: field.max }), { assertive: true });
        told = true;
      };
      const wasDisplay = shown.style.display;
      const put = (n: number): void => {
        shown.before(box, counter);
        shown.style.display = 'none';
        count(n);
      };
      let done = false;
      const close = (keyboard: boolean): void => {
        if (done) return;
        done = true;
        closeOpen = null;
        box.remove();
        counter.remove();
        shown.style.display = wasDisplay;
        // The save may have drawn the text again in a new element.
        if (keyboard) setTimeout(() => Array.from(el.querySelectorAll<HTMLElement>('[data-cms-field]')).find((x) => x.getAttribute('data-cms-field') === path)?.focus(), 0);
      };
      const save = (text: string): boolean => {
        if (done) return true;
        const value = text.trim();
        if (value === before.trim()) return true;
        if (!value && (field.needed || /\/\d+$/.test(path))) {
          announce(tr('inlineNeeded'), { assertive: true });
          return true; // the old text comes back
        }
        // The section may have got its own id since the box was opened.
        return now.current.onCommit(now.current.section.sectionId, path, value || undefined, stored);
      };

      if (field.kind === 'rich' && proseRoundTrips(before)) {
        put(before.length);
        // Known here at every key, so a box that has to go takes nothing with it.
        let typed: string | null = null;
        const shut = (keyboard: boolean): void => { setRich((r) => (r?.host === box ? null : r)); close(keyboard); };
        setRich({ path, value: before, max: field.max, label, host: box, typing: (n, text) => { count(n); typed = text; }, full, save, close: shut });
        closeOpen = () => { if (typed !== null) save(typed); shut(false); };
        return true;
      }

      box.setAttribute('role', 'textbox');
      box.setAttribute('aria-label', label);
      const multiline = field.kind === 'rich';
      if (multiline) box.setAttribute('aria-multiline', 'true');
      // Where a browser has no plain-text editing, the paste handler below keeps it plain.
      box.setAttribute('contenteditable', 'plaintext-only');
      if (box.contentEditable !== 'plaintext-only') box.setAttribute('contenteditable', 'true');
      box.textContent = before;
      const text = (): string => (box.textContent ?? '').replace(/\u00a0/g, ' ');
      const room = (): number => field.max - text().length + (doc.getSelection()?.toString().length ?? 0);
      const insert = (raw: string): void => {
        const add = multiline ? raw.replace(/\r\n?/g, '\n') : raw.replace(/\s+/g, ' ');
        if (add.length > room()) { full(); return; }
        const sel = doc.getSelection();
        if (!sel || sel.rangeCount === 0) return;
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = doc.createTextNode(add);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        count(text().length);
      };
      const leave = (keep: boolean, keyboard: boolean): void => {
        if (done) return;
        if (keep && text().trim().length > field.max) { full(); return; }
        if (keep) save(text());
        close(keyboard);
      };
      box.addEventListener('beforeinput', (e) => {
        if (e.inputType.startsWith('insert') && e.data && e.cancelable && e.data.length > room()) { e.preventDefault(); full(); }
      });
      box.addEventListener('input', () => { told = false; count(text().length); });
      box.addEventListener('paste', (e) => { e.preventDefault(); insert(e.clipboardData?.getData('text/plain') ?? ''); });
      box.addEventListener('drop', (e) => e.preventDefault());
      box.addEventListener('keydown', (e) => {
        e.stopPropagation(); // the page's own undo and Escape stay out of it
        if (e.isComposing) return;
        if (e.key === 'Escape') { e.preventDefault(); leave(false, true); }
        else if (e.key === 'Enter') { e.preventDefault(); if (multiline && !e.metaKey && !e.ctrlKey) insert('\n'); else leave(true, true); }
      });
      box.addEventListener('blur', () => leave(true, false));
      // It has to go, so a text over the limit is handed over too: the page keeps it for its author.
      closeOpen = () => { save(text()); close(false); };
      put(before.length);
      box.focus();
      const sel = doc.getSelection();
      sel?.selectAllChildren(box);
      sel?.collapseToEnd();
      return true;
    };

    const onClick = (e: MouseEvent): void => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey) return;
      const m = marked(e.target);
      if (m && el.contains(m) && open(m)) { e.preventDefault(); e.stopPropagation(); }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setItem(null);
      const act = e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing ? KEYS[e.key] : undefined;
      const on = act ? marked(e.target) : null;
      const at = on && on === e.target ? itemOf(on.getAttribute('data-cms-field') ?? '') : null;
      if (act && at && change.current(at.list, at.index, act)) { e.preventDefault(); e.stopPropagation(); return; }
      const m = e.key === 'Enter' && !e.altKey && !e.isComposing ? marked(e.target) : null;
      if (m && m === e.target && open(m)) { e.preventDefault(); e.stopPropagation(); }
    };
    // A file dropped or pasted on a picture takes its place.
    const picture = (target: EventTarget | null): string | null => {
      const m = marked(target);
      const path = m?.getAttribute('data-cms-field') ?? '';
      return now.current.onImage && m?.tagName === 'IMG' && fieldAt(now.current.section.type, path)?.kind === 'image' ? path : null;
    };
    const imageIn = (data: DataTransfer | null): File | undefined => Array.from(data?.files ?? []).find((x) => x.type.startsWith('image/'));
    const onDragOver = (e: DragEvent): void => {
      if (Array.from(e.dataTransfer?.types ?? []).includes('Files') && picture(e.target)) e.preventDefault();
    };
    const take = (e: Event, data: DataTransfer | null): void => {
      const path = picture(e.target);
      const file = path === null ? undefined : imageIn(data);
      if (path === null || !file) return;
      e.preventDefault();
      now.current.onImage?.(now.current.section.sectionId, path, file);
    };
    const onDrop = (e: DragEvent): void => take(e, e.dataTransfer);
    const onPaste = (e: ClipboardEvent): void => take(e, e.clipboardData);

    // The bar follows the item under the pointer or the focus.
    const follow = (e: Event): void => {
      const m = marked(e.target);
      if (!m || !now.current.onImage) return;
      const at = itemOf(m.getAttribute('data-cms-field') ?? '');
      if (!at || fieldAt(now.current.section.type, at.list)?.kind !== 'list') { setItem(null); return; }
      const page = el.getBoundingClientRect();
      const box = m.getBoundingClientRect();
      setItem((was) => (was && was.list === at.list && was.index === at.index ? was : { ...at, top: box.top - page.top, left: box.left - page.left }));
    };
    const onLeave = (): void => { if (!el.contains(el.ownerDocument.activeElement)) setItem(null); };
    const onFocusOut = (e: FocusEvent): void => { if (!el.contains(e.relatedTarget as Node | null)) setItem(null); };
    el.addEventListener('click', onClick, true);
    el.addEventListener('keydown', onKey, true);
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('drop', onDrop);
    el.addEventListener('paste', onPaste);
    el.addEventListener('pointerover', follow);
    el.addEventListener('focusin', follow);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('focusout', onFocusOut);
    return () => {
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('drop', onDrop);
      el.removeEventListener('paste', onPaste);
      el.removeEventListener('pointerover', follow);
      el.removeEventListener('focusin', follow);
      el.removeEventListener('pointerleave', onLeave);
      el.removeEventListener('focusout', onFocusOut);
      el.removeEventListener('click', onClick, true);
      el.removeEventListener('keydown', onKey, true);
      closeOpen?.();
    };
  }, [root]);

  const l = item && !rich ? listAt(item.list) : null;
  const inBar = { list: l && item ? fieldName(t, lastKey(item.list)) : '', n: formatNumber((item?.index ?? 0) + 1) };
  const button = (act: Change, icon: JSX.Element, off: boolean): JSX.Element => (
    <IconButton className="btn-ghost btn-sm" label={t(`inlineItemAria_${act}`, inBar)} icon={icon} disabled={off} onClick={() => { if (item) change.current(item.list, item.index, act); }} />
  );
  return (
    <>
      {bar && l && item ? (
        <div className="cms-cv-itembar" role="toolbar" aria-label={t('inlineItemBar', inBar)} style={{ top: item.top, left: item.left }}>
          {button('up', <ArrowUpIcon size={14} />, item.index === 0)}
          {button('down', <ArrowDownIcon size={14} />, item.index >= l.items.length - 1)}
          {button('add', <PlusIcon size={14} />, l.items.length >= l.field.cap)}
          {button('remove', <TrashIcon size={14} />, false)}
        </div>
      ) : null}
      {rich ? createPortal(
        <Suspense fallback={<span role="status">{t('inlineOpening')}</span>}>
          <InlineRichEditor
            key={rich.path}
            value={rich.value}
            max={rich.max}
            label={rich.label}
            onLength={rich.typing}
            onFull={rich.full}
            onClose={(text, keyboard) => { if (text !== null) rich.save(text); rich.close(keyboard); }}
          />
        </Suspense>,
        rich.host,
      ) : null}
    </>
  );
}
