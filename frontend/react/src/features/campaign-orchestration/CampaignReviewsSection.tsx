/**
 * ADR 1154 D5 / P5 — the Review step's list: every decision waiting on a person
 * for THIS campaign. A filtered view of the one review queue
 * (`GET …/reviews?campaignId=`), drawn on the shared `ReviewCard` and decided
 * through the shared review store, as the inbox and the board lane do. There is
 * no second inbox and no second way to decide.
 *
 * Unlike the board lane, this is the step's main content, so every state is
 * said: loading, a failed read with a retry, and "nothing is waiting". A failed
 * read is never drawn as an empty list.
 *
 * @see docs/adr/1154-campaign-studio-guided-flow.md
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { listReviews, type ReviewRequest } from '../../chat/reviews/reviewClient.js';
import { ReviewCard } from '../../chat/reviews/ReviewCard.js';
import { useReviewStatusStore } from '../../chat/reviews/reviewStatusStore.js';

export function CampaignReviewsSection({ campaignId, onDecided }: { campaignId: string; onDecided?: () => void }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const { t: tc } = useTranslation('common');
  const [reviews, setReviews] = useState<ReviewRequest[] | null>(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try { setReviews(await listReviews('pending', { campaignId })); } catch { setReviews(null); setFailed(true); }
  }, [campaignId]);
  useEffect(() => { void load(); }, [load]);

  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-reviews-title">
      <div className="u-flex u-items-center u-gap-2 u-mb-2">
        <h2 id="campaign-reviews-title" className="u-m-0 u-flex-1 u-fs-16">{t('reviewsTitle')}</h2>
        <Link className="u-fs-13" to="/inbox">{t('reviewsInboxLink')}</Link>
      </div>
      {failed ? (
        <InlineState kind="failed" message={t('reviewsFailed')} announce={t('reviewsFailed')}
          action={<Button variant="link" size="sm" onClick={() => void load()}>{tc('retry')}</Button>} />
      ) : reviews === null ? (
        <InlineState kind="loading" message={tc('loading')} />
      ) : reviews.length === 0 ? (
        <InlineState kind="empty" message={t('reviewsEmpty')} />
      ) : (
        <div className="u-flex u-flex-col u-gap-2">
          {reviews.map((r) => (
            <ReviewCard
              key={r.reviewId}
              review={r}
              compact
              // Through the shared store (ADR 0778): the badge and every other
              // surface see the decision. Reload on failure too, so a stale card
              // never stays up, and tell the page so its steps are read again.
              onDecide={async (action, body) => {
                try {
                  await useReviewStatusStore.getState().decide(r.reviewId, action, body);
                } finally {
                  await load();
                  onDecided?.();
                }
              }}
            />
          ))}
        </div>
      )}
    </section>
  );
}
