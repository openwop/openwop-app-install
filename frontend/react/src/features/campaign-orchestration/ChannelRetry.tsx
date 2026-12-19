/**
 * Campaign Studio AGT-03 (user decision 2026-12-18) — "Run again" for ONE channel
 * whose run ended before its draft was approved.
 *
 * The button asks first, because a retry starts a new run: it drafts the channel
 * again from the brief with the workspace's AI key, and every review asks again.
 * The ended run is kept. The server decides whether the channel can be retried
 * and by whom (`POST …/channels/:channel/retry`); a refusal is shown in words
 * and nothing is reported as started. GEN-06: the dialog can also ask for the
 * new draft to differ in one named way (simpler, shorter, more technical, more
 * urgent, with proof, another angle); the server holds the closed list. On success the page re-reads progress,
 * and the row then shows the new run.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { ConfirmDialog } from '../../ui/ConfirmDialog.js';
import { toast } from '../../ui/toast.js';
import { SelectField } from '../../ui/Field.js';
import { CHANNEL_REFINE_OPS, ChannelRetryError, retryCampaignChannel, type CampaignPersonaOption, type ChannelRefineOp } from './progressClient.js';

/** The server's refusal codes this page has words for. Anything else gets the general line. */
const REASON_KEY: Record<string, string> = {
  not_retryable: 'retryNotRetryable',
  retry_in_progress: 'retryInProgress',
  campaign_closed: 'retryCampaignClosed',
  brief_missing: 'retryBriefMissing',
  forbidden_scope: 'retryNotAllowed',
  persona_not_in_brief: 'retryPersonaGone',
};

export function ChannelRetry({ campaignId, channel, channelLabel, how, onRetried, personas }: {
  campaignId: string; channel: string; channelLabel: string; how: 'rejected' | 'stopped'; onRetried: () => void;
  /** GEN-04 — the brief's personas the new draft can be written for; `'failed'`
   *  when they could not be read (said in the dialog); absent or empty: no choice. */
  personas?: CampaignPersonaOption[] | 'failed';
}): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // GEN-06 — '' is a plain draft from the brief; a named option asks for a difference.
  const [refineOp, setRefineOp] = useState<ChannelRefineOp | ''>('');
  // GEN-04 — '' writes for every persona of the brief; an id writes for that one.
  const [personaId, setPersonaId] = useState('');
  const offered = Array.isArray(personas) ? personas : [];

  const confirm = async (): Promise<void> => {
    setBusy(true); setError(null);
    try {
      await retryCampaignChannel(campaignId, channel, refineOp || undefined, offered.some((p) => p.id === personaId) ? personaId : undefined);
      setAsking(false);
      // The row re-reads and then shows the new run with its own link, so the
      // confirmation is a toast: an inline message would be replaced at once.
      toast.success(t('retryStarted', { channel: channelLabel }));
      onRetried();
    } catch (e) {
      const key = e instanceof ChannelRetryError ? (e.reason ? REASON_KEY[e.reason] : e.status === 403 ? 'retryNotAllowed' : undefined) : undefined;
      setError(key ? t(key) : t('retryFailed'));
    } finally { setBusy(false); }
  };

  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => { setError(null); setRefineOp(''); setPersonaId(''); setAsking(true); }}>{t('retryButton', { channel: channelLabel })}</Button>
      {asking ? (
        <ConfirmDialog
          title={t('retryConfirmTitle', { channel: channelLabel })}
          body={(
            <>
              <p className="u-mt-0">{t(how === 'rejected' ? 'retryConfirmBodyRejected' : 'retryConfirmBodyStopped')}</p>
              <SelectField label={t('retryRefineLabel')} help={t('retryRefineHelp')} value={refineOp} disabled={busy}
                onChange={(e) => setRefineOp(CHANNEL_REFINE_OPS.find((o) => o === e.target.value) ?? '')}>
                <option value="">{t('retryRefine_none')}</option>
                {CHANNEL_REFINE_OPS.map((o) => <option key={o} value={o}>{t(`retryRefine_${o.replace(/-/g, '_')}`)}</option>)}
              </SelectField>
              {offered.length > 0 ? (
                <SelectField label={t('retryPersonaLabel')} help={t('retryPersonaHelp')} value={personaId} disabled={busy}
                  onChange={(e) => setPersonaId(offered.some((p) => p.id === e.target.value) ? e.target.value : '')}>
                  <option value="">{t('retryPersona_all')}</option>
                  {offered.map((p) => <option key={p.id} value={p.id}>{p.role ? t('retryPersonaOption', { name: p.name, role: p.role }) : p.name}</option>)}
                </SelectField>
              ) : null}
              {personas === 'failed' ? <p className="u-mb-0 u-fs-13 u-text-muted">{t('retryPersonasFailed')}</p> : null}
            </>
          )}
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
