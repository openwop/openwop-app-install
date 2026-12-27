/**
 * ADR 1364 D6 — the page at phone, tablet and desktop width at once, in real frames
 * scaled to fit. One of them takes edits; the others show the same page as it changes.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { sizeHints, type SizeHint } from './sizeHints.js';

export const SIZES = [
  { device: 'mobile', width: 390, label: 'deviceMobile' },
  { device: 'tablet', width: 834, label: 'deviceTablet' },
  { device: 'desktop', width: 1280, label: 'deviceDesktop' },
] as const;
export type SizeDevice = (typeof SIZES)[number]['device'];

/** Narrower than this, one size at a time. */
const ROOM = '(min-width: 1100px)';
const GAP = 16;
/** Wait for the page to be drawn and its fonts to settle before measuring. */
const SETTLE_MS = 500;

export function useRoomForAllSizes(): boolean {
  const query = (): MediaQueryList | null => (typeof window.matchMedia === 'function' ? window.matchMedia(ROOM) : null);
  const [room, setRoom] = useState(() => query()?.matches ?? false);
  useEffect(() => {
    const q = query();
    if (!q) return undefined;
    const on = (): void => setRoom(q.matches);
    on();
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  return room;
}

export function AllSizes({ selected, onSelect, page, nameOf, onOpen, renderFrame }: {
  selected: SizeDevice;
  onSelect: (device: SizeDevice) => void;
  /** Changes when the page does, so it is measured again. */
  page: { sections: ReadonlyArray<{ sectionId: string }> };
  nameOf: (sectionId: string) => string;
  /** Open a section for editing at one size. Absent where nothing is edited. */
  onOpen?: ((device: SizeDevice, sectionId: string) => void) | undefined;
  renderFrame: (device: SizeDevice, selected: boolean) => ReactNode;
}): JSX.Element {
  const { t } = useTranslation('cms');
  const row = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0.4);
  const [hints, setHints] = useState<Partial<Record<SizeDevice, SizeHint[]>>>({});

  useEffect(() => {
    const el = row.current;
    if (!el) return undefined;
    const fit = (): void => {
      const room = el.clientWidth - GAP * (SIZES.length - 1);
      if (room > 0) setScale(Math.min(1, room / SIZES.reduce((sum, s) => sum + s.width, 0)));
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(fit);
    seen.observe(el);
    return () => seen.disconnect();
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      const next: Partial<Record<SizeDevice, SizeHint[]>> = {};
      for (const { device } of SIZES) {
        const doc = row.current?.querySelector<HTMLIFrameElement>(`[data-size="${device}"] iframe`)?.contentDocument;
        if (doc) next[device] = sizeHints(doc, page.sections.map((s) => s.sectionId));
      }
      setHints(next);
    }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [page, selected]);

  return (
    <div ref={row} className="cms-sizes">
      {SIZES.map(({ device, width, label }) => {
        const on = device === selected;
        const size = t(label);
        return (
          <section key={device} className="cms-size" data-size={device} data-selected={on ? 'true' : undefined} aria-label={t('sizeLabel', { size, width })} style={{ width: width * scale }}>
            <div className="cms-size__bar">
              <span className="u-label-sm">{t('sizeLabel', { size, width })}</span>
              {onOpen ? <Button variant="quiet" size="sm" aria-pressed={on} onClick={() => onSelect(device)}>{t(on ? 'sizeEditing' : 'sizeEditHere')}</Button> : null}
            </div>
            <div className="cms-size__view">
              {/* The frame keeps the size's true width; only its picture is made smaller. */}
              <div className="cms-size__page" style={{ width, transform: `scale(${scale})`, height: `${100 / scale}%` }}>{renderFrame(device, on)}</div>
            </div>
            {hints[device]?.length ? (
              <ul role="list" className="cms-size__hints" aria-label={t('sizeHintsLabel', { size })}>
                {hints[device].map(({ sectionId, problem }) => (
                  <li key={`${sectionId}-${problem}`} className="u-label-sm">
                    {onOpen
                      ? <Button variant="link" onClick={() => onOpen(device, sectionId)}>{nameOf(sectionId)}</Button>
                      : <strong>{nameOf(sectionId)}</strong>}{' '}
                    {t(`sizeHint_${problem}`)}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}
