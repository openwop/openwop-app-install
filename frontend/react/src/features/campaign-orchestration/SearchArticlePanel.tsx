/**
 * ADR 1347 D9 (Campaign Studio GEN-02, search half) — "Write a search article".
 *
 * Search is not a channel. This starts the SEO chains from the brief as the
 * campaign's runs: first a research brief (saved as a draft document), then a draft
 * article that waits at a person's publish gate. The draft normally starts by itself
 * when the brief finishes; "Write the draft" starts it when that did not happen. Both
 * spend the workspace's AI key, so the first asks. The server decides; a refusal shows
 * the words for its reason. Like the checks panel, nothing is read until it is opened.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { TextField } from '../../ui/Field.js';
import { InlineState } from '../../ui/InlineState.js';
import { toast } from '../../ui/toast.js';
import { ChannelRetryError, listSearchArticles, startSearchArticle, startSearchDraft, type SearchArticleList } from './progressClient.js';

const REASON_KEY: Record<string, string> = {
  topic_missing: 'searchArticleTopicMissing',
  search_articles_full: 'searchArticleFull',
  campaign_closed: 'generateCampaignClosed',
  brief_not_finished: 'searchArticleBriefNotFinished',
  brief_empty: 'searchArticleBriefEmpty',
  forbidden_scope: 'retryNotAllowed',
};
const reasonText = (t: (k: string) => string, e: unknown): string => {
  const key = e instanceof ChannelRetryError ? (e.reason ? REASON_KEY[e.reason] : e.status === 403 ? 'retryNotAllowed' : undefined) : undefined;
  return key ? t(key) : t('retryFailed');
};

export function SearchArticlePanel({ campaignId }: { campaignId: string }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [list, setList] = useState<SearchArticleList | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [topic, setTopic] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [drafting, setDrafting] = useState<string | null>(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try { setList(await listSearchArticles(campaignId)); setLoadFailed(false); } catch { setLoadFailed(true); }
  }, [campaignId]);
  useEffect(() => { if (open) void load(); }, [open, load]);

  const start = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      const out = await startSearchArticle(campaignId, topic);
      setAsking(false); setTopic('');
      toast.success(t('searchArticleStarted', { topic: out.topic }));
      await load();
    } catch (e) { setError(reasonText(t, e)); } finally { setBusy(false); }
  };

  const draft = async (briefRunId: string): Promise<void> => {
    setDrafting(briefRunId);
    try {
      await startSearchDraft(campaignId, briefRunId);
      toast.success(t('searchArticleDraftStarted'));
      await load();
    } catch (e) { toast.error(reasonText(t, e)); } finally { setDrafting(null); }
  };

  const articles = list?.articles ?? [];
  const full = list ? articles.length >= list.max : false;
  return (
    <div className="u-mt-4" data-testid="search-articles">
      <div className="action-bar">
        <h3 className="u-m-0 u-fs-16 u-flex-1">{t('searchArticleTitle')}</h3>
        {open ? <Button size="sm" variant="secondary" disabled={!list || full} onClick={() => { setError(null); setAsking(true); }}>{t('searchArticleButton')}</Button> : null}
        <Button size="sm" variant="quiet" aria-expanded={open} onClick={() => setOpen((o) => !o)}>{open ? t('checksClose') : t('searchArticleOpen')}</Button>
      </div>
      <p className="muted u-m-0">{open && full ? t('searchArticleFull') : t('searchArticleIntro')}</p>
      {open && loadFailed ? <InlineState kind="failed" message={t('searchArticleLoadFailed')} /> : null}
      {open && articles.length > 0 ? (
        <ul className="u-list-none u-m-0 u-p-0">
          {articles.map((a) => (
            <li key={a.briefRunId} className="action-bar u-wrap" data-testid="search-article">
              <Link className="u-fs-13" to={`/runs/${encodeURIComponent(a.briefRunId)}`}>{t('searchArticleBrief')}</Link>
              <span className="chip chip--muted">{t(`searchArticleRun_${a.briefStatus}`, { defaultValue: a.briefStatus })}</span>
              {a.draftRunId ? (
                <>
                  <Link className="u-fs-13" to={`/runs/${encodeURIComponent(a.draftRunId)}`}>{t('searchArticleDraft')}</Link>
                  <span className="chip chip--muted">{t(`searchArticleRun_${a.draftStatus ?? ''}`, { defaultValue: a.draftStatus ?? '' })}</span>
                </>
              ) : a.briefStatus === 'completed' ? (
                <Button size="sm" variant="secondary" disabled={drafting === a.briefRunId} onClick={() => void draft(a.briefRunId)}>{t('searchArticleWriteDraft')}</Button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {asking ? (
        <ConfirmDialog
          title={t('searchArticleConfirmTitle')}
          body={(
            <>
              <p className="u-m-0">{t('searchArticleConfirmBody')}</p>
              <TextField label={t('searchArticleTopicLabel')} help={t('searchArticleTopicHelp')} value={topic} maxLength={200} onChange={(e) => setTopic(e.target.value)} />
            </>
          )}
          confirmLabel={t('retryConfirm')}
          busy={busy}
          error={error}
          onConfirm={() => void start()}
          onCancel={() => { if (!busy) { setAsking(false); setError(null); } }}
        />
      ) : null}
    </div>
  );
}
