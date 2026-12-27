/**
 * FRM-10 (ADR-1324) — a published form opening over a page we render: as a pop-up,
 * at the side, or as a bar along the bottom. WHETHER it opens is decided by
 * `site/displayRules.ts`; the form itself is the one `PublicFormRenderer`, with its
 * one submit path. This file is only the frame around it.
 *
 * It provides its OWN form context: inside a funnel, a pop-up's submission must not
 * count as the step's own and move the visitor on.
 *
 * A pop-up is `ui/Modal` (focus held and returned, Escape). The other two are not
 * modal: a labelled region that never takes focus when it opened by itself, is
 * announced once, and closes on Escape or its Close button.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { IconButton } from '../../ui/IconButton.js';
import { Modal } from '../../ui/Modal.js';
import { ModalPortal } from '../../ui/ModalPortal.js';
import { announce } from '../../ui/announce.js';
import { XIcon } from '../../ui/icons/index.js';
import { placeAllowsDisplays } from '../site/displayRules.js';
import { useDisplayRules } from '../site/useDisplayRules.js';
import { fetchPageDisplays, type PageDisplay } from './publicDisplaysClient.js';
import { FormEmbedProvider } from './render/embedContext.js';
import { PublicFormRenderer } from './render/PublicFormRenderer.js';

/** Key it by page view. `place` is the kind of page (a funnel step's kind, or `page`). */
export function FormDisplays({ orgId, page, place }: { orgId: string; page: string; place: string }): JSX.Element | null {
  const [displays, setDisplays] = useState<readonly PageDisplay[]>([]);
  useEffect(() => {
    if (!orgId || !page || !placeAllowsDisplays(place)) { setDisplays([]); return; }
    let live = true;
    void fetchPageDisplays(orgId, page).then((d) => { if (live) setDisplays(d); });
    return () => { live = false; };
  }, [orgId, page, place]);

  const { open, offer, ask, close, done } = useDisplayRules(orgId, place, displays);
  const embed = useMemo(() => ({ orgId }), [orgId]);
  const launcher = useRef<HTMLButtonElement>(null);

  // The Modal returns focus to where it was. A button that is gone (its form was just
  // sent) cannot take it, and focus must not fall to the top of the document.
  const closePopup = useCallback((): void => {
    close();
    requestAnimationFrame(() => {
      if (document.activeElement === null || document.activeElement === document.body) document.querySelector<HTMLElement>('main')?.focus({ preventScroll: true });
    });
  }, [close]);

  const shown = open?.rule;
  const form = shown ? (
    <FormEmbedProvider value={embed}>
      <PublicFormRenderer formId={shown.formId} context={{ formDisplayId: shown.displayId }} onSubmitted={done} />
    </FormEmbedProvider>
  ) : null;
  return (
    <>
      {offer ? (
        <ModalPortal>
          <Button ref={launcher} variant="primary" className="form-display-launcher" aria-haspopup={offer.as === 'popup' ? 'dialog' : undefined} hidden={open !== null} onClick={() => ask(offer)}>
            {offer.trigger.label}
          </Button>
        </ModalPortal>
      ) : null}
      {shown && open ? (shown.as === 'popup' ? (
        <Modal key={shown.displayId} onClose={closePopup} label={shown.formTitle} showClose className="surface-card hire-modal form-display--popup" scrimClassName="hire-scrim form-display-scrim">
          {form}
        </Modal>
      ) : (
        <Panel key={shown.displayId} kind={shown.as} title={shown.formTitle} asked={open.asked} onClose={close} fallbackFocus={() => launcher.current}>
          {form}
        </Panel>
      )) : null}
    </>
  );
}

function Panel({ kind, title, asked, onClose, fallbackFocus, children }: {
  kind: 'slide-in' | 'bar'; title: string; asked: boolean; onClose: () => void; fallbackFocus: () => HTMLElement | null; children: ReactNode;
}): JSX.Element {
  const { t } = useTranslation('forms');
  const ref = useRef<HTMLElement>(null);
  /** Where the visitor was before they moved into the panel. */
  const cameFrom = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (asked) ref.current?.focus();
    else announce(t('displayOpened', { title }));
    // Once per opening: a later language or title change is not a new opening.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const leave = useRef((): void => undefined);
  leave.current = (): void => {
    const inside = ref.current?.contains(document.activeElement) ?? false;
    onClose();
    if (!inside) return; // the visitor is elsewhere on the page: leave them there
    requestAnimationFrame(() => {
      const back = [cameFrom.current, fallbackFocus(), document.querySelector<HTMLElement>('main')].find((el) => el?.isConnected && !el.hidden);
      back?.focus({ preventScroll: true });
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[aria-modal="true"]')) return;
      leave.current();
    };
    const onFocusIn = (e: FocusEvent): void => {
      const from = e.relatedTarget;
      if (e.target instanceof Node && ref.current?.contains(e.target) && from instanceof HTMLElement && !ref.current.contains(from)) cameFrom.current = from;
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusin', onFocusIn);
    return () => { document.removeEventListener('keydown', onKey); document.removeEventListener('focusin', onFocusIn); };
  }, []);

  // Keep a focused control, and the end of the page, clear of the panel (WCAG 2.4.11),
  // the way the consent banner does. The two are never open together.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const root = document.documentElement;
    const { body } = document;
    const prev = { scroll: root.style.scrollPaddingBottom, pad: body.style.paddingBottom };
    const apply = (): void => {
      root.style.scrollPaddingBottom = `${el.offsetHeight}px`;
      body.style.paddingBottom = `${el.offsetHeight}px`;
    };
    apply();
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(apply);
    ro?.observe(el);
    return () => { ro?.disconnect(); root.style.scrollPaddingBottom = prev.scroll; body.style.paddingBottom = prev.pad; };
  }, []);

  return (
    <ModalPortal>
      <section ref={ref} tabIndex={-1} aria-label={title} className={kind === 'bar' ? 'form-display form-display--bar' : 'form-display form-display--slide-in'}>
        <IconButton label={t('common:close')} icon={<XIcon size={16} />} className="icon-button form-display__close" onClick={() => leave.current()} />
        <div className="form-display__body">{children}</div>
      </section>
    </ModalPortal>
  );
}
