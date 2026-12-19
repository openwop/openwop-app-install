/**
 * Campaign Studio CMP-01 (part) — who owns the campaign, on the Plan step under the dates.
 *
 * The owner is the person who answers for the campaign. It is a label: it grants
 * nothing and nothing is sent to them, and the panel says so. Anyone who can read
 * the campaign sees the owner by name. Only someone who can edit it gets the list
 * of the client's members to choose from (the server leaves the list out for a
 * reader). An owner who has since left the client is still shown as the owner,
 * with a note, so the field never silently reads as empty. A failed load is a
 * failure, never "no owner".
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { SelectField } from '../../ui/Field.js';
import { getCampaignOwner, updateCampaign, type CampaignOwnerInfo, type MarketingCampaign } from './campaignStudioClient.js';

export function CampaignOwnerSection({ campaign, onSaved }: { campaign: MarketingCampaign; onSaved: (c: MarketingCampaign) => void }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [info, setInfo] = useState<CampaignOwnerInfo | 'failed' | null>(null);
  const [choice, setChoice] = useState(campaign.ownerUserId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try { setInfo(await getCampaignOwner(campaign.id)); } catch { setInfo('failed'); }
  }, [campaign.id]);
  // Reloaded when the saved owner changes, so the name shown is the server's.
  useEffect(() => { void load(); }, [load, campaign.ownerUserId]);
  useEffect(() => { setChoice(campaign.ownerUserId ?? ''); }, [campaign.ownerUserId]);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      onSaved(await updateCampaign(campaign.id, { ownerUserId: choice === '' ? null : choice }));
    } catch (e) {
      setError(e instanceof Error ? e.message : t('ownerSaveFailed'));
    } finally {
      setBusy(false);
    }
  };

  let body: JSX.Element;
  if (info === null) body = <InlineState kind="loading" message={t('ownerLoading')} />;
  else if (info === 'failed') {
    body = (
      <>
        <InlineState kind="failed" message={t('ownerLoadFailed')} />
        <Button variant="secondary" size="sm" onClick={() => { setInfo(null); void load(); }}>{t('ownerRetry')}</Button>
      </>
    );
  } else {
    const { owner } = info;
    const options = info.options ?? [];
    // The current owner stays choosable when they have left the client, so saving
    // an unrelated change of mind never drops them by accident.
    const departed = owner && !owner.member ? owner : null;
    body = (
      <>
        {owner ? (
          <p className="u-mt-0" data-testid="campaign-owner-current">
            {owner.member ? t('ownerCurrent', { name: owner.displayName }) : t('ownerLeft')}
          </p>
        ) : (
          <InlineState kind="empty" message={t('ownerNone')} />
        )}
        {info.canAssign ? (
          <>
            <SelectField label={t('ownerLabel')} value={choice} onChange={(e) => setChoice(e.target.value)} disabled={busy}>
              <option value="">{t('ownerOption_none')}</option>
              {departed ? <option value={departed.userId}>{t('ownerOption_left')}</option> : null}
              {options.map((m) => <option key={m.userId} value={m.userId}>{m.displayName}</option>)}
            </SelectField>
            {error ? <InlineState kind="failed" message={error} /> : null}
            <div className="u-flex u-gap-2 u-mt-2">
              <Button onClick={() => void save()} disabled={busy || choice === (campaign.ownerUserId ?? '')}>{t('ownerSave')}</Button>
            </div>
          </>
        ) : (
          <p className="muted u-mt-0">{t('ownerReadOnly')}</p>
        )}
      </>
    );
  }

  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-owner-title">
      <h2 id="campaign-owner-title" className="u-mt-0 u-fs-16">{t('ownerTitle')}</h2>
      <p className="muted u-mt-0">{t('ownerIntro')}</p>
      {body}
    </section>
  );
}
