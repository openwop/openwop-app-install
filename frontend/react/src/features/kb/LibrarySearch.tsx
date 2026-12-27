/**
 * ADR 1309 D2 — search the whole library of one organization.
 *
 * The page used to search one collection at a time, so a marketer had to guess
 * where a fact lived. This box searches every collection the caller may read
 * (the server applies the project, org and restricted-document gates; this view
 * adds none and removes none) and is the page's default search. Each passage
 * names its collection and opens the document at that passage through the same
 * `?collection=&doc=&passage=` link a citation uses.
 *
 * The answer belongs to the org it was asked in: the component is keyed on the
 * org by the page, and a reply that lands after a newer question is dropped.
 */
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { StateCard } from '../../ui/StateCard.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { announce } from '../../ui/announce.js';
import { formatNumber } from '../../i18n/format.js';
import { SearchIcon } from '../../ui/icons/index.js';
import { searchLibrary, type LibraryHit } from './kbClient.js';

type State =
  | { kind: 'idle' }
  | { kind: 'searching'; query: string }
  | { kind: 'results'; hits: LibraryHit[]; query: string }
  | { kind: 'failed'; query: string };

export function LibrarySearch({ orgId, onOpen }: { orgId: string; onOpen: (hit: LibraryHit) => void }): JSX.Element {
  const { t } = useTranslation('kb');
  const [query, setQuery] = useState('');
  const [state, setState] = useState<State>({ kind: 'idle' });
  const sequence = useRef(0);

  const run = useCallback(async () => {
    const asked = query.trim();
    if (!asked) return;
    const mine = ++sequence.current;
    setState({ kind: 'searching', query: asked });
    try {
      const hits = await searchLibrary(orgId, asked);
      if (mine !== sequence.current) return;
      setState({ kind: 'results', hits, query: asked });
      announce(hits.length === 0 ? t('libraryNoMatches') : t('searchResultsAnnounce', { count: hits.length }));
    } catch {
      if (mine !== sequence.current) return;
      setState({ kind: 'failed', query: asked });
    }
  }, [orgId, query, t]);

  return (
    <section className="surface-card u-gap-3 u-mb-3" aria-labelledby="kb-library-search-heading" data-testid="kb-library-search">
      <h2 id="kb-library-search-heading" className="u-fs-16 u-m-0">{t('librarySearchHeading')}</h2>
      <p className="u-label-sm muted u-m-0">{t('librarySearchHint')}</p>
      <div className="u-flex u-gap-1">
        <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('librarySearchPlaceholder')} aria-label={t('librarySearchPlaceholder')} className="u-flex-1"
          onKeyDown={(e) => { if (e.key === 'Enter') void run(); }} />
        <Button variant="primary" aria-label={t('librarySearchButton')} disabled={state.kind === 'searching' || !query.trim()} onClick={() => void run()}>
          <SearchIcon /> {state.kind === 'searching' ? t('common:searching') : t('common:search')}
        </Button>
      </div>
      <div aria-busy={state.kind === 'searching' || undefined}>
        {state.kind === 'failed' ? (
          <StateCard announce icon={<SearchIcon />} title={t('searchFailedTitle')} body={t('searchFailedBody', { query: state.query })}
            action={<Button variant="primary" onClick={() => void run()}>{t('common:retry')}</Button>} />
        ) : state.kind === 'searching' ? (
          <div className="u-grid u-gap-2">
            <span className="u-label-sm muted">{t('searchInFlight', { query: state.query })}</span>
            <Skeleton />
          </div>
        ) : state.kind === 'results' && state.hits.length === 0 ? (
          <span className="u-label-sm">{t('libraryNoMatches')}</span>
        ) : state.kind === 'results' ? (
          <div className="u-grid u-gap-2">
            {state.hits.map((h) => {
              const headings = h.headingPath.map((x) => x.trim()).filter(Boolean);
              const page = typeof h.pageNumber === 'number' && h.pageNumber >= 1 ? Math.floor(h.pageNumber) : null;
              return (
                <div key={`${h.collectionId}:${h.documentId}:${h.chunkIndex ?? 'x'}`} className="surface-inset kbase-hit" data-testid="kb-library-hit">
                  <div className="u-flex u-gap-2 u-items-center u-flex-wrap">
                    <strong className="kbase-hit-title">{h.title}</strong>
                    <span className="chip chip--muted">{h.collectionName}</span>
                    <span className="chip" title={t('relevanceScoreTooltip')}>{formatNumber(h.relevance, { minimumFractionDigits: 3, maximumFractionDigits: 3 })}</span>
                  </div>
                  <div className="u-flex u-gap-2 u-items-center u-flex-wrap u-fs-12 muted">
                    {headings.length > 0 ? <span>{t('hitSection', { path: headings.join(' › ') })}</span> : null}
                    {page !== null ? <span>{t('hitPage', { page })}</span> : null}
                    <Button variant="link" className="u-fs-12" onClick={() => onOpen(h)} aria-label={t('hitOpenAria', { title: h.title })}>{t('hitOpen')}</Button>
                  </div>
                  <span className="kbase-hit-text">{h.text}</span>
                </div>
              );
            })}
          </div>
        ) : null}
      </div>
    </section>
  );
}
