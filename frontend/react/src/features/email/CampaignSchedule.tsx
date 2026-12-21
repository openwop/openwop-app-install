/**
 * ADR 1257 D5 (Campaign Studio LIF-02) — a campaign's schedule on the Email page:
 * when it sends, Cancel before the first batch, "Stop the rest" after it, and why a
 * stopped or cancelled schedule stopped. "Schedule…" opens an inline panel that reads
 * what scheduling still needs (approval, a test send of this version by you, the
 * sender and the postal address) only when it is opened.
 *
 * ADR 1257 P2 — the panel also offers "at a local time for each recipient": a date and a
 * time read on each recipient's own clock. The row then says so, with the client's zone
 * for people whose zone is not known.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Field } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { formatDateTime } from '../../i18n/format.js';
import type { Campaign } from './emailClient.js';
import {
  cancelSchedule, getScheduleReadiness, resumeSchedule, scheduleCampaign, stopSchedule, ScheduleError,
  type ScheduleReadiness,
} from './scheduleClient.js';

/** Reasons the page words itself; anything else reads as `scheduleWhy_other`. */
const KNOWN_REASONS = new Set([
  'provider_failure', 'stopped', 'schedule_off', 'scheduler_lost_access', 'sender_missing', 'postal_address_missing',
  'campaign_changed', 'campaign_gone', 'sending_paused', 'credential_required', 'schedule_too_soon', 'schedule_too_far',
  'test_send_required', 'not_approved', 'already_scheduled', 'schedule_started', 'not_sending', 'not_held', 'campaign_scheduled',
  'timezone_unknown',
]);
export const whyKey = (reason: string | undefined): string => `scheduleWhy_${reason && KNOWN_REASONS.has(reason) ? reason : 'other'}`;

/** The server refuses Send while a schedule is live (`campaign_scheduled`). */
export const scheduleActive = (c: Campaign): boolean => c.schedule?.state === 'scheduled' || c.schedule?.state === 'sending' || c.schedule?.state === 'held';

const NEEDS: Array<[keyof ScheduleReadiness, string]> = [
  ['toggle', 'scheduleNeedToggle'], ['approved', 'scheduleNeedApproved'], ['testSend', 'scheduleNeedTest'],
  ['sender', 'scheduleNeedSender'], ['postalAddress', 'scheduleNeedPostal'],
];

function toLocalInput(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

type Panel = { kind: 'closed' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; readiness: ScheduleReadiness; clientZone?: string };

export function CampaignSchedule({ orgId, campaign, onChanged }: { orgId: string; campaign: Campaign; onChanged: () => void }): JSX.Element | null {
  const { t } = useTranslation('email');
  const s = campaign.schedule;
  const [panel, setPanel] = useState<Panel>({ kind: 'closed' });
  const [value, setValue] = useState('');
  const [mode, setMode] = useState<'at' | 'recipient-local'>('at');
  const [localDate, setLocalDate] = useState('');
  const [localTime, setLocalTime] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act = async (fn: () => Promise<unknown>): Promise<void> => {
    setBusy(true); setError(null);
    try { await fn(); setPanel({ kind: 'closed' }); onChanged(); }
    catch (e) { setError(t('scheduleFailed', { why: t(whyKey(e instanceof ScheduleError ? e.reason : undefined)) })); }
    finally { setBusy(false); }
  };
  const open = async (): Promise<void> => {
    setPanel({ kind: 'loading' }); setError(null);
    try {
      const r = await getScheduleReadiness(orgId, campaign.campaignId);
      setPanel({ kind: 'ready', readiness: r.readiness, ...(r.clientZone ? { clientZone: r.clientZone } : {}) });
    }
    catch { setPanel({ kind: 'failed' }); }
  };
  const when = (iso: string): string => formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' });
  const active = scheduleActive(campaign);
  if (!active && !campaign.canSchedule && !(s?.state === 'cancelled' && s.heldReason)) return null;

  return (
    <div className="u-grid u-gap-2" data-testid={`campaign-schedule-${campaign.campaignId}`}>
      {s?.state === 'scheduled' ? (
        <div className="u-flex u-gap-2 u-items-center u-flex-wrap">
          <span className="chip chip--info">{s.kind === 'recipient-local' && s.localDate && s.localTime
            ? t('scheduledLocalLine', { time: s.localTime, date: s.localDate, when: when(s.at) })
            : t('scheduledLine', { when: when(s.at) })}</span>
          <Button variant="quiet" size="sm" disabled={busy} onClick={() => void act(() => cancelSchedule(orgId, campaign.campaignId))}>{t('scheduleCancel')}</Button>
        </div>
      ) : null}
      {s?.state === 'sending' ? (
        <div className="u-flex u-gap-2 u-items-center u-flex-wrap">
          <span className="chip chip--info">{t('scheduleSendingLine', { when: when(s.startedAt ?? s.at) })}</span>
          <Button variant="quiet" size="sm" disabled={busy} onClick={() => void act(() => stopSchedule(orgId, campaign.campaignId))}>{t('scheduleStop')}</Button>
        </div>
      ) : null}
      {s?.kind === 'recipient-local' && (s.state === 'scheduled' || s.state === 'sending') ? (
        <p className="muted u-fs-12 u-m-0">{s.clientZone ? t('scheduleLocalFallbackZone', { zone: s.clientZone }) : t('scheduleLocalFallbackFirst')}</p>
      ) : null}
      {s?.state === 'held' ? (
        <Notice variant="warning">
          <span>{t('scheduleHeldLine', { why: t(whyKey(s.heldReason)) })}</span>{' '}
          <Button variant="quiet" size="sm" disabled={busy} onClick={() => void act(() => resumeSchedule(orgId, campaign.campaignId))}>{t('scheduleResume')}</Button>
          {!s.startedAt ? <Button variant="quiet" size="sm" disabled={busy} onClick={() => void act(() => cancelSchedule(orgId, campaign.campaignId))}>{t('scheduleCancel')}</Button> : null}
        </Notice>
      ) : null}
      {s?.state === 'cancelled' && s.heldReason ? (
        <p className="muted u-fs-12 u-m-0">{t('scheduleCancelledLine', { why: t(whyKey(s.heldReason)) })}</p>
      ) : null}
      {error ? <Notice variant="error" announce={error}>{error}</Notice> : null}
      {campaign.canSchedule && !active ? (
        panel.kind === 'closed' ? (
          <div><Button variant="quiet" size="sm" aria-expanded={false} onClick={() => void open()}>{t('scheduleOpen')}</Button></div>
        ) : (
          <div className="surface-card u-grid u-gap-2" role="group" aria-label={t('scheduleTitle')}>
            <strong>{t('scheduleTitle')}</strong>
            {panel.kind === 'loading' ? <p className="muted u-m-0">{t('scheduleLoading')}</p> : null}
            {panel.kind === 'failed' ? (
              <Notice variant="error" announce={t('scheduleLoadFailed')}>
                {t('scheduleLoadFailed')}{' '}<Button variant="quiet" size="sm" onClick={() => void open()}>{t('scheduleRetry')}</Button>
              </Notice>
            ) : null}
            {panel.kind === 'ready' ? (
              NEEDS.some(([k]) => !panel.readiness[k]) ? (
                <div>
                  <p className="u-m-0">{t('scheduleNeeds')}</p>
                  <ul className="u-m-0">{NEEDS.filter(([k]) => !panel.readiness[k]).map(([k, key]) => <li key={k}>{t(key)}</li>)}</ul>
                </div>
              ) : (
                <form className="u-grid u-gap-2" onSubmit={(e) => {
                  e.preventDefault();
                  if (busy) return;
                  if (mode === 'at') {
                    if (!value) return;
                    void act(() => scheduleCampaign(orgId, campaign.campaignId, new Date(value).toISOString()));
                  } else {
                    if (!localDate || !localTime) return;
                    void act(() => scheduleCampaign(orgId, campaign.campaignId, { kind: 'recipient-local', localDate, localTime }));
                  }
                }}>
                  <Field label={t('scheduleModeLabel')} className="u-mb-0">
                    {(wiring) => (
                      <select {...wiring} className="u-w-auto" value={mode} onChange={(e) => { setMode(e.target.value === 'recipient-local' ? 'recipient-local' : 'at'); setError(null); }}>
                        <option value="at">{t('scheduleModeAt')}</option>
                        <option value="recipient-local">{t('scheduleModeLocal')}</option>
                      </select>
                    )}
                  </Field>
                  <div className="u-flex u-gap-2 u-items-end u-flex-wrap">
                    {mode === 'at' ? (
                      <Field label={t('scheduleAtLabel')} className="u-mb-0">
                        {(wiring) => (
                          <input {...wiring} type="datetime-local" className="u-w-auto" value={value}
                            min={toLocalInput(new Date(Date.now() + 10 * 60_000))}
                            onChange={(e) => { setValue(e.target.value); setError(null); }} />
                        )}
                      </Field>
                    ) : (
                      <>
                        <Field label={t('scheduleLocalDateLabel')} className="u-mb-0">
                          {(wiring) => <input {...wiring} type="date" className="u-w-auto" value={localDate} onChange={(e) => { setLocalDate(e.target.value); setError(null); }} />}
                        </Field>
                        <Field label={t('scheduleLocalTimeLabel')} className="u-mb-0">
                          {(wiring) => <input {...wiring} type="time" className="u-w-auto" value={localTime} onChange={(e) => { setLocalTime(e.target.value); setError(null); }} />}
                        </Field>
                      </>
                    )}
                    <Button variant="secondary" size="sm" type="submit" disabled={busy || (mode === 'at' ? !value : !localDate || !localTime)}>{busy ? t('scheduleBusy') : t('scheduleSave')}</Button>
                  </div>
                  {mode === 'recipient-local' ? (
                    <p className="muted u-fs-12 u-m-0">{panel.clientZone ? t('scheduleLocalFallbackZone', { zone: panel.clientZone }) : t('scheduleLocalFallbackFirst')}</p>
                  ) : null}
                </form>
              )
            ) : null}
            <p className="muted u-fs-12 u-m-0">{t('scheduleHint')}</p>
            <div><Button variant="quiet" size="sm" onClick={() => { setPanel({ kind: 'closed' }); setError(null); }}>{t('scheduleClose')}</Button></div>
          </div>
        )
      ) : null}
    </div>
  );
}
