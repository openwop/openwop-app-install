/**
 * Campaign Studio CMP-01 (part) — the campaign's planned start and end dates, on the
 * Plan step under the goal.
 *
 * These are planning dates. Nothing starts or stops on them, and the panel says so:
 * a date field beside a campaign reads as a schedule that will act unless told
 * otherwise. Either date may be set alone. An end before the start is refused here
 * (the server refuses it too) with the reason beside the fields. "Clear" sends `null`.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { InlineState } from '../../ui/InlineState.js';
import { TextField } from '../../ui/Field.js';
import { formatDate } from '../../i18n/format.js';
import { updateCampaign, type CampaignSchedule, type MarketingCampaign } from './campaignStudioClient.js';

/** Whole days from start to end, both included. Calendar dates, so no zone is involved. */
export function scheduleDays(schedule: CampaignSchedule | undefined): number | null {
  if (!schedule?.startDate || !schedule.endDate) return null;
  const days = Math.round((Date.parse(`${schedule.endDate}T00:00:00Z`) - Date.parse(`${schedule.startDate}T00:00:00Z`)) / 86_400_000) + 1;
  return Number.isFinite(days) && days > 0 ? days : null;
}

export function CampaignScheduleSection({ campaign, onSaved }: { campaign: MarketingCampaign; onSaved: (c: MarketingCampaign) => void }): JSX.Element {
  const { t } = useTranslation('campaign-orchestration');
  const saved = campaign.schedule;
  const [start, setStart] = useState(saved?.startDate ?? '');
  const [end, setEnd] = useState(saved?.endDate ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (next: CampaignSchedule | null): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const updated = await updateCampaign(campaign.id, { schedule: next });
      setStart(updated.schedule?.startDate ?? '');
      setEnd(updated.schedule?.endDate ?? '');
      onSaved(updated);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('scheduleSaveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const save = (): void => {
    if (start && end && end < start) { setError(t('scheduleEndBeforeStart')); return; }
    void send(start || end ? { ...(start ? { startDate: start } : {}), ...(end ? { endDate: end } : {}) } : null);
  };

  const days = scheduleDays(saved);
  const unchanged = start === (saved?.startDate ?? '') && end === (saved?.endDate ?? '');
  let current: string | null = null;
  if (saved?.startDate && saved.endDate) current = t('scheduleCurrentBoth', { start: formatDate(saved.startDate), end: formatDate(saved.endDate) });
  else if (saved?.startDate) current = t('scheduleCurrentStart', { start: formatDate(saved.startDate) });
  else if (saved?.endDate) current = t('scheduleCurrentEnd', { end: formatDate(saved.endDate) });

  return (
    <section className="surface-card u-mb-4" aria-labelledby="campaign-schedule-title">
      <h2 id="campaign-schedule-title" className="u-mt-0 u-fs-16">{t('scheduleTitle')}</h2>
      <p className="muted u-mt-0">{t('scheduleIntro')}</p>
      {current ? (
        <p className="u-mt-0" data-testid="campaign-schedule-current">
          {current}{days !== null ? <> {t('scheduleDays', { count: days })}</> : null}
        </p>
      ) : (
        <InlineState kind="empty" message={t('scheduleNone')} />
      )}
      <div className="u-flex u-gap-2 u-flex-wrap u-items-end">
        <TextField label={t('scheduleStart')} type="date" value={start} max={end || undefined} onChange={(e) => setStart(e.target.value)} />
        <TextField label={t('scheduleEnd')} type="date" value={end} min={start || undefined} onChange={(e) => setEnd(e.target.value)} />
      </div>
      {error ? <InlineState kind="failed" message={error} /> : null}
      <div className="u-flex u-gap-2 u-mt-2">
        <Button onClick={save} disabled={busy || unchanged}>{t('scheduleSave')}</Button>
        {saved ? <Button variant="secondary" onClick={() => void send(null)} disabled={busy}>{t('scheduleClear')}</Button> : null}
      </div>
    </section>
  );
}
