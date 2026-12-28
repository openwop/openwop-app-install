/**
 * ADR 0167 (addition 2026-12-26) — "Where approved ads go", on the Plan step of a
 * campaign with ads.
 *
 * With an account chosen, approving the ad copy creates one paused campaign there;
 * without one it becomes a document. The panel says which of the two will happen.
 * Google's political-advertising answer is a declaration a person makes, so it
 * starts empty and is never suggested. "Clear" sends `null`.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { SelectField, TextField } from '../../ui/Field.js';
import { formatCurrencyMinor } from '../../i18n/format.js';
import { isIsoCurrency, majorToMinor, minorToMajorString } from '../../i18n/currencyUnits.js';
import { updateCampaign, type CampaignAdTarget, type MarketingCampaign } from './campaignStudioClient.js';

const PLATFORMS: ReadonlyArray<CampaignAdTarget['platform']> = ['meta', 'google', 'tiktok', 'linkedin'];

interface Draft { platform: CampaignAdTarget['platform']; account: string; url: string; budget: string; currency: string; pageId: string; identityId: string; eu: '' | 'contains' | 'does_not_contain' }

function draftOf(c: MarketingCampaign): Draft {
  const a = c.adTarget;
  return {
    platform: a?.platform ?? 'meta', account: a?.adAccountId ?? '', url: a?.landingUrl ?? '',
    budget: a ? minorToMajorString(a.dailyBudgetMinor, a.currency) : '', currency: a?.currency ?? c.budget?.currency ?? '',
    pageId: a?.pageId ?? '', identityId: a?.identityId ?? '', eu: a?.euPoliticalAdvertising ?? '',
  };
}

export function CampaignAdTargetSection({ campaign, onSaved }: { campaign: MarketingCampaign; onSaved: (c: MarketingCampaign) => void }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const saved = campaign.adTarget;
  const [d, setD] = useState<Draft>(() => draftOf(campaign));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (patch: Partial<Draft>): void => setD((cur) => ({ ...cur, ...patch }));

  const currency = d.currency.trim().toUpperCase();
  const minor = /^\d{1,9}(\.\d{1,3})?$/.test(d.budget.trim()) && isIsoCurrency(currency) ? majorToMinor(d.budget.trim(), currency) : 0;
  const extraMissing = (d.platform === 'meta' && !d.pageId.trim()) || (d.platform === 'tiktok' && !d.identityId.trim()) || (d.platform === 'google' && !d.eu);
  const ready = d.account.trim() !== '' && d.url.trim() !== '' && minor > 0 && !extraMissing;

  const send = async (next: CampaignAdTarget | null): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const updated = await updateCampaign(campaign.id, { adTarget: next });
      setD(draftOf(updated));
      onSaved(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('adTargetSaveFailed'));
    } finally {
      setBusy(false);
    }
  };
  const save = (): void => {
    void send({
      platform: d.platform, adAccountId: d.account.trim(), landingUrl: d.url.trim(), dailyBudgetMinor: minor, currency,
      ...(d.platform === 'meta' ? { pageId: d.pageId.trim() } : {}),
      ...(d.platform === 'tiktok' ? { identityId: d.identityId.trim() } : {}),
      ...(d.platform === 'google' && d.eu ? { euPoliticalAdvertising: d.eu } : {}),
    });
  };

  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-ad-target-title">
      <h2 id="campaign-ad-target-title" className="u-mt-0 u-fs-16">{t('adTargetTitle')}</h2>
      <p className="muted u-mt-0">{t('adTargetIntro')}</p>
      {saved ? (
        <p className="u-mt-0" data-testid="campaign-ad-target-current">
          {t('adTargetCurrent', { platform: t(`platform_${saved.platform}`), account: saved.adAccountId, budget: formatCurrencyMinor(saved.dailyBudgetMinor, saved.currency) })}
        </p>
      ) : (
        <InlineState kind="empty" message={t('adTargetNone')} />
      )}
      <div className="u-grid u-gap-2">
        <SelectField label={t('adTargetPlatform')} value={d.platform} onChange={(e) => { const p = PLATFORMS.find((x) => x === e.target.value); if (p) set({ platform: p }); }}>
          {PLATFORMS.map((p) => <option key={p} value={p}>{t(`platform_${p}`)}</option>)}
        </SelectField>
        <TextField label={t('adTargetAccount')} help={t('adTargetAccountHelp')} value={d.account} onChange={(e) => set({ account: e.target.value })} required />
        {d.platform === 'meta' ? <TextField label={t('adTargetPage')} help={t('adTargetPageHelp')} value={d.pageId} onChange={(e) => set({ pageId: e.target.value })} required /> : null}
        {d.platform === 'tiktok' ? <TextField label={t('adTargetIdentity')} help={t('adTargetIdentityHelp')} value={d.identityId} onChange={(e) => set({ identityId: e.target.value })} required /> : null}
        <TextField label={t('adTargetUrl')} help={t('adTargetUrlHelp')} type="url" placeholder="https://" value={d.url} onChange={(e) => set({ url: e.target.value })} required />
        <TextField label={t('adTargetBudget')} help={t('adTargetBudgetHelp')} inputMode="decimal" value={d.budget} onChange={(e) => set({ budget: e.target.value })} required />
        <TextField label={t('adTargetCurrency')} help={t('adTargetCurrencyHelp')} maxLength={3} value={d.currency} onChange={(e) => set({ currency: e.target.value })} required />
        {d.platform === 'google' ? (
          <SelectField label={t('adTargetEu')} help={t('adTargetEuHelp')} value={d.eu} onChange={(e) => set({ eu: e.target.value === 'contains' || e.target.value === 'does_not_contain' ? e.target.value : '' })} required>
            <option value="">{t('adTargetEuChoose')}</option>
            <option value="does_not_contain">{t('adTargetEuNo')}</option>
            <option value="contains">{t('adTargetEuYes')}</option>
          </SelectField>
        ) : null}
      </div>
      {error ? <InlineState kind="failed" message={error} /> : null}
      <div className="u-flex u-gap-2 u-mt-2">
        <Button onClick={save} disabled={busy || !ready}>{t('adTargetSave')}</Button>
        {saved ? <Button variant="secondary" onClick={() => void send(null)} disabled={busy}>{t('adTargetClear')}</Button> : null}
      </div>
    </section>
  );
}
