/**
 * ADR 1377 item 27 — a person's words are never cut. Near a field's limit a count stands
 * under the field; past it the count says by how much, and the page is not saved until it
 * fits. The server refuses the same text (`cmsText.ts`). A text that was stored before its
 * limit may stay as it is: only a changed one has to fit.
 *
 * One place for every form of a section: it reads the limits from `cmsSectionFields.ts` and
 * finds the box that holds a text by that text, so a new form needs nothing of its own.
 */
import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { announce } from '../../ui/announce.js';
import { formatNumber } from '../../i18n/format.js';
import { fieldName, lastKey } from '../cms-fields/fieldNames.js';
import type { Section } from './cmsClient.js';
import { heldTexts, isOverLong as isOver, type HeldText as Held } from './cmsSectionFields.js';

export const PAGE_TITLE_MAX = 160;
export const PICTURE_ALT_MAX = 200;
const NEAR = 0.85;
const size = (x: { value: string }): number => x.value.trim().length;

type Words = Pick<Section, 'type' | 'data' | 'localizations'>;
/** One field, whatever the place of its item in a list. */
const fieldOf = (type: string, x: Pick<Held, 'path'>): string => `${type}/${x.path.replace(/\/\d+/g, '')}`;
const saying = (type: string, x: Held): string => `${fieldOf(type, x)}\n${x.value.trim()}`;
const over = (type: string, data: unknown): Held[] => heldTexts(type, data).filter(isOver);
/** The over-long texts that are already stored, by field. */
export const keptTexts = (stored: readonly Words[]): ReadonlySet<string> =>
  new Set(stored.flatMap((s) => [s.data, ...Object.values(s.localizations ?? {})].flatMap((d) => over(s.type, d).map((x) => saying(s.type, x)))));
const NONE: ReadonlySet<string> = new Set();
export const KeptTexts = createContext(NONE);
/** May this over-long text stay? It is stored already, or translates one that is over the limit too. */
const stays = (type: string, x: Held, kept: ReadonlySet<string>, base?: unknown): boolean =>
  kept.has(saying(type, x)) || (base !== undefined && over(type, base).some((y) => fieldOf(type, y) === fieldOf(type, x)));
/** The first text of a section, in any language, that is longer than its field holds and may not stay. */
export const tooLong = (s: Words & Pick<Section, 'ref'>, kept: ReadonlySet<string> = NONE): Held | undefined =>
  s.ref ? undefined : over(s.type, s.data).find((x) => !stays(s.type, x, kept))
    ?? Object.values(s.localizations ?? {}).flatMap((d) => over(s.type, d)).find((x) => !stays(s.type, x, kept, s.data));

/** The count under one text box; nothing while there is room. */
export function LimitNote({ value, max, name, advice = false, kept = false }: { value: string; max: number; /** Stored before this limit: it may stay until it is changed. */ kept?: boolean; /** The author of a component asked for this length; the page saves anyway. */ advice?: boolean; /** Said where the box itself is not in view. */ name?: string | undefined}): JSX.Element | null {
  const { t } = useTranslation('cms');
  const n = size({ value });
  if (n < max * NEAR) return null;
  const over = n > max && !kept;
  const words = n > max && kept ? t('textKept', { n: formatNumber(n), max: formatNumber(max) }) : over && !advice ? t('textTooLong', { n: formatNumber(n), max: formatNumber(max), over: formatNumber(n - max) }) : t('inlineCount', { count: n, max });
  return <span className={over ? 'field-error' : 'u-label-sm muted'} data-limit={over ? 'over' : n > max && kept ? 'kept' : 'near'}>{name ? `${name}: ${words}` : words}</span>;
}

type Box = HTMLInputElement | HTMLTextAreaElement;
export function TextLimits({ type, data, baseData, children }: { type: string; data: Record<string, unknown>; /** What `data` translates; absent for the base words. */ baseData?: Record<string, unknown> | undefined; children: ReactNode }): JSX.Element {
  const { t } = useTranslation(['cms', 'cms-fields']);
  const root = useRef<HTMLDivElement>(null);
  // A list item that opens draws new boxes without a change to the words.
  const [look, setLook] = useState(0);
  const kept = useContext(KeptTexts);
  const near = useMemo(() => heldTexts(type, data).filter((x) => size(x) >= x.max * NEAR).map((x) => ({ ...x, kept: isOver(x) && stays(type, x, kept, baseData) })), [type, data, baseData, kept]);
  const [spots, setSpots] = useState<ReadonlyArray<Held & { kept: boolean; host: HTMLElement | null }>>([]);
  const told = useRef(new Set<string>());
  useLayoutEffect(() => {
    const boxes = Array.from(root.current?.querySelectorAll<Box>('textarea, input:not([type]), input[type="text"]') ?? []);
    const undo: Array<() => void> = [];
    const next = near.map((x) => {
      const at = boxes.findIndex((b) => b.value === x.value);
      const box = at < 0 ? undefined : boxes.splice(at, 1)[0];
      if (!box) return { ...x, host: null };
      const host = document.createElement('span');
      host.id = `cms-limit-${type}-${x.path.replaceAll('/', '-')}`;
      const by = box.getAttribute('aria-describedby');
      box.after(host);
      box.setAttribute('aria-describedby', by ? `${by} ${host.id}` : host.id);
      if (isOver(x) && !x.kept) box.setAttribute('aria-invalid', 'true');
      undo.push(() => {
        host.remove();
        box.removeAttribute('aria-invalid');
        if (by) box.setAttribute('aria-describedby', by); else box.removeAttribute('aria-describedby');
      });
      return { ...x, host };
    });
    setSpots((was) => (next.length === 0 && was.length === 0 ? was : next));
    return () => undo.forEach((f) => f());
  }, [near, look, type]);
  useLayoutEffect(() => {
    const refused = near.filter((x) => isOver(x) && !x.kept);
    for (const x of refused) if (!told.current.has(x.path)) announce(`${fieldName(t, lastKey(x.path))}: ${t('textTooLong', { n: formatNumber(size(x)), max: formatNumber(x.max), over: formatNumber(size(x) - x.max) })}`, { assertive: true });
    told.current = new Set(refused.map((x) => x.path));
  }, [near, t]);
  return (
    <div ref={root} onFocusCapture={() => { if (near.length > 0) setLook((n) => n + 1); }}>
      {children}
      {spots.map((x) => (x.host
        ? createPortal(<LimitNote value={x.value} max={x.max} kept={x.kept} />, x.host, x.path)
        : isOver(x) ? <p key={x.path} className="u-m-0"><LimitNote value={x.value} max={x.max} kept={x.kept} name={fieldName(t, lastKey(x.path))} /></p> : null))}
    </div>
  );
}
