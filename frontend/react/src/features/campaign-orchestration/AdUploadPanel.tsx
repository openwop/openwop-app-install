/**
 * Campaign Studio ADS-14 (part) — download the approved ad copy as a file a person
 * uploads by hand: Google Ads Editor or Meta Ads Manager. For when no ad account
 * is connected, or the team prefers to upload itself.
 *
 * Shown on the ad copy card once the copy is approved. The server builds the
 * file; this asks for the two things the copy does not hold (the landing page
 * and, optionally, a daily budget), saves the file, and repeats the server's
 * warnings. Both files say plainly that they have not been checked against a
 * real import (user decision 2026-12-19). Everything in them is paused.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Field } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { ChannelRetryError, getAdUploadFile, saveAdUploadFile, type AdUploadFile, type AdUploadPlatform } from './progressClient.js';

const KNOWN_REASONS = new Set(['ad_copy_not_approved', 'too_few_for_google', 'no_variants_for_platform', 'bad_answer']);
const KNOWN_WARNINGS = new Set(['no_daily_budget', 'cell_neutralised', 'too_long_left_out', 'cta_not_mapped', 'over_limit_left_out']);

function urlOk(v: string): boolean {
  try { const u = new URL(v.trim()); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; }
}
const budgetOk = (v: string): boolean => v.trim() === '' || (/^\d{1,7}(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0);

export function AdUploadPanel({ campaignId }: { campaignId: string }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [open, setOpen] = useState(false);
  const [finalUrl, setFinalUrl] = useState('');
  const [budget, setBudget] = useState('');
  const [busy, setBusy] = useState<AdUploadPlatform | null>(null);
  const [done, setDone] = useState<AdUploadFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (!open) return <Button size="sm" variant="quiet" onClick={() => setOpen(true)}>{t('adUploadOpen')}</Button>;
  const urlBad = finalUrl.trim() !== '' && !urlOk(finalUrl);
  const budgetBad = !budgetOk(budget);
  const ready = urlOk(finalUrl) && !budgetBad && busy === null;
  const download = async (platform: AdUploadPlatform): Promise<void> => {
    setBusy(platform); setError(null); setDone(null);
    try {
      const f = await getAdUploadFile(campaignId, platform, { finalUrl: finalUrl.trim(), ...(budget.trim() ? { dailyBudget: budget.trim() } : {}) });
      saveAdUploadFile(f);
      setDone(f);
    } catch (e) {
      const reason = e instanceof ChannelRetryError ? e.reason : undefined;
      setError(reason && KNOWN_REASONS.has(reason) ? t(`adUploadError_${reason}`) : t('adUploadErrorGeneric'));
    } finally { setBusy(null); }
  };
  return (
    <div className="u-grid u-gap-2 u-w-full" role="group" aria-label={t('adUploadTitle')} data-testid="ad-upload-panel">
      <div className="u-flex u-flex-wrap u-items-center u-gap-2">
        <span className="u-fw-600 u-fs-13">{t('adUploadTitle')}</span>
        <Button size="sm" variant="quiet" onClick={() => setOpen(false)}>{t('adUploadClose')}</Button>
      </div>
      <Notice variant="warning">{t('adUploadUnverified')}</Notice>
      <Field label={t('adUploadUrlLabel')} help={t('adUploadUrlHelp')} error={urlBad ? t('adUploadUrlBad') : undefined} required>
        {(w) => <input {...w} type="url" inputMode="url" value={finalUrl} onChange={(e) => setFinalUrl(e.target.value)} placeholder="https://" />}
      </Field>
      <Field label={t('adUploadBudgetLabel')} help={t('adUploadBudgetHelp')} error={budgetBad ? t('adUploadBudgetBad') : undefined}>
        {(w) => <input {...w} inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} />}
      </Field>
      <div className="u-flex u-flex-wrap u-gap-2">
        <Button size="sm" variant="secondary" disabled={!ready} onClick={() => void download('google')}>{busy === 'google' ? t('adUploadWorking') : t('adUploadGoogle')}</Button>
        <Button size="sm" variant="secondary" disabled={!ready} onClick={() => void download('meta')}>{busy === 'meta' ? t('adUploadWorking') : t('adUploadMeta')}</Button>
      </div>
      <p className="muted u-m-0 u-fs-13">{t('adUploadPausedNote')}</p>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {done ? (
        <Notice variant="success" announce={t('adUploadSaved', { filename: done.filename, count: done.rows })}>
          {t('adUploadSaved', { filename: done.filename, count: done.rows })}
          {done.warnings.length > 0 ? (
            <ul className="u-m-0" data-testid="ad-upload-warnings">
              {done.warnings.map((w) => (
                <li key={`${w.code}-${w.detail ?? ''}`}>{KNOWN_WARNINGS.has(w.code) ? t(`adUploadWarn_${w.code}`, { detail: w.detail ?? '' }) : t('adUploadWarnOther', { code: w.code })}</li>
              ))}
            </ul>
          ) : null}
        </Notice>
      ) : null}
    </div>
  );
}
