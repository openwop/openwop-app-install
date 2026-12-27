/**
 * ADR 1366 D4 — what the holder of a release link sees: the site as it will be, page by page,
 * and beside it the page as it is now. The server draws every page; the frame runs no scripts,
 * and a link in it opens another page of this preview or nothing.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { SelectField } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { Skeleton } from '../../ui/Skeleton.js';
import { StateCard } from '../../ui/StateCard.js';
import { getSharedSite, type SharedSite } from './releaseClient.js';

/** The page of the preview that a link leads to, if it leads to one. */
export function pageAt(href: string, { origin, pages }: Pick<SharedSite, 'origin' | 'pages'>): string | null {
  const clean = (p: string): string => decodeURI(p).replace(/\/+$/, '') || '/';
  try {
    const to = new URL(href, origin);
    if (to.origin !== new URL(origin).origin) return null;
    return pages.find((p) => p.change !== 'unpublish' && clean(p.path) === clean(to.pathname))?.pageId ?? null;
  } catch { return null; } // not an address
}

function PageFrame({ html, title, onOpen, site }: { html: string; title: string; onOpen: (pageId: string) => void; site: SharedSite }): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null);
  const follow = (): void => {
    const doc = frame.current?.contentDocument;
    if (!doc) return;
    doc.addEventListener('submit', (e) => e.preventDefault());
    doc.addEventListener('click', (e) => {
      const hit = (e.target as Element | null)?.closest?.('a, button[type="submit"], button:not([type])');
      if (!hit) return;
      e.preventDefault();
      const href = hit.getAttribute('href');
      if (!href) return;
      if (href.startsWith('#')) { doc.getElementById(href.slice(1))?.scrollIntoView(); return; }
      const to = pageAt(href, site);
      if (to) onOpen(to);
    });
  };
  // No `allow-scripts`: nothing in the page may run. Same-origin only so its links can be followed here.
  // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
  return <iframe ref={frame} title={title} className="cms-public-frame" sandbox="allow-same-origin" srcDoc={html} onLoad={follow} />;
}

export function SharedReleaseView({ token }: { token: string }): JSX.Element {
  const { t } = useTranslation('cms');
  const [pageId, setPageId] = useState('');
  const [site, setSite] = useState<SharedSite | null>(null);
  const [before, setBefore] = useState<{ pageId: string; html: string | null } | null>(null);
  const [compare, setCompare] = useState(false);
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setFailed(false);
    getSharedSite(token, pageId).then((s) => { if (live) setSite(s); }, () => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [token, pageId, tries]);
  const shown = site?.page ?? null;
  const row = site?.pages.find((p) => p.pageId === shown?.pageId);
  const both = compare && row?.comparable === true;
  const shownId = shown?.pageId;
  useEffect(() => {
    if (!both || !shownId) return undefined;
    let live = true;
    getSharedSite(token, shownId, 'now').then((s) => { if (live) setBefore({ pageId: shownId, html: s.page?.html ?? null }); }, () => { if (live) setBefore({ pageId: shownId, html: null }); });
    return () => { live = false; };
  }, [token, both, shownId, tries]);

  if (failed) {
    return (
      <div className="u-p-4 page-enter">
        <StateCard announce title={t('sharedReleaseFailed')} body={t('sharedReleaseFailedBody')} action={<Button variant="secondary" size="sm" onClick={() => setTries((n) => n + 1)}>{t('releaseRetry')}</Button>} />
      </div>
    );
  }
  if (!site) return <div className="u-p-4"><Skeleton /></div>;
  const changed = site.pages.filter((p) => p.change);
  const same = site.pages.filter((p) => !p.change);
  const frame = (html: string | null, title: string): JSX.Element => (html === null
    ? <Notice variant="warning">{t('releasePreviewFailed')}</Notice>
    : <PageFrame html={html} title={title} site={site} onOpen={setPageId} />);
  return (
    <article className="u-p-4 u-grid u-gap-3 page-enter">
      <header className="u-grid u-gap-1">
        <h1 className="page-header__title">{site.name}</h1>
        <p className="muted u-m-0">{t(site.state === 'live' || site.state === 'switching' ? 'sharedReleaseLive' : site.state === 'undone' ? 'sharedReleaseUndone' : 'sharedReleaseLede')}</p>
      </header>
      {shown ? (
        <>
          <div className="action-bar">
            <SelectField label={t('sharedReleasePage')} value={shown.pageId} onChange={(e) => setPageId(e.target.value)}>
              {changed.length > 0 ? <optgroup label={t('sharedReleaseChanged')}>{changed.map((p) => <option key={p.pageId} value={p.pageId}>{`${p.title} · ${t(`sharedReleaseChange_${p.change!}`)}`}</option>)}</optgroup> : null}
              {same.length > 0 ? <optgroup label={t('sharedReleaseSame')}>{same.map((p) => <option key={p.pageId} value={p.pageId}>{p.title}</option>)}</optgroup> : null}
            </SelectField>
            {row?.comparable ? <Button variant="secondary" aria-pressed={compare} onClick={() => setCompare((v) => !v)}>{t('sharedReleaseCompare')}</Button> : null}
          </div>
          {site.siteStyles ? <p className="muted u-m-0">{t('sharedReleaseStyles')}</p> : null}
          {row?.change === 'unpublish' ? <Notice variant="info">{t('sharedReleaseTakenDown')}</Notice> : null}
          {both ? (
            <div className="release-compare">
              <section className="u-grid u-gap-1" aria-label={t('sharedReleaseNow')}>
                <h2 className="u-fs-14 u-m-0">{t('sharedReleaseNow')}</h2>
                {before?.pageId === shown.pageId ? frame(before.html, t('sharedReleaseNow')) : <Skeleton />}
              </section>
              <section className="u-grid u-gap-1" aria-label={t('sharedReleaseAfter')}>
                <h2 className="u-fs-14 u-m-0">{t('sharedReleaseAfter')}</h2>
                {frame(shown.html, t('sharedReleaseAfter'))}
              </section>
            </div>
          ) : frame(shown.html, row?.title ?? site.name)}
        </>
      ) : null}
    </article>
  );
}
