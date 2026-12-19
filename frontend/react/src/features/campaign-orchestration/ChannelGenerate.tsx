/**
 * ADR 1246 D3 — Generate: start the first run of a channel that has not started.
 *
 * Offered only where the server says a channel is `not-started`. It starts the
 * channel's existing chain through `POST …/channels/:channel/start`, with the
 * same run tag and permission checks as "Run again" (`ChannelRetry`). The draft
 * still waits in Review; ads are still created paused. Like a retry it spends the
 * workspace's AI key, so it asks first. The server decides; a refusal shows the
 * words for its reason, and a channel that started meanwhile re-reads the row.
 *
 * @see docs/adr/1246-campaign-studio-design-gaps.md
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { toast } from '../../ui/toast.js';
import { ChannelRetryError, startCampaignChannel } from './progressClient.js';

/** The server's refusal codes this page has words for. Anything else gets the general line. */
const REASON_KEY: Record<string, string> = {
  already_started: 'generateAlreadyStarted',
  outcomes_unknown: 'generateOutcomesUnknown',
  campaign_closed: 'generateCampaignClosed',
  brief_missing: 'retryBriefMissing',
  channel_not_in_campaign: 'generateNotInCampaign',
  forbidden_scope: 'retryNotAllowed',
};

export function ChannelGenerate({ campaignId, channel, channelLabel, onStarted }: {
  campaignId: string; channel: string; channelLabel: string; onStarted: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await startCampaignChannel(campaignId, channel);
      setAsking(false);
      // The card re-reads and shows the running channel, so the confirmation is a toast.
      toast.success(t('generateStarted', { channel: channelLabel }));
      onStarted();
    } catch (e) {
      const key = e instanceof ChannelRetryError ? (e.reason ? REASON_KEY[e.reason] : e.status === 403 ? 'retryNotAllowed' : undefined) : undefined;
      setError(key ? t(key) : t('retryFailed'));
      // Someone started it meanwhile: the card's state is stale, so re-read it.
      if (e instanceof ChannelRetryError && e.reason === 'already_started') onStarted();
    } finally { setBusy(false); }
  };

  return (
    <>
      <Button size="sm" variant="secondary" aria-label={t('generateButtonLabel', { channel: channelLabel })}
        onClick={() => { setError(null); setAsking(true); }}>{t('generateButton')}</Button>
      {asking ? (
        <ConfirmDialog
          title={t('generateConfirmTitle', { channel: channelLabel })}
          body={<p className="u-m-0">{t('generateConfirmBody')}</p>}
          confirmLabel={t('retryConfirm')}
          busy={busy}
          error={error}
          onConfirm={() => void confirm()}
          onCancel={() => { if (!busy) { setAsking(false); setError(null); } }}
        />
      ) : null}
    </>
  );
}
