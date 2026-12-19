/**
 * ADR 1246 D5 — "Launch later", under Go Live on the Launch step.
 *
 * Sets, moves or clears the campaign's launch time. Nothing is checked when it is
 * set: when the time comes the server makes Go Live's checks again, as the
 * person who set it, and launches only if they pass. So a launch can be set
 * before every approval is in, and this section says so. A launch that came due
 * and did not start says why, and a new time can be set.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { Field } from '../../ui/Field.js';
import { Notice } from '../../ui/Notice.js';
import { formatDateTime } from '../../i18n/format.js';
import { AutopilotError, cancelScheduledLaunch, scheduleLaunch, type ScheduledLaunch } from './autopilotClient.js';

/** A `datetime-local` value (local wall time, minutes) for a Date. */
function toLocalInput(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

type Failure = 'past' | 'forbidden' | 'live' | 'closed' | 'save' | 'cancel';

function failureOf(e: unknown): Failure {
  if (!(e instanceof AutopilotError)) return 'save';
  if (e.status === 403) return 'forbidden';
  if (e.reason === 'launch_at_past' || e.reason === 'launch_at_invalid') return 'past';
  if (e.reason === 'campaign_live') return 'live';
  if (e.reason === 'campaign_closed') return 'closed';
  return 'save';
}

const FAILURE_KEY: Record<Failure, string> = {
  past: 'scheduleFailedPast',
  forbidden: 'scheduleFailedForbidden',
  live: 'scheduleFailedLive',
  closed: 'scheduleFailedClosed',
  save: 'scheduleFailed',
  cancel: 'scheduleCancelFailed',
};

const SKIP_KEY: Record<string, string> = {
  'launch-not-ready': 'scheduleSkipNotReady',
  'client-access-lost': 'scheduleSkipAccessLost',
};

export function ScheduleLaunchControl({ campaignId, scheduled, canLaunch, onChanged }: {
  campaignId: string;
  scheduled: ScheduledLaunch | null;
  canLaunch: boolean;
  onChanged: () => void;
}): JSX.Element {
  const { t } = useTranslation('campaign-autopilot');
  const pending = scheduled?.state === 'pending' ? scheduled : null;
  const [value, setValue] = useState(() => (pending ? toLocalInput(new Date(pending.launchAt)) : ''));
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const save = async (): Promise<void> => {
    if (!value || busy) return;
    const at = new Date(value);
    if (Number.isNaN(at.getTime())) { setFailure('past'); return; }
    setBusy(true);
    setFailure(null);
    try {
      await scheduleLaunch(campaignId, at.toISOString());
      onChanged();
    } catch (e) {
      setFailure(failureOf(e));
    } finally { setBusy(false); }
  };
  const cancel = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await cancelScheduledLaunch(campaignId);
      setValue('');
      onChanged();
    } catch {
      setFailure('cancel');
    } finally { setBusy(false); }
  };

  const when = (iso: string): string => formatDateTime(iso, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <div className="u-mt-3" data-testid="schedule-launch">
      <h4 className="u-mt-0 u-mb-1">{t('scheduleTitle')}</h4>
      <p className="muted u-fs-13 u-mt-0">{t('scheduleLede')}</p>
      {pending ? <p className="u-mb-2" data-testid="schedule-launch-pending">{t('schedulePending', { when: when(pending.launchAt) })}</p> : null}
      {scheduled?.state === 'started' ? <p className="muted u-fs-13 u-mb-2">{t('scheduleStarted', { when: when(scheduled.launchAt) })}</p> : null}
      {scheduled?.state === 'skipped' ? (
        <Notice variant="warning" announce={t('scheduleSkipped', { when: when(scheduled.launchAt), why: t(SKIP_KEY[scheduled.skipReason ?? ''] ?? 'scheduleSkipOther') })}>
          {t('scheduleSkipped', { when: when(scheduled.launchAt), why: t(SKIP_KEY[scheduled.skipReason ?? ''] ?? 'scheduleSkipOther') })}
        </Notice>
      ) : null}
      {failure ? <Notice variant="error" announce={t(FAILURE_KEY[failure])}>{t(FAILURE_KEY[failure])}</Notice> : null}
      {canLaunch ? (
        <div className="u-flex u-gap-2 u-items-end u-flex-wrap">
          <Field label={t('scheduleAtLabel')} className="u-mb-0">
            {(wiring) => (
              <input {...wiring} type="datetime-local" className="u-w-auto" value={value} min={toLocalInput(new Date(Date.now() + 60_000))}
                onChange={(e) => { setValue(e.target.value); setFailure(null); }} />
            )}
          </Field>
          <Button variant="secondary" size="sm" disabled={!value || busy} onClick={() => void save()}>
            {busy ? t('scheduleBusy') : pending ? t('scheduleMove') : t('scheduleSet')}
          </Button>
          {pending ? <Button variant="quiet" size="sm" disabled={busy} onClick={() => void cancel()}>{t('scheduleCancel')}</Button> : null}
        </div>
      ) : null}
    </div>
  );
}
