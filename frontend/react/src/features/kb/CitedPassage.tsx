/**
 * KNO-06 (ADR 1286) — the passage a campaign draft cited, opened in the knowledge base.
 *
 * A citation links here with `?doc=…&passage=<chunk>&fp=<fingerprint>`. The passage is
 * read through the same access check as the document. The card says where it is (heading
 * path, page), quotes it, and says plainly when it changed since it was cited (the
 * fingerprint differs), when it is no longer in the document, or when it could not be
 * marked in the text below. The reader below marks it and scrolls to it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { Notice } from '../../ui/Notice.js';
import { getPassage, KbPassageMissing, type KbPassage } from './kbClient.js';

export type PassageRead = { kind: 'loading' } | { kind: 'missing' } | { kind: 'failed' } | { kind: 'ready'; passage: KbPassage };

/** The passage `chunkIndex` of a document, read when the document is open. */
export function useCitedPassage(orgId: string, collectionId: string, documentId: string, chunkIndex: number | null): { read: PassageRead | null; retry: () => void } {
  const [read, setRead] = useState<PassageRead | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (chunkIndex === null || !orgId || !collectionId || !documentId) { setRead(null); return undefined; }
    let live = true;
    setRead({ kind: 'loading' });
    getPassage(orgId, collectionId, documentId, chunkIndex)
      .then((passage) => { if (live) setRead({ kind: 'ready', passage }); })
      .catch((e: unknown) => { if (live) setRead({ kind: e instanceof KbPassageMissing ? 'missing' : 'failed' }); });
    return () => { live = false; };
  }, [orgId, collectionId, documentId, chunkIndex, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { read, retry };
}

/** `?passage=` as a chunk index, or null when absent or not a whole number. */
export function passageParam(raw: string | null): number | null {
  return raw !== null && /^\d{1,6}$/.test(raw) ? Number(raw) : null;
}

export function CitedPassageCard({ read, fingerprint, placed, onRetry }: { read: PassageRead; fingerprint: string | null; placed: boolean; onRetry: () => void }): JSX.Element {
  const { t } = useTranslation('kb');
  if (read.kind === 'loading') return <InlineState kind="loading" message={t('citedPassageLoading')} />;
  if (read.kind === 'failed') {
    return <InlineState kind="failed" announce={t('citedPassageFailed')} message={t('citedPassageFailed')} action={<Button size="sm" variant="secondary" onClick={onRetry}>{t('common:retry')}</Button>} />;
  }
  if (read.kind === 'missing') return <Notice variant="warning" announce={t('citedPassageMissing')}>{t('citedPassageMissing')}</Notice>;
  const p = read.passage;
  const changed = fingerprint !== null && fingerprint !== p.fingerprint;
  const where = [...p.headingPath, ...(p.pageNumber !== undefined ? [t('citedPassagePage', { n: p.pageNumber })] : [])].join(' › ');
  return (
    <section className="surface-card u-grid u-gap-2" aria-label={t('citedPassageTitle')} data-testid="cited-passage">
      <div className="u-flex u-flex-wrap u-items-center u-gap-2">
        <strong className="u-fs-13">{t('citedPassageTitle')}</strong>
        {where ? <span className="u-fs-13 u-text-muted">{where}</span> : null}
      </div>
      {changed ? <Notice variant="warning" announce={t('citedPassageChanged')}>{t('citedPassageChanged')}</Notice> : null}
      <blockquote className="u-m-0 u-fs-13 kbase-cited-quote">{p.text}</blockquote>
      <p className="u-m-0 u-fs-12 u-text-muted">{placed ? t('citedPassageMarked') : t('citedPassageNotPlaced')}</p>
    </section>
  );
}

/** The document text with the passage marked; scrolls the mark into view once. */
export function MarkedText({ text, start, end }: { text: string; start: number; end: number }): JSX.Element {
  const ref = useRef<HTMLElement | null>(null);
  useEffect(() => { ref.current?.scrollIntoView?.({ block: 'center' }); }, [start, end]);
  return (
    <>
      {text.slice(0, start)}
      <mark ref={ref} className="kbase-cited-mark" data-testid="cited-mark">{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}
