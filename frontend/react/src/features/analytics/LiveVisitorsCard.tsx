/**
 * Campaign Studio ANL-13 — visitors on the site right now.
 *
 * Off until asked for: the count is a repeating read, so it starts only when the
 * person turns it on, and stops when they turn it off, leave the page or switch
 * workspace. While on it refreshes every 30 seconds. A failed refresh says so and
 * keeps trying; it never leaves the last number on screen as if it were current.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '../../ui/Button.js';
import { useFormat } from '../../i18n/useFormat.js';
import { getLiveVisitors, type LiveVisitors } from './analyticsClient.js';

export const LIVE_REFRESH_MS = 30_000;

type State = { kind: 'off' } | { kind: 'loading' } | { kind: 'ok'; live: LiveVisitors } | { kind: 'failed' };

export function LiveVisitorsCard({ orgId }: { orgId: string }) {
  const { t } = useTranslation('analytics');
  const f = useFormat();
  // Which workspace the count was turned on FOR. Another workspace is simply not
  // that one, so a switch turns it off in the same render: no read is ever sent
  // for a workspace the person did not ask about.
  const [onFor, setOnFor] = useState<string | null>(null);
  const on = onFor === orgId;
  const [state, setState] = useState<State>({ kind: 'off' });
  const run = useRef(0);

  const read = useCallback(async (token: number) => {
    try {
      const live = await getLiveVisitors(orgId);
      if (run.current === token) setState({ kind: 'ok', live });
    } catch {
      if (run.current === token) setState({ kind: 'failed' });
    }
  }, [orgId]);

  useEffect(() => {
    const token = ++run.current;
    if (!on) { setState({ kind: 'off' }); return undefined; }
    setState({ kind: 'loading' });
    void read(token);
    const timer = window.setInterval(() => { void read(token); }, LIVE_REFRESH_MS);
    return () => { window.clearInterval(timer); };
  }, [on, read]);

  return (
    <section className="surface-card u-flex u-flex-col u-gap-2" aria-labelledby="live-visitors-heading" data-testid="live-visitors">
      <div className="action-bar u-justify-between">
        <h2 id="live-visitors-heading" className="u-label-sm">{t('liveHeading')}</h2>
        <Button variant="secondary" size="sm" aria-pressed={on} onClick={() => setOnFor(on ? null : orgId)}>{on ? t('liveStop') : t('liveStart')}</Button>
      </div>
      {state.kind === 'off' ? (
        <p className="muted u-fs-12 u-m-0">{t('liveOffNote')}</p>
      ) : state.kind === 'loading' ? (
        <p className="muted u-fs-12 u-m-0" role="status">{t('liveLoading')}</p>
      ) : state.kind === 'failed' ? (
        <p className="u-fs-12 u-m-0" role="alert">{t('liveFailed')}</p>
      ) : (
        <div className="u-grid u-gap-1" role="status" aria-live="polite">
          <p className="u-m-0"><strong className="u-fs-18" data-testid="live-visitors-count">{f.number(state.live.visitors)}</strong>{state.live.capped ? '+' : ''} <span className="muted">{t(state.live.basis === 'session' ? 'liveUnitSessions' : 'liveUnitVisitors', { count: state.live.visitors, minutes: state.live.windowMinutes })}</span></p>
          <p className="muted u-fs-12 u-m-0">
            {t('liveBasisNote')}
            {state.live.basis === 'mixed' ? ` ${t('liveMixedNote')}` : ''}
            {state.live.unattributed > 0 ? ` ${t('liveUnattributedNote', { count: state.live.unattributed })}` : ''}
            {state.live.capped ? ` ${t('liveCappedNote')}` : ''}
          </p>
        </div>
      )}
    </section>
  );
}
