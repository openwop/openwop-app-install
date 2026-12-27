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
 *
 * ADR 1310 D8 adds TikTok and LinkedIn as sheets to paste (neither can take an
 * import file we could build honestly), images (picked from the campaign's own, or
 * decided by its approved variant set) with a zip of exactly the images the sheet
 * names, and a person's "it imported" report, which is what turns an import file
 * from unverified to verified for the workspace. Nothing is read until asked for.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Field } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { formatDate } from '../../i18n/format.js';
import {
  ChannelRetryError, getAdUploadFile, getAdUploadImages, reportAdUploadImport, saveAdUploadFile, saveAdUploadZip,
  type AdUploadFile, type AdUploadImageChoice, type AdUploadPlatform,
} from './progressClient.js';

const KNOWN_REASONS = new Set(['ad_copy_not_approved', 'too_few_for_google', 'no_variants_for_platform', 'all_items_rejected', 'bad_answer', 'image_not_in_campaign', 'variant_set_decides_images', 'no_images', 'image_gone']);
const KNOWN_WARNINGS = new Set([
  'no_daily_budget', 'cell_neutralised', 'too_long_left_out', 'cta_not_mapped', 'over_limit_left_out',
  'ads_left_out', 'groups_left_out', 'images_left_out', 'image_unavailable',
]);
const PLATFORMS: readonly AdUploadPlatform[] = ['google', 'meta', 'tiktok', 'linkedin'];
const PLATFORM_NAME: Readonly<Record<AdUploadPlatform, string>> = { google: 'Google', meta: 'Meta', tiktok: 'TikTok', linkedin: 'LinkedIn' };

function urlOk(v: string): boolean {
  try { const u = new URL(v.trim()); return u.protocol === 'https:' && !u.username && !u.password; } catch { return false; }
}
const budgetOk = (v: string): boolean => v.trim() === '' || (/^\d{1,7}(\.\d{1,2})?$/.test(v.trim()) && Number(v) > 0);

type ImageState = { state: 'closed' } | { state: 'loading' } | { state: 'failed' } | { state: 'ready'; source: 'variant-set' | 'campaign'; images: AdUploadImageChoice[] };

export function AdUploadPanel({ campaignId }: { campaignId: string }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const [open, setOpen] = useState(false);
  const [finalUrl, setFinalUrl] = useState('');
  const [budget, setBudget] = useState('');
  const [busy, setBusy] = useState<AdUploadPlatform | 'zip' | 'report' | null>(null);
  const [done, setDone] = useState<AdUploadFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [images, setImages] = useState<ImageState>({ state: 'closed' });
  const [picked, setPicked] = useState<string[]>([]);
  if (!open) return <Button size="sm" variant="quiet" onClick={() => setOpen(true)}>{t('adUploadOpen')}</Button>;
  const urlBad = finalUrl.trim() !== '' && !urlOk(finalUrl);
  const budgetBad = !budgetOk(budget);
  const ready = urlOk(finalUrl) && !budgetBad && busy === null;
  const optsFor = (platform: AdUploadPlatform) => ({
    finalUrl: finalUrl.trim(), ...(budget.trim() ? { dailyBudget: budget.trim() } : {}),
    // A search ad shows no image; the approved variant set needs no pick.
    ...(platform !== 'google' && images.state === 'ready' && images.source === 'campaign' && picked.length ? { images: picked } : {}),
  });
  const say = (e: unknown, generic: string): void => {
    const reason = e instanceof ChannelRetryError ? e.reason : undefined;
    setError(reason && KNOWN_REASONS.has(reason) ? t(`adUploadError_${reason}`) : t(generic));
  };
  const download = async (platform: AdUploadPlatform): Promise<void> => {
    setBusy(platform); setError(null); setDone(null);
    try {
      const f = await getAdUploadFile(campaignId, platform, optsFor(platform));
      saveAdUploadFile(f);
      setDone(f);
    } catch (e) { say(e, 'adUploadErrorGeneric'); } finally { setBusy(null); }
  };
  const downloadZip = async (f: AdUploadFile): Promise<void> => {
    setBusy('zip'); setError(null);
    try { await saveAdUploadZip(campaignId, f.platform, optsFor(f.platform), f.filename); } catch (e) { say(e, 'adUploadZipError'); } finally { setBusy(null); }
  };
  const report = async (f: AdUploadFile): Promise<void> => {
    setBusy('report'); setError(null);
    try {
      const r = await reportAdUploadImport(campaignId, f.platform);
      setDone({ ...f, verified: true, ...(r.verifiedAt ? { verifiedAt: r.verifiedAt } : {}) });
    } catch (e) { say(e, 'adUploadReportError'); } finally { setBusy(null); }
  };
  const loadImages = async (): Promise<void> => {
    setImages({ state: 'loading' });
    try { setImages({ state: 'ready', ...(await getAdUploadImages(campaignId)) }); } catch { setImages({ state: 'failed' }); }
  };
  const toggle = (id: string): void => setPicked((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  const when = (iso?: string): string => (iso ? formatDate(iso) : '');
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
      <div className="u-grid u-gap-1" data-testid="ad-upload-images">
        {images.state === 'closed' ? (
          <div><Button size="sm" variant="quiet" onClick={() => void loadImages()}>{t('adUploadImagesOpen')}</Button></div>
        ) : images.state === 'loading' ? (
          <p className="muted u-m-0 u-fs-13">{t('adUploadImagesLoading')}</p>
        ) : images.state === 'failed' ? (
          <Notice variant="error">{t('adUploadImagesFailed')}</Notice>
        ) : images.source === 'variant-set' ? (
          <p className="muted u-m-0 u-fs-13">{t('adUploadImagesFromSet')}</p>
        ) : images.images.length === 0 ? (
          <p className="muted u-m-0 u-fs-13">{t('adUploadImagesNone')}</p>
        ) : (
          <fieldset className="u-grid u-gap-1 u-m-0">
            <legend className="u-fs-13 u-fw-600">{t('adUploadImagesLegend')}</legend>
            {images.images.map((img) => (
              <label key={img.assetId} className="action-bar u-gap-1 u-items-center u-text-sm">
                <input type="checkbox" checked={picked.includes(img.assetId)} onChange={() => toggle(img.assetId)} />
                <span>{img.name}</span>
              </label>
            ))}
          </fieldset>
        )}
      </div>
      <div className="u-flex u-flex-wrap u-gap-2">
        {PLATFORMS.map((p) => (
          <Button key={p} size="sm" variant="secondary" disabled={!ready} onClick={() => void download(p)}>
            {busy === p ? t('adUploadWorking') : t(`adUpload_${p}`)}
          </Button>
        ))}
      </div>
      <p className="muted u-m-0 u-fs-13">{t('adUploadPausedNote')}</p>
      <p className="muted u-m-0 u-fs-13">{t('adUploadSheetsNote')}</p>
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {done ? (
        <Notice variant="success" announce={t('adUploadSaved', { filename: done.filename, count: done.rows })}>
          {t('adUploadSaved', { filename: done.filename, count: done.rows })}
          {done.warnings.length > 0 ? (
            <ul className="u-m-0" data-testid="ad-upload-warnings">
              {done.warnings.map((w) => (
                <li key={`${w.code}-${w.detail ?? ''}`}>{KNOWN_WARNINGS.has(w.code) ? t(`adUploadWarn_${w.code}`, { detail: w.detail ?? '', platform: PLATFORM_NAME[done.platform] }) : t('adUploadWarnOther', { code: w.code })}</li>
              ))}
            </ul>
          ) : null}
        </Notice>
      ) : null}
      {done && done.kind === 'copy-sheet' ? <p className="u-m-0 u-fs-13" data-testid="ad-upload-sheet-note">{t(`adUploadSheet_${done.platform}`)}</p> : null}
      {done && done.images.length > 0 ? (
        <div>
          <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void downloadZip(done)}>
            {busy === 'zip' ? t('adUploadWorking') : t('adUploadZip', { count: done.images.length })}
          </Button>
        </div>
      ) : null}
      {done && done.kind === 'import' ? (
        done.verified ? (
          <p className="u-m-0 u-fs-13" data-testid="ad-upload-verified">{t('adUploadVerified', { platform: PLATFORM_NAME[done.platform], date: when(done.verifiedAt) })}</p>
        ) : (
          <div className="u-flex u-flex-wrap u-items-center u-gap-2">
            <span className="muted u-fs-13">{t('adUploadReportAsk', { platform: PLATFORM_NAME[done.platform] })}</span>
            <Button size="sm" variant="quiet" disabled={busy !== null} onClick={() => void report(done)}>{busy === 'report' ? t('adUploadWorking') : t('adUploadReport')}</Button>
          </div>
        )
      ) : null}
    </div>
  );
}
